/**
 * A client document: what the PDF prints, as plain data that can be edited and
 * saved (`ClientDocument.content` in the database).
 *
 * Adding a property copies what the catalogue says about it (`projectFrom`).
 * From then on the copy belongs to the document: changing it never touches the
 * property, and nothing here changes by itself. `cataloguePrice` remembers the
 * price at the time, which is how the builder can say it has changed since.
 *
 * Only fields a client may see are copied. Owners, brokers, commission and
 * internal notes are in the same API payload for staff: never add them here.
 *
 * Nothing is invented. A figure the back office left empty is left out.
 */

import { planLine, planSteps, planTitle, termPlans, type PaymentPlan } from '@/lib/payment-plans'
import { splitSellingPoint } from '@/components/property/SellingPoints'
import { countryLabel, siteFor } from '@/lib/market'
import { typeDef, typeLabel } from '@/lib/property-types'
import { FINISH_VIEW_OPTIONS, prettyAttr } from '@/lib/unit-attributes'
import type { BrandKey } from './brand'
import { blocksToText, catalogueBlocks, printable } from './text'

export interface DocPhoto { url: string; show: boolean }

export interface DocFact { key: string; label: string; value: string; show: boolean }

export interface PlanStep { label: string; percentage: number; detail: string }

/** One price on a unit: a finish of a Georgian unit, or an offer on a Lebanese one. */
export interface DocLine {
  key: string
  show: boolean
  kind: 'finish' | 'offer'
  name: string
  view: string
  area: number | null
  /** Null prints "On request". */
  price: number | null
  /** "per month" on a rental, empty on a sale. */
  period: string
  currency: string
  cataloguePrice: number | null
  /** As the catalogue stores it: up to 100 is a percentage, above it an amount. */
  initialPayment: number | null
  note: string
  plan: PlanStep[]
  planNote: string
  planMonths: number | null
}

export interface DocUnit {
  id: string
  show: boolean
  name: string
  ref: string | null
  status: string | null
  facts: string
  photos: DocPhoto[]
  lines: DocLine[]
}

export interface DocProject {
  /** Unique within the document: the same property may be added twice. */
  key: string
  buildingId: string
  country: string
  ref: string | null
  title: string
  location: string
  /** The agent's own words about this property for this client. */
  note: string
  summary: string
  url: string | null
  mapUrl: string | null
  facts: DocFact[]
  highlights: string[]
  amenities: string[]
  planText: string
  plan: PlanStep[]
  description: string
  showDescription: boolean
  photos: DocPhoto[]
  units: DocUnit[]
}

export interface DocContent {
  version: 1
  intro: string
  closing: string
  preparedBy: { name: string; phone: string; email: string }
  /** `brand`: whose logo and contact it carries. `auto` goes by market (see brand.ts). */
  options: { prices: boolean; comparison: boolean; links: boolean; brand: 'auto' | BrandKey }
  projects: DocProject[]
}

export interface DocDraft {
  title: string
  clientName: string
  leadId: string | null
  content: DocContent
}

export const MAX_PROJECTS = 40
const SHOWN_PROJECT_PHOTOS = 6
const SHOWN_UNIT_PHOTOS = 4

export function emptyDraft(): DocDraft {
  return {
    title: 'Property proposal',
    clientName: '',
    leadId: null,
    content: {
      version: 1,
      intro: '',
      closing: '',
      preparedBy: { name: '', phone: '', email: '' },
      options: { prices: true, comparison: true, links: true, brand: 'auto' },
      projects: [],
    },
  }
}

// ── Reading the catalogue ─────────────────────────────────────────────────────

// The building payload has no type in the web app; every read below is guarded.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any

/** Prisma decimals arrive as strings. Zero and junk both mean "not filled in". */
const positive = (v: unknown): number | null => {
  const n = Number(v)
  return v != null && v !== '' && Number.isFinite(n) && n > 0 ? n : null
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const STAGE: Record<string, string> = { OFF_PLAN: 'Off-plan', NEW_BUILD: 'New build', RESALE: 'Resale' }
const RENT_PERIOD: Record<string, string> = { MONTHLY: 'per month', QUARTERLY: 'per quarter', YEARLY: 'per year' }
/** Other lifecycles (draft, vacant…) are for the office. */
const UNIT_STATUS: Record<string, string> = { RESERVED: 'Reserved', SOLD: 'Sold', RENTED: 'Rented', OFF_MARKET: 'Off the market', OWNER_OCCUPIED: 'Off the market' }
const GONE = ['SOLD', 'RENTED', 'OFF_MARKET', 'OWNER_OCCUPIED']

const AMENITIES: Array<[string, string]> = [
  ['hasPool', 'Swimming pool'], ['hasGym', 'Gym'], ['hasConcierge', 'Concierge'], ['hasSecurity', '24/7 security'],
  ['hasElevator', 'Elevator'], ['hasGarden', 'Garden'], ['hasRooftop', 'Rooftop'], ['hasCentralAC', 'Central air conditioning'],
  ['hasGenerator', 'Backup generator'], ['hasSolarPower', 'Solar power'],
]

function monthYear(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

/** Place names are typed in any case. Short codes a reader knows stay as they are. */
const KEEP_UPPER = new Set(['ELT', 'OXY', 'LAU', 'AUB', 'USJ', 'NDU', 'VIP', 'II', 'III'])
const titleCase = (s: string) =>
  s.toLowerCase().replace(/[\p{L}\d’']+/gu, w => (KEEP_UPPER.has(w.toUpperCase()) ? w.toUpperCase() : upperFirst(w)))

/**
 * Many titles are written for a phone screen: "BAOUCHRIEH | 120 SQM |
 * $110K | PARKINGS". Size and price have their own place in the PDF, and a
 * price in the title would contradict an adjusted one.
 */
function cleanTitle(raw: unknown): string {
  const full = printable(String(raw ?? ''))
  const parts = full.split(/\s*\|\s*/).filter(Boolean)
  const kept = parts.filter(p => !/\$|\busd\b|^\d[\d.,]*\s?k?$|\b\d[\d.,]*\s?k\b|\d\s*(sqm|m²|m2)\b|\d\s*m²|^for (sale|rent)$/i.test(p))
  return calm((kept.length ? kept : parts).join(' · '))
}

/** "BLOCK C · STUDIO" as "Block C · Studio". Mixed case was typed on purpose. */
function calm(text: string): string {
  const letters = text.replace(/[^A-Za-z]/g, '')
  return letters.length > 3 && letters === letters.toUpperCase() ? titleCase(text) : text
}

const steps = (details: Raw): PlanStep[] =>
  (Array.isArray(details?.milestones) ? details.milestones : []).map((m: Raw) => ({
    label: printable(m.label) || 'Payment',
    percentage: Number(m.percentage) || 0,
    detail: [printable(m.description), monthYear(m.dueDate)].filter(Boolean).join(', '),
  }))

/**
 * The payment terms, one line each ("40-month payment plan: 10% initial payment,
 * …"), which `printPlans` turns back into steps with amounts. The property's
 * plans when it has any; the older free text only when it has none.
 */
function planLines(building: Raw): string[] {
  const plans = termPlans(building.paymentPlans)
  if (plans.length) {
    return plans.flatMap((p) => {
      const line = planLine(p)
      const note = printable(p.description).replace(/\s*\n\s*/g, ' ')
      return [line ? `${printable(planTitle(p)).replace(/:/g, '')}: ${line}` : '', note].filter(Boolean)
    })
  }
  const text = printable(building.investmentData?.paymentPlan)
  // "40%" on its own tells a client nothing.
  return /[A-Za-z]{3}/.test(text) ? [text] : []
}

function linesOf(unit: Raw, projectListings: Raw[], first: PaymentPlan | null = null): DocLine[] {
  const area = positive(unit?.areaSqm)
  const base = { show: true, kind: 'finish' as const, view: '', area, period: '', initialPayment: null, note: '', plan: [], planNote: '', planMonths: null }
  const line = (key: string, name: string, price: number | null, currency: unknown, extra: Partial<DocLine> = {}): DocLine =>
    ({ ...base, key, name, price, cataloguePrice: price, currency: String(currency || 'USD'), ...extra })

  const finishes: DocLine[] = (unit?.options ?? []).map((o: Raw) => {
    const perSqm = positive(o.pricePerSqm)
    // The property's plan is printed once, for all of them; its first payment is per price.
    const plan = first ? null : o.paymentPlanDetails
    return line(o.id, upperFirst(printable(o.name)) || 'Standard', perSqm && area ? Math.round(perSqm * area) : null, o.currency, {
      view: (o.views ?? []).map((v: string) => FINISH_VIEW_OPTIONS.find(x => x.value === v)?.label.replace(/ view$/, '') ?? prettyAttr(v)).join(' and ').replace(/(.+)/, '$1 view'),
      initialPayment: positive(first ? planSteps(first).find(s => s.type === 'INITIAL' && s.percent)?.percent : o.initialPayment),
      note: printable(o.description).split('\n').map(s => s.replace(/^[•\-*]\s*/, '').trim()).filter(Boolean).join(', '),
      plan: steps(plan),
      planNote: printable(plan?.summary),
      planMonths: positive(plan?.installmentMonths ?? plan?.totalInstallments),
    })
  })
  // A unit may carry priced finishes and a listing at once. The finishes say
  // more, so they lead; the other set stays there to be ticked.
  const offers: DocLine[] = projectListings.map((l: Raw) =>
    line(l.id, l.intent === 'FOR_RENT' ? 'For rent' : l.negotiable ? 'For sale, negotiable' : 'For sale', positive(l.price), l.currency, {
      kind: 'offer',
      period: l.intent === 'FOR_RENT' ? RENT_PERIOD[l.rentPeriod ?? 'MONTHLY'] ?? 'per month' : '',
    }))
  if (finishes.some(f => f.price)) return [...finishes, ...offers.map(o => ({ ...o, show: false }))]
  if (offers.length) return [...offers, ...finishes.map(f => ({ ...f, show: false }))]
  if (finishes.length) return finishes
  const asking = positive(unit?.askingPrice)
  return [line(`${unit?.id ?? 'property'}:asking`, 'For sale', asking, unit?.askingCurrency, { kind: 'offer' })]
}

function unitFrom(unit: Raw, listings: Raw[], only: boolean, first: PaymentPlan | null, abroad: boolean): DocUnit {
  const def = typeDef(unit.kind)
  const name = calm(printable(unit.name).replace(/\s*\|\s*/g, ' · '))
  // Studios are often filed as one-bedroom apartments; the name knows better.
  const studio = /\bstudio\b/i.test(name)
  const number = printable(unit.unitNumber)
  const beds = def.beds && !studio ? positive(unit.bedrooms) : null
  const baths = def.baths ? positive(unit.bathrooms) : null
  const parking = abroad ? null : positive(unit.parkingSpaces)
  const label = name || (number ? `${typeLabel(unit.kind)} ${number}` : typeLabel(unit.kind))
  return {
    id: unit.id,
    show: only || !GONE.includes(unit.lifecycle),
    // A name that already carries a door number keeps it.
    name: name && number && !/\d{3}/.test(name) && !name.includes(number) ? `${name} ${number}` : label,
    ref: unit.ref ?? null,
    status: UNIT_STATUS[unit.lifecycle] ?? null,
    facts: [
      name && !studio && !name.toLowerCase().includes(typeLabel(unit.kind).toLowerCase()) ? typeLabel(unit.kind) : '',
      beds ? plural(beds, 'bedroom') : '',
      baths ? plural(baths, 'bathroom') : '',
      positive(unit.areaSqm) ? `${positive(unit.areaSqm)} m²${positive(unit.livingAreaSqm) && positive(unit.balconyAreaSqm) ? ` (${positive(unit.livingAreaSqm)} living + ${positive(unit.balconyAreaSqm)} balcony)` : ''}` : '',
      def.floor && unit.floor != null ? (Number(unit.floor) === 0 ? 'Ground floor' : `Floor ${unit.floor}`) : '',
      parking ? `${parking} parking` : '',
      unit.furnishing ? prettyAttr(unit.furnishing) : '',
      unit.ownership ? prettyAttr(unit.ownership) : '',
      (unit.views ?? []).length ? `${unit.views.map((v: string) => prettyAttr(v)).join(' and ')} view` : '',
      ...(unit.features ?? []).map((f: string) => printable(prettyAttr(f))),
    ].filter(Boolean).join(', '),
    photos: photosFrom(unit.images, SHOWN_UNIT_PHOTOS),
    lines: linesOf(unit, listings, first),
  }
}

const photosFrom = (urls: unknown, shown: number): DocPhoto[] =>
  [...new Set((Array.isArray(urls) ? urls : []).filter(Boolean) as string[])].map((url, i) => ({ url, show: i < shown }))

/**
 * One or two sentences under the title. Many properties hold the title again,
 * or a description cut mid-sentence, as their short description; those fall
 * back to the first full paragraph.
 */
function summaryFrom(building: Raw, blocks: ReturnType<typeof catalogueBlocks>): string {
  const short = printable(building.shortDescription).replace(/\s*\n\s*/g, ' ')
  const letters = short.replace(/[^A-Za-z]/g, '')
  const shouting = letters.replace(/[^A-Z]/g, '').length > letters.length * 0.6
  if (short.length >= 40 && !/…$|\.\.\.$|\|/.test(short) && !shouting && !/[$€]\s?\d|\+\d{6}/.test(short)) return short
  const first = blocks.find(b => b.kind === 'paragraph' && b.text.length >= 60 && b.text.length <= 420 && !/prop\s?group/i.test(b.text))
  return first?.text ?? ''
}

/** A link the client can open: only for a property that is on the website now. */
function publicUrl(building: Raw): string | null {
  if (building.visibility !== 'PUBLIC') return null
  const lebanon = (building.country ?? 'LEBANON') === 'LEBANON'
  const live: Raw[] = [...(building.listings ?? []), ...(building.units ?? []).flatMap((u: Raw) => u.listings ?? [])]
  // Lebanon's site shows listings, so a property with none has no page there.
  if (lebanon && !live.some(l => l.status === 'ACTIVE' && l.visibility === 'PUBLIC')) return null
  return `https://${siteFor(building.country)}/property/${building.slug || building.id}`
}

/** A catalogue property (`GET /api/buildings/:id`), ready to print and to edit. */
export function projectFrom(building: Raw): DocProject {
  const inv = building.investmentData ?? {}
  const blocks = catalogueBlocks(building.description)
  const summary = summaryFrom(building, blocks)
  const units: Raw[] = building.units ?? []
  const listings: Raw[] = building.listings ?? []
  const percent = (v: unknown) => (positive(v) ? `${positive(v)}%` : '')
  const lebanon = (building.country ?? 'LEBANON') === 'LEBANON'

  const first = termPlans(building.paymentPlans)[0] ?? null

  // The same listing arrives on the property and on its unit.
  const listingsFor = (u: Raw) => {
    const own = [...(u.listings ?? []), ...listings.filter(l => l.unitId === u.id || (!l.unitId && units.length === 1))]
    return [...new Map(own.map(l => [l.id, l])).values()]
  }
  const shaped = units.map(u => unitFrom(u, listingsFor(u), units.length === 1, first, !lebanon))
  // An offer on the whole property, when it is not simply its only unit.
  const whole = units.length === 1 ? [] : listings.filter(l => !l.unitId)
  if (whole.length || !units.length) {
    shaped.unshift({
      id: 'property', show: true, name: 'Whole property', ref: building.ref ?? null, status: null, facts: '', photos: [],
      lines: linesOf(null, whole),
    })
  }

  // Often the date is only on the last step of the payment plan.
  const milestones: Raw[] = Array.isArray(inv.paymentPlanDetails?.milestones) ? inv.paymentPlanDetails.milestones : []
  const handoverStep = milestones.find(m => /handover|completion/i.test(`${m?.label ?? ''} ${m?.description ?? ''}`))

  const facts: Array<[string, string, string]> = [
    ['stage', 'Stage', STAGE[building.status] ?? ''],
    ['handover', 'Handover', monthYear(inv.handoverDate ?? inv.completionDate ?? handoverStep?.dueDate)],
    ['rentalYield', 'Projected rental yield', percent(inv.rentalYield)],
    ['roi', 'Projected ROI', percent(inv.expectedROI)],
    ['growth', 'Projected capital growth', percent(inv.capitalGrowth)],
    ['parking', 'Parking', !lebanon && positive(building.parkingPrice) ? `Optional, $${Number(building.parkingPrice).toLocaleString('en-US')} a space` : ''],
    ['visa', 'Golden visa', inv.isGoldenVisaEligible ? 'Eligible' : ''],
    ['built', 'Built', positive(building.builtYear) ? String(building.builtYear) : ''],
    ['floors', 'Building', positive(building.totalFloors) ? `${building.totalFloors} floors` : ''],
    ['sea', 'Distance to the sea', positive(building.distanceToSea) ? `${Number(building.distanceToSea).toLocaleString('en-US')} m` : ''],
    ['developer', 'Developer', printable(building.developer?.name)],
  ]

  return {
    key: crypto.randomUUID(),
    buildingId: building.id,
    country: building.country ?? 'LEBANON',
    ref: building.ref ?? null,
    title: cleanTitle(building.title),
    location: [...new Set([building.neighborhood, building.city, lebanon ? building.caza : null].map(v => titleCase(printable(v))).filter(Boolean)), countryLabel(building.country ?? 'LEBANON')].join(', '),
    note: '',
    summary,
    url: publicUrl(building),
    mapUrl: building.locationUrl || null,
    facts: facts.filter(f => f[2]).map(([key, label, value]) => ({ key, label, value, show: true })),
    highlights: (building.highlightedFeatures ?? []).map((h: string) => printable(splitSellingPoint(h).point)).filter(Boolean),
    amenities: AMENITIES.filter(([key]) => building[key]).map(([, label]) => label),
    planText: planLines(building).join('\n'),
    plan: first ? [] : steps(inv.paymentPlanDetails),
    description: blocksToText(blocks.filter(b => b.text !== summary)),
    showDescription: true,
    photos: photosFrom(building.images, SHOWN_PROJECT_PHOTOS),
    units: shaped,
  }
}

// ── What changed in the catalogue since ───────────────────────────────────────

export interface PriceChange { unitId: string; lineKey: string; label: string; was: number | null; now: number | null }

/** Prices the catalogue now gives differently, and lines it no longer offers. */
export function priceChanges(project: DocProject, building: Raw): PriceChange[] {
  const fresh = projectFrom(building)
  return project.units.filter(u => u.show).flatMap(u => {
    const now = fresh.units.find(x => x.id === u.id)
    return u.lines.filter(l => l.show).flatMap(l => {
      const current = now?.lines.find(x => x.key === l.key)
      if (!current || current.cataloguePrice === l.cataloguePrice) return []
      return [{ unitId: u.id, lineKey: l.key, label: [u.name, l.name].filter(Boolean).join(', '), was: l.cataloguePrice, now: current.cataloguePrice }]
    })
  })
}

/** Takes the new prices. A price set by hand for this client is kept. */
export function applyPriceChanges(project: DocProject, changes: PriceChange[]): DocProject {
  return {
    ...project,
    units: project.units.map(u => ({
      ...u,
      lines: u.lines.map(l => {
        const change = changes.find(c => c.unitId === u.id && c.lineKey === l.key)
        return change ? { ...l, cataloguePrice: change.now, price: l.price === l.cataloguePrice ? change.now : l.price } : l
      }),
    })),
  }
}
