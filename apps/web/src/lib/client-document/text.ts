/**
 * Text for a PDF whose font covers Latin letters only.
 *
 * The description a client gets is edited as plain text in the document
 * builder, so the catalogue's version (emoji, bullets, contact lines) is first
 * turned into the same plain form: a line ending in ":" is a heading, a line
 * starting with "•" is a list item, anything else is a paragraph.
 */

import { parseDescription } from '@/components/property/PropertyDescription'

export interface TextBlock {
  kind: 'heading' | 'paragraph' | 'item'
  text: string
}

/** "$110,000", "USD 50,000", "110K". */
const MONEY = /[$€]\s?\d|\b(usd|eur)\s?\d|\d\s?(usd|eur)\b|\b\d[\d.,]*\s?k\b/i
export const mentionsMoney = (text: string) => MONEY.test(text)

const UNPRINTABLE = /[^\n\x20-\x7E\u00A0-\u00FF\u0152\u0153\u2013\u2014\u2018-\u201E\u2022\u2026\u20AC\u2122]/gu

/** Drops what the font cannot draw; it would come out as blank boxes. */
export function printable(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/(\d)\s*★/g, '$1-star')
    .replace(/[\u2010\u2011\u2212]/g, '-')
    .replace(UNPRINTABLE, '')
    .replace(/[ \u00A0]{2,}/g, ' ')
    .trim()
}

/** Does this hold letters (Arabic, Cyrillic, Georgian…) that will not print? */
export function losesLetters(text: string | null | undefined): boolean {
  return ((text ?? '').match(UNPRINTABLE) ?? []).some(c => /\p{L}/u.test(c))
}

/** Contact lines repeat the document's own contact block. */
const CONTACT_LINE = /@[\w-]+\.|\+\d[\d\s]{7,}|https?:|www\./i
/** The price has its own place, where it can be adjusted; the rest is ours, not the client's. */
const OFFICE_LINE = /^(asking\s+)?price\s*:|commission|trusted partner|^(contact\s+)?prop\s?group\b.{0,30}$/i

type Block = ReturnType<typeof parseDescription>[number]

/** Short lines typed one under the other are a list, even without bullets. */
function isListLine(blocks: Block[], i: number): boolean {
  const short = (b?: Block) => b?.type === 'paragraph' && b.text.length <= 70 && !/[.”"]$/.test(b.text)
  return short(blocks[i]) && (short(blocks[i - 1]) || short(blocks[i + 1]))
}

/** The catalogue's description as blocks, emoji and contact lines gone. */
export function catalogueBlocks(raw: string | null | undefined): TextBlock[] {
  const out: TextBlock[] = []
  const push = (kind: TextBlock['kind'], text: string) => {
    const clean = printable(text).replace(/\*\*/g, '')
    if (/[\p{L}\d]/u.test(clean) && !CONTACT_LINE.test(clean) && !OFFICE_LINE.test(clean)) out.push({ kind, text: clean })
  }
  const blocks = parseDescription(raw ?? '')
  blocks.forEach((b, i) => {
    const gap = blocks[i + 1]?.type === 'gap'
    const next = gap ? blocks[i + 2] : blocks[i + 1]
    if (b.type === 'heading') push('heading', b.text)
    else if (b.type === 'paragraph') push(isListLine(blocks, i) ? 'item' : 'paragraph', b.text)
    else if (b.type === 'bullets' || b.type === 'numbered') b.items.forEach(t => push('item', t))
    else if (b.type === 'emoji') {
      // "🏢 Project overview" on its own line above a paragraph or a list is a
      // title. The website's emoji shows that; here the emoji is gone.
      const titlesNext = (next?.type === 'paragraph' && (!gap || b.items.length === 1))
        || (b.items.length === 1 && next != null && 'items' in next && next.items.length > 1)
      b.items.forEach((t, j) => {
        const isTitle = titlesNext && j === b.items.length - 1 && t.text.length <= 60 && !/[.!”"]$/.test(t.text)
        push(isTitle ? 'heading' : 'item', t.text)
      })
    }
  })
  // The first line is often the title again: "FANAR | 155 SQM | $280K | DUPLEX".
  if (out[0] && out[0].text.includes('|') && mentionsMoney(out[0].text)) out.shift()
  return dropEmptyHeadings(out)
}

/** A heading whose lines were all dropped has nothing under it. */
const dropEmptyHeadings = (blocks: TextBlock[]) =>
  blocks.filter((b, i) => b.kind !== 'heading' || (blocks[i + 1] && blocks[i + 1].kind !== 'heading'))

/** Blocks as the text the builder shows, and back. */
export function blocksToText(blocks: TextBlock[]): string {
  return blocks
    .map((b, i) => {
      const line = b.kind === 'heading' ? `${b.text.replace(/:$/, '')}:` : b.kind === 'item' ? `• ${b.text}` : b.text
      return i > 0 && (b.kind !== 'item' || blocks[i - 1].kind === 'paragraph') && blocks[i - 1].kind !== 'heading' ? `\n${line}` : line
    })
    .join('\n')
}

export function textToBlocks(text: string): TextBlock[] {
  const blocks = text.split('\n').map(line => printable(line)).filter(Boolean).map((line): TextBlock => {
    if (/^[•*-]\s*/.test(line)) return { kind: 'item', text: line.replace(/^[•*-]\s*/, '') }
    if (line.endsWith(':') && line.length <= 80) return { kind: 'heading', text: line.slice(0, -1) }
    return { kind: 'paragraph', text: line }
  })
  return dropEmptyHeadings(blocks.filter(b => b.text))
}
