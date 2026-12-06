import type { Metadata, Viewport } from 'next'

/**
 * The inbox as an app on the phone's home screen (Safari → Share → Add to Home
 * Screen). The manifest opens it straight on the inbox, full screen, with no
 * browser bars. Only this page carries it: "Add to Home Screen" from the public
 * site should stay a bookmark of the site, not an app that opens the back office.
 */
// What iOS shows while it starts the app, instead of a black screen until the
// page first paints. iOS uses one only if its size matches the screen exactly,
// so there is one per iPhone screen: [CSS width, CSS height, pixel ratio].
// The images are public/splash/launch-<w>x<h>.png (white, logo in the middle).
const LAUNCH_SCREENS: [number, number, number][] = [
  [440, 956, 3], [402, 874, 3], [420, 912, 3], [430, 932, 3], [393, 852, 3], [428, 926, 3],
  [390, 844, 3], [375, 812, 3], [414, 896, 3], [414, 896, 2], [375, 667, 2], [414, 736, 3],
]
const startupImage = LAUNCH_SCREENS.map(([w, h, r]) => ({
  url: `/splash/launch-${w * r}x${h * r}.png`,
  media: `(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${r}) and (orientation: portrait)`,
}))

export const metadata: Metadata = {
  title: 'WhatsApp',
  manifest: '/inbox.webmanifest',
  appleWebApp: { capable: true, title: 'Inbox', statusBarStyle: 'default', startupImage },
  robots: { index: false, follow: false },
  // Next writes only the generic mobile-web-app-capable now. iOS still looks for
  // its own name before it uses the launch images above, and shows black without it.
  other: { 'apple-mobile-web-app-capable': 'yes' },
}

export const viewport: Viewport = {
  themeColor: '#ffffff',
  // Lets the page reach the screen's edges in the installed app; the chat pads
  // itself clear of the notch and the home bar with env(safe-area-inset-*).
  viewportFit: 'cover',
  // iOS still allows pinching with this; what it stops is the zoom on focusing a field.
  maximumScale: 1,
}

export default function InboxLayout({ children }: { children: React.ReactNode }) {
  return children
}
