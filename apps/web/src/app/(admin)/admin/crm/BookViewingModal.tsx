'use client'

import { useEffect, useMemo, useState } from 'react'
import { X, Loader2, CalendarCheck, Building2, Handshake, Search, Check } from 'lucide-react'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import { countryFlag } from '@/lib/market'
import { type Lead, type Opportunity, isSupplyType, LIVE_STAGES } from './types'

/**
 * "Viewing" is never a state a client is simply in — it's a viewing *of*
 * something, on a date. A buyer may be seeing three flats this week and a
 * seller may be showing his flat to three buyers, so this books one pairing at
 * a time and the board shows them all.
 *
 * Candidates come from what's already shortlisted for this client first (the
 * normal case), with the full match list available when the viewing is for
 * something nobody shortlisted yet.
 */

interface Candidate {
  key: string
  /** PROJECT = a project with no listing, booked by its buildingId. */
  kind: 'LISTING' | 'PROJECT' | 'CLIENT'
  id: string
  title: string
  subtitle: string | null
  ref?: string | null
  score?: number | null
  /** Which market it sits in — both are offered now, so it has to be visible. */
  country?: string | null
  /** Present when this pairing already exists as an opportunity. */
  opportunityId?: string
  alreadyBooked?: boolean
  /** Already sent to the client (by the team or the assistant). */
  sent?: boolean
}

/** Local datetime string for <input type="datetime-local">. */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Where the deal starts. A viewing or meeting has a date; the later stages do
 * not — a Georgian client often goes from the chat straight to "we want this
 * one" or to reserving, with no meeting at all, and the board had no way to
 * say so.
 */
export type StartStage = 'VIEWING_BOOKED' | 'VIEWED' | 'INTERESTED' | 'RESERVED'

const STAGE_COPY: Record<StartStage, { title: string; question: (name: string) => string; button: string; error: string }> = {
  VIEWING_BOOKED: { title: 'Book a viewing / meeting', question: (n) => `What is ${n} going to see?`, button: 'Book', error: 'Could not book the viewing' },
  VIEWED: { title: 'Viewed / met', question: (n) => `Which property did ${n} see or discuss with us?`, button: 'Move to Viewed / met', error: 'Could not move the deal' },
  INTERESTED: { title: 'Negotiating', question: (n) => `Which property is ${n} negotiating on?`, button: 'Move to Negotiating', error: 'Could not move the deal' },
  RESERVED: { title: 'Reserved / paying', question: (n) => `Which property did ${n} reserve?`, button: 'Move to Reserved', error: 'Could not move the deal' },
}

export function BookViewingModal({
  lead, onClose, onBooked, stage = 'VIEWING_BOOKED', initialAt,
}: {
  /** The time picked on the calendar. */
  initialAt?: Date
  lead: Lead
  onClose: () => void
  onBooked: () => void
  stage?: StartStage
}) {
  const copy = STAGE_COPY[stage]
  const dated = stage === 'VIEWING_BOOKED'
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [matches, setMatches] = useState<Candidate[]>([])
  const [loading, setLoading] = useState(true)
  const [picked, setPicked] = useState<Candidate | null>(null)
  const [when, setWhen] = useState(() => {
    if (initialAt) return toLocalInput(initialAt)
    // Default to tomorrow at 15:00 — viewings are rarely booked for right now.
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(15, 0, 0, 0)
    return toLocalInput(d)
  })
  const [query, setQuery] = useState('')
  // Server-side search results. The suggestions are only the top of a scored
  // list, so filtering them could never find a project by name.
  const [found, setFound] = useState<Candidate[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const wantsCounterpart = isSupplyType(lead.type)

  // Already-shortlisted items — the most likely thing being viewed.
  const shortlisted: Candidate[] = useMemo(
    () =>
      (lead.opportunities ?? [])
        .filter((o: Opportunity) => o.stage !== 'REJECTED' && o.stage !== 'WON')
        .map((o: Opportunity) => ({
          key: `op-${o.id}`,
          kind: (o.subject?.kind === 'CLIENT' ? 'CLIENT' : o.subject?.kind === 'PROJECT' ? 'PROJECT' : 'LISTING') as Candidate['kind'],
          id: o.listingId ?? o.buildingId ?? o.counterpartLeadId ?? '',
          title: o.subject?.title ?? 'Property',
          subtitle: o.subject?.subtitle ?? null,
          ref: o.subject?.ref ?? null,
          score: o.matchScore,
          opportunityId: o.id,
          alreadyBooked: o.stage === 'VIEWING_BOOKED',
          sent: o.stage === 'SHARED',
        }))
        .filter((c) => c.id),
    [lead.opportunities]
  )

  useEffect(() => {
    let cancelled = false
    async function run() {
      setLoading(true)
      try {
        // A seller is viewed *by* buyers; a buyer views properties.
        const url = wantsCounterpart
          ? `${apiUrl}/api/crm/${lead.id}/lead-matches`
          : `${apiUrl}/api/crm/${lead.id}/matches`
        const res = await fetch(url, { credentials: 'include', cache: 'no-store' })
        if (!res.ok) return
        const j = await res.json()
        const rows = j.data ?? []
        if (cancelled) return
        setMatches(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          rows.map((r: any): Candidate => {
            if (wantsCounterpart) {
              const l = r.lead ?? r
              return {
                key: `lead-${l.id}`, kind: 'CLIENT', id: l.id, title: l.name,
                subtitle: l.askingFor ?? l.type, score: r.match?.score ?? null,
              }
            }
            return listingCandidate(r)
          })
        )
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [apiUrl, lead.id, wantsCounterpart])

  // Typing searches every bookable listing, not just the suggestions.
  useEffect(() => {
    const q = query.trim()
    if (wantsCounterpart || q.length < 2) { setFound(null); setSearching(false); return }
    let cancelled = false
    setSearching(true)
    const t = setTimeout(async () => {
      try {
        const res = await fetch(
          `${apiUrl}/api/crm/${lead.id}/matches?${new URLSearchParams({ q })}`,
          { credentials: 'include', cache: 'no-store' },
        )
        if (!res.ok || cancelled) return
        const rows = (await res.json()).data ?? []
        if (!cancelled) setFound(rows.map(listingCandidate))
      } finally {
        if (!cancelled) setSearching(false)
      }
    }, 300)
    return () => { cancelled = true; clearTimeout(t) }
  }, [apiUrl, lead.id, wantsCounterpart, query])

  // Shortlisted first, then matches we haven't shortlisted, de-duplicated.
  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const mine = q
      ? shortlisted.filter((c) =>
          c.title.toLowerCase().includes(q) ||
          (c.ref ?? '').toLowerCase().includes(q) ||
          (c.subtitle ?? '').toLowerCase().includes(q)
        )
      : shortlisted
    const seen = new Set(shortlisted.map((c) => `${c.kind}-${c.id}`))
    // Buyers' names are still filtered locally; listings come from the server.
    const pool = found ?? (q ? matches.filter((c) =>
      c.title.toLowerCase().includes(q) || (c.subtitle ?? '').toLowerCase().includes(q)
    ) : matches)
    const rest = pool
      .filter((m) => !seen.has(`${m.kind}-${m.id}`))
      .map((m) => {
        // Found something this client already has a deal on (ruled out, say)?
        // Book that deal rather than creating a duplicate the API would ignore.
        const prior = m.kind === 'LISTING'
          ? (lead.opportunities ?? []).find((o) => o.listingId === m.id)
          : m.kind === 'PROJECT'
            ? (lead.opportunities ?? []).find((o) => o.buildingId === m.id)
            : undefined
        return prior ? { ...m, opportunityId: prior.id } : m
      })
    return [...mine, ...rest]
  }, [shortlisted, matches, found, query, lead.opportunities])

  async function book() {
    if (!picked || (dated && !when)) return
    setSaving(true)
    setError(null)
    try {
      const viewingAt = dated ? new Date(when).toISOString() : undefined
      const res = picked.opportunityId
        ? await fetch(`${apiUrl}/api/crm/opportunities/${picked.opportunityId}`, {
            method: 'PATCH',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stage, ...(viewingAt ? { viewingAt } : {}) }),
          })
        : await fetch(`${apiUrl}/api/crm/${lead.id}/opportunities`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              stage,
              ...(viewingAt ? { viewingAt } : {}),
              matchScore: picked.score ?? null,
              ...(picked.kind === 'LISTING'
                ? { listingId: picked.id }
                : picked.kind === 'PROJECT'
                  ? { buildingId: picked.id }
                  : { counterpartLeadId: picked.id }),
            }),
          })
      if (!res.ok) {
        const j = await res.json().catch(() => ({}))
        setError(j.message || j.error || copy.error)
        return
      }
      onBooked()
    } catch {
      setError('Network error — check your connection.')
    } finally {
      setSaving(false)
    }
  }

  const liveCount = (lead.opportunities ?? []).filter((o) => LIVE_STAGES.includes(o.stage)).length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg flex flex-col max-h-[85vh]">
        <div className="px-5 py-3.5 border-b border-slate-100 flex items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold text-slate-900 flex items-center gap-2">
              <CalendarCheck className="h-5 w-5 text-violet-600" /> {copy.title}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {wantsCounterpart
                ? <>Which buyer is seeing <strong>{lead.name}</strong>&apos;s property?</>
                : copy.question(lead.name)}
              {liveCount > 0 && ` · ${liveCount} already in play`}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 shrink-0">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="px-5 py-4 border-b border-slate-100">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
              placeholder={wantsCounterpart ? 'Search buyers…' : 'Search project, PG-1042 or area…'}
              className="w-full h-11 pl-10 pr-10 text-[15px] rounded-xl border border-slate-300 bg-white placeholder:text-slate-400 focus:outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-900/10"
            />
            {searching && (
              <Loader2 className="absolute right-3.5 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-slate-400" />
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {loading || (searching && found === null) ? (
            <div className="flex justify-center py-10 text-slate-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
          ) : candidates.length === 0 ? (
            <p className="text-sm text-slate-500 text-center py-10">
              {query.trim()
                ? <>Nothing matches &ldquo;{query.trim()}&rdquo;.</>
                : wantsCounterpart
                ? 'No buyers match this property yet. Shortlist one from the client’s page first.'
                : 'Nothing to view yet — shortlist a property for this client first.'}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {candidates.map((c, i) => {
                const on = picked?.key === c.key
                // What they already have first, under its own heading, so the
                // top of the list does not read as five unexplained picks.
                const heading = i === 0 && c.opportunityId
                  ? 'Already discussed with them'
                  : !c.opportunityId && (i === 0 || candidates[i - 1].opportunityId)
                    ? (candidates[0]?.opportunityId ? 'Other properties' : null)
                    : null
                return (
                  <li key={c.key}>
                    {heading && <p className="px-1 pt-2 pb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{heading}</p>}
                    <button
                      type="button"
                      onClick={() => setPicked(c)}
                      className={`w-full text-left rounded-lg border px-2.5 py-2 transition-colors ${
                        on ? 'border-violet-400 bg-violet-50 ring-1 ring-violet-300' : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {c.kind === 'CLIENT'
                          ? <Handshake className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                          : <Building2 className="h-3.5 w-3.5 text-slate-400 shrink-0" />}
                        {c.ref && <span className="font-mono text-[11px] font-semibold text-slate-500 shrink-0">{c.ref}</span>}
                        {c.country && <span className="text-xs shrink-0">{countryFlag(c.country)}</span>}
                        <span className="text-sm font-medium text-slate-900 truncate">{c.title}</span>
                        {c.score != null && (
                          <span className="ml-auto shrink-0 text-[11px] font-bold text-slate-400">{c.score}%</span>
                        )}
                        {on && <Check className="h-4 w-4 text-violet-600 shrink-0" />}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5">
                        {c.subtitle && <span className="text-xs text-slate-500 truncate">{c.subtitle}</span>}
                        {c.opportunityId && (
                          <span className="text-[9.5px] font-semibold text-slate-500 bg-slate-100 px-1.5 py-px rounded">
                            {c.alreadyBooked ? 'Already booked — reschedule' : c.sent ? 'Sent to them' : 'Shortlisted'}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-100 space-y-2.5">
          {error && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>
          )}
          {dated && <label className="block">
            <span className="text-xs font-medium text-slate-600">When</span>
            <input
              type="datetime-local"
              value={when}
              onChange={(e) => setWhen(e.target.value)}
              className="mt-1 w-full h-9 px-2.5 text-sm rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </label>}
          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="px-4 py-2 text-sm font-medium text-slate-600 rounded-lg hover:bg-slate-100">
              Cancel
            </button>
            <button
              onClick={book}
              disabled={!picked || (dated && !when) || saving}
              className="px-5 py-2 text-sm font-semibold text-white bg-violet-600 rounded-lg hover:bg-violet-700 disabled:opacity-50 inline-flex items-center gap-2"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {copy.button}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** A /matches row (a scored listing) as something that can be booked. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function listingCandidate(r: any): Candidate {
  const li = r.listing ?? r
  const b = li.building ?? li.unit?.building
  const title = li.headline || b?.title || 'Property'
  const kind: Candidate['kind'] = li.isProject ? 'PROJECT' : 'LISTING'
  return {
    key: `${kind}-${li.id}`, kind, id: li.id,
    title,
    // Name the project when the headline doesn't, so a search by project name
    // visibly lands on its units.
    subtitle: [b?.title !== title ? b?.title : null, b?.city, b?.caza].filter(Boolean).join(', ') || null,
    // A project stands for all its unit types, so it takes the project code.
    ref: li.isProject ? b?.ref ?? null : li.unit?.ref ?? li.building?.ref ?? null,
    country: b?.country ?? null,
    score: r.match?.score ?? null,
  }
}
