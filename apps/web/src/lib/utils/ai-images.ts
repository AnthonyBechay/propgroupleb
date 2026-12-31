/**
 * Pictures, made ready for the AI to read. A photo is made smaller, because the
 * model shrinks anything bigger than this itself. A long phone screenshot is cut
 * into slices instead: shrunk to fit, its text would be too small to read.
 */

export interface AiImage { mediaType: 'image/jpeg'; data: string }
export interface Slice { y: number; height: number }

const LONG_EDGE = 1568
const SLICE = 1100
const OVERLAP = 80
const MAX_SLICES = 10

/** The size to draw at, and the slices to cut, for a picture of this size. */
export function slicesFor(width: number, height: number): { scale: number; slices: Slice[] } {
  if (height / width <= 1.6) return { scale: Math.min(1, LONG_EDGE / Math.max(width, height)), slices: [{ y: 0, height }] }
  const scale = Math.min(1, SLICE / width)
  const step = SLICE / scale
  const overlap = OVERLAP / scale
  const slices: Slice[] = []
  for (let y = 0; ; y += step - overlap) {
    slices.push({ y, height: Math.min(step, height - y) })
    if (y + step >= height) return { scale, slices }
  }
}

export async function imagesForAi(files: File[]): Promise<AiImage[]> {
  const out: AiImage[] = []
  for (const file of files) {
    const picture = await createImageBitmap(file).catch(() => null)
    if (!picture) throw new Error(`“${file.name}” cannot be opened here. Send a screenshot of it instead.`)
    const { scale, slices } = slicesFor(picture.width, picture.height)
    if (out.length + slices.length > MAX_SLICES) {
      picture.close()
      throw new Error('That is too much for one go. Remove a picture, or send them in two parts.')
    }
    for (const s of slices) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(picture.width * scale)
      canvas.height = Math.round(s.height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('This browser cannot prepare the picture.')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(picture, 0, s.y, picture.width, s.height, 0, 0, canvas.width, canvas.height)
      out.push({ mediaType: 'image/jpeg', data: canvas.toDataURL('image/jpeg', 0.85).split(',')[1] })
    }
    picture.close()
  }
  return out
}
