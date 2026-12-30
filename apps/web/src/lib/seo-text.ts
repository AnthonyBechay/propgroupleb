/**
 * Titles and descriptions at the length Google shows.
 *
 * The layout adds "| PropGroup — … Real Estate" (30-odd characters) to every
 * title, so nearly every property page ran to 80–95 and was cut mid-phrase.
 * Property pages use the short brand instead, and drop it when there is no room.
 */

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u200D\uFE0F]/gu

const tidy = (text: string) => text.replace(EMOJI, '').replace(/\s+/g, ' ').trim()

/** Whole words up to `max`, without a dangling separator. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max + 1)
  const space = cut.lastIndexOf(' ')
  return cut.slice(0, space > max * 0.6 ? space : max).replace(/[\s|,·–—:-]+$/, '')
}

export function seoTitle(title: string): string {
  const full = tidy(title)
  let text = clip(full, 65)
  // Cut inside "| 3 Bedrooms": end on the part before it.
  const bar = text.lastIndexOf(' | ')
  if (text !== full && bar > 30) text = text.slice(0, bar)
  return text.length <= 53 && !/propgroup/i.test(text) ? `${text} | PropGroup` : text
}

export function seoDescription(description: string): string {
  const text = tidy(description)
  return text.length <= 160 ? text : `${clip(text, 157)}…`
}
