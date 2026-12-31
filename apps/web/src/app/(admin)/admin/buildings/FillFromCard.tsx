'use client'

/**
 * Fill the property from a brochure photo, a screenshot or a long message.
 *
 * The AI (`routes/ai-property.ts` → /read) runs only on a click. What it read is
 * listed first and ticked by a person; it then fills the form, and nothing is
 * stored until the property is saved.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { ImagePlus, Loader2, Sparkles, X } from 'lucide-react'
import { InlineNote, Textarea } from '@/components/admin/ui/form'
import { adminPost } from '@/lib/api/use-admin-data'
import { INTERNATIONAL_AREAS_BY_COUNTRY } from '@/lib/crm-locations'
import { formatMoney } from '@/lib/derive-price'
import { LEBANON_LOCATIONS } from '@/lib/lebanon-locations'
import { countryLabel } from '@/lib/market'
import { planLine, planTitle, type PaymentPlan } from '@/lib/payment-plans'
import { unitTypeChoice, unitTypeChoiceLabel } from '@/lib/property-types'
import { imagesForAi, type AiImage } from '@/lib/utils/ai-images'
import { AMENITY_KEYS, parseCoordinates, type BuildingFormState } from './building-form-state'
import type { FirstListing, FirstUnit } from './FirstUnitSection'

export interface ReadUnit {
  kind: string
  name: string | null
  bedrooms: number | null
  bathrooms: number | null
  floor: number | null
  areaSqm: number | null
  livingAreaSqm: number | null
  balconyAreaSqm: number | null
  intent: 'FOR_SALE' | 'FOR_RENT'
  rentPeriod: string
  currency: 'USD' | 'LBP'
  price: number | null
  pricePerSqm: number | null
  finishes: Array<{ name: string; view: string | null; pricePerSqm: number }>
}

export interface ReadProperty {
  title: string | null
  country: string | null
  status: string | null
  city: string | null
  neighborhood: string | null
  address: string | null
  distanceToSea: number | null
  builtYear: number | null
  totalFloors: number | null
  completionDate: string | null
  handoverDate: string | null
  parkingPrice: number | null
  rentalYield: number | null
  expectedROI: number | null
  averageRentPerMonth: number | null
  amenities: string[]
  highlights: string[]
  shortDescription: string | null
  description: string | null
  paymentPlans: PaymentPlan[]
  units: ReadUnit[]
  leftOut: string[]
}

// ── A unit's price, whichever way it was written ──────────────────────────────

/** A project is priced by its finishes; one plain price becomes one finish. */
function finishesOf(u: ReadUnit): ReadUnit['finishes'] {
  if (u.finishes.length) return u.finishes
  const rate = u.pricePerSqm ?? (u.price && u.areaSqm ? Math.round((u.price / u.areaSqm) * 100) / 100 : null)
  return rate ? [{ name: 'Standard', view: null, pricePerSqm: rate }] : []
}

/** An apartment has one price: its own, or its cheapest finish. */
function totalOf(u: ReadUnit): number | null {
  if (u.price) return u.price
  const rates = [u.pricePerSqm, ...u.finishes.map((f) => f.pricePerSqm)].filter((n): n is number => !!n)
  return rates.length && u.areaSqm ? Math.round(Math.min(...rates) * u.areaSqm) : null
}

const optionBody = (u: ReadUnit) => (f: ReadUnit['finishes'][number]) => ({
  name: f.name, pricePerSqm: f.pricePerSqm, currency: u.currency, description: null, views: f.view ? [f.view] : [],
})

export async function createReadUnit(apiUrl: string, buildingId: string, u: ReadUnit, project: boolean): Promise<'ok' | 'no-price' | 'failed'> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const post = async (path: string, body: unknown): Promise<any | null> => {
    const res = await fetch(`${apiUrl}${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null)
    return res?.ok ? res.json().catch(() => ({})) : null
  }
  const price = totalOf(u)
  const base = `/api/buildings/${buildingId}/units`
  const made = await post(base, {
    kind: u.kind,
    name: u.name || (project ? unitTypeChoiceLabel(unitTypeChoice(u.kind, u.bedrooms)) : null),
    bedrooms: u.bedrooms, bathrooms: u.bathrooms, floor: u.floor,
    areaSqm: u.areaSqm, livingAreaSqm: u.livingAreaSqm, balconyAreaSqm: u.balconyAreaSqm,
    isUnitType: project,
    lifecycle: project ? 'FOR_SALE' : price ? u.intent : 'VACANT',
  })
  const unitId = made?.data?.id
  if (!unitId) return 'failed'
  let ok = true
  if (project) {
    for (const option of finishesOf(u).map(optionBody(u))) ok = !!(await post(`${base}/${unitId}/options`, option)) && ok
  } else if (price) {
    ok = !!(await post('/api/listings', {
      subjectType: 'UNIT', unitId, buildingId, intent: u.intent, price, currency: u.currency,
      status: 'ACTIVE', visibility: 'PUBLIC', negotiable: false, highlights: [],
      ...(u.intent === 'FOR_RENT' ? { rentPeriod: u.rentPeriod } : {}),
    }))
  }
  return ok ? 'ok' : 'no-price'
}

const unitLine = (u: ReadUnit, project: boolean) => {
  const area = u.areaSqm ?? 0
  const prices = project
    ? finishesOf(u).map((f) => `${f.name}${f.view ? ` ${f.view.toLowerCase()} view` : ''} ${formatMoney(f.pricePerSqm, u.currency)}/m²${area ? ` = ${formatMoney(Math.round(f.pricePerSqm * area), u.currency)}` : ''}`)
    : totalOf(u) ? [`${formatMoney(totalOf(u)!, u.currency)}${u.intent === 'FOR_RENT' ? ' rent' : ''}`] : []
  return [
    unitTypeChoiceLabel(unitTypeChoice(u.kind, u.bedrooms)),
    area ? `${area} m²` : 'no area',
    u.livingAreaSqm && u.balconyAreaSqm ? `${u.livingAreaSqm} + ${u.balconyAreaSqm} balcony` : '',
    u.floor != null ? `floor ${u.floor}` : '',
    prices.join(', ') || 'no price',
  ].filter(Boolean).join(' · ')
}

export function PendingUnitsCard({ units, project, onChange, disabled }: {
  units: ReadUnit[]
  project: boolean
  onChange: (units: ReadUnit[]) => void
  disabled?: boolean
}) {
  if (!units.length) return null
  return (
    <section className="rounded-xl border border-amber-200 bg-amber-50/50 p-4 sm:p-5" aria-label="Units to be added">
      <h3 className="text-sm font-semibold text-slate-900">{units.length} unit{units.length === 1 ? '' : 's'} will be added when you save</h3>
      <p className="mt-0.5 text-xs text-slate-500">You can edit each one after that. Units with a price go on sale straight away unless the property is hidden.</p>
      <ul className="mt-3 divide-y divide-amber-100">
        {units.map((u, i) => (
          <li key={i} className="flex items-center gap-3 py-1">
            <p className="min-w-0 flex-1 text-sm text-slate-700">{u.name && <strong className="font-semibold text-slate-900">{u.name}: </strong>}{unitLine(u, project)}</p>
            <button
              type="button" disabled={disabled} aria-label="Leave this unit out" title="Leave it out"
              onClick={() => onChange(units.filter((_, n) => n !== i))}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white hover:text-slate-700"
            ><X className="h-4 w-4" /></button>
          </li>
        ))}
      </ul>
    </section>
  )
}

// ── From what was read to what the form holds ─────────────────────────────────

const plain = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** Lebanon only takes places from its list; abroad the area list is matched, or the words are kept. */
export function placeOf(country: string, read: Pick<ReadProperty, 'city' | 'neighborhood'>): Partial<BuildingFormState> | null {
  const wanted = [read.neighborhood, read.city].map(plain).filter(Boolean)
  if (!wanted.length) return null
  if (country === 'LEBANON') {
    for (const w of wanted) {
      const hits = LEBANON_LOCATIONS.filter((l) => plain(l.name) === w)
      const l = hits.find((h) => wanted.includes(plain(h.city))) ?? hits[0]
      if (l) return { mohafazat: l.mohafazat, caza: l.caza, city: l.city ?? l.name, neighborhood: l.city ? l.name : '' }
    }
    return null
  }
  const area = (INTERNATIONAL_AREAS_BY_COUNTRY[country] ?? []).find((a) => plain(a.name) === plain(read.neighborhood))
  if (area) {
    const city = area.city || read.city || area.name
    return { city, neighborhood: city === area.name ? '' : area.name, caza: area.region, mohafazat: '' }
  }
  return { city: read.city || read.neighborhood || '', neighborhood: read.city ? read.neighborhood ?? '' : '', mohafazat: '', caza: '' }
}

interface Row { key: string; label: string; value: string; now: string; patch: Partial<BuildingFormState> }

const STATUS: Record<string, string> = { OFF_PLAN: 'Off-plan', NEW_BUILD: 'New build', RESALE: 'Resale' }

/** One row per thing to fill. `now` is what it would replace. */
export function rowsFor(read: ReadProperty, form: BuildingFormState, isNew: boolean, text: string): Row[] {
  const rows: Row[] = []
  const add = (key: string, label: string, value: string | number | null, patch: Partial<BuildingFormState>, now = '') => {
    if (value === null || value === '' || String(value) === now) return
    rows.push({ key, label, value: String(value), now, patch })
  }
  const field = (key: keyof BuildingFormState, label: string, value: string | number | null, unit = '') =>
    add(key, label, value === null ? null : `${value}${unit}`, { [key]: String(value) }, form[key] ? `${form[key]}${unit}` : '')

  field('title', 'Title', read.title)
  const country = read.country ?? form.country
  // A new property starts on defaults nobody chose, so those are not "replaced".
  if (read.country) add('country', 'Country', countryLabel(read.country), { country: read.country, mohafazat: '', caza: '' }, isNew && read.country !== form.country ? '' : countryLabel(form.country))
  if (read.status) add('status', 'Build status', STATUS[read.status], { status: read.status }, isNew && read.status !== form.status ? '' : STATUS[form.status])
  const place = placeOf(country, read)
  if (place) add('place', 'Location', [place.neighborhood, place.city].filter(Boolean).join(', '), place, [form.neighborhood, form.city].filter(Boolean).join(', '))
  field('address', 'Address', read.address)
  field('distanceToSea', 'Distance to the sea', read.distanceToSea, ' m')
  field('totalFloors', 'Floors', read.totalFloors)
  field('builtYear', 'Built year', read.builtYear)
  if (country !== 'LEBANON') field('parkingPrice', 'Parking space (USD)', read.parkingPrice)

  // Merged when applied: several rows write to the same object.
  const inv = (key: 'handoverDate' | 'completionDate' | 'rentalYield' | 'expectedROI' | 'averageRentPerMonth', label: string) =>
    add(`inv.${key}`, label, read[key], { investment: { [key]: String(read[key]) } as unknown as BuildingFormState['investment'] }, form.investment[key])
  inv('completionDate', 'Completion date')
  inv('handoverDate', 'Handover date')
  inv('rentalYield', 'Rental yield (%)')
  inv('expectedROI', 'Expected ROI (%)')
  inv('averageRentPerMonth', 'Average rent a month (USD)')

  const ticked = AMENITY_KEYS.filter((k) => read.amenities.includes(k) && !form[k] && (country === 'LEBANON' || !['hasGenerator', 'hasSolarPower'].includes(k)))
  if (ticked.length) {
    add('amenities', 'Amenities', ticked.map((k) => k.replace('has', '').replace(/([a-z])([A-Z])/g, '$1 $2')).join(', '), Object.fromEntries(ticked.map((k) => [k, true])))
  }
  const known = form.highlightedFeatures.map(plain)
  const points = read.highlights.filter((h) => !known.includes(plain(h)))
  if (points.length) add('highlights', 'Selling points', points.join(', '), { highlightedFeatures: [...form.highlightedFeatures, ...points] })
  if (read.paymentPlans.length) {
    add('plans', 'Payment plans', read.paymentPlans.map((p) => `${planTitle(p)}: ${[planLine(p), p.description].filter(Boolean).join('. ')}`).join('\n'),
      { paymentPlans: read.paymentPlans }, form.paymentPlans.map((p) => `${planTitle(p)}: ${planLine(p)}`).join('\n'))
  }
  field('shortDescription', 'One-line summary', read.shortDescription)
  field('description', 'Full description', read.description)

  // Links are copied from the text itself, never from the model.
  const links = text.match(/https?:\/\/[^\s<>"']+/g) ?? []
  const map = links.find((l) => /google\.[a-z.]+\/maps|maps\.google|maps\.app\.goo\.gl|goo\.gl\/maps/i.test(l))
  if (map) {
    const at = parseCoordinates(map)
    add('map', 'Map link', map, { locationUrl: map, ...(at ? { latitude: String(at.lat), longitude: String(at.lng) } : {}) }, form.locationUrl)
  }
  const sheet = links.find((l) => /(docs|drive)\.google\.com|sharepoint\.com|onedrive|1drv\.ms|airtable\.com|dropbox\.com|notion\.(so|site)/i.test(l))
  if (sheet) add('sheet', 'Developer link (office only)', sheet, { internalUrl: sheet }, form.internalUrl)
  return rows
}

// ── The card ──────────────────────────────────────────────────────────────────

const btn = 'inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50'
const primary = 'inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-slate-800 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-700 disabled:opacity-50'
const MAX_PICTURES = 6

export function FillFromCard({ form, isNew, firstUnitEmpty, savedUnits, onForm, onFirstUnit, onUnits, disabled }: {
  form: BuildingFormState
  isNew: boolean
  /** On a new property the first unit read goes in the unit section below. */
  firstUnitEmpty: boolean
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  savedUnits: any[]
  onForm: (patch: Partial<BuildingFormState>) => void
  onFirstUnit: (unit: Partial<FirstUnit>, listing: Partial<FirstListing>) => void
  onUnits: (units: ReadUnit[]) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(isNew)
  const [text, setText] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [read, setRead] = useState<ReadProperty | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [off, setOff] = useState<Set<string>>(new Set())
  const [done, setDone] = useState<string | null>(null)
  const picker = useRef<HTMLInputElement>(null)

  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files])
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews])

  function addFiles(more: File[]) {
    const pictures = more.filter((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name))
    if (!pictures.length) { if (more.length) setError('Only pictures can be added. For a PDF, take a screenshot of the page.'); return }
    setError(files.length + pictures.length > MAX_PICTURES ? `At most ${MAX_PICTURES} pictures at a time.` : null)
    setFiles([...files, ...pictures].slice(0, MAX_PICTURES))
  }

  async function run() {
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      const images: AiImage[] = files.length ? await imagesForAi(files) : []
      const result = await adminPost<ReadProperty>('/api/ai-property/read', { text, images })
      const found = rowsFor(result, form, isNew, text)
      if (!found.length && !result.units.length) { setError('AI found nothing new to fill in here.'); return }
      // What is already filled in stays, unless somebody ticks it. So does a unit we already have.
      const names = savedUnits.flatMap((u) => [plain(u.name), plain(u.unitNumber)]).filter(Boolean)
      setOff(new Set([
        ...found.filter((r) => r.now).map((r) => r.key),
        ...result.units.flatMap((u, i) => (u.name && names.includes(plain(u.name)) ? [`unit-${i}`] : [])),
      ]))
      setRows(found)
      setRead(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'AI could not read it.')
    } finally {
      setBusy(false)
    }
  }

  const toggle = (key: string) => setOff((prev) => {
    const next = new Set(prev)
    if (!next.delete(key)) next.add(key)
    return next
  })

  const chosenRows = rows.filter((r) => !off.has(r.key))
  const chosenUnits = read?.units.filter((_, i) => !off.has(`unit-${i}`)) ?? []
  const after = Object.assign({}, form, ...chosenRows.map((r) => r.patch)) as BuildingFormState
  const project = after.country !== 'LEBANON' && after.status === 'OFF_PLAN'

  function apply() {
    const patch: Partial<BuildingFormState> = {}
    const investment = { ...form.investment }
    for (const r of chosenRows) {
      if (r.key.startsWith('inv.')) Object.assign(investment, r.patch.investment)
      else Object.assign(patch, r.patch)
    }
    patch.investment = investment

    let rest = chosenUnits
    if (isNew && firstUnitEmpty && rest.length) {
      const [first, ...others] = rest
      rest = others
      const s = (v: number | null) => (v === null ? '' : String(v))
      const price = totalOf(first)
      patch.unitKind = first.kind
      onFirstUnit(
        {
          name: first.name ?? '', bedrooms: s(first.bedrooms), bathrooms: s(first.bathrooms), floor: s(first.floor),
          areaSqm: s(first.areaSqm), livingAreaSqm: s(first.livingAreaSqm), balconyAreaSqm: s(first.balconyAreaSqm),
          options: project ? finishesOf(first).map((f, i) => ({ ...optionBody(first)(f), id: `read-${i}` })) : [],
        },
        project ? {} : {
          enabled: !!price, intent: first.intent, priceMode: 'TOTAL', price: s(price),
          currency: first.currency, rentPeriod: first.rentPeriod,
        },
      )
    }
    onForm(patch)
    if (rest.length) onUnits(rest)
    setDone('Filled in. Read it through, then save.')
    setRead(null)
    setRows([])
    setText('')
    setFiles([])
  }

  const line = (key: string, label: string, value: string, now?: string) => (
    <li key={key}>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-slate-50">
        <input type="checkbox" checked={!off.has(key)} onChange={() => toggle(key)} className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300" />
        <span className="min-w-0 flex-1 text-sm">
          <span className="text-xs font-medium text-slate-500">{label}</span>
          <span className="block whitespace-pre-line break-words text-slate-800">{value}</span>
          {now && <span className="mt-0.5 block whitespace-pre-line break-words text-xs text-amber-700">Replaces: {now.length > 160 ? `${now.slice(0, 160)}…` : now}</span>}
        </span>
      </label>
    </li>
  )

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} disabled={disabled} className={btn}>
        <Sparkles className="h-4 w-4" /> Fill from a picture or text
      </button>
    )
  }

  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5" aria-label="Fill from a picture or text">
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900"><Sparkles className="h-4 w-4 text-slate-500" /> Fill from a picture or text</h3>
        <p className="mt-0.5 text-xs text-slate-500">Add a screenshot, a brochure photo or a price list, or paste the whole message. You see what was read before it goes in the form.</p>
      </div>

      {!read ? (
        <>
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const pasted = Array.from(e.clipboardData.files)
              if (pasted.length) { e.preventDefault(); addFiles(pasted) }
            }}
            rows={5}
            maxLength={15000}
            disabled={busy || disabled}
            placeholder="Paste the developer’s message here. You can paste a picture too."
            aria-label="Text about the property"
          />
          {files.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {files.map((f, i) => (
                <li key={previews[i]} className="relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={previews[i]} alt={f.name} className="h-24 w-24 rounded-lg border border-slate-200 bg-slate-50 object-cover text-xs" />
                  <button
                    type="button" disabled={busy} onClick={() => setFiles(files.filter((_, n) => n !== i))} aria-label={`Remove ${f.name}`}
                    className="absolute right-0 top-0 inline-flex h-11 w-11 items-start justify-end p-1"
                  ><span className="rounded-full bg-slate-900/70 p-1 text-white"><X className="h-3.5 w-3.5" /></span></button>
                </li>
              ))}
            </ul>
          )}
          {error && <InlineNote tone="error">{error}</InlineNote>}
          {done && <InlineNote tone="success">{done}</InlineNote>}
          <div className="flex flex-wrap gap-2">
            <input ref={picker} type="file" accept="image/*" multiple hidden onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = '' }} />
            <button type="button" onClick={() => picker.current?.click()} disabled={busy || disabled || files.length >= MAX_PICTURES} className={btn}>
              <ImagePlus className="h-4 w-4" /> Add pictures
            </button>
            <button type="button" onClick={run} disabled={busy || disabled || (!files.length && text.trim().length < 15)} className={primary}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />} {busy ? 'Reading, up to a minute…' : 'Read it with AI'}
            </button>
            {!isNew && !busy && <button type="button" onClick={() => setOpen(false)} className={btn}>Close</button>}
          </div>
        </>
      ) : (
        <>
          <InlineNote tone="info">Compare the prices and areas with the original before you fill the form. Untick anything that is wrong.</InlineNote>
          {read.leftOut.length > 0 && <InlineNote tone="warning">Left out because the figure is not written in your text: {read.leftOut.join(', ')}.</InlineNote>}
          {read.city && !placeOf(read.country ?? form.country, read) && (
            <InlineNote tone="warning">“{[read.neighborhood, read.city].filter(Boolean).join(', ')}” is not in the list of places. Pick the location by hand.</InlineNote>
          )}
          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {rows.map((r) => line(r.key, r.label, r.value, r.now))}
            {read.units.map((u, i) => line(`unit-${i}`, u.name ? `Unit ${u.name}` : `Unit ${i + 1}`, unitLine(u, project)))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={apply} disabled={disabled || (!chosenRows.length && !chosenUnits.length)} className={primary}>Fill the form</button>
            <button type="button" onClick={() => { setRead(null); setRows([]) }} className={btn}>Back</button>
          </div>
        </>
      )}
    </section>
  )
}
