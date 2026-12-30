import { randomUUID } from 'node:crypto';
import { prisma } from '@propgroup/db';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { recordChatMessage } from './messaging-intake.service.js';
import { instagramToken } from './instagram-token.service.js';
import { cut } from '../utils/text.js';

/**
 * Sending a reply on a mirrored thread.
 *
 * WhatsApp goes out through YCloud, because the number runs in coexistence and
 * only the partner can send on it. Instagram goes straight to Meta.
 *
 * Env:
 *   YCLOUD_API_KEY         — YCloud Console → Developers → API Keys
 *   YCLOUD_WHATSAPP_FROM   — the business number, E.164 ("+9617…")
 *   INSTAGRAM_ACCESS_TOKEN — the Instagram account token from the Meta app
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v26.0';

/** Meta only accepts a free-form reply within 24h of the customer's last message. */
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ReplyOrigin = 'CRM' | 'AI';

export function canSendOn(channel: 'WHATSAPP' | 'INSTAGRAM'): boolean {
  return channel === 'WHATSAPP'
    ? Boolean(process.env.YCLOUD_API_KEY && process.env.YCLOUD_WHATSAPP_FROM)
    : Boolean(instagramToken());
}

export function replyWindowOpen(lastInboundAt: Date | null): boolean {
  return Boolean(lastInboundAt && Date.now() - lastInboundAt.getTime() < REPLY_WINDOW_MS);
}

/**
 * The send may or may not have gone out: it timed out or the connection
 * dropped after the request left. Sending again is how a client got the same
 * message twice — YCloud fetches a photo before it answers, which can take
 * longer than we waited, and the photo arrived anyway.
 */
export class SendUncertainError extends AppError {
  constructor(cause: string) {
    super(`No answer from the messaging service in time (${cause}). The message may still arrive — check the phone before sending it again.`, 504);
  }
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs = 15_000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new SendUncertainError((err as Error).message);
  }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = json?.error?.message ?? json?.message ?? `HTTP ${res.status}`;
    logger.error('Chat send failed', { url: new URL(url).host, status: res.status, reason });
    throw new AppError(`The message was not sent: ${reason}`, 502);
  }
  return json;
}

/** Returns the platform ids the sent message may later be echoed under. */
async function sendWhatsApp(to: string, text: string, imageUrl: string | undefined, ref: string): Promise<{ id: string; altId?: string }> {
  const json = await postJson(
    'https://api.ycloud.com/v2/whatsapp/messages/sendDirectly',
    { 'X-API-Key': process.env.YCLOUD_API_KEY as string },
    {
      from: process.env.YCLOUD_WHATSAPP_FROM,
      to: `+${to}`,
      // Comes back on the delivery receipts, so a send we stopped waiting for
      // still gets its ticks.
      externalId: ref,
      ...(imageUrl
        ? { type: 'image', image: { link: imageUrl, caption: text } }
        : { type: 'text', text: { body: text } }),
    },
    // YCloud downloads the photo before it answers.
    imageUrl ? 45_000 : 15_000
  );
  const id = json.wamid ?? json.id;
  if (!id) throw new AppError('The message was sent but YCloud returned no id', 502);
  return { id, altId: json.wamid && json.id ? json.id : undefined };
}

async function sendInstagram(to: string, text: string, imageUrl?: string): Promise<{ id: string; altId?: string }> {
  // Instagram has no captioned image: the photo goes first, the text after it.
  if (imageUrl) {
    await postJson(
      `https://graph.instagram.com/${GRAPH_VERSION}/me/messages`,
      { Authorization: `Bearer ${instagramToken()}` },
      { recipient: { id: to }, message: { attachment: { type: 'image', payload: { url: imageUrl } } } }
    ).catch(() => undefined);
  }
  const json = await postJson(
    `https://graph.instagram.com/${GRAPH_VERSION}/me/messages`,
    { Authorization: `Bearer ${instagramToken()}` },
    { recipient: { id: to }, message: { text } }
  );
  if (!json.message_id) throw new AppError('The message was sent but Instagram returned no id', 502);
  return { id: json.message_id };
}

/**
 * Send `text` on a thread and store it, so the CRM shows it without waiting
 * for the echo. With `imageUrl` the text travels as the photo's caption — how
 * a listing is offered.
 */
export async function sendReply(
  conversationId: string,
  text: string,
  origin: ReplyOrigin,
  imageUrl?: string,
  /**
   * The newest message this reply had read. Stored as the moment of the reply,
   * so a message that lands while it is being sent still counts as waiting.
   */
  readUpTo?: Date
): Promise<void> {
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
  if (!conversation) throw new AppError('Conversation not found', 404);

  if (!canSendOn(conversation.channel)) {
    throw new AppError(`Sending on ${conversation.channel} is not configured yet`, 503);
  }
  if (!replyWindowOpen(conversation.lastInboundAt)) {
    throw new AppError(
      'The 24-hour reply window has closed. Reply from the phone app, or wait for the client to write again.',
      409
    );
  }

  const body = cut(text.trim(), 4000);
  if (!body) throw new AppError('Empty message', 400);

  const ref = `pg-${randomUUID()}`;
  const deliver = (image?: string) =>
    conversation.channel === 'WHATSAPP'
      ? sendWhatsApp(conversation.externalId, body, image, ref)
      : sendInstagram(conversation.externalId, body, image);

  let sent: { id: string; altId?: string };
  try {
    sent = await deliver(imageUrl);
  } catch (err) {
    if (err instanceof SendUncertainError && conversation.channel === 'WHATSAPP') {
      // Never send it again: it usually arrived. Stored under our own
      // reference, which YCloud's receipts carry, so it is matched up later.
      logger.warn('Chat send: no answer in time, stored without resending', {
        conversation: conversationId,
        withPhoto: Boolean(imageUrl),
        error: err.message,
      });
      sent = { id: ref };
    } else if (imageUrl && !(err instanceof SendUncertainError)) {
      // WhatsApp refuses some photos (a format it does not take, a file too
      // large, a link it cannot fetch). The words matter more than the picture,
      // and the link in them leads to every photo anyway — send them without it.
      // Only on a clear refusal: after a timeout the photo may be on its way.
      logger.warn('Photo not accepted, sending the text alone', { conversation: conversationId, image: imageUrl, error: (err as Error).message });
      imageUrl = undefined;
      sent = await deliver();
    } else {
      throw err;
    }
  }

  await recordChatMessage({
    channel: conversation.channel,
    externalId: conversation.externalId,
    messageId: sent.id,
    altMessageId: sent.altId,
    direction: 'OUT',
    type: imageUrl ? 'image' : 'text',
    body,
    origin,
    storedAt: readUpTo,
  });
  // The photo is already public on the website, so the thread can show it
  // straight from there — nothing to copy.
  if (imageUrl) {
    await prisma.chatMessage.updateMany({ where: { externalId: sent.id }, data: { mediaUrl: imageUrl } });
  }
  // Instagram echoes our own message back, sometimes before the line above
  // runs — it is then already stored as typed on the phone. Say where it
  // really came from, or an automatic reply would read as a person's.
  await prisma.chatMessage.updateMany({
    where: { externalId: { in: [sent.id, sent.altId].filter((id): id is string => Boolean(id)) } },
    data: { origin, ...(readUpTo ? { createdAt: readUpTo } : {}) },
  });
}

/**
 * Send an approved WhatsApp template — the one kind of message WhatsApp
 * accepts more than 24 hours after the client last wrote. Billed by Meta per
 * message, unlike a reply inside the window. `text` is the template's wording
 * with the values filled in, stored so the thread shows what the client got.
 */
export async function sendTemplate(
  conversationId: string,
  template: { name: string; language: string; params: string[] },
  text: string,
  origin: ReplyOrigin
): Promise<void> {
  const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
  if (!conversation) throw new AppError('Conversation not found', 404);
  if (conversation.channel !== 'WHATSAPP') throw new AppError('Templates are a WhatsApp feature', 400);
  if (!canSendOn('WHATSAPP')) throw new AppError('WhatsApp sending is not configured yet', 503);

  const json = await postJson(
    'https://api.ycloud.com/v2/whatsapp/messages/sendDirectly',
    { 'X-API-Key': process.env.YCLOUD_API_KEY as string },
    {
      from: process.env.YCLOUD_WHATSAPP_FROM,
      to: `+${conversation.externalId}`,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        ...(template.params.length
          ? { components: [{ type: 'body', parameters: template.params.map((value) => ({ type: 'text', text: value })) }] }
          : {}),
      },
    }
  );
  const id = json.wamid ?? json.id;
  if (!id) throw new AppError('The template was sent but YCloud returned no id', 502);
  const altId = json.wamid && json.id ? json.id : undefined;

  await recordChatMessage({
    channel: 'WHATSAPP',
    externalId: conversation.externalId,
    messageId: id,
    altMessageId: altId,
    direction: 'OUT',
    type: 'template',
    body: cut(text, 4000),
    origin,
  });
  await prisma.chatMessage.updateMany({
    where: { externalId: { in: [id, altId].filter((x): x is string => Boolean(x)) } },
    data: { origin },
  });
}
