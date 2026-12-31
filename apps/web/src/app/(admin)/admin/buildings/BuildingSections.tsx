'use client'

import { CountryPicker } from '@/components/admin/CountryPicker'
/**
 * The property form, in sections — the single source both create and edit render.
 *
 * Keeping them as separate exported sections rather than one monolithic form
 * lets the two screens differ where they genuinely differ (create walks you
 * through it in steps and can put the property on the market in the same pass;
 * edit shows everything at once next to a section nav) without the fields
 * themselves being written twice and drifting apart again.
 */

import { useState } from 'react'
import { PropertyDescription } from '@/components/property/PropertyDescription'
import {
  Building2, CalendarClock, Coins, ExternalLink, FileText, Image as ImageIcon, Loader2, Lock, MapPin,
  Plus, Search, Sparkles, Trash2, Wallet,
} from 'lucide-react'
import { LocationFields } from '@/components/admin/LocationFields'
import { OwnerPicker, type OwnerRef } from '@/components/admin/OwnerPicker'
import { BrokerPicker, type BrokerRef } from '@/components/admin/BrokerPicker'
import { AgentPicker } from '@/components/admin/AgentPicker'
import { DeveloperPicker } from '@/components/admin/DeveloperPicker'
import { PaymentPlansEditor } from '@/components/admin/PaymentPlansEditor'
import { ImageManager } from '@/components/admin/ui/ImageManager'
import {
  ChipsInput, CountedTextarea, Field, FieldGrid, InlineNote, MoneyInput,
  NumberInput, SelectInput, TextInput, Textarea, Toggle, CheckboxCard, SegmentedControl,
} from '@/components/admin/ui/form'
import { Disclosure, FormSection } from '@/components/admin/ui/layout'
import { siteFor } from '@/lib/market'
import type { PaymentPlan } from '@/lib/payment-plans'
import { parseCoordinates, type BuildingFormState } from './building-form-state'

export type Patch = (patch: Partial<BuildingFormState>) => void

interface SectionProps {
  f: BuildingFormState
  set: Patch
  disabled?: boolean
}

// ── Amenities ─────────────────────────────────────────────────────────────────

/**
 * A private generator and solar backup are selling points in Lebanon because
 * mains power isn't reliable. Abroad they're noise — nobody shopping in Batumi
 * asks whether the building has its own generator. The create form used to show
 * them regardless of market; only the edit form got this right.
 */
const LEBANON_ONLY = [
  { key: 'hasGenerator', label: 'Generator' },
  { key: 'hasSolarPower', label: 'Solar power' },
] as const

const SHARED = [
  { key: 'hasElevator', label: 'Elevator' },
  { key: 'hasSecurity', label: 'Security' },
] as const

/** A warehouse or shop has no pool or gym — only offer what's plausible. */
const RESIDENTIAL = [
  { key: 'hasPool', label: 'Pool' },
  { key: 'hasGym', label: 'Gym' },
  { key: 'hasConcierge', label: 'Concierge' },
  { key: 'hasGarden', label: 'Garden' },
  { key: 'hasRooftop', label: 'Rooftop' },
  { key: 'hasCentralAC', label: 'Central A/C' },
] as const

export function amenitiesFor(country: string, residential: boolean) {
  return [
    ...(country === 'LEBANON' ? LEBANON_ONLY : []),
    ...SHARED,
    ...(residential ? RESIDENTIAL : []),
  ]
}

// ── Basics ────────────────────────────────────────────────────────────────────

/** Exactly what a client will see — the same component both websites render. */
function DescriptionPreview({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className="mt-2">
      <button type="button" onClick={() => setOpen((v) => !v)} className="text-xs font-medium text-slate-600 underline underline-offset-2 hover:text-slate-900">
        {open ? 'Hide preview' : 'Preview how clients will see it'}
      </button>
      {open && (
        <div className="mt-2 rounded-xl border border-slate-200 bg-white p-5">
          <PropertyDescription description={text} />
        </div>
      )}
    </div>
  )
}

export function BasicsSection({
  f, set, disabled, owner, onOwnerChange, broker, onBrokerChange, unitCount, isNew, errors,
}: SectionProps & {
  owner: OwnerRef | null
  onOwnerChange: (o: OwnerRef | null) => void
  broker: BrokerRef | null
  onBrokerChange: (b: BrokerRef | null) => void
  /** More than one unit makes it a development, which has a structure to set. */
  unitCount: number
  isNew: boolean
  errors?: Record<string, string>
}) {
  // "Listing structure" only means something for an actual development. For the
  // ordinary single-property listing it's noise, so we hide it.
  const abroad = f.country !== 'LEBANON'
  const isDevelopment = unitCount > 1 || (f.kind && f.kind !== 'STANDALONE')

  return (
    <FormSection
      id="basics"
      title="The basics"
      description="What this property is and how it appears on the website."
      icon={<Building2 className="h-4 w-4" />}
    >
      <div className="space-y-5">
        {/* First, because the rest of the page follows from these two: which
            website, which location fields, and whether it is a project priced by
            finish or an apartment with its own price. */}
        <FieldGrid cols={2}>
          <Field label="Country" hint={<>Shows on <strong>{siteFor(f.country)}</strong>.</>}>
            <CountryPicker
              value={f.country}
              onChange={(country) => set({
                country,
                // Lebanese administrative divisions don't survive a market change.
                mohafazat: '', caza: '',
                // What we add abroad is almost always a project still being built.
                ...(isNew && country !== 'LEBANON' && !abroad ? { status: 'OFF_PLAN' } : {}),
              })}
              disabled={disabled}
              className="w-full min-h-11 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/15"
            />
          </Field>
          <Field
            label="Build status"
            hint={abroad ? (f.status === 'OFF_PLAN' ? 'A project: unit types priced by their finishes.' : 'Ready: each apartment has its own price.') : undefined}
          >
            <SelectInput value={f.status} onChange={(e) => set({ status: e.target.value })} disabled={disabled}>
              <option value="OFF_PLAN">Off-plan — not built yet</option>
              <option value="NEW_BUILD">New build — never lived in</option>
              <option value="RESALE">Resale — previously owned</option>
            </SelectInput>
          </Field>
        </FieldGrid>

        {f.status === 'OFF_PLAN' && <DeliveryDates f={f} set={set} disabled={disabled} />}

        <Field
          label="Title"
          required
          hint="Shown as the property's name on the website."
          error={errors?.title}
        >
          <TextInput
            value={f.title}
            onChange={(e) => set({ title: e.target.value })}
            placeholder="e.g. Verdun Residences"
            disabled={disabled}
            invalid={!!errors?.title}
            required
          />
        </Field>

        <DeveloperPicker
          value={f.developerId}
          onChange={(developerId) => set({ developerId })}
          country={f.country}
          disabled={disabled}
        />

        <div id="developer-link" className="scroll-mt-24 rounded-lg border border-slate-300 bg-slate-50 p-4">
          <Field
            label="Developer link"
            optional
            hint={<><Lock className="mr-1 inline h-3 w-3" />Office only: never on the website or in client documents. The developer’s sheet or page with everything for sale, its prices and what is left.</>}
            error={errors?.internalUrl}
          >
            <div className="flex gap-2">
              <TextInput
                type="url"
                value={f.internalUrl}
                onChange={(e) => set({ internalUrl: e.target.value })}
                placeholder="https://docs.google.com/spreadsheets/…"
                disabled={disabled}
                invalid={!!errors?.internalUrl}
                className="min-w-0 flex-1"
              />
              {isWebAddress(f.internalUrl) && (
                <a href={f.internalUrl.trim()} target="_blank" rel="noopener noreferrer"
                  className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50">
                  <ExternalLink className="h-3.5 w-3.5" /> Open
                </a>
              )}
            </div>
          </Field>
        </div>

        {/* Publishing is a decision, not a dropdown among dropdowns — it is the
            one setting here that changes whether the public can see any of this. */}
        <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-4">
          <Field label="Who can see it" className="max-w-md">
            <SegmentedControl
              value={f.visibility}
              onChange={(v) => set({ visibility: v })}
              options={[
                { value: 'PUBLIC', label: 'Public', hint: 'Anyone on the website' },
                { value: 'ELITE_ONLY', label: 'Elite only', hint: 'Signed-in elite clients' },
                { value: 'HIDDEN', label: 'Hidden', hint: 'Back office only' },
              ]}
            />
          </Field>
          <p className="text-xs text-slate-500">
            {f.visibility === 'PUBLIC'
              ? <>Visible to everyone on <strong>{siteFor(f.country)}</strong>.</>
              : f.visibility === 'ELITE_ONLY'
                ? 'Only signed-in elite clients will find it.'
                : 'Nobody outside the back office can see this, whatever its listings say.'}
          </p>
          <Toggle
            checked={f.featured}
            onChange={(v) => set({ featured: v })}
            label="Feature this property"
            hint="Pushes it to the top of the catalogue and onto the homepage."
            disabled={disabled}
          />
        </div>

        <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50/60 p-4">
          <p className="flex items-center gap-1.5 text-sm font-medium text-slate-700">
            <Lock className="h-3.5 w-3.5 text-slate-400" /> Office only
            <span className="font-normal text-slate-500">— never on the website or in client documents</span>
          </p>
          {/* Owner and broker are separate: a broker is not the client selling.
              Either may be empty. A project abroad is resold, so its owner shows
              only when one is attached already (old data), to be removable. */}
          <FieldGrid cols={2}>
            {(!abroad || owner) && (
              <OwnerPicker
                value={owner}
                onChange={onOwnerChange}
                hint="The client who owns this property. Leave empty when a broker brought it, or for developer stock."
              />
            )}
            <BrokerPicker value={broker} onChange={onBrokerChange} disabled={disabled} />
          </FieldGrid>
        </div>

        <Field
          label="One-line summary"
          optional
          hint="The sentence under the title on cards and search results."
        >
          <TextInput
            value={f.shortDescription}
            onChange={(e) => set({ shortDescription: e.target.value })}
            placeholder="e.g. Sea-view apartments in the heart of Verdun"
            disabled={disabled}
            maxLength={200}
          />
        </Field>

        <Field
          label="Full description"
          optional
          hint="The body text on the property page, on both websites. Emoji at the start of a line make an aligned list; a line in CAPITALS or ending with “:” after an emoji becomes a heading; • or - makes bullets; an empty line starts a new paragraph."
        >
          <Textarea
            value={f.description}
            onChange={(e) => set({ description: e.target.value })}
            rows={12}
            placeholder={'Describe the property, the building and the area…\n\n💰 PAYMENT PLAN:\n• 30% down payment\n🌊 Sea view from every floor'}
            disabled={disabled}
          />
          <DescriptionPreview text={f.description} />
        </Field>

        {/* Two dropdowns that are right by default and almost never touched.
            Leaving them in the open cost as much attention as the title. */}
        <Disclosure
          label="More"
          hint={isDevelopment ? 'Structure · who listed it · handling agent' : 'Who listed it · handling agent'}
        >
          {isDevelopment && (
            <Field
              label="Listing structure"
              hint="How the development is organised. Property types are set per unit."
            >
              <SelectInput value={f.kind} onChange={(e) => set({ kind: e.target.value })} disabled={disabled}>
                <option value="STANDALONE">Single property</option>
                <option value="PROJECT">Project — several units</option>
                <option value="COMMUNITY">Community / compound</option>
                <option value="MIXED_USE">Mixed use — residential + commercial</option>
              </SelectInput>
            </Field>
          )}
          <Field label="Who listed it" hint="Only changes how it is labelled and filtered in here.">
            <SelectInput value={f.source} onChange={(e) => set({ source: e.target.value })} disabled={disabled}>
              <option value="ADMIN">Our office</option>
              <option value="OWNER">The property owner</option>
            </SelectInput>
          </Field>
          {/* `agentId` has always been a column the public property page renders
              an entire agent card from, and no screen anywhere could set it. */}
          <AgentPicker value={f.agentId} onChange={(agentId) => set({ agentId })} disabled={disabled} />
        </Disclosure>
      </div>
    </FormSection>
  )
}

/** The internal link is clicked, so it has to be a web address. */
export const isWebAddress = (v: string) => /^https?:\/\/\S+\.\S+/i.test(v.trim())

/** When it is finished and when keys go over. In the basics for off-plan, else with the figures. */
function DeliveryDates({ f, set, disabled }: SectionProps) {
  const inv = f.investment
  const setInv = (patch: Partial<typeof inv>) => set({ investment: { ...inv, ...patch } })
  return (
    <FieldGrid cols={2}>
      <Field label="Completion date" optional hint="When the building is finished.">
        <TextInput type="date" value={inv.completionDate} onChange={(e) => setInv({ completionDate: e.target.value })} disabled={disabled} />
      </Field>
      <Field label="Handover date" optional hint="When keys go to the buyer. New payment plans start from it.">
        <TextInput type="date" value={inv.handoverDate} onChange={(e) => setInv({ handoverDate: e.target.value })} disabled={disabled} />
      </Field>
    </FieldGrid>
  )
}

// ── Location ──────────────────────────────────────────────────────────────────

export function LocationSection({ f, set, disabled, errors }: SectionProps & { errors?: Record<string, string> }) {
  const [pasteError, setPasteError] = useState<string | null>(null)
  const coords = f.latitude && f.longitude ? `${f.latitude}, ${f.longitude}` : null

  /**
   * One paste box fills the map link and the coordinates together. Asking for
   * latitude and longitude as two decimal numbers is why both columns were
   * empty on every property in the database.
   */
  function handleMapPaste(raw: string) {
    set({ locationUrl: raw })
    setPasteError(null)
    if (!raw.trim()) { set({ latitude: '', longitude: '' }); return }
    const parsed = parseCoordinates(raw)
    if (parsed) {
      set({ latitude: String(parsed.lat), longitude: String(parsed.lng) })
    } else if (/maps\.app\.goo\.gl|goo\.gl\/maps/.test(raw)) {
      setPasteError('Short Google links don’t carry coordinates. Open it, then copy the full URL from the address bar.')
    }
  }

  return (
    <FormSection
      id="location"
      title="Where it is"
      description="How buyers find it, by area and on a map."
      icon={<MapPin className="h-4 w-4" />}
    >
      <div className="space-y-4">
        <LocationFields
          country={f.country}
          value={{ mohafazat: f.mohafazat, caza: f.caza, city: f.city, neighborhood: f.neighborhood }}
          onChange={(patch) => set(patch)}
        />
        {errors?.location && <InlineNote tone="error">{errors.location}</InlineNote>}

        <Field label="Street address" optional>
          <TextInput
            value={f.address}
            onChange={(e) => set({ address: e.target.value })}
            placeholder="Building, street"
            disabled={disabled}
          />
        </Field>

        <Field label="Distance to the sea (meters)" optional>
          <NumberInput
            min="0"
            step="1"
            value={f.distanceToSea}
            onChange={(e) => set({ distanceToSea: e.target.value })}
            placeholder="150"
            disabled={disabled}
          />
        </Field>

        <Field
          label="Google Maps link"
          optional
          hint="Paste the full URL from the address bar — the coordinates are read out of it."
          error={pasteError ?? undefined}
        >
          <TextInput
            type="url"
            value={f.locationUrl}
            onChange={(e) => handleMapPaste(e.target.value)}
            placeholder="https://www.google.com/maps/place/…/@33.8886,35.4955,17z"
            disabled={disabled}
            invalid={!!pasteError}
          />
        </Field>

        {coords ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm">
            <MapPin className="h-4 w-4 shrink-0 text-emerald-600" />
            <span className="font-medium text-emerald-800">Pinned at {coords}</span>
            <a
              href={`https://www.google.com/maps/search/?api=1&query=${f.latitude},${f.longitude}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-medium text-emerald-700 underline hover:text-emerald-900"
            >
              Check on a map
            </a>
            <button
              type="button"
              onClick={() => set({ latitude: '', longitude: '' })}
              className="ml-auto text-xs text-emerald-700 hover:text-red-600"
            >
              Clear
            </button>
          </div>
        ) : null}

        <Disclosure label="More" hint="Post code · coordinates by hand">
          <Field label="Post code" optional className="max-w-xs">
            <TextInput
              value={f.zipCode}
              onChange={(e) => set({ zipCode: e.target.value })}
              disabled={disabled}
            />
          </Field>
          <FieldGrid cols={2}>
            <Field label="Latitude" optional>
              <NumberInput
                step="any"
                value={f.latitude}
                onChange={(e) => set({ latitude: e.target.value })}
                placeholder="33.8886"
                disabled={disabled}
              />
            </Field>
            <Field label="Longitude" optional>
              <NumberInput
                step="any"
                value={f.longitude}
                onChange={(e) => set({ longitude: e.target.value })}
                placeholder="35.4955"
                disabled={disabled}
              />
            </Field>
          </FieldGrid>
        </Disclosure>
      </div>
    </FormSection>
  )
}

// ── Building specs + amenities ────────────────────────────────────────────────

/**
 * Everything that makes the property worth buying, in one place: the building's
 * facts, its amenities, and the selling points — which used to be two separate
 * sections far apart, so "pool" was ticked in one and "rooftop pool with sea
 * view" typed in the other.
 */
export function BuildingSellingSection({
  f, set, disabled, residential, showFacts,
}: SectionProps & { residential: boolean; showFacts: boolean }) {
  const amenities = amenitiesFor(f.country, residential)

  return (
    <FormSection
      id="highlights"
      title="Building & selling points"
      description="What the building offers and why it is worth buying — printed on the property page and in the PDF proposal."
      icon={<Sparkles className="h-4 w-4" />}
    >
      <div className="space-y-6">
        {showFacts && (
        <div>
        <p className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-500">The building</p>
        <FieldGrid cols={4}>
          <Field label="Built year" optional>
            <NumberInput
              value={f.builtYear}
              onChange={(e) => set({ builtYear: e.target.value })}
              placeholder="2023"
              min="1800"
              max="2100"
              disabled={disabled}
            />
          </Field>
          <Field label="Floors" optional>
            <NumberInput
              value={f.totalFloors}
              onChange={(e) => set({ totalFloors: e.target.value })}
              placeholder="12"
              min="1"
              disabled={disabled}
            />
          </Field>
          <Field label="Parking spaces" optional hint="In the whole building.">
            <NumberInput
              value={f.parkingSpaces}
              onChange={(e) => set({ parkingSpaces: e.target.value })}
              placeholder="50"
              min="0"
              disabled={disabled}
            />
          </Field>
          <Field label="Available from" optional hint="Leave empty if it is ready now.">
            <TextInput
              type="date"
              value={f.availableFrom}
              onChange={(e) => set({ availableFrom: e.target.value })}
              disabled={disabled}
            />
          </Field>
        </FieldGrid>
        </div>
        )}

        <div>
          <p className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-500">Amenities</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {amenities.map(({ key, label }) => (
              <CheckboxCard
                key={key}
                checked={f[key]}
                onChange={(v) => set({ [key]: v } as Partial<BuildingFormState>)}
                label={label}
                disabled={disabled}
              />
            ))}
          </div>
          {f.country === 'LEBANON' && (
            <p className="mt-2 text-xs text-slate-500">
              Generator and solar are offered because mains power in Lebanon isn&rsquo;t reliable — they don&rsquo;t appear on other markets.
            </p>
          )}
        </div>

        <SellingPoints value={f.highlightedFeatures} onChange={(v) => set({ highlightedFeatures: v })} disabled={disabled} />
      </div>
    </FormSection>
  )
}

/** "Point — detail" is how a selling point with a detail is stored (one string, no schema change). */
export const POINT_SEPARATOR = ' — '
const splitPoint = (s: string) => {
  const i = s.indexOf(POINT_SEPARATOR)
  return i === -1 ? { point: s, detail: '' } : { point: s.slice(0, i), detail: s.slice(i + POINT_SEPARATOR.length) }
}

/**
 * Selling points as rows — the point, and an optional detail that says why it
 * matters ("Sea view from every floor — every apartment faces the Black Sea").
 * A bare chip could only hold the headline.
 */
function SellingPoints({ value, onChange, disabled }: { value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const rows = value.map(splitPoint)
  const write = (next: Array<{ point: string; detail: string }>) =>
    onChange(next.map((r) => (r.detail.trim() ? `${r.point}${POINT_SEPARATOR}${r.detail.trim()}` : r.point)))
  const update = (i: number, patch: Partial<{ point: string; detail: string }>) =>
    write(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const unused = HIGHLIGHT_SUGGESTIONS.filter((s) => !rows.some((r) => r.point.toLowerCase() === s.toLowerCase()))

  return (
    <div>
      <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">Selling points</p>
      <p className="mb-2.5 text-xs text-slate-500">The short reasons to buy, as bullets. Add a detail when the point needs one.</p>
      <ul className="space-y-2">
        {rows.map((r, i) => (
          <li key={i} className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]">
            <TextInput value={r.point} onChange={(e) => update(i, { point: e.target.value })} placeholder="Sea view from every floor" disabled={disabled} aria-label="Selling point" />
            <TextInput value={r.detail} onChange={(e) => update(i, { detail: e.target.value })} placeholder="Detail (optional) — every apartment faces the Black Sea" disabled={disabled} aria-label="Detail" />
            <button type="button" onClick={() => write(rows.filter((_, j) => j !== i))} disabled={disabled} aria-label="Remove selling point"
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600">
              <Trash2 className="h-4 w-4" />
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button type="button" onClick={() => write([...rows, { point: '', detail: '' }])} disabled={disabled}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 text-xs font-medium text-slate-600 hover:border-slate-400 hover:bg-slate-50">
          <Plus className="h-3.5 w-3.5" /> Add selling point
        </button>
        {unused.slice(0, 8).map((s) => (
          <button key={s} type="button" onClick={() => write([...rows, { point: s, detail: '' }])} disabled={disabled}
            className="min-h-9 rounded-full bg-slate-100 px-3 text-xs text-slate-600 hover:bg-slate-200">
            + {s}
          </button>
        ))}
      </div>
    </div>
  )
}

// ── Highlights ────────────────────────────────────────────────────────────────

const HIGHLIGHT_SUGGESTIONS = [
  'Sea view', 'Mountain view', 'City view', 'Private pool', 'Terrace',
  'Corner unit', 'Fully furnished', 'Maid’s room', 'Storage room', 'Open kitchen',
]

// ── Media ─────────────────────────────────────────────────────────────────────

export function MediaSection({
  f, set, disabled, buildingId, deleteFromStorage = true,
}: SectionProps & { buildingId?: string; deleteFromStorage?: boolean }) {
  // Tells the upload which property it belongs to, so files land in
  // properties/<PG-ref>_<slug>/… in R2. The id once the property exists; until
  // then nothing the server can match, and it stages the files and moves them
  // into the folder when the property is saved (backend utils/media-layout.ts).
  const slug = (buildingId || '').trim()

  return (
    <FormSection
      id="media"
      title="Photos & video"
      description="Drop everything in one place. The first photo is the cover — it is what every card, search result and share link shows."
      icon={<ImageIcon className="h-4 w-4" />}
    >
      {/* One dropzone for photos and video, one box for links.
          This was four controls — a photo dropzone, an "upload a video" button,
          a YouTube field and a virtual-tour field — sitting next to each other
          with no visible reason to pick one over another. They are four database
          columns, which is not a reason. */}
      <ImageManager
        value={f.images}
        onChange={(images) => set({ images })}
        folder="buildings"
        propertySlug={slug}
        deleteFromStorage={deleteFromStorage}
        disabled={disabled}
        media={{
          videoUrl: f.videoUrl,
          youtubeUrls: f.youtubeUrls,
          virtualTourUrl: f.virtualTourUrl,
          onChange: (patch) => set(patch),
        }}
      />
    </FormSection>
  )
}

// ── Investment ────────────────────────────────────────────────────────────────

export function InvestmentSection({ f, set, disabled }: SectionProps) {
  const inv = f.investment
  const setInv = (patch: Partial<typeof inv>) => set({ investment: { ...inv, ...patch } })
  const international = f.country !== 'LEBANON'
  const offPlan = f.status === 'OFF_PLAN'
  const extrasSet = [inv.serviceFee, inv.propertyTax, ...(offPlan ? [] : [inv.completionDate, inv.handoverDate])].filter(Boolean).length

  return (
    <FormSection
      id="investment"
      title="Investment & returns"
      description="What an investor is shown. Leave it empty and the property simply shows no figures."
      icon={<Coins className="h-4 w-4" />}
    >
      <div className="space-y-6">
        <div>
          <p className="mb-2.5 text-sm font-medium text-slate-700">Returns</p>
          <FieldGrid cols={4}>
            <Field label="Expected ROI" optional hint="Headline figure.">
              <NumberInput
                unit="%" step="0.1" min="0"
                value={inv.expectedROI}
                onChange={(e) => setInv({ expectedROI: e.target.value })}
                placeholder="14"
                disabled={disabled}
              />
            </Field>
            <Field label="Rental yield" optional>
              <NumberInput
                unit="%" step="0.1" min="0"
                value={inv.rentalYield}
                onChange={(e) => setInv({ rentalYield: e.target.value })}
                placeholder="8"
                disabled={disabled}
              />
            </Field>
            <Field label="Capital growth" optional>
              <NumberInput
                unit="%" step="0.1"
                value={inv.capitalGrowth}
                onChange={(e) => setInv({ capitalGrowth: e.target.value })}
                placeholder="6"
                disabled={disabled}
              />
            </Field>
            <Field label="Annual appreciation" optional>
              <NumberInput
                unit="%" step="0.1"
                value={inv.annualAppreciation}
                onChange={(e) => setInv({ annualAppreciation: e.target.value })}
                placeholder="5"
                disabled={disabled}
              />
            </Field>
          </FieldGrid>
        </div>

        <div>
          <p className="mb-2.5 text-sm font-medium text-slate-700">Entry & rent</p>
          <FieldGrid cols={4}>
            <Field label="Entry price" optional hint="Smallest ticket into the project.">
              <MoneyInput
                value={inv.minInvestment}
                onChange={(e) => setInv({ minInvestment: e.target.value })}
                placeholder="80000"
                disabled={disabled}
              />
            </Field>
            <Field label="Average rent" optional hint="Per month.">
              <MoneyInput
                value={inv.averageRentPerMonth}
                onChange={(e) => setInv({ averageRentPerMonth: e.target.value })}
                placeholder="900"
                disabled={disabled}
              />
            </Field>
          </FieldGrid>
        </div>

        <Disclosure
          label={offPlan ? 'Running costs' : 'Running costs & delivery dates'}
          hint={offPlan ? 'Service fee · property tax' : 'Service fee · property tax · completion · handover'}
          badge={extrasSet ? `${extrasSet} set` : undefined}
        >
          <FieldGrid cols={2}>
            <Field label="Service fee" optional hint="Per year.">
              <MoneyInput
                value={inv.serviceFee}
                onChange={(e) => setInv({ serviceFee: e.target.value })}
                placeholder="1200"
                disabled={disabled}
              />
            </Field>
            <Field label="Property tax" optional hint="Per year.">
              <MoneyInput
                value={inv.propertyTax}
                onChange={(e) => setInv({ propertyTax: e.target.value })}
                placeholder="400"
                disabled={disabled}
              />
            </Field>
          </FieldGrid>

          {!offPlan && (
            <div>
              <p className="mb-2.5 flex items-center gap-1.5 text-sm font-medium text-slate-700">
                <CalendarClock className="h-3.5 w-3.5 text-slate-400" /> Delivery
              </p>
              <DeliveryDates f={f} set={set} disabled={disabled} />
            </div>
          )}
        </Disclosure>

        <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
          <Toggle
            checked={inv.mortgageAvailable}
            onChange={(v) => setInv({ mortgageAvailable: v })}
            label="Mortgage available"
            hint="A bank in this market will lend against it."
            disabled={disabled}
          />
          <Toggle
            checked={inv.isGoldenVisaEligible}
            onChange={(v) => setInv({ isGoldenVisaEligible: v })}
            label="Residency-by-investment eligible"
            hint={
              international
                ? 'The first question an international buyer asks. Shows as a badge on the card.'
                : 'Rarely applies to Lebanese stock.'
            }
            disabled={disabled}
          />
          {inv.isGoldenVisaEligible && (
            <Field label="Minimum for residency" optional className="max-w-xs">
              <MoneyInput
                value={inv.goldenVisaMinAmount}
                onChange={(e) => setInv({ goldenVisaMinAmount: e.target.value })}
                placeholder="100000"
                disabled={disabled}
              />
            </Field>
          )}
        </div>
      </div>
    </FormSection>
  )
}

// ── Payment plans ─────────────────────────────────────────────────────────────

export function PaymentPlansSection({ f, set, disabled, oldTerms }: SectionProps & { oldTerms?: PaymentPlan | null }) {
  const abroad = f.country !== 'LEBANON'
  return (
    <FormSection
      id="payment"
      title={abroad ? 'Payment plans & parking' : 'Payment plans'}
      description="The one place for payment terms. Shown on the property page and in the PDF."
      icon={<Wallet className="h-4 w-4" />}
    >
      <div className="space-y-6">
        <PaymentPlansEditor
          value={f.paymentPlans}
          onChange={(paymentPlans) => set({ paymentPlans })}
          handoverDate={f.investment.handoverDate}
          oldTerms={oldTerms}
        />
        {abroad && (
          <Field
            label="Price of a parking space"
            optional
            className="max-w-sm"
            hint="Parking is never included with the apartment. Clients see it as optional, at this price."
          >
            <MoneyInput
              value={f.parkingPrice}
              onChange={(e) => set({ parkingPrice: e.target.value })}
              placeholder="10000"
              disabled={disabled}
            />
          </Field>
        )}
      </div>
    </FormSection>
  )
}

// ── SEO ───────────────────────────────────────────────────────────────────────

export function SeoSection({
  f, set, disabled, onGenerate, generating, generateError, generateDisabledReason,
}: SectionProps & {
  onGenerate: () => void
  generating: boolean
  generateError?: string | null
  /** Why the AI button can't run yet — shown instead of a dead button. */
  generateDisabledReason?: string | null
}) {
  return (
    <FormSection
      id="seo"
      title="Search engines"
      description="How this property appears in Google. Left empty, the site writes a sensible fallback."
      icon={<Search className="h-4 w-4" />}
      aside={
        <button
          type="button"
          onClick={onGenerate}
          disabled={generating || !!generateDisabledReason || disabled}
          title={generateDisabledReason ?? 'Write SEO from this property’s details'}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50 px-3 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-100 disabled:opacity-50"
        >
          {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {generating ? 'Writing…' : 'Write with AI'}
        </button>
      }
    >
      <div className="space-y-4">
        {generateError && <InlineNote tone="error">{generateError}</InlineNote>}
        {generateDisabledReason && <p className="text-xs text-slate-500">{generateDisabledReason}</p>}

        <Field label="Page title" optional hint="Google shows about 60 characters.">
          <TextInput
            value={f.metaTitle}
            onChange={(e) => set({ metaTitle: e.target.value })}
            placeholder="Sea-view apartments in Verdun, Beirut | PropGroup"
            disabled={disabled}
          />
        </Field>

        <Field label="Page description" optional hint="Google shows about 160 characters.">
          <CountedTextarea
            value={f.metaDescription}
            max={160}
            rows={3}
            onChange={(e) => set({ metaDescription: e.target.value })}
            placeholder="A short pitch shown under the title in search results."
            disabled={disabled}
          />
        </Field>

        {/* A search preview, because nobody can picture a meta description. */}
        {(f.metaTitle || f.metaDescription) && (
          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              Google preview
            </p>
            <p className="truncate text-sm text-[#1a0dab]">{f.metaTitle || f.title}</p>
            <p className="truncate text-xs text-[#006621]">{siteFor(f.country)}</p>
            <p className="mt-0.5 line-clamp-2 text-xs text-slate-600">
              {f.metaDescription || f.shortDescription || 'No description yet.'}
            </p>
          </div>
        )}
      </div>
    </FormSection>
  )
}

// ── Documents ─────────────────────────────────────────────────────────────────

export function DocumentsSection({ children }: { children: React.ReactNode }) {
  return (
    <FormSection
      id="documents"
      title="Documents"
      description="Floor plans, brochures and contracts. Public ones show on the property page."
      icon={<FileText className="h-4 w-4" />}
    >
      {children}
    </FormSection>
  )
}
