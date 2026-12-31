/**
 * The saved document as the PDF prints it: hidden parts gone, figures worked
 * out, text cut to what the font can draw. No React and no network.
 */

import { initialPaymentLabel } from '@/lib/initial-payment'
import { parsePaymentPlans, planTotal, stepLabel } from '@/lib/payment-plans'
import { BRANDS, brandFor, formatPhone, workingEmail, type BrandKey } from './brand'
import { compare, type Comparison } from './compare'
import type { DocDraft, DocLine, DocPhoto, DocProject, DocUnit, PlanStep } from './model'
import { mentionsMoney, printable, textToBlocks, type TextBlock } from './text'

export interface PrintStep extends PlanStep { amount: string }

/** One way to pay, with the amounts when the document offers a single price. */
export interface PrintPlan {
  title: string
  parts: PrintStep[]
  note: string
}

export interface PrintLine {
  key: string
  name: string
  view: string
  area: number | null
  price: string
  amount: number
  currency: string
  /** "per month" on a rental, empty on a sale. */
  period: string
  sqmAmount: number
  pricePerSqm: string
  firstPayment: string
  monthlyRent: string
  note: string
  plan: PrintStep[]
  planNote: string
}

export interface PrintUnit {
  id: string
  name: string
  /** For the comparison table, where the facts line is not there to help. */
  shortName: string
  ref: string | null
  status: string | null
  facts: string
  photos: string[]
  lines: PrintLine[]
}

export interface PrintProject {
  key: string
  title: string
  ref: string | null
  location: string
  note: string[]
  summary: string
  /** Empty when prices are hidden. */
  price: string
  priceIsFrom: boolean
  facts: Array<{ label: string; value: string }>
  /** One home with one price: printed as a whole, without a table of units. */
  single: PrintUnit | null
  highlights: string[]
  amenities: string[]
  /** What was typed about paying that is not a plan with percentages. */
  planText: string[]
  plans: PrintPlan[]
  description: TextBlock[]
  photos: string[]
  units: PrintUnit[]
  url: string | null
  mapUrl: string | null
  yield: string
}

export interface PrintDocument {
  title: string
  preparedFor: string
  preparedBy: { name: string; phone: string; email: string }
  brand: BrandKey
  /** The office, for the foot of every page. */
  office: { site: string; phone: string; email: string }
  intro: string[]
  closing: string[]
  showPrices: boolean
  /** Null when switched off, with one property, or with too many for columns. */
  comparison: Comparison | null
  /** Every option in one list: always, unless the columns already show each. */
  showOptionList: boolean
  hasProjections: boolean
  date: string
  projects: PrintProject[]
}

export function formatMoney(amount: number, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount)
  } catch {
    return `${Math.round(amount).toLocaleString('en-US')} ${currency}`
  }
}

const paragraphs = (text: string) => text.split('\n').map(p => printable(p)).filter(Boolean)
const shown = (photos: DocPhoto[]) => photos.filter(p => p.show).map(p => p.url)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Steps that don't add up to the whole are worse than no steps. */
function wholePlan(steps: PlanStep[]): PlanStep[] {
  const total = steps.reduce((n, s) => n + s.percentage, 0)
  return steps.length >= 2 && Math.abs(total - 100) <= 0.5 && steps.every(s => s.percentage > 0)
    ? steps.map(s => ({ ...s, label: printable(s.label), detail: printable(s.detail) }))
    : []
}

function printLine(line: DocLine, rentalYield: number, showPrices: boolean): PrintLine {
  const price = line.price && line.price > 0 ? line.price : 0
  const sale = price > 0 && !line.period
  const money = (v: number) => formatMoney(v, line.currency)
  const months = line.planMonths
  return {
    key: line.key,
    name: printable(line.name),
    view: printable(line.view),
    area: line.area,
    amount: price,
    currency: line.currency,
    period: line.period,
    sqmAmount: showPrices && sale && line.area ? price / line.area : 0,
    price: !showPrices ? '' : price > 0 ? [money(price), line.period].filter(Boolean).join(' ') : 'On request',
    pricePerSqm: showPrices && sale && line.area ? money(price / line.area) : '',
    firstPayment: showPrices && sale ? initialPaymentLabel(line.initialPayment, price, money) ?? '' : '',
    monthlyRent: showPrices && sale && rentalYield > 0 ? money((price * rentalYield) / 100 / 12) : '',
    note: showPrices || !mentionsMoney(line.note) ? printable(line.note).replace(/\s*\n\s*/g, ', ') : '',
    plan: wholePlan(line.plan).map(s => ({ ...s, amount: showPrices && sale ? money((price * s.percentage) / 100) : '' })),
    planNote: [showPrices || !mentionsMoney(line.planNote) ? printable(line.planNote) : '', months ? plural(months, 'instalment') : ''].filter(Boolean).join(', '),
  }
}

function printUnit(unit: DocUnit, rentalYield: number, showPrices: boolean): PrintUnit {
  const name = printable(unit.name) || 'Unit'
  const bedrooms = /bed|\d\s?br\b|studio/i.test(name) ? null : unit.facts.match(/\d+ bedrooms?/)?.[0]
  return {
    id: unit.id,
    name,
    shortName: [name, bedrooms].filter(Boolean).join(', '),
    ref: unit.ref,
    status: unit.status,
    facts: printable(unit.facts),
    photos: shown(unit.photos),
    lines: unit.lines.filter(l => l.show).map(l => printLine(l, rentalYield, showPrices)),
  }
}

const PLAN_LINE = /^(\d+(?:\.\d+)?)% down payment, the rest over (\d+) months?(?:, (.+))?$/i

/**
 * The property's ways to pay. Amounts are worked out only when one price is on
 * offer; the monthly figure is the balance in equal parts and says "about".
 */
/** "40-month payment plan: 10% initial payment, 50% in 40 monthly instalments, …" as steps. */
function stagedPlan(text: string, money: (percentage: number) => string, price: number, currency?: string): PrintPlan | null {
  const at = text.indexOf(': ')
  if (at < 1 || text.slice(0, at).includes('%')) return null
  const plan = parsePaymentPlans(text.slice(at + 2))[0]
  const steps = plan?.steps ?? []
  if (steps.length < 2 || planTotal(plan) !== 100) return null
  return {
    title: text.slice(0, at),
    parts: steps.map(s => ({
      label: stepLabel(s, plan.interestFree), percentage: s.percent!, amount: money(s.percent!),
      detail: price && s.type === 'MONTHLY' && s.months ? `about ${formatMoney((price * s.percent!) / 100 / s.months, currency)} a month` : '',
    })),
    note: '',
  }
}

function printPlans(lines: string[], steps: PlanStep[], line: DocLine | null, showPrices: boolean): { plans: PrintPlan[]; rest: string[] } {
  const price = showPrices && line?.price && !line.period ? line.price : 0
  const money = (percentage: number) => (price ? formatMoney((price * percentage) / 100, line!.currency) : '')
  const plans: PrintPlan[] = []
  const rest: string[] = []
  for (const text of lines) {
    const found = text.match(PLAN_LINE)
    const down = Number(found?.[1])
    const months = Number(found?.[2])
    if (!found || down >= 100 || !months) {
      const staged = stagedPlan(text, money, price, line?.currency)
      if (staged) { plans.push(staged); continue }
      // "30% down payment, 70% on completion" is the steps again, in words.
      const said = (text.match(/\d+(?:\.\d+)?(?=\s?%)/g) ?? []).map(Number)
      const repeatsSteps = steps.length > 0 && said.length === steps.length && steps.every(s => said.includes(s.percentage))
      if (!repeatsSteps) rest.push(text)
      continue
    }
    plans.push({
      title: `${down}% down, ${plural(months, 'month')}`,
      parts: [
        { label: 'Down payment', percentage: down, detail: '', amount: money(down) },
        {
          label: `Over ${plural(months, 'month')}`, percentage: 100 - down, amount: money(100 - down),
          detail: price ? `about ${formatMoney((price * (100 - down)) / 100 / months, line!.currency)} a month` : '',
        },
      ],
      note: found[3] ?? '',
    })
  }
  if (steps.length) plans.push({ title: 'Pay in stages', parts: steps.map(s => ({ ...s, amount: money(s.percentage) })), note: '' })
  return { plans, rest }
}

function printProject(p: DocProject, showPrices: boolean, links: boolean): PrintProject {
  // The rent estimate follows the yield as printed, so hiding or correcting
  // the yield does the same to the rent.
  const yieldFact = p.facts.find(f => f.key === 'rentalYield' && f.show)
  const rentalYield = parseFloat(yieldFact?.value ?? '') || 0

  const picked = p.units.filter(u => u.show && u.lines.some(l => l.show))
  const units = picked.map(u => printUnit(u, rentalYield, showPrices))
  const lines = picked.flatMap(u => u.lines.filter(l => l.show))
  const priced = lines.filter(l => l.price && l.price > 0)
  const sales = priced.filter(l => !l.period)
  const from = (sales.length ? sales : priced).reduce<DocLine | null>((a, b) => (a && a.price! <= b.price! ? a : b), null)
  const single = p.units.length === 1 && lines.length === 1 && lines[0].kind === 'offer' ? units[0] : null

  // "Hide prices" has to hold for the running text too.
  const allowed = (text: string) => showPrices || !mentionsMoney(text)

  // A plan entered on the option itself replaces the property's general one.
  const ownPlan = wholePlan(single ? lines[0].plan : [])
  const { plans, rest } = printPlans(paragraphs(p.planText).filter(allowed), ownPlan.length ? ownPlan : wholePlan(p.plan), lines.length === 1 ? lines[0] : null, showPrices)

  const facts = p.facts.filter(f => f.show && allowed(f.value)).map(f => ({ label: printable(f.label), value: printable(f.value) }))
  if (single) {
    const [line] = single.lines
    facts.push(
      { label: 'Price per m²', value: line.pricePerSqm },
      { label: 'First payment', value: line.firstPayment },
      { label: 'Est. rent a month', value: line.monthlyRent },
      { label: 'Availability', value: single.status ?? '' },
    )
  }

  return {
    key: p.key,
    title: printable(p.title) || 'Property',
    ref: p.ref,
    location: printable(p.location),
    note: paragraphs(p.note),
    summary: allowed(p.summary) ? printable(p.summary).replace(/\s*\n\s*/g, ' ') : '',
    price: !showPrices ? '' : from ? [formatMoney(from.price!, from.currency), from.period].filter(Boolean).join(' ') : 'Price on request',
    priceIsFrom: Boolean(from) && lines.length > 1,
    facts: facts.filter(f => f.label && f.value),
    single,
    highlights: p.highlights.map(printable).filter(Boolean),
    amenities: p.amenities.map(printable).filter(Boolean),
    planText: [...rest, ...(single?.lines[0].planNote ? [single.lines[0].planNote] : [])],
    plans,
    description: p.showDescription ? textToBlocks(p.description).filter(b => allowed(b.text)) : [],
    photos: [...shown(p.photos), ...(single?.photos ?? [])].filter((u, i, all) => all.indexOf(u) === i),
    units: single ? [] : units,
    url: links ? p.url : null,
    mapUrl: links ? p.mapUrl : null,
    yield: yieldFact ? printable(yieldFact.value) : '',
  }
}

export function toPrint(draft: DocDraft, date = new Date()): PrintDocument {
  const { content } = draft
  const { prices, comparison, links } = content.options
  const brand = brandFor(content)
  const office = BRANDS[brand]
  const projects = content.projects.map(p => printProject(p, prices, links))
  const wanted = comparison && projects.length > 1
  const columns = wanted ? compare(projects) : null
  return {
    title: printable(draft.title) || 'Property proposal',
    preparedFor: printable(draft.clientName),
    preparedBy: {
      name: printable(content.preparedBy.name),
      phone: formatPhone(printable(content.preparedBy.phone)) || office.phone,
      email: printable(workingEmail(content.preparedBy.email)) || office.email,
    },
    brand,
    office,
    intro: paragraphs(content.intro),
    closing: paragraphs(content.closing),
    showPrices: prices,
    comparison: columns,
    showOptionList: wanted && !columns?.everyOption,
    hasProjections: projects.some(p => p.facts.some(f => /projected|est\./i.test(f.label))),
    date: date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
    projects,
  }
}

/** Photos the document needs, each once, at the width it is printed at. */
export function photoWidths(doc: PrintDocument): Map<string, number> {
  const widths = new Map<string, number>()
  for (const p of doc.projects) {
    p.photos.forEach((url, i) => widths.set(url, Math.max(i === 0 ? 1200 : 640, widths.get(url) ?? 0)))
    for (const u of p.units) u.photos.forEach(url => { if (!widths.has(url)) widths.set(url, 640) })
  }
  return widths
}

export function fileName(doc: PrintDocument, date = new Date()): string {
  const slug = (s: string) => s.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '')
  const subject = doc.preparedFor || (doc.projects.length === 1 ? [doc.projects[0].ref, doc.projects[0].title].filter(Boolean).join(' ') : doc.title)
  return `${['PropGroup', slug(subject), date.toISOString().slice(0, 10)].filter(Boolean).join('-')}.pdf`
}
