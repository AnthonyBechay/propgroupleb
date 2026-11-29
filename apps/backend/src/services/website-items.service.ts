import { prisma } from '@propgroup/db';
import { logger } from '../utils/logger.js';
import { normalisePhone } from './messaging-intake.service.js';

/**
 * A client was dealt with (a Sort decision, a logged call, a reply): the
 * website forms that brought them in are dealt with too.
 *
 * Every inquiry and contact message already becomes a client
 * (`website-intake.service.ts`) and so reaches Sort. But the form row itself
 * kept its own "new" state, so the Inquiries and Contact messages badges stayed
 * lit for people the team had already answered, and each person had to be
 * cleared twice in two places. Matched on email, then on phone digits, the same
 * way the intake matched them to the client.
 *
 * New inquiries move to IN_PROGRESS (someone is on it, not necessarily
 * replied); unread contact messages are marked read. Never fails the caller.
 */
export async function markWebsiteItemsHandled(leadId: string): Promise<void> {
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      select: { email: true, phone: true, whatsapp: true, waId: true },
    });
    if (!lead) return;
    const email = lead.email?.trim().toLowerCase() || null;
    const phones = new Set(
      [lead.phone, lead.whatsapp, lead.waId].map((p) => normalisePhone(p)).filter((p): p is string => Boolean(p))
    );
    if (!email && phones.size === 0) return;

    // Few are ever new at once, so read them and compare phones in code: a
    // phone typed into a form ("03 123 456", "+961 3…") never equals in SQL.
    const matches = (row: { email: string | null; phone: string | null }) =>
      (email && row.email?.trim().toLowerCase() === email) ||
      (row.phone ? phones.has(normalisePhone(row.phone) ?? '') : false);

    const [inquiries, messages] = await Promise.all([
      prisma.propertyInquiry.findMany({ where: { status: 'NEW' }, select: { id: true, email: true, phone: true }, take: 500 }),
      prisma.contactMessage.findMany({ where: { isRead: false }, select: { id: true, email: true, phone: true }, take: 500 }),
    ]);
    const inquiryIds = inquiries.filter(matches).map((r) => r.id);
    const messageIds = messages.filter(matches).map((r) => r.id);

    await Promise.all([
      inquiryIds.length
        ? prisma.propertyInquiry.updateMany({ where: { id: { in: inquiryIds } }, data: { status: 'IN_PROGRESS' } })
        : null,
      messageIds.length
        ? prisma.contactMessage.updateMany({ where: { id: { in: messageIds } }, data: { isRead: true } })
        : null,
    ]);
  } catch (err) {
    logger.error('Could not clear website items for a client', { leadId, error: (err as Error).message });
  }
}
