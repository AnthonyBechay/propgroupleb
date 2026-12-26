'use client'

/**
 * Admin → Client documents → one document: edit on the left, the real PDF on
 * the right. The preview is the file itself, so Download hands over exactly
 * what is on screen. On a phone the two sides are tabs.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  closestCenter, DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { Building2, Download, Loader2, Plus, Share2, UserRound, X } from 'lucide-react'
import { ClientPicker } from '@/app/(admin)/admin/crm/ClientPicker'
import { ConfirmDialog } from '@/components/admin/ui/ConfirmDialog'
import { Field, FieldGrid, SegmentedControl, Textarea, TextInput, Toggle } from '@/components/admin/ui/form'
import { Disclosure, EmptyState, FormSection, PageHeader, SaveBar } from '@/components/admin/ui/layout'
import { useUnsavedChanges } from '@/components/admin/ui/useUnsavedChanges'
import { toast } from '@/components/ui/use-toast'
import { apiClient } from '@/lib/api/client'
import { API_URL } from '@/lib/api/use-admin-data'
import { BRANDS, brandFor } from '@/lib/client-document/brand'
import { fetchBuilding, fetchProjects } from '@/lib/client-document/catalogue'
import { MAX_PROJECTS, priceChanges, projectFrom, type DocContent, type DocDraft, type DocProject } from '@/lib/client-document/model'
import { cn } from '@/lib/utils'
import { PdfPreview } from './PdfPreview'
import { lettersWarning, ProjectEditor } from './ProjectEditor'
import { PropertyPicker } from './PropertyPicker'

/** Long enough that a word is finished, short enough to feel live. */
const RENDER_DELAY_MS = 600

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Please try again.')

/** Keeps a PDF up to date with the draft, one render at a time. */
function useRenderedPdf(draft: DocDraft) {
  const [result, setResult] = useState<{ file: File; draft: DocDraft; missingPhotos: number } | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const latest = useRef(draft)
  latest.current = draft
  const running = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const render = useCallback(async () => {
    if (running.current) return
    running.current = true
    try {
      const { renderDraft } = await import('@/lib/client-document/render')
      // Whatever was typed while one render ran gets the next one.
      for (let drawn: DocDraft | null = null; alive.current && drawn !== latest.current;) {
        drawn = latest.current
        const target = drawn
        const out = await renderDraft(target, (done, total) => alive.current && setProgress({ done, total }))
        if (!alive.current) return
        setResult({ ...out, draft: target })
      }
      setError(null)
    } catch (e) {
      console.error('[client document] render failed', e)
      if (alive.current) setError('The PDF could not be made.')
    } finally {
      running.current = false
      if (alive.current) setProgress(null)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(render, RENDER_DELAY_MS)
    return () => clearTimeout(t)
  }, [draft, attempt, render])

  return { result, progress, error, current: result?.draft === draft, retry: () => setAttempt(n => n + 1) }
}

/** False until mounted, then follows the window: the phone layout is the safe start. */
function useWide() {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)')
    const update = () => setWide(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return wide
}

export function DocumentBuilder({ id: initialId, initial }: { id: string | null; initial: DocDraft }) {
  const [id, setId] = useState(initialId)
  // Chosen before the first save, so a save sent twice (a double click, a lost
  // answer tried again) lands on the same document instead of making a second.
  const [newId] = useState(() => crypto.randomUUID())
  const savingNow = useRef(false)
  const [draft, setDraft] = useState(initial)
  const [savedAs, setSavedAs] = useState(() => (initialId ? JSON.stringify(initial) : ''))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [view, setView] = useState<'edit' | 'preview'>('edit')
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [pickingClient, setPickingClient] = useState(false)
  const [pickingProperties, setPickingProperties] = useState(false)
  const [adding, setAdding] = useState(false)
  const [nameless, setNameless] = useState<'download' | 'share' | null>(null)
  const [resetting, setResetting] = useState<DocProject | null>(null)
  const [pages, setPages] = useState(0)
  const wide = useWide()

  const { content } = draft
  const { projects } = content
  const office = BRANDS[brandFor(content)]
  const serialised = useMemo(() => JSON.stringify(draft), [draft])
  // A new document nobody has touched is not worth a warning on the way out.
  const dirty = savedAs ? serialised !== savedAs : draft !== initial || projects.length > 0
  useUnsavedChanges(dirty)

  const pdf = useRenderedPdf(draft)

  const patch = (next: Partial<DocDraft>) => setDraft(d => ({ ...d, ...next }))
  const patchContent = useCallback((next: Partial<DocContent> | ((c: DocContent) => Partial<DocContent>)) =>
    setDraft(d => ({ ...d, content: { ...d.content, ...(typeof next === 'function' ? next(d.content) : next) } })), [])
  const setProject = (next: DocProject) =>
    patchContent(c => ({ projects: c.projects.map(p => (p.key === next.key ? next : p)) }))

  // ── The catalogue as it is now, for a document opened again ──
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [catalogue, setCatalogue] = useState<Record<string, any | null>>({})
  useEffect(() => {
    let live = true
    for (const buildingId of new Set(initial.content.projects.map(p => p.buildingId))) {
      // A failed check says nothing either way, so it shows nothing.
      fetchBuilding(buildingId).then(b => live && setCatalogue(c => ({ ...c, [buildingId]: b }))).catch(() => {})
    }
    return () => { live = false }
  }, [initial])

  // ── Saving ──
  const save = useCallback(async () => {
    if (savingNow.current) return
    savingNow.current = true
    setSaving(true)
    setSaveError(null)
    try {
      const { data } = await apiClient.saveClientDocument(id, { ...draft, title: draft.title.trim() || 'Property proposal' }, newId)
      if (!data) throw new Error('The server sent no answer.')
      setSavedAs(JSON.stringify(draft))
      if (!id) {
        setId(data.id)
        window.history.replaceState(null, '', `/admin/client-documents/${data.id}`)
      }
    } catch (e) {
      setSaveError(`Not saved. ${errorText(e)}`)
    } finally {
      savingNow.current = false
      setSaving(false)
    }
  }, [draft, id, newId])

  // ── Properties ──
  async function add(ids: string[]) {
    setAdding(true)
    const { projects: added, failed } = await fetchProjects(ids)
    patchContent(c => ({ projects: [...c.projects, ...added].slice(0, MAX_PROJECTS) }))
    setAdding(false)
    setPickingProperties(false)
    if (failed) toast({ title: `${failed} of ${ids.length} properties could not be added`, description: 'Try adding them again.', variant: 'destructive' })
  }

  async function reset(project: DocProject) {
    setResetting(null)
    try {
      const building = await fetchBuilding(project.buildingId)
      if (!building) throw new Error('It is no longer in the catalogue.')
      setProject({ ...projectFrom(building), key: project.key, note: project.note })
      setCatalogue(c => ({ ...c, [project.buildingId]: building }))
    } catch (e) {
      toast({ title: 'Could not read the catalogue', description: errorText(e), variant: 'destructive' })
    }
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return
    patchContent(c => {
      const at = (key: unknown) => c.projects.findIndex(p => p.key === key)
      return { projects: arrayMove(c.projects, at(active.id), at(over.id)) }
    })
  }

  // ── Getting it out ──
  const file = pdf.current && projects.length > 0 ? pdf.result?.file ?? null : null
  const canShare = Boolean(file && typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] }))

  // What went to a client is kept as it went.
  function download() {
    if (!file) return
    const url = URL.createObjectURL(file)
    const a = document.createElement('a')
    a.href = url
    a.download = file.name
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    if (dirty) void save()
  }
  async function share() {
    if (!file) return
    if (dirty) void save()
    try {
      await navigator.share({ files: [file], title: draft.title })
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) toast({ title: 'Could not open sharing', description: 'Download the PDF and send that instead.', variant: 'destructive' })
    }
  }

  /** The client's name is on the first page and in the file name, so ask once. */
  const send = (how: 'download' | 'share') => {
    if (!draft.clientName.trim()) setNameless(how)
    else if (how === 'share') void share()
    else download()
  }
  function addName() {
    setNameless(null)
    setView('edit')
    // After the phone layout has switched back to the form.
    setTimeout(() => document.getElementById('client-name')?.focus(), 50)
  }

  const actions = (
    <>
      {canShare && (
        <button type="button" onClick={() => send('share')} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <Share2 className="h-4 w-4" /> Share
        </button>
      )}
      <button type="button" onClick={() => send('download')} disabled={!file} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50">
        {projects.length > 0 && !file && !pdf.error ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Download PDF
      </button>
    </>
  )

  return (
    <div>
      <PageHeader
        title={draft.clientName ? `For ${draft.clientName}` : id ? 'Client document' : 'New client document'}
        backHref="/admin/client-documents"
        backLabel="All client documents"
        actions={actions}
      />

      {!wide && (
        <SegmentedControl
          value={view}
          onChange={setView}
          options={[{ value: 'edit', label: 'Edit' }, { value: 'preview', label: pages ? `Preview (${pages})` : 'Preview' }]}
          className="mb-4"
        />
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_minmax(0,44rem)]">
        <div className={cn('min-w-0 space-y-5', !wide && view !== 'edit' && 'hidden')}>
          <FormSection title="Who it is for">
            <div className="space-y-4">
              <Field
                label="Client"
                hint={draft.leadId ? 'Linked: this document also shows on their client card.' : 'Type a name, or choose a client to keep this on their card.'}
                error={lettersWarning(draft.clientName)}
              >
                <div className="flex gap-2">
                  <TextInput id="client-name" value={draft.clientName} maxLength={200} onChange={e => patch({ clientName: e.target.value })} placeholder="Name as it should print" aria-label="Client name" />
                  {draft.leadId ? (
                    <button type="button" onClick={() => patch({ leadId: null })} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
                      <X className="h-4 w-4" /> Unlink
                    </button>
                  ) : (
                    <button type="button" onClick={() => setPickingClient(true)} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
                      <UserRound className="h-4 w-4" /> Choose
                    </button>
                  )}
                </div>
              </Field>
              <Field label="Document title" error={lettersWarning(draft.title)}>
                <TextInput value={draft.title} maxLength={200} onChange={e => patch({ title: e.target.value })} aria-label="Document title" />
              </Field>
              <Field label="Opening message" optional hint="Printed at the top of the first page." error={lettersWarning(content.intro)}>
                <Textarea rows={4} value={content.intro} onChange={e => patchContent({ intro: e.target.value })} placeholder="Dear …, these are the properties we talked about." aria-label="Opening message" />
              </Field>
            </div>
          </FormSection>

          <FormSection
            title="Properties"
            description={projects.length ? 'Drag to reorder. Open one to change what it says. The catalogue itself is never changed.' : undefined}
            aside={projects.length > 0 && projects.length < MAX_PROJECTS ? (
              <button type="button" onClick={() => setPickingProperties(true)} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
                <Plus className="h-4 w-4" /> Add
              </button>
            ) : undefined}
          >
            {projects.length === 0 ? (
              <EmptyState
                icon={<Building2 className="h-8 w-8" />}
                title="No properties yet"
                description="Add one or several, from Georgia, Lebanon or both."
                action={
                  <button type="button" onClick={() => setPickingProperties(true)} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800">
                    <Plus className="h-4 w-4" /> Add properties
                  </button>
                }
              />
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={projects.map(p => p.key)} strategy={verticalListSortingStrategy}>
                  <ul className="space-y-2">
                    {projects.map((p, i) => (
                      <ProjectEditor
                        key={p.key}
                        project={p}
                        position={i + 1}
                        open={openKey === p.key}
                        changes={catalogue[p.buildingId] ? priceChanges(p, catalogue[p.buildingId]) : []}
                        missing={catalogue[p.buildingId] === null}
                        onToggle={() => setOpenKey(openKey === p.key ? null : p.key)}
                        onChange={setProject}
                        onReset={() => setResetting(p)}
                        onRemove={() => patchContent(c => ({ projects: c.projects.filter(x => x.key !== p.key) }))}
                      />
                    ))}
                  </ul>
                </SortableContext>
              </DndContext>
            )}
          </FormSection>

          <FormSection title="What to show">
            <div className="space-y-5">
              <Toggle
                checked={content.options.prices}
                onChange={prices => patchContent(c => ({ options: { ...c.options, prices } }))}
                label="Prices"
                hint="Off also leaves out first payments, rent estimates and lines of text that mention an amount. Your own messages and notes are printed as you wrote them."
              />
              <Toggle
                checked={content.options.comparison}
                onChange={comparison => patchContent(c => ({ options: { ...c.options, comparison } }))}
                label="Comparison table"
                hint="Prices, payment, size, handover and amenities side by side on the first page, when there is more than one property."
              />
              <Field label="Logo and office contact" hint={`Prints the logo and ${office.email}, ${office.site}. Automatic uses propgrp.com unless a property is in Lebanon.`}>
                <SegmentedControl
                  value={content.options.brand}
                  onChange={brand => patchContent(c => ({ options: { ...c.options, brand } }))}
                  options={[{ value: 'auto', label: 'Automatic' }, { value: 'INTERNATIONAL', label: 'propgrp.com' }, { value: 'LEBANON', label: 'propgrouplb.com' }]}
                  size="sm"
                />
              </Field>
              <Toggle
                checked={content.options.links}
                onChange={links => patchContent(c => ({ options: { ...c.options, links } }))}
                label="Links to the website and map"
                hint="A hidden property never gets a website link."
              />
            </div>
          </FormSection>

          <Disclosure label="Your details and closing message" hint={[content.preparedBy.name, content.preparedBy.phone, content.preparedBy.email].filter(Boolean).join(' · ')}>
            <FieldGrid cols={2}>
              {(['name', 'phone', 'email'] as const).map(key => (
                <Field key={key} label={{ name: 'Your name', phone: 'Phone', email: 'Email' }[key]} error={lettersWarning(content.preparedBy[key])}>
                  <TextInput
                    value={content.preparedBy[key]}
                    placeholder={key === 'name' ? undefined : office[key]}
                    onChange={e => patchContent(c => ({ preparedBy: { ...c.preparedBy, [key]: e.target.value } }))}
                    aria-label={{ name: 'Your name', phone: 'Phone', email: 'Email' }[key]}
                  />
                </Field>
              ))}
            </FieldGrid>
            <p className="text-sm text-slate-500">Left empty, the phone and email are the office&apos;s.</p>
            <Field label="Closing message" optional hint="Printed on the last page, above your details." error={lettersWarning(content.closing)}>
              <Textarea rows={3} value={content.closing} onChange={e => patchContent({ closing: e.target.value })} aria-label="Closing message" />
            </Field>
          </Disclosure>

          <SaveBar dirty={dirty} saving={saving} saved={Boolean(savedAs) && !dirty} onSave={save} saveLabel="Save" error={saveError} />
        </div>

        {(wide || view === 'preview') && (
          <aside aria-label="Preview" className="min-w-0 lg:sticky lg:top-20 lg:self-start">
            <p role="status" className="mb-2 flex min-h-6 flex-wrap items-center gap-x-2 text-sm text-slate-500">
              {pdf.error ? (
                <>
                  <span className="text-red-700">{pdf.error}</span>
                  <button type="button" onClick={pdf.retry} className="font-medium text-slate-700 underline">Try again</button>
                </>
              ) : pdf.progress ? (
                <><Loader2 className="h-4 w-4 animate-spin" /> Loading photos, {pdf.progress.done} of {pdf.progress.total}</>
              ) : !pdf.current ? (
                <><Loader2 className="h-4 w-4 animate-spin" /> Updating</>
              ) : (
                <>
                  {pages} page{pages === 1 ? '' : 's'}, {(pdf.result!.file.size / 1_048_576).toFixed(1)} MB
                  {pdf.result!.missingPhotos > 0 && <span className="text-amber-700">{pdf.result!.missingPhotos} photo{pdf.result!.missingPhotos === 1 ? '' : 's'} could not be loaded</span>}
                </>
              )}
            </p>
            <div className="rounded-xl bg-slate-200/60 p-3 lg:max-h-[calc(100dvh-8.5rem)] lg:overflow-y-auto">
              {pdf.result
                ? <PdfPreview file={pdf.result.file} onPages={setPages} />
                : <div className="aspect-[210/297] w-full bg-white" />}
            </div>
          </aside>
        )}
      </div>

      {pickingClient && (
        <ClientPicker
          apiUrl={API_URL}
          title="Who is this for?"
          onClose={() => setPickingClient(false)}
          onPick={lead => { patch({ leadId: lead.id, clientName: lead.name }); setPickingClient(false) }}
        />
      )}
      <PropertyPicker
        open={pickingProperties}
        inDocument={projects.map(p => p.buildingId)}
        adding={adding}
        room={MAX_PROJECTS - projects.length}
        onAdd={add}
        onClose={() => setPickingProperties(false)}
      />
      {/* Closing it any way leads to the name: the file only goes out on the other button. */}
      <ConfirmDialog
        open={nameless !== null}
        title="Who is this for?"
        description="No client name is filled in, so the PDF and the saved document will not say who it was made for."
        cancelLabel="Add the name"
        confirmLabel={nameless === 'share' ? 'Share without a name' : 'Download without a name'}
        onConfirm={() => { const how = nameless; setNameless(null); if (how === 'share') void share(); else download() }}
        onClose={addName}
      />
      <ConfirmDialog
        open={Boolean(resetting)}
        title={`Start “${resetting?.title ?? ''}” again?`}
        description="Its text, prices, units and photos go back to what the catalogue says today. Your note to the client stays."
        confirmLabel="Start again"
        onConfirm={() => resetting && reset(resetting)}
        onClose={() => setResetting(null)}
      />
    </div>
  )
}
