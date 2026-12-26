/** @jsxImportSource hono/jsx */
// Page, redirect and error handling shared by the customer and partner sides of the portal.

import type { Child } from 'hono/jsx';
import { Layout } from '../views/layout.tsx';
import { type Ctx, logError, toAppError } from './context.ts';
import { formData } from './session.ts';

const fromQuery = (c: Ctx) => (c.req.query('ok') ? { kind: 'ok' as const, text: c.req.query('ok')!.slice(0, 300) } : c.req.query('err') ? { kind: 'err' as const, text: c.req.query('err')!.slice(0, 300) } : null);
export const page = (c: Ctx, title: string, body: Child, flash?: { kind: 'ok' | 'err'; text: string } | null, status = 200) =>
  c.html(<Layout title={title} realm="customer" who={c.get('actor')?.label ?? null} csrf={c.get('csrf')} workspaces={c.get('workspaces')} flash={flash ?? fromQuery(c)}>{body}</Layout>, status as 200);

/** Only ever back into the portal. */
export const safeNext = (n: string | undefined) => (n && /^\/portal(\/|\?|$)/.test(n) && !/[\r\n\\]/.test(n) && !n.startsWith('/portal/mfa') ? n : '/portal');
export const mfaUrl = (next: string) => (safeNext(next) === '/portal' ? '/portal/mfa' : `/portal/mfa?next=${encodeURIComponent(next)}`);

/** The portal page a form was on, so that partner work returns to the partner side. */
export function cameFrom(c: Ctx): string {
  try {
    const u = new URL(c.req.header('referer') ?? '');
    if (u.host !== new URL(c.req.url).host) return '/portal';
    for (const k of ['ok', 'err']) u.searchParams.delete(k);
    return safeNext(u.pathname + u.search);
  } catch {
    return '/portal';
  }
}
export function back(c: Ctx, msg: string, kind: 'ok' | 'err' = 'ok', to = cameFrom(c)) {
  return c.redirect(`${to}${to.includes('?') ? '&' : '?'}${kind}=${encodeURIComponent(msg)}`, 303);
}

export function guarded(fn: (c: Ctx, f: Record<string, string>) => Promise<Response>, onError?: (c: Ctx) => string) {
  return async (c: Ctx) => {
    try {
      return await fn(c, c.req.method === 'POST' ? await formData(c) : {});
    } catch (e) {
      const ae = toAppError(e);
      if (ae.status >= 500) logError(c, e);
      const details = Array.isArray(ae.details) ? (ae.details as Array<{ message?: string }>).map((d) => d.message).filter(Boolean).join('; ') : '';
      return back(c, details ? `${ae.message}: ${details}` : ae.message, 'err', onError?.(c));
    }
  };
}
