'use client'

import { useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { type Lead, TYPE_LABELS } from './types'

/**
 * Which client is this for? Used to start a deal and to book from the calendar.
 *
 * A page that already has its clients passes them, so there is no spinner
 * between "New deal" and picking a name; without them the latest are fetched.
 */
export function ClientPicker({
  apiUrl, leads: given, title, hint, onClose, onPick, onCreate,
}: {
  apiUrl: string
  leads?: Lead[]
  title: string
  hint?: string
  onClose: () => void
  onPick: (lead: Lead) => void
  /** Offer to add somebody who is not a client yet. */
  onCreate?: (name: string) => void
}) {
  const [q, setQ] = useState('')
  const [recent, setRecent] = useState<Lead[]>([])
  useEffect(() => {
    if (given) return
    fetch(`${apiUrl}/api/crm?limit=40`, { credentials: 'include', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setRecent(j?.data ?? []))
      .catch(() => {})
  }, [given, apiUrl])
  const leads = given ?? recent
  // The page's list stops at the newest 100 clients. Anyone older is searched
  // for on the server too, or "Nobody matches" offered to add an existing
  // client again as a duplicate.
  const [found, setFound] = useState<Lead[]>([])
  const [searching, setSearching] = useState(false)
  useEffect(() => {
    const needle = q.trim()
    if (needle.length < 2) { setFound([]); setSearching(false); return }
    setSearching(true)
    let gone = false
    const t = setTimeout(() => {
      fetch(`${apiUrl}/api/crm?${new URLSearchParams({ search: needle, limit: '40' })}`, { credentials: 'include', cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (!gone) setFound(j?.data ?? []) })
        .catch(() => {})
        .finally(() => { if (!gone) setSearching(false) })
    }, 250)
    return () => { gone = true; clearTimeout(t) }
  }, [q, apiUrl])
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const base = needle
      ? leads.filter((l) =>
          [l.name, l.phone, l.whatsapp, l.email, l.askingFor]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(needle))
        )
      : leads
    const seen = new Set(base.map((l) => l.id))
    return [...base, ...found.filter((l) => !seen.has(l.id))].slice(0, 40)
  }, [leads, q, found])

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-start justify-center p-4 sm:p-10" onClick={onClose}>
      <div
        className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-4 border-b border-slate-100">
          <h2 className="font-semibold text-slate-900">{title}</h2>
          {hint && <p className="text-xs text-slate-500 mt-0.5">{hint}</p>}
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search by name, phone or what they want…"
            className="mt-2 w-full min-h-11 sm:min-h-0 sm:h-9 px-3 text-sm rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
          />
        </div>
        <div className="overflow-y-auto p-2 space-y-1">
          {rows.map((l) => (
            <button
              key={l.id}
              onClick={() => onPick(l)}
              className="w-full text-left rounded-lg border border-slate-200 px-3 py-2 hover:bg-slate-50 transition-colors"
            >
              <span className="flex items-center gap-2">
                <span className="text-sm font-medium text-slate-900">{l.name}</span>
                <span className="text-[11px] text-slate-500">{TYPE_LABELS[l.type]}</span>
              </span>
              {(l.askingFor || l.phone) && (
                <span className="block text-xs text-slate-500 truncate">
                  {l.askingFor || l.phone}
                </span>
              )}
            </button>
          ))}
          {/* The WhatsApp case: they're not in the CRM yet, and making the user
              leave this flow to add them is how enquiries get lost. */}
          {onCreate && (
          <button
            onClick={() => onCreate(q.trim())}
            className="w-full text-left inline-flex items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {q.trim() ? `Add “${q.trim()}” as a new client` : 'Add someone new'}
          </button>
          )}

          {rows.length === 0 && q.trim() && !searching && (
            <p className="text-sm text-slate-500 text-center py-6">Nobody matches “{q.trim()}”.</p>
          )}
        </div>
      </div>
    </div>
  )
}
