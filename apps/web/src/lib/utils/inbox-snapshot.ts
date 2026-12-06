/**
 * The last chat list and the last few chats, kept on the phone so the Inbox
 * app opens on them at once instead of on "Loading…".
 *
 * An iPhone Home Screen app is started from scratch far more often than a
 * Safari tab, and a cold start waited for the sign-in check and then the chat
 * list, one after the other. What is stored here is only ever shown while the
 * real answer is on its way, and is replaced as soon as it arrives. It is wiped
 * on signing out (AuthContext), so it never outlives the session that saw it.
 */

const THREADS_KEY = 'pg-inbox:threads'
const DETAIL_PREFIX = 'pg-inbox:chat:'
const DETAIL_INDEX_KEY = 'pg-inbox:chats'
const KEPT_CHATS = 6

function read<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function write(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Full or blocked (private browsing): the app just opens the slow way.
  }
}

export function readThreadsSnapshot<T>(): T[] | null {
  return read<T[]>(THREADS_KEY)
}

export function saveThreadsSnapshot(threads: unknown[]) {
  write(THREADS_KEY, threads)
}

export function readChatSnapshot<T>(id: string): T | null {
  return read<T>(DETAIL_PREFIX + id)
}

export function saveChatSnapshot(id: string, chat: unknown) {
  const kept = (read<string[]>(DETAIL_INDEX_KEY) ?? []).filter((k) => k !== id)
  kept.push(id)
  while (kept.length > KEPT_CHATS) {
    const old = kept.shift()
    try { window.localStorage.removeItem(DETAIL_PREFIX + old) } catch { /* ignore */ }
  }
  write(DETAIL_PREFIX + id, chat)
  write(DETAIL_INDEX_KEY, kept)
}

export function clearInboxSnapshots() {
  try {
    const ls = window.localStorage
    for (const key of Object.keys(ls)) if (key.startsWith('pg-inbox:')) ls.removeItem(key)
  } catch {
    // Nothing stored, or storage blocked: nothing to clear.
  }
}
