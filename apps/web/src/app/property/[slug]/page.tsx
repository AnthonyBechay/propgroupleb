import { permanentRedirect, redirect } from 'next/navigation'
import { resolveListingSlug } from '@/lib/resolve-listing'
import { normalizeApiUrl } from '@/lib/utils/api-url'

const INTERNATIONAL_SITE = 'https://propgrp.com'

/** The current address of a public project outside Lebanon, or null. */
async function projectAbroad(slug: string): Promise<string | null> {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001')
  try {
    const res = await fetch(`${apiUrl}/api/properties/${encodeURIComponent(slug)}`, {
      next: { revalidate: 60 },
      headers: { 'X-Site-Scope': 'INTERNATIONAL', 'X-Prefetch': '1' },
    })
    if (!res.ok) return null
    const property = (await res.json())?.data
    return property?.slug && property.country && property.country !== 'LEBANON' ? property.slug : null
  } catch {
    return null
  }
}

interface Props {
  params: Promise<{ slug: string }>
}

/**
 * Legacy /property/:slug (or :id). The slug here is a PROPERTY's, and
 * /listings/ only knows listing slugs, so forwarding it unchanged was a 404.
 * Resolve it to that property's public listing first.
 */
export default async function LegacyPropertyPage({ params }: Props) {
  const { slug } = await params
  const target = await resolveListingSlug(slug)
  if (target) permanentRedirect(`/listings/${target}`)
  // A project abroad lives on the other site. Links to it from here ended on
  // this homepage, which Google treats as a page that is gone.
  const abroad = await projectAbroad(slug)
  if (abroad) permanentRedirect(`${INTERNATIONAL_SITE}/property/${abroad}`)
  redirect('/')
}
