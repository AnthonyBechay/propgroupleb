'use client'

import { useCallback, useEffect, useState } from 'react'
import { Loader2, Pencil, Plus, Trash2, X } from 'lucide-react'
import { adminGet, adminPost } from '@/lib/api/use-admin-data'
import { ConfirmDialog } from '@/components/admin/ui/ConfirmDialog'

/**
 * The company building this project. Developers are shared records, so adding,
 * renaming and deleting one happens at once; which one THIS property has is
 * saved with the property.
 */

interface DeveloperRow { id: string; name: string; properties: number }

const byName = (a: DeveloperRow, b: DeveloperRow) => a.name.localeCompare(b.name)
const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'It did not work. Try again.')
const count = (n: number) => `${n} ${n === 1 ? 'property' : 'properties'}`

const action = 'inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'

export function DeveloperPicker({
  value, onChange, country, disabled,
}: {
  /** The developer's id, or '' for none. */
  value: string
  onChange: (id: string) => void
  /** Stored on a developer added here. */
  country: string
  disabled?: boolean
}) {
  const [rows, setRows] = useState<DeveloperRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<'add' | 'rename' | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState<DeveloperRow | null>(null)

  useEffect(() => {
    let live = true
    adminGet<DeveloperRow[]>('/api/developers')
      .then((r) => { if (live) setRows(r) })
      .catch(() => { if (live) setError('Could not load the developers. Reload the page to try again.') })
    return () => { live = false }
  }, [])

  const selected = rows?.find((r) => r.id === value) ?? null
  const off = disabled || busy || rows === null

  async function saveName() {
    if (busy) return
    if (!name.trim()) { setError('Enter the developer’s name.'); return }
    setBusy(true); setError(null)
    try {
      const row = editing === 'rename' && selected
        ? await adminPost<DeveloperRow>(`/api/developers/${selected.id}`, { name }, 'PUT')
        : await adminPost<DeveloperRow>('/api/developers', { name, country })
      setRows((prev) => [...(prev ?? []).filter((r) => r.id !== row.id), row].sort(byName))
      if (row.id !== value) onChange(row.id)
      setEditing(null)
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  /** Reads the list again first, so the warning counts today's properties. */
  async function askDelete() {
    setBusy(true); setError(null)
    try {
      const fresh = await adminGet<DeveloperRow[]>('/api/developers')
      setRows(fresh)
      const row = fresh.find((r) => r.id === value)
      if (row) setDeleting(row)
      else onChange('')
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    setBusy(true); setError(null)
    try {
      await adminPost(`/api/developers/${deleting.id}`, undefined, 'DELETE')
      setRows((prev) => (prev ?? []).filter((r) => r.id !== deleting.id))
      onChange('')
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
      setDeleting(null)
    }
  }

  const closeDialog = useCallback(() => setDeleting(null), [])

  return (
    <div>
      <label htmlFor="property-developer" className="mb-1.5 block text-sm font-medium text-slate-700">
        Developer <span className="font-normal text-slate-400">(optional)</span>
      </label>

      {editing ? (
        <div className="flex flex-wrap gap-2">
          <input
            id="property-developer"
            autoFocus
            value={name}
            maxLength={120}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              // Enter here must not save the whole property.
              if (e.key === 'Enter') { e.preventDefault(); void saveName() }
              if (e.key === 'Escape') { setEditing(null); setError(null) }
            }}
            placeholder="e.g. Alliance Group"
            className="min-h-11 min-w-0 flex-1 basis-56 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/15"
          />
          <button type="button" onClick={saveName} disabled={busy}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-slate-800 px-4 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editing === 'rename' ? 'Rename' : 'Add'}
          </button>
          <button type="button" onClick={() => { setEditing(null); setError(null) }} disabled={busy}
            className="min-h-11 rounded-lg border border-slate-200 bg-white px-4 text-sm text-slate-600 hover:bg-slate-50">
            Cancel
          </button>
        </div>
      ) : (
        <>
          <select
            id="property-developer"
            value={value}
            disabled={off}
            onChange={(e) => { setError(null); onChange(e.target.value) }}
            className="min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/15"
          >
            <option value="">{rows === null && !error ? 'Loading…' : 'No developer'}</option>
            {value && !selected && <option value={value}>Current developer</option>}
            {(rows ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={off} className={action}
              onClick={() => { setName(''); setError(null); setEditing('add') }}>
              <Plus className="h-3.5 w-3.5" /> Add new
            </button>
            {selected && (
              <>
                <button type="button" disabled={off} className={action}
                  onClick={() => { setName(selected.name); setError(null); setEditing('rename') }}>
                  <Pencil className="h-3.5 w-3.5" /> Rename
                </button>
                <button type="button" disabled={off} className={action} onClick={() => onChange('')}>
                  <X className="h-3.5 w-3.5" /> Remove from this property
                </button>
                <button type="button" disabled={off} onClick={askDelete}
                  className={`${action} text-red-600 hover:bg-red-50`}>
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </>
            )}
          </div>
        </>
      )}

      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
      <p className="mt-1.5 text-xs text-slate-500">
        {editing === 'rename'
          ? 'The new name shows on every property of this developer.'
          : 'The company building it. Clients see this name in the PDFs.'}
      </p>

      <ConfirmDialog
        open={!!deleting}
        title={`Delete ${deleting?.name ?? ''}?`}
        tone="danger"
        confirmLabel="Delete developer"
        busy={busy}
        consequences={[
          deleting?.properties
            ? `${count(deleting.properties)} will have no developer. The properties themselves stay.`
            : 'No saved property uses it.',
          'This happens now, without saving the property, and cannot be undone.',
        ]}
        onConfirm={confirmDelete}
        onClose={closeDialog}
      />
    </div>
  )
}
