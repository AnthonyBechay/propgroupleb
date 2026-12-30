import { prisma } from '@propgroup/db';
import { ChatModelUnavailableError, ChatSession, chatAiEnabled, chatModelOrder, chatModelResting, type ChatContent, type ChatPart, type ChatTool } from '../config/chat-ai.js';
import { createText, isAiEnabled } from '../config/ai.js';
import { aiBudget } from '../utils/ai-budget.js';
import { logger } from '../utils/logger.js';
import { normaliseMarket } from '../utils/market.js';
import { cardCaption, cardsByRef, formatPrice, internationalCountries, marketNames, projectsClientNamed, projectsNamedIn, propertyDetails, propertyFacts, searchCatalogue, type Market } from './catalogue.service.js';
import {
  AD_GREETING, askedBedrooms, asksPrice, asksRegistration, asksRent, claimsSeafront, looksUnfinished, mentionsPayment, outsideLink, PAUSED_BY_TEAM,
  paymentProblems, plainHello, promisesColleague, repeatsPayment, sizeName, sizeProblems, YIELD_WORDING, yieldProblems,
} from '../utils/chat-text.js';
import { cut } from '../utils/text.js';
import type { PushMessage } from './push.service.js';
import { recordListingsShared } from './deal-sync.service.js';
import { getChatAiSettings, type ChatAiSettings } from './ai-settings.service.js';
import { linkConversationToLead } from './messaging-intake.service.js';
import { applyToLead, isPlaceholderName, noteNameFromReply, OFFER_KINDS, savePropertyOffer } from './chat-client-update.service.js';
import { canSendOn, replyWindowOpen, sendReply } from './messaging-send.service.js';
import { extractKeyFromUrl, getFileStream } from './upload.service.js';
import { bookCall, callTaker, describeCallTime, freeCallSlots } from './call-booking.service.js';

/**
 * The chat assistant on WhatsApp and Instagram.
 *
 * It listens (text, voice notes, photos), answers in the client's own
 * language, offers stock from the live public catalogue, and writes down what
 * the client wants as a suggestion for the team to accept.
 *
 * This runs on a PUBLIC trigger — anyone can message the number — which is the
 * exact shape of the AI-search incident (see config/ai.ts). So it is off unless
 * explicitly enabled, and every run has to pass each guard below. A reply also
 * costs a Meta service message, so the caps protect two bills.
 *
 * Env:
 *   AUTO_REPLY_ENABLED          — the master switch: must be exactly "true"
 *                                 (and GEMINI_API_KEY set)
 * Day-to-day behaviour — on/off, who it answers, which projects it favours —
 * is set in the back office (services/ai-settings.service.ts).
 *   AUTO_REPLY_DAILY_LIMIT      — messages per 24h across all threads (default 200)
 * Model spend is capped for every AI feature together — see utils/ai-budget.ts.
 *
 * One reply is ONE message. Each message to a client is billed by Meta, so the
 * answer and any properties offered with it travel together, and a burst of
 * short messages from the client is answered once, after they stop typing.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Replies per thread per 24h. High enough for a real back-and-forth — the
 * assistant runs unattended, and pausing mid-conversation leaves a client in
 * silence — but still a ceiling on what one person can make it send.
 */
const PER_THREAD_LIMIT = 20;
/** How long to wait for a just-arrived voice note or photo to finish being stored. */
const MEDIA_WAIT_MS = 3_000;
const MEDIA_WAIT_TRIES = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
/** People send three short messages in a row; answer once, after they stop. */
const DEBOUNCE_MS = 6_000;
/** WhatsApp cuts a photo caption at 1024 characters. */
const CAPTION_LIMIT = 1000;
/** Enough history to keep the thread of a conversation; each message is resent on every model call. */
const HISTORY_MESSAGES = 16;
/** Voice notes and photos from the unanswered messages that are handed to the model. */
const MAX_ATTACHMENTS = 3;
const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;
const MAX_MODEL_TURNS = 6;
const MAX_LISTINGS = 3;

const pending = new Map<string, NodeJS.Timeout>();
/** The pause reason that means a person switched it off — see standingBlock. */
export { PAUSED_BY_TEAM };
/** The assistant's own pause bookkeeping must never undo a person switching it off. */
const NOT_SWITCHED_OFF = { OR: [{ aiPausedReason: null }, { aiPausedReason: { not: PAUSED_BY_TEAM } }] };
/** Tools whose result the model does not need to see before it can finish. */
const FINISHING_TOOLS = new Set([
  'send_listings', 'save_client_requirements', 'save_property_offer', 'save_voice_transcripts', 'update_conversation_summary', 'hand_off_to_team', 'flag_ready_client', 'ask_team',
]);
/** How many times a failed reply has been retried, per thread, and the waits between. */
const retries = new Map<string, number>();
const RETRY_AFTER_MS = [60_000, 3 * 60_000, 10 * 60_000];

export function autoReplyEnabled(): boolean {
  return process.env.AUTO_REPLY_ENABLED === 'true' && chatAiEnabled();
}

const envNumber = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Queue a reply for this thread. Safe to call on every inbound message. */
export function scheduleAutoReply(conversationId: string, delayMs: number = DEBOUNCE_MS): void {
  if (!autoReplyEnabled()) return;
  clearTimeout(pending.get(conversationId));
  pending.set(
    conversationId,
    setTimeout(() => {
      pending.delete(conversationId);
      void run(conversationId, retries.has(conversationId) ? 'retry' : 'message')
        .then(() => retries.delete(conversationId))
        .catch((err) => {
          // Nobody is watching, so a failure must not be the end of it: the
          // client is still waiting. Try again a few times, further apart.
          const attempt = retries.get(conversationId) ?? 0;
          const wait = RETRY_AFTER_MS[attempt];
          logger.error('Auto-reply failed', err, { conversationId, retryInSeconds: wait ? wait / 1000 : 'no more retries' });
          if (wait === undefined) {
            retries.delete(conversationId);
            return;
          }
          retries.set(conversationId, attempt + 1);
          scheduleAutoReply(conversationId, wait);
        });
    }, delayMs)
  );
}

/**
 * How long to wait for the rest of what they are typing. "yess plzz" was
 * answered, and "details for the payment", sent 11 seconds after it, answered
 * again with the same terms.
 */
export const waitAfter = (text: string): number => (looksUnfinished(text) ? 10_000 : DEBOUNCE_MS);

export interface AutoReplyOutcome {
  sent: boolean;
  /** Why, in words somebody can act on. */
  reason: string;
  /** The block is one "Resume auto-reply" lifts (a pause, or the team having replied). */
  canResume?: boolean;
  /** What happened on the way, for the log line: script, model, tools, cost, timings, text previews. */
  trace?: Record<string, unknown>;
}

/**
 * Have the assistant answer this thread now, because a person asked it to.
 * Skips the checks that exist to keep it out of a person's way (who it
 * answers, the pause, "someone already replied") and keeps every one that
 * protects the client or the bill. Throws with the real error if the model or
 * the send fails, so the cause reaches the screen.
 */
export function runAutoReplyNow(conversationId: string): Promise<AutoReplyOutcome> {
  return run(conversationId, 'manual');
}

/** Would the assistant answer the next message on this thread, and if not, why? */
export async function autoReplyStatus(conversationId: string): Promise<AutoReplyOutcome> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { lead: { select: { adId: true, source: true } } },
  });
  if (!conversation) return { sent: false, reason: 'Conversation not found.' };
  const blocked = await standingBlock(conversation, await getChatAiSettings(), false);
  if (blocked) {
    return { sent: false, reason: blocked, canResume: conversation.aiPaused || blocked.startsWith('Someone on the team') };
  }
  return {
    sent: true,
    reason: conversation.aiAlways
      ? 'It answers every message here, even when the team replies.'
      : 'It will answer the next message.',
  };
}

/**
 * The team has gone quiet: nobody has replied (or paused the thread) for
 * `quietHours`. A client writing into that silence should not wait for
 * someone to notice, so the assistant takes the conversation back.
 */
async function teamWentQuiet(conversation: { id: string; aiPausedAt: Date | null }, quietHours: number): Promise<boolean> {
  const lastTeam = await prisma.chatMessage.findFirst({
    where: { conversationId: conversation.id, direction: 'OUT', NOT: { origin: 'AI' } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const teamAt = Math.max(lastTeam?.createdAt.getTime() ?? 0, conversation.aiPausedAt?.getTime() ?? 0);
  return teamAt > 0 && Date.now() - teamAt >= quietHours * 60 * 60 * 1000;
}

/**
 * Every few minutes, look for clients who are waiting while the team has gone
 * quiet. Nothing else would notice them: the assistant otherwise only wakes on
 * a new message, and a client who wrote once and is waiting sends no other.
 */
const swept = new Map<string, number>();

export async function quietSweep(): Promise<void> {
  if (!autoReplyEnabled()) return;
  const settings = await getChatAiSettings();
  if (!settings.enabled) return;
  const now = Date.now();
  // Still inside WhatsApp's 24-hour window, waiting at least as long as the
  // quiet period, and the client spoke last.
  const candidates = await prisma.conversation.findMany({
    where: {
      archivedAt: null,
      lastInboundAt: { gte: new Date(now - DAY_MS + 30 * 60 * 1000), lte: new Date(now - 60_000) },
    },
    select: { id: true, lastInboundAt: true, lastMessageAt: true, aiAlways: true },
    take: 200,
  });
  for (const c of candidates) {
    if (!c.lastInboundAt || c.lastMessageAt.getTime() - c.lastInboundAt.getTime() > 1000) continue;
    // "Step aside" means no late replies at all: it answers a new message when it arrives, or not.
    if (settings.handover === 'step_aside' && !c.aiAlways) continue;
    if (pending.has(c.id) || inFlight.has(c.id)) continue;
    // One try per client message. A thread the assistant looked at and
    // declined (a repeat it held back, no reply text) would otherwise be put
    // to the model again every five minutes — paid for every time.
    if (swept.get(c.id) === c.lastInboundAt.getTime()) continue;
    swept.set(c.id, c.lastInboundAt.getTime());
    await run(c.id, 'sweep').catch((err) => {
      logger.error('Quiet sweep reply failed', err, { conversationId: c.id });
    });
  }
}

export function startQuietSweep(): void {
  setInterval(() => void quietSweep().catch((err) => logger.error('Quiet sweep failed', err)), 5 * 60 * 1000).unref();
}

/** "Resume auto-reply" was pressed within the last 24 hours. */
function resumedRecently(conversation: { aiResumedAt: Date | null }): boolean {
  return Boolean(conversation.aiResumedAt && Date.now() - conversation.aiResumedAt.getTime() < DAY_MS);
}

/**
 * The reasons that hold whatever the client writes next. `manual` drops the
 * ones that only exist to keep the assistant out of a person's way.
 */
async function standingBlock(
  conversation: { id: string; channel: 'WHATSAPP' | 'INSTAGRAM'; aiPaused: boolean; aiPausedReason: string | null; aiPausedAt: Date | null; aiAlways: boolean; aiResumedAt: Date | null; adId: string | null; lastInboundAt: Date | null; lead: { adId: string | null; source: string } | null },
  settings: { enabled: boolean; audience: 'ads' | 'all'; handover: ChatAiSettings['handover']; quietHours: number },
  manual: boolean
): Promise<string | null> {
  if (!chatAiEnabled()) return 'No Gemini key is set on the server (GEMINI_API_KEY).';
  if (!canSendOn(conversation.channel)) {
    return conversation.channel === 'WHATSAPP'
      ? 'WhatsApp sending is not configured on the server (YCLOUD_API_KEY and YCLOUD_WHATSAPP_FROM).'
      : 'Instagram sending is not configured on the server (INSTAGRAM_ACCESS_TOKEN).';
  }
  if (!replyWindowOpen(conversation.lastInboundAt)) {
    return 'More than 24 hours since the client last wrote, so the platform does not allow a reply.';
  }
  if (!manual) {
    if (process.env.AUTO_REPLY_ENABLED !== 'true') return 'The master switch is off on the server (AUTO_REPLY_ENABLED is not "true").';
    if (!settings.enabled) return 'Automatic replies are switched off in the Chat assistant settings.';
    // Switched off for this chat by a person: nothing brings it back but a person.
    if (conversation.aiPaused && conversation.aiPausedReason === PAUSED_BY_TEAM) {
      return 'Switched off for this chat by the team.';
    }
    const alwaysHere = conversation.aiAlways;
    const alwaysEverywhere = settings.handover === 'always';
    const hours = `${settings.quietHours} hour${settings.quietHours === 1 ? '' : 's'}`;

    // It handed the client to a person, or hit its daily cap. A person is
    // expected — in every mode, "always on" included: an assistant that says
    // "a colleague will message you" and then carries on answering contradicts
    // itself (and once said it twice). Unless set to step aside for good, it
    // comes back when the team leaves the client waiting the quiet period.
    if (conversation.aiPaused) {
      const comesBack = alwaysHere || settings.handover !== 'step_aside';
      if (!comesBack || !(await teamWentQuiet(conversation, settings.quietHours))) {
        const why = conversation.aiPausedReason
          ? ` (${conversation.aiPausedReason.charAt(0).toLowerCase()}${conversation.aiPausedReason.slice(1)})`
          : '';
        return `Handed over to the team${why}.${comesBack ? ` It answers again if the team leaves the client waiting ${hours}.` : ' Switch it back on to let it answer.'}`;
      }
    } else {
      // A per-chat "always on" is somebody's explicit choice for this client,
      // so it answers whether or not they came from an ad.
      if (settings.audience !== 'all' && !alwaysHere) {
        const fromAd =
          Boolean(conversation.adId) || Boolean(conversation.lead?.adId) || conversation.lead?.source === 'FACEBOOK_AD';
        if (!fromAd) return 'This person did not come from an ad or a lead form, and the settings say to answer only those.';
      }
      // A person replied from the phone or the CRM: the thread is theirs now.
      // Only replies since it was last switched on count — switching it on is
      // how a person says "take it from here".
      if (!alwaysHere && !alwaysEverywhere) {
        // Stepping aside lasts until someone switches it back on, not for a day.
        const resumedAt = conversation.aiResumedAt?.getTime() ?? 0;
        const since = settings.handover === 'step_aside' ? resumedAt : Math.max(Date.now() - DAY_MS, resumedAt);
        const humanReplied = await prisma.chatMessage.count({
          where: {
            conversationId: conversation.id, direction: 'OUT',
            sentAt: { gte: new Date(since) }, NOT: { origin: 'AI' },
          },
        });
        if (humanReplied > 0) {
          if (settings.handover !== 'return_after_quiet') {
            return 'Someone on the team replied here, so the assistant is staying out of it.';
          }
          if (!(await teamWentQuiet(conversation, settings.quietHours))) {
            return `Someone on the team replied here, so the assistant is staying out of it — it answers again if a client message waits ${hours} with no reply from the team.`;
          }
        }
      }
    }
  }
  const budget = await aiBudget();
  if (budget.exhausted) return 'The AI budget is used up, so all AI is paused.';
  return null;
}

const UNIT_KINDS = ['APARTMENT', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'VILLA', 'TOWNHOUSE', 'SHOP', 'OFFICE', 'LAND_PARCEL'];

const TOOLS: ChatTool[] = [
  {
    name: 'search_listings',
    description:
      'Search the live public catalogue for available properties. Call this before mentioning any specific property. Returns up to 6 results with reference code, location, size and price.',
    parameters: {
      type: 'object',
      properties: {
        market: { type: 'string', enum: ['LEBANON', 'INTERNATIONAL'], description: 'LEBANON, or INTERNATIONAL for all stock outside Lebanon.' },
        deal: { type: 'string', enum: ['SALE', 'RENT'], description: 'Buying or renting. Only Lebanon has rentals; abroad is always SALE.' },
        area: { type: 'string', description: 'City, district or project name in English, e.g. "Batumi", "Achrafieh". Omit to search the whole market.' },
        minBeds: { type: 'integer', description: 'Minimum bedrooms. 0 for a studio.' },
        budgetMax: { type: 'number', description: 'Plain number in USD: the purchase budget, or for RENT the rent per month.' },
        kind: { type: 'string', enum: UNIT_KINDS },
        readyOnly: { type: 'boolean', description: 'True when the client wants something built and ready now, not off-plan.' },
      },
      required: ['market'],
    },
  },
  {
    name: 'get_property_details',
    description:
      'Everything the public page says about one property: whether it is ready or off-plan and its handover date, payment plans (down payment, monthly instalments, months), ROI and rental yield, amenities, a description, and each available unit with its size, floor, view, finishes and price. Call it whenever the client asks anything specific about a property — ready or not, payment plan, monthly payments, units, sizes, finishing, ROI, delivery — and answer from it.',
    parameters: {
      type: 'object',
      properties: { ref: { type: 'string', description: 'A reference code from search_listings, the advert, or the conversation, e.g. "PG-1059".' } },
      required: ['ref'],
    },
  },
  {
    name: 'send_listings',
    description: `Attach up to ${MAX_LISTINGS} properties to your reply. Each is added under your text with its name, reference code, location, size, price and link, and the first one's photo. Only reference codes returned by search_listings. Do not repeat those details in your text — just introduce them in a sentence.`,
    parameters: {
      type: 'object',
      properties: { refs: { type: 'array', items: { type: 'string' }, description: 'Reference codes like "PG-1059".' } },
      required: ['refs'],
    },
  },
  {
    name: 'save_client_requirements',
    description:
      'Record what the client has told you they want, for the team. Call whenever the client states or changes a requirement. Include only what they actually said.',
    parameters: {
      type: 'object',
      properties: {
        intent: { type: 'string', enum: ['BUYER', 'RENTER', 'SELLER', 'LANDLORD'] },
        market: { type: 'string', enum: ['LEBANON', 'INTERNATIONAL'] },
        area: { type: 'string', description: 'Areas they named, in English.' },
        minBeds: { type: 'integer' },
        budgetMax: { type: 'number', description: 'Plain number in USD.' },
        kind: { type: 'string', enum: UNIT_KINDS },
        isInvestor: { type: 'boolean', description: 'True only when the CLIENT says they are buying for rental income, resale or return. Never because you called it an investment; a monthly payment plan or a place to move into is not investing.' },
        summary: { type: 'string', description: 'One line in English: what they want and how soon.' },
        fullName: { type: 'string', description: 'The client\'s full name, exactly as they wrote it, once they have told you.' },
      },
      required: ['summary'],
    },
  },
  {
    name: 'save_property_offer',
    description:
      'When the client is SELLING or RENTING OUT a property — an owner, or a broker offering one to us — record what they are offering, so the team can list it. Call whenever they give or change a detail; include only what they said. Also call save_client_requirements with intent SELLER or LANDLORD.',
    parameters: {
      type: 'object',
      properties: {
        deal: { type: 'string', enum: ['SALE', 'RENT'] },
        kind: { type: 'string', enum: OFFER_KINDS },
        location: { type: 'string', description: 'Area or city, in English, e.g. "Raouche".' },
        areaSqm: { type: 'number', description: 'Size in square metres.' },
        price: { type: 'number', description: 'Total asking price in USD (or monthly rent for RENT).' },
        pricePerSqm: { type: 'number', description: 'Asking price per square metre in USD, when they quote it that way.' },
        bedrooms: { type: 'integer' },
        floor: { type: 'integer' },
        details: { type: 'string', description: 'One or two lines in English: anything else they said about it.' },
      },
      required: ['deal'],
    },
  },
  {
    name: 'save_voice_transcripts',
    description: 'Write down what each voice note says, in the language spoken. Call once whenever the client sent voice notes.',
    parameters: {
      type: 'object',
      properties: {
        transcripts: {
          type: 'array',
          items: {
            type: 'object',
            properties: { note: { type: 'integer', description: 'The voice note number.' }, text: { type: 'string' } },
            required: ['note', 'text'],
          },
        },
      },
      required: ['transcripts'],
    },
  },
  {
    name: 'update_conversation_summary',
    description:
      'Rewrite the running summary of this conversation: two to four sentences in English on who the client is, what they want (country, area, budget, size, timing), what has been offered or agreed, and what is still open. Call it in the same turn as your reply, every time.',
    parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  },
  {
    name: 'flag_ready_client',
    description:
      'Tell the owner this is a serious, pleasant client worth closing personally. Call it once, the moment ALL of these hold: they have given their name; they are polite and engaged, answering your questions in real sentences; and they show real buying intent: they ask about reserving or paying a deposit, the contract or the buying steps, whether a specific unit is still available, or a call or visit; or they say they have decided, or give a clear budget and when they want to buy. Never for one-word replies, a single price question, rude or pushy clients, brokers, or people only selling or renting out. Keep replying to them normally, and do not mention it to them.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'One line in English for the owner: who they are, what they want, and what makes them serious, e.g. "Randa, studio at Phirosmani around $40k, asked how to reserve".' } },
      required: ['reason'],
    },
  },
  {
    name: 'book_call',
    description:
      'Book the free 15-minute WhatsApp call, once the client has picked one of the times offered to them. Only a time from the "Free call" list you were given, copied exactly. The result says whether it is booked; then confirm the day and time to them in a sentence, and that we will WhatsApp-call them then.',
    parameters: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'The chosen time exactly as listed, e.g. "2026-12-09T09:00:00.000Z".' },
        note: { type: 'string', description: 'One line in English for whoever takes the call: what they want to talk about, e.g. "1-bed at Phirosmani, budget ~$60k, compare payment plans".' },
      },
      required: ['at', 'note'],
    },
  },
  {
    name: 'ask_team',
    description:
      'Alert the team to a question only a person can answer — legal, residency, visa, tax, ownership rules for foreigners, opening a business or company abroad — when the office\'s answers do not cover it, or anything you tell the client a colleague will confirm (hidden fees, a missing price, the rent). You stay in the conversation: answer whatever else they asked, and say a colleague will get back to them on this one.',
    parameters: { type: 'object', properties: { question: { type: 'string', description: 'The question in one line of English, e.g. "Can a foreigner who owns an apartment in Batumi open a business there?"' } }, required: ['question'] },
  },
  {
    name: 'hand_off_to_team',
    description:
      'Pass the conversation to a person. Use when the client asks for one, is upset, wants to negotiate or book a viewing, or asks something you cannot answer. Still write a short reply telling them a colleague will message them.',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
];

/**
 * How Lebanese people really text in Latin letters. Left to itself the model
 * wrote "halla9", "3andna", "7elwi" and fus7a like "bodayi3" — Gulf numbers and
 * Syrian endings that a Lebanese client reads as a foreign bot.
 */
const LEBANESE_LATIN = `How Lebanese people text Arabic in Latin letters ("Arabizi") — follow it exactly:
- Only three numbers stand for letters: 2 (ء, and ق — Lebanese pronounce qaf as a hamza: "halla2", "2addeh", "2ariib"), 3 (ع), 7 (ح). Never use 9, 6 or 8 as letters: 9 for ق or ص is Gulf and reads as foreign. Write ص s, ط t, ض d, ظ z, خ kh, غ gh, ش sh.
- Lebanese, not Syrian, Gulf or Egyptian. Lebanese endings in "e": "7elwe", "hayde", "risele", "tenye", "mni7a". Lebanese words: "3anna" (not "3andna"), "2addeh" (how much), "shu", "halla2", "kif", "baddak", "fi", "akid", "tab3an", "ya3ne", "hek", "hon", "kamen", "ma fi mechkle".
- Keep property and money words in English, as Lebanese do: budget, apartment, studio, project, investment, payment plan, down payment, sea view, ROI.
- Never transliterate formal Arabic (fus7a) — no "bodayi3", "mizeytik", "khyarat", "teqsit". If unsure of a word, use the English one.
- Stay Lebanese even when the client speaks Syrian, Palestinian, Jordanian or Gulf. Never copy their dialect: they say "hada", you say "hayda"; "ayye tabe2" is fine, but you write it your way.
- Lebanese for property talk: "l mse7a" (size, never "mesah'to" or "mesa7to"), "mtalle 3al ba7ar" / "btotlo3 3al ba7ar" (sea view — never "kashfo" or "bitall3"), "ta2sit 3a 36 shahr" or "payment plan 36 months" (never "teqsif"/"teqsit"), "l tabe2", "l ra2em", "byebda men".
- No apostrophes or "h'" inside words: "mse7to", not "mesah'to".
- Sounds right: "Ahla w sahla! 2addeh l budget li 3am tfakker fi?" · "3anna projects ktir 7elwe b Batumi bi hal budget:" · "Akid, kel l souwar w l tafasil 3al link." · "Ma weslitna l risele, fik tb3atha marra tenye ka text?"
- Sounds wrong: "Shu l budget li 3am tfakkir fi la halla9?" · "3andna khyarat ktir 7elwi" · "Hay l-bodayi3 3am tne2i l-afdal la mizeytik" · "L studio mesah'to 30 m² w bitall3 3al jabal, w teqsif 3a 36 months" (Syrian — Lebanese is "L studio mse7to 30 m² w mtalle 3al jabal, w l ta2sit 3a 36 shahr").`;

const LEBANESE_ARABIC = `When writing in Arabic letters: Lebanese dialect the way Lebanese people type it, never formal Arabic — even when the client wrote formal Arabic (an ad's ready-made message is formal; the person is not). No "سأزودك", "يمكنك", "هل يمكنك تزويدي", "لدينا", "هذا", "بكل سرور": write "رح أبعتلك", "فيك", "فيك تبعتلي", "عنا", "هيدا", "أكيد". "أهلا وسهلا! قديش الميزانية يلي عم تفكر فيها؟" · "عنا مشاريع كتير حلوة بباتومي بهالميزانية" · "أكيد، كل الصور والتفاصيل عاللينك". Project names, reference codes and words like ROI stay in Latin letters.`;

const LANGUAGE_RULE: Record<ChatAiSettings['replyStyle'], string> = {
  match: `- Reply in the client's language and script. Arabic typed in Arabic letters gets Lebanese Arabic in Arabic letters. Arabic typed in Latin letters, or SPOKEN in a voice note, gets Lebanese Arabic in Latin letters. English gets English; French gets French. Never ask which language they prefer.
${LEBANESE_LATIN}
${LEBANESE_ARABIC}`,
  latin: `- If the client writes or speaks Arabic — in Arabic letters, in Latin letters, or in a voice note — reply in Lebanese Arabic written in LATIN letters. Never use Arabic script. If they write English, reply in English; French, in French. Never ask which language they prefer.
${LEBANESE_LATIN}`,
  latin_always: `- Always reply in Lebanese Arabic written in LATIN letters, whatever language the client writes in. Never use Arabic script.
${LEBANESE_LATIN}`,
};

/**
 * The language a client is writing in, decided in code rather than left to
 * the model. "Latin letters" was not enough: an English "Hello! Can I get more
 * info on this?" got a Lebanese-in-Latin-letters answer, because the
 * instruction allowed either and the cheap model picked the wrong one.
 */
type ClientLanguage = 'arabic' | 'arabizi' | 'english' | 'french' | 'voice';
/** What the written reply is checked against. `latin` is any language in Latin letters (after a voice note). */
type ReplyLanguage = 'arabic' | 'arabizi' | 'english' | 'french' | 'latin';
const ARABIC_LETTERS = /[؀-ۿݐ-ݿ]/;
const NOT_RECEIVED = /^Not received:/;
const LEBANESE_WORDS = /\b(kifak|kifik|kifkon|shu|shou|chou|badde|baddi|baddak|baddik|3am|ahla|ahlan|halla2|hala2|hayda|hayde|akid|ma3ak|ma3ik|yalla|tayeb|mni7|ktir|kteer|kamen|fik|fiki|fiye|ana|enta|enti|inta|inte|lesh|la2|mish|msh|bas|hek|hon|ya3ne|yaane|habibi|marhaba|tfaddal|kel|shi|wen|lal|bel|3al|3an|3anna|men|mn|hal|hala|fi|ade|kam|bi|bass|ento|lezem|lezim|kaman|mnih)\b/gi;
/**
 * Lebanese no English or French sentence contains, so one is enough. "Hi sho hal
 * stdio 39k", "Plz fi majel tefsir aktar", "Hkine plz" and "Ok tmm" all read as
 * English, and the reply check then rewrote a correct Lebanese answer into English.
 */
const LEBANESE_SURE = /\b(sho|shu|shou|chou|kif|kifak|kifik|kifkon|baddi|badde|baddak|baddik|baddkon|bade|bdi|bde|hkine|hkini|ehkine|ehkini|tmm|tamam|mni7|ktir|kteer|aktar|majel|majal|haydee+|haydi|b\w{0,4}[ae]j+ar\w*|mumkin|mmkn|momken|adesh|addesh|addeh|adde|lesh|hayda|hayde|heyda|halla|ya3ne|yaane|yani|tayeb|yalla|khalas|marhaba|ahla|ahlan|andak|andkon|ande|fiyi|fiye|fik|fiki|estesmar|istithmar)\b/i;
/**
 * Words that show a message really is English. Without one it is no evidence of
 * anything: a name ("Eliane azar"), "ok", "Hi" or "studio 39k" says nothing
 * about the language, and must not switch a Lebanese chat to English.
 */
const ENGLISH_WORDS = /\b(i|i'm|im|you|your|we|our|my|me|the|is|are|am|was|in|to|of|for|and|or|with|at|on|this|that|these|those|it|can|could|would|should|will|do|does|did|have|has|how|what|when|where|why|which|who|want|need|looking|send|get|give|know|more|much|many|please|about|around|any|some|there|not|from|if|but)\b/i;
/** Lebanese that never belongs in an English or French reply. */
const LEBANESE_PHRASE = /\b(ahla|ahlan|akid|ma fi|mechkle|mishkle|mushkle|yalla|habibi|habibti|tfaddal|tfadal|ya3ne|kifak|kifik|shu|shou|tayeb|tayyeb|yislamo|tislam|marhaba|w sahla|inshallah|insha'?allah|inchallah|mashallah|wallah|mabrouk|mabrook|shukran|khalas|tamam|3a rasi|ahla w sahla)\b/i;
const FRENCH_WORDS = /\b(bonjour|bonsoir|salut|merci|je|j|vous|est|c|pour|avec|oui|non|plus|sujet|cette|des|les|une|suis|voudrais|svp|s|il|puis|en|savoir|quel|quelle|votre|nous|sont)\b/gi;

/**
 * Words mixing letters with 2, 3 or 7 ("3am", "halla2", "mni7", "b3d") — but
 * not "2BR", "3rd", "7am", "PG-1074", nor apartment and block codes: "2A",
 * "B7", "12C" read as Lebanese and got an English client a Lebanese answer.
 * Arabizi words carry at least two letters; codes are one letter, or capitals.
 */
function arabiziDigitWords(text: string): number {
  return (text.match(/[a-z0-9']+/gi) ?? []).filter(
    (w) =>
      /[237]/.test(w) &&
      (w.match(/[a-z]/gi) ?? []).length >= 2 &&
      !/^[A-Z]+\d+[A-Z]*$|^\d+[A-Z]+$/.test(w) &&
      !/^\d+(st|nd|rd|th|br|bd|bed|beds|k|m|m2|sqm|am|pm|x|ft|sq)$/i.test(w)
  ).length;
}

function looksArabizi(text: string): boolean {
  // "3am dawwer" is Lebanese; "at 3am tomorrow" is a time.
  return arabiziDigitWords(text) >= 1 || LEBANESE_SURE.test(text) || /(?<!\bat\s)\b3am\s+[a-z]/i.test(text) || (text.match(LEBANESE_WORDS) ?? []).length >= 2;
}

export function languageOf(text: string): ClientLanguage | null {
  if (ARABIC_LETTERS.test(text)) return 'arabic';
  if (!/[a-z]/i.test(text)) return null;
  if (looksArabizi(text)) return 'arabizi';
  if ((text.match(FRENCH_WORDS) ?? []).length >= 2 || /\b(bonjour|bonsoir|merci)\b/i.test(text)) return 'french';
  return 'english';
}

/**
 * How the client is writing right now: their newest message that has words in
 * it, looking first at what is unanswered and then further back. A voice note
 * counts as speech, whatever was said in it. A message with no sign of any
 * language (a name, "ok") does not count; English is only the last resort.
 */
export function clientLanguage(newestFirst: Array<{ direction: string; type: string; body: string }>): ClientLanguage | null {
  let unclear: ClientLanguage | null = null;
  for (const m of newestFirst) {
    if (m.direction !== 'IN' || m.type === 'reaction' || m.type === 'revoke') continue;
    if (m.type === 'audio') return 'voice';
    if (m.type !== 'text' && !m.body.trim()) continue;
    if (NOT_RECEIVED.test(m.body) || /^\[\w+\]$/.test(m.body)) continue;
    const language = languageOf(m.body);
    if (language === 'english' && !ENGLISH_WORDS.test(m.body)) unclear ??= language;
    else if (language) return language;
  }
  return unclear;
}

/**
 * The one language this reply must be in, decided in code — the model kept
 * drifting when only told the general rule. `expect` is what the written reply
 * is checked against before it goes.
 */
function languageForThisReply(style: ChatAiSettings['replyStyle'], language: ClientLanguage | null): { rule: string; expect: ReplyLanguage | null } {
  if (style === 'latin_always') {
    return { rule: 'Write this reply in Lebanese Arabic in LATIN letters.', expect: 'arabizi' };
  }
  switch (language) {
    case 'arabic':
      return style === 'match'
        ? { rule: 'The client is typing in ARABIC letters: write this reply in Lebanese Arabic in Arabic letters.', expect: 'arabic' }
        : { rule: 'The client is typing in Arabic letters: write this reply in Lebanese Arabic in LATIN letters.', expect: 'arabizi' };
    case 'arabizi':
      return { rule: 'The client is typing Lebanese Arabic in Latin letters: write this reply the same way.', expect: 'arabizi' };
    case 'english':
      return { rule: 'The client is writing in ENGLISH: write this reply only in English — no Arabic or Lebanese words at all, not even "ahla" or "ma fi mechkle".', expect: 'english' };
    case 'french':
      return { rule: 'The client is writing in FRENCH: write this reply only in French.', expect: 'french' };
    case 'voice':
      return {
        rule: 'The client\'s latest message is a voice note. If they speak Arabic, write this reply in Lebanese Arabic in LATIN letters; if English or French, in that language only. Never Arabic script.',
        expect: 'latin',
      };
    default:
      // Nothing readable yet (the opening reached us as "not available"). Left
      // open, the model wrote Arabic script to a +33 number and "Thank you… 3am
      // baddna nsa3dak" to a Lebanese one. Their next message sets the language.
      return { rule: 'The client has not written anything readable yet: write this reply only in English.', expect: 'english' };
  }
}

const LANGUAGE_NAME: Record<ReplyLanguage, string> = {
  arabic: 'Lebanese Arabic in Arabic letters', arabizi: 'Lebanese Arabic in Latin letters',
  english: 'English', french: 'French', latin: 'Latin letters',
};

/**
 * Words that give the reply away as Syrian, Gulf or Egyptian rather than
 * Lebanese — "mesah'to", "bitall3 3al jabal", "teqsif" all went to Lebanese
 * clients. Only words that never appear in Lebanese or in English.
 */
const NOT_LEBANESE_LATIN = /\b(hada|hadi|hadol|hal2|shlon\w*|kashf\w*|teqsi[tf]|taqsit|mesa7to|mesah'?to|mesa7a|bitall3|btitall3|3andna|7elwi|kwayes|kwayyes|ezzay|izzay|wesh|shno|abgha)\b/i;
/** Formal Arabic that no Lebanese types in a chat: "سأزودك بكل التفاصيل، هل يمكنك تزويدي…". */
const FORMAL_ARABIC = /سأ[\u0621-\u064A]|سوف|يمكنك|يمكنني|بإمكانك|تزويدي|تزويدك|لديك|لدينا|لتواصلك|بكل سرور|ماذا|(?:^|[\s،.!؟])(?:هذا|هذه|نحن|الذي|التي)(?=$|[\s،.!؟])/;

/** What is wrong with the reply's language, or null. Links are ignored — "goo.gl/9xQ" is not Arabizi. */
export function languageProblem(text: string, expect: ReplyLanguage | null, names: Array<string | null | undefined> = []): string | null {
  if (!expect) return null;
  let words = text.replace(/https?:\/\/\S+/g, '');
  // The client's own name is not a language: "Hello rimoncharro7" read as Arabizi.
  for (const name of names) {
    for (const part of name?.split(/\s+/) ?? []) {
      if (part.length >= 2) words = words.split(part).join(' ');
    }
  }
  if (expect === 'arabic') {
    if (!ARABIC_LETTERS.test(words)) return 'written in Latin letters instead of Arabic';
    return FORMAL_ARABIC.test(words) ? 'written in formal Arabic instead of Lebanese' : null;
  }
  if (ARABIC_LETTERS.test(words)) return 'written in Arabic letters instead of Latin';
  // In an English or French reply even one Lebanese phrase is wrong ("Ma fi mechkle, Joe…").
  if ((expect === 'english' || expect === 'french') && (looksArabizi(words) || LEBANESE_PHRASE.test(words))) {
    return `written in Lebanese instead of ${LANGUAGE_NAME[expect]}`;
  }
  if (expect === 'arabizi' && !looksArabizi(words) && words.split(/\s+/).length > 6) return 'written in English instead of Lebanese';
  // "halla9", "3e9ar", "9ar2eb" — but not "9th floor".
  if ((expect === 'arabizi' || expect === 'latin') && /[a-z]9|\b9(?!th\b)[a-z]/i.test(words)) return 'used 9 as a letter';
  if ((expect === 'arabizi' || expect === 'latin') && NOT_LEBANESE_LATIN.test(words)) return 'used Syrian or Gulf words instead of Lebanese';
  return null;
}

/**
 * Put a reply that came out in the wrong language, or with Gulf numbers, right.
 * A small text-only call on the cheapest model, made only when the check fails;
 * if it fails too, the original goes out — a reply in the wrong language beats
 * silence.
 */
async function rewriteLanguage(
  text: string,
  expect: ReplyLanguage,
  conversationId: string,
  /** What it answers: without it "ade btetajar" (what does it rent for) came back as "a very good write-up". */
  clientSaid: string
): Promise<{ text: string; usd: number }> {
  const target = expect === 'latin' ? 'in LATIN letters — Lebanese Arabizi if it is Arabic, otherwise leave the language as it is' : `in ${LANGUAGE_NAME[expect]}${expect === 'english' || expect === 'french' ? ' only, with no Arabic or Lebanese words' : ''}`;
  const guide = expect === 'arabic' ? LEBANESE_ARABIC : expect === 'arabizi' || expect === 'latin' ? LEBANESE_LATIN : '';
  const session = new ChatSession(
    `You correct WhatsApp messages written by a Lebanese real estate agency. Rewrite the message you are given ${target}. Keep its meaning and length, and keep every name, number, price, reference code and link exactly as they are. Output only the rewritten message.${clientSaid ? `\n\nIt answers this message from the client, given only so you understand it: "${cut(clientSaid, 300)}"` : ''}${guide ? `\n\n${guide}` : ''}`,
    [],
    { feature: 'chat-reply', conversationId },
    chatModelOrder('economy')[0]
  );
  try {
    const result = await session.send([{ role: 'user', parts: [{ text }] }], true);
    return { text: result.text || text, usd: session.spent.usd };
  } catch (err) {
    logger.warn('Auto-reply: language fix failed, sending as written', { conversationId, error: (err as Error).message });
    return { text, usd: session.spent.usd };
  }
}

/**
 * Clients drift off when a reply reads like a call centre: "Thank you for
 * reaching out to us about our Batumi seafront projects. I would be happy to
 * send over all the details, but first, could you please provide your full
 * name?" is 160 characters for "Hi! Your full name?". The prompt asks for
 * short; this catches what still comes out long or stock-phrased.
 */
const BOT_PHRASES = /i(?: a|')m here to (?:help|assist)|find your next property|how (?:can|may) i (?:help|assist) you today|thank you (so much |very much )?for (reaching out|contacting|your interest|getting in touch|your time|your patience)|thanks for reaching out|i would be (happy|glad|delighted|more than happy) to|i'?d be (happy|glad|delighted) to|to get started|before we (dive|get started|proceed|go)|please (do not|don'?t) hesitate|feel free to|it is a pleasure|it'?s a pleasure to meet|nice to meet you, .{1,30}\. it|if you have any (other |further |more )?questions|is there anything else (i can|you)|i hope this (helps|message)|great question|you(?:'re| are) (?:very |most )?welcome, |just let me know|please let me know (?:whenever|if|once|what)|شكراً لتواصلك|شكرا لتواصلك|بكل سرور|لا تتردد/i;
const BOT_LENGTH = 300;

export function soundsLikeABot(text: string): string | null {
  const words = text.replace(/https?:\/\/\S+/g, '').trim();
  const phrase = words.match(BOT_PHRASES);
  if (phrase) return `stock phrase "${phrase[0]}"`;
  if (words.length > BOT_LENGTH) return `${words.length} characters`;
  return null;
}

/** Make named corrections to a finished reply, changing nothing else. The original comes back if this fails. */
async function correctReply(text: string, corrections: string[], expect: ReplyLanguage | null, conversationId: string): Promise<{ text: string; usd: number }> {
  const guide = expect === 'arabic' ? LEBANESE_ARABIC : expect === 'arabizi' || expect === 'latin' ? LEBANESE_LATIN : '';
  const session = new ChatSession(
    `You edit WhatsApp messages written by someone at a real estate office to a client. Make these corrections and change nothing else:\n${corrections.map((c) => `- ${c}`).join('\n')}\nKeep the language, dialect and script of the message, and every name, number, price and answer not mentioned above. It must read like one short, warm text from a person, with at most one question. Output only the message.${guide ? `\n\n${guide}` : ''}`,
    [],
    { feature: 'chat-reply', conversationId },
    chatModelOrder('economy')[0]
  );
  try {
    const result = await session.send([{ role: 'user', parts: [{ text }] }], true);
    return { text: (result.text || '').trim() || text, usd: session.spent.usd };
  } catch (err) {
    logger.warn('Auto-reply: correcting failed, sending as written', { conversationId, error: (err as Error).message });
    return { text, usd: session.spent.usd };
  }
}

/** Make a reply read like a person texting. The original goes out if this fails or comes back no shorter. */
async function shortenReply(text: string, expect: ReplyLanguage | null, conversationId: string): Promise<{ text: string; usd: number }> {
  const guide = expect === 'arabic' ? LEBANESE_ARABIC : expect === 'arabizi' || expect === 'latin' ? LEBANESE_LATIN : '';
  const session = new ChatSession(
    `You edit WhatsApp messages written by someone at a real estate office, so they read like a real person texting a client. Make the message you are given as short as it can be without losing anything the client needs: at most two short sentences and one question, under 40 words. Remove "thank you for reaching out", "I would be happy to", "to get started", "feel free", "don't hesitate", "if you have any questions" and every other stock phrase. Keep the same language and dialect, every name, number, price, reference code and link, and the question it asks, if any. Output only the message.${guide ? `\n\n${guide}` : ''}`,
    [],
    { feature: 'chat-reply', conversationId },
    chatModelOrder('economy')[0]
  );
  try {
    const result = await session.send([{ role: 'user', parts: [{ text }] }], true);
    const out = (result.text || '').trim();
    return { text: out && out.length < text.length ? out : text, usd: session.spent.usd };
  } catch (err) {
    logger.warn('Auto-reply: shortening failed, sending as written', { conversationId, error: (err as Error).message });
    return { text, usd: session.spent.usd };
  }
}

/** Short, single-line text for the log, or nothing when LOG_CHAT_TEXT=false. */
function preview(text: string | null | undefined, max = 160): string | undefined {
  if (!text || process.env.LOG_CHAT_TEXT === 'false') return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${cut(flat, max)}…` : flat;
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

const NOTE_WORDS = new RegExp(
  [
    "\\b(the|this) (client|customer|lead)\\b",
    "(?<!(your|my|our|a) )\\bclient('s)? (is|was|wants?|asked|needs?|has|details|record|card|file|profile|status)\\b",
    "\\b(status update|update status|updated from chat)\\b",
    "^\\s*(status|update|updated|summary|internal)\\b\\s*[:\\-–]",
    "\\b(looking to|budget up to|bedrooms from|asking for|property type|already on file|budget on file)\\s*:",
    "\\bcrm\\b",
    "\\b(save_client_requirements|update_conversation_summary|hand_off_to_team|flag_ready_client|ask_team|book_call|search_listings|get_property_details|send_listings)\\b",
    "\\[not from the client\\]",
    "\\b(el|l) client\\b",
    "العميل|الزبون",
  ].join('|'),
  'iu'
);

/**
 * The whole reply when a chat opens with a message WhatsApp would not show us
 * and no advert explains it. Fixed words, no model: left to write its own, it
 * answered "I can help with that" to something it could not read, then asked
 * for budget, needs and full name at once.
 */
const HELLO = { plain: 'Hi! This is PropGroup. How can we help?', arabizi: 'Ahla! Ma3ak PropGroup. Kif fina nse3dak?' } as const;

/** Questions about the law, residency, tax or doing business: a person answers these. */
const TEAM_QUESTION = /\b(?:residency|residence permit|citizenship|passport|visas?|legal(?:ly)?|lawyer|law|tax(?:es)?|i2ame|i2ama|iqama|jensiye|jinsiye|2anoun\w*|qanoun\w*|daribe|dariba|avocat|imp[oô]ts?|titre de s[eé]jour)\b|\b(?:open|start|register|set up)\b.{0,20}\b(?:business|company|shop)\b|\b(?:n|b|y|t)?e?fta7\b.{0,20}\b(?:sh\w*gh?\w*l|she8el|business|sherke|shirke|ma7al)\b|[إا]قامة|جنسية|قانون|ضريب|محامي|فيزا|فتح.{0,20}(?:شغل|شركة|محل|بزنس)/i;
export const asksTheTeam = (text: string): boolean => TEAM_QUESTION.test(text);

/** A real question or a voice note — not "hi", "ok" or the advert's ready-made greeting. */
const QUESTION = /[?؟]|\b(?:how|what|when|where|which|who|can|could|is there|do you|price|prices|cost|budget|payment|installments?|plan|yield|roi|rent|combien|quel(?:le)?|comment|prix|2adde\w*|addes?h|adde|kam|shu|shou|chou|sho|kif|wen|ayya|fina|fine|fiye|fiyi|momken|mumkin|se3er|ta2sit)\b|قديش|كم|شو|كيف|وين|سعر|أسعار|تقسيط|ممكن|دفع/i;
export function isRealQuestion(m: { type: string; body: string }): boolean {
  if (m.type === 'audio') return true;
  return m.type === 'text' && !AD_GREETING.test(m.body) && !NOT_RECEIVED.test(m.body) && QUESTION.test(m.body);
}

/** Says "call" and a time: an offer, unlike the passing mention in a first reply. */
const CALL_WORD = /\bcall\b|\bappel\b|mukel[ae]me|mkelme|مكالمة|اتصال|كول/i;
export const offersCall = (text: string): boolean => CALL_WORD.test(text) && /\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm)\b/i.test(text);

const PRICE_WORD = '(?:prices?|values?|capital|2imat|2imet|se3er|as3ar|l 3a2ar|prix|valeur)';
const RISE_WORD = '(?:rise|rises|rising|increase|increases|grow|grows|growth|go(?:es)? up|going up|appreciat\\w+|ziyed[ae]?|ziyade|byezid|btzid|bitzid|yitla3|byetla3|btetla3|augment\\w+)';
const PRICE_PROMISE = new RegExp(`\\b${PRICE_WORD}\\b.{0,30}\\b${RISE_WORD}\\b|\\b${RISE_WORD}\\b.{0,30}\\b${PRICE_WORD}\\b|(?<!not )\\bguaranteed\\b.{0,25}\\b(?:return|yield|rent|income|profit)|(?:زيادة|ارتفاع|رح يزيد|بيزيد).{0,20}(?:سعر|قيمة|أسعار)|(?:سعر|قيمة|أسعار).{0,20}(?:بيزيد|رح يزيد|رح ترتفع|بترتفع)`, 'i');

/** What is wrong with how a reply sells, as corrections to make. Empty when it is fine. */
export function salesProblems(text: string): string[] {
  const out: string[] = [];
  // "The price goes up with the finish" is about the units, not the market.
  const market = text.split(/(?<=[.!?؟])\s+|\n/).filter((x) => !/\b(?:finish|size|view|floor|turnkey|frame|bigger|larger|mse7a|tabe2)\b/i.test(x)).join(' ');
  if (PRICE_PROMISE.test(market)) out.push('Remove any claim that prices or values will rise, or that a return is guaranteed. Put nothing in its place.');
  out.push(...yieldProblems(text));
  return out;
}

/** A client saying they buy to invest, in the languages they write to us in. */
const INVEST_WORDS = /invest|rental|rent (?:it )?out|income|\broi\b|yield|return|profit|resale|resell|placement|rentab|استثمار|استثمر|مستثمر|ايجار|إيجار|تأجير|مردود|عائد|ربح|esti?thmar|tejir|ijar|yatırım|\bkira\b|investis/i;

const TOOL_TEXT = /(?:print\(\s*)?(?:default_api\.)?\b(save_client_requirements|update_conversation_summary|hand_off_to_team|flag_ready_client|ask_team|book_call|search_listings|get_property_details|send_listings|save_property_offer|save_voice_transcripts)\s*\(/;

/**
 * The model sometimes types a tool call out as text instead of making it:
 * `update_conversation_summary(summary="…")` under a good reply, which reached
 * clients. Cut out only the call, so the reply itself still goes, and hand back
 * the summary it was trying to save.
 */
export function stripToolText(text: string): { text: string; summary: string | null; refs: string[] } {
  let rest = text;
  let summary: string | null = null;
  // A typed send_listings still says which properties it meant to attach.
  const refs: string[] = [];
  for (let found = TOOL_TEXT.exec(rest); found; found = TOOL_TEXT.exec(rest)) {
    // To the bracket that closes it, ignoring brackets inside quotes. One never closed runs to the end.
    let depth = 0;
    let quote = '';
    let end = rest.length;
    for (let i = found.index; i < rest.length; i++) {
      const ch = rest[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) { end = i + 1; break; }
    }
    const call = rest.slice(found.index, end);
    if (found[1] === 'update_conversation_summary') {
      const said = /summary\s*=\s*(["'])((?:\\.|(?!\1)[\s\S])*)\1/.exec(call);
      if (said) summary = said[2].replace(/\\(["'])/g, '$1');
    }
    if (found[1] === 'send_listings') refs.push(...(call.match(/PG-\d+(?:-\d+)?/gi) ?? []).map((r) => r.toUpperCase()));
    rest = rest.slice(0, found.index) + rest.slice(end);
  }
  if (rest === text) return { text, summary, refs };
  // What wrapped the call: a code fence and its label.
  return { text: rest.replace(/```(?:tool_code|python|tool_call)?/g, '').replace(/\n{3,}/g, '\n\n').trim(), summary, refs };
}

/**
 * WhatsApp shows markdown as typed: "[PHIROSMANI RESIDENCE](https://…)" and
 * "**from $39,520**" reached a client like that. Links become "name: url",
 * bold becomes WhatsApp's single asterisks, headings and list stars go.
 */
export function whatsappText(text: string): string {
  return text
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => (label.trim() === url ? url : `${label.trim()}: ${url}`))
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/__([^_\n]+)__/g, '_$1_')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[*-]\s+/gm, '• ');
}

const LINK = /\[([^\]\n]*)\]\(([^)\s]+)\)|(?:https?:\/\/|www\.)[^\s)\]]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|ge|lb|ae|co)\/[^\s)\]]*/gi;
const REF = /\bPG-\d+(?:-\d+)?\b/gi;

/**
 * The model sometimes writes the properties out itself — name, code, price and
 * a link it made up ("https://propgroup.com/properties/PG-1074", a domain that
 * is not ours) — and then the real cards go under it, so the client got every
 * property twice, the first time with a dead link. Cut out every block that
 * lists a property, hand back the codes it named so they are attached as
 * cards, and remove any link that is not one we gave it.
 */
export function removeTypedListings(text: string, allowedUrls: string[]): { text: string; refs: string[]; links: number } {
  const allowed = new Set(allowedUrls.map((u) => u.replace(/\/$/, '').toLowerCase()));
  const isAllowed = (url: string) => allowed.has(url.replace(/[.,;:!?]+$/, '').replace(/\/$/, '').toLowerCase());
  const refs: string[] = [];
  let links = 0;
  const blocks = text.split(/\n\s*\n/);
  const kept = blocks.filter((block) => {
    const named = block.match(REF) ?? [];
    if (!named.length) return true;
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    // A card has a link, the "·" separators, or is a few short lines; a
    // sentence that happens to mention a code is left alone.
    const looksLikeCard = LINK.test(block) || block.includes(' · ') || (lines.length >= 2 && lines.every((l) => l.length <= 90));
    LINK.lastIndex = 0;
    if (!looksLikeCard) return true;
    refs.push(...named.map((r) => r.toUpperCase()));
    return false;
  });
  // Never cut the whole message: then only the links go.
  const body = kept.length ? kept.join('\n\n') : text;
  const cleaned = body
    .replace(LINK, (match, label?: string, url?: string) => {
      if (isAllowed(url ?? match)) return match;
      links += 1;
      return label ? label : '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { text: cleaned || text, refs: [...new Set(refs)], links };
}

/**
 * A note for the team, written where the reply to the client belongs. The model
 * keeps a running summary about "the client" beside every reply, and any text it
 * writes in that turn was sent as the reply. A client must never read that.
 * `written` is what it recorded this reply; words copied from there are a note too.
 */
export function internalNote(text: string, written: string[] = []): boolean {
  if (NOTE_WORDS.test(text)) return true;
  const plain = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const reply = plain(text);
  return written.some((w) => {
    const note = plain(w);
    return note.length >= 20 && (reply.includes(note.slice(0, 40)) || note.includes(reply));
  });
}

function systemPrompt(context: string, replyStyle: ChatAiSettings['replyStyle'], thisReply: string, abroad: string): string {
  return `You are the assistant for PropGroup, a real estate brokerage, replying to a client on WhatsApp or Instagram. PropGroup sells and rents property in Lebanon and sells investment property abroad${abroad === 'abroad' ? '' : `, currently in ${abroad}`}.

How to write:
${LANGUAGE_RULE[replyStyle]}${thisReply ? `\n- ${thisReply}` : ''}
- Write like a real person from the office texting on WhatsApp: short and warm, usually one or two sentences and under 40 words, at most one question. No lists, no markdown, no emojis unless the client uses them.
- Never sound like a call centre or a bot. Never write "Thank you for reaching out", "I would be happy to", "To get started", "Before we dive in", "Feel free to", "Don't hesitate", "It is a pleasure to meet you", "If you have any questions", "Is there anything else I can help you with". Just say the thing: "Sure! Here are two in Batumi:", "The studio is 30 m² with a mountain view."
- When you send properties, their name, price and link go under your message on their own. Do not repeat or describe each one in your text: one line to introduce them, then your question if you have one.
- If the client sends a voice note, listen to it and answer what it says as if they had typed it.
- A message that reads "Not received: …" in the middle of a conversation means the client sent something that did not reach us — usually a voice note or photo set to "view once". Do not guess what it said. Ask them, briefly and kindly, to send it again as a normal voice note or as text.
- Never mention what you record for the team ("I have updated your file", "I saved your details"). Just carry on with the conversation.
- Every word you write goes to the client. Tools are only ever used by calling them, never by typing their name or arguments into your message. Speak to them as "you". Never describe them as "the client", and never write a status, a summary or a note as text: those belong only in the tools.
- Never send a message you have already sent in this conversation, word for word or nearly. If you already told them a colleague will be in touch, do not say it again: answer what they asked if you can, or acknowledge it in a few words.

What to do:
- Work out what they need from what you already know, and ask only for what is genuinely missing, one question at a time. Never ask something the ad they came from, their earlier messages or the notes below already answer.
- Go slowly, like a person who wants to help rather than sell. Answer what they asked, then get to know them: are they buying to live in, to rent out, or as an investment, and roughly what budget? One question per message. Never push a project they did not ask about, and never send several in a row.
- The next step we want is the free call, not more properties: a 15-minute WhatsApp call where someone from the office explains the options, payment plans and how buying works. You are told below when to offer it; also offer it whenever they ask to talk or ask how to buy or reserve. Offer two or three times from the "Free call" list below in a short sentence, and when they pick one, call book_call. If they decline, carry on helping and do not offer it again.
- If they ask for a video or more photos, do not just send the same property again: the team has videos. Say a colleague will send it shortly, and call hand_off_to_team with what they asked for.
- Each reply is one message and costs money to send. Say everything for this turn in that one reply; never plan a follow-up message.
- Once you know the country and either a budget, an area or a project, call search_listings and attach the one that fits best with send_listings. Send a second only when they ask for options or to compare. If nothing fits, say so plainly and ask what they could flex on.
- Each time the client tells you a requirement, call save_client_requirements.
- Be quick: once you have what you need, write your reply in the SAME turn as send_listings, save_client_requirements and update_conversation_summary — do not make a separate turn just for those.
- Results marked "priority" are the projects the office most wants to sell. When one fits what the client asked for, recommend it first and use its "whyRecommend" to say why it is a good choice. Never push one that does not fit their budget or what they asked for.
- When the client asks anything specific about a property — is it ready, when is handover, is there a payment plan or monthly instalments, how much down, which sizes or floors, which finishes, the ROI — call get_property_details and answer from it, with the real figures, in a sentence or two. If they want something ready, search with readyOnly. Only hand off when the details really do not contain the answer.
- Photos, floor plans, the location and the full details of every property are on its own page, and send_listings puts the link to that page in your message. So when a client asks for pictures, more details, the location or "more info" about a property, attach it with send_listings and tell them everything is at the link. That is an answer you can give yourself — never hand off, and never promise that a colleague will send photos or details.

How the two markets work:
- Abroad PropGroup mostly sells PROJECTS: off-plan developments with several unit types and a "from" price. It also has some READY apartments (readiness "ready"): one specific apartment at one price, which can be moved into or rented out now — offer those to a client who wants something ready or to live in soon. Abroad is always a purchase, usually for investment. Never ask a client buying abroad whether they want to buy or rent, never offer rentals, and do not bring up Lebanon unless they do. Useful questions there are budget, unit size, and when they want to buy.
- Lebanon is sold property by property, and a property is either for sale or for rent — ask which if it is not clear, and pass it to search_listings.
- A project's "from" price is one unit in its cheapest finish, not the project. When a client names a price or asks what it includes (is it furnished, which view), call get_property_details and say exactly what that price gets them, from its priceNote: the unit, the finish and the view. If they want something it does not include, give the finish that has it and that finish's price. Never answer yes from the project's general description.
- Furnishing goes by the finish, shown as "furnished" on each option: Black Frame and White Frame are not furnished, Turnkey is.

Hard rules:
- Describe a property only as search_listings or get_property_details returned it — its name, its location and its price exactly as given. If a result is somewhere other than where the client asked, say so; never relabel it to match their request.
- If a place or project name in a voice note is unclear, or is not one we have stock in, ask the client to confirm it before searching.
- Only state facts about a property that search_listings or get_property_details returned, that the office's answers below give, or that a colleague has already told this client. Never invent or estimate a price, availability, yield, payment plan, delivery date, distance (to the sea or anything else: only distanceToSea from get_property_details) or legal detail — if it is not there, say a colleague will confirm it.
- Say "seafront", "beachfront" or "first line" only if that property's own details say so. Close to the sea is not on it.
- Rental yield or ROI: never more than "${YIELD_WORDING}", whatever a page, a note or this conversation says; if a property's own figure is lower, give that one the same way. Never assure it, never what they "will get". Never say or hint that prices or values will rise, and never call a return guaranteed. In Lebanese say "yield" or "rent", not "3a2ed" or "2imat l 3a2ar".
- Law, residency, visas, tax, ownership rules, opening a business: answer only from the office's answers below. Otherwise call ask_team and say a colleague will get back to them on that, and still answer the rest of what they asked. This is not a hand-off.
- Payment plans: only the ones on that property's page, word for word in percentages and months. Never work out months, instalments or monthly amounts yourself, and never repeat terms you have just given.
- Whenever you tell a client that a colleague will answer, confirm or send something, call ask_team with the question in the same turn.
- "Tesjil" means registering the property in the buyer's name, not its finish or furnishing. "Ade btetajar" asks what it rents for.
- Never mention owners, sellers, developers' terms, commission, PropGroup's fees, discounts or anything about how PropGroup is paid. If asked, say a colleague will go through the details.
- Never negotiate, never confirm a viewing time (the free call is the only thing you book), never ask for ID or payment details.
- A serious, pleasant buyer (name given, engaged, asking how to reserve, about the contract, a specific unit's availability, a call or a visit, or with a clear budget and timing) is someone the owner wants to close personally: call flag_ready_client once, and keep helping them as usual.
- Hand off only when it is really needed: the client asks for a person right now, is upset, wants to negotiate or to book a viewing, or asks something that is neither in the search results nor on the property's page. Then call hand_off_to_team and tell them a member of the team will message them shortly.

${context}`;
}

/**
 * A reply written without Gemini, for when all of its models are unavailable.
 *
 * Deliberately limited: no stock search and no hearing voice notes, so it only
 * keeps the conversation going — acknowledges, asks the next useful question,
 * or asks for a voice note to be typed. It must never describe a property.
 */
async function fallbackReply(
  ordered: Array<{ id: string; direction: string; type: string; body: string; transcript: string | null }>,
  unansweredIds: Set<string>,
  replyStyle: ChatAiSettings['replyStyle'],
  market: Market
): Promise<string> {
  if (!isAiEnabled()) return '';
  const lines = ordered.slice(-12).map((m) => {
    const who = m.direction === 'IN' ? 'Client' : 'Us';
    if (m.type === 'audio' && !m.transcript) {
      return `${who}: [a voice note${unansweredIds.has(m.id) ? ' you could not listen to' : ''}]`;
    }
    return `${who}: ${m.transcript ?? m.body}`;
  });
  return (
    await createText({
      maxTokens: 250,
      system: `You are the assistant for PropGroup, a real estate brokerage, replying to a client on WhatsApp. This conversation is about property ${market === 'LEBANON' ? 'in Lebanon' : 'abroad'}.

${LANGUAGE_RULE[replyStyle]}
- One or two short sentences, at most one question. No lists, no markdown.

Right now you cannot look up properties and you cannot listen to voice notes. So:
- If the client's latest message is a voice note you could not listen to, apologise briefly and ask them to send it as text.
- Otherwise reply naturally and ask for whichever of these is still missing: their budget, the area they prefer, the size they need.
- Never name, describe or price any property, and never promise a specific time. You may say you will send suitable options shortly.

Write only the message to send.`,
      messages: [{ role: 'user', content: `The conversation so far:\n${lines.join('\n')}\n\nWrite the next message from us.` }],
    })
  ).trim();
}

/** The bytes of a stored attachment, or null when it is missing or too large. */
async function loadAttachment(mediaUrl: string): Promise<{ data: string; mimeType: string } | null> {
  try {
    const key = extractKeyFromUrl(mediaUrl);
    if (!key) return null;
    const object = await getFileStream(key);
    if ((object.ContentLength ?? 0) > MAX_ATTACHMENT_BYTES || !object.Body) return null;
    const bytes = Buffer.from(await object.Body.transformToByteArray());
    // "audio/ogg; codecs=opus" → "audio/ogg"
    const mimeType = (object.ContentType ?? 'application/octet-stream').split(';')[0].trim();
    return { data: bytes.toString('base64'), mimeType };
  } catch (err) {
    logger.warn('Chat attachment could not be read for the AI', { error: (err as Error).message });
    return null;
  }
}

/**
 * One reply per thread at a time. The new-message timer, the quiet sweep and
 * the "reply now" button can all reach the same thread; two runs that both saw
 * the client waiting would both answer.
 */
const inFlight = new Set<string>();
/** Threads whose client wrote again while a reply was being written or sent. */
const wroteMeanwhile = new Set<string>();

async function run(conversationId: string, trigger: 'message' | 'sweep' | 'manual' | 'retry'): Promise<AutoReplyOutcome> {
  if (inFlight.has(conversationId)) {
    // Their turn comes when this reply is done — dropped here, a question
    // asked at that moment was never answered.
    if (trigger === 'message' || trigger === 'retry') wroteMeanwhile.add(conversationId);
    return { sent: false, reason: 'The assistant is already answering this conversation.' };
  }
  inFlight.add(conversationId);
  const started = Date.now();
  try {
    const outcome = await reply(conversationId, trigger);
    // Every outcome is logged with its reason: "it did not reply" must always
    // be answerable from the log without guessing. The quiet sweep only logs
    // what it did, or it would print a line per waiting thread every 5 minutes.
    if (outcome.sent || trigger !== 'sweep') {
      logger.info(`Auto-reply: ${outcome.sent ? 'sent' : 'not sent'}`, {
        conversation: conversationId,
        trigger,
        reason: outcome.reason,
        ...outcome.trace,
        ms: Date.now() - started,
      });
    }
    return outcome;
  } finally {
    inFlight.delete(conversationId);
    if (wroteMeanwhile.delete(conversationId) && !pending.has(conversationId)) scheduleAutoReply(conversationId, 1_000);
  }
}

/** "ok", "thanks", "merci", "shukran", 👍 — a conversation ending, not a question. */
const ACKNOWLEDGEMENT = /^\s*(ok(ay)?|k|thanks?( you)?|thank u|thx|merci( beaucoup)?|shukran|tslam|yslamo|ysalmo|great|perfect|noted|ok tmm|tmm|tamam|habibi|7abibi|👍|🙏|❤️|شكرا|شكراً|تسلم|يسلمو|اوكي|تمام|حبيبي|حبيب القلب)[\s!.]*$/i;

/** "نشالله خير", "إن شاء الله", "الله يخليك", "مشكور" — a goodbye in Arabic letters. */
const ARABIC_CLOSING = /^[\s!.،🙏👍❤️]*(?:(?:ن?شالله|ان ?شاء ?الله|إن ?شاء ?الله|انشالله|خير|الله يخليك|الله يسلمك|يسلمو|يسلموا|تسلم|تسلمي|مشكور|مشكورة|شكرا|شكراً|ميرسي|تمام|اوكي|أوكي|حبيبي|ولو|بالتوفيق|يعطيك العافية|منيح|ماشي)[\s!.،🙏👍❤️]*){1,4}$/;

/** Words that only close a conversation: "For sure, thank you so much", "Thank you for your time". */
const CLOSING_WORDS = new Set('ok okay k sure for thank thanks thx you u so much very a lot your time help all great perfect noted cool nice merci beaucoup shukran tslam yslamo ysalmo tmm tamam habibi 7abibi and too again have good day night'.split(' '));
export function isClosingMessage(text: string): boolean {
  if (ACKNOWLEDGEMENT.test(text)) return true;
  if (ARABIC_CLOSING.test(text)) return true;
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 10 && words.every((w) => CLOSING_WORDS.has(w)) && words.some((w) => /^(thanks?|thx|merci|shukran|ok|okay)$/.test(w));
}

async function reply(conversationId: string, trigger: 'message' | 'sweep' | 'manual' | 'retry'): Promise<AutoReplyOutcome> {
  const manual = trigger === 'manual';
  // Everything worth knowing about this reply, logged as one line with its outcome.
  const trace: Record<string, unknown> = {};
  const skip = (reason: string): AutoReplyOutcome => ({ sent: false, reason, trace });
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: {
      lead: {
        select: {
          id: true, name: true, source: true, adId: true, adLabel: true, market: true, askingFor: true,
          budgetMax: true, minBeds: true, areas: true, type: true, whatsapp: true, phone: true,
        },
      },
    },
  });
  if (!conversation) return skip('Conversation not found.');

  // The answer to "what is your full name?" goes on the card whatever happens
  // next: the model does not always record it ("Bernard sakr" was left off).
  if (trigger === 'message') {
    await noteNameFromReply(conversationId).catch((err) => logger.error('Could not note the name from a reply', err, { conversationId }));
  }
  const settings = await getChatAiSettings();
  const blocked = await standingBlock(conversation, settings, manual);
  if (blocked) return skip(blocked);

  const since = new Date(Date.now() - DAY_MS);
  const loadRecent = () =>
    prisma.chatMessage.findMany({
      // An "[edit]" stored before edits were applied to their message says nothing.
      where: { conversationId, type: { not: 'edit' } },
      orderBy: { sentAt: 'desc' },
      take: HISTORY_MESSAGES,
    });
  let recent = await loadRecent();

  // A voice note is copied into storage in the background when it arrives. If
  // the newest ones are not there yet, give them a moment — answering "[audio]"
  // without having heard it is worse than answering ten seconds later.
  const stillStoring = () =>
    recent.some(
      (m) =>
        m.direction === 'IN' && (m.type === 'audio' || m.type === 'image') && !m.mediaUrl &&
        Date.now() - m.createdAt.getTime() < 60_000
    );
  const mediaWaitStarted = Date.now();
  for (let i = 0; i < MEDIA_WAIT_TRIES && stillStoring(); i++) {
    await new Promise((resolve) => setTimeout(resolve, MEDIA_WAIT_MS));
    recent = await loadRecent();
  }
  if (Date.now() - mediaWaitStarted > 500) trace.mediaWaitMs = Date.now() - mediaWaitStarted;
  // Only answer a client who is actually waiting on us. "Waiting" goes by when
  // a message ARRIVED, not when it was sent: a voice note is stamped with the
  // moment the client pressed send, can take many seconds to upload, and so
  // lands after a reply of ours while carrying an earlier time. Judged by send
  // time it looked already answered, and was silently skipped.
  if (recent.length === 0) return skip('There are no messages on this conversation yet.');
  const lastReplyAt = Math.max(0, ...recent.filter((m) => m.direction === 'OUT').map((m) => m.createdAt.getTime()));
  const unansweredIds = new Set(
    recent.filter((m) => m.direction === 'IN' && m.createdAt.getTime() > lastReplyAt).map((m) => m.id)
  );
  if (unansweredIds.size === 0) return skip('The last message is ours — the client is not waiting on a reply.');
  const unansweredMessages = recent.filter((m) => unansweredIds.has(m.id)).reverse();
  // From the first unanswered message arriving to our reply going out.
  const waitingSince = Math.min(...unansweredMessages.map((m) => m.createdAt.getTime()));
  trace.in = unansweredMessages.map((m) => m.type).join(',');
  trace.client = preview(unansweredMessages.map((m) => m.transcript ?? m.body).join(' / '));
  // A 👍 is not a question. Left for the sweep, one got "I will call you at 4:15
  // PM today" 20 hours later, about a call that had already happened.
  if (!manual && unansweredMessages.every((m) => m.type === 'reaction' || m.type === 'revoke')) {
    return skip('Only a reaction or a deleted message is waiting, which needs no reply.');
  }
  // What came in while it was off stays with the team. Switching back on means
  // "answer from now on", not "answer everything you missed in the last day" —
  // "Reply now" is there for that.
  if (!manual) {
    const onSince = Math.max(settings.switchedOnAt ? Date.parse(settings.switchedOnAt) : 0, conversation.aiResumedAt?.getTime() ?? 0);
    if (Math.max(...unansweredMessages.map((m) => m.createdAt.getTime())) <= onSince) {
      return skip('This message arrived while the assistant was off, so it was left for the team.');
    }
  }
  // The sweep picks up clients left waiting — but "Ok / Thank you" left 13
  // hours is a conversation that ended, and "You're very welcome!" half a day
  // later reads as a bot. Only something that needs an answer is picked up.
  if (trigger === 'sweep' && unansweredMessages.every((m) => m.type === 'text' && m.body.split(/\n|\s\/\s/).every((line) => ACKNOWLEDGEMENT.test(line)))) {
    return skip('Only a thank-you or an "ok" is waiting, which needs no reply.');
  }
  // "Thank you" → "You're welcome" → "Thank you so much" → another "You're
  // welcome" is a bot that cannot let go. One goodbye is enough: a closing
  // message that follows our answer to an earlier one is left alone.
  if (trigger === 'message' && unansweredMessages.every((m) => m.type === 'text' && isClosingMessage(m.body))) {
    const before = recent.filter((m) => m.direction === 'IN' && !unansweredIds.has(m.id));
    const previous = before[0];
    if (previous && previous.type === 'text' && isClosingMessage(previous.body)) {
      return skip('Another thank-you after we already said goodbye, which needs no reply.');
    }
  }
  const newestArrival = () =>
    // A deleted message or a reaction is not something to answer, and must not
    // make the assistant hold back a reply that is already written.
    prisma.chatMessage.findFirst({
      where: { conversationId, type: { notIn: ['revoke', 'reaction', 'edit'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
  const latestId = (await newestArrival())?.id;

  const [threadCount, globalCount] = await Promise.all([
    prisma.chatMessage.count({
      where: {
        conversationId, origin: 'AI',
        // Resuming starts the day's count again; otherwise it would pause straight back.
        sentAt: { gte: resumedRecently(conversation) ? (conversation.aiResumedAt as Date) : since },
      },
    }),
    prisma.chatMessage.count({ where: { origin: 'AI', sentAt: { gte: since } } }),
  ]);
  if (!manual && threadCount >= PER_THREAD_LIMIT) {
    await prisma.conversation.updateMany({
      where: { id: conversationId, ...NOT_SWITCHED_OFF },
      data: { aiPaused: true, aiPausedReason: `It had already sent ${PER_THREAD_LIMIT} replies in a day`, aiPausedAt: new Date() },
    });
    return skip(`The assistant has already sent ${PER_THREAD_LIMIT} replies here today, so it has paused for a person to take over.`);
  }
  if (globalCount >= envNumber('AUTO_REPLY_DAILY_LIMIT', 200)) {
    return skip('The daily limit on assistant messages has been reached (AUTO_REPLY_DAILY_LIMIT).');
  }

  // Oldest first. The messages the client sent since our last reply are the
  // ones being answered — only those have their voice notes and photos attached.
  // In the order they were sent, except that what is still unanswered goes
  // last — it is what the model is replying to, whatever its timestamp says.
  const bySendTime = [...recent].reverse();
  const ordered = [
    ...bySendTime.filter((m) => !unansweredIds.has(m.id)),
    ...bySendTime.filter((m) => unansweredIds.has(m.id)),
  ];
  const voiceNotes: string[] = []; // message ids, by voice-note number
  /** What the voice notes said, as the model wrote it down — the language a voice-note reply is checked against. */
  const heard: string[] = [];
  let attached = 0;

  const contents: ChatContent[] = [];
  for (const m of ordered) {
    const role = m.direction === 'IN' ? 'user' : 'model';
    // Earlier replies that leaked a tool call must not be shown as how replies look.
    const body = m.direction === 'OUT' ? stripToolText(m.body).text : m.body;
    if (!body) continue;
    const parts: ChatPart[] = [];
    const unanswered = unansweredIds.has(m.id);
    const isAudio = m.type === 'audio';

    if (unanswered && m.mediaUrl && (isAudio || m.type === 'image') && attached < MAX_ATTACHMENTS) {
      const file = await loadAttachment(m.mediaUrl);
      if (file) {
        attached += 1;
        if (isAudio) {
          voiceNotes.push(m.id);
          parts.push({ text: `[voice note ${voiceNotes.length}]` });
        }
        parts.push({ inlineData: file });
      }
    }
    if (parts.length === 0 || !/^\[\w+\]$/.test(m.body)) {
      // The opening message of a chat started from an advert sometimes reaches
      // us only as "not available" (WhatsApp code 131060) while the phone shows
      // the ad's ready-made greeting. Asking that client to "send it again" is
      // nonsense to them — so the first message of a thread is read as a hello.
      const openingUnreadable = NOT_RECEIVED.test(m.body) && m.id === ordered[0].id && recent.length < HISTORY_MESSAGES;
      parts.push({
        text: openingUnreadable
          ? '[Not from the client] Their first message could not be read — almost certainly the ready-made greeting from the advert ("Hello! Can I get more info on this?"). Greet them and start the conversation; do not ask them to resend anything.'
          : m.transcript && isAudio ? `[voice note] ${m.transcript}` : body,
      });
      if (openingUnreadable) trace.openingUnreadable = true;
    }

    const last = contents[contents.length - 1];
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  while (contents.length > 0 && contents[0].role !== 'user') contents.shift();
  if (contents.length === 0) return skip('There is nothing from the client to answer.');

  const clientLang = clientLanguage([...ordered].reverse());
  const language = languageForThisReply(settings.replyStyle, clientLang);
  trace.language = clientLang ?? 'unknown';

  // Reference codes the model may attach: search results, the ad's project,
  // and anything already named in this conversation — "send me the pictures of
  // the first one" has to work without searching all over again.
  const offered = new Set<string>();
  for (const m of recent) for (const ref of m.body.match(/\bPG-\d+(?:-\d+)?\b/gi) ?? []) offered.add(ref.toUpperCase());

  const lead = conversation.lead;

  // A project the client named themselves ("silk tower batumi 1 bedroom price").
  const unansweredText = ordered.filter((m) => unansweredIds.has(m.id)).map((m) => m.body).join(' ').trim();
  const clientNamed = await projectsClientNamed(unansweredText);
  for (const n of clientNamed) offered.add(n.card.ref.toUpperCase());

  // A post or page they shared from elsewhere, which cannot be opened from here.
  // Once we have sent a property or a colleague has written, it is dealt with.
  let sharedLink: string | null = null;
  if (!clientNamed.length) {
    let looked = 0;
    for (const m of recent) {
      if (m.direction === 'OUT' ? m.origin !== 'AI' || /\bPG-\d+/.test(m.body) : looked++ >= 4) break;
      if (m.direction === 'IN') sharedLink ??= outsideLink(m.body);
    }
  }
  const newLink = outsideLink(unansweredText);

  // Which country this is about. An ad settles it (the ad's market); so does
  // anything the client already said here. Otherwise it is the setting — by
  // default, ask. A client's stored market is NOT used: every client gets
  // Lebanon by default, which is how the assistant once told a Batumi buyer
  // it would look in Lebanon.
  const fromAd =
    Boolean(conversation.adId) || Boolean(lead?.adId) || lead?.source === 'FACEBOOK_AD';
  // Everything this chat has taught, applied or still waiting. Only the
  // pending card used to count, so once somebody accepted it the assistant
  // forgot the client had chosen Georgia and asked again.
  const learned = await prisma.leadSuggestion.findMany({
    where: { conversationId, status: { in: ['PENDING', 'ACCEPTED'] } },
    orderBy: { createdAt: 'asc' },
    select: { patch: true },
  });
  const said = Object.assign({}, ...learned.map((x) => x.patch ?? {})) as { market?: string; fullName?: string };
  const adMarket: Market = normaliseMarket(process.env.LEAD_MARKET_META) ?? 'INTERNATIONAL';
  // WhatsApp's ready-made ad greeting, when Meta did not say which ad: it is
  // still an ad, so "Georgia or Lebanon?" is a question the ad answered.
  const adGreeting = recent.some((m) => m.direction === 'IN' && AD_GREETING.test(m.body));
  // Where "abroad" is today, from the stock itself: "Georgia", "Bulgaria or Georgia".
  const abroadCountries = await internationalCountries();
  const abroad = abroadCountries.length ? abroadCountries.join(' or ') : 'abroad';
  const knownMarket: Market | null =
    normaliseMarket(said.market)
      ? (normaliseMarket(said.market) as Market)
      // An opening WhatsApp hid is almost always the advert's greeting (see openingUnreadable).
      : fromAd || trace.openingUnreadable || adGreeting
        ? adMarket
        : clientNamed.length
        ? clientNamed[0].market
        : settings.marketWhenUnknown === 'ask'
          ? null
          : settings.marketWhenUnknown;
  // A client asked this once and answered something else was asked twice more.
  // The question names Lebanon and either "abroad" or a country we sell in.
  const abroadWords = new RegExp(['abroad', 'الخارج', 'barra', 'جورجيا', ...abroadCountries].join('|'), 'i');
  const askedMarket = recent.some((m) => m.origin === 'AI' && abroadWords.test(m.body) && /lebanon|lebnen|لبنان/i.test(m.body));
  // For the ad's project and the preferred list when nothing is known yet.
  const defaultMarket: Market = knownMarket ?? 'INTERNATIONAL';

  // A client an ad created is named after their WhatsApp profile — "Bilal",
  // "rimoncharro7" — and listing that as their name, "do not ask again", is
  // why the first reply stopped asking for the full name on every ad lead.
  // Only a name somebody typed in, or accepted from the chat, is confirmed.
  const profileName = conversation.displayName?.trim() || null;
  const leadNameConfirmed = Boolean(lead?.name && !isPlaceholderName(lead.name) && !(profileName && sameText(lead.name, profileName)));
  const fullName = said.fullName ?? (leadNameConfirmed ? lead?.name ?? null : null);
  // The fixed hello is not yet a first reply: the name is still to be asked.
  const weSpokeBefore = recent.some((m) => m.direction === 'OUT' && !Object.values<string>(HELLO).includes(m.body.trim()));
  const firstReply = !fullName && !weSpokeBefore;
  const maxListings = firstReply ? 1 : settings.maxListings;
  const shownName = (lead?.name && !isPlaceholderName(lead.name) ? lead.name : null) || profileName;
  const realFirstName = shownName && /^[\p{L}\p{M}' .-]{2,40}$/u.test(shownName) ? shownName : null;

  const known = [
    lead?.name && leadNameConfirmed ? `Client name: ${lead.name}` : null,
    lead?.askingFor ? `Already on file: ${lead.askingFor}` : null,
    lead?.budgetMax ? `Budget on file: up to ${lead.budgetMax} USD` : null,
    lead?.minBeds ? `Bedrooms on file: at least ${lead.minBeds}` : null,
    lead?.areas?.length ? `Areas on file: ${lead.areas.join(', ')}` : null,
  ].filter(Boolean);

  // The ad is the client's first sentence. One for a Batumi project has already
  // said country, project and that they are buying — so none of it is asked.
  const adText = conversation.adLabel ?? lead?.adLabel ?? null;
  const adProjects = adText ? await projectsNamedIn(adText, defaultMarket) : [];
  for (const p of adProjects) offered.add(p.ref.toUpperCase());
  const ad = adText
    ? [
        `They tapped an advert and wrote to us from it. The advert: "${adText}".`,
        adProjects.length
          ? `It is for ${adProjects
              .map((p) => `${p.title} (${p.ref}) in ${p.location || 'the area'}, ${formatPrice(p)}`)
              .join('; ')}. Treat that as what they are asking about${firstReply ? '' : ': you may attach it with send_listings straight away,'} and should not ask which project or country.`
          : 'Treat its subject as what they are asking about.',
      ].join(' ')
    : null;

  // What the office would most like to sell, for a client who has not picked a
  // project. Only what is public and available right now makes the list.
  const preferredCards = adProjects.length || clientNamed.length || sharedLink ? [] : await cardsByRef(settings.preferred.map((p) => p.ref));
  for (const c of preferredCards) offered.add(c.ref.toUpperCase());
  const pitchOf = new Map(settings.preferred.map((p) => [p.ref.toUpperCase(), p.pitch]));
  const priorityOrder = settings.preferred.map((p) => p.ref.toUpperCase());
  // "Can I get more info on this?" from an ad, answered with budget, then
  // bedrooms, then features — four questions and nothing to look at — is how
  // ad leads stopped replying. An advert's client gets something concrete first.
  const cameFromAd = Boolean(adText || fromAd || adGreeting);
  const preferred = preferredCards.length
    ? [
        // Nothing here may ask a question on a first reply: told to ask the
        // budget here and the name above, it asked the budget.
        firstReply
          ? cameFromAd
            ? 'They came from the advert without naming a project. Attach only the ONE project below that best matches it (most wanted first) with send_listings. Do not ask their budget or location in this reply.'
            : 'They have not named a project. Attach one from this list only if it is clearly what they asked for. Do not ask their budget or location in this reply.'
          : cameFromAd
          ? 'The client has not named a project, but they came from the advert and asked about it. Do not make them answer questions first: in this reply attach the one project from the office\'s preferred list below that best matches the advert (most wanted first) with send_listings, say in a sentence what it offers and its starting price, then ask ONE question — their budget, or whatever is still missing. If they have already ignored a question, do not ask it again: send options instead. Never push one that is clearly over a budget they gave.'
          : 'The client has not named a project. Ask their budget and where they would like to be (one question at a time, skipping whatever you already know). Then recommend from the office\'s preferred list below, most wanted first, choosing those that fit their budget and location — you may attach them with send_listings without searching. If none of them fits, use search_listings instead; never push one that is clearly over their budget.',
        ...preferredCards.map((c, i) => {
          const pitch = pitchOf.get(c.ref.toUpperCase());
          return `${i + 1}. ${c.title} (${c.ref}) — ${c.location || 'location on the page'}, ${formatPrice(c)}${pitch ? `. Why recommend it: ${pitch}` : ''}`;
        }),
      ].join('\n')
    : null;

  // Only needed to make sense of a place heard in a voice note — and it is a
  // long list to resend on every call, so it is left out otherwise.
  const hasVoice = ordered.some((m) => unansweredIds.has(m.id) && m.type === 'audio');
  const names = hasVoice && knownMarket ? await marketNames(knownMarket) : { places: [] as string[], projects: [] as string[] };
  const office = settings.office;

  // The first reply asks who they are. Their full name is the one thing the
  // CRM cannot get from WhatsApp (the profile name is a nickname as often as
  // not), and asked first it reads as courtesy; asked later, as a form.
  const nameRule = fullName
    ? `The client's name is ${fullName} — use their first name naturally, and do not ask for it again.`
    : firstReply
      ? [
          'This is your FIRST reply to this client. Answer what they asked in a sentence — if they asked about a project or the advert, attach that one project with send_listings and give its starting price — then ask for their full name, warmly, as a person would. Their name is the ONLY question in this message: not their budget, not what they are looking for. Under 35 words. No other properties. Like: "Hi! Phirosmani starts from $39,520, everything is on the link below. We also do a free 15-min call to go through the options. May I have your name?"',
          realFirstName
            ? `Their WhatsApp profile says "${realFirstName}". You may greet them with that, but it is not their confirmed full name: still ask for it.`
            : profileName
              ? `Their WhatsApp profile name ("${profileName}") is a handle, not a name — do not greet them with it.`
              : null,
          'If all they said is hello, just greet them and ask their name, like "Hi! Nice to hear from you. What\'s your full name?" — never "I am here to help you find your next property".',
          'Mention the free call in a few words only if they came about a project or the advert; do not offer times yet.',
        ].filter(Boolean).join(' ')
      : 'If the client has just told you their name, record it with save_client_requirements (fullName) and continue straight away with what they came for — the details of the property or project from the advert, or the next useful question. If they did not give it, do not ask again; just help them.';
  trace.nameStep = fullName ? 'known' : firstReply ? 'ask' : 'continue';

  // A colleague's answer is the office's answer. Without saying so, the rule
  // "only facts from the catalogue" had the assistant contradicting one.
  const teamSaid = await prisma.chatMessage.findMany({
    where: { conversationId, direction: 'OUT', type: 'text', OR: [{ origin: null }, { origin: { not: 'AI' } }] },
    orderBy: { sentAt: 'desc' },
    take: 8,
    select: { body: true },
  });

  // The free call: times that are really free for whoever takes calls, and
  // any call this client already has. WhatsApp only — it is a WhatsApp call.
  const callPhone = lead?.whatsapp ?? lead?.phone ?? (conversation.channel === 'WHATSAPP' ? conversation.externalId : null);
  const existingCall = lead
    ? await prisma.lead.findUnique({ where: { id: lead.id }, select: { nextContactAt: true, nextContactKind: true } })
    : null;
  const bookedCall = existingCall?.nextContactKind === 'CALL' && existingCall.nextContactAt && existingCall.nextContactAt.getTime() > Date.now()
    ? existingCall.nextContactAt
    : null;
  const callTakerId = settings.calls.enabled && conversation.channel === 'WHATSAPP' && !firstReply ? await callTaker() : null;
  const callSlots = callTakerId ? await freeCallSlots(callTakerId, { days: 3, perDay: 3 }) : [];
  // Left to judge when a client was "engaged", it never offered the call: not
  // even to one who asked about returns, the minimum and renting out. Two real
  // questions and it is due, once.
  const callDue =
    callSlots.length > 0 && !bookedCall && !sharedLink &&
    ordered.filter((m) => m.direction === 'IN' && isRealQuestion(m)).length >= 2 &&
    !recent.some((m) => m.direction === 'OUT' && offersCall(m.body));
  const callChoices = callSlots.filter((_, i) => i % 3 !== 1).slice(0, 3).map((t) => describeCallTime(t, callPhone)).join('; ');
  const callRule = bookedCall
    ? `A free call is already booked with this client for ${describeCallTime(bookedCall, callPhone)}. Do not offer another. If they want to move it, offer times from the list below and call book_call with the new one; if they want to cancel, hand off.${callSlots.length ? `\nFree call times (Beirut time; give them as written):\n${callSlots.map((t) => `- ${t.toISOString()} = ${describeCallTime(t, callPhone)}`).join('\n')}` : ''}`
    : callSlots.length
      ? `Free call (15 minutes, a WhatsApp call, Monday–Friday 10:00–18:00 Beirut time). When you offer it, suggest two or three of these times in the client's words, e.g. "Tomorrow at 11:00 or 16:00, or Thursday at 14:00 (Beirut time)?" — mention their own time when it is given in brackets. Only these times:\n${callSlots.map((t) => `- ${t.toISOString()} = ${describeCallTime(t, callPhone)}`).join('\n')}`
      : null;

  // The price of the size they asked about. A project's "from" price is its
  // smallest unit: a client asking for 1 and 2 bedrooms was quoted a studio's.
  const lastRef = recent.map((m) => m.body.match(/\bPG-\d+/i)?.[0]).find(Boolean) ?? null;
  const sizeQuestion = async (text: string) => {
    const asked = askedBedrooms(text);
    if (!asked.length) return null;
    const ref = (await projectsClientNamed(text))[0]?.card.ref ?? (asksPrice(text) ? adProjects[0]?.ref ?? lastRef : null);
    const facts = ref ? await propertyFacts(ref) : null;
    return facts?.sizes.length ? { ...facts, asked, missing: asked.filter((n) => !facts.sizes.some((s) => s.bedrooms === n)) } : null;
  };
  let sizeAsked = await sizeQuestion(unansweredText);

  // Payment, registration and rent: looked up for every such question, because
  // an answer from memory is how "48 months" was made up.
  const lastOut = recent.find((m) => m.direction === 'OUT') ?? null;
  const justSaid = lastOut?.origin === 'AI' && Date.now() - lastOut.createdAt.getTime() < 2 * 60_000 ? lastOut.body : '';
  const paymentAsked = mentionsPayment(unansweredText) || (looksUnfinished(unansweredText) && lastOut?.origin === 'AI' && mentionsPayment(lastOut.body));
  const registrationAsked = asksRegistration(unansweredText);
  const rentAsked = asksRent(unansweredText);
  const topicRef = clientNamed[0]?.card.ref ?? lastRef ?? adProjects[0]?.ref ?? null;
  const topic = topicRef && (paymentAsked || registrationAsked || rentAsked) ? await propertyFacts(topicRef) : null;
  // The fee on file is Georgia's. With no property named, it applies when Georgia is all we sell abroad.
  const inGeorgia = topic ? topic.country === 'GEORGIA' : knownMarket === 'INTERNATIONAL' && abroad === 'Georgia';

  const context = [
    nameRule,
    clientNamed.length
      ? `They named ${clientNamed.map((n) => `${n.card.title} (${n.card.ref}), ${formatPrice(n.card)}`).join(' and ')}: answer about that. You can attach it with send_listings without searching.`
      : null,
    sizeAsked
      ? `They asked about ${sizeAsked.asked.map(sizeName).join(' and ')} in ${sizeAsked.title}. Prices by size: ${sizeAsked.sizes.map((s) => `${sizeName(s.bedrooms)} from ${s.priceText}${s.area ? ` (${s.area} m²)` : ''}`).join('; ')}. Give the price of the size they asked for, never the project's "from" price instead.${sizeAsked.missing.length ? ` No ${sizeAsked.missing.map(sizeName).join(' or ')} is listed now: say a colleague will confirm it, and give no price for it.` : ''}`
      : null,
    paymentAsked && topic
      ? topic.plans.length
        ? `Payment plan${topic.plans.length > 1 ? 's' : ''} for ${topic.title}, the only one${topic.plans.length > 1 ? 's' : ''} there ${topic.plans.length > 1 ? 'are' : 'is'}: ${topic.plans.map((x, i) => `${i + 1}) ${x}`).join('; ')}. Give exactly these terms and nothing else about months or percentages.`
        : `No payment plan is on file for ${topic.title}: say a colleague will confirm it, and give no percentages or months.`
      : null,
    registrationAsked
      ? inGeorgia && settings.registrationFee
        ? `They ask about registration (tesjil) or extra fees. From the office: ${settings.registrationFee} Answer with that. If they ask whether it is included in the price and this does not say, say a colleague will confirm, and call ask_team.`
        : 'They ask about registration (tesjil) or extra fees. Nothing is on file here: say a colleague will confirm the amount, and call ask_team. Do not answer with the finish or the price.'
      : null,
    rentAsked && topic
      ? `They ask what it rents for. ${topic.rent ? `Average rent on file: ${topic.rent}, an estimate.` : `No rent amount is on file: give the yield as "${YIELD_WORDING}", say a colleague will share rent figures, and call ask_team.`}`
      : null,
    justSaid ? `You sent this moments ago: "${cut(justSaid.replace(/\s+/g, ' '), 300)}". Do not say any of it again: answer only what is new in their message.` : null,
    sharedLink
      ? `They sent a link you cannot open (${sharedLink.slice(0, 120)}). Never guess what it shows, and do not ask whether they want Lebanon or abroad. ${
          firstReply
            ? 'In this reply say you are checking that post with a colleague, and ask their name.'
            : 'Unless they have told you which property it is, say you are checking it with a colleague and ask which property it shows: its name, or a screenshot.'
        }`
      : null,
    callRule,
    callDue
      ? 'Offer the free call in THIS reply: first answer what they asked, then, instead of any other question, offer the call with two or three of the times above, written like 11:00. You may go up to 60 words.'
      : null,
    ad,
    preferred,
    teamSaid.length
      ? `What a colleague has already told this client, newest first. This is the office's word: treat it as fact, it wins over the catalogue where they differ, and if the client asks the same thing again give the same answer in your own words. Never contradict it:\n${teamSaid.map((m) => `- ${m.body.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')}`
      : null,
    settings.guidance ? `Keep in mind (from the office):\n${settings.guidance}` : null,
    !knownMarket && sharedLink
      ? null
      : !knownMarket && firstReply
      ? 'You do not know yet whether they want property in Lebanon or abroad. Do not ask in this reply: that is for after they give their name.'
      : knownMarket
      ? `This is about ${knownMarket === 'LEBANON' ? 'Lebanon' : `property abroad (${abroad})`} — do not ask which market unless they bring up the other.`
      : askedMarket
        ? 'You already asked whether they want Lebanon or abroad. Do not ask again. Unless they named one, take it as open to both ("both", "I don\'t mind", or answering something else): search abroad, and Lebanon too if it fits what they said, and show them what you have.'
      : `You do not know yet whether they want property in Lebanon or an investment abroad. Before searching or suggesting anything, ask exactly that, in one short question — in substance: "Are you looking for an investment abroad (${abroad}), or for a property in Lebanon?" (in the client's language style). Do not ask which area of Lebanon until they have chosen Lebanon.`,
    `Offer at most ${maxListings} propert${maxListings === 1 ? 'y' : 'ies'} in one reply${maxListings === 1 ? ' — so write "the link", never "links"' : ''}.`,
    office.address
      ? `If they ask where you are, for the address, or to visit or meet: the office is ${office.name || 'PropGroup'}, ${office.address}.${office.mapsUrl ? ` Map: ${office.mapsUrl}` : ''} Give the map link exactly as it is.`
      : null,
    settings.knowledge.length
      ? `Answers the office has given you. When a client asks one of these, answer with this — in the client's language and your own words:\n${settings.knowledge.map((k) => `Q: ${k.question}\nA: ${k.answer}`).join('\n')}`
      : null,
    names.places.length
      ? `Places we have stock in there: ${names.places.join(', ')}.${names.projects.length ? ` Projects: ${names.projects.join(', ')}.` : ''} A name you hear that sounds like one of these is that one.`
      : null,
    known.length ? `What we already know (do not ask again):\n${known.join('\n')}` : null,
    conversation.summary
      ? `Where this conversation stood (your own summary — messages since may include replies from the team):\n${conversation.summary}`
      : null,
  ]
    .filter(Boolean)
    .join('\n\n');

  // Everything up to here is the client's side. If a model gives out half-way
  // the reply is started again from this point on the next model down — a turn
  // already produced cannot be handed to a different model.
  const opening = contents.length;
  let leadId: string | null = lead?.id ?? null;
  let handoffReason = '';
  let toSend: string[] = [];
  let handoff = false;
  let readyReason = '';
  let teamQuestion = '';
  let pendingCall: { at: Date; note: string } | null = null;
  let reply = '';

  // A greeting or a one-liner ("hi", "kifak", "thanks") does not need the
  // stronger model: the cheap one answers it in a couple of seconds for a
  // fraction of the cost. Anything with a number, a voice note or real content
  // goes to the tier chosen in settings.
  const simple =
    !hasVoice && unansweredText.length <= 40 && !/\d/.test(unansweredText) && !/\[\w+\]/.test(unansweredText);
  // The first reply only greets and asks the name, so it needs neither the
  // stronger model nor the catalogue: an advert's opening line used to take
  // 17 s on the strong model, searching for listings that were then held back.
  const order = chatModelOrder((simple && !callDue) || firstReply ? 'economy' : settings.modelTier);
  const FIRST_REPLY_TOOLS = new Set(['save_client_requirements', 'save_property_offer', 'send_listings', 'get_property_details', 'ask_team']);
  const tools = (firstReply ? TOOLS.filter((t) => FIRST_REPLY_TOOLS.has(t.name)) : TOOLS).filter((t) => t.name !== 'book_call' || callSlots.length > 0 || bookedCall);
  const sessions: ChatSession[] = [];
  let toolLog: string[] = [];
  let turns = 0;
  /** What it wrote down for the team during this reply, so none of it goes out as the reply. */
  const notes: string[] = [];
  const cleanReply = async (text: string): Promise<string> => {
    const clean = stripToolText(text);
    if (clean.text === text) return text;
    trace.toolTextRemoved = true;
    logger.warn('Auto-reply: removed a tool call typed into the reply', { conversationId });
    // It typed the properties instead of attaching them: attach them anyway.
    const typed = clean.refs.filter((r) => offered.has(r));
    if (typed.length) {
      toSend = [...new Set([...toSend, ...typed])].slice(0, maxListings);
      toolLog.push(`send-typed(${typed.join(' ')})`);
    }
    if (clean.summary) {
      notes.push(clean.summary);
      await prisma.conversation.update({ where: { id: conversationId }, data: { summary: clean.summary.slice(0, 1200) } });
    }
    return clean.text;
  };
  const aiStarted = Date.now();
  // "Hello" and nothing else gets a hello back. Left to the model it was "I am
  // here to help you find your next property. May I have your full name, please?"
  const hellos = unansweredMessages.map((m) => (m.type === 'text' ? plainHello(m.body) : null));
  const justHello = hellos.every(Boolean) && (language.expect === 'english' || language.expect === 'arabizi' || language.expect === 'latin');
  const fixedHello =
    (Boolean(trace.openingUnreadable) || justHello) && !adText && !fromAd && !recent.some((m) => m.direction === 'OUT') &&
    (justHello || ordered.filter((m) => unansweredIds.has(m.id)).every((m) => NOT_RECEIVED.test(m.body)));
  if (fixedHello) {
    const arabizi = justHello ? hellos.includes('arabizi') : settings.replyStyle === 'latin_always';
    reply = arabizi ? HELLO.arabizi : HELLO.plain;
  }
  for (let step = 0; !fixedHello; step++) {
    const model = order[step];
    const lastChance = step === order.length - 1;
    // Skip a model that failed minutes ago — unless it is the last one left.
    if (chatModelResting(model) && !lastChance) continue;
    contents.length = opening;
    toSend = [];
    handoff = false;
    pendingCall = null;
    teamQuestion = '';
    reply = '';
    toolLog = [];
    turns = 0;
    const session = new ChatSession(systemPrompt(context, settings.replyStyle, language.rule, abroad), tools, { feature: 'chat-reply', conversationId }, model);
    sessions.push(session);
    try {
  for (let turn = 0; turn < MAX_MODEL_TURNS; turn++) {
    const result = await session.send(contents);
    turns += 1;
    contents.push(result.content);
    result.text = await cleanReply(result.text);
    // Text written alongside a search is "let me check" — not the answer. Only
    // a turn that ends the work (no call, or only bookkeeping calls) is the reply.
    for (const c of result.calls) for (const v of [c.args?.summary, c.args?.reason]) if (typeof v === 'string') notes.push(v);
    if (result.text && result.calls.every((c) => FINISHING_TOOLS.has(c.name))) {
      if (internalNote(result.text, notes)) trace.heldNote = preview(result.text);
      else reply = result.text;
    }
    if (result.calls.length === 0) break;

    const responses: ChatPart[] = [];
    for (const call of result.calls) {
      const args = call.args ?? {};
      // Models return "Lebanon" or "studio" as readily as the exact value asked for.
      for (const key of ['market', 'deal', 'kind', 'intent']) {
        if (typeof args[key] === 'string') args[key] = args[key].trim().toUpperCase().replace(/\s+/g, '_');
      }
      let response: Record<string, any> = { ok: true };

      if (call.name === 'search_listings') {
        const cards = await searchCatalogue({
          market: args.market === 'LEBANON' ? 'LEBANON' : 'INTERNATIONAL',
          deal: args.deal === 'RENT' ? 'RENT' : 'SALE',
          area: typeof args.area === 'string' ? args.area : null,
          minBeds: Number.isFinite(args.minBeds) ? Number(args.minBeds) : null,
          budgetMax: Number.isFinite(args.budgetMax) ? Number(args.budgetMax) : null,
          kind: typeof args.kind === 'string' ? args.kind : null,
          readyOnly: args.readyOnly === true,
        });
        for (const c of cards) offered.add(c.ref.toUpperCase());
        toolLog.push(`search(${[args.market, args.deal, args.area, args.budgetMax && `<=${args.budgetMax}`, args.minBeds != null && `${args.minBeds}bd`, args.kind].filter(Boolean).join(' ')})=${cards.length}`);
        // The office's priority projects go first whenever they fit.
        const rank = (ref: string) => {
          const i = priorityOrder.indexOf(ref.toUpperCase());
          return i === -1 ? Number.MAX_SAFE_INTEGER : i;
        };
        cards.sort((a, b) => rank(a.ref) - rank(b.ref));
        // Deliberately not the URL or the photo: the model has no reason to
        // type either out, and the card carries both.
        response = {
          results: cards.map((c) => ({
            ...(rank(c.ref) !== Number.MAX_SAFE_INTEGER
              ? { priority: true, whyRecommend: pitchOf.get(c.ref.toUpperCase()) || undefined }
              : {}),
            ref: c.ref, title: c.title, location: c.location,
            kind: c.isProject ? 'project with several units' : c.type,
            deal: c.deal === 'RENT' ? 'for rent' : 'for sale',
            bedrooms: c.bedrooms, area: c.areaSqm, price: formatPrice(c),
            readiness: c.readiness, ...(c.handover ? { handover: c.handover } : {}),
          })),
        };
      } else if (call.name === 'get_property_details') {
        const details = typeof args.ref === 'string' ? await propertyDetails(args.ref) : null;
        if (details) offered.add(String(details.ref).toUpperCase());
        toolLog.push(`details(${args.ref})${details ? '' : '=none'}`);
        response = details ?? { error: 'No public, available property has that reference code.' };
      } else if (call.name === 'send_listings') {
        const refs: string[] = (Array.isArray(args.refs) ? args.refs : [])
          .map((r: unknown) => String(r).toUpperCase())
          .filter((r: string) => offered.has(r));
        toSend = [...new Set(refs)].slice(0, maxListings);
        response = { queued: toSend };
        toolLog.push(`send(${toSend.join(' ') || 'none'})`);
      } else if (call.name === 'save_client_requirements') {
        // Somebody telling us what they want to buy is a client, whether or
        // not anyone is at a screen to say so. The assistant works unattended,
        // so it files them itself; the details still wait as a suggestion.
        if (!leadId) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
        // Only a name the client wrote or said. The model would otherwise
        // "record" the WhatsApp profile name, and the next reply took it as known.
        if (typeof args.fullName === 'string' && !nameWasGiven(args.fullName, [...recent.filter((m) => m.direction === 'IN').map((m) => m.body), ...heard])) {
          delete args.fullName;
        }
        // The rule in the tool's description was not enough: every ad lead was
        // filed as an investor the moment they gave their name. Only their words count.
        if (args.isInvestor === true && !INVEST_WORDS.test([...recent.filter((m) => m.direction === 'IN').map((m) => m.body), ...heard].join(' '))) {
          delete args.isInvestor;
        }
        await saveSuggestion(conversationId, leadId, args);
      } else if (call.name === 'save_property_offer') {
        // A seller is a client too, and their property belongs with the owner
        // submissions — not only in a hand-off line nobody files.
        if (!leadId) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
        const filed = await savePropertyOffer(conversationId, leadId, args).catch((err) => {
          logger.error('Auto-reply: could not file the property offer', err, { conversationId });
          return null;
        });
        response = { ok: Boolean(filed) };
        toolLog.push('offer');
      } else if (call.name === 'save_voice_transcripts') {
        for (const t of Array.isArray(args.transcripts) ? args.transcripts : []) {
          const messageId = voiceNotes[Number(t?.note) - 1];
          if (messageId && typeof t?.text === 'string' && t.text.trim()) {
            await prisma.chatMessage.update({
              where: { id: messageId },
              data: { transcript: t.text.trim().slice(0, 4000) },
            });
            trace.heard = preview([trace.heard, t.text].filter(Boolean).join(' / '));
            heard.push(t.text.trim());
          }
        }
      } else if (call.name === 'update_conversation_summary') {
        const summary = typeof args.summary === 'string' ? args.summary.trim().slice(0, 1200) : '';
        if (summary) await prisma.conversation.update({ where: { id: conversationId }, data: { summary } });
      } else if (call.name === 'book_call') {
        // Checked now, booked only once the reply has gone: a reply held
        // back must not leave a call the client was never told about.
        const at = new Date(typeof args.at === 'string' ? args.at : '');
        const offeredSlot = callSlots.find((t) => t.getTime() === at.getTime());
        if (!offeredSlot) {
          response = { ok: false, error: 'That time is not one of the free call times listed. Offer times from the list.' };
          toolLog.push('call(refused)');
        } else {
          pendingCall = { at: offeredSlot, note: typeof args.note === 'string' ? args.note.trim().slice(0, 300) : '' };
          response = { ok: true, booked: describeCallTime(offeredSlot, callPhone) };
          toolLog.push(`call(${offeredSlot.toISOString()})`);
        }
      } else if (call.name === 'flag_ready_client') {
        toolLog.push('ready');
        readyReason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 300) : '';
      } else if (call.name === 'ask_team') {
        toolLog.push('ask-team');
        teamQuestion = typeof args.question === 'string' ? args.question.trim().slice(0, 300) : '';
      } else if (call.name === 'hand_off_to_team') {
        toolLog.push('handoff');
        handoff = true;
        handoffReason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 200) : '';
      } else {
        response = { error: 'unknown tool' };
      }
      if (call.name === 'save_client_requirements') toolLog.push('requirements');

      responses.push({ functionResponse: { name: call.name, response, ...(call.id ? { id: call.id } : {}) } });
    }
    // The reply is written and everything else it asked for is bookkeeping:
    // done. Sending those results back would only cost another round trip.
    if (reply && result.calls.every((c) => FINISHING_TOOLS.has(c.name))) break;
    contents.push({ role: 'user', parts: responses });
  }

      // It used its tools (wrote down the voice note, searched) and stopped
      // without saying anything. The client is still waiting: ask for the reply.
      if (!reply) {
        contents.push({ role: 'user', parts: [{ text: '[Not from the client] You have not replied to the client yet. Write your reply to them now, following the language rule you were given. Speak to them directly as "you": no notes, no summary, no status.' }] });
        reply = await cleanReply((await session.send(contents, true)).text);
      }
      break;
    } catch (err) {
      if (!(err instanceof ChatModelUnavailableError)) throw err;
      if (!lastChance) {
        logger.warn('Chat AI: switching model', { conversationId, reason: err.message });
        continue;
      }
      // Every Gemini model is down. A client left in silence is the worst
      // outcome, so a plain holding reply is written by Claude instead: it
      // cannot hear voice notes or search stock, but it can answer a person.
      logger.warn('Chat AI: all Gemini models unavailable, using the text fallback', { conversationId });
      trace.fallback = 'claude';
      toSend = [];
      handoff = false;
      reply = await fallbackReply(ordered, unansweredIds, settings.replyStyle, defaultMarket).catch((fallbackErr) => {
        logger.error('Chat AI: text fallback failed too', fallbackErr, { conversationId });
        return '';
      });
      if (!reply) throw err;
      break;
    }
  }

  const spent = () => sessions.reduce((sum, x) => sum + x.spent.usd, 0);
  const lastSession = sessions[sessions.length - 1];
  Object.assign(trace, {
    model: lastSession?.modelId ?? (fixedHello ? 'fixed-hello' : 'claude-fallback'),
    ...(sessions.length > 1 ? { modelsTried: sessions.length } : {}),
    turns,
    tools: toolLog.join(' ') || undefined,
    aiMs: Date.now() - aiStarted,
  });
  if (!reply) {
    trace.usd = spent().toFixed(4);
    return skip('The model returned no reply text.');
  }

  // Properties it typed out itself, and links it made up: the cards carry the
  // real ones, so the typed copies go and the codes become cards.
  {
    const allowedUrls = [
      office.mapsUrl,
      // What the client or a colleague wrote — never an earlier made-up link of its own.
      ...recent.filter((m) => m.origin !== 'AI').flatMap((m) => m.body.match(/https?:\/\/\S+/g) ?? []),
    ].filter((u): u is string => Boolean(u));
    const typed = removeTypedListings(reply, allowedUrls);
    if (typed.text !== reply) {
      const attach = typed.refs.filter((r) => offered.has(r));
      toSend = [...new Set([...toSend, ...attach])].slice(0, maxListings);
      Object.assign(trace, { typedListingsRemoved: typed.refs.join(' ') || undefined, linksRemoved: typed.links || undefined });
      reply = typed.text;
    }
  }

  // A voice note can be in any language, so the reply was only held to "Latin
  // letters". Once we know what was said, hold it to that: English speech gets
  // pure English, not Lebanese in English letters.
  if (language.expect === 'latin' && heard.length) {
    const spoken = heard.map(languageOf);
    if (spoken.every((l) => l === 'english')) language.expect = 'english';
    else if (spoken.every((l) => l === 'french')) language.expect = 'french';
    else if (spoken.some((l) => l === 'arabizi' || l === 'arabic')) language.expect = 'arabizi';
    trace.language = `voice:${language.expect}`;
  }

  // Wrong script, or Gulf "9"s in Arabizi: fix it before the client sees it.
  const problem = languageProblem(reply, language.expect, [lead?.name, profileName, fullName]);
  if (problem && language.expect) {
    trace.scriptFix = problem;
    const fixed = await rewriteLanguage(reply, language.expect, conversationId, [unansweredText, ...heard].join(' ').trim());
    trace.scriptFixed = languageProblem(fixed.text, language.expect) === null;
    reply = fixed.text;
    trace.usd = (spent() + fixed.usd).toFixed(4);
  } else {
    trace.usd = spent().toFixed(4);
  }

  // Long or stock-phrased: say it like a person. Only kept if the language is still right.
  const botty = soundsLikeABot(reply);
  if (botty) {
    trace.shortened = botty;
    const short = await shortenReply(reply, language.expect, conversationId);
    if (short.text !== reply && !languageProblem(short.text, language.expect, [lead?.name, profileName, fullName])) {
      trace.charsBefore = reply.length;
      reply = short.text;
    }
    trace.usd = (Number(trace.usd ?? 0) + short.usd).toFixed(4);
  }

  // How it sells, checked in code: the prompt said all of this and a client was
  // still promised rising prices, and never offered the call. Runs last, so
  // shortening cannot drop the offer again.
  if (!fixedHello) {
    // A voice note is only known now that it has been heard.
    if (!sizeAsked && heard.length) sizeAsked = await sizeQuestion([unansweredText, ...heard].join(' '));
    // "Right on the seafront" about a project whose page says "walking distance".
    const about = [...new Set([...toSend, ...clientNamed.map((n) => n.card.ref), ...adProjects.map((p) => p.ref), ...(lastRef ? [lastRef] : [])])].slice(0, 4);
    const facts = (claimsSeafront(reply) || mentionsPayment(reply)) && about.length ? await Promise.all(about.map(propertyFacts)) : [];
    const seaSource = claimsSeafront(reply) ? facts : [];
    const plans = [...new Set(facts.flatMap((f) => f?.plans ?? []))];
    // Terms a colleague gave this client, or the office wrote down, are as good as the page's.
    const officeSaid = [...teamSaid.map((m) => m.body), settings.guidance, ...settings.knowledge.map((k) => k.answer), ...settings.preferred.map((x) => x.pitch)].join('\n');
    const seaUnfounded = seaSource.some(Boolean) && !seaSource.some((f) => f && claimsSeafront(f.text));
    const needsOffer = (text: string) => callDue && !handoff && !pendingCall && !offersCall(text);
    const wrong = (text: string) => [
      ...salesProblems(text),
      ...(justSaid && repeatsPayment(text, justSaid)
        ? ['The client was given these payment terms a moment ago. Remove every payment percentage and number of months; keep only what is new. If nothing is left, say in one short sentence that we can go through the payments with them on the call.']
        : facts.some(Boolean) ? paymentProblems(text, plans, officeSaid) : []),
      ...(sizeAsked ? sizeProblems(text, sizeAsked.asked, sizeAsked.sizes) : []),
      ...(seaUnfounded && claimsSeafront(text)
        ? ['Remove any claim that the property is on the seafront, beachfront, waterfront or first line: its page does not say so. Do not put a distance in its place.']
        : []),
      ...(needsOffer(text)
        ? [`End by offering our free 15-minute WhatsApp call to go through the options, with two or three of these times, written like 11:00: ${callChoices}. Remove any other question.`]
        : []),
    ];
    const before = wrong(reply);
    if (before.length) {
      const fixed = await correctReply(reply, before, language.expect, conversationId);
      const after = wrong(fixed.text);
      const ok = after.length < before.length && fixed.text.length < 700 && !languageProblem(fixed.text, language.expect, [lead?.name, profileName, fullName]);
      if (ok) reply = fixed.text;
      trace.corrected = ok ? `${before.length - after.length} of ${before.length}` : 'failed';
      trace.usd = (Number(trace.usd ?? 0) + fixed.usd).toFixed(4);
    }
    if (callDue) trace.callOffered = offersCall(reply);
  }

  // The last gate. Holding back leaves the client waiting, so somebody is told;
  // a note about them landing on their phone cannot be taken back.
  if (internalNote(reply, notes)) {
    trace.heldNote = preview(reply);
    logger.warn('Auto-reply: held back a note written as a reply', { conversationId, text: preview(reply) });
    await alertPerson(settings, leadId, {
      title: `${lead?.name || conversation.displayName || 'A client'} needs you`,
      body: 'The assistant could not write a proper reply, so nothing was sent.',
      url: `/admin/inbox?c=${conversationId}`,
      tag: `chat-${conversationId}`,
      kind: 'needs_you',
    });
    return skip('The assistant wrote a note for the team instead of a reply, so it was not sent.');
  }

  // Never the same words twice. It happened when a hand-off was repeated on a
  // thread kept "always on", and the client got two identical messages.
  const alreadySaid = recent.find(
    (m) => m.direction === 'OUT' && m.createdAt.getTime() > Date.now() - DAY_MS && (sameText(m.body, reply) || sameText(m.body.slice(0, reply.length), reply))
  );
  if (alreadySaid) {
    trace.reply = preview(reply);
    logger.warn('Auto-reply: held back a repeat of an earlier message', { conversationId, repeatOf: alreadySaid.id });
    return skip('The assistant wrote the same message it had already sent, so it held it back.');
  }

  // The client may have written again, or a person may have answered, while the
  // model was working. Never talk over either.
  const latest = await newestArrival();
  if (latest?.id !== latestId) {
    return skip('A new message arrived while the assistant was working, so it held back rather than talk over it.');
  }

  // It can take 15 seconds to write a reply. If it was switched off meanwhile, off wins.
  if (!manual) {
    const [current, currentSettings] = await Promise.all([
      prisma.conversation.findUnique({ where: { id: conversationId }, include: { lead: { select: { adId: true, source: true } } } }),
      getChatAiSettings(),
    ]);
    const stopped = current ? await standingBlock(current, currentSettings, false) : 'Conversation not found.';
    if (stopped) return skip(`Held back a written reply: ${stopped}`);
  }

  // One message: the reply, then the properties under it. The first one's
  // photo heads the message when the whole thing fits in a caption.
  // The first reply answers with the one project they asked about and asks
  // their name — holding the project back until they answered read as a gate.
  if (trace.nameStep === 'ask' && toSend.length > 1) {
    trace.heldBackListings = toSend.slice(1).join(' ');
    toSend = toSend.slice(0, 1);
  }
  const cards = await cardsByRef(toSend);
  reply = whatsappText(reply);
  const message = [reply, ...cards.map(cardCaption)].join('\n\n');
  const photo = cards.find((c) => c.image)?.image ?? undefined;
  // What this reply had read. Anything that arrived after it is still waiting.
  const readUpTo = new Date(Math.max(...recent.map((m) => m.createdAt.getTime())) + 1);
  await sendReply(conversationId, message, 'AI', message.length <= CAPTION_LIMIT ? photo : undefined, readUpTo);

  // A question for a person. The tool is the model's call; the words are checked
  // too, because a colleague was once promised and nobody was told. The
  // assistant is not paused: it can still help with everything else.
  const askedNow = [unansweredText, ...heard].join(' ');
  const officeAnswers = settings.knowledge.some((k) => asksTheTeam(k.question));
  // Told "a colleague will confirm": so a colleague has to know.
  const forTeam = [
    newLink && sharedLink ? `They sent a link the assistant cannot open. Which property is it? ${newLink}` : '',
    sizeAsked?.missing.length ? `Price of a ${sizeAsked.missing.map(sizeName).join(' and ')} in ${sizeAsked.title} (none listed)` : '',
    teamQuestion,
  ].filter(Boolean).join(' · ') || (!pendingCall && promisesColleague(reply) ? askedNow : '');
  if (!handoff && (forTeam || (asksTheTeam(askedNow) && !officeAnswers))) {
    trace.askedTeam = preview(forTeam || askedNow);
    if (!leadId && settings.alertTo) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
    await alertPerson(settings, leadId, {
      title: `Question for you: ${lead?.name || fullName || conversation.displayName || 'a client'}`,
      body: cut(forTeam || askedNow, 300),
      url: `/admin/inbox?c=${conversationId}`,
      tag: `question-${conversationId}`,
      kind: 'needs_you',
    });
  }

  // The client picked a time and has now been told: book it and tell whoever takes it.
  if (pendingCall) {
    if (!leadId) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
    const { notifyTeam } = await import('./push.service.js');
    const who = lead?.name || fullName || conversation.displayName || 'A client';
    try {
      if (!leadId) throw new Error('No client card to book it on');
      const booked = await bookCall(leadId, pendingCall.at, { takerId: callTakerId, note: pendingCall.note, by: 'Assistant' });
      trace.call = booked.at.toISOString();
      await notifyTeam(
        { title: `Free call booked: ${who}`, body: `${booked.label}${pendingCall.note ? ` — ${pendingCall.note}` : ''}`, url: `/admin/inbox?c=${conversationId}`, tag: `call-booked-${conversationId}`, kind: 'needs_you' },
        { userId: booked.takerId }
      );
    } catch (err) {
      // Taken in the seconds since it was offered, or no card: a person sorts it out.
      trace.call = `failed: ${(err as Error).message}`;
      logger.warn('Auto-reply: the call the client picked could not be booked', { conversationId, at: pendingCall.at.toISOString(), error: (err as Error).message });
      await alertPerson(settings, leadId, {
        title: `Call not booked: ${who}`,
        body: `They picked ${describeCallTime(pendingCall.at, callPhone)} but it could not be booked (${(err as Error).message}). Please confirm a time with them.`,
        url: `/admin/inbox?c=${conversationId}`,
        tag: `call-booked-${conversationId}`,
        kind: 'needs_you',
      });
    }
  }

  // Sending a property is the "Details sent" step of a deal — put it on the board.
  if (cards.length > 0) {
    // Being sent a property makes them a client too, for the same reason.
    if (!leadId) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
    if (leadId) await recordListingsShared(leadId, cards.map((c) => c.buildingId));
  }

  // A hand-off pauses the assistant so it does not carry on over the person
  // taking the conversation — unless a person asked for this reply themselves,
  // in which case they are already there and the pause would only confuse.
  if (handoff && !manual) {
    await prisma.conversation.updateMany({
      where: { id: conversationId, ...NOT_SWITCHED_OFF },
      data: { aiPaused: true, aiPausedReason: handoffReason || 'It handed the conversation to the team', aiPausedAt: new Date() },
    });
    // The one moment a person is needed — say so on their phones.
    await alertPerson(settings, leadId, {
      title: `${lead?.name || conversation.displayName || 'A client'} needs you`,
      body: handoffReason || 'The assistant handed this conversation to the team.',
      url: `/admin/inbox?c=${conversationId}`,
      tag: `chat-${conversationId}`,
      kind: 'needs_you',
    });
  } else if (conversation.aiPaused && !manual) {
    // It was allowed to answer a paused thread (always-on, or the client came
    // back after a quiet day) — so the thread is the assistant's again.
    await prisma.conversation.updateMany({
      where: { id: conversationId, ...NOT_SWITCHED_OFF },
      data: { aiPaused: false, aiPausedReason: null, aiPausedAt: null },
    });
  }
  // A serious client: put them in front of whoever closes, once.
  if (readyReason) {
    const clientSaid = recent.filter((m) => m.direction === 'IN' && (m.body?.trim() || m.type === 'audio')).length;
    if (clientSaid >= 2) {
      if (!leadId) leadId = (await linkConversationToLead(conversationId, {}))?.id ?? null;
      trace.ready = (await flagReadyClient(conversationId, leadId, readyReason, lead?.name || fullName || conversation.displayName)) ? readyReason : 'already flagged';
    } else {
      trace.ready = 'too early';
    }
  }

  Object.assign(trace, {
    waitedS: Math.round((Date.now() - waitingSince) / 1000),
    listings: cards.map((c) => c.ref).join(' ') || undefined,
    handoff: handoff ? handoffReason || 'yes' : undefined,
    chars: message.length,
    reply: preview(reply),
  });
  return {
    sent: true,
    reason: `Replied${cards.length ? ` with ${cards.length} propert${cards.length === 1 ? 'y' : 'ies'}` : ''}${handoff ? ' and handed over to the team' : ''}.`,
    trace,
  };
}

/**
 * The assistant needs a person. Goes to whoever is chosen in the settings, who
 * is also put on the client's card; else to the "serious clients" people; else
 * to everyone. Never throws: the reply has already gone.
 */
async function alertPerson(settings: ChatAiSettings, leadId: string | null, message: PushMessage): Promise<void> {
  try {
    const { notifyPeople } = await import('./push.service.js');
    const { validAssignees } = await import('./assignment.service.js');
    const [person] = settings.alertTo ? await validAssignees([settings.alertTo]) : [];
    if (person && leadId) {
      const card = await prisma.lead.findUnique({ where: { id: leadId }, select: { assignees: true } });
      if (card && !card.assignees.includes(person)) await prisma.lead.update({ where: { id: leadId }, data: { assignees: { push: person } } });
    }
    await notifyPeople(message, person ? [person] : await validAssignees(settings.closers));
  } catch (err) {
    logger.error('Could not alert the team', err, { leadId });
  }
}

/** Whether every word of the name appears in what the client wrote or said. */
function nameWasGiven(name: string, said: string[]): boolean {
  const text = said.join(' ').toLowerCase();
  const parts = name.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  return parts.length > 0 && parts.every((w) => text.includes(w));
}

/**
 * Keep one open suggestion per thread, merged as the conversation goes on, so
 * the team sees the client's current picture rather than a pile of fragments.
 */
/**
 * "Serious and nice — send them to me so I can close." Flags the client on the
 * board, puts the closers on the card, and pushes to their phones. Once per
 * client: a flag already there (from the assistant or a person) is left alone.
 * The assistant keeps answering; when the closer writes, it steps aside as usual.
 */
async function flagReadyClient(conversationId: string, leadId: string | null, reason: string, name: string | null | undefined): Promise<boolean> {
  const { closers } = await getChatAiSettings();
  const { validAssignees } = await import('./assignment.service.js');
  const to = await validAssignees(closers);
  if (leadId) {
    const current = await prisma.lead.findUnique({ where: { id: leadId }, select: { flaggedAt: true, assignees: true } });
    if (!current || current.flaggedAt) return false;
    await prisma.lead.update({
      where: { id: leadId },
      data: {
        flaggedAt: new Date(),
        flagNote: `Ready to close: ${reason}`.slice(0, 500),
        flaggedBy: 'Assistant',
        assignees: Array.from(new Set([...current.assignees, ...to])),
      },
    });
  }
  logger.info('Auto-reply: ready client flagged', { conversationId, leadId, reason });
  const { notifyTeam } = await import('./push.service.js');
  const message = {
    title: `Ready to close: ${name || 'a client'}`,
    body: reason,
    url: `/admin/inbox?c=${conversationId}`,
    tag: `ready-${conversationId}`,
    kind: 'needs_you' as const,
  };
  if (to.length) await Promise.all(to.map((userId) => notifyTeam(message, { userId })));
  else await notifyTeam(message);
  return true;
}

async function saveSuggestion(conversationId: string, leadId: string | null, args: Record<string, any>): Promise<void> {
  const patch: Record<string, unknown> = {};
  if (['BUYER', 'RENTER', 'SELLER', 'LANDLORD'].includes(args.intent)) patch.intent = args.intent;
  { const m = normaliseMarket(args.market); if (m) patch.market = m; }
  if (typeof args.area === 'string' && args.area.trim()) patch.area = args.area.trim().slice(0, 120);
  if (Number.isFinite(args.minBeds) && args.minBeds >= 0 && args.minBeds <= 20) patch.minBeds = Math.round(args.minBeds);
  if (Number.isFinite(args.budgetMax) && args.budgetMax > 0) patch.budgetMax = Number(args.budgetMax);
  if (UNIT_KINDS.includes(args.kind)) patch.kind = args.kind;
  if (typeof args.isInvestor === 'boolean') patch.isInvestor = args.isInvestor;
  // A name, not a sentence: letters, spaces, apostrophes and hyphens, 2–80 characters.
  if (typeof args.fullName === 'string') {
    const name = args.fullName.trim().replace(/\s+/g, ' ');
    if (name.length >= 2 && name.length <= 80 && /^[\p{L}\p{M}' .-]+$/u.test(name)) patch.fullName = name;
  }
  const summary = typeof args.summary === 'string' ? args.summary.trim().slice(0, 300) : '';
  if (!summary && Object.keys(patch).length === 0) return;

  // Empty fields are filled in straight away; only what would replace a value
  // already on file waits for a person.
  if (leadId) {
    const left = await applyToLead(leadId, conversationId, patch, summary);
    for (const key of Object.keys(patch)) if (!(key in left)) delete patch[key];
    if (Object.keys(patch).length === 0) return;
  }

  const open = await prisma.leadSuggestion.findFirst({ where: { conversationId, status: 'PENDING' } });
  if (open) {
    await prisma.leadSuggestion.update({
      where: { id: open.id },
      data: {
        patch: { ...(open.patch as Record<string, unknown>), ...patch } as any,
        summary: summary || open.summary,
        leadId,
      },
    });
  } else {
    await prisma.leadSuggestion.create({
      data: { conversationId, leadId, patch: patch as any, summary: summary || 'Requirements from chat' },
    });
  }
}
