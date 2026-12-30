/**
 * Plain-text checks for the chat assistant: what a client's message asks, and
 * whether a reply answers it truthfully. Nothing here touches the database or
 * a model, so each rule can be tried on its own.
 */

/** The pause reason that means a person switched the assistant off for a chat. */
export const PAUSED_BY_TEAM = 'Paused by the team';

/** The ready-made first message of a click-to-WhatsApp ad, as phones word it in each language. */
export const AD_GREETING = /can i get more info(?:rmation)? on this|i'?d like info on|مزيد من المعلومات حول هذا|quiero más información|plus d'informations sur|daha fazla bilgi/i;

/**
 * Lower-case letters and digits with single spaces, accents and punctuation
 * gone — so "Tonino Residence", "TONINO-RESIDENCE" and "Tonino  Résidence!"
 * all match the same project.
 */
export function plain(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const latinDigits = (text: string): string =>
  text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

// ── Which project ────────────────────────────────────────────────────────────

const stem = (word: string): string => (word.length > 3 ? word.replace(/s$/, '') : word);
const BUILDING_NOUN = new Set(['residence', 'tower', 'building', 'complex', 'resort', 'heights', 'height', 'plaza', 'suite', 'garden', 'park', 'house']);
/** Words a title shares with ordinary sentences, so they never identify a project alone. */
const EVERYDAY = new Set('a an the in of for at on with and by to new modern luxury luxurious premium apartment flat studio villa duplex penthouse project investment property sale rent sea view city beach furnished spacious first prime ready bedroom batumi tbilisi georgia lebanon beirut'.split(' '));

/**
 * Whether a client's words name this project. People write "silk tower batumi"
 * for "SILK TOWERS BATUMI" and just "phirosmani" for "PHIROSMANI RESIDENCE".
 */
export function namesProject(text: string, title: string): boolean {
  const said = ` ${plain(text).split(' ').map(stem).join(' ')} `;
  const words = plain(title).split(' ').filter(Boolean).map(stem);
  if (words.join(' ').length < 4) return false;
  if (said.includes(` ${words.join(' ')} `)) return true;
  if (words.length < 2 || EVERYDAY.has(words[0]) || EVERYDAY.has(words[1])) return false;
  if (words.length >= 3 && said.includes(` ${words[0]} ${words[1]} `)) return true;
  return words[0].length >= 7 && BUILDING_NOUN.has(words[1]) && said.includes(` ${words[0]} `);
}

// ── Price by size ────────────────────────────────────────────────────────────

export interface SizePrice {
  /** 0 is a studio. */
  bedrooms: number;
  price: number;
  /** "$212,106" */
  priceText: string;
  area: number | null;
}

const BED = '(?:bed(?:room)?s?|br|bdrs?|bhk|chambres?|ghoraf|ghorfe\\w*|ghoref|oda|ouwad|غرف(?:ة|ه)?|نوم)';
const COUNT = '(?:[1-6]|one|two|three|four)';
const NUMBER_WORD: Record<string, number> = { one: 1, two: 2, three: 3, four: 4 };
const SIZES = new RegExp(`(?<![\\d.,$])\\b(${COUNT})(?:\\s*(?:and|or|&|/|,|et|ou|w|aw|و|أو|-)\\s*(${COUNT}))?[\\s-]*${BED}(?![a-z])`, 'gi');

/** The bedroom counts a message asks about: "2 bedroom / 1 bedroom" is [1, 2], "studio" is [0]. */
export function askedBedrooms(text: string): number[] {
  const t = latinDigits(text).toLowerCase();
  const out = new Set<number>();
  if (/\bstudios?\b|ستوديو|استوديو/.test(t)) out.add(0);
  for (const m of t.matchAll(SIZES)) {
    for (const n of [m[1], m[2]]) if (n) out.add(NUMBER_WORD[n] ?? Number(n));
  }
  if (/ghorf?t[ae]?in|غرفتين/.test(t)) out.add(2);
  if (/ghorfet nom|غرفة نوم/.test(t) && out.size === 0) out.add(1);
  return [...out].sort((a, b) => a - b);
}

/** Asks what something costs. */
export const asksPrice = (text: string): boolean =>
  /\b(?:prices?|cost|how much|prix|combien|2adde\w*|adde\w*|addes?h|se3r\w*|se3er|bi kam|kam)\b|سعر|أسعار|اسعار|قديش|بكم|كم/i.test(text);

export const sizeName = (bedrooms: number): string => (bedrooms === 0 ? 'studio' : `${bedrooms}-bedroom`);

/** Every amount in a text, "$212,106", "212 106" and "212k" alike. */
function amounts(text: string): number[] {
  const t = latinDigits(text).replace(/(\d)[,.\s\u00a0\u202f٬](?=\d{3}(?!\d))/g, '$1');
  return [...t.matchAll(/(\d+(?:\.\d+)?)\s?(k\b)?/gi)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
}

const saysPrice = (text: string, price: number): boolean =>
  amounts(text).some((n) => Math.abs(n - price) <= price * 0.01);

const NOT_LISTED = /colleague|confirm|check(?:ing)? (?:on|with|for)|not listed|no .{0,25}(?:listed|available)|(?:don'?t|do not) have|coll[eè]gue|v[eé]rifi|pas (?:de|disponible)|zamil|n2akked|ne2akkad|nekkad|nshouf|ma 3anna|ma fi|mish mawjoud|زميل|نتأكد|منتأكد|ما عنا|ما في/i;

/** What is wrong with how a reply prices the sizes the client asked about, as corrections. */
export function sizeProblems(reply: string, asked: number[], sizes: SizePrice[]): string[] {
  if (!asked.length || !sizes.length) return [];
  const out: string[] = [];
  const listed = asked.map((n) => sizes.find((s) => s.bedrooms === n)).filter((s): s is SizePrice => Boolean(s));
  const missing = asked.filter((n) => !sizes.some((s) => s.bedrooms === n));
  const unsaid = listed.filter((s) => !saysPrice(reply, s.price));
  if (unsaid.length) {
    out.push(`They asked the price of a specific size. Give exactly: ${unsaid.map((s) => `${sizeName(s.bedrooms)} from ${s.priceText}${s.area ? ` (${s.area} m²)` : ''}`).join(', ')}. Remove any other starting price given for ${unsaid.length > 1 ? 'those sizes' : 'that size'}.`);
  }
  if (missing.length && !NOT_LISTED.test(reply)) {
    out.push(`Give no price for the ${missing.map(sizeName).join(' or ')}: none is listed now. Say in a few words that a colleague will confirm it.`);
  }
  return out;
}

// ── "On the sea" ─────────────────────────────────────────────────────────────

const SEAFRONT = /\b(?:sea|beach|water|ocean)[\s-]?front\b|\b(?:first|1st)[\s-]line\b|\b(?:right|directly|located) (?:on|by) the (?:sea|beach|water|coast)\b|\bon the (?:beach|seaside)\b|front de mer|pieds dans l.eau|\bawwal khat\b|أول خط|اول خط|على البحر مباشرة|واجهة بحرية/i;
/** "5 minutes from the seafront" is a distance, not a claim to be on it. */
const NEAR_IT = /\b(?:from|to|near|towards?|close to|steps from)\s+(?:the\s+)?(?:\w+\s+)?(?:(?:sea|beach|water|ocean)[\s-]?front|beach)\b/gi;

export const claimsSeafront = (text: string): boolean => SEAFRONT.test(text.replace(NEAR_IT, ' '));

// ── Links and hellos ─────────────────────────────────────────────────────────

const OURS_OR_MAP = /^https?:\/\/(?:[\w-]+\.)*(?:propgrp\.com|propgrouplb\.com|maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google\.\w+|google\.[\w.]+\/maps)(?:[/?#]|$)/i;

/** A link to somewhere else (an Instagram post, another portal), which the assistant cannot open. */
export function outsideLink(text: string): string | null {
  if (AD_GREETING.test(text)) return null;
  const links = text.match(/https?:\/\/[^\s<>"]+/gi) ?? [];
  return links.find((u) => !OURS_OR_MAP.test(u)) ?? null;
}

const HELLO_ENGLISH = /^(?:(?:hi+|hello+|hey+|good (?:morning|afternoon|evening)|there|sir|dear)[\s,!.👋🙂😊]*)+$/iu;
const HELLO_ARABIZI = /^(?:(?:marhaba|mar7aba|mar7aban|ahla|ahlan|salam|kifak|kifik|kifkon|sabaho|bonsoir ya)[\s,!.?👋🙂😊]*)+$/iu;

/** A message that is only a hello, and the language to answer it in. */
export function plainHello(text: string): 'english' | 'arabizi' | null {
  const t = text.trim();
  if (!t || t.length > 40) return null;
  return HELLO_ENGLISH.test(t) ? 'english' : HELLO_ARABIZI.test(t) ? 'arabizi' : null;
}

// ── Payment plans ────────────────────────────────────────────────────────────

/** Talks about how a property is paid for. */
export const mentionsPayment = (text: string): boolean =>
  /\bpayments?\b|\bpay(?:ing)?\b|\binstal?lments?\b|down ?payment|\bdeposit\b|\bpaiement\b|\bacompte\b|ta2s[ie]e?t|\bta2sit|\bde2?f3a|\bdaf3a|\bdaf3\b|\bdef3a|تقسيط|أقساط|اقساط|دفعة|الدفع|دفع/i.test(text);

/** Month counts in a text, "3 years" as 36. "36–48 months" is both. */
export function monthCounts(text: string): number[] {
  const t = latinDigits(text);
  const out: number[] = [];
  const unit = '(months?|mos?\\b|mois|shah?e?r|ch?ha?h?r|ash?hor|شهر|أشهر|اشهر|years?|yrs?|ans\\b|sne+n?\\b|sene\\b|سنة|سنوات|سنين)';
  for (const m of t.matchAll(new RegExp(`(\\d{1,3})(?:\\s*(?:-|–|to|or|/)\\s*(\\d{1,3}))?[\\s-]*${unit}`, 'gi'))) {
    const by = /^(?:y|ans|sn|se|سن)/i.test(m[3]) ? 12 : 1;
    for (const n of [m[1], m[2]]) if (n) out.push(Number(n) * by);
  }
  return out;
}

const percents = (text: string): number[] =>
  [...latinDigits(text).matchAll(/(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s?[%٪]/g)].flatMap((m) => [m[1], m[2]].filter(Boolean).map(Number));

const clauses = (text: string): string[] => text.split(/(?<=[.!?؟])\s+|[\n;،]|,\s/).filter((c) => c.trim());

/**
 * Payment terms in a reply that are not in `source` (the property's plans, plus
 * anything a colleague said). A client was told "70% on completion" and, nine
 * seconds later, "70% over 48 months" — a number that was nowhere.
 */
export function paymentProblems(reply: string, plans: string[], alsoSaid = ''): string[] {
  if (!mentionsPayment(reply)) return [];
  const source = [...plans, alsoSaid].join('\n');
  const months = new Set(monthCounts(source));
  const shares = new Set(percents(source).flatMap((n) => [n, 100 - n]));
  const paying = clauses(reply).filter((c) => !YIELD.test(c));
  const wrongMonths = paying.flatMap(monthCounts).filter((n) => !months.has(n));
  const wrongShares = paying.flatMap(percents).filter((n) => n > 0 && n < 100 && !shares.has(n));
  if (!wrongMonths.length && !wrongShares.length) return [];
  return [
    plans.length
      ? `The payment terms are wrong. The only plans are: ${plans.join('; ')}. State them exactly like that, with no other percentage or number of months.`
      : 'Remove every payment percentage and number of months: none is on file for this property. Say a colleague will confirm the payment plan.',
  ];
}

/** Repeats the payment terms our previous message just gave. */
export function repeatsPayment(reply: string, previous: string): boolean {
  if (!mentionsPayment(reply) || !mentionsPayment(previous)) return false;
  const before = new Set(percents(previous));
  return percents(reply).some((n) => before.has(n));
}

// ── Rental yield ─────────────────────────────────────────────────────────────

/** The owner's ceiling: no yield above this is ever quoted, whatever a page says. */
export const MAX_YIELD = 8;
export const YIELD_WORDING = `up to about ${MAX_YIELD}% a year, an estimate based on market studies and not guaranteed`;
const YIELD = /\byields?\b|\broi\b|\breturns?\b|\brental income\b|\brendement\b|3a2e?d|مردود|عائد/i;
const ESTIMATE = /estimat|expected|studies|not guaranteed|estim[ée]|pr[eé]vu|[ée]tudes|mish madmoun|mutawa22a3|metwa22a3|ta2diri|dirase|متوقع|تقدير|دراسات|مش مضمون/i;

/** What is wrong with the yield a reply quotes, as corrections. */
export function yieldProblems(text: string): string[] {
  const quoting = clauses(text).filter((c) => YIELD.test(c) && !mentionsPayment(c) && percents(c).length);
  if (!quoting.length) return [];
  const out: string[] = [];
  if (quoting.some((c) => percents(c).some((n) => n > MAX_YIELD))) out.push(`Replace the yield or ROI figure with: ${YIELD_WORDING}. Give no higher figure.`);
  else if (!ESTIMATE.test(text)) out.push('Say the yield is an estimate based on market studies and not guaranteed. Never something they will get.');
  return out;
}

// ── Registration ─────────────────────────────────────────────────────────────

/** Asks about registering the property ("tesjil"), or what is paid on top of the price. */
export const asksRegistration = (text: string): boolean =>
  /\btas?e?ji+l+\w*|\btes+ji+l+\w*|\bregist(?:er|ration|ry)\w*|\btitle deed\b|\b(?:hidden|extra|additional|closing|other)\s+(?:fees?|costs?|charges?)\b|\btabo\b|\btapu\b|\benregistrement\b|\bfrais\b|\brsoum\b|\brousoum\b|تسجيل|رسوم|طابو/i.test(text);

/** Asks what it rents for. */
export const asksRent = (text: string): boolean =>
  /\b[btynm]\w{0,4}[ae]j+ar\w*|\bijar\w*|\bhow much .{0,25}\brent|\brent(?:al)? (?:income|price|for)\b|تأجير|بيتأجر|بتتأجر|إيجار|ايجار/i.test(text);

// ── "A colleague will…" ──────────────────────────────────────────────────────

const COLLEAGUE = /\b(?:a|my|our|one of (?:my|our)) (?:colleagues?|team ?mates?)\b|\b(?:the|our) team (?:will|can)\b|\b(?:un|notre) coll[eè]gue\b|\bzamil\w*|\bzmil\w*|\b7ada mn (?:l )?(?:team|maktab)|زميل|حدا من (?:الفريق|المكتب)/i;
/** Tells the client a person will deal with something, so a person has to be told. */
export const promisesColleague = (text: string): boolean => COLLEAGUE.test(text);

/** A short yes or fragment that is often followed straight away by the rest of the thought. */
export const looksUnfinished = (text: string): boolean => {
  const t = text.trim();
  return t.length > 0 && t.length <= 25 && !/[?؟]$/.test(t);
};
