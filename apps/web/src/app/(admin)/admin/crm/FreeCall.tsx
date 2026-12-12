'use client'

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, PhoneCall, X } from 'lucide-react'
import { API_URL } from '@/lib/api/use-admin-data'
import { Bubble, type TeamMember } from './Assignees'

/**
 * The free call: 15 minutes on a WhatsApp call, Mon–Fri 10:00–18:00 Beirut
 * time. The assistant books it in the chat; this is the same thing from the
 * client card — book, move, cancel, and who takes it. A booked call is the
 * client's next contact marked CALL (backend: call-booking.service.ts).
 */

export interface CallLead {
  id: string
  name: string
  nextContactAt?: string | null
  nextContactNote?: string | null
  nextContactKind?: string | null
  nextContactBy?: string | null
}

const BEIRUT = 'Asia/Beirut'
export function callTimeLabel(iso: string, withDay = true): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: BEIRUT,
    ...(withDay ? { weekday: 'short', day: 'numeric', month: 'short' } : {}),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(iso))
}

/** A call still to come (a past one is just history). */
export function bookedCall(lead: CallLead): string | null {
  return lead.nextContactKind === 'CALL' && lead.nextContactAt && new Date(lead.nextContactAt).getTime() > Date.now() - 15 * 60 * 1000
    ? lead.nextContactAt
    : null
}

async function call(path: string, init: RequestInit): Promise<{ ok: boolean; message?: string }> {
  try {
    const res = await fetch(`${API_URL}/api/crm${path}`, {
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      ...init,
    })
    const j = await res.json().catch(() => ({}))
    return { ok: res.ok, message: j.message }
  } catch {
    return { ok: false, message: 'No connection' }
  }
}

/** The small pill for a card or a chat header: "Call Wed 11:00 · AB". */
export function CallPill({ lead, team, onClick }: { lead: CallLead; team: TeamMember[]; onClick?: () => void }) {
  const at = bookedCall(lead)
  if (!at) return null
  const taker = team.find((t) => t.id === lead.nextContactBy)
  return (
    <button
      type="button"
      onClick={onClick}
      title={lead.nextContactNote || 'Free call'}
      className="inline-flex items-center gap-1.5 shrink-0 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 pl-2 pr-1 py-0.5 text-xs font-medium"
    >
      <PhoneCall className="h-3.5 w-3.5" />
      Call {callTimeLabel(at)}
      {taker && <Bubble member={taker} team={team} size={18} />}
    </button>
  )
}

/** The card section: the booked call with who takes it, or a "Book a free call" button. */
export function FreeCallPanel({ lead, team, onChanged }: { lead: CallLead; team: TeamMember[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const at = bookedCall(lead)
  const taker = team.find((t) => t.id === lead.nextContactBy)

  const reassign = async (takerId: string) => {
    setBusy(true)
    const r = await call(`/${lead.id}/call`, { method: 'PATCH', body: JSON.stringify({ takerId }) })
    setBusy(false)
    if (!r.ok) alert(r.message || 'Could not change who takes the call.')
    onChanged()
  }
  const cancel = async () => {
    if (!confirm(`Cancel the free call with ${lead.name}? Tell them in the chat too.`)) return
    setBusy(true)
    const r = await call(`/${lead.id}/call`, { method: 'DELETE' })
    setBusy(false)
    if (!r.ok) alert(r.message || 'Could not cancel the call.')
    onChanged()
  }

  return (
    <div className="mt-3 pt-3 border-t border-slate-100">
      {at ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
          <div className="flex items-start gap-2">
            <PhoneCall className="h-4 w-4 mt-0.5 text-emerald-700 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-emerald-900">Free call · {callTimeLabel(at)} Beirut time</p>
              {lead.nextContactNote && <p className="text-xs text-emerald-800 mt-0.5">{lead.nextContactNote}</p>}
              <label className="mt-2 flex items-center gap-2 text-xs text-emerald-900">
                Taken by
                <select
                  value={lead.nextContactBy ?? ''}
                  disabled={busy}
                  onChange={(e) => e.target.value && void reassign(e.target.value)}
                  className="min-h-9 rounded-md border border-emerald-300 bg-white px-2 text-sm text-slate-900"
                >
                  {!taker && <option value="">Nobody yet</option>}
                  {team.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              </label>
            </div>
          </div>
          <div className="mt-2 flex gap-2 justify-end">
            <button onClick={() => setOpen(true)} disabled={busy} className="min-h-9 px-3 rounded-md text-sm font-medium border border-emerald-300 bg-white text-emerald-800 hover:bg-emerald-100 disabled:opacity-50">Move</button>
            <button onClick={() => void cancel()} disabled={busy} className="min-h-9 px-3 rounded-md text-sm font-medium border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50">Cancel call</button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => setOpen(true)}
          className="inline-flex items-center gap-1.5 min-h-9 px-3 rounded-lg text-sm font-medium border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
        >
          <PhoneCall className="h-4 w-4" /> Book a free call
        </button>
      )}
      {open && (
        <BookCallModal
          lead={lead}
          team={team}
          onClose={() => setOpen(false)}
          onBooked={() => { setOpen(false); onChanged() }}
        />
      )}
    </div>
  )
}

interface Slot { at: string; label: string }

export function BookCallModal({ lead, team, onClose, onBooked, initialAt }: {
  lead: CallLead; team: TeamMember[]; onClose: () => void; onBooked: () => void
  /** The time picked on the calendar: shown first, and ready to book if it is free. */
  initialAt?: Date
}) {
  const wanted = initialAt?.toISOString() ?? null
  const [takerId, setTakerId] = useState<string>(lead.nextContactBy ?? '')
  const [slots, setSlots] = useState<Slot[] | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setSlots(null)
    setPicked(null)
    const q = new URLSearchParams({ leadId: lead.id, ...(takerId ? { takerId } : {}), ...(wanted ? { from: new Date(new Date(wanted).getTime() - 12 * 3_600_000).toISOString() } : {}) })
    fetch(`${API_URL}/api/crm/calls/slots?${q}`, { credentials: 'include', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('slots'))))
      .then((j) => {
        if (!alive) return
        const free: Slot[] = j.data?.slots ?? []
        setSlots(free)
        if (wanted) setPicked(free.some((s) => s.at === wanted) ? wanted : null)
        if (!takerId && j.data?.takerId) setTakerId(j.data.takerId)
      })
      .catch(() => { if (alive) { setSlots([]); setError('Could not load the free times.') } })
    return () => { alive = false }
  }, [lead.id, takerId, wanted])

  // Grouped by day, so a week of quarter hours stays readable on a phone.
  const days = useMemo(() => {
    const out: Array<{ day: string; slots: Slot[] }> = []
    for (const s of slots ?? []) {
      const day = new Intl.DateTimeFormat('en-GB', { timeZone: BEIRUT, weekday: 'long', day: 'numeric', month: 'short' }).format(new Date(s.at))
      const last = out[out.length - 1]
      if (last?.day === day) last.slots.push(s)
      else out.push({ day, slots: [s] })
    }
    return out
  }, [slots])

  const book = async () => {
    if (!picked) return
    setBusy(true)
    setError(null)
    const r = await call(`/${lead.id}/call`, { method: 'POST', body: JSON.stringify({ at: picked, takerId: takerId || null, note: note.trim() || undefined }) })
    setBusy(false)
    if (r.ok) onBooked()
    else setError(r.message || 'Could not book that time.')
  }

  const chosen = slots?.find((s) => s.at === picked)

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-full sm:max-w-md max-h-[90dvh] flex flex-col bg-white rounded-t-2xl sm:rounded-2xl shadow-xl pb-[env(safe-area-inset-bottom)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Free call with {lead.name}</h3>
            <p className="text-xs text-slate-500">15 min WhatsApp call · Mon–Fri 10:00–18:00 Beirut time</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="h-11 w-11 -mr-2 inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="px-4 py-3 space-y-3 overflow-y-auto">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            Taken by
            <select value={takerId} onChange={(e) => setTakerId(e.target.value)} className="min-h-11 flex-1 rounded-lg border border-slate-300 bg-white px-2 text-sm text-slate-900">
              {!takerId && <option value="">Default</option>}
              {team.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
          {slots === null ? (
            <p className="flex items-center gap-2 text-sm text-slate-500 py-6 justify-center"><Loader2 className="h-4 w-4 animate-spin" /> Finding free times…</p>
          ) : days.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">No free times in the next working days.</p>
          ) : (
            days.map((d) => (
              <div key={d.day}>
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">{d.day}</p>
                <div className="grid grid-cols-4 gap-1.5">
                  {d.slots.map((s) => (
                    <button
                      key={s.at}
                      onClick={() => setPicked(s.at)}
                      className={`min-h-10 rounded-md text-sm font-medium border ${picked === s.at ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'}`}
                    >
                      {callTimeLabel(s.at, false)}
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={300}
            placeholder="What it's about (optional)"
            className="w-full min-h-11 rounded-lg border border-slate-300 px-3 text-base sm:text-sm"
          />
          {wanted && slots !== null && !slots.some((s) => s.at === wanted) && (
            <p className="text-sm text-amber-800">{callTimeLabel(wanted)} is not free for a call. Pick another time.</p>
          )}
          {error && <p className="text-sm text-red-700">{error}</p>}
        </div>
        <div className="px-4 py-3 border-t border-slate-200">
          <button
            onClick={() => void book()}
            disabled={!picked || busy}
            className="w-full min-h-11 rounded-lg bg-slate-900 text-white text-sm font-semibold disabled:opacity-40 inline-flex items-center justify-center gap-2"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {chosen ? `Book ${chosen.label}` : 'Pick a time'}
          </button>
          <p className="text-xs text-slate-500 mt-2 text-center">Booking doesn&apos;t message the client. Tell them the time in the chat.</p>
        </div>
      </div>
    </div>,
    document.body
  )
}
