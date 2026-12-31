import { finishName, paymentPlansSchema, withTotalArea } from './unit-fields.js';
import { normaliseCountry } from './market.js';
import { cut } from './text.js';

/**
 * What the AI read in a picture or a message about a property, cleaned up.
 * Pure, so it can be tested without a model: nothing the model says reaches the
 * form unless it has the right shape and, for pasted text, its numbers are there.
 */

/** Is this number written in the text? "285,000", "285k", "0.285M", "28,6" and Arabic digits all count. */
export function saidIn(text: string, n: number): boolean {
  const plain = text
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/(\d)[,\s\u00a0'](?=\d{3}(?!\d))/g, '$1')
    .replace(/(\d),(?=\d{1,2}(?!\d))/g, '$1.');
  const has = (v: number, after = '(?!\\d|\\.[1-9])', source = plain) =>
    new RegExp(`(?<![\\d.])${String(v).replace('.', '\\.')}(?:\\.0+)?${after}`, 'i').test(source);
  if (has(n)) return true;
  if (n < 1000) return false;
  return has(n / 1000, '\\s*(?:k|thousand)')
    || has(n / 1e6, '\\s*(?:m|mln|million)(?![a-z\\u00b2])')
    || has(n, undefined, plain.replace(/(\d)\.(?=\d{3}(?!\d))/g, '$1'));
}

/** A fixed amount or a share that is not in the message is dropped: a made-up figure is worse than none. */
export function readPlans(raw: unknown, text: string | null) {
  const plans = paymentPlansSchema.safeParse(raw ?? []);
  if (!plans.success) return [];
  const said = (n: number | null | undefined) => (n && (text === null || saidIn(text, n)) ? n : null);
  return plans.data.map((p) => ({
    ...p,
    steps: (p.steps ?? []).map((s) => {
      const percent = said(s.percent);
      return { ...s, percent, amount: percent ? null : said(s.amount) };
    }),
  }));
}

const KINDS = ['APARTMENT', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'VILLA', 'TOWNHOUSE', 'SHOP', 'OFFICE', 'SHOWROOM', 'WAREHOUSE', 'RESTAURANT', 'CLINIC', 'WHOLE_BUILDING', 'LAND_PARCEL', 'STORAGE', 'PARKING'];
const VIEWS = ['SEA', 'PANORAMIC', 'MOUNTAIN', 'CITY'];
const AMENITIES = ['hasGenerator', 'hasSolarPower', 'hasElevator', 'hasSecurity', 'hasPool', 'hasGym', 'hasConcierge', 'hasGarden', 'hasRooftop', 'hasCentralAC'];
export const MAX_READ_UNITS = 40;

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const oneOf = (v: unknown, allowed: string[]) => (typeof v === 'string' && allowed.includes(v) ? v : null);

/** `text` is null when a picture was read: its numbers cannot be looked up here. */
export function readProperty(raw: Raw, text: string | null) {
  /** Figures left out because the text does not contain them. */
  const leftOut = new Set<string>();
  const words = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== 'null' ? cut(v.trim(), max) : null);
  const number = (v: unknown, label: string | null, max: number, min = 0): number | null => {
    const n = typeof v === 'string' ? Number(v.replace(/[,$\s]/g, '')) : v;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) return null;
    if (label && n && text !== null && !saidIn(text, n)) { leftOut.add(label); return null; }
    return n;
  };
  const whole = (v: unknown, max: number, min = 0) => { const n = number(v, null, max, min); return n === null ? null : Math.round(n); };
  const date = (v: unknown) => (typeof v === 'string' && /^20\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) ? v : null);

  const units = list(raw.units).filter(isRaw).slice(0, MAX_READ_UNITS).map((u) => {
    const size = withTotalArea({
      areaSqm: number(u.area, 'an area', 1_000_000, 1),
      livingAreaSqm: number(u.living, 'a living area', 1_000_000, 1),
      balconyAreaSqm: number(u.balcony, 'a balcony area', 1_000_000),
    });
    const area = size.areaSqm ?? 0;
    const kind = oneOf(u.kind, KINDS) ?? 'APARTMENT';
    return {
      kind,
      name: words(u.name, 80),
      bedrooms: kind === 'STUDIO' ? null : whole(u.bedrooms, 30),
      bathrooms: whole(u.bathrooms, 30),
      floor: whole(u.floor, 200, -10),
      ...size,
      intent: u.rent === true ? 'FOR_RENT' as const : 'FOR_SALE' as const,
      rentPeriod: oneOf(u.rentPeriod, ['MONTHLY', 'QUARTERLY', 'YEARLY']) ?? 'MONTHLY',
      currency: u.currency === 'LBP' ? 'LBP' as const : 'USD' as const,
      price: number(u.price, 'a price', 1e13, 1),
      pricePerSqm: number(u.pricePerSqm, 'a price per m²', 1e10, 1),
      finishes: list(u.finishes).filter(isRaw).slice(0, 12).flatMap((f) => {
        const perSqm = number(f.pricePerSqm, 'a price per m²', 1e10, 1);
        const total = number(f.total, 'a price', 1e13, 1);
        // The finish is stored per m²; a total is divided here, never by the model.
        const rate = perSqm ?? (total && area ? Math.round((total / area) * 100) / 100 : null);
        const name = words(f.name, 120);
        return rate ? [{ name: name ? finishName(name) : 'Standard', view: oneOf(f.view, VIEWS), pricePerSqm: rate }] : [];
      }),
    };
  }).filter((u) => u.name || u.areaSqm || u.price || u.finishes.length);

  const property = {
    title: words(raw.title, 160),
    country: normaliseCountry(raw.country),
    status: oneOf(raw.status, ['OFF_PLAN', 'NEW_BUILD', 'RESALE']),
    city: words(raw.city, 80),
    neighborhood: words(raw.area, 80),
    address: words(raw.address, 200),
    distanceToSea: whole(raw.distanceToSea, 1_000_000),
    builtYear: whole(raw.builtYear, 2100, 1800),
    totalFloors: whole(raw.totalFloors, 200, 1),
    completionDate: date(raw.completionDate),
    handoverDate: date(raw.handoverDate),
    parkingPrice: number(raw.parkingPrice, 'the parking price', 1e8, 1),
    rentalYield: number(raw.rentalYield, 'the rental yield', 100),
    expectedROI: number(raw.expectedROI, 'the ROI', 1000),
    averageRentPerMonth: number(raw.averageRentPerMonth, 'the monthly rent', 1e8, 1),
    amenities: [...new Set(list(raw.amenities).filter((a): a is string => AMENITIES.includes(a as string)))],
    highlights: list(raw.highlights).map((h) => words(h, 80)).filter((h): h is string => !!h).slice(0, 8),
    shortDescription: words(raw.summary, 200),
    description: words(raw.description, 6000),
    paymentPlans: readPlans(raw.paymentPlans, text).filter((p) => p.steps.length || p.kind === 'CASH' || p.description),
    units,
    leftOut: [] as string[],
  };
  property.leftOut = [...leftOut];
  return property;
}
