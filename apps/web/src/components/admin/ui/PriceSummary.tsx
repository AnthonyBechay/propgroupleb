'use client'

/**
 * "This is the price the public site will show."
 *
 * It exists because of a bug that reached production: a Georgia project was
 * created with a price, and the storefront showed none. The price a visitor
 * sees is *derived* — from a listing, or from `pricePerSqm × area`, or from an
 * asking price — and the back office never displayed the result, so a property
 * that would render priceless looked exactly like one that wouldn't.
 *
 * Stating it plainly, next to the fields that feed it, turns an invisible
 * failure into an obvious one.
 */

import { AlertTriangle, Tag } from 'lucide-react'
import { deriveDisplayPrice, formatMoney, pricesByType } from '@/lib/derive-price'
import { cn } from '@/lib/utils'

export function PriceSummary({
  units, buildingListings = [], className,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  units: any[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildingListings?: any[]
  className?: string
}) {
  const derived = deriveDisplayPrice(units, buildingListings)
  const missing = derived.source === 'none'
  const types = units.length > 1 ? pricesByType(units) : []

  return (
    <div
      className={cn(
        'flex flex-wrap items-start gap-3 rounded-xl border px-4 py-3.5',
        missing ? 'border-amber-200 bg-amber-50' : 'border-slate-200 bg-slate-50',
        className,
      )}
    >
      <span className={cn('mt-0.5 shrink-0', missing ? 'text-amber-600' : 'text-slate-500')}>
        {missing ? <AlertTriangle className="h-4 w-4" /> : <Tag className="h-4 w-4" />}
      </span>
      <div className="min-w-0 flex-1">
        {missing ? (
          <>
            <p className="text-sm font-semibold text-amber-900">The website will show no price</p>
            <p className="mt-1 text-xs leading-relaxed text-amber-800">
              A price comes from a live listing on a unit, or from a finish option priced per m².
              Add one below and this will say what visitors see.
            </p>
          </>
        ) : (
          <>
            <p className="text-sm text-slate-700">
              Price on the website:{' '}
              <strong className="font-bold text-slate-900">{units.length > 1 && 'from '}{formatMoney(derived.price, derived.currency)}</strong>
            </p>
            <p className="mt-1 text-xs text-slate-500">{derived.explanation}</p>
            {types.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-600">
                {types.map((t) => (
                  <li key={`${t.label}-${t.currency}`}>
                    <span className="font-medium text-slate-800">{t.label}{t.units > 1 ? ` (${t.units})` : ''}</span>{' '}
                    {formatMoney(t.min, t.currency)}{t.max > t.min && ` – ${formatMoney(t.max, t.currency)}`}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  )
}
