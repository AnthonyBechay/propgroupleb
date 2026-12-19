'use client'

/** Everything the document says about one property, and what to leave out. */

import { useState } from 'react'
import Image from 'next/image'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { AlertTriangle, ChevronDown, GripVertical, RotateCcw, Star, Trash2 } from 'lucide-react'
import { ChipsInput, Field, MoneyInput, SegmentedControl, Textarea, TextInput, Toggle } from '@/components/admin/ui/form'
import { applyPriceChanges, type DocFact, type DocLine, type DocPhoto, type DocProject, type DocUnit, type PriceChange } from '@/lib/client-document/model'
import { formatMoney } from '@/lib/client-document/print'
import { losesLetters } from '@/lib/client-document/text'
import { normalizeFileUrl } from '@/lib/utils/api-url'
import { cn } from '@/lib/utils'

export const LETTERS_WARNING = 'Only Latin letters print. Arabic and other scripts are left out.'
export const lettersWarning = (text: string) => (losesLetters(text) ? LETTERS_WARNING : null)

type Tab = 'text' | 'units' | 'photos' | 'details'
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'text', label: 'Text' },
  { value: 'units', label: 'Units & prices' },
  { value: 'photos', label: 'Photos' },
  { value: 'details', label: 'Details' },
]

const money = (v: number | null, currency: string) => (v ? formatMoney(v, currency) : 'no price')
const replaceAt = <T,>(list: T[], i: number, patch: Partial<T>) => list.map((x, j) => (j === i ? { ...x, ...patch } : x))

export function ProjectEditor({ project, position, open, changes, missing, onToggle, onChange, onReset, onRemove }: {
  project: DocProject
  position: number
  open: boolean
  /** Prices that differ in the catalogue since this was added. */
  changes: PriceChange[]
  /** The property was deleted from the catalogue. */
  missing: boolean
  onToggle: () => void
  onChange: (next: DocProject) => void
  onReset: () => void
  onRemove: () => void
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: project.key })
  const [tab, setTab] = useState<Tab>('text')
  const set = (patch: Partial<DocProject>) => onChange({ ...project, ...patch })

  const cover = project.photos.find(p => p.show)
  const lines = project.units.filter(u => u.show).flatMap(u => u.lines.filter(l => l.show))
  const prices = lines.flatMap(l => (l.price ? [l.price] : []))
  const summary = [
    project.ref,
    `${lines.length} option${lines.length === 1 ? '' : 's'}`,
    prices.length ? `${prices.length > 1 ? 'from ' : ''}${formatMoney(Math.min(...prices), lines[0].currency)}` : null,
  ].filter(Boolean).join(' · ')

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('rounded-xl border border-slate-200 bg-white', isDragging && 'relative z-10 shadow-lg')}
    >
      <div className="flex items-center gap-1 p-2">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`Move ${project.title}`}
          className="flex h-11 w-8 shrink-0 cursor-grab touch-none items-center justify-center rounded text-slate-400 hover:text-slate-700"
        >
          <GripVertical className="h-4 w-4" />
        </button>
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-1 text-left">
          <span className="relative flex h-11 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-slate-100 text-sm font-semibold text-slate-500">
            {cover ? <Image src={normalizeFileUrl(cover.url)} alt="" fill sizes="64px" className="object-cover" /> : position}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-slate-900">{project.title || 'Untitled property'}</span>
            <span className="block truncate text-xs text-slate-500">{summary}</span>
          </span>
          {(changes.length > 0 || missing) && <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-label="Changed in the catalogue" />}
          <ChevronDown className={cn('h-4 w-4 shrink-0 text-slate-500 transition-transform', open && 'rotate-180')} />
        </button>
        <button type="button" onClick={onRemove} aria-label={`Remove ${project.title}`} title="Remove from the document" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-red-50 hover:text-red-600">
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {open && (
        <div className="space-y-5 border-t border-slate-200 p-4">
          {missing && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              This property is no longer in the catalogue. Check it is still available before you send this.
            </p>
          )}
          {changes.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <p className="font-medium">The catalogue price has changed since this was added</p>
              <ul className="mt-1 space-y-0.5">
                {changes.map(c => {
                  const currency = project.units.find(u => u.id === c.unitId)?.lines.find(l => l.key === c.lineKey)?.currency ?? 'USD'
                  return <li key={`${c.unitId}${c.lineKey}`}>{c.label}: {money(c.was, currency)} then, {money(c.now, currency)} now</li>
                })}
              </ul>
              <button type="button" onClick={() => onChange(applyPriceChanges(project, changes))} className="mt-2 min-h-11 rounded-lg border border-amber-300 bg-white px-3 font-medium hover:bg-amber-100">
                Use the new prices
              </button>
            </div>
          )}

          <div className="pg-scroll-x"><SegmentedControl value={tab} onChange={setTab} options={TABS} size="sm" /></div>

          {tab === 'text' && <TextTab project={project} set={set} />}
          {tab === 'units' && (
            <div className="space-y-4">
              {project.units.map((u, i) => (
                <UnitEditor key={u.id} unit={u} onChange={patch => set({ units: replaceAt(project.units, i, patch) })} />
              ))}
            </div>
          )}
          {tab === 'photos' && (
            <div className="space-y-5">
              <PhotoGrid label="Property photos" photos={project.photos} cover onChange={photos => set({ photos })} />
              {project.units.map((u, i) => u.photos.length > 0 && (
                <PhotoGrid key={u.id} label={u.name} photos={u.photos} onChange={photos => set({ units: replaceAt(project.units, i, { photos }) })} />
              ))}
            </div>
          )}
          {tab === 'details' && <DetailsTab project={project} set={set} />}

          {!missing && (
            <button type="button" onClick={onReset} className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-slate-600 hover:text-slate-900">
              <RotateCcw className="h-4 w-4" /> Start again from the catalogue
            </button>
          )}
        </div>
      )}
    </li>
  )
}

type TabProps = { project: DocProject; set: (patch: Partial<DocProject>) => void }

function TextTab({ project: p, set }: TabProps) {
  return (
    <div className="space-y-4">
      <Field label="Your note to the client" optional hint="Why this one suits them. It stands out under the title." error={lettersWarning(p.note)}>
        <Textarea rows={3} value={p.note} onChange={e => set({ note: e.target.value })} aria-label="Your note to the client" />
      </Field>
      <Field label="Title" error={lettersWarning(p.title)}>
        <TextInput value={p.title} maxLength={400} onChange={e => set({ title: e.target.value })} aria-label="Title" />
      </Field>
      <Field label="Location" error={lettersWarning(p.location)}>
        <TextInput value={p.location} onChange={e => set({ location: e.target.value })} aria-label="Location" />
      </Field>
      <Field label="Summary" error={lettersWarning(p.summary)}>
        <Textarea rows={3} value={p.summary} onChange={e => set({ summary: e.target.value })} aria-label="Summary" />
      </Field>
      <Toggle checked={p.showDescription} onChange={showDescription => set({ showDescription })} label="Include the full description" />
      {p.showDescription && (
        <Field label="Description" hint="End a line with “:” for a heading. Start it with “•” for a bullet." error={lettersWarning(p.description)}>
          <Textarea rows={12} value={p.description} onChange={e => set({ description: e.target.value })} aria-label="Description" />
        </Field>
      )}
    </div>
  )
}

function UnitEditor({ unit, onChange }: { unit: DocUnit; onChange: (patch: Partial<DocUnit>) => void }) {
  return (
    <section className="rounded-lg border border-slate-200 p-3">
      <Toggle
        checked={unit.show}
        onChange={show => onChange({ show })}
        label={unit.name || 'Unit'}
        hint={[unit.ref, unit.status].filter(Boolean).join(' · ') || undefined}
      />
      {unit.show && (
        <div className="mt-4 space-y-4">
          <Field label="Name">
            <TextInput value={unit.name} onChange={e => onChange({ name: e.target.value })} aria-label="Unit name" />
          </Field>
          <Field label="Facts">
            <TextInput value={unit.facts} onChange={e => onChange({ facts: e.target.value })} aria-label="Unit facts" />
          </Field>
          <ul className="divide-y divide-slate-100 border-t border-slate-100">
            {unit.lines.map((line, i) => (
              <LineEditor key={line.key} line={line} onChange={patch => onChange({ lines: replaceAt(unit.lines, i, patch) })} />
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function LineEditor({ line, onChange }: { line: DocLine; onChange: (patch: Partial<DocLine>) => void }) {
  const adjusted = line.price !== line.cataloguePrice
  return (
    <li className="space-y-3 py-3">
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" checked={line.show} onChange={e => onChange({ show: e.target.checked })} className="h-5 w-5 shrink-0 accent-slate-800" />
        <span className="min-w-0 flex-1 font-medium text-slate-800">{[line.name, line.view].filter(Boolean).join(', ')}</span>
        {!line.show && <span className="text-slate-500">{money(line.price, line.currency)}</span>}
      </label>
      {line.show && (
        <div className="grid gap-3 sm:grid-cols-2 sm:pl-8">
          <Field label="Shown as">
            <TextInput value={line.name} onChange={e => onChange({ name: e.target.value })} aria-label="Option name" />
          </Field>
          <Field label={line.period ? `Price ${line.period}` : 'Price'} hint={!line.price ? 'Left empty, it prints “On request”.' : undefined}>
            <MoneyInput
              currency={line.currency}
              value={line.price ?? ''}
              onChange={e => onChange({ price: e.target.value === '' ? null : Math.max(0, Number(e.target.value)) })}
              aria-label="Price"
            />
            {adjusted && (
              <button type="button" onClick={() => onChange({ price: line.cataloguePrice })} className="mt-1 min-h-9 text-left text-xs font-medium text-amber-700 hover:underline">
                Adjusted. Put back {money(line.cataloguePrice, line.currency)}
              </button>
            )}
          </Field>
          <Field label="Note under the price" optional className="sm:col-span-2">
            <TextInput value={line.note} onChange={e => onChange({ note: e.target.value })} aria-label="Note under the price" />
          </Field>
        </div>
      )}
    </li>
  )
}

function PhotoGrid({ label, photos, cover = false, onChange }: { label: string; photos: DocPhoto[]; cover?: boolean; onChange: (next: DocPhoto[]) => void }) {
  const shown = photos.filter(p => p.show).length
  const setAll = (show: boolean) => onChange(photos.map(p => ({ ...p, show })))
  const firstShown = photos.findIndex(p => p.show)
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3">
        <p className="text-sm font-medium text-slate-700">{label} <span className="font-normal text-slate-500">{shown} of {photos.length} in the PDF</span></p>
        {photos.length > 0 && (
          <button type="button" onClick={() => setAll(shown !== photos.length)} className="min-h-11 text-sm font-medium text-slate-600 hover:text-slate-900">
            {shown === photos.length ? 'Leave all out' : 'Include all'}
          </button>
        )}
      </div>
      {photos.length === 0 && <p className="text-sm text-slate-500">This property has no photos in the catalogue.</p>}
      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
        {photos.map((photo, i) => (
          <li key={photo.url} className="relative aspect-[4/3] overflow-hidden rounded-lg bg-slate-100">
            <button
              type="button"
              role="checkbox"
              aria-checked={photo.show}
              aria-label={`Photo ${i + 1}`}
              onClick={() => onChange(replaceAt(photos, i, { show: !photo.show }))}
              className="absolute inset-0"
            >
              <Image src={normalizeFileUrl(photo.url)} alt="" fill sizes="160px" className={cn('object-cover transition-opacity', !photo.show && 'opacity-30')} />
              <span className={cn('absolute left-1.5 top-1.5 flex h-6 min-w-6 items-center justify-center rounded-md px-1 text-xs font-semibold', photo.show ? 'bg-slate-900 text-white' : 'border border-slate-400 bg-white/80')}>
                {photo.show ? (cover && i === firstShown ? 'Cover' : photos.slice(0, i + 1).filter(p => p.show).length) : null}
              </span>
            </button>
            {cover && i !== firstShown && (
              <button
                type="button"
                onClick={() => onChange([{ ...photo, show: true }, ...photos.filter((_, j) => j !== i)])}
                aria-label={`Make photo ${i + 1} the cover`}
                title="Make it the cover"
                className="absolute bottom-0 right-0 flex h-9 w-9 items-center justify-center rounded-tl-lg bg-white/90 text-slate-700 hover:bg-white"
              >
                <Star className="h-4 w-4" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function DetailsTab({ project: p, set }: TabProps) {
  const setFact = (i: number, patch: Partial<DocFact>) => set({ facts: replaceAt(p.facts, i, patch) })
  return (
    <div className="space-y-5">
      {p.facts.length > 0 && (
        <Field label="Facts" hint="The estimated rent in the PDF follows the rental yield. Untick the yield and the rent goes too.">
          <ul className="space-y-2">
            {p.facts.map((f, i) => (
              <li key={f.key} className="flex items-center gap-2">
                <label className="flex min-h-11 w-44 shrink-0 items-center gap-3 text-sm text-slate-700">
                  <input type="checkbox" checked={f.show} onChange={e => setFact(i, { show: e.target.checked })} className="h-5 w-5 shrink-0 accent-slate-800" />
                  {f.label}
                </label>
                <TextInput value={f.value} disabled={!f.show} onChange={e => setFact(i, { value: e.target.value })} aria-label={f.label} />
              </li>
            ))}
          </ul>
        </Field>
      )}
      <Field label="Payment plan" hint="One plan per line.">
        <Textarea rows={3} value={p.planText} onChange={e => set({ planText: e.target.value })} aria-label="Payment plan" />
        {p.plan.length > 0 && (
          <p className="mt-2 flex flex-wrap items-center gap-x-3 text-sm text-slate-600">
            <span>Steps: {p.plan.map(s => `${s.percentage}% ${s.label.toLowerCase()}`).join(', ')}</span>
            <button type="button" onClick={() => set({ plan: [] })} className="min-h-11 font-medium hover:text-slate-900">Leave the steps out</button>
          </p>
        )}
      </Field>
      <Field label="Highlights"><ChipsInput value={p.highlights} onChange={highlights => set({ highlights })} placeholder="Add a highlight" /></Field>
      <Field label="Amenities"><ChipsInput value={p.amenities} onChange={amenities => set({ amenities })} placeholder="Add an amenity" /></Field>
    </div>
  )
}
