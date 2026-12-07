'use client'

import { useRef, useState } from 'react'
import { FileSignature, Loader2 } from 'lucide-react'
import type { AgreementOffice, ViewingFee } from '@/lib/api/client'
import { SignaturePad, type SignaturePadHandle } from '@/components/admin/SignaturePad'
import { AgreementTerms } from '@/components/admin/AgreementTerms'
import { AgreementLetterhead } from '@/components/admin/AgreementLetterhead'

/**
 * The agreement as the client reads and signs it, in Arabic and English.
 *
 * One screen for both ways of signing: on the agent's tablet
 * (/admin/agreements/new) and on the client's own phone from a link
 * (/sign/<token>). The client must see the same document either way.
 */

export interface AgreementForClient {
  version: string
  fee: ViewingFee
  feeLabel: string
  sections: { title: string; body: string; titleAr?: string; bodyAr?: string }[]
  branding?: { logoUrl: string | null; office: AgreementOffice }
}

export interface AgreementSignature {
  termsVersion: string
  acceptedTerms: true
  noPriorIntroduction: boolean
  priorIntroductionNote?: string
  signatureData: string
}

const field =
  'w-full min-h-12 rounded-lg border border-slate-300 bg-white px-3 text-base text-slate-900 placeholder:text-slate-400 focus:border-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-200'

export function AgreementSignForm({
  terms, clientName, clientPhone, viewingAt, properties, propertyNote, onSign,
}: {
  terms: AgreementForClient
  clientName: string
  clientPhone?: string | null
  viewingAt: string | Date
  properties: { ref: string | null; title: string; city: string | null }[]
  propertyNote?: string | null
  /** Throw to show the message under the button; nothing was signed. */
  onSign: (signature: AgreementSignature) => Promise<void>
}) {
  const [accepted, setAccepted] = useState(false)
  const [noPrior, setNoPrior] = useState(true)
  const [priorNote, setPriorNote] = useState('')
  const [signed, setSigned] = useState(false)
  const pad = useRef<SignaturePadHandle>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    const signatureData = pad.current?.toDataURL()
    if (!accepted) return setError('Please tick that you have read and accept the agreement')
    if (!signatureData) return setError('Please sign in the box')
    setError(null)
    setSubmitting(true)
    try {
      await onSign({
        termsVersion: terms.version,
        acceptedTerms: true,
        noPriorIntroduction: noPrior,
        priorIntroductionNote: noPrior ? undefined : priorNote.trim() || undefined,
        signatureData,
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the agreement. Nothing was signed — try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-8">
        <AgreementLetterhead logoUrl={terms.branding?.logoUrl} office={terms.branding?.office} />
        <p className="flex flex-wrap justify-between gap-2 text-xs font-semibold uppercase tracking-widest text-slate-500">
          <span>Property viewing agreement</span>
          <span dir="rtl" lang="ar" className="normal-case tracking-normal">اتفاقية معاينة عقار</span>
        </p>
        <h1 className="mt-2 text-2xl font-semibold text-slate-900 sm:text-3xl">{clientName}</h1>
        <div className="mt-2 grid gap-2 text-base text-slate-600 sm:grid-cols-2 sm:gap-8">
          <p>
            Please read before the viewing. In short: you deal with the owner only through PropGroup, and if you buy,
            PropGroup&apos;s fee is <strong className="text-slate-900">{terms.feeLabel}</strong>
            {terms.fee.type === 'PERCENT' ? ' of the purchase price' : ''}.
          </p>
          <p dir="rtl" lang="ar" className="text-right leading-loose">
            يُرجى القراءة قبل المعاينة. باختصار: تتعامل مع المالك عبر PropGroup فقط، وإذا اشتريت تكون أتعاب PropGroup{' '}
            <strong className="text-slate-900">{terms.feeLabel}</strong>
            {terms.fee.type === 'PERCENT' ? ' من سعر الشراء' : ''}.
          </p>
        </div>

        <dl className="mt-5 grid gap-x-6 gap-y-3 rounded-xl bg-slate-50 p-4 text-base sm:grid-cols-2">
          <div><dt className="text-xs uppercase tracking-wide text-slate-500">Client</dt><dd className="font-medium text-slate-900">{clientName}</dd></div>
          <div><dt className="text-xs uppercase tracking-wide text-slate-500">Date</dt><dd className="font-medium text-slate-900">{new Date(viewingAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>
          {clientPhone && <div><dt className="text-xs uppercase tracking-wide text-slate-500">Phone</dt><dd className="font-medium text-slate-900">{clientPhone}</dd></div>}
          <div><dt className="text-xs uppercase tracking-wide text-slate-500">PropGroup&apos;s fee</dt><dd className="font-medium text-slate-900">{terms.feeLabel}</dd></div>
          <div className="sm:col-span-2">
            <dt className="text-xs uppercase tracking-wide text-slate-500">Properties shown</dt>
            <dd className="mt-1 space-y-1 text-slate-900">
              {properties.map((p, i) => (
                <div key={`${p.ref}-${i}`} className="font-medium">
                  {p.ref && <span className="mr-2 font-mono text-sm text-slate-500">{p.ref}</span>}
                  {p.title}{p.city ? ` — ${p.city}` : ''}
                </div>
              ))}
              {propertyNote && <div className="font-medium">{propertyNote}</div>}
            </dd>
          </div>
        </dl>

        <AgreementTerms clauses={terms.sections} />
        <p className="mt-6 text-xs text-slate-400">Terms version {terms.version}</p>
      </article>

      <section className="mt-6 space-y-3">
        <Tick checked={accepted} onChange={setAccepted}>
          I, <strong>{clientName}</strong>, have read and accept this agreement, including PropGroup&apos;s fee of {terms.feeLabel} if I buy.
          <span dir="rtl" lang="ar" className="mt-1 block text-right leading-loose">
            أنا، <strong>{clientName}</strong>، قرأت هذه الاتفاقية وأقبلها، بما في ذلك أتعاب PropGroup البالغة {terms.feeLabel} في حال الشراء.
          </span>
        </Tick>
        <Tick checked={noPrior} onChange={setNoPrior}>
          No other agent or the owner introduced me to these properties before today.
          <span dir="rtl" lang="ar" className="mt-1 block text-right leading-loose">
            لم يعرّفني أيّ وكيل آخر أو المالك بهذه العقارات قبل اليوم.
          </span>
        </Tick>
        {!noPrior && (
          <div className="rounded-xl bg-amber-50 p-4">
            <label htmlFor="va-prior" className="block text-sm font-medium text-amber-900">Who introduced you, and to which property?</label>
            <textarea id="va-prior" value={priorNote} onChange={(e) => setPriorNote(e.target.value)} className={`${field} mt-2 min-h-20 py-2`} placeholder="e.g. Another agency showed me PG-1042 in March" />
          </div>
        )}
      </section>

      <section className="mt-6">
        <h2 className="mb-2 text-base font-semibold text-slate-900">Signature of {clientName}</h2>
        <SignaturePad ref={pad} onChange={(empty) => setSigned(!empty)} />
      </section>

      {error && <p className="mt-4 rounded-lg bg-red-50 px-4 py-3 text-sm font-medium text-red-700">{error}</p>}

      {/* Sticky on a phone so the client never has to hunt for it under the pad. */}
      <div className="sticky bottom-0 -mx-3 mt-6 border-t border-slate-200 bg-slate-50/95 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:p-0">
        <button
          type="button"
          onClick={submit}
          disabled={submitting || !accepted || !signed}
          className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-slate-900 px-6 text-lg font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <FileSignature className="h-5 w-5" />}
          Sign agreement · <span lang="ar">توقيع</span>
        </button>
        {(!accepted || !signed) && (
          <p className="mt-2 text-center text-xs text-slate-500">
            {!accepted ? 'Tick the box above to accept' : 'Sign in the box above'}
          </p>
        )}
      </div>
    </>
  )
}

function Tick({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 text-base text-slate-800 has-[:checked]:border-slate-900">
      <input type="checkbox" className="mt-0.5 h-6 w-6 shrink-0 accent-slate-900" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  )
}
