'use client'

import { AlertTriangle, Check, X } from 'lucide-react'
import { InlineNote } from '@/components/admin/ui/form'

export interface ContentCheck {
  at: string
  remarks: Array<{ quote: string; issue: string; section: string }>
}

const SECTION_NAMES: Record<string, string> = {
  basics: 'The basics', location: 'Where it is', unit: 'Units', payment: 'Payment', highlights: 'Building', investment: 'Investment',
}

/**
 * Where the full description says something else than the fields. Written by AI
 * (`routes/ai-property.ts`), from the SAVED property, for the office only. The
 * button that runs it is in the page header.
 */
export function ContentCheckCard({
  check, error, onDismiss,
}: {
  check: ContentCheck | null
  error: string | null
  onDismiss: (quote: string) => void
}) {
  const remarks = check?.remarks ?? []
  return (
    <section className="space-y-3 rounded-xl border border-slate-300 bg-white p-4 shadow-sm sm:p-5" aria-label="Description check">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">Does the description match the details?</h3>
        <p className="mt-0.5 text-xs text-slate-500">
          Clients never see this.
          {check && ` Last checked ${new Date(check.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.`}
        </p>
      </div>
      {error && <InlineNote tone="error">{error}</InlineNote>}
      {check && !error && !remarks.length && (
        <p className="flex items-center gap-1.5 text-sm text-emerald-700"><Check className="h-4 w-4" /> Nothing that contradicts the details.</p>
      )}
      {remarks.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-lg border border-amber-200 bg-amber-50/50">
          {remarks.map((r) => (
            <li key={r.quote + r.issue} className="flex items-start gap-3 px-3.5 py-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <div className="min-w-0 flex-1 text-sm">
                <p className="text-slate-800">{r.issue}</p>
                <p className="mt-0.5 text-xs text-slate-500">
                  In the description: “{r.quote}”
                  {' · '}
                  <a href={`#${r.section}`} className="font-medium text-slate-700 underline underline-offset-2">{SECTION_NAMES[r.section] ?? 'Details'}</a>
                </p>
              </div>
              <button
                type="button"
                onClick={() => onDismiss(r.quote)}
                aria-label="This is fine, hide it"
                title="This is fine, hide it"
                className="-my-1.5 -mr-1.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
