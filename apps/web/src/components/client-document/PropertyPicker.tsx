'use client'

/** Pick any number of properties, from either market, to add to a document. */

import { useMemo, useState } from 'react'
import Image from 'next/image'
import { Building2, Check, Loader2, X } from 'lucide-react'
import { FilterSearch, SegmentedControl } from '@/components/admin/ui/form'
import { LoadState } from '@/components/admin/ui/LoadState'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { adminGetAllBuildings, useAdminData } from '@/lib/api/use-admin-data'
import { countryLabel, inMarket, type MarketScope } from '@/lib/market'
import { normalizeFileUrl } from '@/lib/utils/api-url'
import { cn } from '@/lib/utils'

const MARKETS: Array<{ value: MarketScope; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'INTERNATIONAL', label: 'Georgia & abroad' },
  { value: 'LEBANON', label: 'Lebanon' },
]

export function PropertyPicker({ open, inDocument, adding, room, onAdd, onClose }: {
  open: boolean
  /** Building ids already in the document, marked so nothing is added twice by accident. */
  inDocument: string[]
  adding: boolean
  /** How many more the document can hold. */
  room: number
  onAdd: (ids: string[]) => void
  onClose: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={next => !next && !adding && onClose()}>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100vw-1.5rem)] max-w-2xl flex-col gap-0 overflow-hidden bg-white p-0" showCloseButton={false}>
        {open && <PickerBody {...{ inDocument, adding, room, onAdd, onClose }} />}
      </DialogContent>
    </Dialog>
  )
}

function PickerBody({ inDocument, adding, room, onAdd, onClose }: Omit<Parameters<typeof PropertyPicker>[0], 'open'>) {
  const { data, error, loading, reload } = useAdminData(adminGetAllBuildings, [])
  const [market, setMarket] = useState<MarketScope>('all')
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<string[]>([])

  const rows = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean)
    return (data ?? []).filter(b =>
      inMarket(b.country, market) &&
      words.every(w => `${b.ref ?? ''} ${b.title} ${b.city ?? ''} ${b.neighborhood ?? ''} ${countryLabel(b.country)} ${b.developer?.name ?? ''}`.toLowerCase().includes(w)))
  }, [data, market, search])

  const toggle = (id: string) =>
    setPicked(list => (list.includes(id) ? list.filter(x => x !== id) : list.length < room ? [...list, id] : list))

  return (
    <>
      <div className="space-y-3 border-b border-slate-200 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <DialogTitle className="text-base font-semibold text-slate-900">Add properties</DialogTitle>
            <DialogDescription className="text-sm text-slate-500">They go in the document in the order you tick them.</DialogDescription>
          </div>
          <button type="button" onClick={onClose} disabled={adding} aria-label="Close" className="-mr-2 -mt-2 flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>
        <FilterSearch value={search} onChange={setSearch} placeholder="Name, PG- code, city or developer" />
        <SegmentedControl value={market} onChange={setMarket} options={MARKETS} size="sm" />
      </div>

      <div className="min-h-40 flex-1 overflow-y-auto p-2">
        {loading || error ? (
          <div className="pb-10"><LoadState error={error} onRetry={reload} label="Loading properties…" /></div>
        ) : rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-slate-500">Nothing matches. Try a PG- code or another market.</p>
        ) : (
          <ul>
            {rows.map(b => {
              const order = picked.indexOf(b.id)
              const on = order >= 0
              return (
                <li key={b.id}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    onClick={() => toggle(b.id)}
                    disabled={adding || (!on && picked.length >= room)}
                    className={cn('flex min-h-14 w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors disabled:opacity-50', on ? 'bg-slate-100' : 'hover:bg-slate-50')}
                  >
                    <span className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-xs font-semibold', on ? 'border-slate-800 bg-slate-800 text-white' : 'border-slate-300 bg-white')}>
                      {on ? order + 1 : null}
                    </span>
                    <span className="relative flex h-11 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-slate-100">
                      {b.images?.[0]
                        ? <Image src={normalizeFileUrl(b.images[0])} alt="" fill sizes="64px" className="object-cover" />
                        : <Building2 className="h-4 w-4 text-slate-400" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-slate-900">{b.title}</span>
                      <span className="block truncate text-xs text-slate-500">
                        {[b.ref, b.city, countryLabel(b.country), `${b.units?.length ?? 0} unit${b.units?.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {b.visibility === 'HIDDEN' && <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">Hidden</span>}
                    {inDocument.includes(b.id) && <span className="flex shrink-0 items-center gap-1 text-xs text-slate-500"><Check className="h-3.5 w-3.5" /> Added</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-slate-200 p-4">
        <p className="text-sm text-slate-500">{picked.length >= room ? 'The document is full.' : `${picked.length} selected`}</p>
        <button
          type="button"
          onClick={() => onAdd(picked)}
          disabled={!picked.length || adding}
          className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
        >
          {adding && <Loader2 className="h-4 w-4 animate-spin" />}
          {adding ? 'Adding…' : 'Add to document'}
        </button>
      </div>
    </>
  )
}
