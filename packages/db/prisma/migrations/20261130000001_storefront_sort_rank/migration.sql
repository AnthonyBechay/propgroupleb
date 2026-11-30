-- Manual storefront order (Admin → Storefront order).
--
-- Documentation of intent only: deployment runs `prisma db push`, which adds
-- these nullable columns from schema.prisma on boot. Empty = no manual
-- position, so every existing row keeps sorting by last modified.

ALTER TABLE "buildings" ADD COLUMN IF NOT EXISTS "sortRank" INTEGER;
ALTER TABLE "listings"  ADD COLUMN IF NOT EXISTS "sortRank" INTEGER;
