/**
 * The document a client receives — on screen and on paper, from one renderer.
 *
 * Deliberately not built with the admin's Tailwind vocabulary. Print is a
 * different medium: `print-color-adjust` is a suggestion browsers may ignore,
 * so nothing may depend on a background colour surviving; the page is 210mm
 * wide whatever the screen is; and a section that splits across a page boundary
 * mid-table is the one failure that makes a PDF look amateur. Inline styles
 * with explicit `breakInside: avoid` are the reliable way to get all three, and
 * are what the existing `ProposalExport` already proved works in this codebase.
 *
 * Structure follows `profile`, because the two buyers ask different questions
 * first — see `lib/proposal.ts`.
 */

import { BRANDS } from '@/lib/client-document/brand'
import { normalizeFileUrl } from '@/lib/utils/api-url'
import { splitSellingPoint } from '@/components/property/SellingPoints'
import {
  formatMoney, formatProposalDate, instalmentSchedule,
  type Proposal, type ProposalUnit,
} from '@/lib/proposal'

// Print-safe palette. Everything readable in greyscale — a lot of these get
// printed on an office laser printer, not saved as a PDF.
const INK = '#0f172a'
const BODY = '#334155'
const MUTED = '#64748b'
const LINE = '#e2e8f0'
const ACCENT = '#0f172a'

export interface ProposalBranding {
  logoUrl: string
  companyName: string
  phone: string
  email: string
  website: string
}

/** A property abroad is sold as propgrp.com, a Lebanese one as propgrouplb.com. */
export function brandingFor(country?: string | null): ProposalBranding {
  const abroad = (country ?? 'LEBANON') !== 'LEBANON'
  const { site, email, phone } = BRANDS[abroad ? 'INTERNATIONAL' : 'LEBANON']
  return { logoUrl: abroad ? '/brand/propgrp-logo.png' : '/logo.png', companyName: 'PropGroup', phone, email, website: site }
}

export const DEFAULT_BRANDING: ProposalBranding = brandingFor('LEBANON')

const noBreak: React.CSSProperties = { breakInside: 'avoid', pageBreakInside: 'avoid' }

export function ProposalDocument({
  proposal, branding = DEFAULT_BRANDING, generatedAt,
}: {
  proposal: Proposal
  branding?: ProposalBranding
  /** Passed in rather than read from the clock, so server and client agree. */
  generatedAt: string
}) {
  const p = proposal
  const investmentFirst = p.profile === 'investment'

  // The blocks, assembled in the order this document's reader needs them.
  const theProperty = (
    <>
      <Description p={p} />
      <FactsAndAmenities p={p} />
      <Units p={p} />
    </>
  )
  const theInvestment = (
    <>
      <InvestmentCase p={p} />
      <TheNumbers p={p} />
      <Delivery p={p} />
    </>
  )

  return (
    <article
      id="pg-proposal"
      style={{
        width: '210mm',
        maxWidth: '100%',
        margin: '0 auto',
        background: '#fff',
        color: BODY,
        fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
        fontSize: 11,
        lineHeight: 1.55,
      }}
    >
      <Cover p={p} branding={branding} />

      <div style={{ padding: '0 16mm 16mm' }}>
        {investmentFirst ? <>{theInvestment}{theProperty}</> : <>{theProperty}{theInvestment}</>}

        <PaymentPlans p={p} />
        <Gallery p={p} />
        <Location p={p} />
        <Documents p={p} />
        <NextSteps p={p} branding={branding} />
        <Contact branding={branding} generatedAt={generatedAt} p={p} />
      </div>
    </article>
  )
}

// ── Cover ─────────────────────────────────────────────────────────────────────

function Cover({ p, branding }: { p: Proposal; branding: ProposalBranding }) {
  return (
    <header style={{ ...noBreak, padding: '14mm 16mm 0' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={branding.logoUrl} alt={branding.companyName} style={{ height: 34, width: 'auto' }} />
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: INK, letterSpacing: 0.2 }}>
              {branding.companyName}
            </div>
            <div style={{ fontSize: 9, color: MUTED, letterSpacing: 1.2, textTransform: 'uppercase' }}>
              {p.documentTitle}
            </div>
          </div>
        </div>
        {p.reference && (
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 8, color: MUTED, letterSpacing: 1, textTransform: 'uppercase' }}>Reference</div>
            <div style={{ fontSize: 14, fontWeight: 700, color: INK, fontFamily: 'ui-monospace, monospace' }}>
              {p.reference}
            </div>
          </div>
        )}
      </div>

      <div style={{ height: 2, background: ACCENT, margin: '10px 0 14px' }} />

      <h1 style={{ fontSize: 24, lineHeight: 1.2, fontWeight: 700, color: INK, margin: 0 }}>{p.title}</h1>
      <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>{p.location}</div>
      {p.subtitle && (
        <p style={{ fontSize: 11.5, color: BODY, margin: '8px 0 0', maxWidth: '150mm' }}>{p.subtitle}</p>
      )}

      {p.coverImage && (
        <div style={{ ...noBreak, marginTop: 12, borderRadius: 6, overflow: 'hidden', border: `1px solid ${LINE}` }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={normalizeFileUrl(p.coverImage)}
            alt=""
            style={{ display: 'block', width: '100%', height: '78mm', objectFit: 'cover' }}
          />
        </div>
      )}

      <CoverStrip p={p} />
    </header>
  )
}

/**
 * The band under the cover photo: the price, and the four things that qualify it.
 *
 * Which four depends on who is reading. An investor's first question after the
 * price is the return; a family's is how many bedrooms. Both were previously a
 * right-aligned wrapping flex of up to six facts, which ragged badly and put
 * "Built 2019" next to "$285,000" at the same weight.
 */
function CoverStrip({ p }: { p: Proposal }) {
  const i = p.investment
  const fact = (label: string) => p.facts.find((f) => f.label === label)?.value ?? null

  const qualifiers = (p.profile === 'investment'
    ? [
        i.expectedROI != null && { label: 'Expected ROI', value: `${i.expectedROI}%` },
        i.rentalYield != null && { label: 'Rental yield', value: `${i.rentalYield}%` },
        i.downPaymentPercentage != null && { label: 'Down payment', value: `${i.downPaymentPercentage}%` },
        fact('Sizes') && { label: 'Sizes', value: fact('Sizes')! },
        fact('Area') && { label: 'Area', value: fact('Area')! },
        fact('Units') && { label: 'Units', value: fact('Units')! },
        i.isGoldenVisaEligible && { label: 'Residency', value: 'Eligible' },
      ]
    : [
        fact('Bedrooms') && { label: 'Bedrooms', value: fact('Bedrooms')! },
        fact('Bathrooms') && { label: 'Bathrooms', value: fact('Bathrooms')! },
        fact('Area') && { label: 'Area', value: fact('Area')! },
        fact('Sizes') && { label: 'Sizes', value: fact('Sizes')! },
        fact('Floor') && { label: 'Floor', value: fact('Floor')! },
        fact('Units') && { label: 'Units', value: fact('Units')! },
        fact('Type') && { label: 'Type', value: fact('Type')! },
      ]
  ).filter(Boolean).slice(0, 4) as Array<{ label: string; value: string }>

  return (
    <div
      style={{
        ...noBreak,
        marginTop: 12,
        border: `1px solid ${LINE}`,
        borderTop: `2.5px solid ${INK}`,
        borderRadius: '2px 2px 5px 5px',
        display: 'grid',
        // The price takes the space of two qualifiers — it is the headline.
        gridTemplateColumns: `1.6fr repeat(${Math.max(qualifiers.length, 1)}, 1fr)`,
      }}
    >
      <div style={{ padding: '11px 13px', borderRight: `1px solid ${LINE}` }}>
        <div style={{ fontSize: 7.5, color: MUTED, letterSpacing: 0.9, textTransform: 'uppercase' }}>
          {p.price?.prefix ? `${p.price.prefix} — price` : 'Price'}
        </div>
        {p.price ? (
          <div style={{ fontSize: 23, fontWeight: 700, color: INK, lineHeight: 1.15, marginTop: 2 }}>
            {p.price.formatted}
          </div>
        ) : (
          <div style={{ fontSize: 14, fontWeight: 600, color: MUTED, marginTop: 4 }}>On application</div>
        )}
        {p.buildStatus && (
          <div style={{ fontSize: 8.5, color: MUTED, marginTop: 2 }}>{p.buildStatus}</div>
        )}
      </div>
      {qualifiers.map((q, idx) => (
        <div
          key={q.label}
          style={{
            padding: '11px 13px',
            borderRight: idx === qualifiers.length - 1 ? undefined : `1px solid ${LINE}`,
          }}
        >
          <div style={{ fontSize: 7.5, color: MUTED, letterSpacing: 0.9, textTransform: 'uppercase' }}>
            {q.label}
          </div>
          <div style={{ fontSize: 15, fontWeight: 700, color: INK, lineHeight: 1.2, marginTop: 3 }}>
            {q.value}
          </div>
        </div>
      ))}
    </div>
  )
}

// ── Section furniture ─────────────────────────────────────────────────────────

function Section({
  title, subtitle, children,
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
}) {
  return (
    <section style={{ marginTop: 18 }}>
      <div style={{ ...noBreak, marginBottom: 9 }}>
        <h2
          style={{
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: 1.4,
            textTransform: 'uppercase',
            color: INK,
            margin: 0,
            paddingBottom: 5,
            borderBottom: `1.5px solid ${INK}`,
          }}
        >
          {title}
        </h2>
        {subtitle && <div style={{ fontSize: 10, color: MUTED, marginTop: 5 }}>{subtitle}</div>}
      </div>
      {children}
    </section>
  )
}

/**
 * A row of figures, all the same width.
 *
 * These were a wrapping flex with `flex: 1 1 0`, so two metrics stretched to
 * half a page each and four sat at wildly different widths depending on how
 * long their labels were. A grid with a fixed column count is the only way
 * boxes on a printed page line up.
 */
function MetricRow({
  items, columns = 4,
}: {
  items: Array<{ label: string; value: string; note?: string | null }>
  columns?: 2 | 3 | 4
}) {
  if (items.length === 0) return null
  // Never more columns than there are figures, or the last box floats alone.
  const cols = Math.min(columns, items.length)
  return (
    <div
      style={{
        ...noBreak,
        display: 'grid',
        gridTemplateColumns: `repeat(${cols}, 1fr)`,
        gap: 7,
      }}
    >
      {items.map((m) => (
        <div
          key={m.label}
          style={{
            border: `1px solid ${LINE}`,
            borderRadius: 5,
            padding: '10px 11px',
            // A left rule gives the number something to sit against without
            // depending on a background colour surviving the printer.
            borderLeft: `2.5px solid ${INK}`,
          }}
        >
          <div style={{ fontSize: 7.5, color: MUTED, letterSpacing: 0.9, textTransform: 'uppercase' }}>
            {m.label}
          </div>
          <div style={{ fontSize: 19, fontWeight: 700, color: INK, lineHeight: 1.2, marginTop: 3 }}>
            {m.value}
          </div>
          {m.note && <div style={{ fontSize: 8.5, color: MUTED, marginTop: 2, lineHeight: 1.35 }}>{m.note}</div>}
        </div>
      ))}
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 12,
        padding: '5px 0',
        borderBottom: `1px solid ${LINE}`,
      }}
    >
      <span style={{ color: MUTED }}>{label}</span>
      <span style={{ color: INK, fontWeight: 600, textAlign: 'right' }}>{value}</span>
    </div>
  )
}

// ── The investment case ───────────────────────────────────────────────────────

function InvestmentCase({ p }: { p: Proposal }) {
  const i = p.investment
  const metrics = [
    i.expectedROI != null && { label: 'Expected ROI', value: `${i.expectedROI}%`, note: 'Projected return' },
    i.rentalYield != null && { label: 'Rental yield', value: `${i.rentalYield}%`, note: 'Gross, per year' },
    i.capitalGrowth != null && { label: 'Capital growth', value: `${i.capitalGrowth}%`, note: 'Projected' },
    i.annualAppreciation != null && { label: 'Appreciation', value: `${i.annualAppreciation}%`, note: 'Per year' },
  ].filter(Boolean) as Array<{ label: string; value: string; note: string }>

  if (metrics.length === 0) return null

  return (
    <Section
      title="The investment case"
      subtitle={`Projected figures for ${p.countryLabel}. Not a guarantee of future performance.`}
    >
      <MetricRow items={metrics} />
      {i.averageRentPerMonth != null && (
        <div style={{ ...noBreak, fontSize: 10.5, color: BODY, marginTop: 9 }}>
          Comparable units in this area let for around{' '}
          <strong style={{ color: INK }}>{formatMoney(i.averageRentPerMonth, 'USD')} per month</strong>.
        </div>
      )}
    </Section>
  )
}

// ── The numbers ───────────────────────────────────────────────────────────────

function TheNumbers({ p }: { p: Proposal }) {
  const i = p.investment
  const entry = i.minInvestment ?? p.price?.amount ?? null
  const schedule = entry != null && !p.hasPlans
    ? instalmentSchedule(entry, i.downPaymentPercentage, i.installmentYears)
    : null

  const rows: Array<{ label: string; value: string }> = []
  if (entry != null) rows.push({ label: 'Entry price', value: formatMoney(entry, p.price?.currency ?? 'USD') })
  if (schedule) {
    rows.push({ label: `Down payment (${schedule.downPct}%)`, value: formatMoney(schedule.down, p.price?.currency ?? 'USD') })
    rows.push({ label: 'Balance', value: formatMoney(schedule.balance, p.price?.currency ?? 'USD') })
    if (schedule.months > 0) {
      rows.push({ label: `Instalments (${schedule.months} months)`, value: `${formatMoney(schedule.monthly, p.price?.currency ?? 'USD')} / month` })
    }
  }
  if (i.serviceFee != null) rows.push({ label: 'Service fee', value: `${formatMoney(i.serviceFee, 'USD')} / year` })
  if (i.propertyTax != null) rows.push({ label: 'Property tax', value: `${formatMoney(i.propertyTax, 'USD')} / year` })
  if (i.mortgageAvailable) rows.push({ label: 'Mortgage', value: 'Available in this market' })

  const residency = i.isGoldenVisaEligible

  if (rows.length === 0 && !residency) return null

  return (
    <Section title="What it costs" subtitle={schedule?.months ? 'Payment schedule based on the plan below.' : undefined}>
      {rows.length > 0 && (
        <div style={{ ...noBreak, fontSize: 11 }}>
          {rows.map((r) => <Row key={r.label} {...r} />)}
        </div>
      )}
      {residency && (
        <div
          style={{
            ...noBreak,
            marginTop: 10,
            border: `1.5px solid ${INK}`,
            borderRadius: 5,
            padding: '9px 11px',
          }}
        >
          <div style={{ fontSize: 10, fontWeight: 700, color: INK, letterSpacing: 0.4 }}>
            Eligible for residency by investment
          </div>
          <div style={{ fontSize: 10, color: BODY, marginTop: 2 }}>
            {i.goldenVisaMinAmount != null
              ? `Purchases from ${formatMoney(i.goldenVisaMinAmount, 'USD')} qualify for a residency permit in ${p.countryLabel}.`
              : `This property qualifies towards a residency permit in ${p.countryLabel}.`}{' '}
            Terms are set by the authorities and can change — we will confirm the current rules before you commit.
          </div>
        </div>
      )}
    </Section>
  )
}

// ── Delivery ──────────────────────────────────────────────────────────────────

function Delivery({ p }: { p: Proposal }) {
  const i = p.investment
  const completion = formatProposalDate(i.completionDate)
  const handover = formatProposalDate(i.handoverDate)
  if (!completion && !handover && !p.buildStatus) return null

  return (
    <Section title="Delivery">
      <MetricRow
        columns={3}
        items={[
          p.buildStatus && { label: 'Stage', value: p.buildStatus },
          completion && { label: 'Completion', value: completion, note: 'Building finished' },
          handover && { label: 'Handover', value: handover, note: 'Keys to the buyer' },
        ].filter(Boolean) as Array<{ label: string; value: string; note?: string }>}
      />
    </Section>
  )
}

// ── The property ──────────────────────────────────────────────────────────────

function Description({ p }: { p: Proposal }) {
  if (!p.description && p.highlights.length === 0) return null
  return (
    <Section title={p.profile === 'investment' ? 'The property' : 'About'}>
      {p.description && (
        <p style={{ fontSize: 11, color: BODY, margin: 0, whiteSpace: 'pre-line' }}>{p.description}</p>
      )}
      {p.highlights.length > 0 && (
        <ul
          style={{
            ...noBreak,
            listStyle: 'none',
            padding: 0,
            margin: p.description ? '10px 0 0' : 0,
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '3px 16px',
          }}
        >
          {p.highlights.map((h) => (
            <li key={h} style={{ fontSize: 10.5, color: BODY, paddingLeft: 12, position: 'relative' }}>
              <span style={{ position: 'absolute', left: 0, color: INK, fontWeight: 700 }}>·</span>
              {/* "Point — detail": the point in bold, its detail after it. */}
              <strong style={{ color: INK, fontWeight: 600 }}>{splitSellingPoint(h).point}</strong>
              {splitSellingPoint(h).detail && <> — {splitSellingPoint(h).detail}</>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

function FactsAndAmenities({ p }: { p: Proposal }) {
  if (p.facts.length === 0 && p.amenities.length === 0) return null
  return (
    <Section title="Specification">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
        {p.facts.length > 0 && (
          <div style={{ ...noBreak, flex: '1 1 70mm', minWidth: '60mm', fontSize: 10.5 }}>
            {p.facts.map((f) => <Row key={f.label} label={f.label} value={f.value} />)}
          </div>
        )}
        {p.amenities.length > 0 && (
          <div style={{ ...noBreak, flex: '1 1 70mm', minWidth: '60mm' }}>
            <div style={{ fontSize: 8, color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 5 }}>
              Building amenities
            </div>
            <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 12px' }}>
              {p.amenities.map((a) => (
                <li key={a} style={{ fontSize: 10.5, color: BODY, paddingLeft: 12, position: 'relative' }}>
                  <span style={{ position: 'absolute', left: 0, color: INK, fontWeight: 700 }}>·</span>
                  {a}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Section>
  )
}

// ── Units ─────────────────────────────────────────────────────────────────────

function Units({ p }: { p: Proposal }) {
  // A single unit is already described on the cover and in the specification —
  // repeating it as a one-row table is noise.
  if (p.units.length <= 1 && p.units[0]?.options.length === 0) return null

  const anyOptions = p.units.some((u) => u.options.length > 0)

  return (
    <Section
      title={p.units.length > 1 ? 'Units & prices' : 'Finish options'}
      subtitle={anyOptions ? 'Each finish is priced per m², so the total follows the size of the unit.' : undefined}
    >
      {p.units.length > 1 && (
        <table style={{ ...noBreak, width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${INK}` }}>
              <Th align="left">Unit</Th>
              <Th align="left">Type</Th>
              <Th align="right">Beds</Th>
              <Th align="right">Area</Th>
              <Th align="right">Floor</Th>
              <Th align="right">Price</Th>
            </tr>
          </thead>
          <tbody>
            {p.units.map((u) => (
              <tr key={u.id} style={{ borderBottom: `1px solid ${LINE}` }}>
                <Td>
                  <span style={{ color: INK, fontWeight: 600 }}>{u.label}</span>
                  {u.ref && (
                    <span style={{ color: MUTED, fontFamily: 'ui-monospace, monospace', fontSize: 9, marginLeft: 5 }}>
                      {u.ref}
                    </span>
                  )}
                </Td>
                <Td>{u.kindLabel}</Td>
                <Td align="right">{u.bedrooms ?? '—'}</Td>
                <Td align="right">{u.areaSqm != null ? `${u.areaSqm} m²` : '—'}</Td>
                <Td align="right">{u.floor != null ? (u.floor === 0 ? 'G' : u.floor) : '—'}</Td>
                <Td align="right">
                  {u.price
                    ? <span style={{ color: INK, fontWeight: 600 }}>{formatMoney(u.price.amount, u.price.currency)}</span>
                    : <span style={{ color: MUTED }}>On application</span>}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {p.units.filter((u) => u.options.length > 0).map((u) => (
        <UnitOptions key={u.id} unit={u} showLabel={p.units.length > 1} />
      ))}
    </Section>
  )
}

function UnitOptions({ unit, showLabel }: { unit: ProposalUnit; showLabel: boolean }) {
  const anyDown = unit.options.some((o) => o.downPayment != null)
  return (
    <div style={{ ...noBreak, marginTop: 12 }}>
      {showLabel && (
        <div style={{ fontSize: 9, color: MUTED, letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 4 }}>
          {unit.label}
          {unit.areaSqm != null && ` · ${unit.areaSqm} m²`}
          {unit.areaSplit && ` (${unit.areaSplit})`}
        </div>
      )}
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
        <thead>
          <tr style={{ borderBottom: `1px solid ${INK}` }}>
            <Th align="left">Finish</Th>
            <Th align="right">Price / m²</Th>
            <Th align="right">Total</Th>
            {anyDown && <Th align="right">Down payment</Th>}
          </tr>
        </thead>
        <tbody>
          {unit.options.map((o) => (
            <tr key={`${o.name}-${o.view}`} style={{ borderBottom: `1px solid ${LINE}` }}>
              <Td>
                <span style={{ color: INK, fontWeight: 600 }}>{o.name}{o.view && `, ${o.view}`}</span>
                {o.description && (
                  <div style={{ color: MUTED, fontSize: 9.5, marginTop: 1 }}>{o.description}</div>
                )}
              </Td>
              <Td align="right">{o.pricePerSqm != null ? formatMoney(o.pricePerSqm, o.currency) : '—'}</Td>
              <Td align="right">
                {o.total != null
                  ? <span style={{ color: INK, fontWeight: 600 }}>{formatMoney(o.total, o.currency)}</span>
                  : '—'}
              </Td>
              {anyDown && <Td align="right">
                {o.downPayment != null
                  ? (o.downPayment <= 100 ? `${o.downPayment}%` : formatMoney(o.downPayment, o.currency))
                  : '—'}
              </Td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Th({ children, align = 'left' }: { children: React.ReactNode; align?: 'left' | 'right' }) {
  return (
    <th
      style={{
        textAlign: align,
        padding: '0 6px 5px',
        fontSize: 8,
        fontWeight: 700,
        letterSpacing: 0.8,
        textTransform: 'uppercase',
        color: MUTED,
      }}
    >
      {children}
    </th>
  )
}

function Td({ children, align = 'left' }: { children: React.ReactNode; align?: 'left' | 'right' }) {
  return <td style={{ textAlign: align, padding: '6px', color: BODY, verticalAlign: 'top' }}>{children}</td>
}

// ── Payment plans ─────────────────────────────────────────────────────────────

function PaymentPlans({ p }: { p: Proposal }) {
  if (p.paymentPlans.length === 0) return null
  const base = p.investment.minInvestment ?? p.price?.amount ?? null
  const currency = p.price?.currency ?? 'USD'

  return (
    <Section title="Payment plans">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {p.paymentPlans.map((plan, i) => {
          return (
            <div
              key={i}
              style={{
                ...noBreak,
                flex: '1 1 58mm',
                minWidth: '52mm',
                border: `1px solid ${LINE}`,
                borderRadius: 5,
                padding: '10px 12px',
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 700, color: INK }}>{plan.name}</div>
              {plan.steps.map((step, n) => {
                const total = base != null && step.percentage ? (base * step.percentage) / 100 : null
                return (
                  <div key={n} style={{ display: 'flex', gap: 6, fontSize: 10, color: BODY, marginTop: 3 }}>
                    <span style={{ width: 28, flexShrink: 0, color: INK, fontWeight: 700 }}>{step.percentage ? `${step.percentage}%` : ''}</span>
                    <span style={{ flex: 1 }}>{step.label}</span>
                    {total != null && (
                      <span style={{ color: INK, fontWeight: 600 }}>
                        {formatMoney(step.months ? Math.round(total / step.months) : Math.round(total), currency)}{step.months ? ' / month' : ''}
                      </span>
                    )}
                  </div>
                )
              })}
              {plan.note && (
                <div style={{ fontSize: 9.5, color: MUTED, marginTop: 4 }}>{plan.note}</div>
              )}
            </div>
          )
        })}
      </div>
      {base != null && (
        <div style={{ fontSize: 9, color: MUTED, marginTop: 6 }}>
          Instalments calculated on {formatMoney(base, currency)}. Final figures are confirmed on reservation.
        </div>
      )}
    </Section>
  )
}

// ── Gallery, location, documents, contact ─────────────────────────────────────

function Gallery({ p }: { p: Proposal }) {
  if (p.gallery.length === 0) return null
  return (
    <Section title="Photographs">
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        {p.gallery.map((src, i) => (
          <div key={`${src}-${i}`} style={{ ...noBreak, borderRadius: 4, overflow: 'hidden', border: `1px solid ${LINE}` }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={normalizeFileUrl(src)}
              alt=""
              style={{ display: 'block', width: '100%', height: '52mm', objectFit: 'cover' }}
            />
          </div>
        ))}
      </div>
    </Section>
  )
}

function Location({ p }: { p: Proposal }) {
  if (!p.mapUrl && !p.virtualTourUrl) return null
  return (
    <Section title="Location & viewing">
      <div style={{ ...noBreak, fontSize: 10.5 }}>
        <Row label="Address" value={p.location} />
        {p.mapUrl && <Row label="Map" value={p.mapUrl} />}
        {p.virtualTourUrl && <Row label="Virtual tour" value={p.virtualTourUrl} />}
      </div>
    </Section>
  )
}

function Documents({ p }: { p: Proposal }) {
  if (p.documents.length === 0) return null
  return (
    <Section title="Documents" subtitle="Available on request, or at the links below.">
      <div style={{ ...noBreak, fontSize: 10.5 }}>
        {p.documents.map((d) => <Row key={d.id} label={d.type} value={d.title} />)}
      </div>
    </Section>
  )
}

/**
 * What to do about it.
 *
 * A proposal that stops at the specification leaves the reader with no next
 * move. The steps differ by market for a real reason: an off-plan purchase
 * abroad is a reservation and a payment schedule, a Lebanese resale is a
 * viewing.
 */
function NextSteps({ p, branding }: { p: Proposal; branding: ProposalBranding }) {
  const steps = p.profile === 'investment'
    ? [
        'Tell us which unit and finish interest you and we will confirm current availability.',
        p.investment.downPaymentPercentage != null
          ? `Reserve it with the ${p.investment.downPaymentPercentage}% down payment; the balance follows the schedule above.`
          : 'Reserve it with the agreed down payment; the balance follows the schedule above.',
        'We handle the contract, the transfer and the paperwork end to end, remotely if you prefer.',
      ]
    : [
        'Tell us when suits and we will arrange a viewing.',
        'We negotiate on your behalf and confirm the final terms with the owner.',
        'We see the sale through — notary, registration and handover.',
      ]

  return (
    <Section title="Next steps">
      <ol style={{ ...noBreak, margin: 0, padding: 0, listStyle: 'none', counterReset: 'step' }}>
        {steps.map((step, i) => (
          <li
            key={step}
            style={{
              display: 'flex',
              gap: 10,
              padding: '7px 0',
              borderBottom: i === steps.length - 1 ? undefined : `1px solid ${LINE}`,
            }}
          >
            <span
              style={{
                flex: '0 0 auto',
                width: 17,
                height: 17,
                borderRadius: 999,
                border: `1.5px solid ${INK}`,
                color: INK,
                fontSize: 9,
                fontWeight: 700,
                lineHeight: '14px',
                textAlign: 'center',
              }}
            >
              {i + 1}
            </span>
            <span style={{ fontSize: 10.5, color: BODY }}>{step}</span>
          </li>
        ))}
      </ol>
      <div style={{ ...noBreak, fontSize: 10.5, color: INK, marginTop: 9, fontWeight: 600 }}>
        Call {branding.phone} or email {branding.email}
        {p.reference && <span style={{ fontWeight: 400, color: MUTED }}> quoting {p.reference}</span>}.
      </div>
    </Section>
  )
}

function Contact({
  branding, generatedAt, p,
}: {
  branding: ProposalBranding
  generatedAt: string
  p: Proposal
}) {
  return (
    <footer style={{ ...noBreak, marginTop: 20, paddingTop: 12, borderTop: `1.5px solid ${INK}` }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 700, color: INK }}>{branding.companyName}</div>
          <div style={{ fontSize: 10.5, color: BODY, marginTop: 3 }}>
            {branding.phone} · {branding.email}
          </div>
          <div style={{ fontSize: 10.5, color: MUTED }}>{branding.website}</div>
        </div>
        <div style={{ textAlign: 'right', fontSize: 9, color: MUTED, maxWidth: '95mm' }}>
          <div>
            Prepared {generatedAt}
            {p.reference && ` · ${p.reference}`}
          </div>
          <p style={{ margin: '5px 0 0', lineHeight: 1.45 }}>
            Prices, availability and projected returns are indicative and subject to change without
            notice. This document is for information only and does not form part of any offer or
            contract. Figures shown are not a guarantee of future performance.
          </p>
        </div>
      </div>
    </footer>
  )
}
