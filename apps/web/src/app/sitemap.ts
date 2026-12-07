import type { MetadataRoute } from 'next'
import { normalizeApiUrl } from '@/lib/utils/api-url'

// Re-render sitemap.xml hourly at request time, not at build.
//
// Without this, Next.js statically generates sitemap.xml at `next build`
// time using the env vars and network reachability of the build container.
// In Coolify-style deploys the build runs before api.propgrp.com is itself
// up (or before DNS propagates inside the build container), so the
// `fetchProperties()` call returns [] and the empty result gets baked in
// permanently. Confirmed in production: sitemap.xml shipped with only the
// 7 static marketing routes despite the codebase iterating over the API.
//
// `revalidate = 3600` makes it ISR — first request after a deploy
// re-evaluates with the live runtime env (including NEXT_PUBLIC_API_URL),
// then caches for an hour. Property updates surface within the next
// revalidation window without rebuilding the container.
export const revalidate = 3600

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'

// Static marketing routes we always want indexed.
// The homepage ('') is now the property catalog, so it's the top-priority page.
// '/listings' is intentionally omitted — it 301-redirects to '/'.
const STATIC_ROUTES: Array<{ path: string; priority: number; changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency'] }> = [
  { path: '', priority: 1.0, changeFrequency: 'daily' },
  { path: 'invest-in-lebanon', priority: 0.9, changeFrequency: 'weekly' },
  { path: 'list-your-property', priority: 0.9, changeFrequency: 'weekly' },
  { path: 'roi-calculator', priority: 0.8, changeFrequency: 'monthly' },
  { path: 'market-analysis', priority: 0.8, changeFrequency: 'weekly' },
  { path: 'get-started', priority: 0.6, changeFrequency: 'monthly' },
  // '/contact' is intentionally omitted — it redirects to /about#contact.
  { path: 'about', priority: 0.6, changeFrequency: 'monthly' },
  { path: 'privacy', priority: 0.2, changeFrequency: 'yearly' },
  // '/terms' is omitted while it is a placeholder (noindex).
]

type ApiListing = {
  slug?: string
  id?: string
  updatedAt?: string
}

// The API serves at most 100 rows a page (parsePagination), so a single
// `limit=5000` request quietly returned the newest 100 and every older listing
// was missing from the sitemap. Walk the pages instead.
const PAGE_SIZE = 100
const MAX_PAGES = 50

async function fetchListings(): Promise<ApiListing[]> {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  if (!apiUrl) return []
  const page = async (n: number) => {
    try {
      const res = await fetch(`${apiUrl}/api/listings?limit=${PAGE_SIZE}&page=${n}&status=ACTIVE`, {
        // Inventory doesn't change multiple times per minute — hourly is plenty.
        next: { revalidate: 3600 },
        headers: { 'X-Prefetch': '1' },
      })
      if (!res.ok) return null
      return (await res.json()) as { data?: ApiListing[]; pagination?: { pages?: number } }
    } catch {
      return null
    }
  }
  const first = await page(1)
  if (!first || !Array.isArray(first.data)) return []
  const pages = Math.min(first.pagination?.pages ?? 1, MAX_PAGES)
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => page(i + 2)))
  return [first, ...rest].flatMap((r) => (Array.isArray(r?.data) ? r.data : []))
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date()

  const staticEntries: MetadataRoute.Sitemap = STATIC_ROUTES.map(r => ({
    url: r.path ? `${SITE_URL}/${r.path}` : SITE_URL,
    lastModified: now,
    changeFrequency: r.changeFrequency,
    priority: r.priority,
  }))

  const listings = await fetchListings()

  const listingEntries: MetadataRoute.Sitemap = listings
    .filter(l => l.slug)
    .map(l => ({
      url: `${SITE_URL}/listings/${l.slug}`,
      lastModified: l.updatedAt ? new Date(l.updatedAt) : now,
      changeFrequency: 'weekly' as const,
      priority: 0.85,
    }))

  return [...staticEntries, ...listingEntries]
}
