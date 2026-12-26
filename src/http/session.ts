// Cookie sessions for the two human realms. Separate cookie names, separate tables rows
// (realm column), separate middleware: a customer cookie can never authenticate /admin, and the
// admin API ignores cookies entirely.

import type { MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { base64UrlEncode } from '../lib/encoding.ts';
import { hmac } from '../crypto/hashing.ts';
import { csrfToken, getSession, newOpaqueToken, verifyCsrf, type Realm, type SessionInfo } from '../services/human-auth.ts';
import type { AppEnv, Ctx } from './context.ts';

export function cookieName(c: Ctx, realm: Realm): string {
  const secure = c.get('deps').config.secureCookies;
  return `${secure ? '__Host-' : ''}rp_${realm === 'admin' ? 'adm' : 'cus'}`;
}

export function setSessionCookie(c: Ctx, realm: Realm, token: string, maxAgeSeconds: number) {
  setCookie(c, cookieName(c, realm), token, {
    httpOnly: true,
    secure: c.get('deps').config.secureCookies,
    sameSite: realm === 'admin' ? 'Strict' : 'Lax',
    path: '/',
    maxAge: maxAgeSeconds,
  });
}

export function clearSessionCookie(c: Ctx, realm: Realm) {
  deleteCookie(c, cookieName(c, realm), { path: '/', secure: c.get('deps').config.secureCookies });
}

/** Reject cross-site form posts: Origin (or Sec-Fetch-Site) must be our own origin. */
export function sameOrigin(c: Ctx): boolean {
  const origin = c.req.header('origin');
  const expected = c.get('deps').config.publicBaseUrl.origin;
  const site = c.req.header('sec-fetch-site');
  // Browsers send `Origin: null` when a referrer policy or privacy setting strips it; fall back to
  // Sec-Fetch-Site, a forbidden header that pages cannot forge.
  if (origin && origin !== 'null') return origin === expected;
  if (origin === 'null') return site === 'same-origin';
  return site === undefined || site === 'same-origin' || site === 'none';
}

/** Recognises the browser that opened a checkout, so nobody else can close it. Returns only a keyed hash. */
export async function buyerHash(c: Ctx): Promise<string> {
  const { config } = c.get('deps');
  const name = `${config.secureCookies ? '__Host-' : ''}rp_buyer`;
  const token = getCookie(c, name) ?? newOpaqueToken();
  setCookie(c, name, token, { httpOnly: true, secure: config.secureCookies, sameSite: 'Lax', path: '/', maxAge: 24 * 3600 });
  return base64UrlEncode(await hmac(config.secret('AUTH_PEPPER'), 'buyer/v1', token));
}

export interface RealmSession extends SessionInfo {
  token: string;
}

/** The current session. A customer who still owes an authenticator code is not signed in, unless `pending` is asked for. */
export async function loadSession(c: Ctx, realm: Realm, opts: { pending?: boolean } = {}): Promise<RealmSession | null> {
  const token = getCookie(c, cookieName(c, realm));
  if (!token) return null;
  const s = await getSession(c.get('deps').sql, c.get('deps').config, realm, token);
  if (!s || (realm === 'customer' && s.state !== 'active' && !opts.pending)) return null;
  return { ...s, token };
}

/** For POSTs in a cookie realm: same-origin + session-bound CSRF token. */
export function csrfGuard(realm: Realm): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.method === 'POST') {
      if (!sameOrigin(c)) return c.text('Cross-site request rejected', 403);
      const token = getCookie(c, cookieName(c, realm));
      if (token) {
        const form = await c.req.parseBody();
        const presented = typeof form._csrf === 'string' ? form._csrf : null;
        if (!(await verifyCsrf(c.get('deps').config, token, presented))) return c.text('Invalid or missing CSRF token. Reload the page and try again.', 403);
      }
    }
    const token = getCookie(c, cookieName(c, realm));
    c.set('csrf', token ? await csrfToken(c.get('deps').config, token) : '');
    await next();
  };
}

export async function formData(c: Ctx): Promise<Record<string, string>> {
  const body = await c.req.parseBody({ all: true });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === '_csrf') continue;
    const val = Array.isArray(v) ? v.map(String).join(',') : String(v);
    out[k] = val;
  }
  return out;
}

export const numOrNull = (s: string | undefined) => (s === undefined || s.trim() === '' ? null : Number(s));
export const strOrNull = (s: string | undefined) => (s === undefined || s.trim() === '' ? null : s.trim());
export const bool = (s: string | undefined) => s === 'on' || s === 'true' || s === '1';
