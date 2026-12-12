'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Loader2, CalendarCheck, Clock, Search, ThumbsDown, Trash2, SkipForward, Send,
  MessageCircle, Instagram, Bot, UserRound, CheckCircle2, Undo2, ExternalLink, ArrowLeft, Phone, MoreHorizontal, X,
} from 'lucide-react'
import { normalizeApiUrl, normalizeFileUrl } from '@/lib/utils/api-url'
import { toast } from '@/components/ui/toast'
import { BookViewingModal } from './BookViewingModal'
import { WhatsAppLink, openWhatsApp, whatsappDigits } from './WhatsAppLink'
import { LeadDrawer } from './LeadDrawer'
import { MARKET_META, TYPE_LABELS, holdLabel, intentsOf, stageLabel, type HoldKind, type Lead, type LeadMarket, type PipelineClient } from './types'

/**
 * Sort — clean the backlog one person at a time.
 *
 * The board shows everyone at once, so deciding about one person means finding
 * their card, opening a small menu and reading a chat somewhere else. Here the
 * chat is the screen and the decisions are big buttons beside it: each one
 * saves and moves on to the next person. The queue is whoever needs a decision
 * (GET /api/crm/pipeline/sort): someone owes them a message, or the talk has
 * stalled with nothing planned. Every decision takes them out of it.
 *
 * A decision waits a few seconds before it is sent, so Undo really undoes it
 * without the server having to reverse anything. Making the next decision,
 * leaving the page or hiding the tab sends it at once.
 */

type SortClient = PipelineClient & { why: string }
type Market = 'ALL' | 'LEBANON' | 'INTERNATIONAL'

interface ChatMessage {
  id: string
  direction: 'IN' | 'OUT'
  type: string
  body: string
  mediaUrl: string | null
  transcript: string | null
  origin: string | null
  sentAt: string
}

interface Thread {
  id: string
  messages: ChatMessage[]
  canReply: boolean
  followUp?: { available: boolean; preview: string; lastSentAt: string | null }
}

interface Loaded { lead: Lead | null; thread: Thread | null }

/** A decision that needs no property: what to send, and what to call it. */
interface Decision {
  key: string
  label: string
  done: string
  body: Record<string, unknown>
  /** Takes the optional note typed above the buttons. */
  noted?: boolean
}

const DECISIONS: Decision[] = [
  { key: '2', label: 'Ping in 3 days', done: 'ping in 3 days', body: { action: 'ping_later', days: 3 }, noted: true },
  { key: '3', label: 'Ping in a week', done: 'ping in a week', body: { action: 'ping_later', days: 7 }, noted: true },
  { key: '4', label: 'Ping in a month', done: 'ping in a month', body: { action: 'ping_later', days: 30 }, noted: true },
  { key: '5', label: 'Checking for them', done: 'checking for them', body: { action: 'hold', kind: 'CHECKING' }, noted: true },
  { key: '6', label: 'Not interested', done: 'not interested', body: { action: 'not_interested' } },
  { key: '7', label: 'Noise', done: 'noise', body: { action: 'noise' } },
]

const ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  '2': Clock, '3': Clock, '4': Clock, '5': Search, '6': ThumbsDown, '7': Trash2,
}

/** How long a decision can still be undone before it is sent. */
const UNDO_MS = 5000

const money = (n: number | null | undefined, currency = 'USD') =>
  n == null ? null : `${currency === 'USD' ? '$' : ''}${Math.round(n).toLocaleString()}${currency === 'USD' ? '' : ` ${currency}`}`

const ago = (iso: string | null | undefined) => {
  if (!iso) return ''
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000))
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** A number to dial: WhatsApp ids are bare digits, so they get their "+". */
const dial = (n: string | null | undefined) => {
  const v = (n ?? '').trim()
  return /^\d{8,}$/.test(v) ? `+${v}` : v
}

/** A phone or tablet: there Enter in the reply box is a new line, not Send. */
const touchScreen = () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches

function PhoneButton({
  icon: Icon, label, onClick, dark = false, danger = false, disabled = false,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  onClick: () => void
  dark?: boolean
  danger?: boolean
  disabled?: boolean
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex min-h-14 flex-col items-center justify-center gap-0.5 rounded-lg border px-1 text-xs font-medium leading-tight disabled:opacity-40 ${
        dark ? 'border-slate-900 bg-slate-900 text-white'
        : danger ? 'border-red-200 bg-white text-red-700'
        : 'border-slate-200 bg-white text-slate-800'
      }`}
    >
      <Icon className="h-4 w-4" />
      {label}
    </button>
  )
}

function SheetButton({
  icon: Icon, label, onClick, disabled = false,
}: {
  icon: React.ComponentType<{ className?: string }>
  label: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button onClick={onClick} disabled={disabled} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 px-3 text-left text-sm font-medium text-slate-800 disabled:opacity-40">
      <Icon className="h-4 w-4 shrink-0" /> {label}
    </button>
  )
}

const clock = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function Attachment({ m }: { m: ChatMessage }) {
  if (!m.mediaUrl) return null
  const url = normalizeFileUrl(m.mediaUrl)
  if (m.type === 'image' || m.type === 'sticker') {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="Attachment" loading="lazy" className="mb-1 max-h-56 max-w-full rounded-lg" />
      </a>
    )
  }
  if (m.type === 'audio') return <audio controls preload="none" src={url} className="mb-1 max-w-full" />
  if (m.type === 'video') return <video controls preload="none" playsInline src={url} className="mb-1 max-h-56 max-w-full rounded-lg" />
  return <a href={url} target="_blank" rel="noopener noreferrer" className="mb-1 block underline">Open attachment</a>
}

function PeopleSort({ switcher }: { switcher: React.ReactNode }) {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [market, setMarket] = useState<Market>('ALL')
  const [queue, setQueue] = useState<SortClient[] | null>(null)
  const [error, setError] = useState(false)
  const [index, setIndex] = useState(0)
  const [cache, setCache] = useState<Record<string, Loaded>>({})
  const [reply, setReply] = useState('')
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [booking, setBooking] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [doneCount, setDoneCount] = useState(0)
  // Phone: the rarer actions live in a sheet, and the button bar steps aside
  // while the reply box has the keyboard, so the chat keeps the screen.
  const [moreOpen, setMoreOpen] = useState(false)
  const [replyFocused, setReplyFocused] = useState(false)
  const [undo, setUndo] = useState<{ client: SortClient; at: number; label: string } | null>(null)
  const pending = useRef<{ client: SortClient; body: Record<string, unknown>; timer: ReturnType<typeof setTimeout> } | null>(null)
  const chatEnd = useRef<HTMLDivElement>(null)
  const replyBox = useRef<HTMLTextAreaElement>(null)
  const touchStart = useRef<{ x: number; y: number } | null>(null)

  const current = queue?.[index] ?? null

  // ── Loading ────────────────────────────────────────────────────────────────
  const loadQueue = useCallback(async () => {
    setError(false)
    try {
      const q = market === 'ALL' ? '' : `?market=${market}`
      const res = await fetch(`${apiUrl}/api/crm/pipeline/sort${q}`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(30_000) })
      if (!res.ok) throw new Error()
      const rows: SortClient[] = (await res.json()).data ?? []
      // Whoever has a decision still waiting to be sent is already decided.
      const held = pending.current?.client.id
      setQueue(rows.filter((r) => r.id !== held))
      setIndex(0)
    } catch {
      setError(true)
      setQueue((q) => q ?? [])
    }
  }, [apiUrl, market])

  useEffect(() => { setQueue(null); void loadQueue() }, [loadQueue])

  const loadOne = useCallback(async (c: SortClient) => {
    const get = (path: string) =>
      fetch(`${apiUrl}${path}`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(20_000) })
        .then((r) => (r.ok ? r.json() : null)).then((j) => j?.data ?? null).catch(() => null)
    const [lead, thread] = await Promise.all([
      get(`/api/crm/${c.id}`),
      c.chat ? get(`/api/crm/inbox/${c.chat.id}?take=40`) : Promise.resolve(null),
    ])
    setCache((m) => ({ ...m, [c.id]: { lead, thread } }))
  }, [apiUrl])

  // The person on screen, and the next one, so moving on is instant.
  useEffect(() => {
    if (!queue) return
    for (const c of queue.slice(index, index + 2)) if (!(c.id in cache)) void loadOne(c)
  }, [queue, index, cache, loadOne])

  const loaded = current ? cache[current.id] : undefined
  useEffect(() => { chatEnd.current?.scrollIntoView({ block: 'end' }) }, [loaded, current?.id])
  useEffect(() => { setReply(''); setNote(''); setMoreOpen(false) }, [current?.id])

  // ── Sending decisions ──────────────────────────────────────────────────────
  const send = useCallback(async (client: SortClient, body: Record<string, unknown>) => {
    try {
      const res = await fetch(`${apiUrl}/api/crm/pipeline/${client.id}/action`, {
        method: 'POST', credentials: 'include', keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error()
    } catch {
      alert(`The decision for ${client.name} did not save. They are back in the queue.`)
      setQueue((q) => (q && !q.some((c) => c.id === client.id) ? [client, ...q] : q))
      setIndex(0)
      setDoneCount((n) => Math.max(0, n - 1))
    }
  }, [apiUrl])

  const flush = useCallback(() => {
    const p = pending.current
    if (!p) return
    clearTimeout(p.timer)
    pending.current = null
    setUndo(null)
    void send(p.client, p.body)
  }, [send])

  // Leaving the page or hiding the app sends what is waiting.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [flush])

  /** Take the person on screen out of the queue; the next one slides in. */
  const removeCurrent = useCallback(() => {
    if (!current) return
    setQueue((q) => q?.filter((c) => c.id !== current.id) ?? q)
    setIndex((i) => (queue && i >= queue.length - 1 ? 0 : i))
    setDoneCount((n) => n + 1)
  }, [current, queue])

  const decide = useCallback((d: Decision) => {
    if (!current) return
    flush()
    const typed = note.trim().slice(0, 200)
    const body = d.noted && typed ? { ...d.body, note: typed } : d.body
    const client = current
    pending.current = {
      client, body,
      timer: setTimeout(() => {
        if (pending.current?.client.id !== client.id) return
        pending.current = null
        setUndo(null)
        void send(client, body)
      }, UNDO_MS),
    }
    setUndo({ client, at: Date.now(), label: `${client.name}: ${d.done}` })
    removeCurrent()
  }, [current, note, flush, send, removeCurrent])

  const undoLast = useCallback(() => {
    const p = pending.current
    if (!p) return
    clearTimeout(p.timer)
    pending.current = null
    setUndo(null)
    setQueue((q) => (q ? [p.client, ...q.filter((c) => c.id !== p.client.id)] : [p.client]))
    setIndex(0)
    setDoneCount((n) => Math.max(0, n - 1))
  }, [])

  const skip = useCallback(() => {
    if (!queue?.length) return
    setIndex((i) => (i + 1) % queue.length)
  }, [queue])

  const back = useCallback(() => {
    if (!queue?.length) return
    setIndex((i) => (i - 1 + queue.length) % queue.length)
  }, [queue])

  const sendReply = useCallback(async () => {
    const text = reply.trim()
    if (!current?.chat || !text || sending) return
    flush()
    setSending(true)
    try {
      const res = await fetch(`${apiUrl}/api/crm/inbox/${current.chat.id}/reply`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => null)
        throw new Error(j?.message || 'The message did not send.')
      }
      toast({ title: `Sent to ${current.name}`, description: 'The ball is in their court now.' })
      removeCurrent()
    } catch (e) {
      alert(e instanceof Error ? e.message : 'The message did not send.')
    } finally {
      setSending(false)
    }
  }, [apiUrl, current, reply, sending, flush, removeCurrent])

  const sendFollowUp = useCallback(async () => {
    const thread = loaded?.thread
    if (!current?.chat || !thread?.followUp?.available || sending) return
    if (!window.confirm(`Send the follow-up template to ${current.name}?\n\n"${thread.followUp.preview}"\n\nWhatsApp charges for each template message.`)) return
    flush()
    setSending(true)
    try {
      const res = await fetch(`${apiUrl}/api/crm/inbox/${current.chat.id}/follow-up`, {
        method: 'POST', credentials: 'include', signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) throw new Error()
      toast({ title: `Follow-up sent to ${current.name}` })
      removeCurrent()
    } catch {
      alert('The follow-up did not send.')
    } finally {
      setSending(false)
    }
  }, [apiUrl, current, loaded, sending, flush, removeCurrent])

  const openBooking = useCallback(() => {
    if (!current || current.supplyOnly) return
    if (!loaded?.lead) { alert('Still loading this client — try again in a second.'); return }
    flush()
    setBooking(true)
  }, [current, loaded, flush])

  /**
   * "I called them": logged on their history with the note as what was said.
   * A lead form with no chat is then answered and leaves the queue. Someone
   * with a chat still has a message waiting, so they stay for the next step.
   */
  const logCall = useCallback(async () => {
    if (!current || sending) return
    flush()
    setSending(true)
    try {
      const res = await fetch(`${apiUrl}/api/crm/${current.id}/contact`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        // nextContactAt: null — the call honours a ping that had come due.
        body: JSON.stringify({ channel: 'CALL', body: note.trim() || 'Called them (from Sort)', nextContactAt: null }),
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error()
      if (current.chat) {
        toast({ title: `Call with ${current.name} logged`, description: 'Now pick the next step.' })
        setNote('')
      } else {
        toast({ title: `Call with ${current.name} logged` })
        removeCurrent()
      }
    } catch {
      alert('The call did not save. Try again.')
    } finally {
      setSending(false)
    }
  }, [apiUrl, current, note, sending, flush, removeCurrent])

  // ── Keyboard ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (booking || drawer || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      const typing = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)
      if (typing) {
        if (e.key === 'Escape') t.blur()
        return
      }
      if (e.key === '1') { e.preventDefault(); openBooking(); return }
      const d = DECISIONS.find((x) => x.key === e.key)
      if (d) { e.preventDefault(); decide(d); return }
      if (e.key === 's' || e.key === 'ArrowRight' || e.key === 'j') { e.preventDefault(); skip(); return }
      if (e.key === 'ArrowLeft' || e.key === 'k') { e.preventDefault(); back(); return }
      if (e.key === 'r') { e.preventDefault(); replyBox.current?.focus(); return }
      if (e.key === 'n') { e.preventDefault(); document.getElementById('sort-note')?.focus(); return }
      if (e.key === 'u' || e.key === 'z') { e.preventDefault(); undoLast(); return }
      if (e.key === 'c') { e.preventDefault(); if (loaded?.lead) setDrawer(true); return }
      if (e.key === 'l') { e.preventDefault(); void logCall(); return }
      if (e.key === 'w') {
        e.preventDefault()
        const phone = loaded?.lead?.whatsapp || loaded?.lead?.phone || current?.phone
        if (!whatsappDigits(phone)) toast({ title: 'No WhatsApp number', description: 'This client has no full phone number.' })
        else openWhatsApp(phone)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [booking, drawer, openBooking, decide, skip, back, undoLast, loaded, logCall, current])

  // ── Render ─────────────────────────────────────────────────────────────────
  const total = queue?.length ?? 0
  const lead = loaded?.lead ?? null
  const thread = loaded?.thread ?? null
  const meeting = current?.market !== 'LEBANON'
  const chatPhone = lead?.whatsapp || lead?.phone || current?.phone

  const chips: string[] = []
  if (current) {
    const intents = lead ? intentsOf(lead) : [current.type]
    chips.push(...intents.map((t) => TYPE_LABELS[t] ?? t))
    if (current.isInvestor) chips.push('Investor')
    const budget = lead
      ? [money(lead.budgetMin, lead.currency), money(lead.budgetMax, lead.currency)].filter(Boolean).join('–')
      : money(current.budgetMax)
    if (budget) chips.push(`Budget ${budget}`)
    if (lead?.minBeds) chips.push(`${lead.minBeds}+ bed`)
    if (lead?.areas?.length) chips.push(lead.areas.slice(0, 3).join(', '))
    if (current.askingFor) chips.push(current.askingFor)
    if (current.shortlisted) chips.push(`${current.shortlisted} propert${current.shortlisted === 1 ? 'y' : 'ies'} sent`)
  }

  return (
    <div className="mx-auto flex h-[calc(100dvh-6rem)] max-w-7xl flex-col gap-3 sm:h-[calc(100dvh-6.5rem)] lg:h-[calc(100dvh-9rem)]">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto">
          <div className="flex items-center gap-3">
            <h1 className="text-lg font-semibold text-slate-900">Sort</h1>
            {switcher}
          </div>
          {/* On a phone the market picker shares this line: on a row of its own
              it took the height the chat below needs. */}
          <div className="flex items-center gap-2">
            <p className="text-xs text-slate-500">
              {queue === null ? 'Loading…' : total === 0 ? 'Nobody waiting on a decision.' : `${total} to sort${doneCount ? ` · ${doneCount} done` : ''}`}
            </p>
            <select
              value={market}
              onChange={(e) => { flush(); setMarket(e.target.value as Market) }}
              aria-label="Market"
              className="min-h-8 rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700 sm:hidden"
            >
              <option value="ALL">All markets</option>
              <option value="LEBANON">{MARKET_META.LEBANON.label}</option>
              <option value="INTERNATIONAL">{MARKET_META.INTERNATIONAL.label}</option>
            </select>
          </div>
        </div>
        <div className="hidden rounded-lg border border-slate-200 bg-white p-0.5 text-sm sm:inline-flex">
          {(['ALL', 'LEBANON', 'INTERNATIONAL'] as Market[]).map((m) => (
            <button
              key={m}
              onClick={() => { flush(); setMarket(m) }}
              className={`min-h-9 rounded-md px-3 ${market === m ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'}`}
            >
              {m === 'ALL' ? 'All' : MARKET_META[m].label}
            </button>
          ))}
        </div>
        <Link href="/admin/crm/following" className="hidden min-h-9 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50 lg:inline-block">
          Following up
        </Link>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          Could not load the queue. <button className="underline" onClick={() => void loadQueue()}>Try again</button>
        </div>
      )}

      {queue === null ? (
        <div className="flex flex-1 items-center justify-center text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : !current ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <CheckCircle2 className="h-12 w-12 text-emerald-500" />
          <p className="text-lg font-semibold text-slate-900">All sorted</p>
          <p className="max-w-sm text-sm text-slate-500">
            Everyone has a next step. New messages and pings that come due will show up here.
          </p>
          <div className="flex gap-2">
            <button onClick={() => void loadQueue()} className="min-h-11 rounded-lg border border-slate-200 bg-white px-4 text-sm hover:bg-slate-50">Check again</button>
            <Link href="/admin/crm/following" className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-4 text-sm text-white">See who you are following up</Link>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row lg:gap-3">
          {/* The person and their chat */}
          <section
            className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white"
            // Swipe left: next person; right: previous. Only a clearly sideways
            // swipe counts, and never one that starts on the details line (it
            // scrolls sideways itself), the reply box or a voice note.
            onTouchStart={(e) => {
              const t = e.touches[0]
              const target = e.target as HTMLElement
              touchStart.current = t && !target.closest('[data-noswipe], textarea, input, audio, video')
                ? { x: t.clientX, y: t.clientY } : null
            }}
            onTouchEnd={(e) => {
              const start = touchStart.current
              touchStart.current = null
              const t = e.changedTouches[0]
              if (!start || !t) return
              const dx = t.clientX - start.x
              const dy = t.clientY - start.y
              if (Math.abs(dx) < 90 || Math.abs(dy) > 50) return
              if (dx < 0) skip()
              else back()
            }}
          >
            <header className={`border-b border-slate-100 px-3 py-2 lg:px-4 lg:py-3 ${current.flag ? 'bg-red-50' : ''}`}>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-semibold text-slate-900">{current.name}</span>
                    <span className={`rounded px-1.5 py-0.5 text-xs ${MARKET_META[current.market].cls}`}>{MARKET_META[current.market].label}</span>
                    {current.chat?.channel === 'INSTAGRAM'
                      ? <Instagram className="h-4 w-4 text-pink-600" />
                      : current.chat ? <MessageCircle className="h-4 w-4 text-emerald-600" /> : null}
                    <span className="text-xs text-slate-400">{ago(current.lastActivity)}</span>
                    <WhatsAppLink phone={chatPhone} name={current.name} className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 text-xs font-semibold text-white hover:bg-emerald-700">
                      <MessageCircle className="h-3.5 w-3.5" /> Open in WhatsApp
                    </WhatsAppLink>
                    {(lead?.phone || lead?.whatsapp) && (
                      <a href={`tel:${dial(lead.phone || lead.whatsapp)}`} className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 underline">
                        <Phone className="h-3 w-3" /> {dial(lead.phone || lead.whatsapp)}
                      </a>
                    )}
                  </div>
                  <p className={`mt-0.5 line-clamp-2 text-xs lg:text-sm ${current.bucket === 'TO_ANSWER' ? 'text-red-700' : 'text-amber-700'}`}>{current.why}</p>
                  {current.flag && <p className="text-xs text-red-700">Flagged{current.flag.note ? `: ${current.flag.note}` : ''}{current.flag.by ? ` · ${current.flag.by}` : ''}</p>}
                  {current.adLabel && <p className="hidden truncate text-xs text-slate-500 lg:block">From the ad: {current.adLabel}</p>}
                </div>
                <span className="shrink-0 text-xs text-slate-400">{index + 1} / {total}</span>
                <button
                  onClick={() => setMoreOpen(true)}
                  aria-label="More actions"
                  className="-my-1 -mr-1 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 lg:hidden"
                >
                  <MoreHorizontal className="h-5 w-5" />
                </button>
              </div>
              {chips.length > 0 && (
                // One swipeable line on a phone; wraps on a desktop.
                <div data-noswipe className="mt-1.5 flex gap-1.5 overflow-x-auto lg:mt-2 lg:flex-wrap lg:overflow-visible">
                  {chips.map((c) => <span key={c} className="shrink-0 whitespace-nowrap rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{c}</span>)}
                </div>
              )}
              {lead?.notes && current.chat && <p className="mt-2 hidden line-clamp-2 text-xs text-slate-500 lg:block">Notes: {lead.notes}</p>}
            </header>

            <div className="min-h-[12rem] flex-1 overflow-y-auto overscroll-contain bg-slate-50 px-3 py-3 lg:min-h-0">
              {!loaded ? (
                <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
              ) : !current.chat ? (
                <div className="space-y-3">
                  <p className="text-center text-xs text-slate-500">
                    No chat with {current.name}: they came in through a {current.source === 'FACEBOOK_AD' ? 'lead form' : 'website form'}.
                    {lead?.phone && <> <a href={`tel:${dial(lead.phone)}`} className="font-medium text-slate-900 underline">Call {dial(lead.phone)}</a></>}
                    {lead?.email && <> · <a href={`mailto:${lead.email}`} className="underline">{lead.email}</a></>}
                  </p>
                  <History lead={lead} />
                </div>
              ) : !thread ? (
                <p className="py-10 text-center text-sm text-slate-400">Could not load the chat.</p>
              ) : (
                <div className="space-y-2">
                  {thread.messages.map((m) => (
                    <div key={m.id} className={`flex ${m.direction === 'OUT' ? 'justify-end' : 'justify-start'}`}>
                      <div className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${m.direction === 'OUT' ? 'bg-emerald-100 text-slate-900' : 'bg-white text-slate-900 shadow-sm'}`}>
                        <Attachment m={m} />
                        {!(m.mediaUrl && /^\[\w+\]$/.test(m.body)) && m.body}
                        {m.transcript && <span className="mt-1 block italic text-slate-700">&ldquo;{m.transcript}&rdquo;</span>}
                        <span className="mt-1 flex items-center justify-end gap-1 text-xs text-slate-500">
                          {m.direction === 'OUT' && (m.origin === 'AI' ? <Bot className="h-3 w-3" /> : <UserRound className="h-3 w-3" />)}
                          {clock(m.sentAt)}
                        </span>
                      </div>
                    </div>
                  ))}
                  <div ref={chatEnd} />
                </div>
              )}
            </div>

            {/* Reply */}
            {current.chat && thread && (
              <div className="border-t border-slate-100 p-2">
                {thread.canReply ? (
                  <div className="flex items-end gap-2">
                    <textarea
                      ref={replyBox}
                      value={reply}
                      onChange={(e) => setReply(e.target.value)}
                      // Enter sends on a keyboard; on a phone it is a new line and Send sends.
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !touchScreen()) { e.preventDefault(); void sendReply() } }}
                      onFocus={() => setReplyFocused(true)}
                      onBlur={() => setReplyFocused(false)}
                      rows={1}
                      placeholder={`Reply to ${current.name}…`}
                      className="min-h-11 flex-1 resize-none lg:min-h-[4.5rem] rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-slate-400 focus:outline-none"
                    />
                    <button
                      onClick={() => void sendReply()}
                      disabled={!reply.trim() || sending}
                      className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-emerald-600 px-4 text-sm font-medium text-white disabled:opacity-40"
                    >
                      {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Send
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="flex-1">WhatsApp&apos;s 24-hour window is closed: only the approved follow-up template can go out.</span>
                    {thread.followUp?.available && (
                      <button onClick={() => void sendFollowUp()} disabled={sending} className="min-h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 hover:bg-slate-50">
                        Send follow-up
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Phone: two rows of small buttons; the rest is under ⋯ */}
          {!replyFocused && (
            <div className="grid shrink-0 grid-cols-4 gap-1.5 pb-[env(safe-area-inset-bottom)] lg:hidden">
              {!current.supplyOnly ? (
                <PhoneButton dark icon={CalendarCheck} label={meeting ? 'Meeting' : 'Viewing'} onClick={openBooking} />
              ) : (
                <PhoneButton icon={UserRound} label="Card" onClick={() => setDrawer(true)} disabled={!lead} />
              )}
              <PhoneButton icon={Phone} label="Called" onClick={() => void logCall()} disabled={sending} />
              <PhoneButton icon={Search} label="Checking" onClick={() => decide(DECISIONS[3])} />
              <PhoneButton icon={SkipForward} label="Skip" onClick={skip} />
              <PhoneButton icon={Clock} label="3 days" onClick={() => decide(DECISIONS[0])} />
              <PhoneButton icon={Clock} label="1 week" onClick={() => decide(DECISIONS[1])} />
              <PhoneButton danger icon={ThumbsDown} label="No interest" onClick={() => decide(DECISIONS[4])} />
              <PhoneButton danger icon={Trash2} label="Noise" onClick={() => decide(DECISIONS[5])} />
            </div>
          )}

          {/* Decisions */}
          <aside className="hidden shrink-0 flex-col gap-2 lg:flex lg:w-72">
            <input
              id="sort-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="Note: what you're waiting for, or what was said on the call"
              className="min-h-11 rounded-lg border border-slate-200 bg-white px-3 text-sm focus:border-slate-400 focus:outline-none"
            />
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-1">
              {!current.supplyOnly && (
                <button
                  onClick={openBooking}
                  className="col-span-2 inline-flex min-h-12 items-center gap-2 rounded-lg bg-slate-900 px-3 text-left text-sm font-medium text-white hover:bg-slate-800 lg:col-span-1"
                >
                  <CalendarCheck className="h-4 w-4 shrink-0" />
                  <span className="flex-1">Serious: book a {meeting ? 'meeting' : 'viewing'}</span>
                  <kbd className="hidden text-xs text-slate-400 lg:inline">1</kbd>
                </button>
              )}
              {DECISIONS.map((d) => {
                const Icon = ICONS[d.key]
                const danger = d.key === '6' || d.key === '7'
                return (
                  <button
                    key={d.key}
                    onClick={() => decide(d)}
                    className={`inline-flex min-h-12 items-center gap-2 rounded-lg border px-3 text-left text-sm font-medium ${danger ? 'border-red-200 bg-white text-red-700 hover:bg-red-50' : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'}`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="flex-1">{d.label}</span>
                    <kbd className="hidden text-xs text-slate-400 lg:inline">{d.key}</kbd>
                  </button>
                )
              })}
              <button
                onClick={() => void logCall()}
                disabled={sending}
                className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-left text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-40"
              >
                <Phone className="h-4 w-4 shrink-0" />
                <span className="flex-1">I called them</span>
                <kbd className="hidden text-xs text-slate-400 lg:inline">L</kbd>
              </button>
              <button onClick={back} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50 lg:hidden">
                <ArrowLeft className="h-4 w-4" /> Back
              </button>
              <button onClick={skip} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50">
                <SkipForward className="h-4 w-4 shrink-0" />
                <span className="flex-1 text-left">Skip for now</span>
                <kbd className="hidden text-xs text-slate-400 lg:inline">S</kbd>
              </button>
            </div>
            <div className="flex gap-2 text-sm">
              <button
                onClick={() => setDrawer(true)}
                disabled={!lead}
                className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                <UserRound className="h-4 w-4" /> Client card
              </button>
              {current.chat && (
                <Link
                  href={`/admin/inbox?c=${current.chat.id}`}
                  className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                >
                  <ExternalLink className="h-4 w-4" /> Full chat
                </Link>
              )}
            </div>
            <p className="hidden text-xs leading-relaxed text-slate-400 lg:block">
              Keys: 1–7 decide · L logged a call · S skip · ← back · R reply · W WhatsApp · N note · U undo · C client card
            </p>
          </aside>
        </div>
      )}

      {moreOpen && current && (
        <div className="fixed inset-0 z-50 flex items-end bg-black/30 lg:hidden" onClick={() => setMoreOpen(false)}>
          <div
            className="w-full space-y-2 rounded-t-2xl bg-white p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-slate-900">{current.name}</p>
              <button onClick={() => setMoreOpen(false)} aria-label="Close" className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-slate-500">
                <X className="h-5 w-5" />
              </button>
            </div>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="Note: what you're waiting for, or what was said"
              className="min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm focus:border-slate-400 focus:outline-none"
            />
            <p className="text-xs text-slate-500">The note goes with Called, Checking or a ping. Type it, then pick one below or on the bar.</p>
            <div className="grid grid-cols-2 gap-2">
              <SheetButton icon={Clock} label="Ping in 3 days" onClick={() => decide(DECISIONS[0])} />
              <SheetButton icon={Clock} label="Ping in a week" onClick={() => decide(DECISIONS[1])} />
              <SheetButton icon={Clock} label="Ping in a month" onClick={() => decide(DECISIONS[2])} />
              <SheetButton icon={Search} label="Checking for them" onClick={() => decide(DECISIONS[3])} />
              <SheetButton icon={Phone} label="I called them" onClick={() => { setMoreOpen(false); void logCall() }} />
              <SheetButton icon={UserRound} label="Client card" onClick={() => { setMoreOpen(false); setDrawer(true) }} disabled={!lead} />
              {current.chat && (
                <Link href={`/admin/inbox?c=${current.chat.id}`} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-medium text-slate-800">
                  <ExternalLink className="h-4 w-4 shrink-0" /> Full chat
                </Link>
              )}
              <SheetButton icon={ArrowLeft} label="Previous person" onClick={() => { setMoreOpen(false); back() }} />
            </div>
          </div>
        </div>
      )}

      {undo && (
        <div className="fixed inset-x-0 bottom-4 z-50 flex justify-center px-4">
          <div className="flex items-center gap-3 rounded-xl bg-slate-900 px-4 py-3 text-sm text-white shadow-lg">
            <span>{undo.label}</span>
            <button onClick={undoLast} className="inline-flex items-center gap-1 font-semibold text-emerald-300 hover:text-emerald-200">
              <Undo2 className="h-4 w-4" /> Undo
            </button>
          </div>
        </div>
      )}

      {booking && current && lead && (
        <BookViewingModal
          lead={lead}
          stage="VIEWING_BOOKED"
          onClose={() => setBooking(false)}
          onBooked={() => {
            toast({ title: `${current.name} → ${stageLabel('VIEWING_BOOKED', current.market)}`, description: 'On the Deals board now.' })
            setBooking(false)
            removeCurrent()
          }}
        />
      )}

      {drawer && lead && (
        <LeadDrawer
          lead={lead}
          onClose={() => setDrawer(false)}
          onChanged={() => { if (current) void loadOne(current) }}
        />
      )}
    </div>
  )
}

/**
 * What someone with no chat actually said: the form they sent (the client's
 * notes) and their history, newest last like a chat.
 */
function History({ lead }: { lead: Lead | null }) {
  if (!lead) return null
  const contacts = [...(lead.contacts ?? [])].slice(0, 8).reverse()
  return (
    <div className="space-y-2">
      {lead.notes && (
        <div className="flex justify-start">
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-white px-3 py-2 text-sm text-slate-900 shadow-sm">
            <span className="mb-1 block text-xs font-medium text-slate-500">What they sent</span>
            {lead.notes}
          </div>
        </div>
      )}
      {contacts.map((c) => {
        const theirs = c.outcome === 'Inbound'
        return (
          <div key={c.id} className={`flex ${theirs ? 'justify-start' : 'justify-end'}`}>
            <div className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${theirs ? 'bg-white text-slate-900 shadow-sm' : 'bg-slate-200 text-slate-900'}`}>
              <span className="mb-1 block text-xs font-medium text-slate-500">
                {c.channel === 'NOTE' ? (theirs ? 'They wrote' : 'Note') : c.channel.toLowerCase()} · {clock(c.contactedAt)}
              </span>
              {c.body}
            </div>
          </div>
        )
      })}
      {!lead.notes && contacts.length === 0 && <p className="py-6 text-center text-sm text-slate-400">Nothing on file yet.</p>}
    </div>
  )
}

// ── Owners ────────────────────────────────────────────────────────────────────

interface Submission {
  id: string
  createdAt: string
  source: string
  conversationId: string | null
  sellerName: string
  sellerPhone: string
  sellerEmail: string | null
  preferredContact: string | null
  title: string
  description: string | null
  extraDetails: string | null
  unitKind: string
  intent: string
  bedrooms: number | null
  bathrooms: number | null
  areaSqm: number | null
  floor: number | null
  price: number | null
  currency: string
  negotiable: boolean
  city: string | null
  neighborhood: string | null
  caza: string | null
  locationUrl: string | null
  images: string[]
  wantsPhotoVisit: boolean
}

/**
 * Sort, both halves: people who need an answer, and owners offering a
 * property (owner submissions, admin only). One page, so the menu has one
 * badge for "things waiting on a decision".
 */
export function SortView() {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [tab, setTab] = useState<'people' | 'planned' | 'owners'>('people')
  const [owners, setOwners] = useState<Submission[] | null>(null)

  const loadOwners = useCallback(async () => {
    try {
      const res = await fetch(`${apiUrl}/api/crm/pipeline/sort/submissions`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(20_000) })
      setOwners(res.ok ? ((await res.json()).data ?? []) : [])
    } catch {
      setOwners([])
    }
  }, [apiUrl])
  useEffect(() => { void loadOwners() }, [loadOwners])

  const tabBtn = (key: typeof tab, label: string, n?: number) => (
    <button
      key={key}
      onClick={() => setTab(key)}
      className={`min-h-8 rounded-md px-2.5 sm:px-3 ${tab === key ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'}`}
    >
      {label}{n ? <span className={tab === key ? ' text-white/70' : ' text-slate-400'}> {n}</span> : null}
    </button>
  )
  const switcher = (
    <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-sm">
      {tabBtn('people', 'People')}
      {tabBtn('planned', 'Planned')}
      {(tab === 'owners' || (owners?.length ?? 0) > 0) && tabBtn('owners', 'Owners', owners?.length)}
    </div>
  )

  if (tab === 'planned') return <PlannedView switcher={switcher} />
  return tab === 'people'
    ? <PeopleSort switcher={switcher} />
    : <OwnerSort switcher={switcher} owners={owners} setOwners={setOwners} reload={loadOwners} />
}

// ── Planned ───────────────────────────────────────────────────────────────────

interface PlannedRow { id: string; name: string; market: LeadMarket; phone: string | null; at: string; note: string | null }
interface Planned {
  done: Array<{ leadId: string; name: string; market: LeadMarket; label: string; at: string; by: string | null }>
  later: PlannedRow[]
  hold: Array<PlannedRow & { kind: HoldKind }>
}

/** "Today", "Tomorrow", "Thu 12 Dec". */
const dayName = (iso: string) => {
  const d = new Date(iso)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(d) - start(new Date())) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Tomorrow'
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
}

/**
 * What Sort has decided, read back from the database: what was done today
 * (by anyone, from the audit log), who comes back on which day and why, and
 * who is on hold. So a decision is never just "gone from the queue".
 */
function PlannedView({ switcher }: { switcher: React.ReactNode }) {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [data, setData] = useState<Planned | null>(null)
  const [error, setError] = useState(false)
  const [section, setSection] = useState<'done' | 'later' | 'hold'>('later')

  const load = useCallback(async () => {
    setError(false)
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    try {
      const res = await fetch(`${apiUrl}/api/crm/pipeline/sort/planned?since=${encodeURIComponent(midnight.toISOString())}`, {
        credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error()
      setData((await res.json()).data)
    } catch {
      setError(true)
    }
  }, [apiUrl])
  // Again a moment later: a decision made just before switching here is still
  // on its way to the server when this first read goes out.
  useEffect(() => {
    void load()
    const t = setTimeout(() => { void load() }, 2500)
    return () => clearTimeout(t)
  }, [load])

  // Pings grouped by the day they come back.
  const days: Array<[string, PlannedRow[]]> = []
  for (const row of data?.later ?? []) {
    const name = dayName(row.at)
    const last = days[days.length - 1]
    if (last && last[0] === name) last[1].push(row)
    else days.push([name, [row]])
  }

  const tabs: Array<[typeof section, string, number]> = [
    ['done', 'Done today', data?.done.length ?? 0],
    ['later', 'Ping later', data?.later.length ?? 0],
    ['hold', 'On hold', data?.hold.length ?? 0],
  ]

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3 pb-[env(safe-area-inset-bottom)]">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex items-center gap-3">
          <h1 className="text-lg font-semibold text-slate-900">Sort</h1>
          {switcher}
        </div>
        <button onClick={() => void load()} className="min-h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50">
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        {tabs.map(([key, label, n]) => (
          <button
            key={key}
            onClick={() => setSection(key)}
            className={`flex min-h-14 flex-col items-center justify-center rounded-lg border text-sm font-medium ${
              section === key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-700'
            }`}
          >
            <span className="text-lg leading-tight">{data ? n : '–'}</span>
            <span className={`text-xs ${section === key ? 'text-white/70' : 'text-slate-500'}`}>{label}</span>
          </button>
        ))}
      </div>

      {error ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          Could not load. <button className="underline" onClick={() => void load()}>Try again</button>
        </div>
      ) : !data ? (
        <div className="flex justify-center py-16 text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : section === 'done' ? (
        data.done.length === 0 ? <Empty text="Nothing decided yet today." /> : (
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {data.done.map((d) => (
              <PlannedItem
                key={`${d.leadId}:${d.label}`}
                id={d.leadId} name={d.name} market={d.market}
                right={new Date(d.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                line={`${d.label}${d.by ? ` · ${d.by}` : ''}`}
              />
            ))}
          </ul>
        )
      ) : section === 'later' ? (
        days.length === 0 ? <Empty text="Nobody is waiting for a ping." /> : (
          <div className="space-y-3">
            {days.map(([day, rows]) => (
              <div key={day}>
                <p className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{day} <span className="font-normal">· {rows.length}</span></p>
                <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
                  {rows.map((r) => (
                    <PlannedItem key={r.id} id={r.id} name={r.name} market={r.market} phone={r.phone}
                      right={new Date(r.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                      line={r.note || 'No note'} />
                  ))}
                </ul>
              </div>
            ))}
            <p className="px-1 text-xs text-slate-500">Each comes back to People on its day. A message from them brings them back sooner.</p>
          </div>
        )
      ) : (
        data.hold.length === 0 ? <Empty text="Nobody is on hold." /> : (
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {data.hold.map((r) => (
              <PlannedItem key={r.id} id={r.id} name={r.name} market={r.market} phone={r.phone}
                right={`since ${dayName(r.at)}`}
                line={holdLabel(r.kind, r.note)} />
            ))}
          </ul>
        )
      )}
    </div>
  )
}

function Empty({ text }: { text: string }) {
  return <p className="rounded-xl border border-dashed border-slate-200 bg-white py-12 text-center text-sm text-slate-500">{text}</p>
}

function PlannedItem({
  id, name, market, line, right, phone,
}: { id: string; name: string; market: LeadMarket; line: string; right: string; phone?: string | null }) {
  return (
    <li className="flex items-center gap-2 px-3">
      <Link href={`/admin/clients?lead=${id}`} className="flex min-h-14 min-w-0 flex-1 flex-col justify-center py-2">
        <span className="flex items-center gap-1.5 text-sm font-medium text-slate-900">
          <span className="truncate">{name}</span>
          <span className="shrink-0 text-xs">{MARKET_META[market].label.split(' ')[0]}</span>
        </span>
        <span className="truncate text-xs text-slate-500">{line}</span>
      </Link>
      <span className="shrink-0 text-xs text-slate-400">{right}</span>
      {phone && (
        <a href={`tel:${dial(phone)}`} aria-label={`Call ${name}`} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100">
          <Phone className="h-4 w-4" />
        </a>
      )}
    </li>
  )
}

function OwnerSort({
  switcher, owners, setOwners, reload,
}: {
  switcher: React.ReactNode
  owners: Submission[] | null
  setOwners: React.Dispatch<React.SetStateAction<Submission[] | null>>
  reload: () => Promise<void>
}) {
  const apiUrl = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL || '')
  const [index, setIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const current = owners?.[index] ?? null
  useEffect(() => { setNote('') }, [current?.id])

  const total = owners?.length ?? 0
  const skip = useCallback(() => { if (total) setIndex((i) => (i + 1) % total) }, [total])
  const back = useCallback(() => { if (total) setIndex((i) => (i - 1 + total) % total) }, [total])

  /** Review (IN_REVIEW) or reject (REJECTED): either way it leaves the queue. */
  const decide = useCallback(async (status: 'IN_REVIEW' | 'REJECTED') => {
    if (!current || busy) return
    if (status === 'REJECTED' && !window.confirm(`Reject "${current.title}" from ${current.sellerName}?\n\nIt stays on the Owner submissions page under Rejected.`)) return
    setBusy(true)
    try {
      const res = await fetch(`${apiUrl}/api/submissions/${current.id}`, {
        method: 'PATCH', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, ...(note.trim() ? { adminNotes: note.trim().slice(0, 2000) } : {}) }),
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error()
      toast({
        title: status === 'IN_REVIEW' ? `${current.sellerName}: in review` : `${current.sellerName}: rejected`,
        description: status === 'IN_REVIEW' ? 'On the Owner submissions page under In review, to price and publish.' : undefined,
      })
      const id = current.id
      setOwners((list) => list?.filter((x) => x.id !== id) ?? list)
      setIndex((i) => (i >= total - 1 ? 0 : i))
    } catch {
      alert('That did not save. Try again.')
    } finally {
      setBusy(false)
    }
  }, [apiUrl, current, busy, note, total, setOwners])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) { if (e.key === 'Escape') t.blur(); return }
      if (e.key === '1') { e.preventDefault(); void decide('IN_REVIEW') }
      else if (e.key === '7') { e.preventDefault(); void decide('REJECTED') }
      else if (e.key === 's' || e.key === 'ArrowRight') { e.preventDefault(); skip() }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); back() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [decide, skip, back])

  const facts = current ? [
    current.intent === 'FOR_RENT' ? 'For rent' : 'For sale',
    current.unitKind.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()),
    current.bedrooms != null ? `${current.bedrooms} bed` : null,
    current.bathrooms != null ? `${current.bathrooms} bath` : null,
    current.areaSqm ? `${current.areaSqm} m²` : null,
    current.floor != null ? `Floor ${current.floor}` : null,
    current.price ? `${money(current.price, current.currency)}${current.negotiable ? ' (negotiable)' : ''}` : 'No price given',
    [current.neighborhood, current.city, current.caza].filter(Boolean).join(', ') || null,
    current.wantsPhotoVisit ? 'Wants us to take photos' : null,
    current.source === 'CHAT' ? 'Offered on chat' : 'Website form',
  ].filter((x): x is string => Boolean(x)) : []

  return (
    <div className="mx-auto flex h-[calc(100dvh-6rem)] max-w-7xl flex-col gap-3 sm:h-[calc(100dvh-6.5rem)] lg:h-[calc(100dvh-9rem)]">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto">
          <div className="flex items-center gap-3">
            <h1 className="text-lg font-semibold text-slate-900">Sort</h1>
            {switcher}
          </div>
          <p className="text-xs text-slate-500">
            {owners === null ? 'Loading…' : total === 0 ? 'No owner submissions waiting.' : `${total} owner${total === 1 ? '' : 's'} offering a property`}
          </p>
        </div>
        <Link href="/admin/submissions" className="min-h-9 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
          All submissions
        </Link>
      </div>

      {owners === null ? (
        <div className="flex flex-1 items-center justify-center text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : !current ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <CheckCircle2 className="h-12 w-12 text-emerald-500" />
          <p className="text-lg font-semibold text-slate-900">No owners waiting</p>
          <button onClick={() => void reload()} className="min-h-11 rounded-lg border border-slate-200 bg-white px-4 text-sm hover:bg-slate-50">Check again</button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
          <section className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-xl border border-slate-200 bg-white">
            <header className="border-b border-slate-100 px-4 py-3">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-base font-semibold text-slate-900">{current.title}</p>
                  <p className="text-sm text-slate-600">
                    {current.sellerName} ·{' '}
                    <a href={`tel:${dial(current.sellerPhone)}`} className="underline">{dial(current.sellerPhone)}</a>
                    {current.sellerEmail && <> · <a href={`mailto:${current.sellerEmail}`} className="underline">{current.sellerEmail}</a></>}
                    {current.preferredContact && <span className="text-slate-400"> · prefers {current.preferredContact}</span>}
                  </p>
                  <p className="text-xs text-slate-400">Sent {ago(current.createdAt)}</p>
                </div>
                <span className="shrink-0 text-xs text-slate-400">{index + 1} / {total}</span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {facts.map((f) => <span key={f} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{f}</span>)}
              </div>
            </header>
            <div className="space-y-3 p-4">
              {current.images.length > 0 && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {current.images.slice(0, 9).map((src) => (
                    <a key={src} href={normalizeFileUrl(src)} target="_blank" rel="noopener noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={normalizeFileUrl(src)} alt="" loading="lazy" className="aspect-[4/3] w-full rounded-lg object-cover" />
                    </a>
                  ))}
                </div>
              )}
              {current.description && <p className="whitespace-pre-wrap text-sm text-slate-800">{current.description}</p>}
              {current.extraDetails && <p className="whitespace-pre-wrap text-sm text-slate-600">{current.extraDetails}</p>}
              {current.locationUrl && (
                <a href={current.locationUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm underline">
                  <ExternalLink className="h-3.5 w-3.5" /> Location
                </a>
              )}
            </div>
          </section>

          <aside className="flex shrink-0 flex-col gap-2 lg:w-72">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={2000}
              placeholder="Internal note (optional)"
              className="min-h-11 rounded-lg border border-slate-200 bg-white px-3 text-sm focus:border-slate-400 focus:outline-none"
            />
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-1">
              <button onClick={() => void decide('IN_REVIEW')} disabled={busy} className="col-span-2 inline-flex min-h-12 items-center gap-2 rounded-lg bg-slate-900 px-3 text-left text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-40 lg:col-span-1">
                <Search className="h-4 w-4 shrink-0" /><span className="flex-1">Worth it: start review</span>
                <kbd className="hidden text-xs text-slate-400 lg:inline">1</kbd>
              </button>
              <Link href={`/admin/submissions?open=${current.id}`} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-50">
                <ExternalLink className="h-4 w-4 shrink-0" /><span className="flex-1">Price &amp; publish</span>
              </Link>
              {current.conversationId && (
                <Link href={`/admin/inbox?c=${current.conversationId}`} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-50">
                  <MessageCircle className="h-4 w-4 shrink-0" /><span className="flex-1">Their chat</span>
                </Link>
              )}
              <button onClick={() => void decide('REJECTED')} disabled={busy} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-red-200 bg-white px-3 text-left text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-40">
                <ThumbsDown className="h-4 w-4 shrink-0" /><span className="flex-1">Reject</span>
                <kbd className="hidden text-xs text-slate-400 lg:inline">7</kbd>
              </button>
              <button onClick={back} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50 lg:hidden">
                <ArrowLeft className="h-4 w-4" /> Back
              </button>
              <button onClick={skip} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50">
                <SkipForward className="h-4 w-4 shrink-0" /><span className="flex-1 text-left">Skip for now</span>
                <kbd className="hidden text-xs text-slate-400 lg:inline">S</kbd>
              </button>
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}
