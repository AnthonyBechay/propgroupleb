'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarCheck, ChevronLeft, ChevronRight, ExternalLink, Loader2, MessagesSquare, PhoneCall, Plus, X } from 'lucide-react'
import { useAuth } from '@/contexts/AuthContext'
import { API_URL, adminGet } from '@/lib/api/use-admin-data'
import { PageHeader } from '@/components/admin/ui/layout'
import { toast } from '@/components/ui/toast'
import { canAccessAdminPath } from '@/lib/permissions'
import { cn } from '@/lib/utils'
import { useTeam } from './Assignees'
import { BookViewingModal } from './BookViewingModal'
import { ClientPicker } from './ClientPicker'
import { BookCallModal } from './FreeCall'
import { LeadDrawer } from './LeadDrawer'
import { WhatsAppLink } from './WhatsAppLink'
import type { Lead, LeadMarket } from './types'

/**
 * The week: calls, viewings and meetings, with whatever else is on the
 * company's Google Calendar. All times are Beirut time, wherever it is opened.
 *
 * It books nothing of its own. A call is the same free call the assistant
 * books, a viewing is the same deal as on the Deals page, so there is never a
 * second calendar to keep in step.
 */

interface Booking {
  kind: 'CALL' | 'VIEWING'
  /** Client id for a call, deal id for a viewing. */
  id: string
  leadId: string
  name: string
  phone: string | null
  market: LeadMarket
  start: string
  minutes: number
  who: string[]
  property: string | null
  note: string | null
}
interface GoogleEntry { id: string; title: string; start: string; end: string; allDay: boolean; link: string | null }
interface CalendarData { connected: boolean; bookings: Booking[]; google: GoogleEntry[] }

const TZ = 'Asia/Beirut'
const FIRST_HOUR = 8
const LAST_HOUR = 21
const HOUR_PX = 52
const MIN = 60_000

const partsFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
/** Beirut's date ("2026-12-15") and minutes past midnight. */
function inBeirut(at: Date): { day: string; minutes: number } {
  const p = Object.fromEntries(partsFmt.formatToParts(at).map((x) => [x.type, x.value]))
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) }
}
/** The moment it is that time on that day in Beirut. */
function fromBeirut(day: string, minutes: number): Date {
  const asUtc = new Date(`${day}T00:00:00Z`).getTime() + minutes * MIN
  const offset = (t: number) => { const b = inBeirut(new Date(t)); return new Date(`${b.day}T00:00:00Z`).getTime() + b.minutes * MIN - t }
  const first = asUtc - offset(asUtc)
  return new Date(asUtc - offset(first))
}
/** Days as plain dates, so a clock change never shifts one. */
const addDays = (day: string, n: number) => new Date(new Date(`${day}T12:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10)
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7))
const dayFmt = (day: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...o }).format(new Date(`${day}T12:00:00Z`))
const clock = (iso: string | Date) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))

interface Entry { key: string; day: string; from: number; to: number; title: string; sub: string | null; start: string; booking?: Booking; google?: GoogleEntry }
interface Placed extends Entry { lane: number; lanes: number }

const bookingWord = (b: Booking) => (b.kind === 'CALL' ? 'Call' : b.market === 'LEBANON' ? 'Viewing' : 'Meeting')

/** Side by side when they overlap, full width when they do not. */
function place(entries: Entry[]): Placed[] {
  const out: Placed[] = []
  let group: Placed[] = []
  let until = -1
  const close = () => { const lanes = Math.max(0, ...group.map((g) => g.lane + 1)); for (const g of group) g.lanes = lanes; out.push(...group); group = [] }
  for (const e of [...entries].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (e.from >= until) close()
    const busy = new Set(group.filter((g) => g.to > e.from).map((g) => g.lane))
    let lane = 0
    while (busy.has(lane)) lane += 1
    group.push({ ...e, lane, lanes: 1 })
    until = Math.max(until, e.to)
  }
  close()
  return out
}

type BookingFlow = { at?: Date; kind?: 'CALL' | 'VIEWING'; lead?: Lead }

export function CalendarView() {
  const router = useRouter()
  const team = useTeam()
  const { user } = useAuth()
  const today = inBeirut(new Date()).day
  const [monday, setMonday] = useState(() => mondayOf(today))
  const [data, setData] = useState<CalendarData | null>(null)
  const [failed, setFailed] = useState(false)
  const [flow, setFlow] = useState<BookingFlow | null>(null)
  const [open, setOpen] = useState<Booking | null>(null)
  const [openLead, setOpenLead] = useState<Lead | null>(null)

  const load = useCallback(async () => {
    const q = new URLSearchParams({ from: fromBeirut(monday, 0).toISOString(), to: fromBeirut(addDays(monday, 7), 0).toISOString() })
    try {
      const next = await adminGet<CalendarData>(`/api/crm/calendar?${q}`)
      return () => { setData(next); setFailed(false) }
    } catch { return () => setFailed(true) }
  }, [monday])
  const refresh = useCallback(() => { void load().then((show) => show()) }, [load])
  useEffect(() => {
    let alive = true
    setData(null)
    const run = () => void load().then((show) => { if (alive) show() })
    run()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') run() }, 60_000)
    return () => { alive = false; clearInterval(timer) }
  }, [load])

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(monday, i)), [monday])
  const { timed, allDay } = useMemo(() => {
    const timed = new Map<string, Entry[]>(days.map((d) => [d, []]))
    const allDay = new Map<string, GoogleEntry[]>(days.map((d) => [d, []]))
    for (const b of data?.bookings ?? []) {
      const { day, minutes } = inBeirut(new Date(b.start))
      timed.get(day)?.push({ key: `${b.kind}:${b.id}`, day, from: minutes, to: minutes + b.minutes, title: `${bookingWord(b)}: ${b.name}`, sub: b.property ?? b.note, start: b.start, booking: b })
    }
    for (const g of data?.google ?? []) {
      const s = inBeirut(new Date(g.start))
      // The end is exclusive: an all-day event on the 15th ends at 00:00 on the 16th.
      const e = inBeirut(new Date(new Date(g.end).getTime() - MIN))
      for (const day of days) {
        if (day < s.day || day > e.day) continue
        if (g.allDay) { allDay.get(day)!.push(g); continue }
        timed.get(day)!.push({ key: `g:${g.id}:${day}`, day, from: day === s.day ? s.minutes : 0, to: day === e.day ? e.minutes + 1 : 24 * 60, title: g.title, sub: null, start: g.start, google: g })
      }
    }
    return { timed, allDay }
  }, [data, days])

  const fetchLead = useCallback(async (id: string): Promise<Lead | null> => {
    const res = await fetch(`${API_URL}/api/crm/${id}`, { credentials: 'include', cache: 'no-store' }).catch(() => null)
    const lead = res?.ok ? (await res.json()).data ?? null : null
    if (!lead) alert('Could not open this client. Check your connection and try again.')
    return lead
  }, [])

  const booked = (name: string) => { setFlow(null); setOpen(null); toast({ title: `Booked with ${name}`, description: 'Booking does not message the client. Tell them in the chat.' }); refresh() }
  const weekLabel = `${dayFmt(days[0], { day: 'numeric', month: 'short' })} – ${dayFmt(days[6], { day: 'numeric', month: 'short', year: 'numeric' })}`
  const navBtn = 'inline-flex h-11 w-11 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 sm:h-10 sm:w-10'
  const hours = Array.from({ length: LAST_HOUR - FIRST_HOUR }, (_, i) => FIRST_HOUR + i)
  const hasAllDay = [...allDay.values()].some((l) => l.length)

  const tone = (e: Entry) => (e.google ? 'border-slate-200 bg-slate-100 text-slate-700' : e.booking!.kind === 'CALL' ? 'border-emerald-300 bg-emerald-50 text-emerald-950' : 'border-violet-300 bg-violet-50 text-violet-950')
  const openEntry = (e: Entry) => { if (e.booking) setOpen(e.booking); else if (e.google?.link) window.open(e.google.link, '_blank', 'noopener') }

  return (
    <div className="space-y-4">
      <PageHeader className="mb-0" title="Calendar" description="Calls, viewings and meetings, in Beirut time."
        actions={
          <button type="button" onClick={() => setFlow({})} className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800">
            <Plus className="h-4 w-4" /> Book
          </button>
        } />

      {data && !data.connected && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          Not connected to Google Calendar.{' '}
          {canAccessAdminPath(user?.role, '/admin/settings/google')
            ? <Link href="/admin/settings/google" className="font-semibold underline">Connect the company account</Link>
            : 'An admin can connect it in Settings.'}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={navBtn} aria-label="Previous week" onClick={() => setMonday(addDays(monday, -7))}><ChevronLeft className="h-4 w-4" /></button>
        <button type="button" className={navBtn} aria-label="Next week" onClick={() => setMonday(addDays(monday, 7))}><ChevronRight className="h-4 w-4" /></button>
        <button type="button" disabled={monday === mondayOf(today)} onClick={() => setMonday(mondayOf(today))} className="min-h-11 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 sm:min-h-10">This week</button>
        <h2 className="ml-1 text-base font-semibold text-slate-900">{weekLabel}</h2>
        <div className="ml-auto flex items-center gap-3 text-xs text-slate-600 max-sm:hidden">
          {([['bg-emerald-400', 'Call'], ['bg-violet-400', 'Viewing or meeting'], ['bg-slate-300', 'Other, from Google']] as const).map(([c, l]) => (
            <span key={l} className="inline-flex items-center gap-1.5"><span className={cn('h-2.5 w-2.5 rounded-sm', c)} />{l}</span>
          ))}
        </div>
      </div>

      {failed && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">Could not load. <button className="underline" onClick={refresh}>Try again</button></div>}
      {!data ? (
        !failed && <div className="flex justify-center py-20 text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : (
        <>
          {/* Computer: the week as a grid. Click an empty time to book it. */}
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white max-lg:hidden">
            <div className="grid grid-cols-[3.5rem_repeat(7,minmax(0,1fr))] border-b border-slate-200">
              <span />
              {days.map((d) => (
                <div key={d} className={cn('border-l border-slate-100 px-2 py-2 text-center', d === today && 'bg-slate-50')}>
                  <p className="text-xs text-slate-500">{dayFmt(d, { weekday: 'short' })}</p>
                  <p className={cn('mx-auto mt-0.5 flex h-7 w-7 items-center justify-center rounded-full text-sm font-semibold', d === today ? 'bg-slate-900 text-white' : 'text-slate-900')}>{dayFmt(d, { day: 'numeric' })}</p>
                  {hasAllDay && allDay.get(d)!.map((g) => <p key={g.id} title={g.title} className="mt-1 truncate rounded bg-slate-100 px-1.5 py-0.5 text-left text-xs text-slate-700">{g.title}</p>)}
                </div>
              ))}
            </div>
            <div className="max-h-[calc(100dvh-20rem)] min-h-[24rem] overflow-y-auto">
              <div className="relative grid grid-cols-[3.5rem_repeat(7,minmax(0,1fr))]" style={{ height: hours.length * HOUR_PX }}>
                <div>{hours.map((h) => <div key={h} style={{ height: HOUR_PX }} className="pr-2 pt-0.5 text-right text-xs tabular-nums text-slate-400">{String(h).padStart(2, '0')}:00</div>)}</div>
                {days.map((d) => (
                  <div key={d} className={cn('relative border-l border-slate-100', d === today && 'bg-slate-50/60')}>
                    {hours.flatMap((h) => [0, 30].map((m) => {
                      const at = fromBeirut(d, h * 60 + m)
                      const past = at.getTime() < Date.now()
                      return (
                        <button key={`${h}:${m}`} type="button" disabled={past} tabIndex={-1} onClick={() => setFlow({ at })}
                          aria-label={`Book ${dayFmt(d, { weekday: 'long', day: 'numeric', month: 'long' })} at ${h}:${String(m).padStart(2, '0')}`}
                          style={{ height: HOUR_PX / 2 }}
                          className={cn('block w-full enabled:hover:bg-sky-50', m === 30 && 'border-b border-slate-100')} />
                      )
                    }))}
                    {place(timed.get(d)!.filter((e) => e.to > FIRST_HOUR * 60 && e.from < LAST_HOUR * 60)).map((e) => {
                      const top = ((Math.max(e.from, FIRST_HOUR * 60) - FIRST_HOUR * 60) / 60) * HOUR_PX
                      const height = Math.max(24, ((Math.min(e.to, LAST_HOUR * 60) - Math.max(e.from, FIRST_HOUR * 60)) / 60) * HOUR_PX - 2)
                      return (
                        <button key={e.key} type="button" onClick={() => openEntry(e)} title={`${clock(e.start)} ${e.title}${e.sub ? `\n${e.sub}` : ''}`}
                          style={{ top, height, left: `calc(${(e.lane / e.lanes) * 100}% + 2px)`, width: `calc(${100 / e.lanes}% - 4px)` }}
                          className={cn('absolute overflow-hidden rounded-md border px-1.5 py-0.5 text-left text-xs leading-tight hover:z-10 hover:shadow-md', tone(e))}>
                          <span className="block truncate font-medium"><span className="tabular-nums">{clock(e.start)}</span> {e.title}</span>
                          {height > 38 && e.sub && <span className="block truncate opacity-75">{e.sub}</span>}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Phone: the same week as a list. */}
          <div className="space-y-3 lg:hidden">
            {days.filter((d) => d >= today || monday !== mondayOf(today)).map((d) => {
              const list = [...timed.get(d)!].sort((a, b) => a.from - b.from)
              return (
                <section key={d}>
                  <h3 className={cn('mb-1 px-1 text-sm font-semibold', d === today ? 'text-slate-900' : 'text-slate-600')}>{d === today ? 'Today, ' : ''}{dayFmt(d, { weekday: 'long', day: 'numeric', month: 'short' })}</h3>
                  {allDay.get(d)!.map((g) => <p key={g.id} className="mb-1 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">{g.title} <span className="text-slate-500">(all day)</span></p>)}
                  {list.length === 0 && allDay.get(d)!.length === 0 ? <p className="px-1 py-1 text-sm text-slate-400">Nothing booked</p> : (
                    <ul className="space-y-1.5">
                      {list.map((e) => (
                        <li key={e.key}>
                          <button type="button" onClick={() => openEntry(e)} className={cn('flex min-h-12 w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left text-sm', tone(e))}>
                            <span className="shrink-0 font-semibold tabular-nums">{clock(e.start)}</span>
                            <span className="min-w-0"><span className="block font-medium">{e.title}</span>{e.sub && <span className="block truncate opacity-75">{e.sub}</span>}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )
            })}
          </div>
        </>
      )}

      {/* Booking: what, then who, then the details. */}
      {flow && !flow.kind && (
        <Sheet title={flow.at ? `Book ${dayFmt(inBeirut(flow.at).day, { weekday: 'long', day: 'numeric', month: 'short' })}, ${clock(flow.at)}` : 'What are you booking?'} onClose={() => setFlow(null)}>
          <div className="grid gap-2">
            {([['CALL', PhoneCall, 'A call', '15 minutes on WhatsApp, Monday to Friday, 10:00 to 18:00', 'text-emerald-700'], ['VIEWING', CalendarCheck, 'A viewing or meeting', 'About one property. It goes on the Deals page too', 'text-violet-700']] as const).map(([kind, Icon, title, hint, tint]) => (
              <button key={kind} type="button" onClick={() => setFlow({ ...flow, kind })} className="flex min-h-16 items-center gap-3 rounded-xl border border-slate-200 px-4 py-3 text-left hover:bg-slate-50">
                <Icon className={cn('h-5 w-5 shrink-0', tint)} />
                <span><span className="block text-sm font-semibold text-slate-900">{title}</span><span className="block text-sm text-slate-500">{hint}</span></span>
              </button>
            ))}
          </div>
        </Sheet>
      )}
      {flow?.kind && !flow.lead && (
        <ClientPicker apiUrl={API_URL} title={flow.kind === 'CALL' ? 'Call with which client?' : 'Viewing or meeting with which client?'} onClose={() => setFlow(null)}
          onPick={(l) => { void fetchLead(l.id).then((lead) => { if (lead) setFlow((f) => (f ? { ...f, lead } : f)) }) }} />
      )}
      {flow?.lead && flow.kind === 'CALL' && <BookCallModal lead={flow.lead} team={team} initialAt={flow.at} onClose={() => setFlow(null)} onBooked={() => booked(flow.lead!.name)} />}
      {flow?.lead && flow.kind === 'VIEWING' && <BookViewingModal lead={flow.lead} initialAt={flow.at} onClose={() => setFlow(null)} onBooked={() => booked(flow.lead!.name)} />}

      {open && (
        <BookingSheet key={`${open.kind}:${open.id}`} booking={open} who={open.who.map((id) => team.find((t) => t.id === id)?.name).filter(Boolean).join(', ')}
          onClose={() => setOpen(null)}
          onChanged={() => { setOpen(null); refresh() }}
          onMoveCall={() => { void fetchLead(open.leadId).then((lead) => { if (lead) { setOpen(null); setFlow({ kind: 'CALL', lead }) } }) }}
          onOpenClient={() => { void fetchLead(open.leadId).then((lead) => { if (lead) { setOpen(null); setOpenLead(lead) } }) }} />
      )}

      {openLead && (
        <LeadDrawer lead={openLead} onClose={() => setOpenLead(null)}
          onChanged={() => { refresh(); void fetchLead(openLead.id).then((l) => { if (l) setOpenLead((prev) => (prev?.id === l.id ? l : prev)) }) }}
          onOpenChat={(id) => router.push(`/admin/inbox?lead=${id}`)} />
      )}
    </div>
  )
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()} className="max-h-[90dvh] w-full overflow-y-auto rounded-t-2xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-xl sm:max-w-md sm:rounded-2xl">
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 className="pt-2 text-base font-semibold text-slate-900">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        {children}
      </div>
    </div>
  )
}

function BookingSheet({ booking: b, who, onClose, onChanged, onMoveCall, onOpenClient }: {
  booking: Booking; who: string; onClose: () => void; onChanged: () => void; onMoveCall: () => void; onOpenClient: () => void
}) {
  const word = bookingWord(b)
  const start = inBeirut(new Date(b.start))
  const [when, setWhen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const send = async (path: string, method: string, body?: unknown) => {
    setBusy(true)
    const res = await fetch(`${API_URL}/api/crm${path}`, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).catch(() => null)
    setBusy(false)
    if (res?.ok) onChanged()
    else alert('That did not save. Nothing was changed. Try again.')
  }
  const cancel = () => {
    if (!window.confirm(`Cancel the ${word.toLowerCase()} with ${b.name}? Tell them in the chat too.${b.kind === 'VIEWING' ? '\n\nThe deal stays, with no date.' : ''}`)) return
    void (b.kind === 'CALL' ? send(`/${b.id}/call`, 'DELETE') : send(`/opportunities/${b.id}`, 'PATCH', { viewingAt: null }))
  }
  const btn = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'
  return (
    <Sheet title={`${word} with ${b.name}`} onClose={onClose}>
      <p className="text-sm text-slate-900">{dayFmt(start.day, { weekday: 'long', day: 'numeric', month: 'long' })}, {clock(b.start)} Beirut time</p>
      {b.property && <p className="mt-1 text-sm text-slate-700">{b.property}</p>}
      {b.note && <p className="mt-1 text-sm text-slate-600">{b.note}</p>}
      {who && <p className="mt-1 text-sm text-slate-500">With {who}</p>}

      {when !== null ? (
        <form className="mt-4 flex flex-wrap gap-2" onSubmit={(e) => {
          e.preventDefault()
          const [day, t] = when.split('T')
          if (!day || !t) return
          const [h, m] = t.split(':').map(Number)
          void send(`/opportunities/${b.id}`, 'PATCH', { viewingAt: fromBeirut(day, h * 60 + m).toISOString() })
        }}>
          <input type="datetime-local" autoFocus value={when} onChange={(e) => setWhen(e.target.value)} aria-label="New date and time, Beirut time" className="min-h-11 flex-1 rounded-lg border border-slate-300 px-3 text-base sm:text-sm" />
          <button type="submit" disabled={busy || !when} className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white disabled:opacity-40">Save</button>
        </form>
      ) : (
        <div className="mt-4 grid grid-cols-2 gap-2">
          <button type="button" className={btn} onClick={onOpenClient}><ExternalLink className="h-4 w-4" /> Open client</button>
          <Link className={btn} href={`/admin/inbox?lead=${b.leadId}`}><MessagesSquare className="h-4 w-4" /> Open chat</Link>
          <WhatsAppLink phone={b.phone} name={b.name} className={cn(btn, 'col-span-2')}>Open in WhatsApp</WhatsAppLink>
          <button type="button" className={btn} disabled={busy} onClick={() => (b.kind === 'CALL' ? onMoveCall() : setWhen(`${start.day}T${clock(b.start)}`))}>Move</button>
          <button type="button" className={cn(btn, 'text-red-700')} disabled={busy} onClick={cancel}>Cancel {word.toLowerCase()}</button>
        </div>
      )}
    </Sheet>
  )
}
