// What a customer may buy again. Checked when a checkout is opened and again, under a lock on the
// customer, when it is paid: two tabs can both reach payment, and only one licence may result.

import type { Db } from '../db/client.ts';
import type { EffectivePolicy } from '../domain/policy.ts';

interface Order { components: ReadonlyArray<{ policy: EffectivePolicy }>; price: { unitAmount: number } }

async function history(db: Db, customerId: string, livemode: boolean, policy: EffectivePolicy, now: Date): Promise<{ current: boolean } | null> {
  // A licence from a reseller is a separate supply, so it never stops the customer buying directly.
  // Licences bought in the other Stripe mode do not count: a rehearsal must not block a real purchase.
  const rows = await db<{ current: boolean }[]>`
    SELECT e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ${now}) AS current
    FROM entitlements e JOIN product_edition_policies ep ON ep.id = e.edition_policy_id
    LEFT JOIN purchase_lines pl ON pl.id = e.purchase_line_id LEFT JOIN purchases p ON p.id = pl.purchase_id LEFT JOIN checkouts k ON k.id = p.checkout_id
    WHERE e.customer_id = ${customerId} AND e.supplied_by IS NULL AND e.product_major_id = ${policy.major.id} AND ep.edition_id = ${policy.edition.editionId}
      AND coalesce(k.livemode, ${livemode}) = ${livemode}`;
  return rows.length ? { current: rows.some((r) => r.current) } : null;
}

const label = (p: EffectivePolicy) => `${p.product.name} ${p.major.majorVersion} ${p.edition.displayName}`;
/** A free, time-limited licence. */
export const isFreeTrial = (o: Order) => o.price.unitAmount === 0 && o.components.some((c) => c.policy.term.type === 'fixed_term');

/** Why this customer may not have this order, or null. */
export async function purchaseConflict(db: Db, customerId: string, livemode: boolean, order: Order, now: Date): Promise<string | null> {
  const trial = isFreeTrial(order);
  for (const { policy } of order.components) {
    const had = await history(db, customerId, livemode, policy, now);
    if (had?.current) return `${label(policy)} is already licensed to this email address. Sign in to the customer portal to manage it, or contact us about upgrading.`;
    if (had && trial) return `The ${label(policy)} trial has already been used with this email address. Choose a paid edition, or contact us if you need more time.`;
  }
  return null;
}

/** Subscription trial days are for first-time subscribers to that edition. */
export async function hadBefore(db: Db, customerId: string, livemode: boolean, order: Order, now: Date): Promise<boolean> {
  for (const { policy } of order.components) if (await history(db, customerId, livemode, policy, now)) return true;
  return false;
}
