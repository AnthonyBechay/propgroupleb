import { asPlans, planLine, planTitle } from '../utils/payment-plans.js';
import { prisma } from '@propgroup/db';
import { FLAT_PROPERTY_INCLUDE } from '../routes/properties.js';
import { mapBuildingToProperty } from '../utils/property-mapper.js';

/**
 * The public catalogue, as something that can be offered to a client in chat.
 *
 * Everything returned here is already on the public websites. That is the
 * whole point of the narrow `CatalogueCard` shape: owner, commission, internal
 * notes and the seller's own figures are never loaded into it, so nothing
 * downstream — a model, a message template, a broker in a hurry — can send
 * them by mistake.
 *
 * The two markets are sold differently and a card says which it is:
 *   - Abroad (Georgia) we sell PROJECTS. One card is a development with a range
 *     of units and a "from" price, always for purchase.
 *   - Lebanon is sold PROPERTY BY PROPERTY. One card is one apartment or shop,
 *     either for sale or for rent — never interchangeable.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export type { Market } from '../utils/market.js';
import { countryLabel, type Market } from '../utils/market.js';
import { namesProject, plain, type SizePrice, MAX_YIELD, YIELD_WORDING } from '../utils/chat-text.js';
import { cut } from '../utils/text.js';
export type Deal = 'SALE' | 'RENT';

export interface CatalogueQuery {
  market: Market;
  /** Buying or renting. Abroad there is only SALE. */
  deal?: Deal | null;
  /** Free text: a city, district or project name. */
  area?: string | null;
  minBeds?: number | null;
  /** For RENT this is the rent per period, not a purchase budget. */
  budgetMax?: number | null;
  /** APARTMENT, STUDIO, VILLA, … */
  kind?: string | null;
  /** Only stock that is built and can be handed over now. */
  readyOnly?: boolean;
  limit?: number;
}

export interface CatalogueCard {
  buildingId: string;
  ref: string;
  title: string;
  location: string;
  /** A development with several units, rather than one property. */
  isProject: boolean;
  deal: Deal;
  type: string | null;
  bedrooms: string | null;
  areaSqm: string | null;
  price: number;
  currency: string;
  /** The cheapest unit of several — shown as "from". */
  priceFrom: boolean;
  /** RENT only: MONTHLY, QUARTERLY, YEARLY. */
  rentPeriod: string | null;
  image: string | null;
  url: string;
  /** Built and handed over now, or still being built. */
  readiness: 'ready' | 'off-plan';
  /** Off-plan: when it is due, "2027-06". */
  handover: string | null;
}

function siteUrl(market: Market): string {
  const base =
    market === 'LEBANON'
      ? process.env.FRONTEND_URL || 'https://propgrouplb.com'
      : process.env.INTERNATIONAL_SITE_URL || 'https://propgrp.com';
  return base.replace(/\/$/, '');
}

const range = (min: unknown, max: unknown, unit = ''): string | null => {
  if (typeof min !== 'number') return null;
  return typeof max === 'number' && max !== min ? `${min}–${max}${unit}` : `${min}${unit}`;
};

/** Every live listing on a building or its units. */
function liveListings(building: any): any[] {
  return [...(building.listings ?? []), ...(building.units ?? []).flatMap((u: any) => u.listings ?? [])];
}

function toCard(building: any): CatalogueCard | null {
  const p = mapBuildingToProperty(building, { detail: false }) as Record<string, any>;
  if (p.availabilityStatus !== 'AVAILABLE') return null;
  if (!p.referenceCode || !p.slug || !(p.price > 0)) return null;

  const market: Market = p.country === 'LEBANON' ? 'LEBANON' : 'INTERNATIONAL';
  // The price on the card is the cheapest live listing's when there is one, so
  // the card's sale-or-rent has to come from that same listing.
  const listings = liveListings(building);
  const cheapest = listings.reduce<any>(
    (best, l) => (Number(l.price) > 0 && (!best || Number(l.price) < Number(best.price)) ? l : best),
    null
  );
  const deal: Deal = cheapest?.intent === 'FOR_RENT' ? 'RENT' : 'SALE';
  // The link must open for the client. "Live" here means not HIDDEN, but the
  // public page opens only PUBLIC listings — an ELITE_ONLY one was sent as a
  // link that 404'd. Prefer the priced listing when it is public, else the
  // cheapest public one of the same deal type, else any public one.
  const isPublic = (l: any) => l.visibility === 'PUBLIC';
  const linkListing =
    (cheapest && isPublic(cheapest) ? cheapest : null) ??
    listings
      .filter((l) => isPublic(l) && (l.intent === 'FOR_RENT') === (deal === 'RENT'))
      .sort((a, b) => Number(a.price) - Number(b.price))[0] ??
    listings.find(isPublic) ??
    null;
  // Abroad, an off-plan development (or one still sold as repeatable types) is
  // a project; a ready apartment there is one property, like a Lebanese flat.
  const soldAsTypes = (building.units ?? []).some((u: any) => u.isUnitType);
  const isProject =
    (market !== 'LEBANON' && (building.status === 'OFF_PLAN' || soldAsTypes)) ||
    building.kind === 'PROJECT' || (p.unitCount ?? 0) > 1;

  return {
    buildingId: building.id,
    ref: p.referenceCode,
    title: p.title,
    location: [p.district, p.city].filter(Boolean).join(', '),
    isProject,
    deal,
    type: p.propertyType ?? null,
    bedrooms: range(p.minBedrooms, p.maxBedrooms),
    areaSqm: range(p.minArea, p.maxArea, ' m²'),
    price: p.price,
    currency: p.currency || 'USD',
    priceFrom: isProject && (p.unitCount ?? 0) > 1,
    rentPeriod: deal === 'RENT' ? cheapest?.rentPeriod ?? 'MONTHLY' : null,
    image: typeof p.images?.[0] === 'string' && /^https:\/\//.test(p.images[0]) ? p.images[0] : null,
    // Lebanon's site shows properties by listing (/listings/<listing slug>);
    // /property/<building slug> there only redirects to a listing address that
    // does not exist. Abroad, the Georgia site shows projects by building slug.
    url:
      market === 'LEBANON'
        ? linkListing?.slug
          ? `${siteUrl(market)}/listings/${linkListing.slug}`
          : `${siteUrl(market)}/listings`
        : `${siteUrl(market)}/property/${p.slug}`,
    ...readinessOf(p),
  };
}

const month = (value: unknown): string | null => {
  const d = value ? new Date(value as string) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 7) : null;
};

/** Off-plan until its handover date has passed; new builds and resales are ready. */
function readinessOf(p: Record<string, any>): { readiness: 'ready' | 'off-plan'; handover: string | null } {
  const due = p.investmentData?.handoverDate ?? p.investmentData?.completionDate ?? null;
  const dueMonth = month(due);
  if (p.status !== 'OFF_PLAN') return { readiness: 'ready', handover: null };
  if (due && new Date(due).getTime() < Date.now()) return { readiness: 'ready', handover: null };
  return { readiness: 'off-plan', handover: dueMonth };
}

/**
 * One reply reads the catalogue several times over — the ad's project, the
 * preferred list, the place names, then each search. It is the same stock each
 * time, so it is held for a minute rather than re-queried with every unit and
 * option attached.
 */
const CACHE_MS = 60_000;
const marketCache = new Map<Market, { at: number; cards: CatalogueCard[] }>();

/** Public, available stock in one market. */
async function loadMarket(market: Market): Promise<CatalogueCard[]> {
  const hit = marketCache.get(market);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.cards;
  const cards = await queryMarket(market);
  marketCache.set(market, { at: Date.now(), cards });
  return cards;
}

async function queryMarket(market: Market): Promise<CatalogueCard[]> {
  const buildings = await prisma.building.findMany({
    where: {
      visibility: 'PUBLIC',
      // International is "not Lebanon", never a fixed list of countries.
      country: market === 'LEBANON' ? 'LEBANON' : { not: 'LEBANON' },
    },
    include: FLAT_PROPERTY_INCLUDE,
    orderBy: [{ featured: 'desc' }, { createdAt: 'desc' }],
    take: 500,
  });
  return buildings.map(toCard).filter((c): c is CatalogueCard => c !== null);
}

/**
 * Stock that fits what a client asked for, best fit first.
 *
 * A budget is a ceiling with a little give (10%) — nobody thanks you for
 * hiding the flat that is $3,000 over. Price, type and bedrooms are derived
 * values, so they are tested here rather than in SQL.
 */
export async function searchCatalogue(query: CatalogueQuery): Promise<CatalogueCard[]> {
  const needle = query.area?.trim().toLowerCase() || null;
  const kind = query.kind?.trim().toUpperCase() || null;
  const budget = query.budgetMax && query.budgetMax > 0 ? query.budgetMax : null;
  // Abroad everything is for purchase; in Lebanon, buying unless told otherwise.
  const deal: Deal = query.market === 'LEBANON' && query.deal === 'RENT' ? 'RENT' : 'SALE';

  const matches = (await loadMarket(query.market)).filter((c) => {
    if (c.deal !== deal) return false;
    if (budget && c.price > budget * 1.1) return false;
    // A project holds many unit types; its headline type is only the smallest.
    if (kind && !c.isProject && c.type && c.type !== kind) return false;
    if (query.minBeds) {
      const most = Number(c.bedrooms?.split('–').pop());
      if (Number.isFinite(most) && most < query.minBeds) return false;
    }
    if (needle && ![c.title, c.location].join(' ').toLowerCase().includes(needle)) return false;
    if (query.readyOnly && c.readiness !== 'ready') return false;
    return true;
  });

  // Closest to the budget first: the client asked for "up to X", and the best
  // answer to that is rarely the cheapest thing on the books.
  if (budget) matches.sort((a, b) => Math.abs(budget - a.price) - Math.abs(budget - b.price));

  return matches.slice(0, query.limit ?? 6);
}

/**
 * The countries we have live stock in outside Lebanon, as names: ["Georgia"],
 * then ["Bulgaria", "Georgia"] the day a Bulgarian project is published. The
 * chat assistant says these instead of a country written into its prompt.
 */
export async function internationalCountries(): Promise<string[]> {
  const rows = await prisma.building.findMany({
    where: { visibility: 'PUBLIC', country: { not: 'LEBANON' } },
    distinct: ['country'],
    select: { country: true },
  });
  return rows.map((r) => countryLabel(r.country)).filter(Boolean).sort();
}

/**
 * The place and project names we actually have stock under. Given to the chat
 * assistant so that a name half-heard in a voice note ("Batroun"? "Batumi"?)
 * resolves to somewhere real rather than to a confident guess.
 */
export async function marketNames(market: Market): Promise<{ places: string[]; projects: string[] }> {
  const cards = await loadMarket(market);
  const places = new Set<string>();
  for (const c of cards) for (const part of c.location.split(',')) if (part.trim()) places.add(part.trim());
  return {
    places: [...places].slice(0, 40),
    projects: cards.filter((c) => c.isProject).map((c) => c.title).slice(0, 40),
  };
}

/** Cards for specific reference codes, in the order asked for. */
export async function cardsByRef(refs: string[]): Promise<CatalogueCard[]> {
  const wanted = [...new Set(refs.map((r) => r.trim().toUpperCase()).filter(Boolean))].slice(0, 6);
  if (wanted.length === 0) return [];
  const buildings = await prisma.building.findMany({
    where: { ref: { in: wanted }, visibility: 'PUBLIC' },
    include: FLAT_PROPERTY_INCLUDE,
  });
  const cards = new Map<string, CatalogueCard>();
  for (const b of buildings) {
    const card = toCard(b);
    if (card) cards.set(card.ref.toUpperCase(), card);
  }
  return wanted.map((r) => cards.get(r)).filter((c): c is CatalogueCard => Boolean(c));
}

/**
 * Projects an advert was about, found by name. An ad for "Tonino Residence"
 * already says which project the client is asking about — nobody should have
 * to ask them again.
 */
export async function projectsNamedIn(text: string | null | undefined, market: Market): Promise<CatalogueCard[]> {
  const haystack = plain(text);
  if (!haystack) return [];
  return (await loadMarket(market))
    .filter((c) => {
      const title = plain(c.title);
      // The name as written in the CRM, or its reference code ("PG-1059").
      return (title.length >= 4 && haystack.includes(title)) || haystack.includes(plain(c.ref));
    })
    .slice(0, 3);
}

/**
 * The project a client named in their own words, in either market. Looser than
 * `projectsNamedIn`: "silk tower batumi price" is about SILK TOWERS BATUMI.
 */
export async function projectsClientNamed(text: string): Promise<Array<{ card: CatalogueCard; market: Market }>> {
  if (!plain(text)) return [];
  const found: Array<{ card: CatalogueCard; market: Market }> = [];
  for (const market of ['INTERNATIONAL', 'LEBANON'] as const) {
    for (const card of await loadMarket(market)) {
      if (card.isProject && namesProject(text, card.title)) found.push({ card, market });
    }
  }
  return found.slice(0, 2);
}

/** Units that cannot be sold to this client, whatever their listing says. */
const HIDDEN_UNIT = new Set(['SOLD', 'RESERVED', 'OFF_MARKET', 'RENTED', 'OWNER_OCCUPIED']);
const yieldOf = (inv: Record<string, any>): string | undefined => {
  const figures = [inv.rentalYield, inv.expectedROI].map(Number).filter((n) => n > 0);
  if (!figures.length) return undefined;
  const lowest = Math.min(...figures);
  return lowest >= MAX_YIELD ? YIELD_WORDING : `about ${lowest}% a year, an estimate based on market studies and not guaranteed`;
};
const NOT_A_HOME = new Set(['SHOP', 'OFFICE', 'LAND_PARCEL']);

export interface PropertyFacts {
  ref: string;
  title: string;
  country: string | null;
  sizes: SizePrice[];
  /** Every way to pay for it that is on file, each as one phrase. */
  plans: string[];
  /** Average monthly rent, only when the office entered one. */
  rent: string | null;
  text: string;
}

/** "30% down, the rest over 36 months", from the plans, the investment sheet, or failing both the finishes. */
function paymentPlansOf(building: any, p: Record<string, any>): string[] {
  const inv = (p.investmentData ?? {}) as Record<string, any>;
  const out = new Set<string>();
  for (const plan of asPlans(building.paymentPlans)) {
    const terms = plan.kind === 'CASH' ? '' : planLine(plan);
    const about = typeof plan.description === 'string' ? cut(plan.description.trim(), 160) : '';
    if (terms || about) out.add([terms, about].filter(Boolean).join(' — '));
  }
  if (typeof inv.paymentPlan === 'string' && inv.paymentPlan.trim()) out.add(cut(inv.paymentPlan.trim(), 200));
  if (out.size === 0) {
    for (const u of p.units ?? []) for (const o of u.options ?? []) {
      const share = Number(o.initialPayment);
      if (share > 0 && share <= 100) out.add(`${share}% first payment`);
    }
  }
  return [...out];
}

/**
 * What a reply about a property is checked against: the cheapest price of each
 * size, and everything its page says. The "from" price is the smallest unit's:
 * a client asking for a 1-bedroom was once quoted a studio's.
 */
export async function propertyFacts(ref: string): Promise<PropertyFacts | null> {
  const building = await prisma.building.findFirst({
    where: { ref: ref.trim().toUpperCase().replace(/^(PG-\d+)-\d+$/, '$1'), visibility: 'PUBLIC' },
    include: FLAT_PROPERTY_INCLUDE,
  });
  const card = building ? toCard(building) : null;
  if (!building || !card) return null;
  const p = mapBuildingToProperty(building, { detail: true }) as Record<string, any>;
  const rawUnits = new Map((building as any).units.map((u: any) => [u.id, u]));
  const cheapest = new Map<number, SizePrice>();
  for (const u of card.deal === 'SALE' ? (p.units as Array<Record<string, any>>) : []) {
    const raw = rawUnits.get(u.id) as any;
    if (u.availabilityStatus !== 'AVAILABLE' || HIDDEN_UNIT.has(raw?.lifecycle) || NOT_A_HOME.has(raw?.kind)) continue;
    // With no bedroom count on file, only something studio-sized is a studio.
    if (raw?.bedrooms == null && raw?.kind !== 'STUDIO' && !(u.area > 0 && u.area <= 45)) continue;
    const listing = (raw?.listings ?? []).find((l: any) => l.intent !== 'FOR_RENT' && Number(l.price) > 0);
    const options = (u.options as Array<Record<string, any>>)
      .map((o) => ({ price: o.pricePerSqm * (u.area || 0), currency: o.currency }))
      .filter((o) => o.price > 0)
      .sort((a, b) => a.price - b.price);
    const offer = listing ? { price: Number(listing.price), currency: listing.currency } : options[0];
    if (!offer) continue;
    const bedrooms = Number(u.bedrooms ?? 0);
    const price = Math.round(offer.price);
    const best = cheapest.get(bedrooms);
    if (best && best.price <= price) continue;
    const currency = offer.currency || card.currency;
    cheapest.set(bedrooms, {
      bedrooms, price, area: u.area || null,
      priceText: `${currency === 'USD' ? '$' : `${currency} `}${price.toLocaleString('en-US')}`,
    });
  }
  return {
    ref: card.ref,
    title: card.title,
    country: p.country ?? null,
    sizes: [...cheapest.values()].sort((a, b) => a.bedrooms - b.bedrooms),
    plans: paymentPlansOf(building, p),
    rent: Number(p.investmentData?.averageRentPerMonth) > 0 ? `$${Math.round(Number(p.investmentData.averageRentPerMonth)).toLocaleString('en-US')} a month` : null,
    text: [p.title, p.shortDescription, p.description, ...(p.highlightedFeatures ?? [])].filter(Boolean).join('\n'),
  };
}

const PERIOD: Record<string, string> = { MONTHLY: 'month', QUARTERLY: 'quarter', YEARLY: 'year' };

export function formatPrice(card: CatalogueCard): string {
  const amount = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(card.price);
  const symbol = card.currency === 'USD' ? '$' : `${card.currency} `;
  const period = card.deal === 'RENT' ? ` / ${PERIOD[card.rentPeriod ?? 'MONTHLY'] ?? 'month'}` : '';
  return `${card.priceFrom ? 'from ' : ''}${symbol}${amount}${period}`;
}

/** One listing as a few lines of message text — the same facts as the public page. */
export function cardCaption(card: CatalogueCard): string {
  const size = card.isProject
    ? [card.bedrooms ? `${card.bedrooms === '0' ? 'studios' : `${card.bedrooms} bed`}` : null, card.areaSqm]
    : [card.bedrooms ? (card.bedrooms === '0' ? 'studio' : `${card.bedrooms} bed`) : null, card.areaSqm];
  return [
    `${card.title} (${card.ref})`,
    [card.location, ...size].filter(Boolean).join(' · '),
    `${card.deal === 'RENT' ? 'For rent' : card.isProject ? 'Units' : 'For sale'}: ${formatPrice(card)}`,
    card.url,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Everything the public page says about one property, for the chat assistant
 * to answer "is it ready?", "is there a monthly plan?", "what sizes are there?"
 * — questions the one-line card cannot, which made it hand over clients it
 * could have answered.
 *
 * Built from the same mapped payload the websites render, so it holds nothing
 * the public page does not: no owner, no internal notes, no sold price, no
 * commission. Units that are sold, reserved or off the market are left out.
 * `ref` may be a unit's code ("PG-1059-2"), which finds its building.
 */
const viewWords = (views: string[], join: string) => views.map((v) => (v === 'PANORAMIC' ? 'panoramic sea' : v.toLowerCase())).join(join);

/** Whether a finish comes furnished, for the names the office uses. Unknown names stay unknown. */
const finishIsFurnished = (name: unknown): boolean | undefined =>
  typeof name !== 'string' ? undefined : /turn.?key/i.test(name) ? true : /(black|white).?frame/i.test(name) ? false : undefined;

export async function propertyDetails(ref: string): Promise<Record<string, unknown> | null> {
  const code = ref.trim().toUpperCase();
  const buildingRef = code.replace(/^(PG-\d+)-\d+$/, '$1');
  const building = await prisma.building.findFirst({
    where: { ref: buildingRef, visibility: 'PUBLIC' },
    include: FLAT_PROPERTY_INCLUDE,
  });
  if (!building) return null;
  const card = toCard(building);
  if (!card) return null;
  const p = mapBuildingToProperty(building, { detail: true }) as Record<string, any>;
  const inv = (p.investmentData ?? {}) as Record<string, any>;
  const money = (n: unknown, currency = card.currency) =>
    typeof n === 'number' && n > 0 ? `${currency === 'USD' ? '$' : `${currency} `}${Math.round(n).toLocaleString('en-US')}` : null;
  const clip = (text: unknown, max: number) =>
    typeof text === 'string' && text.trim() ? (text.trim().length > max ? `${cut(text.trim(), max)}…` : text.trim()) : undefined;
  const plan = (value: unknown) => (value == null ? undefined : clip(typeof value === 'string' ? value : JSON.stringify(value), 400));

  const rawUnits = new Map((building as any).units.map((u: any) => [u.id, u]));
  const units = (p.units as Array<Record<string, any>>)
    .filter((u) => u.availabilityStatus === 'AVAILABLE' && !HIDDEN_UNIT.has((rawUnits.get(u.id) as any)?.lifecycle))
    .slice(0, 40)
    .map((u) => {
      const raw = rawUnits.get(u.id) as any;
      const listing = (raw?.listings ?? [])[0];
      return {
        ref: u.referenceCode ?? undefined,
        name: u.name,
        type: u.propertyType ?? undefined,
        bedrooms: u.bedrooms,
        bathrooms: u.bathrooms || undefined,
        // The price per m² is charged on the whole area, balcony included.
        area: u.area ? `${u.area} m²${u.livingArea && u.balconyArea ? ` in total (${u.livingArea} living + ${u.balconyArea} balcony)` : ''}` : undefined,
        floor: u.floor ?? undefined,
        views: raw?.views?.length ? raw.views.join(', ').toLowerCase() : undefined,
        features: raw?.features?.length ? raw.features.join(', ').toLowerCase() : undefined,
        // In a project the finish decides this, so a unit-level value would contradict it.
        furnishing: (u.options as unknown[]).length ? undefined : u.furnishingStatus ?? undefined,
        price: listing ? money(Number(listing.price), listing.currency) : undefined,
        // Abroad a unit is sold in finishes, each with its own price and plan.
        options: [...(u.options as Array<Record<string, any>>)].sort((a, b) => a.pricePerSqm - b.pricePerSqm).map((o) => ({
          finish: o.name,
          furnished: finishIsFurnished(o.name),
          view: Array.isArray(o.views) && o.views.length ? viewWords(o.views, ', ') : undefined,
          price: money(o.pricePerSqm * (u.area || 0), o.currency),
          pricePerSqm: money(o.pricePerSqm, o.currency),
          // Up to 100 is a percentage of the price. Above that, the old Georgian
          // catalogue's amount in money (see lib/initial-payment.ts on the web).
          firstPayment: Number(o.initialPayment) > 100 ? money(Number(o.initialPayment), o.currency) ?? undefined : Number(o.initialPayment) > 0 ? `${Number(o.initialPayment)}% of the price` : undefined,
          paymentPlan: plan(o.paymentPlanDetails),
          about: clip(o.description, 200),
        })),
      };
    });

  // "From $39,520" reads as the price of the project. It is one unit in one
  // finish, and a client asking "is the 39,500 furnished?" needs to hear which.
  const cheapest = (p.units as Array<Record<string, any>>)
    .filter((u) => u.availabilityStatus === 'AVAILABLE' && !HIDDEN_UNIT.has((rawUnits.get(u.id) as any)?.lifecycle))
    .flatMap((u) => (u.options as Array<Record<string, any>>).map((o) => ({ u, o, amount: o.pricePerSqm * (u.area || 0) })))
    .filter((x) => x.amount > 0)
    .sort((a, b) => a.amount - b.amount)[0];
  const priceNote = cheapest && Math.round(cheapest.amount) === Math.round(card.price)
    ? `${formatPrice(card).replace(/^from /, '')} is only ${cheapest.u.name} in ${cheapest.o.name}${cheapest.o.views?.length ? `, ${viewWords(cheapest.o.views, ' and ')} view` : ''}${finishIsFurnished(cheapest.o.name) === false ? ', not furnished' : ''}. Other finishes, views and sizes cost more: see units.`
    : undefined;

  const amenities = [
    ['hasPool', 'pool'], ['hasGym', 'gym'], ['hasGarden', 'garden'], ['hasSecurity', 'security'],
    ['hasElevator', 'elevator'], ['hasCentralAC', 'central AC'],
  ].filter(([k]) => p[k]).map(([, label]) => label);
  for (const [k, label] of [['hasConcierge', 'concierge'], ['hasGenerator', 'generator'], ['hasSolarPower', 'solar power'], ['hasRooftop', 'rooftop']] as const) {
    if ((building as any)[k]) amenities.push(label);
  }

  return {
    ref: card.ref,
    title: card.title,
    location: card.location,
    distanceToSea: typeof p.distanceToSea === 'number' ? `${p.distanceToSea.toLocaleString('en-US')} m` : undefined,
    price: formatPrice(card),
    priceNote,
    readiness: card.readiness === 'ready' ? 'ready — built, can be handed over now' : 'off-plan — still being built',
    handover: month(inv.handoverDate) ?? undefined,
    completion: month(inv.completionDate) ?? undefined,
    builtYear: p.builtYear ?? undefined,
    availableFrom: month(p.availableFrom) ?? undefined,
    about: clip(p.shortDescription, 300) ?? clip(p.description, 700),
    highlights: p.highlightedFeatures?.length ? p.highlightedFeatures : undefined,
    amenities: amenities.length ? amenities : undefined,
    parking: Number(p.parkingPrice) > 0 ? `optional, not included in the price: ${money(Number(p.parkingPrice), 'USD')} for one space` : undefined,
    paymentPlans: Array.isArray((building as any).paymentPlans) && (building as any).paymentPlans.length
      ? (building as any).paymentPlans.map((pp: any) => ({
          name: planTitle(pp), kind: pp.kind, terms: (pp.kind !== 'CASH' && planLine(pp)) || undefined,
          about: clip(pp.description, 200),
        }))
      : undefined,
    investment: Object.values(inv).some((v) => v != null && v !== false && !(Array.isArray(v) && v.length === 0)) ? {
      // Never more than MAX_YIELD, whatever is on the page: the owner's rule for chats.
      expectedRentalYield: yieldOf(inv),
      averageRentPerMonth: money(inv.averageRentPerMonth),
      minimumInvestment: money(inv.minInvestment),
      downPayment: inv.downPaymentPercentage != null ? `${inv.downPaymentPercentage}%` : undefined,
      installmentYears: inv.installmentYears ?? undefined,
      paymentPlan: plan(inv.paymentPlan),
      paymentPlanDetails: plan(inv.paymentPlanDetails),
      goldenVisa: inv.isGoldenVisaEligible ? `eligible${inv.goldenVisaMinAmount ? ` from ${money(inv.goldenVisaMinAmount)}` : ''}` : undefined,
      rentalIncomeFrom: month(inv.expectedRentalStart) ?? undefined,
    } : undefined,
    units: units.length ? units : undefined,
    page: card.url,
  };
}
