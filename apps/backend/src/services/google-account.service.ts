import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '@propgroup/db';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/**
 * The company's Google account: one, shared by the office, connected once from
 * Settings → Google account. Its contacts and its calendar are kept in step
 * with the CRM by google-contacts.service.ts and google-calendar.service.ts.
 *
 * It uses the same OAuth client as "Sign in with Google" but has nothing to do
 * with signing in: its own redirect address, its own permissions, and a
 * refresh token kept on the server. That token opens the company's contacts
 * and calendar, so it is stored encrypted and never leaves this file.
 */

const KEY = 'google_company_account';
const STATE_KEY = 'google_sync_state';
export const CONTACTS_SCOPE = 'https://www.googleapis.com/auth/contacts';
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const STATE_PURPOSE = 'google-connect';

interface Stored {
  email: string;
  /** AES-256-GCM: iv.tag.data, base64url. */
  refreshToken: string;
  scopes: string[];
  connectedAt: string;
  connectedBy: string | null;
  /** Set when Google refuses the token: somebody has to connect again. */
  error: string | null;
}

export interface SyncResult { at: string; ok: boolean; summary: string }
interface SyncState {
  contacts?: SyncResult;
  calendar?: SyncResult;
  /** The "PropGroup clients" label in Google Contacts. */
  contactGroup?: string;
}

export class GoogleError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

// ── Configuration ────────────────────────────────────────────────────────────

const backendUrl = () => (process.env.BACKEND_URL || process.env.API_URL || '').replace(/\/+$/, '');
/** The address Google sends the person back to; has to be listed in Google Cloud. */
export const googleRedirectUri = () => `${backendUrl()}/api/google/callback`;
export const googleConfigured = () =>
  Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.JWT_SECRET && backendUrl());

// ── The token, encrypted at rest ─────────────────────────────────────────────

function secretKey(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new AppError('JWT_SECRET is not set', 500);
  return Buffer.from(hkdfSync('sha256', secret, 'propgroup', 'google-refresh-token', 32));
}

function encrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function decrypt(stored: string): string {
  const [iv, tag, data] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// ── Storage ──────────────────────────────────────────────────────────────────

async function read<T>(key: string): Promise<T | null> {
  const row = await prisma.systemSetting.findUnique({ where: { key } });
  return (row?.value as unknown as T) ?? null;
}

async function write(key: string, data: unknown, description: string): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const value = data as any;
  await prisma.systemSetting.upsert({
    where: { key },
    create: { key, value, category: 'integration', description },
    update: { value },
  });
}

export async function syncState(): Promise<SyncState> {
  return (await read<SyncState>(STATE_KEY)) ?? {};
}

// Contacts and calendar finish at the same moment and share this record: one
// at a time, or the second write drops what the first just saved.
let saving: Promise<void> = Promise.resolve();
export function saveSyncState(patch: Partial<SyncState>): Promise<void> {
  const next = saving.then(async () => write(STATE_KEY, { ...(await syncState()), ...patch }, 'Last Google contacts and calendar sync'));
  saving = next.catch(() => {});
  return next;
}

// ── Connecting ───────────────────────────────────────────────────────────────

/** Google's consent page, for an admin who pressed "Connect". */
export function connectUrl(userId: string): string {
  if (!googleConfigured()) throw new AppError('Google is not set up on the server: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and BACKEND_URL are needed', 409);
  // No `userId` claim on purpose: this must never pass for a login token.
  const state = jwt.sign({ purpose: STATE_PURPOSE, uid: userId }, process.env.JWT_SECRET!, { expiresIn: '10m' });
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: ['openid', 'email', CONTACTS_SCOPE, CALENDAR_SCOPE].join(' '),
    access_type: 'offline',
    // Always ask: Google only hands out a refresh token with a fresh consent,
    // and the person must be able to pick the company account, not their own.
    prompt: 'consent select_account',
    state,
  })}`;
}

/** Was this consent started by this same admin, in the last ten minutes? */
export function stateBelongsTo(state: string, userId: string): boolean {
  try {
    const s = jwt.verify(state, process.env.JWT_SECRET!) as { purpose?: string; uid?: string };
    return s.purpose === STATE_PURPOSE && s.uid === userId;
  } catch {
    return false;
  }
}

async function tokenRequest(params: Record<string, string>) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, ...params }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; id_token?: string;
    error?: string; error_description?: string;
  };
  return { ok: res.ok, status: res.status, json };
}

/** Finish connecting: swap the code for a token and remember the account. */
export async function finishConnect(code: string, userId: string): Promise<string> {
  const { ok, json } = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: googleRedirectUri() });
  if (!ok || !json.access_token) throw new AppError(json.error_description || json.error || 'Google refused the connection', 502);
  if (!json.refresh_token) throw new AppError('Google did not give lasting access. Try connecting again.', 502);
  const scopes = (json.scope ?? '').split(' ');
  // Google lets the person untick each permission. Half a connection would
  // look connected and sync nothing.
  if (!scopes.includes(CONTACTS_SCOPE) || !scopes.includes(CALENDAR_SCOPE)) {
    throw new AppError('Both permissions are needed. Connect again and tick Contacts and Calendar.', 400);
  }
  // Straight from Google over TLS, so the payload needs no signature check.
  const claims = JSON.parse(Buffer.from((json.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8') || '{}') as { email?: string };
  const email = claims.email ?? 'Google account';

  const before = await read<Stored>(KEY);
  // Another account has other contacts: what was linked there means nothing here.
  if (before && before.email !== email) await forgetLinks();
  await write(KEY, {
    email, refreshToken: encrypt(json.refresh_token), scopes, connectedAt: new Date().toISOString(), connectedBy: userId, error: null,
  } satisfies Stored, 'Company Google account (contacts and calendar)');
  access = null;
  logger.info('Google account connected');
  return email;
}

async function forgetLinks(): Promise<void> {
  await prisma.googleContactLink.deleteMany({});
  await write(STATE_KEY, {}, 'Last Google contacts and calendar sync');
}

/** Stop syncing. Contacts and events already in Google stay there. */
export async function disconnectGoogle(): Promise<void> {
  const stored = await read<Stored>(KEY);
  if (stored) {
    try {
      await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: decrypt(stored.refreshToken) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      logger.warn('Google access could not be revoked at Google', { error: (err as Error).message });
    }
  }
  await prisma.systemSetting.deleteMany({ where: { key: KEY } });
  access = null;
}

/** For the settings page. Never includes the token. */
export async function googleStatus() {
  const [stored, state, contacts] = await Promise.all([
    read<Stored>(KEY),
    syncState(),
    prisma.googleContactLink.count({ where: { removedAt: null } }),
  ]);
  return {
    configured: googleConfigured(),
    redirectUri: googleRedirectUri(),
    connected: Boolean(stored),
    email: stored?.email ?? null,
    connectedAt: stored?.connectedAt ?? null,
    error: stored?.error ?? null,
    contacts: { linked: contacts, last: state.contacts ?? null },
    calendar: { last: state.calendar ?? null },
  };
}

/** The connected account's address. */
export const googleEmail = async (): Promise<string | null> => (await read<Stored>(KEY))?.email ?? null;

/** Connected, and Google still accepts us. */
export async function googleReady(): Promise<boolean> {
  if (!googleConfigured()) return false;
  const stored = await read<Stored>(KEY);
  return Boolean(stored && !stored.error);
}

// ── Calling Google ───────────────────────────────────────────────────────────

let access: { token: string; until: number } | null = null;
let refreshing: Promise<string> | null = null;

async function refreshAccess(): Promise<string> {
  const stored = await read<Stored>(KEY);
  if (!stored) throw new GoogleError('No Google account is connected', 401);
  let refreshToken: string;
  try {
    refreshToken = decrypt(stored.refreshToken);
  } catch {
    // JWT_SECRET was changed: the saved token can no longer be read.
    await write(KEY, { ...stored, error: 'The saved access can no longer be read. Connect the account again.' }, 'Company Google account (contacts and calendar)');
    throw new GoogleError('Connect the Google account again', 401);
  }
  const { ok, status, json } = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!ok || !json.access_token) {
    if (json.error === 'invalid_grant') {
      await write(KEY, { ...stored, error: 'Google ended the access (password changed, or access removed). Connect the account again.' }, 'Company Google account (contacts and calendar)');
      logger.error('Google account has to be connected again');
    }
    throw new GoogleError(json.error_description || json.error || 'Google refused the token', status);
  }
  access = { token: json.access_token, until: Date.now() + ((json.expires_in ?? 3600) - 120) * 1000 };
  return access.token;
}

async function accessToken(): Promise<string> {
  if (access && access.until > Date.now()) return access.token;
  refreshing ??= refreshAccess().finally(() => { refreshing = null; });
  return refreshing;
}

/** One call to a Google API as the company account. Throws GoogleError. */
export async function googleFetch<T>(url: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const send = async () => fetch(url, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  let res = await send();
  if (res.status === 401) { access = null; res = await send(); }
  if (res.status === 204) return undefined as T;
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) throw new GoogleError(json.error?.message ?? `Google answered ${res.status}`, res.status);
  return json as T;
}
