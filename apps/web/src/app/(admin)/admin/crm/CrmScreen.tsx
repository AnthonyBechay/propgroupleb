'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  UserSearch, Plus, Search, Loader2, X, LayoutGrid, Download, Upload,
  DollarSign, Sun, BarChart3, MessageCircle,
} from 'lucide-react'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import { useAuth } from '@/contexts/AuthContext'
import { canSeeMoney as canSeeMoneyFor } from '@/lib/permissions'
import { LeadDrawer } from './LeadDrawer'
import { LeadFormModal } from './LeadFormModal'
import { DealBoard } from './DealBoard'
import { ImportModal } from './ImportModal'
import { BookViewingModal, type StartStage } from './BookViewingModal'
import { TodayView } from './TodayView'
import { ClientDirectory } from './ClientDirectory'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from '@/components/ui/toast'
import { flagClient, isPlainMove, preparePlainMove } from './ClientMove'
import {
  type Lead, type LeadMarket, type LeadType,
  type Deal, type OpportunityStage, type PipelineClient, type CommissionRates,
  TYPE_LABELS, MARKET_META, BOARD_DEAL_COLUMNS, stageLabel,
} from './types'

/** Something did not save: said in a toast, not a blocking alert(). */
const failed = (title: string, description = 'Nothing was changed. Try again.') =>
  toast({ title, description, variant: 'destructive' })

interface ChannelRow {
  source: string
  leads: number
  won: number
  commissionUsd: number
  conversionPct: number
  commissionPerLead: number
}

interface Earnings {
  totalCommissionUsd: number
  buyerSide: { count: number; commissionUsd: number }
  sellerSide: { count: number; commissionUsd: number }
  bySource: ChannelRow[]
}

interface Stats {
  openLeads: number
  /** Open and something happening — what the market buttons count on the Clients page. */
  activeLeads?: number
  activeByMarket?: Record<string, number>
  dueFollowUps: number
  byMarket: Record<string, number>
  byStatus: Record<string, number>
}

// The Overview moved to the Dashboard (/admin): the pipeline page is for work.
type View = 'today' | 'board' | 'list'

/**
 * The CRM, in one of two shapes: the pipeline board (the main screen) or the
 * client directory (its own entry in the menu). Both share the same data, the
 * same client drawer and the same toolbar.
 */
export function CrmScreen({ mode, initialView }: { mode: 'pipeline' | 'clients'; initialView?: 'today' | 'board' }) {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [leads, setLeads] = useState<Lead[]>([])
  // The pipeline is a list of deals, not of people — see DealBoard.
  const [deals, setDeals] = useState<Deal[]>([])
  // People at the front of the board, before any viewing or meeting.
  const [pipeline, setPipeline] = useState<PipelineClient[]>([])
  const [movingDeal, setMovingDeal] = useState<string | null>(null)
  const [stats, setStats] = useState<Stats | null>(null)
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<View>(mode === 'clients' ? 'list' : initialView ?? 'board')
  const router = useRouter()
  const [market, setMarketState] = useState<'all' | LeadMarket>('all')
  // The market is the board's main switch — Lebanon and abroad are different
  // work — so the last one chosen is where the page opens next time.
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('crm-market')
      if (saved === 'LEBANON' || saved === 'INTERNATIONAL') setMarketState(saved)
    } catch { /* not remembered, still works */ }
  }, [])
  const setMarket = (m: 'all' | LeadMarket) => {
    setMarketState(m)
    try { window.localStorage.setItem('crm-market', m) } catch { /* fine */ }
  }
  const [search, setSearch] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  // Where the Clients page opens: ?show=quiet from the board's Gone quiet link,
  // ?status=LOST / ARCHIVED from the older links. Read once.
  const [initialShow, setInitialShow] = useState<string | null>(null)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const s = q.get('status')
    if (mode === 'clients') setInitialShow(q.get('show') ?? (s === 'LOST' ? 'lost' : s === 'ARCHIVED' ? 'noise' : null))
    // Old links (the Dashboard's client numbers) still say ?view=today.
    if (mode === 'pipeline' && q.get('view') === 'today') router.replace('/admin/crm/today')
  }, [mode])
  // Conversations with something unread, for the badge on the Inbox tab.
  const [unreadChats, setUnreadChats] = useState(0)
  // Arriving with a client: ?lead=<id> opens their record; ?focus=<id> (the
  // Inbox's "Pipeline" button) shows where they stand on the board.
  const [focusLeadId, setFocusLeadId] = useState<string | null>(null)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const lead = q.get('lead')
    if (lead) setOpenId(lead)
    const focus = q.get('focus')
    if (focus) setFocusLeadId(focus)
  }, [])
  useEffect(() => {
    const check = () =>
      fetch(`${apiUrl}/api/crm/inbox/unread/count`, { credentials: 'include', cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((json) => setUnreadChats(json?.data?.count ?? 0))
        .catch(() => {})
    check()
    const timer = setInterval(check, 30_000)
    return () => clearInterval(timer)
  }, [apiUrl])
  // leadId -> number of matches nobody has shortlisted yet (computed server-side)
  const [untapped, setUntapped] = useState<Record<string, number>>({})
  const [earnings, setEarnings] = useState<Earnings | null>(null)
  const { user } = useAuth()
  // A CRM_MANAGER gets 403 from /earnings by design — don't even ask.
  const canSeeMoney = canSeeMoneyFor(user?.role)
  const [typeFilter, setTypeFilter] = useState<'all' | LeadType>('all')
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  const [bookingFor, setBookingFor] = useState<Lead | null>(null)
  // Which stage the deal being started lands in — a viewing, or straight to negotiating or reserved.
  const [bookingStage, setBookingStage] = useState<StartStage>('VIEWING_BOOKED')
  // Starting a deal is "which client, then which property" — the client step.
  const [pickingClient, setPickingClient] = useState(false)
  // Carries the name typed in the picker straight into the new-client form.
  const [prefillName, setPrefillName] = useState('')
  const [showChannels, setShowChannels] = useState(false)
  // The office's own commission terms (Settings → Commission), so the board's
  // estimates follow them instead of a copy built into the page.
  const [rates, setRates] = useState<CommissionRates | null>(null)
  useEffect(() => {
    if (!canSeeMoney) return
    fetch(`${apiUrl}/api/finance/commission/settings`, { credentials: 'include', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j?.data?.LEBANON && j?.data?.INTERNATIONAL) setRates(j.data) })
      .catch(() => {})
  }, [apiUrl, canSeeMoney])

  // Keyboard: "/" to search, "N" for a new deal (board) or client (directory).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus() }
      else if (e.key === 'n' && !creating && !pickingClient && !bookingFor) {
        e.preventDefault()
        if (mode === 'pipeline') setPickingClient(true)
        else setCreating(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, creating, pickingClient, bookingFor])

  // The spinner is for the first load only. Showing it on every search
  // keystroke or market switch blanked the whole board each time.
  const loadedOnce = useRef(false)
  const boardQuery = useCallback(() => {
    const p = new URLSearchParams({ limit: '500' })
    if (search.trim()) p.set('search', search.trim())
    return p.toString()
  }, [search])
  const load = useCallback(async () => {
    if (!loadedOnce.current) setLoading(true)
    try {
      // The board needs every open lead at once, so we always fetch broadly and
      // narrow client-side — keeps drag-and-drop instant.
      const p = new URLSearchParams({ limit: '100' })
      if (market !== 'all') p.set('market', market)
      if (search.trim()) p.set('search', search.trim())

      const [listRes, statsRes, untappedRes, earnRes, dealsRes, pipelineRes] = await Promise.all([
        fetch(`${apiUrl}/api/crm?${p}`, { credentials: 'include', cache: 'no-store' }),
        fetch(`${apiUrl}/api/crm/stats`, { credentials: 'include', cache: 'no-store' }),
        fetch(`${apiUrl}/api/crm/untapped`, { credentials: 'include', cache: 'no-store' }),
        canSeeMoney
          ? fetch(`${apiUrl}/api/crm/earnings?months=12`, { credentials: 'include', cache: 'no-store' })
          : Promise.resolve(null),
        // Every market, narrowed below: the market buttons count what is on
        // the board in each one, so the board needs all of it.
        fetch(`${apiUrl}/api/crm/deals?${boardQuery()}`, { credentials: 'include', cache: 'no-store' }),
        fetch(`${apiUrl}/api/crm/pipeline`, { credentials: 'include', cache: 'no-store' }),
      ])
      if (listRes.ok) {
        // The API serves at most 100 a page; this asked for 500 and quietly got
        // the newest 100, so the Clients page could not list anyone older.
        // Fetch the remaining pages (up to five in all).
        const first = await listRes.json()
        let all: Lead[] = first.data ?? []
        const pages = Math.min(first.pagination?.pages ?? 1, 5)
        if (pages > 1) {
          const rest = await Promise.all(
            Array.from({ length: pages - 1 }, (_, i) => {
              const pp = new URLSearchParams(p)
              pp.set('page', String(i + 2))
              return fetch(`${apiUrl}/api/crm?${pp}`, { credentials: 'include', cache: 'no-store' })
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null)
            }),
          )
          for (const r of rest) all = all.concat(r?.data ?? [])
        }
        setLeads(all)
      }
      if (statsRes.ok) setStats((await statsRes.json()).data ?? null)
      if (untappedRes.ok) setUntapped((await untappedRes.json()).data?.counts ?? {})
      if (earnRes?.ok) setEarnings((await earnRes.json()).data ?? null)
      if (dealsRes.ok) setDeals((await dealsRes.json()).data ?? [])
      if (pipelineRes.ok) setPipeline((await pipelineRes.json()).data ?? [])
    } finally {
      loadedOnce.current = true
      setLoading(false)
    }
  }, [apiUrl, market, search, canSeeMoney, boardQuery])

  useEffect(() => {
    const t = setTimeout(load, search ? 350 : 0)
    return () => clearTimeout(t)
  }, [load, search])

  // The board without the spinner: new chats and replies land on it while it
  // is open, and an action's result shows without the whole page blinking.
  const refreshBoard = useCallback(async () => {
    const [pipelineRes, dealsRes] = await Promise.all([
      fetch(`${apiUrl}/api/crm/pipeline`, { credentials: 'include', cache: 'no-store' }),
      fetch(`${apiUrl}/api/crm/deals?${boardQuery()}`, { credentials: 'include', cache: 'no-store' }),
    ]).catch(() => [null, null])
    if (pipelineRes?.ok) setPipeline((await pipelineRes.json()).data ?? [])
    if (dealsRes?.ok) setDeals((await dealsRes.json()).data ?? [])
  }, [apiUrl, boardQuery])
  useEffect(() => {
    if (view !== 'board') return
    const timer = setInterval(() => { if (document.visibilityState === 'visible') refreshBoard() }, 60_000)
    return () => clearInterval(timer)
  }, [view, refreshBoard])

  const visible = useMemo(
    () => (typeFilter === 'all' ? leads : leads.filter((l) => (l.intents?.length ? l.intents : [l.type]).includes(typeFilter))),
    [leads, typeFilter],
  )

  // Clients nothing has ever been shown to. They have no card on a deal board,
  // so without this they simply stop existing the moment you open the pipeline.
  const clientsWithNoDeal = useMemo(() => {
    const withDeals = new Set(deals.map((d) => d.lead.id))
    return leads.filter(
      (l) => !withDeals.has(l.id) && !['WON', 'LOST', 'ARCHIVED'].includes(l.status)
    ).length
  }, [leads, deals])


  /**
   * Move a deal to another stage. Optimistic, and it rolls back on failure —
   * a board that lies about where a deal is, is worse than a slow one.
   */
  async function moveDeal(dealId: string, stage: OpportunityStage, undoing = false) {
    const before = deals
    const deal = deals.find((d) => d.id === dealId)
    setMovingDeal(dealId)
    setDeals((prev) => prev.map((d) => (d.id === dealId ? { ...d, stage } : d)))
    try {
      const res = await fetch(`${apiUrl}/api/crm/opportunities/${dealId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage }),
      })
      if (!res.ok) throw new Error('rejected')
      // The endpoint answers with the whole client, not the deal. Spreading
      // that onto the card overwrote the deal's id with the client's, so the
      // next drag PATCHed a deal that doesn't exist, 404'd and silently rolled
      // back — until something reloaded the board (e.g. recording feedback in
      // the drawer), which is why moves looked gated on a "liked it".
      const saved = (await res.json()).data
      const fresh = saved?.opportunities?.find((o: { id: string }) => o.id === dealId)
      if (fresh) {
        setDeals((prev) => prev.map((d) => (d.id === dealId ? { ...d, ...fresh, lead: d.lead } : d)))
      }
      // Closing a deal changes the client's standing, so the other views need
      // the fresh figures.
      if (stage === 'WON') load()
      // A ruled-out property can leave the client with no deal: back with the people.
      if (stage === 'REJECTED') refreshBoard()
      // Say what happened, and offer the way back — a drag can land in the wrong column.
      if (deal && !undoing) {
        const market = deal.lead.market ?? deal.subject?.country
        toast({
          title: stage === 'REJECTED'
            ? `${deal.lead.name}: not ${deal.subject?.title ?? 'this property'}`
            : `${deal.lead.name} → ${stageLabel(stage, market)}`,
          description: stage === 'REJECTED' ? 'Kept on record in their history.' : deal.subject?.title ?? undefined,
          action: (
            <button onClick={() => moveDeal(dealId, deal.stage, true)} className="text-sm font-semibold underline">
              Undo
            </button>
          ),
        })
      }
    } catch {
      setDeals(before)
      failed('Could not move that deal')
    } finally {
      setMovingDeal(null)
    }
  }

  /**
   * Drop one deal. Explicitly scoped to the deal — deleting the client is a
   * separate, louder action in the drawer.
   */
  async function removeDeal(deal: Deal) {
    const what = deal.subject?.title ?? 'this property'
    if (!confirm(`Remove ${what} from ${deal.lead.name}'s list?\n\nThe client and their other deals are not affected.`)) return
    const before = deals
    setDeals((prev) => prev.filter((d) => d.id !== deal.id))
    try {
      const res = await fetch(`${apiUrl}/api/crm/opportunities/${deal.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!res.ok) throw new Error('rejected')
      toast({ title: `Removed ${what}`, description: `${deal.lead.name} and their other deals are unchanged.` })
    } catch {
      setDeals(before)
      failed('Could not remove that deal')
    }
  }

  /** Record what we made, straight from the card. */
  async function setCommission(dealId: string, usd: number) {
    const before = deals
    setDeals((prev) => prev.map((d) => (d.id === dealId ? { ...d, commissionUsd: usd } : d)))
    try {
      const res = await fetch(`${apiUrl}/api/crm/opportunities/${dealId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commissionUsd: usd }),
      })
      if (!res.ok) throw new Error('rejected')
      toast({ title: `Commission saved: $${usd.toLocaleString()}` })
    } catch {
      setDeals(before)
      failed('Could not save the commission')
    }
  }

  const [exporting, setExporting] = useState(false)

  // Fetch + save as a blob rather than opening a tab: the auth cookie is sent
  // reliably, and a failure surfaces as a message instead of a blank tab
  // showing raw JSON.
  async function exportCsv() {
    setExporting(true)
    try {
      const p = new URLSearchParams()
      if (market !== 'all') p.set('market', market)
      const res = await fetch(`${apiUrl}/api/crm/export.csv?${p}`, {
        credentials: 'include',
        cache: 'no-store',
      })
      if (!res.ok) {
        const j = await res.json().catch(() => ({}))
        failed('Export failed', j.message || j.error || `The server answered ${res.status}.`)
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `propgroup-crm-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch {
      failed('Export failed', 'Check your connection and try again.')
    } finally {
      setExporting(false)
    }
  }

  // Gone quiet has no column any more: those clients are listed on the
  // Clients page (Show → Gone quiet), reached from the link under the board.
  const quietIds = useMemo(() => new Set(pipeline.filter((p) => p.bucket === 'QUIET').map((p) => p.id)), [pipeline])
  const holdIds = useMemo(() => new Set(pipeline.filter((p) => p.bucket === 'ON_HOLD').map((p) => p.id)), [pipeline])
  const onBoardPeople = useMemo(() => pipeline.filter((p) => p.bucket !== 'QUIET'), [pipeline])
  // The board as shown: the market and intent picked in the toolbar.
  const boardClients = useMemo(
    () => onBoardPeople.filter((p) => (market === 'all' || p.market === market) && (typeFilter === 'all' || p.type === typeFilter)),
    [onBoardPeople, market, typeFilter]
  )
  const boardDeals = useMemo(
    () => deals.filter((d) => (market === 'all' || d.lead.market === market) && (typeFilter === 'all' || d.lead.type === typeFilter)),
    [deals, market, typeFilter]
  )
  // Clients with a live deal per market — what the market buttons count on the
  // deals board. People before a deal are counted in Sort, not here.
  // They used to count every open client, which never matched the cards.
  const boardCounts = useMemo(() => {
    const onBoard = new Map<string, string | undefined>()
    for (const d of deals) {
      if (!BOARD_DEAL_COLUMNS.some((c) => c.stages.includes(d.stage))) continue
      if (typeFilter === 'all' || d.lead.type === typeFilter) onBoard.set(d.lead.id, d.lead.market)
    }
    const markets = [...onBoard.values()]
    return { all: markets.length, LEBANON: markets.filter((m) => m === 'LEBANON').length, INTERNATIONAL: markets.filter((m) => m === 'INTERNATIONAL').length }
  }, [onBoardPeople, deals, typeFilter])
  const toAnswer = boardClients.filter((p) => p.bucket === 'TO_ANSWER').length

  // Sent here to find someone who is not on the board (lost, closed, or with
  // no chat): open their record instead, and say why — never an empty board.
  const focusHandled = useRef(false)
  useEffect(() => {
    // Once: the board refreshes every minute, and this must not keep resetting the filters.
    if (!focusLeadId || loading || focusHandled.current) return
    focusHandled.current = true
    const onBoard = onBoardPeople.some((p) => p.id === focusLeadId) ||
      deals.some((d) => d.lead.id === focusLeadId && BOARD_DEAL_COLUMNS.some((c) => c.stages.includes(d.stage)))
    if (onBoard) {
      // A market or intent filter could hide them; clear both so the card shows.
      setMarket('all'); setTypeFilter('all'); setView('board')
      return
    }
    setOpenId(focusLeadId)
    setFocusLeadId(null)
    toast({
      title: 'Not on the board',
      description: quietIds.has(focusLeadId)
        ? 'They are under Gone quiet (on the Clients page) — here is their record.'
        : 'They are lost, closed, parked, or have nothing in play — here is their record.',
    })
  }, [focusLeadId, loading, onBoardPeople, deals, quietIds])
  const onBoardIds = useMemo(() => new Set(onBoardPeople.map((p) => p.id)), [onBoardPeople])

  // The list holds at most 100 clients (the API caps a page there), so anyone
  // older, like most of Today's "Going cold", is not in it and tapping them
  // opened nothing. Such a client is loaded on its own.
  const [fetchedLead, setFetchedLead] = useState<Lead | null>(null)
  const [refetchLead, setRefetchLead] = useState(0)
  useEffect(() => {
    if (!openId || leads.some((l) => l.id === openId)) return
    let gone = false
    fetch(`${apiUrl}/api/crm/${openId}`, { credentials: 'include', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!gone && j?.data) setFetchedLead(j.data) })
      .catch(() => {})
    return () => { gone = true }
  }, [openId, leads, apiUrl, refetchLead])
  const openLead = leads.find((l) => l.id === openId) ?? (fetchedLead?.id === openId ? fetchedLead : null)

  return (
    <div className="space-y-3">
      {/* Toolbar: search · type · market · view. On a phone it is two rows,
          search + Add, then intent + market: it used to be five, and the board
          started below the fold. The page switch and the spreadsheet buttons
          are left to the menu and the desktop. */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-2">
        <div className="relative min-w-0 flex-1 basis-40 sm:min-w-[180px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search clients and deals"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); e.currentTarget.blur() } }}
            placeholder="Search name, phone, property, notes…"
            className="w-full min-h-11 sm:min-h-0 sm:h-9 pl-9 pr-8 text-base sm:text-sm rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10"
          />
          {search && (
            <button onClick={() => setSearch('')} aria-label="Clear search" className="absolute right-1 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center text-slate-400 hover:text-slate-700">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as typeof typeFilter)}
          aria-label="Intent"
          className="max-sm:order-2 max-sm:min-w-0 max-sm:flex-1 min-h-11 sm:min-h-0 sm:h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-base sm:text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
        >
          <option value="all">Any intent</option>
          <option value="BUYER">Buying</option>
          <option value="SELLER">Selling</option>
          <option value="RENTER">Looking to rent</option>
          <option value="LANDLORD">Renting out</option>
        </select>

        <div className="max-sm:order-2 flex gap-1 bg-slate-100 rounded-lg p-1">
          {(['all', 'LEBANON', 'INTERNATIONAL'] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMarket(m)}
              className={`min-h-10 px-2.5 rounded-md text-sm font-medium transition-all ${
                market === m ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {/* On the pipeline page: people on the board. On the Clients page: active clients
                  (something happening in the last 30 days), not every record never closed. */}
              {(() => {
                const count = mode === 'pipeline'
                  ? boardCounts[m]
                  : m === 'all' ? stats?.activeLeads ?? stats?.openLeads ?? 0 : (stats?.activeByMarket ?? stats?.byMarket)?.[m] ?? 0
                if (m === 'all') return `All (${count})`
                // A phone shows the flag alone: the full names pushed the row to wrap.
                const [flag, ...name] = MARKET_META[m].label.split(' ')
                return <>{flag}<span className="max-sm:hidden"> {name.join(' ')}</span> ({count})</>
              })()}
            </button>
          ))}
        </div>

        {/* The client list is its own page now; it has no board views. */}
        {mode === 'pipeline' && (
        // Scrolls sideways on a narrow phone rather than cutting "Board" off.
        <div className="max-sm:hidden flex gap-1 bg-slate-100 rounded-lg p-1 max-w-full overflow-x-auto [&>*]:shrink-0">
          {/* Today and Deals are separate pages (each its own menu entry); these
              are the way between them. */}
          <Link
            href="/admin/crm/today"
            title="Today — what is booked and due"
            className={`min-h-10 px-2.5 rounded-md transition-all inline-flex items-center gap-1 text-sm font-medium ${view === 'today' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-900'}`}
          >
            <Sun className="h-4 w-4" /> Today
          </Link>
          {/* Conversations have a page of their own; this is the way there. */}
          <Link
            href="/admin/inbox"
            title="WhatsApp and Instagram conversations"
            className="min-h-10 px-2.5 rounded-md transition-all inline-flex items-center gap-1 text-sm font-medium text-slate-500 hover:text-slate-900"
          >
            <MessageCircle className="h-4 w-4" /> WhatsApp
            {unreadChats > 0 && (
              <span className="min-w-5 h-5 px-1.5 rounded-full bg-emerald-600 text-white text-xs font-semibold inline-flex items-center justify-center">
                {unreadChats}
              </span>
            )}
          </Link>
          <Link
            href="/admin/crm"
            title="Deals board"
            aria-label="Deals board"
            className={`min-h-10 px-2.5 rounded-md transition-all inline-flex items-center gap-1 text-sm font-medium ${view === 'board' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-900'}`}
          >
            <LayoutGrid className="h-4 w-4" /> Deals
          </Link>
        </div>
        )}

        {/* The page's actions sit on the same bar as its filters. They had a
            row to themselves above it. */}
        <div className="max-sm:order-1 flex items-center gap-1">
          <button
            onClick={exportCsv}
            disabled={exporting}
            title="Export clients to a spreadsheet"
            aria-label="Export clients"
            className="max-sm:hidden inline-flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-50 sm:h-9 sm:w-9"
          >
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          </button>
          <button
            onClick={() => setImporting(true)}
            title="Import clients from a spreadsheet"
            aria-label="Import clients"
            className="max-sm:hidden inline-flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 sm:h-9 sm:w-9"
          >
            <Upload className="h-4 w-4" />
          </button>
          <button
            onClick={() => setCreating(true)}
            aria-label="Add client"
            className="inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 text-sm font-medium text-white hover:bg-slate-800 sm:h-9 sm:px-3.5"
          >
            <Plus className="h-4 w-4" /><span className="max-sm:hidden">Add client</span>
          </button>
        </div>
      </div>

      {/* Content */}
      {view === 'today' ? (
        <TodayView
          market={market} onOpen={setOpenId} toAnswer={toAnswer} onBoard={onBoardIds}
          onHold={boardClients.filter((p) => p.bucket === 'ON_HOLD')}
          quietCount={pipeline.filter((p) => p.bucket === 'QUIET' && (market === 'all' || p.market === market)).length}
          onShowBoard={() => router.push('/admin/crm/sort')}
        />
      ) : loading ? (
        <div className="flex items-center justify-center py-20 text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : view === 'board' ? (
        <DealBoard
          deals={boardDeals}
          market={market}
          onAssigned={refreshBoard}
          canSeeMoney={canSeeMoney}
          rates={rates}
          busyId={movingDeal}
          onMove={moveDeal}
          onOpenClient={setOpenId}
          onSetCommission={setCommission}
          onNewDeal={() => setPickingClient(true)}
          onRemoveDeal={removeDeal}
          search={search}
          clientsWithNoDeal={clientsWithNoDeal}
          onOpenChat={(leadId) => router.push(`/admin/inbox?lead=${leadId}`)}
          clients={boardClients}
          focusLeadId={focusLeadId}
          onBook={async (leadId, to) => {
            if (to === 'FLAG' || to === 'UNFLAG') {
              const name = pipeline.find((p) => p.id === leadId)?.name ?? deals.find((d) => d.lead.id === leadId)?.lead.name ?? 'this client'
              if (await flagClient(apiUrl, leadId, name, to === 'FLAG')) refreshBoard()
              return
            }
            // Ping later / on hold / noise / not interested: no property involved.
            if (isPlainMove(to)) {
              const name = pipeline.find((p) => p.id === leadId)?.name ?? 'this client'
              const copy = preparePlainMove(to, name)
              if (!copy) return
              const body = copy.body
              // Off the board at once; the refresh confirms it.
              if (to === 'LOST') setDeals((prev) => prev.filter((d) => d.lead.id !== leadId || d.stage === 'WON'))
              setPipeline((prev) => to.startsWith('PING:')
                ? prev.map((p) => (p.id === leadId ? { ...p, bucket: 'PING_LATER', pingAt: new Date(Date.now() + Number(to.slice(5)) * 86_400_000).toISOString() } : p))
                : to === 'QUIET'
                  ? prev.map((p) => (p.id === leadId ? { ...p, bucket: 'QUIET' } : p))
                  : to.startsWith('HOLD:')
                    ? prev.map((p) => (p.id === leadId ? {
                        ...p, bucket: 'ON_HOLD',
                        hold: { at: new Date().toISOString(), kind: to === 'HOLD:PARKED' ? 'PARKED' : 'CHECKING', note: (body as { note?: string }).note ?? null },
                      } : p))
                    : to === 'UNHOLD'
                      ? prev.map((p) => (p.id === leadId ? { ...p, hold: null } : p))
                      : prev.filter((p) => p.id !== leadId))
              const res = await fetch(`${apiUrl}/api/crm/pipeline/${leadId}/action`, {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              })
              if (!res.ok) failed('That did not save')
              else toast({ title: copy.title, description: copy.description })
              refreshBoard()
              return
            }
            setBookingStage(to as StartStage)
            // Always the full record: the board's list carries the client's
            // properties without their names, which showed every one of them
            // as a blank "Shortlisted item".
            const res = await fetch(`${apiUrl}/api/crm/${leadId}`, { credentials: 'include', cache: 'no-store' })
            if (res.ok) setBookingFor((await res.json()).data)
          }}
        />
      ) : (
        leads.length === 0 ? (
          <div className="bg-white border rounded-xl p-16 text-center text-slate-400">
            <UserSearch className="h-10 w-10 mx-auto mb-2 opacity-30" />
            No clients yet. Add one, or import your spreadsheet.
          </div>
        ) : (
          <ClientDirectory
            leads={visible}
            canSeeMoney={canSeeMoney}
            onOpen={setOpenId}
            search={search}
            untapped={untapped}
            quietIds={quietIds}
            holdIds={holdIds}
            initialShow={initialShow}
          />
        )
      )}

      {/* Where everyone off the board went, and what was earned. */}
      {!loading && view === 'board' && (
        <div className="flex flex-wrap gap-2 text-sm text-slate-500">
          {/* Where people taken off the board went — and the way to bring one back. */}
          {quietIds.size > 0 && (
            <Link href="/admin/clients?show=quiet" className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 hover:bg-slate-50" title="Not answering — off the board until they write">
              Gone quiet: <strong className="text-slate-700">{quietIds.size}</strong>
            </Link>
          )}
          <Link href="/admin/clients?show=lost" className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 hover:bg-slate-50">
            Lost: <strong className="text-slate-700">{stats?.byStatus?.LOST ?? 0}</strong>
          </Link>
          <Link href="/admin/clients?show=noise" className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 hover:bg-slate-50">
            Noise &amp; parked: <strong className="text-slate-700">{stats?.byStatus?.ARCHIVED ?? 0}</strong>
          </Link>
          {earnings && earnings.bySource?.some((r) => r.leads > 0) && (
            <button
              onClick={() => setShowChannels((v) => !v)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 hover:bg-slate-50"
            >
              <BarChart3 className="h-3.5 w-3.5" />
              {showChannels ? 'Hide' : 'Where leads come from'}
            </button>
          )}
          {earnings && earnings.totalCommissionUsd > 0 && (
            <span
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 text-emerald-800"
              title={`Buyer side: $${earnings.buyerSide.commissionUsd.toLocaleString()} across ${earnings.buyerSide.count} deals · Seller side: $${earnings.sellerSide.commissionUsd.toLocaleString()} across ${earnings.sellerSide.count} properties`}
            >
              <DollarSign className="h-3.5 w-3.5" />
              Earned (12mo): <strong>${earnings.totalCommissionUsd.toLocaleString()}</strong>
            </span>
          )}
        </div>
      )}

      {showChannels && earnings && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-800">Where leads come from</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Last 12 months. Commission per lead is the number that decides where the ad budget goes.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="text-left font-medium px-4 py-2">Channel</th>
                  <th className="text-right font-medium px-4 py-2">Leads</th>
                  <th className="text-right font-medium px-4 py-2">Won</th>
                  <th className="text-right font-medium px-4 py-2">Conversion</th>
                  <th className="text-right font-medium px-4 py-2">Commission</th>
                  <th className="text-right font-medium px-4 py-2">Per lead</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {earnings.bySource.filter((r) => r.leads > 0).map((r) => (
                  <tr key={r.source} className="hover:bg-slate-50">
                    <td className="px-4 py-2 font-medium text-slate-800">
                      {r.source.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase())}
                    </td>
                    <td className="px-4 py-2 text-right text-slate-600">{r.leads}</td>
                    <td className="px-4 py-2 text-right text-slate-600">{r.won}</td>
                    <td className="px-4 py-2 text-right text-slate-600">{r.conversionPct}%</td>
                    <td className="px-4 py-2 text-right font-medium text-emerald-700">
                      {r.commissionUsd > 0 ? `$${r.commissionUsd.toLocaleString()}` : '—'}
                    </td>
                    <td className="px-4 py-2 text-right text-slate-500">
                      {r.commissionPerLead > 0 ? `$${r.commissionPerLead.toLocaleString()}` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {openLead && (
        <LeadDrawer
          lead={openLead}
          onClose={() => setOpenId(null)}
          onChanged={() => { load(); setRefetchLead((n) => n + 1) }}
          onOpenChat={(leadId) => router.push(`/admin/inbox?lead=${leadId}`)}
        />
      )}
      {creating && (
        <LeadFormModal
          initialName={prefillName}
          onClose={() => { setCreating(false); setPrefillName('') }}
          onSaved={(saved) => {
            setCreating(false)
            setPrefillName('')
            load()
            // Came here from "New deal"? Carry straight on to the property,
            // instead of dropping the user back on the board to start again.
            if (prefillName && saved) setBookingFor(saved)
          }}
        />
      )}
      {importing && <ImportModal onClose={() => setImporting(false)} onImported={load} />}
      {pickingClient && (
        <ClientPicker
          apiUrl={apiUrl}
          leads={leads}
          onClose={() => setPickingClient(false)}
          onPick={(l) => { setPickingClient(false); setBookingStage('VIEWING_BOOKED'); setBookingFor(l) }}
          onCreate={(name) => { setPickingClient(false); setPrefillName(name); setCreating(true) }}
        />
      )}

      {bookingFor && (
        <BookViewingModal
          lead={bookingFor}
          stage={bookingStage}
          onClose={() => setBookingFor(null)}
          onBooked={() => {
            toast({ title: `${bookingFor.name} → ${stageLabel(bookingStage, bookingFor.market)}`, description: 'On the board as a deal now.' })
            setBookingFor(null)
            load()
          }}
        />
      )}
    </div>
  )
}

/**
 * Which client is this deal for?
 *
 * Reads the already-loaded list rather than hitting the API — the clients are
 * on screen anyway, and a spinner between "New deal" and picking a name is pure
 * friction.
 */
function ClientPicker({
  apiUrl, leads, onClose, onPick, onCreate,
}: {
  apiUrl: string
  leads: Lead[]
  onClose: () => void
  onPick: (lead: Lead) => void
  onCreate: (name: string) => void
}) {
  const [q, setQ] = useState('')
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
          <h2 className="font-semibold text-slate-900">New deal — for which client?</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Someone who just messaged you? Add them here, then pick the property.
          </p>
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
          <button
            onClick={() => onCreate(q.trim())}
            className="w-full text-left inline-flex items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {q.trim() ? `Add “${q.trim()}” as a new client` : 'Add someone new'}
          </button>

          {rows.length === 0 && q.trim() && !searching && (
            <p className="text-sm text-slate-500 text-center py-6">Nobody matches “{q.trim()}”.</p>
          )}
        </div>
      </div>
    </div>
  )
}
