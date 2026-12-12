'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Bot, Clock, FileText, Flag, Instagram, Loader2, MessageCircle, MessagesSquare, Moon, PauseCircle, Phone, PhoneCall, Search } from 'lucide-react'
import { API_URL, adminGet } from '@/lib/api/use-admin-data'
import { PageHeader } from '@/components/admin/ui/layout'
import { cn } from '@/lib/utils'
import { AssigneePicker, useTeam } from './Assignees'
import { ClientMoveButton } from './ClientMove'
import { LeadDrawer } from './LeadDrawer'
import { WhatsAppLink } from './WhatsAppLink'
import { callTimeLabel } from './FreeCall'
import { MARKET_META, type Lead, type PipelineClient } from './types'

/**
 * Everyone we are in the middle of something with, and what that something is.
 *
 * Sort asks "what do we do with this person?" one at a time, and they leave it
 * once decided. This is where they went: what we owe them, what we are checking,
 * who we are talking to, who to ping and when. It reads the same pipeline as
 * Sort, so nobody is ever in neither place.
 */

type GroupKey = 'SENDING' | 'CHECKING' | 'TALKING' | 'LATER' | 'PARKED' | 'ASSISTANT' | 'QUIET'

const GROUPS: Array<{ key: GroupKey; label: string; hint: string; icon: React.ComponentType<{ className?: string }>; tint: string }> = [
  { key: 'SENDING', label: 'To send', hint: 'Documents or details they are waiting for', icon: FileText, tint: 'text-violet-600' },
  { key: 'CHECKING', label: 'Checking', hint: 'We are finding something out for them', icon: Search, tint: 'text-violet-600' },
  { key: 'TALKING', label: 'Talking', hint: 'One of us wrote last. Waiting for their answer', icon: MessagesSquare, tint: 'text-amber-600' },
  { key: 'LATER', label: 'Planned', hint: 'A call is booked, or they are to be pinged on a date', icon: Clock, tint: 'text-sky-600' },
  { key: 'PARKED', label: 'Parked', hint: 'Waiting on something before the next step', icon: PauseCircle, tint: 'text-slate-500' },
  { key: 'ASSISTANT', label: 'Assistant', hint: 'The assistant is talking to them', icon: Bot, tint: 'text-emerald-600' },
  { key: 'QUIET', label: 'Gone quiet', hint: 'Stopped answering. Back by themselves when they write', icon: Moon, tint: 'text-slate-400' },
]

function groupOf(c: PipelineClient): GroupKey | null {
  switch (c.bucket) {
    case 'ON_HOLD': return c.hold?.kind ?? 'CHECKING'
    case 'WITH_YOU': return 'TALKING'
    case 'PING_LATER': return 'LATER'
    case 'ASSISTANT': return 'ASSISTANT'
    case 'QUIET': return 'QUIET'
    default: return null // To answer: that is Sort.
  }
}

const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
const agoLabel = (iso: string) => {
  const d = daysSince(iso)
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`
}

/** The date that matters for this person, and whether it has been too long. */
function timing(c: PipelineClient, group: GroupKey): { text: string; late: boolean } {
  if (group === 'LATER' && c.pingAt) {
    return c.isCall
      ? { text: `Call ${callTimeLabel(c.pingAt)}`, late: false }
      : { text: `Ping ${new Date(c.pingAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`, late: false }
  }
  if (c.hold) return { text: `Since ${agoLabel(c.hold.at)}`, late: group !== 'PARKED' && daysSince(c.hold.at) >= 2 }
  return { text: `Last contact ${agoLabel(c.lastActivity)}`, late: group === 'TALKING' && daysSince(c.lastActivity) >= 3 }
}

export function FollowingView() {
  const router = useRouter()
  const team = useTeam()
  const [rows, setRows] = useState<PipelineClient[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [show, setShow] = useState<GroupKey | 'ALL'>('ALL')
  const [who, setWho] = useState('all')
  const [search, setSearch] = useState('')
  const [openLead, setOpenLead] = useState<Lead | null>(null)

  const load = useCallback(async () => {
    try {
      setRows(await adminGet<PipelineClient[]>('/api/crm/pipeline'))
      setFailed(false)
    } catch { setFailed(true) }
  }, [])
  useEffect(() => {
    void load()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load() }, 60_000)
    return () => clearInterval(timer)
  }, [load])

  const openClient = useCallback(async (id: string) => {
    const res = await fetch(`${API_URL}/api/crm/${id}`, { credentials: 'include', cache: 'no-store' }).catch(() => null)
    if (res?.ok) setOpenLead((await res.json()).data ?? null)
    else alert('Could not open this client. Check your connection and try again.')
  }, [])

  // After an edit: the same card, fresh — unless it was closed meanwhile.
  const refreshOpen = useCallback(async (id: string) => {
    const lead = await adminGet<Lead>(`/api/crm/${id}`).catch(() => null)
    if (lead) setOpenLead((prev) => (prev?.id === id ? lead : prev))
  }, [])

  const matching = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (rows ?? []).filter((c) =>
      (who === 'all' || (who === 'none' ? !c.assignees?.length : c.assignees?.includes(who))) &&
      (!needle || [c.name, c.phone, c.hold?.note, c.reason, c.askingFor, c.chat?.lastPreview].some((v) => v?.toLowerCase().includes(needle)))
    )
  }, [rows, who, search])

  const byGroup = useMemo(() => {
    const map = new Map<GroupKey, PipelineClient[]>(GROUPS.map((g) => [g.key, []]))
    for (const c of matching) { const g = groupOf(c); if (g) map.get(g)!.push(c) }
    const at = (iso?: string | null) => (iso ? new Date(iso).getTime() : 0)
    // Longest wait first; planned ones by their date; the assistant's newest first.
    for (const k of ['SENDING', 'CHECKING', 'PARKED'] as const) map.get(k)!.sort((a, b) => at(a.hold?.at) - at(b.hold?.at))
    map.get('TALKING')!.sort((a, b) => at(a.lastActivity) - at(b.lastActivity))
    map.get('LATER')!.sort((a, b) => at(a.pingAt) - at(b.pingAt))
    for (const k of ['ASSISTANT', 'QUIET'] as const) map.get(k)!.sort((a, b) => at(b.lastActivity) - at(a.lastActivity))
    return map
  }, [matching])

  const toAnswer = matching.filter((c) => c.bucket === 'TO_ANSWER').length
  // "All" is what people are doing; the assistant's chats and the silent ones are a tap away.
  const visible = GROUPS.filter((g) => (show === 'ALL' ? g.key !== 'ASSISTANT' && g.key !== 'QUIET' : g.key === show))
  const total = visible.reduce((n, g) => n + byGroup.get(g.key)!.length, 0)
  const allCount = GROUPS.filter((g) => g.key !== 'ASSISTANT' && g.key !== 'QUIET').reduce((n, g) => n + byGroup.get(g.key)!.length, 0)

  return (
    <div className="space-y-4">
      <PageHeader className="mb-0" title="Following up" description="Everyone you are in the middle of something with. Clients with a viewing booked or later are in Deals." />

      {toAnswer > 0 && (
        <Link href="/admin/crm/sort" className="flex min-h-11 items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-800 hover:bg-red-100">
          <span className="flex-1"><strong>{toAnswer}</strong> {toAnswer === 1 ? 'person is' : 'people are'} waiting for an answer from you. Answer them in Sort.</span>
        </Link>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search" placeholder="Search name, number, note or message"
            className="min-h-11 w-full rounded-lg border border-slate-200 bg-white pl-9 pr-3 text-base focus:outline-none focus:ring-2 focus:ring-slate-900/10 sm:text-sm" />
        </div>
        {team.length > 1 && (
          <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="Whose clients" className="min-h-11 rounded-lg border border-slate-200 bg-white px-3 text-base text-slate-700 sm:text-sm">
            <option value="all">Everyone&apos;s clients</option>
            {team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            <option value="none">Nobody assigned</option>
          </select>
        )}
      </div>

      <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="group" aria-label="Show">
        {[{ key: 'ALL' as const, label: 'All', n: allCount }, ...GROUPS.map((g) => ({ key: g.key, label: g.label, n: byGroup.get(g.key)!.length }))].map((t) => (
          <button key={t.key} type="button" aria-pressed={show === t.key} onClick={() => setShow(t.key)}
            className={cn('inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium',
              show === t.key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50')}>
            {t.label} <span className={show === t.key ? 'text-white/70' : 'text-slate-400'}>{t.n}</span>
          </button>
        ))}
      </div>

      {failed && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          Could not load. <button className="underline" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {rows === null ? (
        !failed && <div className="flex justify-center py-20 text-slate-400"><Loader2 className="h-6 w-6 animate-spin" /></div>
      ) : total === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-200 bg-white py-14 text-center text-sm text-slate-500">
          {search || who !== 'all' ? 'Nobody matches.' : 'Nobody here right now.'}
        </p>
      ) : visible.map((g) => {
        const list = byGroup.get(g.key)!
        if (!list.length) return null
        return (
          <section key={g.key} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <header className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
              <g.icon className={cn('h-4 w-4 shrink-0', g.tint)} />
              <h2 className="text-sm font-semibold text-slate-900">{g.label}</h2>
              <span className="text-sm text-slate-400">{list.length}</span>
              <span className="ml-1 truncate text-xs text-slate-500 max-sm:hidden">{g.hint}</span>
            </header>
            <ul className="divide-y divide-slate-100">
              {list.map((c) => {
                const when = timing(c, g.key)
                // What we wrote down about them; without it, the last message.
                const note = c.hold?.note ?? (g.key === 'LATER' && !c.isCall ? c.reason : null)
                return (
                  <li key={c.id} onClick={() => void openClient(c.id)} className={cn('flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-slate-50', c.flag && 'bg-red-50/60')}>
                    <div className="min-w-0 flex-1 basis-64">
                      <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-900">
                        {c.chat?.channel === 'INSTAGRAM' ? <Instagram className="h-4 w-4 shrink-0 text-pink-600" />
                          : c.chat ? <MessageCircle className="h-4 w-4 shrink-0 text-emerald-600" /> : <Phone className="h-4 w-4 shrink-0 text-slate-400" />}
                        <button type="button" className="truncate text-left hover:underline" onClick={(e) => { e.stopPropagation(); void openClient(c.id) }}>{c.name}</button>
                        <span className="shrink-0 text-xs font-normal" title={MARKET_META[c.market].label}>{MARKET_META[c.market].label.split(' ')[0]}</span>
                        {c.flag && <Flag className="h-3.5 w-3.5 shrink-0 text-red-600" aria-label="Flagged" />}
                      </p>
                      {note
                        ? <p className="mt-0.5 text-sm text-slate-800">{note}</p>
                        : <p className="mt-0.5 truncate text-sm text-slate-500">{c.chat?.lastPreview ?? c.askingFor ?? 'No messages'}</p>}
                    </div>
                    <span className={cn('inline-flex items-center gap-1 text-xs', when.late ? 'font-semibold text-amber-700' : 'text-slate-500')}>
                      {c.isCall && <PhoneCall className="h-3.5 w-3.5 text-emerald-700" />}{when.text}
                    </span>
                    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <AssigneePicker leadId={c.id} value={c.assignees ?? []} team={team} onChanged={() => void load()} size={22} />
                      {c.chat && (
                        <Link href={`/admin/inbox?lead=${c.id}`} title="Open the chat here" aria-label={`Open the chat with ${c.name}`}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-900">
                          <MessagesSquare className="h-4 w-4" />
                        </Link>
                      )}
                      <WhatsAppLink phone={c.phone} name={c.name} />
                      <ClientMoveButton
                        lead={{ id: c.id, name: c.name, market: c.market, type: c.type, flaggedAt: c.flag?.at, holdAt: c.hold?.at, holdKind: c.hold?.kind, assignees: c.assignees }}
                        team={team}
                        onAssigned={() => void load()}
                        onMoved={() => void load()}
                        buttonClassName="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                      />
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}

      {openLead && (
        <LeadDrawer
          lead={openLead}
          onClose={() => setOpenLead(null)}
          onChanged={() => { void load(); void refreshOpen(openLead.id) }}
          onOpenChat={(id) => router.push(`/admin/inbox?lead=${id}`)}
        />
      )}
    </div>
  )
}
