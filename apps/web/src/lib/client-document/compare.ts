/**
 * The comparison page: one column per option (or per property when there are
 * many options), one row per thing a buyer weighs up. A row nobody has a value
 * for is left out; a gap in one column prints as a dash, never as a guess.
 */

import type { PrintLine, PrintProject, PrintUnit } from './print'

export interface CompareColumn {
  key: string
  title: string
  subtitle: string
  /** In order of preference; the first that loaded is printed. */
  photos: string[]
}

export interface CompareRow {
  label: string
  /** Each value may be several lines. */
  values: string[][]
  /** The column with the lowest amount, when that is a fair thing to say. */
  lowest: number | null
}

export interface Comparison {
  columns: CompareColumn[]
  groups: Array<{ title: string; rows: CompareRow[] }>
  /** Amenities every column has, said once, and then only the differences. */
  sharedAmenities: string[]
  amenities: Array<{ label: string; has: boolean[] }>
  /** Every option has its own column, so no separate list is needed. */
  everyOption: boolean
}

/** Columns that fit across a page. */
export const COLUMNS_PER_TABLE = 4
/** Beyond this, columns run over several pages and stop being a comparison. */
const MAX_PROJECT_COLUMNS = 8

interface Option { unit: PrintUnit; line: PrintLine }
interface Column extends CompareColumn { project: PrintProject; options: Option[] }

const optionsOf = (p: PrintProject): Option[] =>
  (p.single ? [p.single] : p.units).flatMap(unit => unit.lines.map(line => ({ unit, line })))

const unique = (values: string[]) => [...new Set(values.filter(Boolean))]
const finishOf = (l: PrintLine) => (/^for (sale|rent)/i.test(l.name) ? '' : l.name)

/** Read from the facts as printed, so what staff edited there holds here too. */
const factOf = (unit: PrintUnit, pattern: RegExp) => unit.facts.split(', ').find(f => pattern.test(f)) ?? ''
const layoutOf = (u: PrintUnit) => (/\bstudio\b/i.test(`${u.name} ${u.facts}`) ? 'Studio' : factOf(u, /^\d+ bedrooms?$/))

function sizes(options: Option[]): string {
  const all = options.map(o => o.line.area ?? 0).filter(Boolean)
  if (!all.length) return ''
  const [min, max] = [Math.min(...all), Math.max(...all)]
  return min === max ? `${min} m²` : `${min} to ${max} m²`
}

/** The cheapest option of a column, by any amount. */
const cheapest = (options: Option[], amount: (l: PrintLine) => number) =>
  options.filter(o => amount(o.line) > 0).reduce<Option | null>((a, b) => (a && amount(a.line) <= amount(b.line) ? a : b), null)

const price = (l: PrintLine) => (l.period ? 0 : l.amount)
const perSqm = (l: PrintLine) => l.sqmAmount

function lowestOf(columns: Column[], amount: (l: PrintLine) => number): number | null {
  const best = columns.map(c => cheapest(c.options, amount)?.line)
  if (best.some(l => !l) || new Set(best.map(l => l!.currency)).size > 1) return null
  const amounts = best.map(l => Math.round(amount(l!)))
  const min = Math.min(...amounts)
  return amounts.filter(a => a === min).length === 1 ? amounts.indexOf(min) : null
}

/** "30% ($12,474), rest over 36 months". */
function waysToPay({ project, options }: Column): string[] {
  const plans = project.plans.map(({ parts: [first, ...rest] }) => {
    const then = rest.length === 1 ? `rest ${rest[0].label.toLowerCase()}` : `rest in ${rest.length} payments`
    return `${first.percentage}%${first.amount ? ` (${first.amount})` : ''}, ${then}`
  })
  const own = options.length === 1 ? options[0].line.firstPayment : ''
  return unique(plans.length ? plans : [own && `${own} first`])
}

export function compare(projects: PrintProject[]): Comparison | null {
  const total = projects.reduce((n, p) => n + optionsOf(p).length, 0)
  const everyOption = total <= COLUMNS_PER_TABLE && projects.every(p => optionsOf(p).length > 0)
  if (!everyOption && projects.length > MAX_PROJECT_COLUMNS) return null

  const columns: Column[] = projects.flatMap((project): Column[] => {
    const options = optionsOf(project)
    const base = { project, title: project.title }
    if (!everyOption) {
      return [{ ...base, key: project.key, options, photos: project.photos, subtitle: [options.length > 1 ? `${options.length} options` : options[0]?.unit.name, project.location].filter(Boolean).join('\n') }]
    }
    return options.map(o => ({
      ...base, key: `${project.key}${o.unit.id}${o.line.key}`, options: [o], photos: project.photos,
      subtitle: [project.single ? '' : o.unit.name, project.location].filter(Boolean).join('\n'),
    }))
  })

  const row = (label: string, value: (c: Column) => string | string[], lowest: number | null = null): CompareRow =>
    ({ label, values: columns.map(c => unique([value(c)].flat())), lowest })
  const from = (c: Column, text?: string) => (text && c.options.length > 1 ? `From ${text}` : text ?? '')
  const fact = (label: string) => row(label, c => c.project.facts.find(f => f.label === label)?.value ?? '')
  // Already a row of its own, worked out per option.
  const own = new Set(['Price per m²', 'First payment', 'Est. rent a month', 'Availability'])
  const factLabels = unique(projects.flatMap(p => p.facts.map(f => f.label))).filter(l => !own.has(l))

  const groups = [
    {
      title: 'Price and payment',
      rows: [
        row('Price', c => from(c, cheapest(c.options, l => l.amount)?.line.price ?? c.options[0]?.line.price), lowestOf(columns, price)),
        row('Price per m²', c => from(c, cheapest(c.options, perSqm)?.line.pricePerSqm), lowestOf(columns, perSqm)),
        row('Ways to pay', waysToPay),
        row('Est. rent a month', c => (c.options.length === 1 ? c.options[0].line.monthlyRent : '')),
      ],
    },
    {
      title: 'The home',
      rows: [
        row('Size', c => sizes(c.options)),
        row('Layout', c => unique(c.options.map(o => [layoutOf(o.unit), factOf(o.unit, /^\d+ bathrooms?$/)].filter(Boolean).join(', ')))),
        row('Floor', c => unique(c.options.map(o => factOf(o.unit, /^(floor \d+|ground floor)$/i).replace(/^floor /i, ''))).join(', ')),
        row('View', c => unique(c.options.map(o => (o.line.view || factOf(o.unit, / view$/i)).replace(/ view$/i, '')))),
        row('Finish', c => unique(c.options.map(o => finishOf(o.line)))),
        row('Availability', c => (c.options.length === 1 ? c.options[0].unit.status ?? '' : '')),
      ],
    },
    { title: 'The project', rows: factLabels.map(fact) },
  ]

  const amenities = unique(projects.flatMap(p => p.amenities)).map(label => ({ label, has: columns.map(c => c.project.amenities.includes(label)) }))
  return {
    columns: columns.map(({ key, title, subtitle, photos }) => ({ key, title, subtitle, photos })),
    groups: groups
      .map(g => ({ ...g, rows: g.rows.filter(r => r.values.some(v => v.length)) }))
      .filter(g => g.rows.length),
    sharedAmenities: amenities.filter(a => a.has.every(Boolean)).map(a => a.label),
    amenities: amenities.filter(a => !a.has.every(Boolean)),
    everyOption,
  }
}
