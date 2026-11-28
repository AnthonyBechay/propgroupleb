/**
 * The PropGroup viewing & introduction agreement — the text a client signs on
 * an agent's phone or tablet before being shown a property.
 *
 * This file is the only copy of the terms. The form fetches them from
 * `GET /api/viewing-agreements/terms` and the server re-renders them itself at
 * signing time (it never trusts text posted by the browser), then stores the
 * rendered text on the agreement. So changing anything here only affects
 * agreements signed after the deploy.
 *
 * **Bump `VIEWING_TERMS_VERSION` whenever the wording changes**, so every
 * signed record says which version it was.
 *
 * Every clause is in English and Arabic, side by side on the form and the PDF.
 * The last clause says both texts bind and the Arabic one prevails. **Change
 * both languages together**: a clause that says one thing in English and
 * another in Arabic is the dispute this layout exists to avoid.
 *
 * Not legal advice: have the wording (both languages) reviewed by the office's
 * lawyer for each market before relying on it in a dispute.
 */

export const VIEWING_TERMS_VERSION = '2026-11-28.1';

/** PropGroup's default fee on a purchase, as a percent of the final price. */
export const VIEWING_FEE_PERCENT = 2.5;

/** Currencies a fixed fee may be stated in. */
export const VIEWING_FEE_CURRENCIES = ['USD', 'EUR', 'GEL', 'LBP'] as const;
export type ViewingFeeCurrency = (typeof VIEWING_FEE_CURRENCIES)[number];

/**
 * The fee on one agreement. The default is 2.5%; the agent may agree another
 * percentage or a fixed sum with the client before handing over the tablet.
 */
export type ViewingFee =
  | { type: 'PERCENT'; percent: number }
  | { type: 'FIXED'; amount: number; currency: ViewingFeeCurrency };

export const DEFAULT_VIEWING_FEE: ViewingFee = { type: 'PERCENT', percent: VIEWING_FEE_PERCENT };

/** Bounds a typo can't get past: 25 instead of 2.5, or a stray zero. */
export const FEE_PERCENT_MIN = 0.1;
export const FEE_PERCENT_MAX = 15;
export const FEE_AMOUNT_MAX = 10_000_000;

/**
 * Read a fee from loose input (query string or JSON). Returns null when it is
 * out of bounds, so the caller can answer 400 instead of signing nonsense.
 */
export function parseViewingFee(input: { feeType?: unknown; feeValue?: unknown; feeCurrency?: unknown }): ViewingFee | null {
  const type = input.feeType ?? 'PERCENT';
  if (input.feeValue === undefined || input.feeValue === null || input.feeValue === '') {
    return type === 'PERCENT' ? DEFAULT_VIEWING_FEE : null;
  }
  const value = Number(input.feeValue);
  if (!Number.isFinite(value)) return null;
  if (type === 'PERCENT') {
    if (value < FEE_PERCENT_MIN || value > FEE_PERCENT_MAX) return null;
    return { type: 'PERCENT', percent: Math.round(value * 100) / 100 };
  }
  if (type === 'FIXED') {
    const currency = String(input.feeCurrency || 'USD').toUpperCase();
    if (!VIEWING_FEE_CURRENCIES.includes(currency as ViewingFeeCurrency)) return null;
    if (value < 1 || value > FEE_AMOUNT_MAX) return null;
    return { type: 'FIXED', amount: Math.round(value * 100) / 100, currency: currency as ViewingFeeCurrency };
  }
  return null;
}

/** "2.5%" or "USD 5,000" — how the fee reads on screen and in the terms. */
export function feeLabel(fee: ViewingFee): string {
  if (fee.type === 'PERCENT') return `${fee.percent}%`;
  return `${fee.currency} ${fee.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/** How long after the viewing the introduction stays protected. */
export const VIEWING_PROTECTION_MONTHS = 12;

export interface TermsSection {
  title: string;
  body: string;
  titleAr: string;
  bodyAr: string;
}

export function viewingTermsSections(
  feeTerms: ViewingFee = DEFAULT_VIEWING_FEE,
  months = VIEWING_PROTECTION_MONTHS
): TermsSection[] {
  const fee = feeLabel(feeTerms);
  const feeSentence =
    feeTerms.type === 'PERCENT'
      ? `a fee of ${fee} of the final purchase price`
      : `a fixed fee of ${fee}, whatever the final purchase price`;
  const feeSentenceAr =
    feeTerms.type === 'PERCENT'
      ? `أتعاباً بنسبة ${fee} من سعر الشراء النهائي`
      : `أتعاباً ثابتة قدرها ${fee}، أيّاً كان سعر الشراء النهائي`;
  return [
    {
      title: 'Introduction by PropGroup',
      body:
        'The client confirms that the property or properties listed in this agreement were introduced and shown to them by PropGroup and its agent named below, on the date of this agreement.',
      titleAr: 'تعريف PropGroup بالعقار',
      bodyAr:
        'يؤكّد العميل أنّ العقار أو العقارات المذكورة في هذه الاتفاقية قد عرّفته بها وعرضتها عليه PropGroup ووكيلها المذكور أدناه، بتاريخ هذه الاتفاقية.',
    },
    {
      title: 'No direct dealing',
      body:
        `For ${months} months from the date of this agreement, the client will not contact, negotiate with, make an offer to, or buy from the owner, the developer, or any of their representatives, directly or through another agent or intermediary, for any property listed here, without PropGroup. All communication and negotiation about these properties goes through PropGroup.`,
      titleAr: 'عدم التعامل المباشر',
      bodyAr:
        `يلتزم العميل، لمدة ${months} شهراً من تاريخ هذه الاتفاقية، بعدم التواصل أو التفاوض أو تقديم أي عرض أو الشراء من المالك أو المطوّر أو أيّ من ممثليهما، مباشرةً أو عبر وكيل أو وسيط آخر، بشأن أيّ عقار مذكور هنا، من دون PropGroup. ويتمّ كلّ تواصل وتفاوض بشأن هذه العقارات عبر PropGroup.`,
    },
    {
      title: `PropGroup's fee: ${fee}`,
      body:
        `If the client buys any property listed here within that period, the client pays PropGroup ${feeSentence}. The fee is due on the signing of the first reservation, deposit, promise-of-sale or sale contract, whichever comes first.`,
      titleAr: `أتعاب PropGroup: ${fee}`,
      bodyAr:
        `إذا اشترى العميل أيّ عقار مذكور هنا خلال هذه المدّة، يدفع العميل إلى PropGroup ${feeSentenceAr}. وتستحقّ الأتعاب عند توقيع أوّل عقد حجز أو عربون أو وعد بالبيع أو عقد بيع، أيّها أسبق.`,
    },
    {
      title: 'Purchases by related parties',
      body:
        "The fee is also owed if the property is bought by the client's spouse, a family member, a business partner, a company the client controls or has an interest in, or anyone else acting on the client's behalf or on information the client obtained through PropGroup.",
      titleAr: 'الشراء من قبل أطراف ذات صلة',
      bodyAr:
        'تستحقّ الأتعاب أيضاً إذا اشترى العقارَ زوجُ العميل أو زوجته، أو أحد أفراد عائلته، أو شريك تجاري له، أو شركة يسيطر عليها العميل أو له مصلحة فيها، أو أيّ شخص آخر يتصرّف بالنيابة عن العميل أو بناءً على معلومات حصل عليها العميل عبر PropGroup.',
    },
    {
      title: 'Going around PropGroup',
      body:
        `If the client buys a listed property in breach of the no-direct-dealing rule, the full fee of ${fee} is still owed, together with any reasonable costs PropGroup incurs to recover it.`,
      titleAr: 'تجاوز PropGroup',
      bodyAr:
        `إذا اشترى العميل عقاراً مذكوراً هنا خلافاً لبند عدم التعامل المباشر، تبقى الأتعاب كاملةً وقدرها ${fee} مستحقّة، بالإضافة إلى أيّ تكاليف معقولة تتكبّدها PropGroup لتحصيلها.`,
    },
    {
      title: 'Earlier introductions',
      body:
        'If another agent or the owner introduced the client to a listed property before today, the client must say so now, before signing. Otherwise the client confirms that PropGroup is the first to introduce them to each property listed here.',
      titleAr: 'تعريف سابق',
      bodyAr:
        'إذا سبق لوكيل آخر أو للمالك أن عرّف العميل بأيّ عقار مذكور هنا قبل اليوم، فعلى العميل أن يصرّح بذلك الآن قبل التوقيع. وإلّا فإنّ العميل يؤكّد أنّ PropGroup هي أوّل من عرّفه بكلّ عقار مذكور هنا.',
    },
    {
      title: 'Information about the property',
      body:
        "Prices, areas, plans and other details are given in good faith from the owner's or developer's information and may change. The client should verify them, including the legal title, before buying. PropGroup is not liable for information supplied by third parties.",
      titleAr: 'المعلومات المتعلّقة بالعقار',
      bodyAr:
        'تُقدَّم الأسعار والمساحات والخرائط وسائر التفاصيل بحسن نيّة استناداً إلى معلومات المالك أو المطوّر، وهي قابلة للتغيير. وعلى العميل التحقّق منها، بما في ذلك سند الملكية، قبل الشراء. ولا تتحمّل PropGroup أيّ مسؤولية عن المعلومات المقدّمة من أطراف ثالثة.',
    },
    {
      title: 'Confidentiality',
      body:
        "The client will not share the property's address, the owner's details or the price information given by PropGroup with any third party.",
      titleAr: 'السرّية',
      bodyAr:
        'يلتزم العميل بعدم مشاركة عنوان العقار أو بيانات المالك أو معلومات الأسعار التي قدّمتها PropGroup مع أيّ طرف ثالث.',
    },
    {
      title: 'During the viewing',
      body:
        "The client stays with the PropGroup agent during the viewing, respects the property and its occupants, and does not take photos or videos without the agent's permission. The client is responsible for any damage they cause.",
      titleAr: 'أثناء المعاينة',
      bodyAr:
        'يبقى العميل برفقة وكيل PropGroup طوال المعاينة، ويحترم العقار وشاغليه، ولا يلتقط صوراً أو مقاطع فيديو من دون إذن الوكيل. ويكون العميل مسؤولاً عن أيّ ضرر يتسبّب به.',
    },
    {
      title: 'Personal data',
      body:
        "The client's details and signature are kept by PropGroup to record this agreement and to follow up on the client's property search. They are not sold or shared for marketing.",
      titleAr: 'البيانات الشخصية',
      bodyAr:
        'تحتفظ PropGroup ببيانات العميل وتوقيعه لتوثيق هذه الاتفاقية ولمتابعة بحث العميل عن عقار. ولا تُباع هذه البيانات ولا تُشارك لأغراض تسويقية.',
    },
    {
      title: 'Electronic signature',
      body:
        'The client agrees that signing on screen is as binding as a handwritten signature, and that a copy of this agreement can be provided on request.',
      titleAr: 'التوقيع الإلكتروني',
      bodyAr:
        'يوافق العميل على أنّ التوقيع على الشاشة مُلزِم كالتوقيع بخطّ اليد، وعلى أنّه يمكن تزويده بنسخة من هذه الاتفاقية عند الطلب.',
    },
    {
      title: 'Applicable law',
      body:
        'This agreement is governed by the laws of the country where the property is located, and its courts have jurisdiction over any dispute.',
      titleAr: 'القانون الواجب التطبيق',
      bodyAr:
        'تخضع هذه الاتفاقية لقوانين البلد الذي يقع فيه العقار، وتختصّ محاكمه بالنظر في أيّ نزاع.',
    },
    {
      title: 'Languages',
      body:
        'This agreement is made in Arabic and English, and the client confirms having read and understood both. Both texts are binding; if they differ, the Arabic text prevails.',
      titleAr: 'اللغة',
      bodyAr:
        'حُرّرت هذه الاتفاقية باللغتين العربية والإنكليزية، ويؤكّد العميل أنّه قرأ النصّين وفهمهما. والنصّان ملزمان، وفي حال وجود أيّ اختلاف بينهما يُعتمد النصّ العربي.',
    },
  ];
}

/** Marks where a clause's Arabic text starts in the stored plain text. */
export const ARABIC_MARK = '[ar] ';

/**
 * The terms as one plain-text block — what is stored on the signed record:
 * `N. Title`, the English body, then `[ar] العنوان` and the Arabic body.
 * Records signed before the Arabic text existed have no `[ar]` line.
 */
export function renderViewingTerms(
  feeTerms: ViewingFee = DEFAULT_VIEWING_FEE,
  months = VIEWING_PROTECTION_MONTHS
): string {
  return viewingTermsSections(feeTerms, months)
    .map((s, i) => `${i + 1}. ${s.title}\n${s.body}\n${ARABIC_MARK}${s.titleAr}\n${s.bodyAr}`)
    .join('\n\n');
}

export interface StoredTermsSection {
  num: string;
  title: string;
  body: string;
  titleAr: string | null;
  bodyAr: string | null;
}

/** Back from the stored text into clauses. Reads both the old and the bilingual form. */
export function parseStoredTerms(text: string): StoredTermsSection[] {
  return text.split(/\n\n/).filter((b) => b.trim()).map((block) => {
    const lines = block.split('\n');
    const m = lines[0].match(/^(\d+)\.\s*(.*)$/);
    const ar = lines.findIndex((l) => l.startsWith(ARABIC_MARK));
    const en = ar === -1 ? lines.slice(1) : lines.slice(1, ar);
    return {
      num: m ? m[1] : '',
      title: m ? m[2] : lines[0],
      body: en.join('\n'),
      titleAr: ar === -1 ? null : lines[ar].slice(ARABIC_MARK.length),
      bodyAr: ar === -1 ? null : lines.slice(ar + 1).join('\n'),
    };
  });
}
