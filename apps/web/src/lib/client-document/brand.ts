/**
 * Which of our two public faces a document wears: its logo, website and office
 * contact. Lebanese property is sold as propgrouplb.com, everything else as
 * propgrp.com.
 *
 * These addresses are the ones the office gives in its own property texts.
 * Never use @propgroup.com: that domain is not ours and receives no mail.
 */

import type { DocContent } from './model'

export type BrandKey = 'LEBANON' | 'INTERNATIONAL'

export interface Brand { site: string; email: string; phone: string }

export const BRANDS: Record<BrandKey, Brand> = {
  LEBANON: { site: 'propgrouplb.com', email: 'sales@propgrouplb.com', phone: '+961 71 934 001' },
  INTERNATIONAL: { site: 'propgrp.com', email: 'invest@propgrp.com', phone: '+961 71 934 001' },
}

/** As chosen, or by market: propgrp.com only when nothing in it is Lebanese. */
export function brandFor(content: DocContent): BrandKey {
  const { brand } = content.options
  if (brand === 'LEBANON' || brand === 'INTERNATIONAL') return brand
  return content.projects.length > 0 && content.projects.every(p => p.country !== 'LEBANON') ? 'INTERNATIONAL' : 'LEBANON'
}

/** Documents saved before December 2026 carry an address that bounces. */
export const workingEmail = (email: string) => (/@propgroup\.com\s*$/i.test(email) ? '' : email)

/** "+96171952211" and "+961 71 95 22 11" both as "+961 71 952 211". */
export function formatPhone(phone: string): string {
  const lebanese = phone.replace(/[^\d+]/g, '').match(/^\+?961(\d{1,2})(\d{3})(\d{3})$/)
  return lebanese ? `+961 ${lebanese.slice(1).join(' ')}` : phone
}
