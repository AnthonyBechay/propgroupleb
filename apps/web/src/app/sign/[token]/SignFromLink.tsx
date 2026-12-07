'use client'

import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Loader2, XCircle } from 'lucide-react'
import { normalizeApiUrl } from '@/lib/utils/api-url'
import type { AgreementOffice, ViewingFee } from '@/lib/api/client'
import { AgreementSignForm, type AgreementSignature } from '@/components/agreements/AgreementSignForm'

/**
 * The client's side of a signing link: the agreement their agent prepared, in
 * Arabic and English, to read and sign on their own phone. No login: the
 * token in the link is the key, and it works once.
 */

const API = normalizeApiUrl(process.env.NEXT_PUBLIC_API_URL)

interface LinkAgreement {
  clientName: string
  properties: { ref: string | null; title: string; city: string | null }[]
  propertyNote: string | null
  viewingAt: string | null
  agentName: string | null
  version: string
  fee: ViewingFee
  feeLabel: string
  sections: { title: string; body: string; titleAr?: string; bodyAr?: string }[]
  branding?: { logoUrl: string | null; office: AgreementOffice }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}/api/viewing-agreements/public/${path}`, {
    ...init,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
  })
  const json = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(json?.message || json?.error || (res.status === 429 ? 'Too many attempts. Wait a few minutes and try again.' : 'Something went wrong. Please try again.'))
    ;(err as Error & { status?: number }).status = res.status
    throw err
  }
  return (json?.data ?? json) as T
}

export function SignFromLink({ token }: { token: string }) {
  const [agreement, setAgreement] = useState<LinkAgreement | null>(null)
  const [closed, setClosed] = useState<{ message: string; signed: boolean } | null>(null)
  const [done, setDone] = useState<{ ref: string } | null>(null)

  const load = useCallback(() => {
    setClosed(null)
    call<LinkAgreement>(encodeURIComponent(token))
      .then(setAgreement)
      .catch((e: Error & { status?: number }) => setClosed({ message: e.message, signed: e.status === 410 }))
  }, [token])
  useEffect(load, [load])

  const sign = async (signature: AgreementSignature) => {
    try {
      const r = await call<{ ref: string }>(`${encodeURIComponent(token)}/sign`, { method: 'POST', body: JSON.stringify(signature) })
      setDone(r)
      window.scrollTo({ top: 0 })
    } catch (e) {
      const err = e as Error & { status?: number }
      // The terms changed since the page loaded: show the new text first.
      if (err.status === 409) { setAgreement(null); load() }
      if (err.status === 410) setClosed({ message: err.message, signed: true })
      throw err
    }
  }

  if (done) {
    return (
      <Shell>
        <div className="py-12 text-center">
          <CheckCircle2 className="mx-auto h-16 w-16 text-emerald-600" />
          <h1 className="mt-4 text-2xl font-semibold text-slate-900">Thank you — signed</h1>
          <p dir="rtl" lang="ar" className="mt-1 text-xl text-slate-800">شكراً — تمّ التوقيع</p>
          <p className="mt-4 text-slate-600">Reference</p>
          <p className="mt-1 font-mono text-xl font-semibold tracking-wide text-slate-900">{done.ref}</p>
          <p className="mt-4 text-slate-600">Your agent will send you a copy. You can close this page.</p>
          <p dir="rtl" lang="ar" className="mt-1 text-slate-600">سيرسل لك الوكيل نسخة. يمكنك إغلاق هذه الصفحة.</p>
        </div>
      </Shell>
    )
  }

  if (closed) {
    return (
      <Shell>
        <div className="py-12 text-center">
          {closed.signed
            ? <CheckCircle2 className="mx-auto h-14 w-14 text-emerald-600" />
            : <XCircle className="mx-auto h-14 w-14 text-slate-400" />}
          <p className="mt-4 text-lg font-medium text-slate-900">{closed.message}</p>
          {!closed.signed && <p dir="rtl" lang="ar" className="mt-2 text-slate-600">هذا الرابط غير صالح. يُرجى طلب رابط جديد من الوكيل.</p>}
        </div>
      </Shell>
    )
  }

  if (!agreement) {
    return (
      <Shell>
        <div className="flex justify-center py-20 text-slate-500"><Loader2 className="h-8 w-8 animate-spin" /></div>
      </Shell>
    )
  }

  return (
    <Shell>
      {agreement.agentName && (
        <div className="mb-3 flex flex-wrap justify-between gap-x-4 gap-y-0.5 text-xs text-slate-500 sm:text-sm">
          <p>Sent to you by {agreement.agentName}, PropGroup</p>
          <p dir="rtl" lang="ar">أرسلها لك {agreement.agentName} من PropGroup</p>
        </div>
      )}
      <AgreementSignForm
        terms={agreement}
        clientName={agreement.clientName}
        viewingAt={agreement.viewingAt ?? new Date()}
        properties={agreement.properties}
        propertyNote={agreement.propertyNote}
        onSign={sign}
      />
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-slate-50 px-3 sm:px-6">
      <div className="mx-auto max-w-4xl pb-6 pt-3 sm:pb-16 sm:pt-8">{children}</div>
    </main>
  )
}
