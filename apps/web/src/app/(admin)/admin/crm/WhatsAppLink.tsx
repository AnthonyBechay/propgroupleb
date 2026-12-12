'use client'

import { MessageCircle } from 'lucide-react'

/**
 * Straight into the client's WhatsApp chat: WhatsApp Web on a computer, the app
 * on a phone. wa.me on a computer stops at a "Continue to chat" page first,
 * which is one page too many when there are thirty people to answer.
 */

/** Digits with the country code, as WhatsApp wants them. Short numbers are Lebanese. */
export function whatsappDigits(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '').replace(/^0+/, '')
  if (digits.length === 7 || digits.length === 8) return `961${digits}`
  return digits.length >= 10 ? digits : null
}

const onPhone = () => window.matchMedia('(pointer: coarse)').matches

export function openWhatsApp(phone: string | null | undefined): boolean {
  const digits = whatsappDigits(phone)
  if (!digits) return false
  // Always the same tab: WhatsApp Web only runs in one, and opening a second
  // makes it ask which to use.
  if (onPhone()) window.open(`https://wa.me/${digits}`, '_blank', 'noopener')
  else window.open(`https://web.whatsapp.com/send?phone=${digits}`, 'whatsapp-web')
  return true
}

export function WhatsAppLink({ phone, name, className, children }: {
  phone: string | null | undefined
  name: string
  className?: string
  /** Defaults to the icon alone. */
  children?: React.ReactNode
}) {
  const digits = whatsappDigits(phone)
  if (!digits) return null
  return (
    <a
      href={`https://wa.me/${digits}`}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${name}'s chat in WhatsApp`}
      aria-label={`Open ${name}'s chat in WhatsApp`}
      onClick={(e) => {
        e.stopPropagation()
        // A middle click or ⌘-click still gets its own tab.
        if (e.metaKey || e.ctrlKey) return
        e.preventDefault()
        openWhatsApp(phone)
      }}
      className={className ?? 'inline-flex h-9 w-9 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-emerald-600'}
    >
      {children ?? <MessageCircle className="h-4 w-4" />}
    </a>
  )
}
