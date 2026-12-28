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
