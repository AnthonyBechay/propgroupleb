import { Wallet } from 'lucide-react'

/** A payment plan as the API words it (`storefrontPlans` in the backend). */
export interface StorefrontPlan {
  name: string
  kind: string
  note: string | null
  steps: Array<{ label: string; percentage: number | null; months: number | null }>
}

/** Every way to pay, step by step. With a price, each step also shows its amount. */
export function PaymentPlans({ plans, price, currency = 'USD', className }: {
  plans?: StorefrontPlan[] | null
  /** Only for one unit at one price: a project's "from" price would mislead here. */
  price?: number | null
  currency?: string
  className?: string
}) {
  if (!plans?.length) return null
  const money = (v: number) =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(v)
  const amount = (s: StorefrontPlan['steps'][number]) => {
    if (!price || !s.percentage) return null
    const total = (price * s.percentage) / 100
    return s.months ? `${money(total / s.months)} a month` : money(total)
  }

  return (
    <div className={className ?? 'bg-white rounded-xl border border-slate-200 p-6'}>
      <h2 className="text-lg font-semibold text-slate-900 mb-4 flex items-center gap-2">
        <Wallet className="w-5 h-5 text-primary" /> Payment plans
      </h2>
      <div className={`grid gap-4 ${plans.length > 1 ? 'md:grid-cols-2' : ''}`}>
        {plans.map((p, i) => (
          <div key={i} className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className="font-semibold text-slate-900">{p.name}</p>
            {p.steps.length > 0 && (
              <ul className="mt-2 divide-y divide-slate-200">
                {p.steps.map((s, j) => (
                  <li key={j} className="flex items-baseline gap-3 py-2 text-sm">
                    <span className="w-12 shrink-0 font-bold text-primary tabular-nums">{s.percentage ? `${s.percentage}%` : ''}</span>
                    <span className="min-w-0 flex-1 text-slate-700">{s.label}</span>
                    {amount(s) && <span className="shrink-0 font-medium text-slate-900 tabular-nums">{amount(s)}</span>}
                  </li>
                ))}
              </ul>
            )}
            {p.note
              ? <p className="mt-2 text-sm text-slate-600 whitespace-pre-line">{p.note}</p>
              : p.kind === 'CASH' && <p className="mt-2 text-sm text-slate-600">Full payment</p>}
          </div>
        ))}
      </div>
    </div>
  )
}
