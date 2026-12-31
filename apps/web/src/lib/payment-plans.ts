/**
 * A property's payment plans (`Building.paymentPlans`), put into words, and the
 * reader that turns a developer's message into one.
 *
 * COPIED, and kept the same in wording: everything down to `storefrontPlans` is also in
 * `apps/backend/src/utils/payment-plans.ts` here and in the propgroup repo.
 */

export type PlanStepType = 'INITIAL' | 'AFTER' | 'MONTHLY' | 'HANDOVER' | 'OTHER';

export interface PlanStep {
  type: PlanStepType;
  /** A share of the price. A step has this or `amount`, not both. */
  percent?: number | null;
  /** A fixed amount in USD. For MONTHLY, what is paid each month. */
  amount?: number | null;
  /** The amount is a minimum: "starting from $1,000". */
  amountFrom?: boolean | null;
  /** MONTHLY: over which time, as words: "during 2027", "until May 2030". */
  period?: string | null;
  /** AFTER: how many months later. MONTHLY: how many instalments. */
  months?: number | null;
  /** HANDOVER: when, as YYYY-MM-DD. Shown as month and year. */
  date?: string | null;
  /** OTHER: what the payment is for. */
  label?: string | null;
}

export interface PaymentPlan {
  name?: string | null;
  kind: 'CASH' | 'INSTALLMENTS' | 'CUSTOM';
  steps?: PlanStep[] | null;
  interestFree?: boolean | null;
  description?: string | null;
  /** Plans saved before steps existed. */
  downPaymentPct?: number | null;
  months?: number | null;
}

export const asPlans = (raw: unknown): PaymentPlan[] =>
  Array.isArray(raw) ? raw.filter((p) => p && typeof p === 'object') : [];

/** Paying in full is not a plan: a property with only "Full cash" has no payment terms. */
export const termPlans = (raw: unknown): PaymentPlan[] =>
  asPlans(raw).filter((p) => p.kind !== 'CASH' && (planSteps(p).length > 0 || !!p.description?.trim()));

export function planSteps(plan: PaymentPlan): PlanStep[] {
  if (Array.isArray(plan.steps) && plan.steps.length) return plan.steps;
  const down = Number(plan.downPaymentPct) || 0;
  const months = Number(plan.months) || 0;
  return [
    ...(down > 0 ? [{ type: 'INITIAL' as const, percent: down }] : []),
    ...(months > 0 ? [{ type: 'MONTHLY' as const, percent: down > 0 ? 100 - down : null, months }] : []),
  ];
}

function monthYear(raw: string | null | undefined): string {
  if (!raw) return '';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** What a step is, without its percentage: "40 monthly instalments (interest-free)". */
export function stepLabel(step: PlanStep, interestFree?: boolean | null): string {
  const amount = Number(step.amount) > 0 ? `${step.amountFrom ? 'from ' : ''}$${Number(step.amount).toLocaleString('en-US')}` : '';
  const period = step.period?.trim() ? ` ${step.period.trim()}` : '';
  if (amount && step.type === 'MONTHLY') {
    const line = `${amount} a month${step.months ? ` for ${step.months} months` : ''}${period}${interestFree ? ' (interest-free)' : ''}`;
    return line.charAt(0).toUpperCase() + line.slice(1);
  }
  if (amount) return `${stepLabel({ ...step, amount: null }, interestFree)}: ${amount}`;
  switch (step.type) {
    case 'INITIAL': return 'Initial payment';
    case 'AFTER': return step.months ? `After ${step.months} month${step.months === 1 ? '' : 's'}` : 'Second payment';
    case 'MONTHLY': return `${step.months ? `${step.months} monthly` : 'Monthly'} instalments${period}${interestFree ? ' (interest-free)' : ''}`;
    case 'HANDOVER': return `On handover${monthYear(step.date) ? ` (${monthYear(step.date)})` : ''}`;
    default: return step.label?.trim() || 'Payment';
  }
}

export function planTitle(plan: PaymentPlan): string {
  if (plan.name?.trim()) return plan.name.trim();
  if (plan.kind === 'CASH') return 'Full cash';
  const months = planSteps(plan).find((s) => s.type === 'MONTHLY')?.months;
  return months ? `${months}-month payment plan` : 'Payment plan';
}

/** "10% initial payment, 50% in 40 monthly instalments (interest-free), 30% on handover (September 2030)" */
export function planLine(plan: PaymentPlan): string {
  return planSteps(plan)
    .map((s) => {
      const label = stepLabel(s, plan.interestFree);
      const words = s.type === 'OTHER' ? label : label.charAt(0).toLowerCase() + label.slice(1);
      if (!s.percent) return words;
      return `${s.percent}% ${s.type === 'MONTHLY' ? 'in ' : ''}${words}`;
    })
    .join(', ');
}

/** The plans as the storefront shows them: every word already written. */
export function storefrontPlans(raw: unknown) {
  return asPlans(raw).map((p) => ({
    name: planTitle(p),
    kind: p.kind,
    interestFree: !!p.interestFree,
    note: p.description?.trim() || null,
    steps: p.kind === 'CASH' ? [] : planSteps(p).map((s) => ({ label: stepLabel(s, p.interestFree), percentage: s.percent ?? null, months: s.type === 'MONTHLY' ? s.months ?? null : null })),
  }));
}

/** What the steps add up to. A complete plan is 100. */
export const planTotal = (plan: PaymentPlan): number =>
  Math.round(planSteps(plan).reduce((sum, s) => sum + (Number(s.percent) || 0), 0) * 100) / 100

/** Some steps are fixed amounts, which pay for whatever the percentages leave. */
export const hasAmounts = (plan: PaymentPlan): boolean => planSteps(plan).some((s) => Number(s.amount) > 0)

/** Nothing missing: the percentages make 100, or fixed amounts cover the rest. */
export const planComplete = (plan: PaymentPlan): boolean =>
  plan.kind === 'CASH' || (hasAmounts(plan) ? planTotal(plan) <= 100 : planTotal(plan) === 100)

// ── Reading a developer's message ─────────────────────────────────────────────

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

function dateIn(text: string): string | null {
  const m = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(20\d\d)\b/i)
  return m ? `${m[2]}-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, '0')}-01` : null
}

const tidy = (s: string) => s.replace(/^[\s:–—\-•·*.,)]+|[\s:–—\-•·*.,(]+$/g, '').replace(/\s+/g, ' ')

const AMOUNT = /(?:\$|\busd\b)\s*(\d[\d.,]*)\s*(k\b)?|\b(\d[\d.,]*)\s*(k)?\s*(?:\$|\busd\b)/i
const PAYMENT_WORDS = /month|payment|instal|\bdown\b|hand.?over|deposit|reserv|booking|until|during/i

/** "during 2027", "until May 2030" */
function periodIn(text: string): string | null {
  const m = text.match(/\b(during|until|till|throughout|in)\s+((?:[a-z]{3,9}\.?\s+)?20\d\d(?:\s*(?:-|–|to|and|until)\s*(?:[a-z]{3,9}\.?\s+)?20\d\d)?)/i)
  return m ? `${m[1].toLowerCase().replace('till', 'until')} ${m[2]}` : null
}

/** "During 2027: starting from $1,000/month" */
function readAmount(line: string): PlanStep | null {
  const m = line.match(AMOUNT)
  if (!m || !PAYMENT_WORDS.test(line)) return null
  const value = Number((m[1] ?? m[3]).replace(/[.,]$/, '').replace(/,/g, '')) * (m[2] || m[4] ? 1000 : 1)
  if (!(value > 0)) return null
  const text = line.replace(m[0], ' ')
  const base = { percent: null, amount: value, amountFrom: /\b(start\w*|from|minimum|min|at least)\b/i.test(text) }
  if (/(?:\/|\bper\b|\ba\b|\beach\b|\bevery\b)\s*month|\bmonthly\b/i.test(text)) {
    const months = Number(text.replace(/20\d\d/g, ' ').match(/(\d+)[\s-]*(?:months|monthly|instal)/i)?.[1]) || null
    return { ...base, type: 'MONTHLY', months, period: periodIn(text) }
  }
  return { ...readStep(0, text), ...base }
}

function readStep(percent: number, raw: string): PlanStep {
  const text = tidy(raw)
  const years = text.match(/(\d+)\s*years?\b/i)
  const count = text.match(/(\d+)(?:[\s-]+[a-z-]+){0,3}?[\s-]+(?:month|instal)/i)?.[1]
  const months = count ? Number(count) : years ? Number(years[1]) * 12 : null
  if (/\bmonthly\b/i.test(text) || (months && /\binstal|\b(over|spread|during)\b/i.test(text))) return { type: 'MONTHLY', percent, months, period: periodIn(text) }
  if (months && /\b(after|later|within|in)\b/i.test(text) && !/hand.?over|deliver|complet/i.test(text)) return { type: 'AFTER', percent, months }
  if (/hand.?over|deliver|complet|\bkeys?\b/i.test(text)) return { type: 'HANDOVER', percent, date: dateIn(text) }
  if (/initial|down|first|booking|reserv|sign|deposit|advance|contract/i.test(text)) return { type: 'INITIAL', percent }
  return { type: 'OTHER', percent, label: text || null }
}

/**
 * Read "OPTION 1 – 40-MONTH PAYMENT PLAN / 10% initial payment / …" into plans.
 * Plain rules, no AI (the editor offers "Read it with AI" for what they miss). The result goes into the editor to be checked, never
 * straight to the website.
 */
export function parsePaymentPlans(text: string): PaymentPlan[] {
  const drafts: Array<{ name: string; pieces: Array<{ percent: number; text: string; fixed?: PlanStep }>; notes: string[]; free: boolean }> = []
  let allFree = false
  const lines = text
    .replace(/[\p{Extended_Pictographic}\uFE0F\u20E3\u200D*_]/gu, ' ')
    .split(/\n+/).map((l) => l.trim()).filter(Boolean)

  for (const line of lines) {
    const hasPercent = /\d\s*%/.test(line)
    if (!hasPercent) {
      const option = line.match(/^\W*(?:\d\s+)?(?:option|plan)\s*(?:\d+|[a-d])\b(.*)$/i)
      const named = /^\W*\d+[\s-]*months?\b.*\bplan\b/i.test(line)
      if (option || named) {
        const name = tidy(option ? option[1] : line)
        drafts.push({
          name: name === name.toUpperCase() ? name.charAt(0) + name.slice(1).toLowerCase() : name,
          pieces: [], notes: [], free: /interest[\s-]*free/i.test(line),
        })
        continue
      }
      if (/interest[\s-]*free|0\s*interest|no interest/i.test(line) && /\b(both|all|plans)\b/i.test(line)) { allFree = true; continue }
      const fixed = readAmount(line)
      if (fixed) {
        if (!drafts.length) drafts.push({ name: '', pieces: [], notes: [], free: false })
        drafts[drafts.length - 1].pieces.push({ percent: 0, text: line, fixed })
        continue
      }
      const draft = drafts[drafts.length - 1]
      if (!draft) continue
      const last = draft.pieces[draft.pieces.length - 1]
      // A line that finishes the one before ("30%" then "upon handover").
      if (last && (!/[a-z]/i.test(last.text) || /^[a-z(]/.test(line) || (/hand.?over/i.test(last.text) && dateIn(line)))) last.text += ` ${line}`
      else if (/interest[\s-]*free/i.test(line)) draft.free = true
      else draft.notes.push(tidy(line))
      continue
    }
    if (!drafts.length) drafts.push({ name: '', pieces: [], notes: [], free: false })
    const draft = drafts[drafts.length - 1]
    if (/interest[\s-]*free/i.test(line)) draft.free = true
    const marks = [...line.matchAll(/(\d+(?:\.\d+)?)\s*%/g)]
    // "Down payment: 30%" names the payment first; "30% down payment" after.
    const labelFirst = /[a-z]/i.test(line.slice(0, marks[0].index)) && !/[a-z]/i.test(line.slice(marks[marks.length - 1].index! + marks[marks.length - 1][0].length))
    marks.forEach((m, i) => {
      const end = m.index! + m[0].length
      const prev = i ? marks[i - 1].index! + marks[i - 1][0].length : 0
      draft.pieces.push({
        percent: Number(m[1]),
        text: labelFirst ? line.slice(prev, m.index) : line.slice(end, marks[i + 1]?.index ?? line.length).replace(/\b(and|then|plus)\s*$/i, ''),
      })
    })
  }

  return drafts.filter((d) => d.pieces.length).map((d) => {
    const steps = d.pieces.map((p) => p.fixed ?? readStep(p.percent, p.text))
    const cash = steps.length === 1 && steps[0].percent === 100
    return {
      name: d.name,
      kind: cash ? 'CASH' as const : 'INSTALLMENTS' as const,
      steps: cash ? [] : steps,
      interestFree: d.free || allFree,
      description: [cash ? tidy(d.pieces[0].text) : '', ...d.notes].filter(Boolean).join('. ') || null,
    }
  })
}

/** A plan as the editor holds it: always in steps, whatever it was saved as. */
export const editablePlan = (p: PaymentPlan): PaymentPlan => ({
  name: p.name ?? '', kind: p.kind, steps: p.kind === 'CASH' ? [] : planSteps(p),
  interestFree: !!p.interestFree, description: p.description ?? null,
})

/**
 * The payment terms an older property holds elsewhere (its investment figures,
 * or a first payment typed on a finish), as one plan. Offered in the editor when
 * the property has no plan, because those old fields can no longer be edited.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function planFromOldTerms(building: any): PaymentPlan | null {
  const inv = building?.investmentData ?? {}
  const details = inv.paymentPlanDetails ?? {}
  const base = { name: '', kind: 'INSTALLMENTS' as const, interestFree: false, description: null }

  const milestones: unknown[] = Array.isArray(details.milestones) ? details.milestones : []
  if (milestones.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const steps = milestones.filter((m: any) => Number(m?.percentage) > 0).map((m: any) => {
      const step = readStep(Number(m.percentage), String(m.label ?? ''))
      if (m.type === 'installment' && step.type !== 'MONTHLY') return { type: 'MONTHLY' as const, percent: step.percent, months: Number(details.installmentMonths) || null }
      if (step.type === 'MONTHLY' && !step.months) step.months = Number(details.installmentMonths) || null
      return step
    })
    if (steps.length) return { ...base, steps }
  }
  if (typeof inv.paymentPlan === 'string') {
    const read = parsePaymentPlans(inv.paymentPlan)[0]
    if (read?.steps?.length) return read
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const firsts = (building?.units ?? []).flatMap((u: any) => (u.options ?? []).map((o: any) => Number(o.initialPayment)))
  const down = Number(inv.downPaymentPercentage) || firsts.find((n: number) => n > 0 && n < 100)
  if (!down || down >= 100) return null
  const years = Number(inv.installmentYears) || 0
  return { ...base, steps: [{ type: 'INITIAL', percent: down }, { type: 'MONTHLY', percent: 100 - down, months: years ? years * 12 : null }] }
}
