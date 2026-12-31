/**
 * A property's payment plans (`Building.paymentPlans`), put into words.
 *
 * A plan is a list of steps that add up to 100% ("10% initial, 10% after 3
 * months, 50% in 40 monthly instalments, 30% on handover"). Plans saved before
 * steps existed hold only `downPaymentPct` and `months`; `planSteps` reads both.
 *
 * COPIED, and kept the same in wording: this file is also
 * `propgroup/apps/backend/src/utils/payment-plans.ts`, and the back office has
 * `propgroupleb/apps/web/src/lib/payment-plans.ts` (which adds the editor's
 * paste reader). Change all three together.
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

/**
 * The first plan in the shape older screens read off a finish (unit prices,
 * compare, the PDF brochure), so they agree with the plans on the property.
 * Null when the property has no plan, and what the finish itself holds stands.
 */
export function finishTerms(raw: unknown): { initialPayment: number | null; paymentPlanDetails: Record<string, unknown> | null } | null {
  const plan = termPlans(raw)[0];
  if (!plan) return null;
  const steps = planSteps(plan);
  if (!steps.length) return { initialPayment: null, paymentPlanDetails: null };
  const monthly = steps.find((s) => s.type === 'MONTHLY' && s.months && s.percent);
  // Fixed amounts have no share of their own: together they pay what the percentages leave.
  const fixed = steps.find((s) => !s.percent && Number(s.amount) > 0);
  const rest = 100 - steps.reduce((sum, s) => sum + (Number(s.percent) || 0), 0);
  const shares: PlanStep[] = steps.flatMap((s) =>
    s === fixed && rest > 0
      ? [s.type === 'MONTHLY' ? { type: 'MONTHLY', percent: rest } : { type: 'OTHER', percent: rest, label: 'Fixed payments' }]
      : s.percent ? [s] : []);
  const type = { INITIAL: 'upfront', MONTHLY: 'installment', HANDOVER: 'handover' } as Record<string, string>;
  return {
    initialPayment: steps.find((s) => s.type === 'INITIAL' && s.percent)?.percent ?? null,
    paymentPlanDetails: {
      summary: planTitle(plan),
      ...(monthly ? { installmentMonths: monthly.months, installmentFrequency: 'monthly' } : {}),
      milestones: shares.map((s) => ({ label: stepLabel(s, plan.interestFree), percentage: s.percent ?? 0, ...(type[s.type] ? { type: type[s.type] } : {}) })),
    },
  };
}
