'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Calendar, Handshake, Check, X, ChevronDown, Clock, VolumeX, Moon, Flag, Search, PauseCircle, PlayCircle, FileText,
} from 'lucide-react'
import { AssignList, type TeamMember } from './Assignees'
import { type Deal, type HoldKind, type OpportunityStage, BOARD_DEAL_COLUMNS, dealColumnOf, stageLabel } from './types'
import type { StartStage } from './BookViewingModal'

/**
 * The menus on deal and client cards, shared by the deals board, the client
 * card and the chat header (via ClientMove). They used to live inside the board.
 */

/**
 * Where a person can go: onto a property deal at a stage (which asks for
 * the property), snoozed for some days, or off the board as noise / not interested.
 */
export type ClientMove = StartStage | 'NOISE' | 'QUIET' | 'LOST' | 'FLAG' | 'UNFLAG' | `PING:${number}`
  | `HOLD:${HoldKind}` | 'UNHOLD'

/**
 * The shell every card menu shares. It floats over the page (position: fixed)
 * because the board's columns scroll, and an absolute menu was cut off at their
 * edge. On a phone it is a sheet from the bottom instead: a tap nudges the
 * page's scroll, and a floating menu that closes on scroll was gone before a
 * thumb could reach it.
 */
export function MenuShell({
  label, height, children, buttonClassName,
}: {
  label: React.ReactNode
  /** Replaces the small card-sized button, for a menu in a toolbar. */
  buttonClassName?: string
  /** Roughly how tall the menu is, to open it upwards when it would not fit below. */
  height: number
  children: (close: () => void) => React.ReactNode
}) {
  const [at, setAt] = useState<{ top: number; left: number } | 'sheet' | null>(null)
  const open = at !== null
  const ref = useRef<HTMLDivElement>(null)
  // The menu itself is rendered on <body>: inside the client card a sticky tab
  // bar on the same layer as the header covered it ("Find matches" sat on top
  // of Move), and any scroll container would clip it the same way.
  const pop = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setAt(null)
  const toggle = () => {
    if (open) { setAt(null); return }
    if (window.innerWidth < 640) { setAt('sheet'); return }
    const r = button.current?.getBoundingClientRect()
    if (!r) return
    const width = 256
    const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))
    const top = r.bottom + 4 + height < window.innerHeight ? r.bottom + 4 : Math.max(8, r.top - 4 - height)
    setAt({ top, left })
  }
  useEffect(() => {
    if (!open) return
    const outside = (e: MouseEvent) => {
      const t = e.target as Node
      if (!ref.current?.contains(t) && !pop.current?.contains(t)) setAt(null)
    }
    document.addEventListener('mousedown', outside)
    if (at === 'sheet') return () => document.removeEventListener('mousedown', outside)
    // The floating menu is placed once; if the page moves, it would point at nothing.
    // Scrolling inside the menu itself (a short screen) is not the page moving.
    const scrolled = (e: Event) => { if (!pop.current?.contains(e.target as Node)) close() }
    window.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', outside)
      window.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('resize', close)
    }
  }, [open, at])

  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()}>
      <button
        ref={button}
        onClick={toggle}
        aria-expanded={open}
        className={buttonClassName ?? 'min-h-7 px-2 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1'}
      >
        {label} <ChevronDown className="h-3 w-3" />
      </button>
      {open && createPortal(
        // Clicks inside must not reach the card under it (which opens the client).
        <div onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
          {at === 'sheet' && <div className="fixed inset-0 z-[90] bg-black/30" onClick={close} />}
          <div
            ref={pop}
            style={at !== 'sheet' && at ? at : undefined}
            className={at === 'sheet'
              ? 'fixed inset-x-0 bottom-0 z-[90] max-h-[85dvh] overflow-y-auto rounded-t-2xl bg-white p-3 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl'
              : 'fixed z-[90] w-64 max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg'}
          >
            {children(close)}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

const MENU_ITEM = 'w-full min-h-10 px-2.5 rounded-md text-left text-sm hover:bg-slate-100 active:bg-slate-200 flex items-start gap-2 disabled:cursor-default disabled:bg-slate-50 disabled:hover:bg-slate-50'
const MENU_GROUP = 'px-2.5 pt-2 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400 first:pt-1'

function MenuItem({ icon, title, hint, onClick, disabled, current }: {
  icon: React.ReactNode; title: string; hint?: string; onClick: () => void; disabled?: boolean; current?: boolean
}) {
  return (
    <button className={MENU_ITEM} onClick={onClick} disabled={disabled}>
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="flex-1">
        <span className={`block font-medium ${current ? 'text-slate-500' : 'text-slate-900'}`}>
          {title}
          {current && <span className="ml-1.5 rounded bg-slate-200 px-1 py-px text-[11px] font-semibold uppercase tracking-wide text-slate-600">Now</span>}
        </span>
        {hint && <span className="block text-xs text-slate-500">{hint}</span>}
      </span>
    </button>
  )
}

/** Red for the team: "someone look at this one". Same item in every menu. */
function FlagItem({ flagged, onPick }: { flagged: boolean; onPick: (to: 'FLAG' | 'UNFLAG') => void }) {
  return (
    <>
      <p className={MENU_GROUP}>Team</p>
      {flagged
        ? <MenuItem icon={<Flag className="h-4 w-4 text-slate-500" />} title="Remove the flag" hint="Checked — back to a normal card" onClick={() => onPick('UNFLAG')} />
        : <MenuItem icon={<Flag className="h-4 w-4 text-red-600" />} title="Flag for the team" hint="Shows red so someone checks it" onClick={() => onPick('FLAG')} />}
    </>
  )
}

/**
 * What to do next with a person. Three groups, in the order a conversation
 * goes: it becomes a deal, it waits, or it ends. It replaced a dropdown of
 * eleven entries that put "Met / discussed" next to "In 2 weeks".
 */
export function MoveMenu({
  meeting, supplyOnly, onPick, buttonClassName, flagged = false, held = null, assign,
}: {
  /** What the client is on hold for now, if anything — offers taking them off it. */
  held?: HoldKind | null
  /** Who looks after them, changed from the top of the menu. */
  assign?: { leadId: string; value: string[]; team: TeamMember[]; onChanged?: (next: string[]) => void }
  /** Abroad the next step is a meeting at the office; in Lebanon, a viewing. */
  meeting: boolean
  supplyOnly: boolean
  /** Whether the client is flagged for the team now. */
  flagged?: boolean
  onPick: (to: ClientMove) => void
  buttonClassName?: string
}) {
  return (
    <MenuShell label="Move" height={(supplyOnly ? 490 : 660) + (assign ? 28 + Math.ceil(assign.team.length / 2) * 40 : 0)} buttonClassName={buttonClassName}>
      {(close) => {
        const pick = (to: ClientMove) => { close(); onPick(to) }
        return (
          <>
            {assign && (
              <>
                <p className={MENU_GROUP}>Assigned to</p>
                <AssignList {...assign} />
              </>
            )}
            {!supplyOnly && (
              <>
                <p className={MENU_GROUP}>Next step</p>
                <MenuItem icon={<Calendar className="h-4 w-4 text-violet-600" />} title={meeting ? 'Book a meeting' : 'Book a viewing'} hint="Pick the property and the date" onClick={() => pick('VIEWING_BOOKED')} />
                <MenuItem icon={<Handshake className="h-4 w-4 text-amber-600" />} title="Negotiating" hint="They want a property — price or terms open" onClick={() => pick('INTERESTED')} />
                <MenuItem icon={<Check className="h-4 w-4 text-teal-600" />} title="Reserved / paying" hint="They committed to a property" onClick={() => pick('RESERVED')} />
              </>
            )}
            <p className={MENU_GROUP}>Not now</p>
            {held === 'SENDING' ? (
              <MenuItem icon={<Check className="h-4 w-4 text-emerald-600" />} title="Sent — done" hint="They have it. Back to wherever the chat puts them" onClick={() => pick('UNHOLD')} />
            ) : (
              <MenuItem icon={<FileText className="h-4 w-4 text-violet-600" />} title="Send them something" hint="Documents, plans, prices — write what is needed" onClick={() => pick('HOLD:SENDING')} />
            )}
            {held === 'SENDING' ? null : held ? (
              <MenuItem icon={<PlayCircle className="h-4 w-4 text-violet-600" />} title="Take off hold" hint="Back to wherever the chat puts them" onClick={() => pick('UNHOLD')} />
            ) : (
              <>
                <MenuItem icon={<Search className="h-4 w-4 text-violet-600" />} title="Checking for them" hint="Finding something or asking internally — you owe them an answer" onClick={() => pick('HOLD:CHECKING')} />
                <MenuItem icon={<PauseCircle className="h-4 w-4 text-violet-600" />} title="Park for now" hint="Waiting on something before the next step" onClick={() => pick('HOLD:PARKED')} />
              </>
            )}
            <div className="px-2.5 pb-1">
              <span className="flex items-center gap-1.5 text-sm font-medium text-slate-900"><Clock className="h-4 w-4 text-sky-600" /> Ping later</span>
              <div className="mt-1.5 flex gap-1">
                {([[3, '3 days'], [7, '1 week'], [30, '1 month']] as const).map(([days, label]) => (
                  <button key={days} onClick={() => pick(`PING:${days}`)} className="flex-1 min-h-8 rounded-md border border-slate-200 text-xs font-medium text-slate-700 hover:bg-sky-50 hover:border-sky-200">
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <MenuItem icon={<Moon className="h-4 w-4 text-slate-500" />} title="Gone quiet" hint="Not answering — off the board until they write. Listed on the Clients page" onClick={() => pick('QUIET')} />
            <p className={MENU_GROUP}>Close</p>
            <MenuItem icon={<VolumeX className="h-4 w-4 text-slate-500" />} title="Noise" hint="Never replied — hide until they write" onClick={() => pick('NOISE')} />
            <MenuItem icon={<X className="h-4 w-4 text-red-600" />} title="Not interested" hint="They said no" onClick={() => pick('LOST')} />
            <FlagItem flagged={flagged} onPick={pick} />
          </>
        )
      }}
    </MenuShell>
  )
}

/** What a deal card can do — one menu, the same on a computer and a phone. */
export type DealAction = OpportunityStage | 'CLIENT_LOST' | 'DELETE' | 'FLAG' | 'UNFLAG'

/**
 * Moving a deal. It replaced a phone-only dropdown that offered stages the
 * board has no column for (a deal moved to "Details sent" vanished), and a
 * tiny ✕ that deleted the deal — and its history — when the usual meaning was
 * "they did not like this one".
 */
export function DealMoveMenu({ deal: d, onPick, buttonClassName }: { deal: Deal; onPick: (action: DealAction) => void; buttonClassName?: string }) {
  const current = dealColumnOf(d)
  return (
    <MenuShell label="Move" height={470} buttonClassName={buttonClassName}>
      {(close) => {
        const pick = (a: DealAction) => { close(); onPick(a) }
        return (
          <>
            <p className={MENU_GROUP}>Move to</p>
            {BOARD_DEAL_COLUMNS.map((col) => (
              <MenuItem
                key={col.key}
                icon={<span className={`block h-2.5 w-2.5 mt-1 rounded-full ${col.accent}`} />}
                title={col.key === 'NEGOTIATING' ? 'Negotiating' : stageLabel(col.stage, d.lead.market ?? d.subject?.country)}
                current={current === col.key}
                disabled={current === col.key}
                onClick={() => pick(col.stage)}
              />
            ))}
            <p className={MENU_GROUP}>It did not work out</p>
            <MenuItem icon={<X className="h-4 w-4 text-amber-600" />} title="Not this property" hint="Kept on record. The client stays — back with the people if it was their only deal" onClick={() => pick('REJECTED')} />
            <MenuItem icon={<X className="h-4 w-4 text-red-600" />} title="Client not interested" hint="They said no to everything — off the board" onClick={() => pick('CLIENT_LOST')} />
            <FlagItem flagged={Boolean(d.lead.flaggedAt)} onPick={pick} />
            <div className="mt-1 border-t border-slate-100 pt-1">
              <MenuItem icon={<X className="h-4 w-4 text-slate-400" />} title="Delete this deal" hint="Only if it was added by mistake — leaves no record" onClick={() => pick('DELETE')} />
            </div>
          </>
        )
      }}
    </MenuShell>
  )
}
