'use client'

import { useState } from 'react'
import { Check, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import { FINISH_NAMES, FINISH_VIEW_OPTIONS, finishViewLabel as viewLabel } from '@/lib/unit-attributes'

export interface UnitOption {
  id: string
  /** One of FINISH_NAMES; older rows may hold another name. */
  name: string
  pricePerSqm: number | string
  currency: 'USD' | 'LBP'
  description: string | null
  /** One of FINISH_VIEW_OPTIONS. Each finish-and-view is its own row with its own price. */
  views?: string[]
}

export type OptionBody = Omit<UnitOption, 'id' | 'pricePerSqm'> & { pricePerSqm: number; views: string[] }

/** The same finish and view twice on one unit: two prices for one thing a buyer can choose. */
function finishClash(options: UnitOption[], body: OptionBody, id?: string): string | null {
  const view = body.views[0] ?? ''
  const twin = options.find((o) => o.id !== id && o.name.trim().toLowerCase() === body.name.toLowerCase() && (o.views?.[0] ?? '') === view)
  return twin ? `This unit already has ${twin.name}${view ? `, ${viewLabel(view).toLowerCase()}` : ''}. Choose another view, or edit that row.` : null
}

/** Saves a unit's finishes to the API. `onSave`/`onRemove` answer with an error, or null. */
export function SavedFinishingTable({
  buildingId, unitId, onChanged, ...table
}: {
  buildingId: string
  unitId: string
  onChanged: () => void
} & Omit<Parameters<typeof FinishingTable>[0], 'onSave' | 'onRemove'>) {
  const base = `${normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')}/api/buildings/${buildingId}/units/${unitId}/options`

  async function send(url: string, method: string, failed: string, body?: OptionBody): Promise<string | null> {
    try {
      const res = await fetch(url, {
        method,
        credentials: 'include',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => ({}))
        return j.message || j.error || failed
      }
      onChanged()
      return null
    } catch {
      return 'Network error. Nothing was changed.'
    }
  }

  return (
    <FinishingTable
      {...table}
      onSave={(body, id) => send(id ? `${base}/${id}` : base, id ? 'PUT' : 'POST', 'Could not save this finishing.', body)}
      onRemove={(o) => send(`${base}/${o.id}`, 'DELETE', 'Could not remove this finishing.')}
    />
  )
}

/**
 * A unit's finishes, as the table a buyer actually chooses from:
 *
 *   Finishing        View        Price / m²   Price · 30 m²
 *   Black frame      Mountain    $1,500       $45,000
 *   Black frame      Sea         $1,600       $48,000
 *   White frame      Sea         $1,800       $54,000
 *
 * Both the finish and the view are picked from a short list, and a row has one
 * view: the view sets the price, so each finish-and-view is its own row.
 * Payment terms are not here: they belong to the property ("Payment plans").
 */
export function FinishingTable({
  options, areaSqm, unitLabel, emptyText, onSave, onRemove,
}: {
  options: UnitOption[]
  /** What one unit measures — turns a price per m² into the price a buyer pays. */
  areaSqm: number | null
  unitLabel: string
  emptyText?: string
  onSave: (body: OptionBody, id?: string) => Promise<string | null>
  onRemove: (o: UnitOption) => Promise<string | null>
}) {
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(body: OptionBody, id?: string) {
    const clash = finishClash(options, body, id)
    if (clash) { setError(clash); return }
    setBusy(true)
    const failed = await onSave(body, id)
    setBusy(false)
    setError(failed)
    if (!failed) setEditing(null)
  }

  async function remove(o: UnitOption) {
    if (!confirm(`Remove the "${o.name}" finishing from ${unitLabel}?`)) return
    setBusy(true)
    setError(await onRemove(o))
    setBusy(false)
  }

  const area = Number(areaSqm) || 0
  const money = (n: number, currency: string) =>
    `${currency === 'USD' ? '$' : `${currency} `}${Math.round(n).toLocaleString('en-US')}`

  return (
    <div className="overflow-x-auto">
      {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
      <table className="w-full min-w-[560px] text-sm">
        <thead>
          <tr className="border-b border-slate-200 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
            <th className="py-2 pr-3 font-semibold">Finishing</th>
            <th className="py-2 pr-3 font-semibold">View</th>
            <th className="py-2 pr-3 text-right font-semibold">Price / m²</th>
            <th className="py-2 pr-3 text-right font-semibold">{area ? `Price · ${area} m²` : 'Price'}</th>
            <th className="w-20 py-2" />
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {/* Cheapest first, always — the order no longer jumps after an edit. */}
          {[...options].sort((a, b) => Number(a.pricePerSqm) - Number(b.pricePerSqm)).map((o) =>
            editing === o.id ? (
              <FinishingRow key={o.id} initial={o} area={area} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => save(b, o.id)} />
            ) : (
              <tr key={o.id} className="group">
                <td className="py-2.5 pr-3">
                  <span className="font-medium text-slate-900">{o.name}</span>
                  {o.description && <span className="block text-xs text-slate-500">{o.description}</span>}
                </td>
                <td className="py-2.5 pr-3">
                  {o.views?.length
                    ? <span className="inline-flex flex-wrap gap-1">{o.views.map((v) => <span key={v} className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-800 ring-1 ring-sky-200">{viewLabel(v)}</span>)}</span>
                    : <span className="text-slate-300">—</span>}
                </td>
                <td className="py-2.5 pr-3 text-right tabular-nums text-slate-700">{money(Number(o.pricePerSqm), o.currency)}</td>
                <td className="py-2.5 pr-3 text-right font-semibold tabular-nums text-slate-900">
                  {area && Number(o.pricePerSqm) > 0 ? money(Number(o.pricePerSqm) * area, o.currency) : <span className="font-normal text-slate-300">set the size</span>}
                </td>
                <td className="py-1.5 text-right">
                  <button type="button" onClick={() => setEditing(o.id)} aria-label={`Edit ${o.name}`} title="Edit"
                    className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-800">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" onClick={() => remove(o)} disabled={busy} aria-label={`Remove ${o.name}`} title="Remove"
                    className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-300 hover:bg-red-50 hover:text-red-600">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            ),
          )}
          {editing === 'new' ? (
            <FinishingRow area={area} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => save(b)} />
          ) : (
            <tr>
              <td colSpan={5} className="pt-2">
                <button type="button" onClick={() => setEditing('new')}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 text-xs font-medium text-slate-600 hover:border-slate-400 hover:bg-slate-50">
                  <Plus className="h-3.5 w-3.5" /> Add finishing
                </button>
                {options.length === 0 && (
                  <span className="ml-3 text-xs text-slate-500">{emptyText ?? 'No finishes yet. This unit has no price on the website until it has one.'}</span>
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

const cell = 'w-full min-h-11 rounded-lg border border-slate-300 bg-white px-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/10'

function FinishingRow({
  initial, area, busy, onCancel, onSave,
}: {
  initial?: UnitOption
  area: number
  busy: boolean
  onCancel: () => void
  onSave: (body: OptionBody) => void
}) {
  const [f, setF] = useState({
    name: initial?.name ?? '',
    description: initial?.description ?? '',
    views: initial?.views?.slice(0, 1) ?? [] as string[],
    pricePerSqm: initial?.pricePerSqm != null ? String(Number(initial.pricePerSqm)) : '',
    currency: (initial?.currency ?? 'USD') as UnitOption['currency'],
  })
  const set = (k: Exclude<keyof typeof f, 'views'>, v: string) => setF((p) => ({ ...p, [k]: v }))
  const total = area && Number(f.pricePerSqm) > 0 ? Number(f.pricePerSqm) * area : null
  const submit = () => onSave({
    name: f.name.trim(),
    description: f.description.trim() || null,
    views: f.views,
    pricePerSqm: Number(f.pricePerSqm) || 0,
    currency: f.currency,
  })

  return (
    <tr className="bg-slate-50 align-top">
      <td className="py-2 pr-2">
        <select autoFocus value={f.name} onChange={(e) => set('name', e.target.value)} className={cell} aria-label="Finishing">
          <option value="" disabled>Choose…</option>
          {/* An older name stays on its own row until somebody changes it. */}
          {[...FINISH_NAMES, ...(initial && !FINISH_NAMES.includes(initial.name) ? [initial.name] : [])].map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        {f.description && (
          <p className="mt-1.5 flex items-center gap-1 text-xs text-slate-500">
            Old note: {f.description}
            <button type="button" onClick={() => set('description', '')} aria-label="Remove the note" className="p-0.5 rounded text-slate-400 hover:text-slate-800"><X className="h-3 w-3" /></button>
          </p>
        )}
      </td>
      <td className="py-2 pr-2">
        <select value={f.views[0] ?? ''} onChange={(e) => setF((p) => ({ ...p, views: e.target.value ? [e.target.value] : [] }))} className={cell} aria-label="View">
          <option value="">No view</option>
          {FINISH_VIEW_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </td>
      <td className="py-2 pr-2">
        <div className="flex gap-1">
          <input type="number" min="0" inputMode="decimal" value={f.pricePerSqm} onChange={(e) => set('pricePerSqm', e.target.value)} placeholder="1500" className={`${cell} text-right`} aria-label="Price per m²" />
          <select value={f.currency} onChange={(e) => set('currency', e.target.value)} className="min-h-11 rounded-lg border border-slate-300 bg-white px-1 text-xs" aria-label="Currency">
            <option value="USD">USD</option>
            <option value="LBP">LBP</option>
          </select>
        </div>
      </td>
      <td className="py-2 pr-3 pt-4 text-right font-semibold tabular-nums text-slate-900">
        {total ? `${f.currency === 'USD' ? '$' : `${f.currency} `}${Math.round(total).toLocaleString('en-US')}` : '—'}
      </td>
      <td className="py-2 text-right whitespace-nowrap">
        <button type="button" onClick={onCancel} aria-label="Cancel"
          className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200">
          <X className="h-4 w-4" />
        </button>
        <button type="button" onClick={submit} disabled={busy || !f.name || !(Number(f.pricePerSqm) > 0)} aria-label="Save"
          className="inline-flex h-11 w-11 items-center justify-center rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-40">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
        </button>
      </td>
    </tr>
  )
}
