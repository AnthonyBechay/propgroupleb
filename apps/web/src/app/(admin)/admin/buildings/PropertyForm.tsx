'use client'

import { useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  Building2, ClipboardList, Coins, ExternalLink, FileText, Home, Image as ImageIcon, LayoutList,
  MapPin, Search, Share2, Sparkles, Wallet,
} from 'lucide-react'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import { toast } from '@/components/ui/use-toast'
import { BuildingDocumentsManager } from '@/components/admin/BuildingDocumentsManager'
import { type OwnerRef } from '@/components/admin/OwnerPicker'
import { type BrokerRef } from '@/components/admin/BrokerPicker'
import { InlineNote } from '@/components/admin/ui/form'
import { PageHeader, SaveBar, SectionNav, type SectionLink } from '@/components/admin/ui/layout'
import { useUnsavedChanges } from '@/components/admin/ui/useUnsavedChanges'
import { countryFlag, siteFor } from '@/lib/market'
import { isKnownLocation } from '@/lib/lebanon-locations'
import { isResidential, showsBuildingSpecs, unitTypeChoice, unitTypeChoiceLabel } from '@/lib/property-types'
import { planFromOldTerms } from '@/lib/payment-plans'
import { areaPayload } from './UnitFields'
import {
  BasicsSection, BuildingSellingSection, DocumentsSection, InvestmentSection,
  LocationSection, MediaSection, PaymentPlansSection, SeoSection, isWebAddress,
} from './BuildingSections'
import {
  EMPTY_FIRST_LISTING, EMPTY_FIRST_UNIT, FirstUnitSection, listingTotal,
  type FirstListing, type FirstUnit,
} from './FirstUnitSection'
import { UnitsManager } from './UnitsManager'
import { ContentCheckCard, type ContentCheck } from './ContentCheckCard'
import { adminPost } from '@/lib/api/use-admin-data'
import { FillFromCard, PendingUnitsCard, createReadUnit, type ReadUnit } from './FillFromCard'
import { ProjectCommissionSection } from './ProjectCommissionSection'
import { useAuth } from '@/contexts/AuthContext'
import { canSeeMoney } from '@/lib/permissions'
import { buildingPayload, emptyBuildingForm, type BuildingFormState } from './building-form-state'

interface Props {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initialData?: any
  buildingId?: string
}

/**
 * One property, one page — for creating it and for editing it.
 *
 * There used to be two screens that shared a subject and nothing else. Creating
 * was a four-step wizard; editing was a long scroll behind a tab bar, with the
 * units on the *other* tab and only reachable after the first save. So the
 * thing you learned while adding a property told you nothing about how to
 * change it, and pricing was a second visit to a second screen.
 *
 * Now both render the same sections in the same order. The only difference is
 * the one that is real: before the first save there is no record for units and
 * documents to hang off, so that slot holds the first unit inline; afterwards
 * the same slot holds the full units manager. Nothing moves.
 */
export function PropertyForm({ initialData, buildingId }: Props) {
  const router = useRouter()
  const isEdit = !!buildingId
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const units: any[] = useMemo(
    () => (Array.isArray(initialData?.units) ? initialData.units : []),
    [initialData],
  )

  const [form, setForm] = useState<BuildingFormState>(() => emptyBuildingForm(initialData))
  const [owner, setOwner] = useState<OwnerRef | null>(
    initialData?.ownerLead
      ? {
          id: initialData.ownerLead.id,
          name: initialData.ownerLead.name,
          phone: initialData.ownerLead.phone ?? initialData.ownerLead.whatsapp ?? null,
        }
      : null,
  )
  const [broker, setBroker] = useState<BrokerRef | null>(
    initialData?.broker
      ? { id: initialData.broker.id, name: initialData.broker.name, company: initialData.broker.company ?? null }
      : null,
  )
  // Only used while creating — afterwards the units manager owns this.
  const [firstUnit, setFirstUnit] = useState<FirstUnit>(EMPTY_FIRST_UNIT)
  const [firstListing, setFirstListing] = useState<FirstListing>(EMPTY_FIRST_LISTING)

  /** Units the AI read. They are created when the property is saved. */
  const [pendingUnits, setPendingUnits] = useState<ReadUnit[]>([])
  /** Bumped to make the units manager load again. */
  const [unitsKey, setUnitsKey] = useState(0)

  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [aiLoading, setAiLoading] = useState(false)
  const [aiError, setAiError] = useState<string | null>(null)

  const [check, setCheck] = useState<ContentCheck | null>(initialData?.contentCheck ?? null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)

  /** Compares the saved description with the saved details. Only on a click: each run costs tokens. */
  async function runCheck() {
    setChecking(true)
    setCheckError(null)
    try {
      setCheck(await adminPost<ContentCheck>(`/api/ai-property/check/${buildingId}`))
    } catch (e) {
      setCheckError(e instanceof Error ? e.message : 'The check did not run.')
    } finally {
      setChecking(false)
    }
  }

  async function dismissRemark(quote: string) {
    try {
      setCheck(await adminPost<ContentCheck>(`/api/ai-property/check/${buildingId}/dismiss`, { quote }))
    } catch (e) {
      setCheckError(e instanceof Error ? e.message : 'Could not hide it.')
    }
  }

  const snapshot = (pending = pendingUnits) =>
    JSON.stringify({ form, ownerId: owner?.id ?? null, brokerId: broker?.id ?? null, firstUnit, firstListing, pending })
  const baseline = useRef(snapshot())
  const dirty = snapshot() !== baseline.current
  useUnsavedChanges(
    dirty && !saving,
    isEdit
      ? 'You have unsaved changes. Leave this page and lose them?'
      : 'This property has not been created yet. Leave and lose it?',
  )

  const set = (patch: Partial<BuildingFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }))
    setSaved(false)
  }

  const abroad = form.country !== 'LEBANON'
  /** Off-plan abroad: unit types priced by finish, sold through no listing. */
  const project = abroad && form.status === 'OFF_PLAN'
  const oldTerms = useMemo(() => planFromOldTerms(initialData), [initialData])

  // Which sections apply comes from the shared type registry, once — so the
  // form, the filters and the public pages always agree.
  const kindsInPlay = units.length > 0 ? units.map((u) => u.kind) : [form.unitKind]
  const showBuildingSpecs = kindsInPlay.some((k) => showsBuildingSpecs(k))
  const residential = kindsInPlay.some((k) => isResidential(k))

  const { user } = useAuth()
  const sections: SectionLink[] = [
    { id: 'basics', label: 'The basics', icon: Building2 },
    { id: 'location', label: 'Where it is', icon: MapPin },
    {
      id: 'unit',
      label: project || (abroad && units.some((u) => u.isUnitType)) ? 'Unit types & finishes' : isEdit ? 'Units & pricing' : 'Unit & price',
      icon: isEdit ? LayoutList : Home,
    },
    { id: 'payment', label: abroad ? 'Payment plans & parking' : 'Payment plans', icon: Wallet },
    { id: 'highlights', label: 'Building & selling points', icon: Sparkles },
    { id: 'media', label: 'Photos & video', icon: ImageIcon },
    { id: 'investment', label: 'Investment', icon: Coins },
    ...(isEdit && canSeeMoney(user?.role) ? [{ id: 'commission', label: 'Commission', icon: Coins }] : []),
    ...(isEdit ? [{ id: 'documents', label: 'Documents', icon: FileText }] : []),
    { id: 'seo', label: 'Search engines', icon: Search },
  ]

  // ── Validation ──────────────────────────────────────────────────────────────

  function validate(): boolean {
    const errs: Record<string, string> = {}
    if (!form.title.trim()) errs.title = 'A property needs a title before it can be saved.'

    // The curated gazetteer only covers Lebanon. Enforcing it everywhere made
    // every imported Batumi property impossible to save.
    if (form.country === 'LEBANON' && !isKnownLocation({ city: form.city, neighborhood: form.neighborhood })) {
      errs.location = 'Pick a location from the search list — Lebanese locations come from a fixed gazetteer.'
    } else if (form.country !== 'LEBANON' && !form.city.trim()) {
      errs.location = 'Enter a city.'
    }

    if (form.internalUrl.trim() && !isWebAddress(form.internalUrl)) {
      errs.internalUrl = 'Paste the full address, starting with https://.'
    }

    if (!isEdit && !project && firstListing.enabled) {
      const area = firstUnit.areaSqm !== '' ? Number(firstUnit.areaSqm) : 0
      if (!firstListing.price || Number(firstListing.price) <= 0) {
        errs.price = 'Enter a price, or switch off "Put it on the market now".'
      } else if (firstListing.priceMode === 'PER_SQM' && area <= 0) {
        errs.price = 'Set the area first — a price per m² needs one.'
      }
    }

    setFieldErrors(errs)
    if (Object.keys(errs).length) {
      const first = errs.title || errs.internalUrl ? 'basics' : errs.location ? 'location' : 'unit'
      document.getElementById(first)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return false
    }
    return true
  }

  // ── Save ────────────────────────────────────────────────────────────────────

  async function handleSubmit(e?: React.FormEvent) {
    e?.preventDefault()
    if (inFlight.current) return
    setError(null)
    if (!validate()) return

    inFlight.current = true
    setSaving(true)

    const payload = {
      ...buildingPayload(form, { showBuildingSpecs }),
      ownerLeadId: owner?.id ?? null,
      brokerId: broker?.id ?? null,
    }

    try {
      const res = await fetch(
        isEdit ? `${apiUrl}/api/buildings/${buildingId}` : `${apiUrl}/api/buildings`,
        {
          method: isEdit ? 'PUT' : 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data.message || data.error || 'Could not save this property.')
        inFlight.current = false
        setSaving(false)
        return
      }

      if (isEdit) {
        const missed = await createPending(buildingId!)
        setPendingUnits(missed)
        if (pendingUnits.length) setUnitsKey((k) => k + 1)
        // Unsaved units keep the page "unsaved", so saving again retries only them.
        baseline.current = snapshot([])
        inFlight.current = false
        setSaving(false)
        setSaved(true)
        if (!missed.length) toast({ title: 'Saved', description: `${form.title} is up to date.` })
        setTimeout(() => setSaved(false), 2500)
        router.refresh()
        return
      }

      const newId = (data.data ?? data)?.id
      if (!newId) {
        setError('The property was not created.')
        inFlight.current = false
        setSaving(false)
        return
      }

      await createFirstUnitAndListing(newId)
      await createPending(newId)
      const onMarket = project ? firstUnit.options.length > 0 : firstListing.enabled

      toast({
        title: 'Property created',
        description: onMarket
          ? `${form.title} is on the market.`
          : `${form.title} was saved without a price.`,
      })
      // Land on the property itself, not the list. There is almost always
      // something else to add, and it is the same page you were just on.
      baseline.current = snapshot()
      router.push(`/admin/buildings/${newId}`)
      router.refresh()
    } catch {
      setError('Network error — nothing was saved.')
      inFlight.current = false
      setSaving(false)
    }
  }

  /** Creates the units the AI read, one by one, and answers with those that failed. */
  async function createPending(id: string): Promise<ReadUnit[]> {
    const missed: ReadUnit[] = []
    const noPrice: string[] = []
    for (const u of pendingUnits) {
      const result = await createReadUnit(apiUrl, id, u, project)
      if (result === 'failed') missed.push(u)
      if (result === 'no-price') noPrice.push(u.name || unitTypeChoiceLabel(unitTypeChoice(u.kind, u.bedrooms)))
    }
    if (missed.length) {
      toast({
        title: `${missed.length} unit${missed.length === 1 ? ' was' : 's were'} not added`,
        description: isEdit ? 'They are still in the list. Save again to retry.' : 'Add them under Units & pricing.',
        variant: 'destructive',
      })
    }
    if (noPrice.length) toast({ title: 'Check these prices', description: `Not fully saved: ${noPrice.join(', ')}.`, variant: 'destructive' })
    return missed
  }

  async function createFirstUnitAndListing(newBuildingId: string) {
    const lifecycle = project ? 'FOR_SALE' : firstListing.enabled
      ? (firstListing.intent === 'FOR_RENT' ? 'FOR_RENT' : 'FOR_SALE')
      : 'VACANT'

    const uRes = await fetch(`${apiUrl}/api/buildings/${newBuildingId}/units`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: form.unitKind,
        bedrooms: firstUnit.bedrooms !== '' ? Number(firstUnit.bedrooms) : null,
        bathrooms: firstUnit.bathrooms !== '' ? Number(firstUnit.bathrooms) : null,
        ...areaPayload(form.unitKind, firstUnit),
        floor: (!project || firstUnit.name) && firstUnit.floor !== '' ? Number(firstUnit.floor) : null,
        name: firstUnit.name || (project ? unitTypeChoiceLabel(unitTypeChoice(form.unitKind, firstUnit.bedrooms)) : null),
        ...(project ? { isUnitType: true } : {}),
        // Photos live on the property, not duplicated onto the unit.
        lifecycle,
      }),
    })
    const createdUnit = (await uRes.json().catch(() => ({}))).data ?? {}
    if (project) {
      let missed = createdUnit?.id ? 0 : firstUnit.options.length
      if (createdUnit?.id) {
        for (const { id: _local, ...option } of firstUnit.options) {
          const res = await fetch(`${apiUrl}/api/buildings/${newBuildingId}/units/${createdUnit.id}/options`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(option),
          }).catch(() => null)
          if (!res?.ok) missed++
        }
      }
      if (missed || !createdUnit?.id) {
        toast({
          title: createdUnit?.id ? `${missed} finishing${missed === 1 ? '' : 's'} not saved` : 'Saved, but without its unit type',
          description: 'Add what is missing under Unit types & finishes.',
          variant: 'destructive',
        })
      }
      return
    }
    if (!firstListing.enabled || !createdUnit?.id) return

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body: Record<string, any> = {
      subjectType: 'UNIT',
      unitId: createdUnit.id,
      buildingId: newBuildingId,
      intent: firstListing.intent,
      price: listingTotal(firstUnit, firstListing),
      currency: firstListing.currency,
      status: firstListing.status,
      visibility: 'PUBLIC',
      negotiable: firstListing.negotiable,
      highlights: [],
    }
    if (firstListing.intent === 'FOR_RENT') body.rentPeriod = firstListing.rentPeriod

    const lRes = await fetch(`${apiUrl}/api/listings`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!lRes.ok) {
      // The property exists and the unit exists; only the price didn't land.
      // Saying so is better than a silent catch — without a listing the site
      // shows this property with no price at all.
      toast({
        title: 'Saved, but without a price',
        description: 'The listing could not be created. Add it from Units & pricing.',
        variant: 'destructive',
      })
    }
  }

  // ── AI SEO ──────────────────────────────────────────────────────────────────

  async function generateSeo() {
    setAiLoading(true)
    setAiError(null)
    try {
      // Editing reads the saved record; creating sends what is on screen,
      // because there is nothing saved to read.
      const body = isEdit
        ? { type: 'building', id: buildingId }
        : {
            type: 'building',
            attributes: {
              title: form.title, neighborhood: form.neighborhood, city: form.city,
              caza: form.caza, mohafazat: form.mohafazat, country: form.country,
              kind: form.kind, status: form.status,
              totalFloors: form.totalFloors, builtYear: form.builtYear,
              hasGenerator: form.hasGenerator, hasElevator: form.hasElevator,
              hasPool: form.hasPool, hasGym: form.hasGym, hasConcierge: form.hasConcierge,
              hasSecurity: form.hasSecurity, hasGarden: form.hasGarden,
              hasRooftop: form.hasRooftop, hasSolarPower: form.hasSolarPower,
              hasCentralAC: form.hasCentralAC,
              highlightedFeatures: form.highlightedFeatures,
              description: form.description || form.shortDescription,
            },
          }

      const res = await fetch(`${apiUrl}/api/ai-seo/generate`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setAiError(data.message || 'AI generation failed'); return }
      const s = data.data ?? data
      setForm((prev) => ({
        ...prev,
        metaTitle: s.metaTitle ?? prev.metaTitle,
        metaDescription: s.metaDescription ?? prev.metaDescription,
        // Only fill the summary if nobody has written one.
        shortDescription: prev.shortDescription || s.shortDescription || prev.shortDescription,
      }))
      toast({ title: 'SEO written', description: 'Review it, then save.' })
    } catch {
      setAiError('Network error')
    } finally {
      setAiLoading(false)
    }
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  const hidden = form.visibility === 'HIDDEN'

  return (
    <div>
      <PageHeader
        title={isEdit ? (initialData?.title ?? 'Property') : 'Add a property'}
        description={
          isEdit && initialData
            ? <>{countryFlag(form.country)} {[form.city, form.caza].filter(Boolean).join(', ') || 'No location set'} · shows on {siteFor(form.country)}</>
            : 'Everything the website will show about it. Only the title and a location are required.'
        }
        backHref="/admin/buildings"
        crumbs={[
          { label: 'Properties', href: '/admin/buildings' },
          { label: isEdit ? (initialData?.title ?? 'Property') : 'New' },
        ]}
        meta={isEdit ? (
          <>
            {initialData?.ref && (
              <span className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs font-semibold text-slate-500">
                {initialData.ref}
              </span>
            )}
            {hidden && (
              <span className="rounded bg-slate-200 px-1.5 py-0.5 text-xs font-semibold text-slate-600">Hidden</span>
            )}
            {form.featured && (
              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-700">Featured</span>
            )}
          </>
        ) : undefined}
        actions={
          isEdit ? (
            <>
              {/* The things you reach for when a client is on the phone. */}
              <a
                  {...(isWebAddress(form.internalUrl)
                    ? { href: form.internalUrl.trim(), target: '_blank', rel: 'noopener noreferrer' }
                    : { href: '#developer-link' })}
                  title="What the developer has for sale. Office only."
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
                >
                  <ClipboardList className="h-3.5 w-3.5" /> {isWebAddress(form.internalUrl) ? 'Developer link' : 'Add developer link'}
              </a>
              <Link
                href={`/admin/buildings/${buildingId}/proposal`}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-300 px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
              >
                <Share2 className="h-3.5 w-3.5" /> Export / share
              </Link>
              {initialData?.slug && !hidden && (
                <a
                  // A PROPERTY slug: /property/ resolves it to the listing the
                  // public sees. Under /listings/ it was always a 404.
                  href={`/property/${initialData.slug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 px-3.5 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50"
                >
                  <ExternalLink className="h-3.5 w-3.5" /> View on site
                </a>
              )}
            </>
          ) : undefined
        }
      />

      <div className="flex gap-10">
        {/* Wide enough for the finishes table and two-column fields; still
            capped, because a text field stretched across 1600px is unreadable.
            It was max-w-3xl, which left half the screen empty either side. */}
        <form onSubmit={handleSubmit} className="min-w-0 max-w-6xl flex-1 space-y-6">
          {error && <InlineNote tone="error">{error}</InlineNote>}

          <FillFromCard
            form={form}
            isNew={!isEdit}
            firstUnitEmpty={!firstUnit.areaSqm && !firstUnit.options.length && !firstListing.price}
            savedUnits={units}
            onForm={set}
            onFirstUnit={(unit, listing) => {
              setFirstUnit((p) => ({ ...p, ...unit }))
              setFirstListing((p) => ({ ...p, ...listing }))
            }}
            onUnits={(read) => setPendingUnits((p) => [...p, ...read])}
            disabled={saving}
          />

          <BasicsSection
            f={form}
            set={set}
            owner={owner}
            onOwnerChange={(o) => { setOwner(o); setSaved(false) }}
            broker={broker}
            onBrokerChange={(b) => { setBroker(b); setSaved(false) }}
            unitCount={units.length}
            isNew={!isEdit}
            errors={fieldErrors}
            disabled={saving}
          />

          {isEdit && (
            <ContentCheckCard
              check={check}
              busy={checking}
              error={checkError}
              blocked={!form.description.trim() ? 'Write the full description first.' : dirty ? 'Save your changes first: it checks the saved property.' : null}
              onRun={runCheck}
              onDismiss={dismissRemark}
            />
          )}

          <LocationSection f={form} set={set} errors={fieldErrors} disabled={saving} />

          {/* The same slot in both modes — inline before the first save,
              because units can't exist without a property to hang off. */}
          <PendingUnitsCard units={pendingUnits} project={project} onChange={setPendingUnits} disabled={saving} />
          {isEdit ? (
            <UnitsManager
              key={unitsKey}
              // Abroad, off-plan is a project priced by finish; ready stock is
              // individual apartments — see UnitsManager.
              abroad={abroad}
              ready={form.status !== 'OFF_PLAN'}
              buildingId={buildingId!}
              buildingImages={form.images}
              buildingTitle={form.title}
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              buildingListings={(initialData?.listings ?? []) as any[]}
            />
          ) : (
            <FirstUnitSection
              unitKind={form.unitKind}
              onKind={(unitKind) => set({ unitKind })}
              project={project}
              unit={firstUnit}
              listing={firstListing}
              onUnit={(patch) => setFirstUnit((p) => ({ ...p, ...patch }))}
              onListing={(patch) => setFirstListing((p) => ({ ...p, ...patch }))}
              onLocationUrl={(url) => set({ locationUrl: url })}
              disabled={saving}
              error={fieldErrors.price}
            />
          )}

          <PaymentPlansSection f={form} set={set} oldTerms={oldTerms} disabled={saving} />

          <BuildingSellingSection f={form} set={set} residential={residential} showFacts={showBuildingSpecs} disabled={saving} />

          <MediaSection f={form} set={set} buildingId={buildingId} disabled={saving} />

          <InvestmentSection f={form} set={set} disabled={saving} />

          {isEdit && buildingId && <ProjectCommissionSection buildingId={buildingId} country={form.country} />}

          {isEdit && buildingId && (
            <DocumentsSection>
              <BuildingDocumentsManager buildingId={buildingId} />
            </DocumentsSection>
          )}

          <SeoSection
            f={form}
            set={set}
            onGenerate={generateSeo}
            generating={aiLoading}
            generateError={aiError}
            generateDisabledReason={form.title.trim() ? null : 'Add a title first — the AI reads what you entered above.'}
            disabled={saving}
          />

          <SaveBar
            dirty={dirty}
            saving={saving}
            saved={saved}
            onSave={() => handleSubmit()}
            cancelHref="/admin/buildings"
            saveLabel={isEdit ? 'Save changes' : 'Create property'}
          />
        </form>

        <SectionNav sections={sections} />
      </div>
    </div>
  )
}
