/**
 * Custom next/image loader that offloads image resizing + format conversion to
 * Cloudflare's edge (the `/cdn-cgi/image/` Image Transformations endpoint)
 * instead of transcoding on the Next.js server.
 *
 * Why: on a self-hosted box the built-in Next optimizer resizes every image on
 * first request using the server's CPU, then caches per-instance. That first
 * hit is the slow part. Cloudflare does the same resize at the nearest edge POP,
 * caches it globally, and never touches your server — so images arrive fast and
 * your box stays free.
 *
 * Activated only when NEXT_PUBLIC_IMAGE_CDN=cloudflare (wired in next.config).
 * Requires "Image Transformations" enabled on the Cloudflare zone that fronts
 * your asset domain (NEXT_PUBLIC_R2_PUBLIC_URL). When the env flag is unset the
 * default Next optimizer is used and this file is never loaded.
 *
 * Only CDN-hosted photos (R2, via NEXT_PUBLIC_R2_PUBLIC_URL) are routed through
 * `/cdn-cgi/image/`. Local /public assets (logo, favicons) are returned as-is:
 * they're already tiny bundled files, and the main site domain may not have
 * Image Transformations enabled / proxied the same way as the asset zone — an
 * unconditional rewrite there 404s (confirmed: propgrouplb.com/cdn-cgi/image/
 * .../logo.png hit Next.js directly, not Cloudflare's edge).
 */
interface LoaderArgs {
  src: string
  width: number
  quality?: number
}

/** Asset hosts on the propgrouplb.com zone (Image Transformations enabled there). */
const OUR_ASSET_ORIGINS = ['https://media.propgrouplb.com', 'https://assets.propgrouplb.com']

export default function cloudflareImageLoader({ src, width, quality }: LoaderArgs): string {
  // Data/blob URIs can't be edge-transformed — serve untouched.
  if (src.startsWith('data:') || src.startsWith('blob:')) return src

  const q = quality || 74
  // fit=scale-down never upscales; format=auto picks AVIF/WebP per the browser.
  const options = `width=${width},quality=${q},format=auto,fit=scale-down`

  const cdnRaw = (process.env.NEXT_PUBLIC_R2_PUBLIC_URL || '').replace(/\/+$/, '')
  const cdnOrigin = cdnRaw ? (/^https?:\/\//i.test(cdnRaw) ? cdnRaw : `https://${cdnRaw}`) : ''

  // Local /public asset (e.g. /logo.png, /favicon.ico) — not on the CDN zone,
  // and already small. Serve untouched rather than risk a 404 on a domain that
  // may not have Transformations enabled.
  if (src.startsWith('/')) return src

  // Cloudflare resizes most reliably when the source is a same-zone PATH (not a
  // full external URL, which needs an allow-list). So an image on any of our
  // asset hosts is resized on that same host. Both hosts are listed because
  // stored URLs move from one to the other during the storage migration, and
  // this build must render both whichever one NEXT_PUBLIC_R2_PUBLIC_URL names.
  for (const origin of [cdnOrigin, ...OUR_ASSET_ORIGINS]) {
    if (origin && src.startsWith(`${origin}/`)) {
      return `${origin}/cdn-cgi/image/${options}${src.slice(origin.length)}`
    }
  }

  if (cdnOrigin) {
    // Different host → fall back to the full-URL form.
    return `${cdnOrigin}/cdn-cgi/image/${options}/${src}`
  }

  // Loader on but no CDN configured — best effort against the current origin.
  return `/cdn-cgi/image/${options}/${src}`
}
