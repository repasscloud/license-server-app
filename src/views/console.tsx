/** @jsxImportSource hono/jsx */
// Pieces shared by the customer portal and the admin site.

import type { Child } from 'hono/jsx';

const TERMS: Record<string, string> = { perpetual: 'Perpetual', subscription: 'Subscription', fixed_term: 'Fixed term' };
const BILLING: Record<string, string> = { one_time: 'One-time payment', recurring: 'Subscription', free: 'Free' };
export const termLabel = (t: string) => TERMS[t] ?? t;
export const billingLabel = (b: string) => BILLING[b] ?? b;
/** purchase_confirmation -> Purchase confirmation */
export const words = (s: string) => { const t = s.replace(/[_.]/g, ' ').replace(/\blicense\b/g, 'licence'); return t.charAt(0).toUpperCase() + t.slice(1); };

export function limitLabel(l: { concurrent_users?: number | 'unlimited' | null; seats?: number | null }): string {
  if (l.concurrent_users === 'unlimited') return 'Unlimited users';
  if (l.concurrent_users) return `${l.concurrent_users} ${l.concurrent_users === 1 ? 'user' : 'users'} at once`;
  if (l.seats) return `${l.seats} ${l.seats === 1 ? 'device' : 'devices'}`;
  return 'No device limit';
}

/** An ID people have to quote or paste. The button appears only when scripts run. */
export const Id = ({ v, label = 'ID', href }: { v: string; label?: string; href?: string }) => (
  <span class="copy-id">{href ? <a href={href}><code>{v}</code></a> : <code>{v}</code>}<button type="button" class="copy" data-copy={v} aria-label={`Copy ${label}`} hidden>Copy</button></span>
);

export const Facts = ({ children }: { children?: Child }) => <dl class="facts">{children}</dl>;
export const Fact = ({ label, children }: { label: string; children?: Child }) => <div><dt>{label}</dt><dd>{children}</dd></div>;
