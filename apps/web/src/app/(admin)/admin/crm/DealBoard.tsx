'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Phone, MessageCircle, Calendar, AlertCircle, Handshake, TrendingUp, Loader2, Check, Plus,
  MessagesSquare, Flag, LayoutGrid, List, ArrowUpDown, ChevronUp, ChevronDown, Briefcase, Users, X, Inbox,
} from 'lucide-react'
import {
  type Deal, type OpportunityStage, type LeadMarket, type PipelineClient, type CommissionRates, type DealColumn,
  BOARD_DEAL_COLUMNS, dealColumnOf, stageLabel, dealCommission, dealAlert, isLiveDeal, TYPE_LABELS,
} from './types'
import { countryFlag } from '@/lib/market'
import { cn } from '@/lib/utils'
import { AssigneePicker, Bubble, useTeam, type TeamMember } from './Assignees'
import { DealMoveMenu, type ClientMove, type DealAction } from './DealMenus'

export type { ClientMove } from './DealMenus'

/** Board (columns) or list (one sortable table). */
export type DealView = 'board' | 'list'
/** How the cards in a column, or the rows of the list, are ordered. */
export type DealSort = 'activity' | 'date' | 'value' | 'stale' | 'name' | 'stage'

const SORTS: Array<{ key: DealSort; label: string }> = [
  { key: 'activity', label: 'Recently updated' },
  { key: 'date', label: 'Next viewing first' },
  { key: 'stale', label: 'Waiting longest' },
  { key: 'value', label: 'Highest value' },
  { key: 'name', label: 'Client A–Z' },
]

const VIEW_KEY = 'crm-deals-view'
const SORT_KEY = 'crm-deals-sort'

/** Read a remembered choice. Private windows and blocked storage just fall back. */
function remembered<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = window.localStorage.getItem(key) as T | null
    return v && allowed.includes(v) ? v : fallback
  } catch {
    return fallback
  }
}
function remember(key: string, value: string) {
  try { window.localStorage.setItem(key, value) } catch { /* not remembered, still works */ }
}

/**
 * The pipeline, as deals.
 *
 * One card per opportunity, columns keyed on its stage. A client with three
 * deals appears three times on purpose: the client is a person you know; a deal
 * is a thing that is or isn't happening, and only the second belongs in a
 * pipeline. People before a deal are worked in Sort (/admin/crm/sort).
 *
 * The page opens on the numbers that answer "where is the business": what is
 * live, what it is worth, what is booked this week, and what is going wrong.
 * Each of those is also a filter. The stage strip under them is the funnel,
 * and the deals can be read as columns (drag to move) or as one sortable list.
 */
export function DealBoard({
  deals, canSeeMoney, busyId, onMove, onOpenClient, onSetCommission, onNewDeal, onRemoveDeal,
  search, clientsWithNoDeal, onOpenChat, clients, onBook, focusLeadId, market, onAssigned, rates,
}: {
  /** The market picked in the toolbar. */
  market: 'all' | LeadMarket
  /** Somebody changed who looks after a client. */
  onAssigned: () => void
  /** Highlight and scroll to this client's cards (arriving from the Inbox). */
  focusLeadId?: string | null
  /** People before a deal — only counted here, to say where they are. */
  clients: PipelineClient[]
  /** Client-level moves from a deal card: flag, unflag, not interested. */
  onBook: (leadId: string, to: ClientMove) => void
  onOpenChat: (leadId: string) => void
  deals: Deal[]
  canSeeMoney: boolean
  busyId: string | null
  onMove: (dealId: string, stage: OpportunityStage) => void
  onOpenClient: (leadId: string) => void
  onSetCommission: (dealId: string, usd: number) => void
  /** Start a deal: pick the client, then the property. */
  onNewDeal: () => void
  /** Drop this one deal. Never touches the client. */
  onRemoveDeal: (deal: Deal) => void
  /** The page's single search box — the board doesn't own one. */
  search: string
  /** Clients with no deal at all — invisible on a board made of deals. */
  clientsWithNoDeal: number
  /** Settings → Commission, so estimates follow the office's own rates. */
  rates?: CommissionRates | null
}) {
  const [onlyAlerts, setOnlyAlerts] = useState(false)
  const [onlyFlagged, setOnlyFlagged] = useState(false)
  const [onlyThisWeek, setOnlyThisWeek] = useState(false)
  const [stageFilter, setStageFilter] = useState<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [view, setViewState] = useState<DealView>('board')
  const [sort, setSortState] = useState<DealSort>('activity')
  const [sortDesc, setSortDesc] = useState(true)
  useEffect(() => {
    setViewState(remembered(VIEW_KEY, ['board', 'list'] as const, 'board'))
    setSortState(remembered(SORT_KEY, ['activity', 'date', 'value', 'stale', 'name', 'stage'] as const, 'activity'))
  }, [])
  const setView = (v: DealView) => { setViewState(v); remember(VIEW_KEY, v) }
  const setSort = (s: DealSort) => {
    // Picking the same column again in the list flips its direction.
    if (s === sort) { setSortDesc((d) => !d); return }
    setSortState(s); setSortDesc(true); remember(SORT_KEY, s)
  }

  // Below `lg` the board shows one column at a time. Seven 264px columns in a
  // horizontal scroller is a kanban on paper and a swipe-hunt in practice.
  const [mobileColumn, setMobileColumn] = useState<string>(BOARD_DEAL_COLUMNS[0].key)
  const team = useTeam()
  // Whose clients to show. Everyone by default: three people in one room need
  // to see the whole board; this is for "what is on my plate" at a glance.
  const [who, setWho] = useState<string>('all')
  const mine = (ids?: string[]) => who === 'all' || (who === 'none' ? !(ids?.length) : Boolean(ids?.includes(who)))

  // Keyboard: B / L switch the view. Never while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'b') setView('board')
      else if (e.key === 'l') setView('list')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const onBoard = useMemo(() => deals.filter((d) => BOARD_DEAL_COLUMNS.some((c) => c.stages.includes(d.stage))), [deals])
  const money = (d: Deal) => (canSeeMoney ? dealCommission(d, rates) : null)

  // Everything but the stage: the funnel counts what the other filters leave.
  const narrowed = useMemo(() => {
    const needle = search.trim().toLowerCase()
    let out = onBoard
    if (needle) {
      out = out.filter((d) =>
        [d.lead.name, d.lead.phone, d.lead.whatsapp, d.lead.email, d.subject?.title, d.subject?.ref, d.subject?.subtitle]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(needle))
      )
    }
    if (onlyAlerts) out = out.filter((d) => dealAlert(d) !== null)
    if (onlyFlagged) out = out.filter((d) => d.lead.flaggedAt)
    if (onlyThisWeek) out = out.filter(isThisWeek)
    return out.filter((d) => mine(d.lead.assignees))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onBoard, search, onlyAlerts, onlyFlagged, onlyThisWeek, who])

  const filtered = useMemo(
    () => sortDeals(stageFilter ? narrowed.filter((d) => dealColumnOf(d) === stageFilter) : narrowed, sort, sortDesc, (d) => money(d)?.usd ?? 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [narrowed, stageFilter, sort, sortDesc, canSeeMoney, rates],
  )

  // Arriving from the Inbox: open the column they are in and bring the card into view.
  useEffect(() => {
    if (!focusLeadId) return
    const deal = onBoard.find((d) => d.lead.id === focusLeadId)
    if (!deal) return
    setMobileColumn(dealColumnOf(deal))
    const t = setTimeout(() => {
      document.querySelector(`[data-lead="${focusLeadId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' })
    }, 150)
    return () => clearTimeout(t)
  }, [focusLeadId, onBoard])

  // Phone: never open on an empty column when another has deals in it. Only the
  // deals list moves this, so a column the user picked by hand stays picked.
  useEffect(() => {
    if (focusLeadId) return
    setMobileColumn((current) => {
      if (filtered.some((d) => dealColumnOf(d) === current)) return current
      return BOARD_DEAL_COLUMNS.find((c) => filtered.some((d) => dealColumnOf(d) === c.key))?.key ?? current
    })
  }, [filtered, focusLeadId])

  const stats = useMemo(() => {
    const live = onBoard.filter((d) => isLiveDeal(d) && mine(d.lead.assignees))
    const won = onBoard.filter((d) => d.stage === 'WON' && mine(d.lead.assignees))
    const sum = (rows: Deal[]) => rows.reduce((t, d) => t + (money(d)?.usd ?? 0), 0)
    const estimated = live.some((d) => money(d)?.forecast)
    return {
      live: live.length,
      liveClients: new Set(live.map((d) => d.lead.id)).size,
      inPlay: sum(live),
      estimated,
      thisWeek: onBoard.filter((d) => isThisWeek(d) && mine(d.lead.assignees)).length,
      alerts: onBoard.filter((d) => dealAlert(d) !== null && mine(d.lead.assignees)).length,
      flagged: new Set(onBoard.filter((d) => d.lead.flaggedAt).map((d) => d.lead.id)).size,
      won: won.length,
      earned: sum(won),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onBoard, who, canSeeMoney, rates])

  const toAnswer = clients.filter((c) => c.bucket === 'TO_ANSWER').length
  const anyFilter = onlyAlerts || onlyFlagged || onlyThisWeek || stageFilter !== null || who !== 'all' || search.trim() !== ''
  const clearFilters = () => { setOnlyAlerts(false); setOnlyFlagged(false); setOnlyThisWeek(false); setStageFilter(null); setWho('all') }

  const pickStage = (key: string) => {
    setMobileColumn(key)
    if (view === 'list') { setStageFilter((s) => (s === key ? null : key)); return }
    // On the board every column is already on screen: bring the one picked into view.
    document.querySelector(`[data-column="${key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
  }

  const cardProps = (d: Deal) => ({
    deal: d,
    team,
    onAssigned,
    focused: d.lead.id === focusLeadId,
    canSeeMoney,
    money: money(d),
    busy: busyId === d.id,
    onOpenClient,
    onOpenChat,
    onSetCommission,
    onAction: (deal: Deal, action: DealAction) => {
      if (action === 'DELETE') onRemoveDeal(deal)
      else if (action === 'CLIENT_LOST') onBook(deal.lead.id, 'LOST')
      else if (action === 'FLAG' || action === 'UNFLAG') onBook(deal.lead.id, action)
      else onMove(deal.id, action)
    },
  })

  return (
    <div className="space-y-3">
      {/* What the business looks like right now. Each tile that can narrow the
          board does so; tapping it again lets go. */}
      {/* On a phone the tiles are one row to swipe, so the deals still start on the first screen. */}
      <div className={cn('-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 lg:mx-0 lg:grid lg:gap-2.5 lg:overflow-visible lg:px-0 lg:pb-0 [&>*]:max-lg:w-[9.5rem] [&>*]:max-lg:shrink-0', canSeeMoney ? 'lg:grid-cols-5' : 'lg:grid-cols-4')}>
        <Kpi
          icon={<Briefcase className="h-4 w-4" />}
          label="Live deals"
          value={stats.live.toLocaleString()}
          hint={`${stats.liveClients} ${stats.liveClients === 1 ? 'client' : 'clients'}`}
        />
        {canSeeMoney && (
          <Kpi
            icon={<TrendingUp className="h-4 w-4" />}
            label="Commission in play"
            value={usdShort(stats.inPlay)}
            hint={stats.estimated ? 'Estimated from asking prices' : 'If every live deal lands'}
          />
        )}
        <Kpi
          icon={<Calendar className="h-4 w-4" />}
          label="Booked this week"
          value={stats.thisWeek.toLocaleString()}
          hint="Viewings and meetings, next 7 days"
          active={onlyThisWeek}
          onClick={stats.thisWeek > 0 || onlyThisWeek ? () => setOnlyThisWeek((v) => !v) : undefined}
        />
        <Kpi
          icon={<AlertCircle className="h-4 w-4" />}
          label="Needs attention"
          value={stats.alerts.toLocaleString()}
          hint="No date, no feedback, or gone idle"
          tone={stats.alerts > 0 ? 'amber' : undefined}
          active={onlyAlerts}
          onClick={stats.alerts > 0 || onlyAlerts ? () => setOnlyAlerts((v) => !v) : undefined}
        />
        <Kpi
          icon={<Handshake className="h-4 w-4" />}
          label="Closed · 3 months"
          value={canSeeMoney && stats.earned > 0 ? usdShort(stats.earned) : stats.won.toLocaleString()}
          hint={canSeeMoney && stats.earned > 0 ? `${stats.won} ${stats.won === 1 ? 'deal' : 'deals'}` : stats.won === 1 ? 'deal' : 'deals'}
          tone={stats.won > 0 ? 'emerald' : undefined}
        />
      </div>

      {/* Filters and the way to look at it. One row on a computer. */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-2">
        <Link
          href="/admin/crm/sort"
          className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-sm font-medium text-slate-700 hover:bg-slate-50 sm:min-h-9"
          title="People before a deal: who to answer, who to ping"
        >
          <Users className="h-4 w-4 text-slate-500" />
          Sort people
          {toAnswer > 0 && (
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-xs font-semibold text-white">{toAnswer}</span>
          )}
        </Link>

        <FilterChip active={onlyFlagged} onClick={() => setOnlyFlagged((v) => !v)} disabled={stats.flagged === 0 && !onlyFlagged} tone="red">
          <Flag className="h-4 w-4" /> Flagged{stats.flagged > 0 && <span className="opacity-70">{stats.flagged}</span>}
        </FilterChip>

        {team.length > 1 && (
          <div className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-slate-200 bg-white p-0.5 [&>*]:shrink-0" role="group" aria-label="Whose clients">
            <button
              type="button"
              aria-pressed={who === 'all'}
              onClick={() => setWho('all')}
              className={cn('h-9 rounded-md px-2.5 text-sm font-medium sm:h-8', who === 'all' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50')}
            >
              Everyone
            </button>
            {team.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={who === t.id}
                title={`${t.name}'s clients`}
                onClick={() => setWho(who === t.id ? 'all' : t.id)}
                className={cn('inline-flex h-9 items-center gap-1.5 rounded-md px-1.5 text-sm font-medium sm:h-8', who === t.id ? 'bg-slate-100 text-slate-900 ring-1 ring-slate-300' : 'text-slate-600 hover:bg-slate-50')}
              >
                <Bubble member={t} team={team} size={20} />
                <span className="max-w-20 truncate pr-1">{t.name.split(' ')[0]}</span>
              </button>
            ))}
            <button
              type="button"
              aria-pressed={who === 'none'}
              onClick={() => setWho(who === 'none' ? 'all' : 'none')}
              className={cn('h-9 rounded-md px-2.5 text-sm font-medium sm:h-8', who === 'none' ? 'bg-amber-500 text-white' : 'text-slate-600 hover:bg-slate-50')}
            >
              Nobody
            </button>
          </div>
        )}

        {anyFilter && (
          <button type="button" onClick={clearFilters} className="inline-flex min-h-10 items-center gap-1 rounded-lg px-2.5 text-sm text-slate-500 hover:bg-slate-50 hover:text-slate-800 sm:min-h-9">
            <X className="h-3.5 w-3.5" /> Clear filters
          </button>
        )}

        <div className="flex-1 max-sm:hidden" />

        <label className="inline-flex items-center gap-1.5 text-sm text-slate-500 max-sm:order-last max-sm:flex-1">
          <ArrowUpDown className="h-4 w-4" aria-hidden />
          <span className="sr-only">Order</span>
          <select
            value={sort === 'stage' ? 'activity' : sort}
            onChange={(e) => { setSortState(e.target.value as DealSort); setSortDesc(true); remember(SORT_KEY, e.target.value) }}
            className="min-h-10 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/10 max-sm:w-full sm:min-h-9"
          >
            {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </label>

        <div className="inline-flex rounded-lg bg-slate-100 p-0.5 max-sm:order-last" role="group" aria-label="View">
          {([['board', LayoutGrid, 'Board'], ['list', List, 'List']] as const).map(([v, Icon, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              title={`${label} (${v === 'board' ? 'B' : 'L'})`}
              className={cn('inline-flex h-9 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium transition-colors sm:h-8',
                view === v ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-900')}
            >
              <Icon className="h-4 w-4" /><span className="max-sm:sr-only">{label}</span>
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={onNewDeal}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white hover:bg-slate-800 sm:min-h-9"
        >
          <Plus className="h-4 w-4" /> New deal
        </button>
      </div>

      {/* The funnel: every stage, how many, what it is worth. Picks a column. */}
      <StageStrip
        deals={narrowed}
        value={(d) => money(d)?.usd ?? 0}
        canSeeMoney={canSeeMoney}
        market={market}
        active={view === 'list' ? stageFilter : null}
        mobileActive={mobileColumn}
        onPick={pickStage}
      />

      {onBoard.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-14 text-center">
          <Briefcase className="mx-auto h-10 w-10 text-slate-300" />
          <p className="mt-3 text-sm font-semibold text-slate-800">No deals on the board yet</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-slate-500">
            A deal is a client and a property: a viewing booked, a price being discussed, a reservation.
            {clientsWithNoDeal > 0 && <> {clientsWithNoDeal} {clientsWithNoDeal === 1 ? 'client has' : 'clients have'} nothing in play yet.</>}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button type="button" onClick={onNewDeal} className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800">
              <Plus className="h-4 w-4" /> New deal
            </button>
            <Link href="/admin/crm/sort" className="inline-flex min-h-10 items-center rounded-lg border border-slate-200 px-4 text-sm font-medium text-slate-700 hover:bg-slate-50">
              Go to Sort
            </Link>
          </div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white px-6 py-12 text-center">
          <Inbox className="mx-auto h-9 w-9 text-slate-300" />
          <p className="mt-3 text-sm font-semibold text-slate-800">Nothing matches</p>
          <p className="mt-1 text-sm text-slate-500">{search.trim() ? `No deal for “${search.trim()}” with these filters.` : 'No deal fits these filters.'}</p>
          {anyFilter && (
            <button type="button" onClick={clearFilters} className="mt-4 inline-flex min-h-10 items-center rounded-lg border border-slate-200 px-4 text-sm font-medium text-slate-700 hover:bg-slate-50">
              Clear filters
            </button>
          )}
        </div>
      ) : view === 'list' ? (
        <DealList
          deals={filtered}
          sort={sort}
          desc={sortDesc}
          onSort={setSort}
          cardProps={cardProps}
        />
      ) : (
        // The board is as tall as the window and each column scrolls inside it,
        // so a long column never pushes the sideways scrollbar off the screen.
        // Columns share the width and only scroll sideways when they must.
        <div
          onDragEnd={() => { setDragging(null); setOver(null) }}
          className="flex gap-2.5 pb-2 max-lg:flex-col lg:h-[calc(100dvh-19rem)] lg:min-h-[440px] lg:pg-scroll-x"
        >
          {BOARD_DEAL_COLUMNS.map((col) => {
            const cards = filtered.filter((d) => dealColumnOf(d) === col.key)
            const value = cards.reduce((t, d) => t + (money(d)?.usd ?? 0), 0)
            const collapsed = cards.length === 0 && !dragging
            return (
              <section
                key={col.key}
                data-column={col.key}
                aria-label={col.label}
                onDragOver={(e) => { e.preventDefault(); setOver(col.key) }}
                onDragLeave={() => setOver((k) => (k === col.key ? null : k))}
                onDrop={(e) => {
                  e.preventDefault()
                  setOver(null)
                  const id = e.dataTransfer.getData('text/plain') || dragging
                  setDragging(null)
                  if (!id) return
                  const deal = deals.find((d) => d.id === id)
                  if (!deal || dealColumnOf(deal) === col.key) return
                  onMove(id, col.stage)
                }}
                className={cn(
                  'rounded-xl border transition-colors lg:flex lg:min-h-0 lg:flex-col',
                  collapsed ? 'lg:w-12 lg:shrink-0' : 'lg:min-w-[16rem] lg:max-w-[24rem] lg:flex-1',
                  mobileColumn === col.key ? 'max-lg:block' : 'max-lg:hidden',
                  over === col.key ? 'border-slate-900 bg-slate-100' : 'border-slate-200 bg-slate-50/70',
                )}
              >
                <CollapsedStrip show={collapsed} col={col} />
                <header className={cn('border-b border-slate-200 px-3 py-2.5', collapsed && 'lg:hidden')} title={col.hint}>
                  <div className="flex items-center gap-2">
                    <span className={cn('h-2.5 w-2.5 rounded-full', col.accent)} />
                    <h3 className="text-sm font-semibold text-slate-900">{col.label}</h3>
                    <span className="rounded-full bg-white px-1.5 text-xs font-medium tabular-nums text-slate-500 ring-1 ring-slate-200">{cards.length}</span>
                    {canSeeMoney && value > 0 && (
                      <span className="ml-auto text-xs font-semibold tabular-nums text-slate-500">{usdShort(value)}</span>
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-snug text-slate-500 lg:line-clamp-1">{col.hint}</p>
                </header>
                <div className={cn('space-y-2 p-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overflow-x-hidden lg:overscroll-contain', collapsed && 'lg:hidden')}>
                  {cards.map((d) => (
                    <DealCard key={d.id} {...cardProps(d)} onDragStart={() => setDragging(d.id)} />
                  ))}
                  {cards.length === 0 && (
                    <p className="py-8 text-center text-xs text-slate-400">{dragging ? 'Drop here' : 'Nothing here'}</p>
                  )}
                </div>
              </section>
            )
          })}
        </div>
      )}

      <p className="text-xs text-slate-400 max-lg:hidden">
        Drag a card between columns to move it · <kbd className="font-sans">/</kbd> search · <kbd className="font-sans">N</kbd> new deal · <kbd className="font-sans">B</kbd> board · <kbd className="font-sans">L</kbd> list
      </p>
    </div>
  )
}

/* ── Helpers ────────────────────────────────────────────────────────────── */

const FLAGGED_CARD = 'border-red-300 bg-red-50 ring-1 ring-red-200'

/** "$1.2M", "$48K", "$950" — numbers that fit a tile. */
function usdShort(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 10_000) return `$${Math.round(n / 1000)}K`
  return `$${Math.round(n).toLocaleString()}`
}

/** A viewing or meeting in the next seven days (or today, already past). */
function isThisWeek(d: Deal): boolean {
  if (d.stage !== 'VIEWING_BOOKED' || !d.viewingAt) return false
  const at = new Date(d.viewingAt).getTime()
  const startOfToday = new Date().setHours(0, 0, 0, 0)
  return at >= startOfToday && at < startOfToday + 8 * 864e5
}

/** Days since the deal last changed, as a short label. */
function ageOf(iso: string): { label: string; days: number } {
  const days = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 864e5))
  if (days === 0) return { label: 'today', days }
  if (days < 14) return { label: `${days}d`, days }
  if (days < 60) return { label: `${Math.floor(days / 7)}w`, days }
  return { label: `${Math.floor(days / 30)}mo`, days }
}

const STAGE_RANK = new Map(BOARD_DEAL_COLUMNS.map((c, i) => [c.key, i]))

function sortDeals(rows: Deal[], sort: DealSort, desc: boolean, value: (d: Deal) => number): Deal[] {
  const time = (iso?: string | null) => (iso ? new Date(iso).getTime() : 0)
  const out = [...rows]
  const dir = desc ? 1 : -1
  switch (sort) {
    case 'date':
      // Soonest first; deals with no date sink to the bottom whatever the direction.
      out.sort((a, b) => {
        const av = a.viewingAt ? time(a.viewingAt) : Infinity
        const bv = b.viewingAt ? time(b.viewingAt) : Infinity
        return av === bv ? time(b.updatedAt) - time(a.updatedAt) : (av - bv) * dir
      })
      break
    case 'stale':
      out.sort((a, b) => (time(a.updatedAt) - time(b.updatedAt)) * dir)
      break
    case 'value':
      out.sort((a, b) => (value(b) - value(a)) * dir)
      break
    case 'name':
      out.sort((a, b) => a.lead.name.localeCompare(b.lead.name) * dir)
      break
    case 'stage':
      out.sort((a, b) => ((STAGE_RANK.get(dealColumnOf(b)) ?? 0) - (STAGE_RANK.get(dealColumnOf(a)) ?? 0)) * dir || time(b.updatedAt) - time(a.updatedAt))
      break
    default:
      out.sort((a, b) => (time(b.updatedAt) - time(a.updatedAt)) * dir)
  }
  return out
}

/* ── Pieces ─────────────────────────────────────────────────────────────── */

function Kpi({
  icon, label, value, hint, tone, active = false, onClick, className,
}: {
  icon: React.ReactNode
  label: string
  value: React.ReactNode
  hint?: React.ReactNode
  tone?: 'amber' | 'emerald'
  active?: boolean
  onClick?: () => void
  className?: string
}) {
  const body = (
    <>
      <span className={cn('flex items-center gap-1.5 text-xs font-medium',
        active ? 'text-white/80' : tone === 'amber' ? 'text-amber-800' : tone === 'emerald' ? 'text-emerald-700' : 'text-slate-500')}>
        {icon}<span className="truncate">{label}</span>
      </span>
      <span className={cn('mt-0.5 block text-lg font-bold tabular-nums sm:mt-1 sm:text-2xl',
        active ? 'text-white' : tone === 'amber' ? 'text-amber-900' : tone === 'emerald' ? 'text-emerald-800' : 'text-slate-900')}>
        {value}
      </span>
      {hint && <span className={cn('mt-0.5 block truncate text-xs max-sm:hidden', active ? 'text-white/70' : 'text-slate-500')}>{hint}</span>}
    </>
  )
  const cls = cn(
    'block rounded-xl border px-3 py-2.5 text-left transition-colors sm:p-3.5',
    active ? 'border-slate-900 bg-slate-900'
      : tone === 'amber' ? 'border-amber-200 bg-amber-50'
      : tone === 'emerald' ? 'border-emerald-200 bg-emerald-50/60'
      : 'border-slate-200 bg-white',
    onClick && !active && 'hover:border-slate-300 hover:shadow-sm',
    className,
  )
  return onClick
    ? <button type="button" onClick={onClick} aria-pressed={active} className={cls}>{body}</button>
    : <div className={cls}>{body}</div>
}

function FilterChip({
  active, onClick, disabled, tone, children,
}: {
  active: boolean
  onClick: () => void
  disabled?: boolean
  tone: 'red' | 'amber'
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        'inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition-colors disabled:opacity-40 sm:min-h-9',
        active
          ? tone === 'red' ? 'border-red-600 bg-red-600 text-white' : 'border-amber-500 bg-amber-500 text-white'
          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
      )}
    >
      {children}
    </button>
  )
}

/**
 * The funnel, one segment per stage. On a computer each segment is as wide as
 * its share of the deals (never thinner than its label); on a phone it is the
 * row of chips that picks the column to read.
 */
function StageStrip({
  deals, value, canSeeMoney, market, active, mobileActive, onPick,
}: {
  deals: Deal[]
  value: (d: Deal) => number
  canSeeMoney: boolean
  market: 'all' | LeadMarket
  /** The stage the list is narrowed to, if any. */
  active: string | null
  mobileActive: string
  onPick: (key: string) => void
}) {
  const rows = BOARD_DEAL_COLUMNS.map((col) => {
    const cards = deals.filter((d) => dealColumnOf(d) === col.key)
    return { col, count: cards.length, value: cards.reduce((t, d) => t + value(d), 0) }
  })
  const total = rows.reduce((t, r) => t + r.count, 0) || 1
  const marketName = market === 'LEBANON' ? 'Lebanon' : market === 'INTERNATIONAL' ? 'abroad' : null
  return (
    <div>
      {/* Phone: chips, one per column. */}
      <div className="pg-scroll-x -mx-1 flex gap-1.5 px-1 pb-1 lg:hidden">
        {rows.map(({ col, count }) => {
          const on = mobileActive === col.key
          return (
            <button
              key={col.key}
              type="button"
              onClick={() => onPick(col.key)}
              aria-pressed={on}
              className={cn('pg-snap-start inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition-colors',
                on ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-600')}
            >
              <span className={cn('h-2 w-2 rounded-full', col.accent)} />
              {col.label}
              <span className={on ? 'text-white/70' : 'text-slate-400'}>{count}</span>
            </button>
          )
        })}
      </div>

      {/* Computer: the funnel. */}
      <div className="flex gap-1 max-lg:hidden" role="group" aria-label={`Stages${marketName ? `, ${marketName}` : ''}`}>
        {rows.map(({ col, count, value: v }) => {
          const on = active === col.key
          return (
            <button
              key={col.key}
              type="button"
              onClick={() => onPick(col.key)}
              aria-pressed={active ? on : undefined}
              title={col.hint}
              style={{ flexGrow: Math.max(count / total, 0.08) }}
              className={cn('group min-w-[7.5rem] basis-0 rounded-lg border px-3 py-2 text-left transition-colors',
                on ? 'border-slate-900 bg-slate-900 text-white' : active ? 'border-slate-200 bg-white opacity-60 hover:opacity-100' : 'border-slate-200 bg-white hover:border-slate-300')}
            >
              <span className="flex items-center gap-1.5">
                <span className={cn('h-2 w-2 shrink-0 rounded-full', col.accent)} />
                <span className={cn('truncate text-xs font-medium', on ? 'text-white/80' : 'text-slate-500')}>{col.label}</span>
              </span>
              <span className="mt-0.5 flex items-baseline gap-2">
                <span className={cn('text-lg font-bold tabular-nums', on ? 'text-white' : 'text-slate-900')}>{count}</span>
                {canSeeMoney && v > 0 && <span className={cn('truncate text-xs tabular-nums', on ? 'text-white/70' : 'text-slate-500')}>{usdShort(v)}</span>}
              </span>
              <span className={cn('mt-1.5 block h-1 overflow-hidden rounded-full', on ? 'bg-white/20' : 'bg-slate-100')}>
                <span className={cn('block h-full rounded-full', col.accent)} style={{ width: `${(count / total) * 100}%` }} />
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** An empty column on a computer: its name down a thin strip. */
function CollapsedStrip({ show, col }: { show: boolean; col: DealColumn }) {
  return (
    <div className={cn('hidden h-full flex-col items-center gap-2 py-3', show && 'lg:flex')} title={`${col.label}: ${col.hint}`}>
      <span className={cn('h-2.5 w-2.5 shrink-0 rounded-full', col.accent)} />
      <span className="text-xs tabular-nums text-slate-400">0</span>
      <span className="whitespace-nowrap text-xs font-medium text-slate-500 [writing-mode:vertical-rl]">{col.label}</span>
    </div>
  )
}

/** Why a card is red, and who made it so. */
function FlagLine({ note, by }: { note?: string | null; by?: string | null }) {
  return (
    <p className="mb-2 flex items-start gap-1 text-xs font-semibold text-red-700">
      <Flag className="mt-0.5 h-3 w-3 shrink-0" />
      <span className="min-w-0">{note || 'Flagged for the team'}{by && <span className="font-normal text-red-600/80"> · {by}</span>}</span>
    </p>
  )
}

/** The client's initials in a circle — a face to find a card by. */
function Initials({ name }: { name: string }) {
  const letters = name.trim().split(/\s+/).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('') || '?'
  return (
    <span aria-hidden className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-200 text-xs font-semibold text-slate-700">
      {letters}
    </span>
  )
}

type CardProps = {
  deal: Deal
  team: TeamMember[]
  onAssigned: () => void
  focused?: boolean
  canSeeMoney: boolean
  money: { usd: number; forecast: boolean } | null
  busy: boolean
  onOpenClient: (leadId: string) => void
  onOpenChat: (leadId: string) => void
  onSetCommission: (dealId: string, usd: number) => void
  /** Move it (also how a phone moves deals — touch has no drag-and-drop), drop it, or delete it. */
  onAction: (deal: Deal, action: DealAction) => void
}

/** What a deal says about its date or its trouble — the one line that matters most. */
function DealSignal({ deal: d }: { deal: Deal }) {
  const alert = dealAlert(d)
  return (
    <>
      {d.viewingAt && !alert?.text.startsWith('Viewing passed') && (
        <span className="inline-flex items-center gap-1 rounded-md bg-violet-50 px-1.5 py-0.5 text-xs font-medium text-violet-800">
          <Calendar className="h-3 w-3" />
          {new Date(d.viewingAt).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
        </span>
      )}
      {alert && (
        <span className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium',
          alert.tone === 'red' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800')}>
          <AlertCircle className="h-3 w-3" /> {alert.text}
        </span>
      )}
    </>
  )
}

function ContactButtons({ deal: d, compact = false }: { deal: Deal; compact?: boolean }) {
  const phone = d.lead.whatsapp || d.lead.phone
  const btn = cn('flex items-center justify-center rounded-md text-slate-400 hover:bg-slate-100', compact ? 'h-8 w-8' : 'h-9 w-9 lg:h-8 lg:w-8')
  return (
    <>
      {d.lead.phone && (
        <a href={`tel:${d.lead.phone}`} aria-label={`Call ${d.lead.name}`} title="Call" className={cn(btn, 'hover:text-slate-900')}>
          <Phone className="h-4 w-4" />
        </a>
      )}
      {phone && (
        <a href={`https://wa.me/${phone.replace(/[^0-9]/g, '')}`} target="_blank" rel="noopener noreferrer" aria-label={`WhatsApp ${d.lead.name}`} title="WhatsApp" className={cn(btn, 'hover:text-emerald-600')}>
          <MessageCircle className="h-4 w-4" />
        </a>
      )}
    </>
  )
}

function ChatButton({ deal: d, onOpenChat }: { deal: Deal; onOpenChat: (leadId: string) => void }) {
  if (!d.chat) return null
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onOpenChat(d.lead.id) }}
      title={d.chat.unread > 0 ? `${d.chat.unread} unread — open the chat` : 'Open the chat'}
      aria-label={d.chat.unread > 0 ? `${d.chat.unread} unread messages from ${d.lead.name}` : `Open the chat with ${d.lead.name}`}
      className={cn('inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-semibold',
        d.chat.unread > 0 ? 'bg-emerald-600 text-white' : 'text-slate-500 hover:bg-slate-100')}
    >
      <MessagesSquare className="h-4 w-4" />
      {d.chat.unread > 0 && d.chat.unread}
    </button>
  )
}

function Commission({ deal: d, money, onSetCommission }: { deal: Deal; money: CardProps['money']; onSetCommission: CardProps['onSetCommission'] }) {
  const [editing, setEditing] = useState(false)
  return (
    <span onClick={(e) => e.stopPropagation()} className="inline-flex">
      {editing ? (
        <CommissionInput
          initial={d.commissionUsd}
          onCancel={() => setEditing(false)}
          onSave={(usd) => { setEditing(false); onSetCommission(d.id, usd) }}
        />
      ) : money ? (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className={cn('whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums',
            money.forecast ? 'bg-slate-100 text-slate-600 hover:bg-slate-200' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100')}
          title={money.forecast ? 'Estimated from the asking price — click to set the real figure' : 'Commission — click to edit'}
        >
          ${money.usd.toLocaleString()}{money.forecast ? ' est.' : ''}
        </button>
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="text-xs text-slate-500 underline decoration-dotted hover:text-slate-700">
          Set commission
        </button>
      )}
    </span>
  )
}

function DealCard({
  deal: d, canSeeMoney, money, busy, onDragStart, onOpenClient, onOpenChat, onSetCommission, onAction, focused = false, team, onAssigned,
}: CardProps & { onDragStart: () => void }) {
  const age = ageOf(d.updatedAt)
  return (
    <article
      draggable
      onDragStart={(e) => { e.dataTransfer.setData('text/plain', d.id); onDragStart() }}
      onClick={() => onOpenClient(d.lead.id)}
      data-lead={d.lead.id}
      className={cn(
        'cursor-pointer rounded-xl border p-3 shadow-[0_1px_0_rgba(15,23,42,0.03)] transition-all hover:shadow-md',
        focused ? 'border-amber-400 bg-white ring-2 ring-amber-300' : d.lead.flaggedAt ? FLAGGED_CARD : 'border-slate-200 bg-white hover:border-slate-300',
        busy && 'pointer-events-none opacity-50',
      )}
    >
      {d.lead.flaggedAt && <FlagLine note={d.lead.flagNote} by={d.lead.flaggedBy} />}

      {/* Who — the person you will call. */}
      <div className="flex items-center gap-2.5">
        <Initials name={d.lead.name} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-slate-900">{d.lead.name}</p>
          <p className="truncate text-xs text-slate-500">
            {TYPE_LABELS[d.lead.type]}{d.lead.isInvestor ? ' · investor' : ''}
          </p>
        </div>
        {busy ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-slate-400" /> : <ChatButton deal={d} onOpenChat={onOpenChat} />}
      </div>

      {/* What — the property the deal is about. */}
      <div className="mt-2.5 rounded-lg bg-slate-50 px-2.5 py-2">
        <p className="flex items-start gap-1.5 text-sm leading-snug text-slate-800">
          {d.subject?.country && <span className="shrink-0 text-xs">{countryFlag(d.subject.country)}</span>}
          <span className="line-clamp-2 min-w-0 flex-1 font-medium">{d.subject?.title ?? 'Property'}</span>
        </p>
        {(d.subject?.ref || d.subject?.subtitle) && (
          <p className="mt-0.5 truncate text-xs text-slate-500">
            {d.subject?.ref && <span className="mr-1.5 font-mono font-semibold text-slate-400">{d.subject.ref}</span>}
            {d.subject?.subtitle}
          </p>
        )}
      </div>

      {/* When, or what is wrong. */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <DealSignal deal={d} />
        <span
          className={cn('text-xs tabular-nums', age.days >= 14 ? 'font-medium text-amber-700' : 'text-slate-400')}
          title={`Last change ${new Date(d.updatedAt).toLocaleDateString()}`}
        >
          {age.days === 0 ? 'Updated today' : `${age.label} since last change`}
        </span>
      </div>

      {/* Money, team, and the way to act on it. */}
      <div className="mt-2.5 flex items-center gap-1 border-t border-slate-100 pt-2.5" onClick={(e) => e.stopPropagation()}>
        {canSeeMoney && <Commission deal={d} money={money} onSetCommission={onSetCommission} />}
        <span className="flex-1" />
        <AssigneePicker leadId={d.lead.id} value={d.lead.assignees ?? []} team={team} onChanged={onAssigned} size={20} />
        <ContactButtons deal={d} />
        <DealMoveMenu deal={d} onPick={(a) => onAction(d, a)} />
      </div>
    </article>
  )
}

/**
 * Every deal as one table, sortable by its columns. The board answers "where
 * is each deal"; this answers "which deals first" — the oldest, the most
 * valuable, the next viewing.
 */
function DealList({
  deals, sort, desc, onSort, cardProps,
}: {
  deals: Deal[]
  sort: DealSort
  desc: boolean
  onSort: (s: DealSort) => void
  cardProps: (d: Deal) => CardProps
}) {
  const sample = deals[0] ? cardProps(deals[0]) : null
  const showMoney = Boolean(sample?.canSeeMoney)
  const Th = ({ k, children, className }: { k?: DealSort; children: React.ReactNode; className?: string }) => (
    <th scope="col" className={cn('px-3 py-2.5 text-left text-xs font-semibold text-slate-500', className)}
      aria-sort={k && sort === k ? (desc ? 'descending' : 'ascending') : undefined}>
      {k ? (
        <button type="button" onClick={() => onSort(k)} className="inline-flex items-center gap-1 hover:text-slate-900">
          {children}
          {sort === k ? (desc ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />) : <ArrowUpDown className="h-3 w-3 opacity-40" />}
        </button>
      ) : children}
    </th>
  )
  return (
    <>
      {/* Computer: the table. */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white max-md:hidden">
        <div className="pg-scroll-x">
          <table className="w-full min-w-[56rem] text-sm">
            <thead className="border-b border-slate-200 bg-slate-50/80">
              <tr>
                <Th k="name" className="pl-4">Client</Th>
                <Th>Property</Th>
                <Th k="stage">Stage</Th>
                <Th k="date">Next</Th>
                <Th k="stale">Last change</Th>
                {showMoney && <Th k="value" className="text-right">Commission</Th>}
                <Th className="pr-4 text-right"><span className="sr-only">Actions</span></Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {deals.map((d) => {
                const p = cardProps(d)
                const col = BOARD_DEAL_COLUMNS.find((c) => c.key === dealColumnOf(d))
                const age = ageOf(d.updatedAt)
                return (
                  <tr
                    key={d.id}
                    data-lead={d.lead.id}
                    onClick={() => p.onOpenClient(d.lead.id)}
                    className={cn('cursor-pointer transition-colors hover:bg-slate-50',
                      d.lead.flaggedAt && 'bg-red-50/60 hover:bg-red-50', p.focused && 'bg-amber-50', p.busy && 'opacity-50')}
                  >
                    <td className="py-3 pl-4 pr-3">
                      <div className="flex items-center gap-2.5">
                        <Initials name={d.lead.name} />
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 font-medium text-slate-900">
                            <span className="truncate">{d.lead.name}</span>
                            {d.lead.flaggedAt && <Flag className="h-3.5 w-3.5 shrink-0 text-red-600" aria-label="Flagged" />}
                          </p>
                          <p className="text-xs text-slate-500">{TYPE_LABELS[d.lead.type]}</p>
                        </div>
                      </div>
                    </td>
                    <td className="max-w-[18rem] px-3 py-3">
                      <p className="truncate text-slate-800">
                        {d.subject?.country && <span className="mr-1 text-xs">{countryFlag(d.subject.country)}</span>}
                        {d.subject?.title ?? 'Property'}
                      </p>
                      {d.subject?.ref && <p className="font-mono text-xs text-slate-400">{d.subject.ref}</p>}
                    </td>
                    <td className="px-3 py-3">
                      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-slate-700">
                        <span className={cn('h-2 w-2 rounded-full', col?.accent)} />
                        {stageLabel(d.stage, d.lead.market ?? d.subject?.country)}
                      </span>
                    </td>
                    <td className="px-3 py-3"><div className="flex flex-wrap gap-1"><DealSignal deal={d} /></div></td>
                    <td className={cn('whitespace-nowrap px-3 py-3 tabular-nums', age.days >= 14 ? 'font-medium text-amber-700' : 'text-slate-500')}>
                      {age.days === 0 ? 'Today' : `${age.label} ago`}
                    </td>
                    {showMoney && (
                      <td className="px-3 py-3 text-right"><Commission deal={d} money={p.money} onSetCommission={p.onSetCommission} /></td>
                    )}
                    <td className="py-3 pl-3 pr-4" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-0.5">
                        <AssigneePicker leadId={d.lead.id} value={d.lead.assignees ?? []} team={p.team} onChanged={p.onAssigned} size={20} />
                        <ChatButton deal={d} onOpenChat={p.onOpenChat} />
                        <ContactButtons deal={d} compact />
                        <DealMoveMenu deal={d} onPick={(a) => p.onAction(d, a)} />
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="border-t border-slate-100 px-4 py-2.5 text-xs text-slate-500">
          {deals.length} {deals.length === 1 ? 'deal' : 'deals'}
        </p>
      </div>

      {/* Phone: one row per deal, the same order. */}
      <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white md:hidden">
        {deals.map((d) => {
          const p = cardProps(d)
          const col = BOARD_DEAL_COLUMNS.find((c) => c.key === dealColumnOf(d))
          return (
            <li key={d.id} data-lead={d.lead.id} onClick={() => p.onOpenClient(d.lead.id)} className={cn('px-3 py-3', d.lead.flaggedAt && 'bg-red-50/60')}>
              <div className="flex items-center gap-2.5">
                <Initials name={d.lead.name} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-slate-900">{d.lead.name}</p>
                  <p className="truncate text-xs text-slate-500">{d.subject?.title ?? 'Property'}</p>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-slate-600">
                  <span className={cn('h-2 w-2 rounded-full', col?.accent)} />{col?.label}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[2.625rem]" onClick={(e) => e.stopPropagation()}>
                <DealSignal deal={d} />
                {p.canSeeMoney && <Commission deal={d} money={p.money} onSetCommission={p.onSetCommission} />}
                <span className="flex-1" />
                <ChatButton deal={d} onOpenChat={p.onOpenChat} />
                <ContactButtons deal={d} />
                <DealMoveMenu deal={d} onPick={(a) => p.onAction(d, a)} />
              </div>
            </li>
          )
        })}
      </ul>
    </>
  )
}

/** Type a number, press Enter. Nothing else. */
function CommissionInput({
  initial, onCancel, onSave,
}: {
  initial: number | null
  onCancel: () => void
  onSave: (usd: number) => void
}) {
  const [v, setV] = useState(initial?.toString() ?? '')

  function commit() {
    const n = parseFloat(v.replace(/[, ]/g, ''))
    if (Number.isFinite(n) && n >= 0) onSave(n)
    else onCancel()
  }

  return (
    <span className="inline-flex items-center gap-1">
      <span className="text-xs text-slate-500">$</span>
      <input
        autoFocus
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') onCancel()
        }}
        onBlur={commit}
        inputMode="decimal"
        aria-label="Commission in US dollars"
        className="w-24 rounded-md border border-slate-300 px-1.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-slate-900/15"
        placeholder="0"
      />
      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={commit} className="text-emerald-600" aria-label="Save commission">
        <Check className="h-4 w-4" />
      </button>
    </span>
  )
}
