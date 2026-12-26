/**
 * The PDF a client receives.
 *
 * Drawn with @react-pdf/renderer, so these are PDF primitives and not DOM
 * elements: no Tailwind, no CSS variables. Only `lib/client-document/render.tsx`
 * imports this file, which keeps the renderer out of every page's bundle.
 *
 * propgrp.com's own "Export to PDF" has a sibling of this layout
 * (propgroup/apps/web/src/components/pdf/BrochureDocument.tsx). That one is
 * built by a visitor from live data; this one by the office, with edits.
 */

import { Document, Font, Image, Link, Page, Path, StyleSheet, Svg, Text, View } from '@react-pdf/renderer'
import { COLUMNS_PER_TABLE, type CompareColumn, type CompareRow, type Comparison } from '@/lib/client-document/compare'
import type { PrintDocument, PrintLine, PrintPlan, PrintProject, PrintStep, PrintUnit } from '@/lib/client-document/print'
import type { TextBlock } from '@/lib/client-document/text'

/** A decoded photo. Its size is needed to lay out rows without cropping. */
export interface LoadedImage { src: string; width: number; height: number }

export interface ClientDocumentPdfProps {
  doc: PrintDocument
  /** Photos by original URL. One that failed to load is simply absent. */
  images: Record<string, LoadedImage>
  logo: LoadedImage | null
}

/** The navy of the PropGroup logo. */
const NAVY = '#003366'
const GOLD = '#C49A2E'
const INK = '#1e293b'
const BODY = '#475569'
const MUTED = '#64748b'
const LINE = '#e2e8f0'
const SOFT = '#f4f7fa'

const FONT = 'Plus Jakarta Sans'
const MARGIN = 40
const CONTENT = 595.28 - MARGIN * 2
const GAP = 6

export function registerFonts(baseUrl: string) {
  Font.register({
    family: FONT,
    fonts: [400, 600, 700].map(fontWeight => ({
      src: `${baseUrl}/plus-jakarta-sans-latin-${fontWeight}-normal.woff`,
      fontWeight,
    })),
  })
  // The default breaks words with hyphens, including project names and prices.
  Font.registerHyphenationCallback(word => [word])
}

const s = StyleSheet.create({
  page: { fontFamily: FONT, fontSize: 9, color: INK, paddingTop: 36, paddingBottom: 58, paddingHorizontal: MARGIN },
  // Not on the page: the renderer silently drops a block holding a page-number
  // text (`render`) that has a line height, inherited or its own.
  // The size belongs here too: line height is resolved against this element's.
  body: { fontSize: 9, lineHeight: 1.4 },
  footer: {
    position: 'absolute', bottom: 22, left: MARGIN, right: MARGIN, paddingTop: 8,
    borderTopWidth: 0.75, borderTopColor: LINE, flexDirection: 'row', justifyContent: 'space-between',
  },
  footerText: { fontSize: 7.5, color: MUTED },
  h1: { fontSize: 22, fontWeight: 700, color: NAVY, lineHeight: 1.2 },
  h2: { fontSize: 12.5, fontWeight: 700, color: NAVY, marginBottom: 7, lineHeight: 1.3 },
  section: { marginTop: 16 },
  muted: { color: MUTED },
  row: { flexDirection: 'row' },
  between: { flexDirection: 'row', justifyContent: 'space-between' },
  link: { color: NAVY, textDecoration: 'underline' },
  th: { fontSize: 7.5, fontWeight: 600, color: MUTED },
  num: { textAlign: 'right' },
})

export function ClientDocumentPdf(props: ClientDocumentPdfProps) {
  const { doc } = props
  const many = doc.projects.length !== 1
  return (
    <Document title={doc.preparedFor ? `${doc.title} for ${doc.preparedFor}` : doc.title} author="PropGroup">
      {many && (
        <Page size="A4" style={s.page}>
          <Footer doc={doc} />
          <View style={s.body}>
            <Letterhead {...props} />
            <Text style={s.h1}>{doc.title}</Text>
            <Paragraphs lines={doc.intro} style={{ marginTop: 8, fontSize: 10, lineHeight: 1.5 }} />
            {doc.projects.length > 0 && <Overview {...props} />}
            {doc.projects.length === 0 && <Closing doc={doc} />}
          </View>
        </Page>
      )}
      {doc.projects.map((project, i) => (
        <Page key={project.key} size="A4" style={s.page}>
          <Footer doc={doc} />
          <View style={s.body}>
            {!many && (
              <>
                <Letterhead {...props} title={doc.title} />
                {doc.intro.length > 0 && (
                  <View style={{ marginBottom: 14 }}>
                    <Paragraphs lines={doc.intro} style={{ fontSize: 10, lineHeight: 1.5 }} />
                  </View>
                )}
              </>
            )}
            <ProjectSection {...props} project={project} />
            {i === doc.projects.length - 1 && <Closing doc={doc} />}
          </View>
        </Page>
      ))}
    </Document>
  )
}

function Letterhead({ logo, doc, title }: ClientDocumentPdfProps & { title?: string }) {
  return (
    <View style={[s.between, { alignItems: 'center', marginBottom: 18, paddingBottom: 12, borderBottomWidth: 0.75, borderBottomColor: LINE }]}>
      {logo
        ? <Image src={logo.src} style={{ height: 40, width: Math.min(40 * (logo.width / logo.height), 170), objectFit: 'contain' }} />
        : <Text style={{ fontSize: 16, fontWeight: 700, color: NAVY }}>PropGroup</Text>}
      <View style={{ alignItems: 'flex-end', maxWidth: 320 }}>
        {title ? <Text style={{ fontSize: 11, lineHeight: 1.4, fontWeight: 700, color: NAVY }}>{title}</Text> : null}
        {doc.preparedFor ? <Text style={{ fontSize: 10, fontWeight: 600 }}>Prepared for {doc.preparedFor}</Text> : null}
        <Text style={s.muted}>{[doc.date, doc.preparedBy.name].filter(Boolean).join('   ·   ')}</Text>
      </View>
    </View>
  )
}

function Footer({ doc }: { doc: PrintDocument }) {
  return (
    <View fixed style={s.footer}>
      <Text style={s.footerText}>{['PropGroup', doc.office.phone, doc.office.email, doc.office.site].filter(Boolean).join('   ·   ')}</Text>
      <Text style={s.footerText} render={({ pageNumber, totalPages }) => `${pageNumber} / ${totalPages}`} />
    </View>
  )
}

function Paragraphs({ lines, style }: { lines: string[]; style: { fontSize: number; lineHeight: number; marginTop?: number } }) {
  if (!lines.length) return null
  const { marginTop = 0, ...text } = style
  return (
    <View style={{ marginTop }}>
      {lines.map((line, i) => <Text key={i} style={[text, { color: BODY, marginTop: i ? 5 : 0 }]}>{line}</Text>)}
    </View>
  )
}

// ── First page: everything in the document, side by side ──────────────────────

interface Row { unit: PrintUnit; line: PrintLine; first: boolean }

const rowsOf = (p: PrintProject): Row[] =>
  (p.single ? [p.single] : p.units).flatMap(unit => unit.lines.map((line, i) => ({ unit, line, first: i === 0 })))

function Overview({ doc, images }: ClientDocumentPdfProps) {
  const { comparison, showOptionList, projects } = doc
  if (!comparison && !showOptionList) {
    return (
      <View style={{ marginTop: 14 }}>
        <Covers projects={projects} images={images} />
        {projects.map(p => (
          <View key={p.key} wrap={false} style={[s.between, { paddingVertical: 6, borderBottomWidth: 0.5, borderBottomColor: LINE, gap: 12 }]}>
            <Text style={{ flex: 1, fontSize: 10, fontWeight: 600 }}>{p.title}</Text>
            <Text style={s.muted}>{[p.location, p.ref].filter(Boolean).join('   ·   ')}</Text>
          </View>
        ))}
      </View>
    )
  }
  return (
    <View style={{ marginTop: 16 }}>
      {comparison ? <ComparisonTables comparison={comparison} images={images} compact={doc.intro.length > 0} /> : <Covers projects={projects} images={images} />}
      {showOptionList && (
        <View style={{ marginTop: comparison ? 20 : 0 }}>
          {comparison && <Text style={s.h2}>Every option</Text>}
          <OptionList doc={doc} />
        </View>
      )}
    </View>
  )
}

function Covers({ projects, images }: { projects: PrintProject[]; images: Record<string, LoadedImage> }) {
  const covers = projects.map(p => firstLoaded(p.photos, images)).filter(isImage).slice(0, 3)
  if (!covers.length) return null
  return (
    <View style={[s.row, { gap: GAP, marginBottom: 16 }]}>
      {covers.map((img, i) => <Image key={i} src={img.src} style={{ flex: 1, height: 130, objectFit: 'cover', borderRadius: 4 }} />)}
    </View>
  )
}

const LABEL_WIDTH = 104

/** Side by side, as many columns as fit, then the next ones underneath. */
function ComparisonTables({ comparison: c, images, compact }: { comparison: Comparison; images: Record<string, LoadedImage>; compact: boolean }) {
  // Shared out evenly: five columns are 3 and 2, never 4 and a lone one.
  const tables = Math.ceil(c.columns.length / COLUMNS_PER_TABLE)
  const size = Math.ceil(c.columns.length / tables)
  return (
    <View>
      {Array.from({ length: tables }, (_, i) => {
        const pick = <T,>(list: T[]) => list.slice(i * size, (i + 1) * size)
        return (
          <View key={i} break={i > 0}>
            <CompareHeader columns={pick(c.columns)} images={images} compact={compact} />
            {c.groups.map(g => {
              const rows = g.rows
                .map(r => ({ ...r, values: pick(r.values), lowest: r.lowest === null ? null : r.lowest - i * size }))
                .filter(r => r.values.some(v => v.length))
              if (!rows.length) return null
              return (
                <View key={g.title}>
                  <View wrap={false}>
                    <CompareGroup title={g.title} />
                    <CompareLine row={rows[0]} strong={rows[0].label === 'Price'} />
                  </View>
                  {rows.slice(1).map(r => <CompareLine key={r.label} row={r} />)}
                </View>
              )
            })}
            {(c.amenities.length > 0 || c.sharedAmenities.length > 0) && (
              <View wrap={false}>
                <CompareGroup title="Amenities" />
                {c.sharedAmenities.length > 0 && (
                  <View style={[s.row, { paddingVertical: 3, borderBottomWidth: 0.5, borderBottomColor: LINE }]}>
                    <Text style={{ width: LABEL_WIDTH, fontSize: 8, color: MUTED }}>{c.columns.length === 2 ? 'Both have' : 'All have'}</Text>
                    <Text style={{ flex: 1, paddingLeft: 10, fontSize: 8.5 }}>{c.sharedAmenities.join(', ')}</Text>
                  </View>
                )}
                {c.amenities.map(a => (
                  <View key={a.label} style={[s.row, { paddingVertical: 2.5, borderBottomWidth: 0.5, borderBottomColor: LINE, alignItems: 'center' }]}>
                    <Text style={{ width: LABEL_WIDTH, fontSize: 8, color: MUTED, paddingRight: 6 }}>{a.label}</Text>
                    {pick(a.has).map((has, j) => (
                      <View key={j} style={{ flex: 1, paddingLeft: 10 }}>
                        {has ? <Tick /> : <Text style={{ fontSize: 8, color: MUTED }}>–</Text>}
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            )}
          </View>
        )
      })}
    </View>
  )
}

/** Lower photos make room for an opening message, to keep it all on one page. */
function CompareHeader({ columns, images, compact }: { columns: CompareColumn[]; images: Record<string, LoadedImage>; compact: boolean }) {
  const height = compact ? 64 : columns.length > 2 ? 76 : 92
  return (
    <View wrap={false} style={[s.row, { paddingBottom: 6 }]}>
      <View style={{ width: LABEL_WIDTH, justifyContent: 'flex-end' }}>
        <Text style={{ fontSize: 7.5, lineHeight: 1.35, color: MUTED }}>A dash means we have no information on that point yet.</Text>
      </View>
      {columns.map(c => {
        const photo = firstLoaded(c.photos, images)
        return (
          <View key={c.key} style={{ flex: 1, paddingLeft: 10 }}>
            {photo
              ? <Image src={photo.src} style={{ height, width: '100%', objectFit: 'cover', borderRadius: 4 }} />
              : <View style={{ height, backgroundColor: SOFT, borderRadius: 4 }} />}
            <Text style={{ fontSize: columns.length > 2 ? 9 : 11, lineHeight: 1.3, fontWeight: 700, color: NAVY, marginTop: 7 }}>{c.title}</Text>
            {c.subtitle ? <Text style={{ fontSize: 8, color: BODY, marginTop: 1 }}>{c.subtitle}</Text> : null}
          </View>
        )
      })}
    </View>
  )
}

function CompareGroup({ title }: { title: string }) {
  return (
    <View style={{ backgroundColor: SOFT, borderRadius: 3, paddingVertical: 2.5, paddingHorizontal: 7, marginTop: 5, marginBottom: 1 }}>
      <Text style={{ fontSize: 8, fontWeight: 700, color: NAVY }}>{title}</Text>
    </View>
  )
}

function CompareLine({ row, strong = false }: { row: CompareRow; strong?: boolean }) {
  return (
    <View wrap={false} style={[s.row, { paddingVertical: strong ? 4 : 2.75, borderBottomWidth: 0.5, borderBottomColor: LINE }]}>
      <Text style={{ width: LABEL_WIDTH, fontSize: 8, color: MUTED, paddingRight: 6 }}>{row.label}</Text>
      {row.values.map((lines, i) => (
        <View key={i} style={{ flex: 1, paddingLeft: 10 }}>
          {(lines.length ? lines : ['–']).map((text, j) => (
            <Text key={j} style={{ fontSize: strong ? 12 : 8.5, fontWeight: strong ? 700 : 400, color: strong ? NAVY : lines.length ? INK : MUTED }}>
              {text}
              {row.lowest === i && <Text style={{ fontSize: 7.5, fontWeight: 600, color: '#8a6a14' }}>{'   Lowest'}</Text>}
            </Text>
          ))}
        </View>
      ))}
    </View>
  )
}

function Tick() {
  return (
    <Svg width={8} height={8} viewBox="0 0 10 10">
      <Path d="M1.5 5.4 L4 7.9 L8.6 2.3" stroke={GOLD} strokeWidth={1.6} fill="none" />
    </Svg>
  )
}

function OptionList({ doc }: { doc: PrintDocument }) {
  const all = doc.projects.flatMap(rowsOf)
  const show = { area: all.some(r => r.line.area), first: all.some(r => r.line.firstPayment), price: doc.showPrices }
  return (
    <View>
      <View style={[s.row, { paddingBottom: 5, borderBottomWidth: 1, borderBottomColor: NAVY }]}>
        <Text style={[s.th, { flex: 3 }]}>Unit</Text>
        <Text style={[s.th, { flex: 2.4 }]}>Option</Text>
        {show.area && <Text style={[s.th, s.num, { flex: 1.1 }]}>Size</Text>}
        {show.first && <Text style={[s.th, s.num, { flex: 2 }]}>First payment</Text>}
        {show.price && <Text style={[s.th, s.num, { flex: 1.8 }]}>Price</Text>}
      </View>
      {doc.projects.map(p => {
        const rows = rowsOf(p)
        // The title travels with its first row so it is never left at a page's foot.
        return (
          <View key={p.key}>
            <View wrap={false}>
              <View style={[s.between, { paddingTop: 9, paddingBottom: 3, gap: 12 }]}>
                <Text style={{ fontSize: 10, fontWeight: 700, color: NAVY, flex: 1 }}>{p.title}</Text>
                <Text style={[s.muted, { fontSize: 8 }]}>
                  {[p.ref, p.location.split(', ').slice(-2).join(', '), p.yield && `${p.yield} projected yield`].filter(Boolean).join('  ·  ')}
                </Text>
              </View>
              {rows[0] && <OptionRow {...rows[0]} show={show} />}
            </View>
            {rows.slice(1).map(r => <OptionRow key={`${r.unit.id}${r.line.key}`} {...r} show={show} />)}
          </View>
        )
      })}
    </View>
  )
}

function OptionRow({ unit, line, first, show }: Row & { show: { area: boolean; first: boolean; price: boolean } }) {
  return (
    <View wrap={false} style={[s.row, { paddingVertical: 4, borderBottomWidth: 0.5, borderBottomColor: LINE, fontSize: 8.5 }]}>
      <Text style={{ flex: 3, paddingRight: 6 }}>{first ? unit.shortName : ''}</Text>
      <Text style={{ flex: 2.4, color: BODY, paddingRight: 6 }}>{optionText(line)}</Text>
      {show.area && <Text style={[s.num, { flex: 1.1, color: BODY }]}>{line.area ? `${line.area} m²` : '–'}</Text>}
      {show.first && <Text style={[s.num, { flex: 2, color: BODY }]}>{line.firstPayment || '–'}</Text>}
      {show.price && <Text style={[s.num, { flex: 1.8, fontWeight: 700 }]}>{line.price}</Text>}
    </View>
  )
}

const optionText = (line: PrintLine) => [line.name, line.view && (line.name ? line.view.toLowerCase() : line.view)].filter(Boolean).join(', ')

// ── One property ──────────────────────────────────────────────────────────────

function ProjectSection({ project: p, images }: ClientDocumentPdfProps & { project: PrintProject }) {
  const [hero, ...rest] = p.photos.map(url => images[url]).filter(isImage)
  const perRow = p.facts.length === 4 || p.facts.length > 6 ? 4 : Math.min(3, p.facts.length)
  const columns = `${100 / Math.max(1, perRow)}%`
  return (
    <View>
      {hero && <Image src={hero.src} style={{ width: CONTENT, height: 148, objectFit: 'cover', borderRadius: 5, marginBottom: 14 }} />}

      <View style={[s.between, { gap: 20 }]}>
        <View style={{ flex: 1 }}>
          <Text style={[s.h1, { fontSize: 19 }]}>{p.title}</Text>
          <Text style={[s.muted, { marginTop: 4 }]}>{[p.location, p.ref].filter(Boolean).join('   ·   ')}</Text>
          {p.single?.facts ? <Text style={{ marginTop: 4, fontSize: 10, fontWeight: 600 }}>{p.single.facts}</Text> : null}
        </View>
        {p.price ? (
          <View style={{ alignItems: 'flex-end', maxWidth: 200 }}>
            {p.priceIsFrom && <Text style={[s.muted, { fontSize: 8 }]}>From</Text>}
            <Text style={{ fontSize: 19, fontWeight: 700, color: NAVY, lineHeight: 1.2, textAlign: 'right' }}>{p.price}</Text>
            {p.single && <Text style={[s.muted, { fontSize: 8.5 }]}>{optionText(p.single.lines[0])}</Text>}
          </View>
        ) : null}
      </View>

      {p.note.length > 0 && (
        <View style={{ marginTop: 12, paddingLeft: 12, borderLeftWidth: 2.5, borderLeftColor: GOLD }}>
          {p.note.map((line, i) => <Text key={i} style={{ fontSize: 10, lineHeight: 1.5, marginTop: i ? 4 : 0 }}>{line}</Text>)}
        </View>
      )}

      {p.summary ? <Text style={{ marginTop: 10, fontSize: 10, color: BODY, lineHeight: 1.5 }}>{p.summary}</Text> : null}

      {p.facts.length > 0 && (
        <View wrap={false} style={{ marginTop: 14, backgroundColor: SOFT, borderRadius: 5, paddingVertical: 5, paddingHorizontal: 12, flexDirection: 'row', flexWrap: 'wrap' }}>
          {p.facts.map((f, i) => (
            <View key={i} style={{ width: columns, paddingVertical: 6, paddingRight: 10 }}>
              <Text style={{ fontSize: 7.5, color: MUTED }}>{f.label}</Text>
              <Text style={{ fontSize: 10.5, fontWeight: 600, marginTop: 1 }}>{f.value}</Text>
            </View>
          ))}
        </View>
      )}

      {p.units.map((u, i) => (
        <UnitBlock
          key={u.id}
          unit={u}
          heading={i === 0 ? (p.units.length === 1 ? 'Selected unit' : 'Selected units') : null}
          images={images}
        />
      ))}

      {(p.plans.length > 0 || p.planText.length > 0) && <Plans plans={p.plans} text={p.planText} />}

      {(p.highlights.length > 0 || p.amenities.length > 0) && (
        <View wrap={false} style={[s.section, s.row, { gap: 24 }]}>
          {p.highlights.length > 0 && <TickList title="Highlights" items={p.highlights} wide={!p.amenities.length} />}
          {p.amenities.length > 0 && <TickList title="Amenities" items={p.amenities} wide={!p.highlights.length} />}
        </View>
      )}

      {rest.length > 0 && <Gallery photos={rest} />}

      {p.description.length > 0 && <Description blocks={p.description} />}

      {(p.url || p.mapUrl) && (
        <View wrap={false} style={[s.row, { marginTop: 14, gap: 18 }]}>
          {p.url && <Link src={p.url} style={s.link}>See this property online</Link>}
          {p.mapUrl && <Link src={p.mapUrl} style={s.link}>Open the location in Google Maps</Link>}
        </View>
      )}
    </View>
  )
}

function TickList({ title, items, wide }: { title: string; items: string[]; wide: boolean }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={s.h2}>{title}</Text>
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        {items.map((item, i) => (
          <View key={i} style={[s.row, { width: wide ? '25%' : '50%', paddingRight: 8, paddingVertical: 2 }]}>
            <View style={{ marginTop: 3, marginRight: 5 }}><Tick /></View>
            <Text style={{ flex: 1, fontSize: 8.5, color: BODY }}>{item}</Text>
          </View>
        ))}
      </View>
    </View>
  )
}

/** Each way to pay in its own box, so two offers never read as one plan. */
function Plans({ plans, text }: { plans: PrintPlan[]; text: string[] }) {
  const perRow = plans.length === 4 ? 2 : Math.min(3, plans.length)
  const rows = Array.from({ length: Math.ceil(plans.length / Math.max(1, perRow)) }, (_, i) => plans.slice(i * perRow, (i + 1) * perRow))
  return (
    <View wrap={false} style={s.section}>
      <Text style={s.h2}>{plans.length > 1 ? 'Ways to pay' : 'Payment plan'}</Text>
      {rows.map((row, i) => (
        <View key={i} style={[s.row, { gap: 8, marginTop: i ? 8 : 0 }]}>
          {row.map((plan, j) => <PlanCard key={j} plan={plan} />)}
          {Array.from({ length: perRow - row.length }, (_, j) => <View key={`gap${j}`} style={{ flex: 1 }} />)}
        </View>
      ))}
      {text.map((line, i) => <Text key={i} style={{ color: BODY, marginTop: i || plans.length ? 6 : 0 }}>{line}</Text>)}
    </View>
  )
}

const PLAN_COLORS = [NAVY, GOLD, '#5b7f9f', '#d9bf7a', '#94a3b8']

function PlanCard({ plan }: { plan: PrintPlan }) {
  return (
    <View style={{ flex: 1, borderWidth: 0.75, borderColor: LINE, borderRadius: 5, padding: 10 }}>
      <Text style={{ fontSize: 9.5, lineHeight: 1.3, fontWeight: 700 }}>{plan.title}</Text>
      <View style={[s.row, { height: 4, gap: 2, marginTop: 6, marginBottom: 4 }]}>
        {plan.parts.map((p, i) => <View key={i} style={{ flex: p.percentage, backgroundColor: PLAN_COLORS[i % PLAN_COLORS.length], borderRadius: 2 }} />)}
      </View>
      {plan.parts.map((p, i) => (
        <View key={i} style={{ marginTop: 4 }}>
          <View style={[s.between, { gap: 6 }]}>
            <Text style={{ flex: 1, fontSize: 8.5, color: BODY }}><Text style={{ fontWeight: 700, color: INK }}>{p.percentage}%</Text> {p.label}</Text>
            {p.amount ? <Text style={{ fontSize: 8.5, fontWeight: 700 }}>{p.amount}</Text> : null}
          </View>
          {p.detail ? <Text style={{ fontSize: 7.5, color: MUTED }}>{p.detail}</Text> : null}
        </View>
      ))}
      {plan.note ? <Text style={{ fontSize: 8, color: BODY, marginTop: 5 }}>{plan.note}</Text> : null}
    </View>
  )
}

/** The plan of one finish, under its row in the unit table. */
function PlanBar({ steps }: { steps: PrintStep[] }) {
  if (!steps.length) return null
  return (
    <View style={{ marginTop: 7 }}>
      <View style={[s.row, { height: 5, gap: 2 }]}>
        {steps.map((m, i) => <View key={i} style={{ flex: m.percentage, backgroundColor: PLAN_COLORS[i % PLAN_COLORS.length], borderRadius: 2 }} />)}
      </View>
      <View style={[s.row, { flexWrap: 'wrap', marginTop: 5 }]}>
        {steps.map((m, i) => (
          <View key={i} style={[s.row, { width: steps.length === 2 ? '50%' : '33.33%', paddingRight: 8, paddingVertical: 2 }]}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: PLAN_COLORS[i % PLAN_COLORS.length], marginTop: 3, marginRight: 5 }} />
            <Text style={{ flex: 1, fontSize: 8.5, color: BODY }}>
              <Text style={{ fontWeight: 700, color: INK }}>{m.percentage}%</Text>
              {' '}{m.label}{m.amount ? `, ${m.amount}` : ''}{m.detail ? ` (${m.detail.charAt(0).toLowerCase()}${m.detail.slice(1)})` : ''}
            </Text>
          </View>
        ))}
      </View>
    </View>
  )
}

// ── Units ─────────────────────────────────────────────────────────────────────

/** More finishes than this may not fit one page, so the table is let to break. */
const KEEP_TOGETHER = 6

function UnitBlock({ unit, heading, images }: { unit: PrintUnit; heading: string | null; images: Record<string, LoadedImage> }) {
  const rows = photoRows(unit.photos.map(url => images[url]).filter(isImage), 104)
  const show = {
    sqm: unit.lines.some(l => l.pricePerSqm),
    first: unit.lines.some(l => l.firstPayment),
    rent: unit.lines.some(l => l.monthlyRent),
    price: unit.lines.some(l => l.price),
  }
  return (
    <View style={heading ? s.section : { marginTop: 12 }}>
      <View wrap={unit.lines.length > KEEP_TOGETHER}>
        <View wrap={false}>
          {heading && <Text style={s.h2}>{heading}</Text>}
          <View style={[s.between, { paddingTop: 8, borderTopWidth: 1.5, borderTopColor: GOLD, gap: 12 }]}>
            <Text style={{ fontSize: 11, lineHeight: 1.4, fontWeight: 700, flex: 1 }}>
              {unit.name}
              {unit.status ? <Text style={{ fontSize: 8.5, color: '#b45309' }}>{`   ${unit.status}`}</Text> : null}
            </Text>
            {unit.ref && <Text style={[s.muted, { fontSize: 8 }]}>{unit.ref}</Text>}
          </View>
          {unit.facts ? <Text style={{ color: BODY, marginTop: 2 }}>{unit.facts}</Text> : null}
          <View style={[s.row, { marginTop: 8, paddingBottom: 4, borderBottomWidth: 0.75, borderBottomColor: '#cbd5e1' }]}>
            <Text style={[s.th, { flex: 2 }]}>Option</Text>
            {show.sqm && <Text style={[s.th, s.num, { flex: 1.1 }]}>Price per m²</Text>}
            {show.first && <Text style={[s.th, s.num, { flex: 1.5 }]}>First payment</Text>}
            {show.rent && <Text style={[s.th, s.num, { flex: 1.3 }]}>Est. rent a month</Text>}
            {show.price && <Text style={[s.th, s.num, { flex: 1.3 }]}>Price</Text>}
          </View>
          {unit.lines[0] && <LineRow line={unit.lines[0]} show={show} />}
        </View>
        {unit.lines.slice(1).map(l => <LineRow key={l.key} line={l} show={show} />)}
        {rows[0] && <View style={{ marginTop: 9 }}><PhotoRow row={rows[0]} /></View>}
      </View>
      {rows.slice(1).map((row, i) => <View key={i} style={{ marginTop: GAP }}><PhotoRow row={row} /></View>)}
    </View>
  )
}

function LineRow({ line: l, show }: { line: PrintLine; show: { sqm: boolean; first: boolean; rent: boolean; price: boolean } }) {
  const cell = { flex: 1.1, color: BODY }
  return (
    <View wrap={false} style={{ borderBottomWidth: 0.5, borderBottomColor: LINE, paddingVertical: 5 }}>
      <View style={[s.row, { alignItems: 'center' }]}>
        <Text style={{ flex: 2, fontWeight: 600 }}>
          {l.name}
          {l.view ? <Text style={{ fontWeight: 400, color: MUTED }}>{`${l.name ? ', ' : ''}${l.name ? l.view.toLowerCase() : l.view}`}</Text> : null}
        </Text>
        {show.sqm && <Text style={[s.num, cell]}>{l.pricePerSqm || '–'}</Text>}
        {show.first && <Text style={[s.num, cell, { flex: 1.5 }]}>{l.firstPayment || '–'}</Text>}
        {show.rent && <Text style={[s.num, cell, { flex: 1.3 }]}>{l.monthlyRent || '–'}</Text>}
        {show.price && <Text style={[s.num, { flex: 1.3, fontSize: 10.5, fontWeight: 700, color: NAVY }]}>{l.price}</Text>}
      </View>
      {l.note ? <Text style={{ fontSize: 8.5, color: BODY, marginTop: 3 }}>{l.note}</Text> : null}
      {l.planNote ? <Text style={{ fontSize: 8.5, color: BODY, marginTop: 3 }}>{l.planNote}</Text> : null}
      <PlanBar steps={l.plan} />
    </View>
  )
}

// ── Photos ────────────────────────────────────────────────────────────────────
// Rows are justified: every photo in a row has the same height and keeps its own
// proportions. Unit photos are often floor plans, which a fixed crop would cut.

interface PhotoRowData { photos: LoadedImage[]; height: number }

/**
 * As many full-width rows as the photos fill at about the wished height, with
 * the photos shared out evenly, so the last row is never one photo alone.
 */
function photoRows(photos: LoadedImage[], height: number): PhotoRowData[] {
  const ratio = (p: LoadedImage) => p.width / p.height
  const total = photos.reduce((n, p) => n + ratio(p), 0)
  const count = Math.max(1, Math.round((total * height) / CONTENT))
  const rows: LoadedImage[][] = Array.from({ length: count }, () => [])
  let passed = 0
  for (const photo of photos) {
    const middle = passed + ratio(photo) / 2
    rows[Math.min(count - 1, Math.floor((middle / total) * count))].push(photo)
    passed += ratio(photo)
  }
  return rows.filter(r => r.length).map(list => ({
    photos: list,
    height: Math.min((CONTENT - GAP * (list.length - 1)) / list.reduce((n, p) => n + ratio(p), 0), height * 1.35),
  }))
}

function PhotoRow({ row }: { row: PhotoRowData }) {
  return (
    <View wrap={false} style={[s.row, { gap: GAP }]}>
      {row.photos.map((p, i) => (
        <Image key={i} src={p.src} style={{ height: row.height, width: row.height * (p.width / p.height), borderRadius: 3 }} />
      ))}
    </View>
  )
}

/** Rows of three, with twos where a row of three would leave one photo alone. */
function galleryRows(photos: LoadedImage[]): LoadedImage[][] {
  const twos = photos.length === 1 ? 0 : (3 - (photos.length % 3)) % 3
  const rows: LoadedImage[][] = []
  for (let i = 0; i < photos.length;) {
    const size = rows.length < twos ? 2 : 3
    rows.push(photos.slice(i, i + size))
    i += size
  }
  return rows
}

/** Property photos: full-width rows, cropped only when a row would be too tall. */
function Gallery({ photos }: { photos: LoadedImage[] }) {
  return (
    <View style={s.section}>
      {galleryRows(photos).map((row, i) => {
        const height = Math.min((CONTENT - GAP * (row.length - 1)) / row.reduce((n, p) => n + p.width / p.height, 0), 190)
        return (
          <View key={i} wrap={false} style={[s.row, { gap: GAP, marginTop: i ? GAP : 0 }]}>
            {row.map((p, j) => (
              <Image key={j} src={p.src} style={{ height, flexGrow: p.width / p.height, flexShrink: 1, flexBasis: 0, objectFit: 'cover', borderRadius: 3 }} />
            ))}
          </View>
        )
      })}
    </View>
  )
}

const isImage = (i: LoadedImage | undefined | null): i is LoadedImage => Boolean(i)
const firstLoaded = (urls: string[], images: Record<string, LoadedImage>) => urls.map(u => images[u]).find(isImage)

// ── Description ───────────────────────────────────────────────────────────────

const COLUMN_LINES = 22
const linesOf = (b: TextBlock) => Math.ceil(b.text.length / 52) + (b.kind === 'heading' ? 0.8 : 0.3)

/** Cut into columns short enough that a pair of them never outgrows a page. */
function columns(blocks: TextBlock[]): TextBlock[][] {
  const total = blocks.reduce((n, b) => n + linesOf(b), 0)
  const pairs = Math.max(1, Math.ceil(total / (COLUMN_LINES * 2)))
  const target = total / (pairs * 2)
  const out: TextBlock[][] = [[]]
  let used = 0
  blocks.forEach(b => {
    const column = out[out.length - 1]
    if (column.length && used + linesOf(b) / 2 > target && out.length < pairs * 2) {
      // A heading goes over with the text it introduces.
      const carried = column.length > 1 && column[column.length - 1].kind === 'heading' ? [column.pop()!] : []
      out.push(carried)
      used = carried.reduce((n, c) => n + linesOf(c), 0)
    }
    out[out.length - 1].push(b)
    used += linesOf(b)
  })
  return out
}

function Description({ blocks }: { blocks: TextBlock[] }) {
  const cols = columns(blocks)
  const pairs = Array.from({ length: Math.ceil(cols.length / 2) }, (_, i) => cols.slice(i * 2, i * 2 + 2))
  return (
    <View style={s.section}>
      {pairs.map((pair, i) => (
        <View key={i} wrap={false} style={{ marginTop: i ? 8 : 0 }}>
          {i === 0 && <Text style={s.h2}>About the property</Text>}
          <View style={[s.row, { gap: 22 }]}>
            {pair.map((col, j) => (
              <View key={j} style={{ flex: 1 }}>
                {col.map((b, k) => <Block key={k} block={b} first={k === 0} />)}
              </View>
            ))}
            {pair.length === 1 && <View style={{ flex: 1 }} />}
          </View>
        </View>
      ))}
    </View>
  )
}

function Block({ block, first }: { block: TextBlock; first: boolean }) {
  if (block.kind === 'heading') {
    return <Text style={{ fontSize: 9, fontWeight: 700, marginTop: first ? 0 : 6, marginBottom: 1 }}>{block.text}</Text>
  }
  if (block.kind === 'item') {
    return (
      <View style={[s.row, { marginTop: 1.5 }]}>
        <Text style={{ width: 9, fontSize: 8.5, color: GOLD }}>•</Text>
        <Text style={{ flex: 1, fontSize: 8.5, color: BODY }}>{block.text}</Text>
      </View>
    )
  }
  return <Text style={{ fontSize: 8.5, color: BODY, marginTop: first ? 0 : 3 }}>{block.text}</Text>
}

// ── Last block ────────────────────────────────────────────────────────────────

function Closing({ doc }: { doc: PrintDocument }) {
  const { name, phone, email } = doc.preparedBy
  const contact = { color: '#ffffff', textDecoration: 'none' } as const
  return (
    <View wrap={false} style={{ marginTop: 22 }}>
      <Paragraphs lines={doc.closing} style={{ fontSize: 10, lineHeight: 1.5 }} />
      <View style={{ backgroundColor: NAVY, borderRadius: 5, padding: 16, marginTop: doc.closing.length ? 12 : 0 }}>
        <Text style={{ fontSize: 12, lineHeight: 1.4, fontWeight: 700, color: '#ffffff' }}>{name || 'Questions, or ready for the next step?'}</Text>
        {name ? <Text style={{ color: '#cbd5e1', marginTop: 1 }}>Your contact at PropGroup</Text> : null}
        <View style={[s.row, { gap: 22, marginTop: 5 }]}>
          {phone ? <Link src={`tel:${phone.replace(/[^\d+]/g, '')}`} style={contact}>{phone}</Link> : null}
          {email ? <Link src={`mailto:${email}`} style={contact}>{email}</Link> : null}
          <Link src={`https://${doc.office.site}`} style={contact}>{doc.office.site}</Link>
        </View>
      </View>
      <Text style={{ fontSize: 7.5, color: MUTED, marginTop: 8 }}>
        {doc.showPrices ? 'Prices and availability are as given on the date of this document and can change.' : 'Availability is as given on the date of this document and can change.'}
        {doc.hasProjections ? ' Yield, rent, ROI and growth figures are projections, not guaranteed returns.' : ''}
        {doc.showPrices && doc.projects.some(p => p.plans.some(x => x.parts.some(s => s.detail.startsWith('about')))) ? ' Monthly amounts are the balance in equal parts.' : ''}
        {' '}Final terms are set in the sales contract.
      </Text>
    </View>
  )
}
