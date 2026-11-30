/**
 * Manual storefront order, set from Admin → Storefront order.
 *
 * Each site sorts the rows it actually shows:
 *   propgrouplb.com  lists Listings   → Listing.sortRank
 *   propgrp.com      lists Buildings  → Building.sortRank
 *
 * A rank is a position (1 = first). Rows with a rank come first, in rank order;
 * every row without one follows, last modified first, exactly as before. So
 * the office only places the handful it cares about and new stock still
 * surfaces on its own.
 *
 * Saving an order writes the rank with raw SQL on purpose: a Prisma update
 * would bump `updatedAt`, and reordering is not an edit — it would reshuffle
 * the unranked rows every time someone drags a card.
 */

/** Prisma `orderBy` for the public default: ranked first, then last modified, then newest. */
export const STOREFRONT_DEFAULT_ORDER = [
  { sortRank: { sort: 'asc' as const, nulls: 'last' as const } },
  { updatedAt: 'desc' as const },
  { createdAt: 'desc' as const },
];

/** Comparator for in-memory sorts: ranked rows first, by rank; 0 when neither is ranked. */
export function compareRank(a: number | null | undefined, b: number | null | undefined): number {
  const ra = a ?? null;
  const rb = b ?? null;
  if (ra === null && rb === null) return 0;
  if (ra === null) return 1;
  if (rb === null) return -1;
  return ra - rb;
}
