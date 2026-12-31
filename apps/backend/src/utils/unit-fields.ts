import { z } from 'zod';

/** The finishes we sell. Anything else is an older name, kept as it was typed. */
const FINISHES: Array<[RegExp, string]> = [
  [/^white[\s-]*frame$/i, 'White frame'],
  [/^black[\s-]*frame$/i, 'Black frame'],
  [/^turn[\s-]*key$/i, 'Turnkey'],
];

/** One spelling per finish, so "White Frame" and "white-frame" are the same row. */
export const finishName = (raw: string): string => {
  const name = raw.trim();
  return FINISHES.find(([re]) => re.test(name))?.[1] ?? name;
};

/** Names the view list used to have. */
const RENAMED_VIEWS: Record<string, string> = { PRIME: 'PANORAMIC', ROAD: 'CITY' };

/** A finish's view: one of FINISH_VIEW_OPTIONS on the web side. */
export const finishViewSchema = z.preprocess(
  (v) => (typeof v === 'string' ? RENAMED_VIEWS[v] ?? v : v),
  z.enum(['SEA', 'PANORAMIC', 'MOUNTAIN', 'CITY']),
);

/**
 * `areaSqm` is what the client pays for, so when the living area is given it is
 * worked out here (living + balcony) and can never disagree with its parts.
 */
export function withTotalArea<T extends { areaSqm?: number | null; livingAreaSqm?: number | null; balconyAreaSqm?: number | null }>(data: T): T {
  if (data.livingAreaSqm == null) return data;
  return { ...data, areaSqm: Math.round((data.livingAreaSqm + (data.balconyAreaSqm ?? 0)) * 100) / 100 };
}

export const paymentPlansSchema = z.array(z.object({
  name: z.string().max(120).optional().nullable(),
  kind: z.enum(['CASH', 'INSTALLMENTS', 'CUSTOM']),
  steps: z.array(z.object({
    type: z.enum(['INITIAL', 'AFTER', 'MONTHLY', 'HANDOVER', 'OTHER']),
    percent: z.number().min(0).max(100).optional().nullable(),
    // A fixed amount in USD instead of a share; per month for MONTHLY.
    amount: z.number().min(0).max(100_000_000).optional().nullable(),
    amountFrom: z.boolean().optional().nullable(),
    period: z.string().max(60).optional().nullable(),
    months: z.number().int().min(0).max(600).optional().nullable(),
    date: z.string().max(30).optional().nullable(),
    label: z.string().max(200).optional().nullable(),
  })).max(30).optional().nullable(),
  interestFree: z.boolean().optional().nullable(),
  description: z.string().max(2000).optional().nullable(),
  // Plans saved before steps existed.
  downPaymentPct: z.number().optional().nullable(),
  months: z.number().optional().nullable(),
})).max(20);
