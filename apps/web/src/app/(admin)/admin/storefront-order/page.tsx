'use client'

/**
 * Storefront order — which properties come first on each public site.
 *
 * Pinned rows show first, in the order set here; everything else follows by
 * last modified, as before. Lebanon's site lists listings and propgrp.com lists
 * properties, so each tab orders what that site actually shows
 * (apps/backend/src/routes/storefront-order.ts).
 *
 * Drag works on desktop only — touch has no HTML5 drag-and-drop — so every row
 * also carries pin / up / down buttons.
 */

import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpToLine, GripVertical, ListOrdered, Pin, PinOff, Search } from 'lucide-react'
import { API_URL, adminGet, useAdminData } from '@/lib/api/use-admin-data'
import { LoadState } from '@/components/admin/ui/LoadState'
import { EmptyState, PageHeader, SaveBar } from '@/components/admin/ui/layout'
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

const MARKETS: { value: Market; label: string; site: string; unit: string }[] = [
  { value: 'LEBANON', label: 'Lebanon', site: 'propgrouplb.com', unit: 'listings' },
  { value: 'INTERNATIONAL', label: 'International', site: 'propgrp.com', unit: 'properties' },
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
        description="Pin properties to the top of each website, in the order you choose. Everything you don't pin follows, most recently edited first."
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

function splitSaved(items: Item[]) {
  const pinned = items.filter((i) => i.sortRank !== null).sort((a, b) => a.sortRank! - b.sortRank!)
  const rest = items.filter((i) => i.sortRank === null)
  return { pinned, rest }
}

function Board({
  market, onMarketChange, items, onSaved,
}: {
  market: Market
  onMarketChange: (m: Market) => void
  items: Item[]
  onSaved: () => void
}) {
  const saved = useMemo(() => splitSaved(items), [items])
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => saved.pinned.map((i) => i.id))
  const [query, setQuery] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const meta = MARKETS.find((m) => m.value === market)!
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items])
  const pinned = pinnedIds.map((id) => byId.get(id)!).filter(Boolean)
  const pinnedSet = new Set(pinnedIds)
  // Unpinned rows keep the site's own order: last modified first.
  const rest = items
    .filter((i) => !pinnedSet.has(i.id))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
  const q = query.trim().toLowerCase()
  const restShown = q
    ? rest.filter((i) => `${i.title} ${i.ref ?? ''} ${i.subtitle ?? ''}`.toLowerCase().includes(q))
    : rest

  const dirty = pinnedIds.join('|') !== saved.pinned.map((i) => i.id).join('|')
  useUnsavedChanges(dirty)

  function change(next: string[]) {
    setPinnedIds(next)
    setJustSaved(false)
  }
  const pin = (id: string, at = pinnedIds.length) => {
    const next = pinnedIds.filter((x) => x !== id)
    next.splice(Math.min(at, next.length), 0, id)
    change(next)
  }
  const unpin = (id: string) => change(pinnedIds.filter((x) => x !== id))
  const move = (id: string, by: number) => {
    const i = pinnedIds.indexOf(id)
    const j = i + by
    if (i < 0 || j < 0 || j >= pinnedIds.length) return
    const next = [...pinnedIds]
    ;[next[i], next[j]] = [next[j], next[i]]
    change(next)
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

  // Desktop drag: drop on a pinned row to take its place, or on the pinned
  // zone to go last.
  const onDropAt = (index: number) => {
    if (dragId) pin(dragId, index)
    setDragId(null)
  }

  return (
    <>
      <MarketTabs market={market} onChange={switchMarket} />

      <section
        aria-label="Pinned"
        className={cn(
          'rounded-xl border bg-white p-3 transition-colors sm:p-4',
          dragId && !pinnedSet.has(dragId) ? 'border-slate-900 border-dashed' : 'border-slate-200',
        )}
        onDragOver={(e) => e.preventDefault()}
        onDrop={() => onDropAt(pinnedIds.length)}
      >
        <header className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">
            Pinned on {meta.site} <span className="font-normal text-slate-500">· {pinned.length}</span>
          </h2>
          {pinned.length > 0 && (
            <button onClick={() => change([])} className="min-h-11 text-xs text-slate-500 hover:text-slate-800">
              Unpin all
            </button>
          )}
        </header>

        {pinned.length === 0 ? (
          <EmptyState
            icon={<Pin className="h-6 w-6" />}
            title="Nothing pinned"
            description={`The site shows its ${meta.unit} most recently edited first. Pin some below, or drag them here, to put them first.`}
          />
        ) : (
          <ol className="space-y-2">
            {pinned.map((item, i) => (
              <li
                key={item.id}
                draggable
                onDragStart={() => setDragId(item.id)}
                onDragEnd={() => setDragId(null)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.stopPropagation(); onDropAt(i) }}
                className={cn(dragId === item.id && 'opacity-40')}
              >
                <Row item={item} position={i + 1}>
                  <IconButton label="Move to top" onClick={() => pin(item.id, 0)} disabled={i === 0}>
                    <ArrowUpToLine className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Move up" onClick={() => move(item.id, -1)} disabled={i === 0}>
                    <ArrowUp className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Move down" onClick={() => move(item.id, 1)} disabled={i === pinned.length - 1}>
                    <ArrowDown className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Unpin" onClick={() => unpin(item.id)}>
                    <PinOff className="h-4 w-4" />
                  </IconButton>
                </Row>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section aria-label="Not pinned" className="mt-4 rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
        <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">
            Then, most recently edited first <span className="font-normal text-slate-500">· {rest.length}</span>
          </h2>
          <label className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <span className="sr-only">Search</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title or PG- code"
              className="min-h-11 w-full rounded-lg border border-slate-200 pl-9 pr-3 text-sm outline-none focus:border-slate-400"
            />
          </label>
        </header>

        {restShown.length === 0 ? (
          <p className="py-6 text-center text-sm text-slate-500">
            {q ? 'Nothing matches that search.' : `Every live ${meta.unit === 'listings' ? 'listing' : 'property'} is pinned.`}
          </p>
        ) : (
          <ul className="space-y-2">
            {restShown.map((item) => (
              <li
                key={item.id}
                draggable
                onDragStart={() => setDragId(item.id)}
                onDragEnd={() => setDragId(null)}
                className={cn(dragId === item.id && 'opacity-40')}
              >
                <Row item={item}>
                  <IconButton label="Pin to top" onClick={() => pin(item.id, 0)}>
                    <ArrowUpToLine className="h-4 w-4" />
                  </IconButton>
                  <IconButton label="Pin at the end of the list" onClick={() => pin(item.id)}>
                    <Pin className="h-4 w-4" />
                  </IconButton>
                </Row>
              </li>
            ))}
          </ul>
        )}
      </section>

      <SaveBar
        dirty={dirty}
        saving={saving}
        saved={justSaved}
        onSave={save}
        onCancel={() => change(saved.pinned.map((i) => i.id))}
        saveLabel="Save order"
        error={error}
        extra={<span className="text-xs text-slate-500">Live on {meta.site} within a few minutes.</span>}
      />
    </>
  )
}

function Row({ item, position, children }: { item: Item; position?: number; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-slate-100 bg-slate-50/60 p-2">
      <GripVertical className="hidden h-4 w-4 shrink-0 cursor-grab text-slate-300 lg:block" aria-hidden="true" />
      {position !== undefined && (
        <span className="w-6 shrink-0 text-center text-sm font-semibold tabular-nums text-slate-700">{position}</span>
      )}
      {item.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={normalizeFileUrl(item.image)} alt="" loading="lazy" className="h-12 w-16 shrink-0 rounded object-cover" />
      ) : (
        <div className="flex h-12 w-16 shrink-0 items-center justify-center rounded bg-slate-200 text-slate-400">
          <ListOrdered className="h-4 w-4" />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-slate-900">{item.title}</p>
        <p className="truncate text-xs text-slate-500">
          {[item.ref, item.subtitle].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="flex shrink-0 items-center">{children}</div>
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
      className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-white hover:text-slate-900 disabled:pointer-events-none disabled:opacity-30"
    >
      {children}
    </button>
  )
}
