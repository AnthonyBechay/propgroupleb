'use client'

import { useEffect, useMemo, useState } from 'react'
import { Briefcase, Calendar, Check, ChevronDown, Flag, Loader2, MessagesSquare, Pencil, Plus } from 'lucide-react'
import { countryFlag } from '@/lib/market'
import { cn } from '@/lib/utils'
import { AssigneePicker, useTeam, type TeamMember } from './Assignees'
import { DealMoveMenu, type DealAction } from './DealMenus'
import { WhatsAppLink } from './WhatsAppLink'
import {
  type CommissionRates, type Deal, type LeadMarket, type OpportunityStage,
  BOARD_DEAL_COLUMNS, dealColumnOf, dealCommission, isLiveDeal, stageLabel,
} from './types'

/**
 * Tracking deals. One line per deal, answering three questions in the same
 * order every time: where does it stand, what happens next, and by when.
 *
 * It replaced a board of columns with tiles, a funnel and filters on top. That
 * showed which stage a deal was in and left out the part that moves it: the
 * next step. So the list is ordered by that. What is late or due is first,
 * then deals nobody has planned anything for, then what is coming up.
 */

const DAY = 86_400_000
/** A deal with no plan and no change for this long is said so. */
const IDLE_DAYS = 14

type Section = 'NOW' | 'UNPLANNED' | 'NEXT' | 'CLOSED'

const SECTIONS: Array<{ key: Section; title: string; hint: string; dot: string }> = [
  { key: 'NOW', title: 'Needs you now', hint: 'Due today, late, or waiting for you to say how it went', dot: 'bg-red-500' },
  { key: 'UNPLANNED', title: 'No next step', hint: 'Decide what happens next, so the deal does not go cold', dot: 'bg-amber-500' },
  { key: 'NEXT', title: 'Coming up', hint: 'Planned, soonest first', dot: 'bg-emerald-500' },
  { key: 'CLOSED', title: 'Closed in the last 3 months', hint: '', dot: 'bg-slate-400' },
]

const time = (iso?: string | null) => (iso ? new Date(iso).getTime() : 0)
const endOfToday = () => new Date().setHours(23, 59, 59, 999)

/** When this deal next needs somebody: its meeting while one is booked, else its next step. */
function dueAt(d: Deal): number | null {
  const dates = [d.stage === 'VIEWING_BOOKED' ? d.viewingAt : null, d.nextStepAt].filter(Boolean).map(time)
  return dates.length ? Math.min(...dates) : null
}

export function dealSection(d: Deal): Section {
  if (!isLiveDeal(d)) return 'CLOSED'
  if (d.stage === 'VIEWING_BOOKED' && !d.viewingAt) return 'NOW'
  const due = dueAt(d)
  if (due !== null) return due <= endOfToday() ? 'NOW' : 'NEXT'
  return d.nextStep ? 'NEXT' : 'UNPLANNED'
}

const meetingWord = (d: Deal) => ((d.lead.market ?? d.subject?.country) === 'LEBANON' ? 'Viewing' : 'Meeting')

function dayLabel(iso: string, withTime = false): string {
  const at = new Date(iso)
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / DAY)
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days === -1 ? 'Yesterday'
    : at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  return withTime ? `${day}, ${at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : day
}

export interface DealPatch { nextStep?: string | null; nextStepAt?: string | null; viewingAt?: string | null }

interface Props {
  deals: Deal[]
  market: 'all' | LeadMarket
  search: string
  canSeeMoney: boolean
  rates?: CommissionRates | null
  busyId: string | null
  focusLeadId?: string | null
  onPatch: (deal: Deal, patch: DealPatch) => void
  onMove: (dealId: string, stage: OpportunityStage) => void
  onAction: (deal: Deal, action: DealAction) => void
  onOpenClient: (leadId: string) => void
  onOpenChat: (leadId: string) => void
  onSetCommission: (dealId: string, usd: number) => void
  onAssigned: () => void
  onNewDeal: () => void
}

export function DealTracker(p: Props) {
  const team = useTeam()
  const [stage, setStage] = useState<string | null>(null)
  const [who, setWho] = useState('all')
  const [closedOpen, setClosedOpen] = useState(false)

  const all = useMemo(() => p.deals.filter((d) => BOARD_DEAL_COLUMNS.some((c) => c.stages.includes(d.stage))), [p.deals])
  const matching = useMemo(() => {
    const needle = p.search.trim().toLowerCase()
    return all.filter((d) =>
      (who === 'all' || (who === 'none' ? !d.lead.assignees?.length : d.lead.assignees?.includes(who))) &&
      (!needle || [d.lead.name, d.lead.phone, d.lead.whatsapp, d.lead.email, d.subject?.title, d.subject?.ref, d.subject?.subtitle, d.nextStep]
        .some((v) => v?.toLowerCase().includes(needle)))
    )
  }, [all, p.search, who])

  const live = matching.filter(isLiveDeal)
  const shown = stage ? matching.filter((d) => dealColumnOf(d) === stage) : matching
  const bySection = useMemo(() => {
    const map = new Map<Section, Deal[]>(SECTIONS.map((s) => [s.key, []]))
    for (const d of shown) map.get(dealSection(d))!.push(d)
    const due = (d: Deal) => dueAt(d) ?? (d.viewingAt ? 0 : Infinity)
    map.get('NOW')!.sort((a, b) => due(a) - due(b))
    map.get('NEXT')!.sort((a, b) => due(a) - due(b))
    // The one untouched longest is the one going cold.
    map.get('UNPLANNED')!.sort((a, b) => time(a.updatedAt) - time(b.updatedAt))
    map.get('CLOSED')!.sort((a, b) => time(b.closedAt) - time(a.closedAt))
    return map
  }, [shown])

  // Arriving from a chat: bring that client's deal into view.
  const { focusLeadId } = p
  const focusSection = focusLeadId ? all.find((d) => d.lead.id === focusLeadId) : undefined
  const focusClosed = focusSection ? !isLiveDeal(focusSection) : false
  useEffect(() => {
    if (!focusLeadId || !focusSection) return
    if (focusClosed) setClosedOpen(true)
    const t = setTimeout(() => document.querySelector(`[data-lead="${focusLeadId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150)
    return () => clearTimeout(t)
    // Once per arrival: the list refreshes every minute and must not scroll again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusLeadId, Boolean(focusSection)])

  const worth = p.canSeeMoney ? live.reduce((n, d) => n + (dealCommission(d, p.rates)?.usd ?? 0), 0) : 0
  const now = live.filter((d) => dealSection(d) === 'NOW').length

  if (all.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-14 text-center">
        <Briefcase className="mx-auto h-10 w-10 text-slate-300" />
        <p className="mt-3 text-sm font-semibold text-slate-800">No deals yet</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500">A deal is one client and one property, from the first viewing or meeting until it closes.</p>
        <button type="button" onClick={p.onNewDeal} className="mt-4 inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800">
          <Plus className="h-4 w-4" /> New deal
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        <strong className="text-slate-900">{live.length}</strong> open {live.length === 1 ? 'deal' : 'deals'}
        {now > 0 && <>, <strong className="text-red-700">{now}</strong> {now === 1 ? 'needs' : 'need'} you now</>}
        {worth > 0 && <>. About <strong className="text-slate-900">${Math.round(worth).toLocaleString()}</strong> in commission if they all close</>}.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <div className="-mx-1 flex min-w-0 flex-1 gap-1.5 overflow-x-auto px-1 py-0.5" role="group" aria-label="Stage">
          {[{ key: null as string | null, label: 'All stages', n: live.length }, ...BOARD_DEAL_COLUMNS.filter((c) => c.key !== 'WON').map((c) => ({
            key: c.key as string | null, label: c.label, n: live.filter((d) => dealColumnOf(d) === c.key).length,
          }))].map((t) => (
            <button key={t.label} type="button" aria-pressed={stage === t.key} onClick={() => setStage(t.key)}
              className={cn('inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium',
                stage === t.key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50')}>
              {t.label} <span className={stage === t.key ? 'text-white/70' : 'text-slate-400'}>{t.n}</span>
            </button>
          ))}
        </div>
        {team.length > 1 && (
          <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="Whose deals" className="min-h-10 rounded-lg border border-slate-200 bg-white px-3 text-base text-slate-700 sm:text-sm">
            <option value="all">Everyone&apos;s deals</option>
            {team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            <option value="none">Nobody assigned</option>
          </select>
        )}
      </div>

      {shown.length === 0 && (
        <p className="rounded-xl border border-dashed border-slate-200 bg-white py-12 text-center text-sm text-slate-500">No deal matches.</p>
      )}

      {SECTIONS.map((s) => {
        const rows = bySection.get(s.key)!
        if (!rows.length) return null
        const closed = s.key === 'CLOSED'
        const folded = closed && !closedOpen && !p.search.trim()
        return (
          <section key={s.key} className="rounded-xl border border-slate-200 bg-white">
            <header className={cn('flex items-center gap-2 px-4 py-2.5', !folded && 'border-b border-slate-100')}>
              <span className={cn('h-2.5 w-2.5 shrink-0 rounded-full', s.dot)} />
              <h2 className="text-sm font-semibold text-slate-900">{s.title}</h2>
              <span className="text-sm text-slate-400">{rows.length}</span>
              <span className="ml-1 truncate text-xs text-slate-500 max-sm:hidden">{s.hint}</span>
              {closed && (
                <button type="button" onClick={() => setClosedOpen((v) => !v)} aria-expanded={!folded} className="ml-auto inline-flex min-h-9 items-center gap-1 px-2 text-sm text-slate-600 hover:text-slate-900">
                  {folded ? 'Show' : 'Hide'} <ChevronDown className={cn('h-4 w-4 transition-transform', !folded && 'rotate-180')} />
                </button>
              )}
            </header>
            {!folded && (
              <ul className="divide-y divide-slate-100">
                {rows.map((d) => <DealRow key={d.id} deal={d} team={team} {...p} />)}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

function DealRow({ deal: d, team, ...p }: Props & { deal: Deal; team: TeamMember[] }) {
  const busy = p.busyId === d.id
  const money = p.canSeeMoney ? dealCommission(d, p.rates) : null
  return (
    <li
      data-lead={d.lead.id}
      className={cn('grid gap-x-5 gap-y-3 px-4 py-3.5 lg:grid-cols-[minmax(0,1.2fr)_11rem_minmax(0,1.3fr)_auto] lg:items-center',
        d.lead.id === p.focusLeadId ? 'bg-amber-50' : d.lead.flaggedAt && 'bg-red-50/60', busy && 'pointer-events-none opacity-50')}
    >
      {/* Who, and which property. */}
      <div className="min-w-0">
        <button type="button" onClick={() => p.onOpenClient(d.lead.id)} className="block max-w-full truncate text-left text-sm font-semibold text-slate-900 hover:underline">{d.lead.name}</button>
        <p className="mt-0.5 truncate text-sm text-slate-600" title={d.subject?.title}>
          {d.subject?.country && <span className="mr-1 text-xs">{countryFlag(d.subject.country)}</span>}
          {d.subject?.title ?? 'Property'}
          {d.subject?.ref && <span className="ml-1.5 text-xs text-slate-400">{d.subject.ref}</span>}
        </p>
        {d.lead.flaggedAt && (
          <p className="mt-1 flex items-start gap-1 text-xs font-medium text-red-700"><Flag className="mt-0.5 h-3 w-3 shrink-0" />{d.lead.flagNote || 'Flagged for the team'}</p>
        )}
      </div>

      <Progress deal={d} />

      <NextStep deal={d} {...p} />

      <div className="flex items-center gap-1 lg:justify-end">
        {p.canSeeMoney && <Commission deal={d} money={money} onSave={p.onSetCommission} />}
        <span className="flex-1 lg:hidden" />
        <AssigneePicker leadId={d.lead.id} value={d.lead.assignees ?? []} team={team} onChanged={p.onAssigned} size={22} />
        {d.chat && (
          <button type="button" onClick={() => p.onOpenChat(d.lead.id)} title="Open the chat here"
            aria-label={d.chat.unread ? `${d.chat.unread} unread messages from ${d.lead.name}` : `Open the chat with ${d.lead.name}`}
            className={cn('inline-flex h-9 min-w-9 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-semibold',
              d.chat.unread ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:bg-slate-100 hover:text-slate-900')}>
            <MessagesSquare className="h-4 w-4" />{d.chat.unread > 0 && d.chat.unread}
          </button>
        )}
        <WhatsAppLink phone={d.lead.whatsapp || d.lead.phone} name={d.lead.name} />
        {busy ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : (
          <DealMoveMenu deal={d} onPick={(a) => p.onAction(d, a)}
            buttonClassName="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50" />
        )}
      </div>
    </li>
  )
}

/** Five steps, the ones behind it filled, and the current one in words. */
function Progress({ deal: d }: { deal: Deal }) {
  const at = BOARD_DEAL_COLUMNS.findIndex((c) => c.key === dealColumnOf(d))
  const label = stageLabel(d.stage, d.lead.market ?? d.subject?.country)
  return (
    <div role="img" aria-label={`Step ${at + 1} of ${BOARD_DEAL_COLUMNS.length}: ${label}`}>
      <div className="flex gap-1">
        {BOARD_DEAL_COLUMNS.map((c, i) => <span key={c.key} className={cn('h-1.5 flex-1 rounded-full', i <= at ? 'bg-slate-800' : 'bg-slate-200')} />)}
      </div>
      <p className="mt-1.5 text-xs font-medium text-slate-700">{label}</p>
    </div>
  )
}

const QUICK_DATES: Array<[string, number]> = [['Today', 0], ['Tomorrow', 1], ['In 3 days', 3], ['In a week', 7]]
const inputDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const inDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return inputDate(d) }
const smallBtn = 'inline-flex min-h-9 items-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50'

function NextStep({ deal: d, onPatch, onMove, onAction, onOpenClient, canSeeMoney }: Props & { deal: Deal }) {
  const [editing, setEditing] = useState<'step' | 'meeting' | null>(null)
  const booked = d.stage === 'VIEWING_BOOKED'
  const word = meetingWord(d)

  if (editing === 'step') {
    return <StepForm deal={d} onCancel={() => setEditing(null)} onSave={(patch) => { setEditing(null); onPatch(d, patch) }} />
  }
  if (editing === 'meeting') {
    return (
      <MeetingForm initial={d.viewingAt} label={word} onCancel={() => setEditing(null)}
        onSave={(viewingAt) => { setEditing(null); onPatch(d, { viewingAt }) }} />
    )
  }

  if (d.stage === 'WON') {
    return canSeeMoney && d.commissionUsd == null
      ? <p className="text-sm text-amber-800">Closed. The commission is not recorded yet.</p>
      : <p className="text-sm text-slate-500">Closed{d.closedAt ? ` ${new Date(d.closedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : ''}</p>
  }

  // It happened: the one thing worth knowing is how it went.
  if (booked && d.viewingAt && time(d.viewingAt) < Date.now()) {
    return (
      <div>
        <p className="text-sm font-medium text-slate-900">How did the {word.toLowerCase()} go? <span className="font-normal text-slate-500">{dayLabel(d.viewingAt, true)}</span></p>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button type="button" className={smallBtn} onClick={() => onMove(d.id, 'INTERESTED')}>They want it</button>
          <button type="button" className={smallBtn} onClick={() => onMove(d.id, 'VIEWED')}>Still thinking</button>
          <button type="button" className={smallBtn} onClick={() => onAction(d, 'REJECTED')}>Not for them</button>
          <button type="button" className={smallBtn} onClick={() => setEditing('meeting')}>New date</button>
        </div>
      </div>
    )
  }

  const late = d.nextStepAt && time(d.nextStepAt) < new Date().setHours(0, 0, 0, 0)
  const idle = Math.floor((Date.now() - time(d.updatedAt)) / DAY)
  return (
    <div className="min-w-0 space-y-1">
      {booked && (
        d.viewingAt ? (
          <p className="flex items-center gap-1.5 text-sm text-slate-900">
            <Calendar className="h-4 w-4 shrink-0 text-violet-600" />{word} <strong className="font-semibold">{dayLabel(d.viewingAt, true)}</strong>
            <button type="button" onClick={() => setEditing('meeting')} aria-label={`Change the ${word.toLowerCase()} date`} className="inline-flex h-9 w-9 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"><Pencil className="h-3.5 w-3.5" /></button>
          </p>
        ) : (
          <button type="button" onClick={() => setEditing('meeting')} className="inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-red-700 hover:underline">
            <Calendar className="h-4 w-4" /> Set the {word.toLowerCase()} date
          </button>
        )
      )}
      {d.nextStep ? (
        <div className="flex items-start gap-2">
          <button type="button" onClick={() => onPatch(d, { nextStep: null, nextStepAt: null })} title="Done" aria-label={`Mark done: ${d.nextStep}`}
            className="group -m-1.5 inline-flex shrink-0 p-1.5">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border-2 border-slate-300 text-transparent group-hover:border-emerald-600 group-hover:bg-emerald-600 group-hover:text-white"><Check className="h-3 w-3" /></span>
          </button>
          <button type="button" onClick={() => setEditing('step')} title="Change" className="min-w-0 text-left text-sm text-slate-900 hover:underline">
            {d.nextStep}
            {d.nextStepAt && <span className={cn('ml-1.5 whitespace-nowrap text-xs', late ? 'font-semibold text-red-700' : 'text-slate-500')}>{late ? `Late, was ${dayLabel(d.nextStepAt)}` : dayLabel(d.nextStepAt)}</span>}
          </button>
        </div>
      ) : !booked && (
        <button type="button" onClick={() => setEditing('step')} className="inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-slate-700 hover:underline">
          <Plus className="h-4 w-4" /> What happens next?
          {idle >= IDLE_DAYS && <span className="font-normal text-amber-700">Nothing for {idle} days</span>}
        </button>
      )}
      {d.stage === 'RESERVED' && !d.soldPrice && (
        <button type="button" onClick={() => onOpenClient(d.lead.id)} className="block text-xs text-amber-800 hover:underline">The agreed price is not recorded</button>
      )}
    </div>
  )
}

function StepForm({ deal: d, onSave, onCancel }: { deal: Deal; onSave: (patch: DealPatch) => void; onCancel: () => void }) {
  const [text, setText] = useState(d.nextStep ?? '')
  const [date, setDate] = useState(d.nextStepAt ? inputDate(new Date(d.nextStepAt)) : inDays(1))
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (!text.trim()) return
        // Due by the end of the working day, in the office's own time.
        onSave({ nextStep: text.trim(), nextStepAt: date ? new Date(`${date}T18:00`).toISOString() : null })
      }}
      onKeyDown={(e) => { if (e.key === 'Escape') onCancel() }}
    >
      <input autoFocus value={text} onChange={(e) => setText(e.target.value)} maxLength={200} aria-label="What happens next" placeholder="e.g. Send the contract, call about the price"
        className="min-h-11 w-full rounded-lg border border-slate-300 px-3 text-base focus:outline-none focus:ring-2 focus:ring-slate-900/15 sm:text-sm" />
      <div className="flex flex-wrap items-center gap-1.5">
        {QUICK_DATES.map(([label, n]) => (
          <button key={label} type="button" aria-pressed={date === inDays(n)} onClick={() => setDate(inDays(n))}
            className={cn(smallBtn, date === inDays(n) && 'border-slate-900 bg-slate-900 text-white hover:bg-slate-900')}>{label}</button>
        ))}
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="By when" className="min-h-9 rounded-lg border border-slate-200 px-2 text-sm text-slate-700" />
      </div>
      <div className="flex gap-1.5">
        <button type="submit" disabled={!text.trim()} className="min-h-9 rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white disabled:opacity-40">Save</button>
        <button type="button" onClick={onCancel} className="min-h-9 px-2.5 text-sm text-slate-600">Cancel</button>
      </div>
    </form>
  )
}

function MeetingForm({ initial, label, onSave, onCancel }: { initial: string | null; label: string; onSave: (iso: string) => void; onCancel: () => void }) {
  const [when, setWhen] = useState(() => {
    const at = initial && time(initial) > Date.now() ? new Date(initial) : new Date(new Date(Date.now() + DAY).setHours(15, 0, 0, 0))
    return `${inputDate(at)}T${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  })
  return (
    <form className="flex flex-wrap items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); if (when) onSave(new Date(when).toISOString()) }}>
      <input autoFocus type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label={`${label} date and time`}
        className="min-h-11 rounded-lg border border-slate-300 px-2.5 text-base sm:text-sm" />
      <button type="submit" disabled={!when} className="min-h-9 rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white disabled:opacity-40">Save</button>
      <button type="button" onClick={onCancel} className="min-h-9 px-2.5 text-sm text-slate-600">Cancel</button>
    </form>
  )
}

function Commission({ deal: d, money, onSave }: { deal: Deal; money: { usd: number; forecast: boolean } | null; onSave: (dealId: string, usd: number) => void }) {
  const [value, setValue] = useState<string | null>(null)
  if (value === null) {
    return (
      <button type="button" onClick={() => setValue(d.commissionUsd?.toString() ?? '')}
        title={money?.forecast ? 'Estimated from the asking price. Click to enter the real commission' : 'Commission. Click to change'}
        className={cn('min-h-9 whitespace-nowrap rounded-md px-2 text-sm tabular-nums hover:bg-slate-100', money && !money.forecast ? 'font-semibold text-emerald-700' : 'text-slate-500')}>
        {money ? `${money.forecast ? '~' : ''}$${Math.round(money.usd).toLocaleString()}` : 'Commission'}
      </button>
    )
  }
  const save = () => {
    const n = parseFloat(value.replace(/[, $]/g, ''))
    setValue(null)
    if (Number.isFinite(n) && n >= 0 && n !== d.commissionUsd) onSave(d.id, n)
  }
  return (
    <input autoFocus value={value} inputMode="decimal" aria-label="Commission in US dollars" placeholder="USD"
      onChange={(e) => setValue(e.target.value)} onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setValue(null) }}
      className="min-h-9 w-24 rounded-md border border-slate-300 px-2 text-sm" />
  )
}
