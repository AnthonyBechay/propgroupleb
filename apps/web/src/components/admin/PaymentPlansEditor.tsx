'use client'

import { useState } from 'react'
import { AlertTriangle, CalendarClock, Check, ClipboardPaste, Copy, Plus, Trash2, Wallet, X } from 'lucide-react'
import { Field, InlineNote, TextInput, Textarea, Toggle } from '@/components/admin/ui/form'
import {
  parsePaymentPlans, planLine, planTitle, planTotal, type PaymentPlan, type PlanStep, type PlanStepType,
} from '@/lib/payment-plans'

const STEP_LABELS: Record<PlanStepType, string> = {
  INITIAL: 'Initial payment',
  AFTER: 'After some months',
  MONTHLY: 'Monthly instalments',
  HANDOVER: 'On handover',
  OTHER: 'Something else',
}

const inp = 'w-full min-h-11 rounded-lg border border-slate-300 bg-white px-3 text-sm focus:outline-none focus:ring-2 focus:ring-slate-900/10'
const btn = 'inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 hover:bg-slate-50'
const num = (v: string) => (v === '' ? null : Number(v))

/**
 * The property's payment plans: the one place its payment terms are entered.
 *
 * A plan is a list of steps ("10% initial, 10% after 3 months, 50% in 40 monthly
 * instalments, 30% on handover"), so any developer's plan fits. "Paste from the
 * developer" reads a message into steps; the total says when something is missing.
 */
export function PaymentPlansEditor({
  value, onChange, handoverDate, oldTerms,
}: {
  value: PaymentPlan[]
  onChange: (plans: PaymentPlan[]) => void
  /** YYYY-MM-DD. A new handover step starts from it. */
  handoverDate?: string
  /** Terms saved on this property before plans had steps, offered as a plan. */
  oldTerms?: PaymentPlan | null
}) {
  const [pasting, setPasting] = useState(false)
  const [text, setText] = useState('')
  const read = text.trim() ? parsePaymentPlans(text) : []

  const update = (i: number, patch: Partial<PaymentPlan>) => onChange(value.map((p, j) => (j === i ? { ...p, ...patch } : p)))
  const offerOld = !!oldTerms && !value.some((p) => p.kind !== 'CASH')

  const newPlan = (): PaymentPlan => ({
    name: '', kind: 'INSTALLMENTS', interestFree: true, description: null,
    steps: [
      { type: 'INITIAL', percent: 20 },
      { type: 'MONTHLY', percent: 50, months: 36 },
      { type: 'HANDOVER', percent: 30, date: handoverDate || null },
    ],
  })

  return (
    <div className="space-y-4">
      {offerOld && oldTerms && (
        <InlineNote tone="warning">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>The website still shows older terms for this property: <strong>{planLine(oldTerms)}</strong>. Turn them into a plan to edit them.</span>
            <button type="button" onClick={() => onChange([...value, oldTerms])} className={`${btn} shrink-0`}>Use as a plan</button>
          </div>
        </InlineNote>
      )}

      {value.map((plan, i) => (
        <PlanCard
          key={i}
          plan={plan}
          handoverDate={handoverDate}
          onChange={(patch) => update(i, patch)}
          onCopy={() => onChange([...value.slice(0, i + 1), { ...plan, name: '', steps: plan.steps?.map((s) => ({ ...s })) }, ...value.slice(i + 1)])}
          onRemove={() => onChange(value.filter((_, j) => j !== i))}
        />
      ))}

      {pasting ? (
        <div className="space-y-3 rounded-xl border border-slate-300 bg-slate-50 p-4">
          <Field label="Paste the developer’s message" hint="Several options in one message become several plans. Check them before you save.">
            <Textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={7}
              autoFocus
              placeholder={'OPTION 1 – 40-MONTH PAYMENT PLAN\n10% initial payment\n10% after 3 months\n50% in 40 interest-free monthly instalments\n30% upon handover – September 2030'}
            />
          </Field>
          {read.map((p, i) => (
            <p key={i} className="text-sm text-slate-700"><strong>{planTitle(p)}:</strong> {planLine(p) || p.description}</p>
          ))}
          {text.trim() && !read.length && <InlineNote tone="warning">No payment steps found. Each step needs a percentage, such as “10% after 3 months”.</InlineNote>}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!read.length}
              onClick={() => { onChange([...value, ...read]); setText(''); setPasting(false) }}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-slate-800 px-4 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-40"
            >
              <Check className="h-4 w-4" /> {read.length > 1 ? `Add ${read.length} plans` : 'Add plan'}
            </button>
            <button type="button" onClick={() => { setText(''); setPasting(false) }} className={btn}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onChange([...value, newPlan()])} className={btn}>
            <Plus className="h-4 w-4" /> Instalment plan
          </button>
          <button type="button" onClick={() => setPasting(true)} className={btn}>
            <ClipboardPaste className="h-4 w-4" /> Paste from the developer
          </button>
          {!value.some((p) => p.kind === 'CASH') && (
            <button type="button" onClick={() => onChange([...value, { name: 'Full cash', kind: 'CASH', steps: [], description: null }])} className={btn}>
              <Wallet className="h-4 w-4" /> Full cash
            </button>
          )}
        </div>
      )}
      {value.length > 1 && <p className="text-xs text-slate-500">The first instalment plan is the one used for the first payment shown next to unit prices.</p>}
    </div>
  )
}

function PlanCard({
  plan, handoverDate, onChange, onCopy, onRemove,
}: {
  plan: PaymentPlan
  handoverDate?: string
  onChange: (patch: Partial<PaymentPlan>) => void
  onCopy: () => void
  onRemove: () => void
}) {
  const steps = plan.steps ?? []
  const cash = plan.kind === 'CASH'
  const total = planTotal(plan)
  const setStep = (i: number, patch: Partial<PlanStep>) => onChange({ steps: steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) })
  const Icon = cash ? Wallet : CalendarClock

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
      <div className="flex items-center gap-2">
        <Icon className="hidden h-4 w-4 shrink-0 text-slate-500 sm:block" />
        <TextInput
          value={plan.name ?? ''}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder={planTitle({ ...plan, name: '' })}
          aria-label="Plan name"
          className="min-w-0 flex-1"
        />
        {!cash && (
          <button type="button" onClick={onCopy} aria-label="Duplicate this plan" title="Duplicate"
            className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-200 hover:text-slate-800"><Copy className="h-4 w-4" /></button>
        )}
        <button type="button" onClick={onRemove} aria-label="Remove this plan" title="Remove"
          className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
      </div>

      {!cash && (
        <>
          <ul className="space-y-2">
            {steps.map((s, i) => (
              <li key={i} className="grid grid-cols-[5.5rem_minmax(0,1fr)_2.5rem] gap-2 sm:grid-cols-[6rem_minmax(0,1fr)_minmax(0,1fr)_2.5rem]">
                <div className="relative">
                  <input type="number" min="0" max="100" step="any" inputMode="decimal" value={s.percent ?? ''} onChange={(e) => setStep(i, { percent: num(e.target.value) })} className={`${inp} pr-7 text-right`} aria-label="Percentage" />
                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400">%</span>
                </div>
                <select
                  value={s.type}
                  onChange={(e) => {
                    const type = e.target.value as PlanStepType
                    onChange({ steps: steps.map((old, j) => (j === i ? { type, percent: old.percent, ...(type === 'HANDOVER' ? { date: handoverDate || null } : {}) } : old)) })
                  }}
                  className={inp}
                  aria-label="When it is paid"
                >
                  {Object.entries(STEP_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                <button type="button" onClick={() => onChange({ steps: steps.filter((_, j) => j !== i) })} aria-label="Remove this step"
                  className="inline-flex h-11 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600 sm:order-last"><X className="h-4 w-4" /></button>
                <div className="col-span-2 col-start-1 empty:hidden sm:col-span-1 sm:col-start-auto">
                  {(s.type === 'AFTER' || s.type === 'MONTHLY') && (
                    <div className="relative">
                      <input type="number" min="1" inputMode="numeric" value={s.months ?? ''} onChange={(e) => setStep(i, { months: num(e.target.value) })} className={`${inp} pr-20`} placeholder={s.type === 'AFTER' ? '3' : '40'} aria-label="Months" />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">months</span>
                    </div>
                  )}
                  {s.type === 'HANDOVER' && (
                    <input type="date" value={s.date ?? ''} onChange={(e) => setStep(i, { date: e.target.value || null })} className={inp} aria-label="Handover date" />
                  )}
                  {s.type === 'OTHER' && (
                    <input value={s.label ?? ''} onChange={(e) => setStep(i, { label: e.target.value })} className={inp} placeholder="e.g. during construction" aria-label="What it is for" />
                  )}
                </div>
              </li>
            ))}
          </ul>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button type="button" onClick={() => onChange({ steps: [...steps, { type: 'OTHER', percent: total < 100 ? 100 - total : null }] })}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 text-xs font-medium text-slate-600 hover:bg-white">
              <Plus className="h-3.5 w-3.5" /> Add step
            </button>
            {steps.length > 0 && (total === 100
              ? <span className="inline-flex items-center gap-1 text-sm font-medium text-emerald-700"><Check className="h-4 w-4" /> 100%</span>
              : <span className="inline-flex items-center gap-1 text-sm font-medium text-amber-700"><AlertTriangle className="h-4 w-4" /> {total}% so far. A plan adds up to 100%.</span>)}
          </div>

          <Toggle checked={!!plan.interestFree} onChange={(v) => onChange({ interestFree: v })} label="Interest-free instalments" />
        </>
      )}

      <TextInput
        value={plan.description ?? ''}
        onChange={(e) => onChange({ description: e.target.value || null })}
        placeholder={cash ? 'Note (optional), e.g. 5% discount for full cash' : 'Note (optional)'}
        aria-label="Note"
      />
      {!cash && steps.length > 0 && (
        <p className="text-xs text-slate-500">Clients read: <span className="text-slate-700">{planLine(plan)}</span></p>
      )}
    </div>
  )
}
