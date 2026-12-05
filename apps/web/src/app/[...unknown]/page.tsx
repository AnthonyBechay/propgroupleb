import { notFound, redirect } from 'next/navigation'

// Bots probing for secrets and admin panels (/.env, /wp-login.php, …) get a
// plain 404, not the website.
const PROBE = /\.(env|git|svn|php|asp|aspx|jsp|cgi|aws|ssh|pem|key|ya?ml|sql|tfstate|tfvars|bak|old|swp|zip|tar|gz)\b|^(api|wp-|cgi-bin|phpmyadmin)|proc\/self|\.\.|phpinfo|credentials|secrets?\.|docker|terraform/i

function safeDecode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/**
 * Any address no page matches: an old link from Google or a chat. Show the
 * visitor the website rather than a dead end. Every real page is matched by
 * its own route first; this one only sees what nothing else claims.
 */
export default async function UnknownAddress({ params }: { params: Promise<{ unknown: string[] }> }) {
  const { unknown } = await params
  const path = unknown.map(safeDecode).join('/')
  if (PROBE.test(path)) notFound()
  redirect('/')
}
