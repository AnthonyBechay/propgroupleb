'use client'

/**
 * Storefront order — which properties come first on each public site.
 *
 * One list, in the order visitors see it, and a drop means exactly that
 * order. A line splits it in two:
 *   above — pinned, in the order set here (Listing/Building.sortRank)
 *   below — automatic, most recently edited first, exactly as before
 * Dropping a row anywhere pins it there and pins everything above it, so the
 * line moves down to just under it. Unpin puts a row back in the automatic
 * part. (A first version kept the automatic part fixed and snapped a dropped
 * row back, which read as "drag does nothing".)
 *
 * Lebanon's site lists listings and propgrp.com lists properties, so each tab
 * orders what that site actually shows (apps/backend/src/routes/storefront-order.ts).
 *
 * Drag is @dnd-kit, not HTML5 drag-and-drop: HTML5 drag does nothing on touch
 * screens, and the admin is used from a phone. Mouse drags after 6px (so the
 * row's buttons still click), touch after a 250ms press (so the page still
 * scrolls), and the keyboard works too (space to lift, arrows, space to drop).
 */

import { useMemo, useState } from 'react'
import {
  DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor, closestCenter,
  useSensor, useSensors, type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core'
import {
  SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ArrowUpToLine, ExternalLink, GripVertical, ImageOff, Pin, PinOff, Search } from 'lucide-react'
import { API_URL, adminGet, useAdminData } from '@/lib/api/use-admin-data'
import { LoadState } from '@/components/admin/ui/LoadState'
import { PageHeader, SaveBar } from '@/components/admin/ui/layout'
import { useUnsavedChanges } from '@/components/admin/ui/useUnsavedChanges'
import { normalizeFileUrl } from '@/lib/utils/api-url'
import { cn } from '@/lib/utils'

type Market = 'LEBANON' | 'INTERNATIONAL'

interface Item {
  id: string
  title: string
  subtitle: string | null
  ref: string | null
  image: string | null
  sortRank: number | null
  updatedAt: string
}

const MARKETS: { value: Market; label: string; site: string; noun: string }[] = [
  { value: 'LEBANON', label: 'Lebanon', site: 'propgrouplb.com', noun: 'listing' },
  { value: 'INTERNATIONAL', label: 'International', site: 'propgrp.com', noun: 'property' },
]


export default function StorefrontOrderPage() {
  const [market, setMarket] = useState<Market>('LEBANON')
  const { data, error, loading, reload } = useAdminData(
    () => adminGet<{ market: Market; items: Item[] }>(`/api/storefront-order?market=${market}`),
    [market],
  )

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title="Storefront order"
        description="This is the order visitors see. Drag a row to where it should appear. Everything above the line is pinned; everything below sorts itself, most recently edited first."
      />
      {loading || error || !data ? (
        <>
          <MarketTabs market={market} onChange={setMarket} />
          <LoadState error={error} onRetry={reload} label="Loading the storefront…" />
        </>
      ) : (
        // Keyed on the market so a tab switch starts from the saved order.
        <Board key={market} market={market} onMarketChange={setMarket} items={data.items} onSaved={reload} />
      )}
    </div>
  )
}

function MarketTabs({ market, onChange }: { market: Market; onChange: (m: Market) => void }) {
  return (
    <div role="tablist" className="mb-4 inline-flex rounded-lg border border-slate-200 bg-white p-1">
      {MARKETS.map((m) => (
        <button
          key={m.value}
          role="tab"
          aria-selected={market === m.value}
          onClick={() => onChange(m.value)}
          className={cn(
            'min-h-11 rounded-md px-4 text-sm font-medium transition-colors',
            market === m.value ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50',
          )}
        >
          {m.label} <span className="hidden opacity-70 sm:inline">· {m.site}</span>
        </button>
      ))}
    </div>
  )
}

const byLastEdit = (a: Item, b: Item) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()

function savedPins(items: Item[]): string[] {
  return items
    .filter((i) => i.sortRank !== null)
    .sort((a, b) => a.sortRank! - b.sortRank!)
    .map((i) => i.id)
}

function Board({
  market, onMarketChange, items, onSaved,
}: {
  market: Market
  onMarketChange: (m: Market) => void
  items: Item[]
  onSaved: () => void
}) {
  const initialPins = useMemo(() => savedPins(items), [items])
  const [pinnedIds, setPinnedIds] = useState<string[]>(initialPins)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const meta = MARKETS.find((m) => m.value === market)!
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items])
  const pinnedSet = new Set(pinnedIds)
  const pinned = pinnedIds.map((id) => byId.get(id)).filter((i): i is Item => Boolean(i))
  const rest = items.filter((i) => !pinnedSet.has(i.id)).sort(byLastEdit)
  const q = query.trim().toLowerCase()
  const restShown = q
    ? rest.filter((i) => `${i.title} ${i.ref ?? ''} ${i.subtitle ?? ''}`.toLowerCase().includes(q))
    : rest
  const rowIds = [...pinned.map((i) => i.id), ...restShown.map((i) => i.id)]

  const dirty = pinnedIds.join('|') !== initialPins.join('|')
  useUnsavedChanges(dirty)

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  function change(next: string[]) {
    setPinnedIds(next)
    setJustSaved(false)
  }
  const pinAt = (id: string, at: number) => {
    const next = pinnedIds.filter((x) => x !== id)
    next.splice(Math.min(at, next.length), 0, id)
    change(next)
  }
  const unpin = (id: string) => change(pinnedIds.filter((x) => x !== id))

  function onDragStart(e: DragStartEvent) {
    setActiveId(String(e.active.id))
  }

  function onDragEnd(e: DragEndEvent) {
    setActiveId(null)
    const { active, over } = e
    if (!over || active.id === over.id) return
    const from = rowIds.indexOf(String(active.id))
    const to = rowIds.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    const moved = arrayMove(rowIds, from, to)
    // What you see is the order visitors get: the dropped row is pinned where
    // it landed, and so is everything above it. A row brought up from below
    // adds one to the pinned part, so nothing already pinned is pushed out.
    const pinnedAfter = from < pinnedIds.length ? pinnedIds.length : pinnedIds.length + 1
    change(moved.slice(0, Math.max(pinnedAfter, to + 1)))
  }

  function switchMarket(m: Market) {
    if (m === market) return
    if (dirty && !window.confirm('Your new order is not saved. Switch site and lose it?')) return
    onMarketChange(m)
  }

  async function save() {
    if (!dirty || saving) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`${API_URL}/api/storefront-order`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ market, ids: pinnedIds }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.message || `Could not save (HTTP ${res.status})`)
      }
      setJustSaved(true)
      onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save')
    } finally {
      setSaving(false)
    }
  }

  const active = activeId ? byId.get(activeId) : null

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <MarketTabs market={market} onChange={switchMarket} />
        <a
          href={`https://${meta.site}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 text-sm text-slate-500 hover:text-slate-800"
        >
          Open {meta.site} <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <p className="text-xs text-slate-500">
              <span className="hidden lg:inline">Drag a row to where it should appear, or use its buttons.</span>
              <span className="lg:hidden">Press and hold a row to drag it, or use its buttons.</span>
            </p>
            {pinned.length > 0 && (
              <button onClick={() => change([])} className="min-h-11 shrink-0 text-xs font-medium text-slate-500 underline-offset-2 hover:text-slate-900 hover:underline">
                Unpin all
              </button>
            )}
          </div>
          <label className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <span className="sr-only">Search the automatic list</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a property or PG- code"
              className="min-h-11 w-full rounded-lg border border-slate-200 pl-9 pr-3 text-sm outline-none focus:border-slate-400"
            />
          </label>
        </div>

        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onDragCancel={() => setActiveId(null)}
        >
          <SortableContext items={rowIds} strategy={verticalListSortingStrategy}>
            <ol className="space-y-1.5">
              {pinned.length === 0 && (
                <li className="rounded-lg border border-dashed border-slate-300 px-4 py-5 text-center text-sm text-slate-500">
                  Nothing pinned. Drag a {meta.noun} up here, or press <Pin className="inline h-3.5 w-3.5" /> on it.
                </li>
              )}
              {pinned.map((item, i) => (
                <SortableRow key={item.id} item={item} position={i + 1} pinned>
                  <IconButton label="Move to top" onClick={() => pinAt(item.id, 0)} disabled={i === 0}>
                    <ArrowUpToLine className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Unpin" onClick={() => unpin(item.id)}>
                    <PinOff className="h-4 w-4" />
                  </IconButton>
                </SortableRow>
              ))}

              {restShown.map((item, i) => (
                <SortableRow
                  key={item.id}
                  item={item}
                  position={q ? undefined : pinned.length + i + 1}
                  divider={i === 0 ? <Divider pinnedCount={pinned.length} restCount={rest.length} /> : undefined}
                >
                  <IconButton label="Pin to top" onClick={() => pinAt(item.id, 0)}>
                    <ArrowUpToLine className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Pin at the end of the pinned list" onClick={() => pinAt(item.id, pinnedIds.length)}>
                    <Pin className="h-4 w-4" />
                  </IconButton>
                </SortableRow>
              ))}
              {restShown.length === 0 && (
                <li className="py-6 text-center text-sm text-slate-500">
                  {q ? 'Nothing matches that search.' : `Every live ${meta.noun} is pinned.`}
                </li>
              )}
            </ol>
          </SortableContext>

          <DragOverlay dropAnimation={null}>
            {active ? (
              <div className="rotate-1 shadow-xl">
                <RowBody item={active} pinned={pinnedSet.has(active.id)} lifted />
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      </div>

      <SaveBar
        dirty={dirty}
        saving={saving}
        saved={justSaved}
        onSave={save}
        onCancel={() => change(initialPins)}
        saveLabel="Save order"
        error={error}
        extra={<span className="text-xs text-slate-500">Live on {meta.site} within a few minutes.</span>}
      />
    </>
  )
}

/** Drawn at the top of the first automatic row, so it travels with the list as rows move. */
function Divider({ pinnedCount, restCount }: { pinnedCount: number; restCount: number }) {
  return (
    <div className="flex items-center gap-3 pb-2 pt-1" aria-label="Pinned above, automatic below">
      <span className="h-px flex-1 bg-slate-300" />
      <span className="text-center text-[11px] font-medium uppercase tracking-wide text-slate-500">
        {pinnedCount} pinned ↑ · ↓ {restCount} automatic, most recently edited first
      </span>
      <span className="h-px flex-1 bg-slate-300" />
    </div>
  )
}

function SortableRow({
  item, position, pinned = false, divider, children,
}: { item: Item; position?: number; pinned?: boolean; divider?: React.ReactNode; children: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.id })
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && 'opacity-30')}
    >
      {divider}
      {/* The row, not the line above it, is what you grab. */}
      <div className="touch-manipulation" {...attributes} {...listeners}>
        <RowBody item={item} position={position} pinned={pinned}>{children}</RowBody>
      </div>
    </li>
  )
}

function RowBody({
  item, position, pinned, lifted, children,
}: { item: Item; position?: number; pinned: boolean; lifted?: boolean; children?: React.ReactNode }) {
  return (
    <div
      className={cn(
        'flex cursor-grab select-none items-center gap-2.5 rounded-lg border p-2 active:cursor-grabbing sm:gap-3',
        pinned ? 'border-slate-300 bg-white' : 'border-slate-100 bg-slate-50/70',
        lifted && 'border-slate-400 bg-white',
      )}
    >
      <GripVertical className="h-4 w-4 shrink-0 text-slate-300" aria-hidden="true" />
      <span className="w-7 shrink-0 text-center text-sm font-semibold tabular-nums text-slate-700">
        {position ?? ''}
      </span>
      {item.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={normalizeFileUrl(item.image)}
          alt=""
          loading="lazy"
          draggable={false}
          className="pointer-events-none h-12 w-16 shrink-0 rounded object-cover"
        />
      ) : (
        <div className="flex h-12 w-16 shrink-0 items-center justify-center rounded bg-slate-200 text-slate-400">
          <ImageOff className="h-4 w-4" />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 truncate text-sm font-medium text-slate-900">
          {pinned && <Pin className="h-3.5 w-3.5 shrink-0 text-slate-700" aria-label="Pinned" />}
          <span className="truncate">{item.title}</span>
        </p>
        <p className="truncate text-xs text-slate-500">
          {[item.ref, item.subtitle, `edited ${timeAgo(item.updatedAt)}`].filter(Boolean).join(' · ')}
        </p>
      </div>
      {children && (
        // Buttons must not start a drag.
        <div
          className="flex shrink-0 items-center"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {children}
        </div>
      )}
    </div>
  )
}

function IconButton({
  label, onClick, disabled, children,
}: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-30"
    >
      {children}
    </button>
  )
}

function timeAgo(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000))
  if (mins < 60) return mins <= 1 ? 'just now' : `${mins} min ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} d ago`
  const months = Math.round(days / 30)
  return months < 12 ? `${months} mo ago` : `${Math.round(months / 12)} y ago`
}
