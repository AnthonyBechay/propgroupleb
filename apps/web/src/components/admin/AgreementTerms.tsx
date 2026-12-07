/**
 * Viewing-agreement clauses, English on the left and Arabic on the right (one
 * above the other on a phone). The Arabic text is part of what the client
 * signs, not a courtesy translation: see `config/viewing-terms.ts` in the
 * backend, whose last clause says the Arabic prevails.
 */

export interface Clause {
  num?: string
  title: string
  body: string
  titleAr?: string | null
  bodyAr?: string | null
}

const ARABIC_MARK = '[ar] '

/** The stored `termsText` back into clauses. Reads old English-only records too. */
export function parseStoredTerms(text: string): Clause[] {
  return text.split(/\n\n/).filter((b) => b.trim()).map((block) => {
    const lines = block.split('\n')
    const m = lines[0].match(/^(\d+)\.\s*(.*)$/)
    const ar = lines.findIndex((l) => l.startsWith(ARABIC_MARK))
    const en = ar === -1 ? lines.slice(1) : lines.slice(1, ar)
    return {
      num: m ? m[1] : undefined,
      title: m ? m[2] : lines[0],
      body: en.join('\n'),
      titleAr: ar === -1 ? null : lines[ar].slice(ARABIC_MARK.length),
      bodyAr: ar === -1 ? null : lines.slice(ar + 1).join('\n'),
    }
  })
}

// 'fit': small on a phone, where the client scrolls a long text; full size from sm up.
export function AgreementTerms({ clauses, size = 'base' }: { clauses: Clause[]; size?: 'base' | 'sm' | 'fit' }) {
  const bilingual = clauses.some((c) => c.bodyAr)
  const head = size === 'base' ? 'text-base' : size === 'fit' ? 'text-[15px] sm:text-base' : 'text-sm'
  const text = size === 'base' ? 'text-base' : size === 'fit' ? 'text-sm sm:text-base' : 'text-sm'
  const arLeading = size === 'fit' ? 'leading-7 sm:leading-loose' : 'leading-loose'
  return (
    <div className="mt-6">
      {bilingual && (
        <div className="mb-3 hidden grid-cols-2 gap-8 border-b border-slate-200 pb-2 text-xs font-semibold uppercase tracking-widest text-slate-400 sm:grid">
          <span>English</span>
          <span dir="rtl" lang="ar" className="text-right normal-case tracking-normal">العربية</span>
        </div>
      )}
      <ol className={size === 'fit' ? 'space-y-4 sm:space-y-5' : 'space-y-5'}>
        {clauses.map((c, i) => {
          const n = c.num ?? String(i + 1)
          return (
            <li key={`${n}-${c.title}`} className={bilingual ? 'grid gap-3 sm:grid-cols-2 sm:gap-8' : undefined}>
              <div>
                <h3 className={`${head} font-semibold text-slate-900`}>{n}. {c.title}</h3>
                <p className={`mt-1 ${text} leading-relaxed text-slate-700`}>{c.body}</p>
              </div>
              {c.bodyAr && (
                <div dir="rtl" lang="ar" className="rounded-lg bg-slate-50 p-3 text-right sm:rounded-none sm:border-r-0 sm:bg-transparent sm:p-0 sm:pl-0">
                  <h3 className={`${head} font-semibold text-slate-900`}>{n}. {c.titleAr}</h3>
                  <p className={`mt-1 ${text} ${arLeading} text-slate-700`}>{c.bodyAr}</p>
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
