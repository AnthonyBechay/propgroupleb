'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Loader2, CalendarCheck, Clock, Search, ThumbsDown, Trash2, SkipForward, Send,
  MessageCircle, Instagram, Bot, UserRound, CheckCircle2, Undo2, ExternalLink, ArrowLeft,
} from 'lucide-react'
import { normalizeApiUrl, normalizeFileUrl } from '@/lib/utils/api-url'
import { toast } from '@/components/ui/toast'
import { BookViewingModal } from './BookViewingModal'
import { LeadDrawer } from './LeadDrawer'
import { MARKET_META, TYPE_LABELS, intentsOf, stageLabel, type Lead, type PipelineClient } from './types'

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

export function SortView() {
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
  const [undo, setUndo] = useState<{ client: SortClient; at: number; label: string } | null>(null)
  const pending = useRef<{ client: SortClient; body: Record<string, unknown>; timer: ReturnType<typeof setTimeout> } | null>(null)
  const chatEnd = useRef<HTMLDivElement>(null)
  const replyBox = useRef<HTMLTextAreaElement>(null)
  const touchX = useRef<number | null>(null)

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
  useEffect(() => { setReply(''); setNote('') }, [current?.id])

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
      if (e.key === 'c') { e.preventDefault(); if (loaded?.lead) setDrawer(true) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [booking, drawer, openBooking, decide, skip, back, undoLast, loaded])

  // ── Render ─────────────────────────────────────────────────────────────────
  const total = queue?.length ?? 0
  const lead = loaded?.lead ?? null
  const thread = loaded?.thread ?? null
  const meeting = current?.market !== 'LEBANON'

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
          <h1 className="text-lg font-semibold text-slate-900">Sort</h1>
          <p className="text-xs text-slate-500">
            {queue === null ? 'Loading…' : total === 0 ? 'Nobody waiting on a decision.' : `${total} to sort${doneCount ? ` · ${doneCount} done` : ''}`}
          </p>
        </div>
        <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-sm">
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
        <Link href="/admin/crm" className="min-h-9 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
          Board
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
            <Link href="/admin/crm" className="inline-flex min-h-11 items-center rounded-lg bg-slate-900 px-4 text-sm text-white">Go to the board</Link>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
          {/* The person and their chat */}
          <section
            className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white"
            onTouchStart={(e) => { touchX.current = e.touches[0]?.clientX ?? null }}
            onTouchEnd={(e) => {
              const start = touchX.current
              touchX.current = null
              const end = e.changedTouches[0]?.clientX
              if (start == null || end == null) return
              if (start - end > 80) skip()
              else if (end - start > 80) back()
            }}
          >
            <header className={`border-b border-slate-100 px-4 py-3 ${current.flag ? 'bg-red-50' : ''}`}>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-semibold text-slate-900">{current.name}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] ${MARKET_META[current.market].cls}`}>{MARKET_META[current.market].label}</span>
                    {current.chat?.channel === 'INSTAGRAM'
                      ? <Instagram className="h-4 w-4 text-pink-600" />
                      : current.chat ? <MessageCircle className="h-4 w-4 text-emerald-600" /> : null}
                    <span className="text-xs text-slate-400">{ago(current.lastActivity)}</span>
                  </div>
                  <p className={`mt-0.5 text-sm ${current.bucket === 'TO_ANSWER' ? 'text-red-700' : 'text-amber-700'}`}>{current.why}</p>
                  {current.flag && <p className="text-xs text-red-700">Flagged{current.flag.note ? `: ${current.flag.note}` : ''}{current.flag.by ? ` · ${current.flag.by}` : ''}</p>}
                  {current.adLabel && <p className="truncate text-xs text-slate-500">From the ad: {current.adLabel}</p>}
                </div>
                <span className="shrink-0 text-xs text-slate-400">{index + 1} / {total}</span>
              </div>
              {chips.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {chips.map((c) => <span key={c} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{c}</span>)}
                </div>
              )}
              {lead?.notes && <p className="mt-2 line-clamp-2 text-xs text-slate-500">Notes: {lead.notes}</p>}
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50 px-3 py-3">
              {!loaded ? (
                <div className="flex h-full items-center justify-center text-slate-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
              ) : !current.chat ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-slate-500">
                  <p>No chat with {current.name}: they came in through a {current.source === 'FACEBOOK_AD' ? 'lead form' : 'website enquiry'}.</p>
                  {lead?.phone && <a href={`tel:${lead.phone}`} className="font-medium text-slate-900 underline">Call {lead.phone}</a>}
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
                        <span className="mt-1 flex items-center justify-end gap-1 text-[11px] text-slate-500">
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
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendReply() } }}
                      rows={2}
                      placeholder={`Reply to ${current.name}… (Enter sends and moves on)`}
                      className="min-h-11 flex-1 resize-none rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-slate-400 focus:outline-none"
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

          {/* Decisions */}
          <aside className="flex shrink-0 flex-col gap-2 lg:w-72">
            <input
              id="sort-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="Note for ping / checking (optional)"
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
                  <kbd className="hidden text-[11px] text-slate-400 lg:inline">1</kbd>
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
                    <kbd className="hidden text-[11px] text-slate-400 lg:inline">{d.key}</kbd>
                  </button>
                )
              })}
              <button onClick={back} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50 lg:hidden">
                <ArrowLeft className="h-4 w-4" /> Back
              </button>
              <button onClick={skip} className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50">
                <SkipForward className="h-4 w-4 shrink-0" />
                <span className="flex-1 text-left">Skip for now</span>
                <kbd className="hidden text-[11px] text-slate-400 lg:inline">S</kbd>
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
            <p className="hidden text-[11px] leading-relaxed text-slate-400 lg:block">
              Keys: 1–7 decide · S skip · ← back · R reply · N note · U undo · C client card
            </p>
          </aside>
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
