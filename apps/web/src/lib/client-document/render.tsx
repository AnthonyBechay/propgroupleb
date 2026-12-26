/**
 * Turns a draft into the PDF file, in the browser. The builder shows this very
 * file as its preview, so what is on screen is what the client gets.
 *
 * Import lazily: it pulls in the PDF renderer.
 */

import { pdf } from '@react-pdf/renderer'
import { ClientDocumentPdf, registerFonts, type LoadedImage } from '@/components/client-document/ClientDocumentPdf'
import { API_URL } from '@/lib/api/use-admin-data'
import { normalizeFileUrl } from '@/lib/utils/api-url'
import type { DocDraft } from './model'
import type { BrandKey } from './brand'
import { fileName, photoWidths, toPrint } from './print'

const PARALLEL_DOWNLOADS = 6
/** Printed at about 150 points wide, so this stays sharp on paper. */
const LOGO_WIDTH = 750

/**
 * A photo at print size, through this site's own image optimizer. The CDN
 * sends no CORS headers, so a script cannot read its files directly, and the
 * originals are megabytes each. Re-encoding on a white canvas also settles
 * format: the PDF takes JPEG, while uploads include WebP and transparent PNG.
 */
async function loadImage(url: string, width: number): Promise<LoadedImage | null> {
  try {
    const res = await fetch(`/_next/image?url=${encodeURIComponent(normalizeFileUrl(url))}&w=${width}&q=75`, {
      headers: { Accept: 'image/jpeg,image/png' },
    })
    if (!res.ok) return null
    const bitmap = await createImageBitmap(await res.blob())
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    return { src: canvas.toDataURL('image/jpeg', 0.85), width: canvas.width, height: canvas.height }
  } catch {
    return null
  }
}

/**
 * Lebanon's logo is the one in Settings → Branding. propgrp.com keeps its own in
 * its own database, which this site may not read, so a copy is bundled here:
 * replace public/brand/propgrp-logo.png when that logo changes.
 */
async function loadLogo(brand: BrandKey): Promise<LoadedImage | null> {
  if (brand === 'INTERNATIONAL') return loadImage('/brand/propgrp-logo.png', LOGO_WIDTH)
  let url = '/logo.png'
  try {
    const res = await fetch(`${API_URL}/api/content/media/branding.logoUrl`)
    if (res.ok) {
      const body = await res.json()
      url = body.data?.url || body.url || url
    }
  } catch { /* the bundled logo will do */ }
  return (await loadImage(url, LOGO_WIDTH)) ?? (url === '/logo.png' ? null : loadImage('/logo.png', LOGO_WIDTH))
}

/** Photos stay loaded between renders, so typing a word re-downloads nothing. */
const photos = new Map<string, LoadedImage>()
/** Tries so far, so a broken photo is not fetched again on every keystroke. */
const failures = new Map<string, number>()
const MAX_TRIES = 2
const logos = new Map<BrandKey, LoadedImage>()

export interface RenderedDocument {
  file: File
  /** Photos that could not be loaded and are therefore not in the file. */
  missingPhotos: number
}

export async function renderDraft(draft: DocDraft, onProgress: (done: number, total: number) => void = () => {}): Promise<RenderedDocument> {
  const doc = toPrint(draft)
  const wanted = [...photoWidths(doc)]
  const idOf = (url: string, width: number) => `${width}:${url}`

  const queue = wanted.filter(([url, width]) => !photos.has(idOf(url, width)) && (failures.get(idOf(url, width)) ?? 0) < MAX_TRIES)
  const total = queue.length
  let done = 0
  if (total) onProgress(0, total)
  // Only a logo that loaded is kept, so a failed one is tried again.
  const logo = logos.get(doc.brand) ?? await loadLogo(doc.brand)
  if (logo) logos.set(doc.brand, logo)
  await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const image = await loadImage(...next)
      const id = idOf(...next)
      if (image) photos.set(id, image)
      else failures.set(id, (failures.get(id) ?? 0) + 1)
      onProgress(++done, total)
    }
  }))

  const images: Record<string, LoadedImage> = {}
  for (const [url, width] of wanted) {
    const image = photos.get(idOf(url, width))
    if (image) images[url] = image
  }

  registerFonts(`${window.location.origin}/fonts/pdf`)
  const blob = await pdf(<ClientDocumentPdf doc={doc} images={images} logo={logo} />).toBlob()
  return {
    file: new File([blob], fileName(doc), { type: 'application/pdf' }),
    missingPhotos: wanted.length - Object.keys(images).length,
  }
}
