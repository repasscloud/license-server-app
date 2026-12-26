// Server-created Stripe Checkout. The browser supplies what to buy and who is buying: never an
// amount, entitlement or seat count. The amount sent to Stripe (inline price_data) comes from
// the database price version, and an immutable snapshot of
// what will be granted is stored before Stripe is called. The success redirect proves nothing:
// fulfilment happens only from verified Stripe state (billing.ts).

import { z } from 'zod';
import { isCountryCode } from '../lib/countries.ts';
import type { Config } from '../config.ts';
import type { Db, Sql } from '../db/client.ts';
import { computeEffectivePolicy, validatePolicy } from '../domain/policy.ts';
import { StripeClient, StripeError } from '../integrations/stripe.ts';
import { AppError, conflict, invalid, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import type { Actor } from './actor.ts';
import { audit } from './audit.ts';
import { loadPolicyRows, needsOrganisation as requiresOrganisation, resolvePurchasable } from './catalogue.ts';
import { normaliseEmail, resolveStoreCustomer } from './customers.ts';
import { assertIssuable, protocolOf } from './licensing.ts';
import { usableSigningKeyIds } from './signing-keys.ts';
import { referralFor, type Referral } from './commissions.ts';
import { hadBefore, purchaseConflict } from './purchase-rules.ts';
import { ensureStripeCustomer, ensureStripeProduct, ensureStripeTaxRate } from './stripe-sync.ts';

export const CreateCheckoutInput = z.object({
  sku: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((s) => s.toLowerCase()),
  quantity: z.coerce.number().int().min(1).max(10000).default(1),
  email: z.email().max(254).transform(normaliseEmail),
  /** Client-generated idempotency key; prevents duplicate sessions on double-submit/retry. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
  /** Purchaser's name (the customer's display name on first purchase). */
  name: z.string().trim().min(1).max(200).optional(),
  /** Required by organisation ownership or offer configuration; business identifier is optional. */
  businessName: z.string().trim().max(200).optional().transform((v) => v || undefined),
  country: z.string().trim().optional().transform((v) => (v ? v.toUpperCase() : undefined)).refine((v) => v === undefined || isCountryCode(v), 'Choose a valid country'),
  businessIdentifier: z.string().trim().max(64).optional().transform((v) => v || undefined),
  /** Code of the referral or sales partner that brought the buyer. */
  partnerCode: z.string().trim().max(40).optional().transform((v) => v || undefined),
}).strict();

export interface CheckoutSnapshot {
  version: 1;
  offer: { id: string; sku: string; name: string; kind: string; billing: string };
  price: { id: string; currency: string; unitAmount: number; recurringInterval: string | null; recurringIntervalCount: number | null; taxBehavior: string;
    /** Legacy (Stripe Price objects); new checkouts send the amount inline. */
    stripePriceId?: string | null;
    /** Flat exclusive tax added on top (e.g. 1000 = 10%), with its invoice label. */
    taxRateBps?: number | null; taxLabel?: string | null };
  quantity: number;
  /** Name the buyer typed for this licence (older checkouts: the customer's name is used). */
  organisationName?: string | null;
  /** The buyer already had this edition, so a subscription starts without its free trial days. */
  trialUsed?: boolean;
  /** Set when a reseller orders for a customer: the payer is then the reseller (partner-orders.ts). */
  partnerOrder?: { id: string };
  /** The referral or sales partner that earns commission on this order, with its rate at this moment (commissions.ts). */
  referral?: Referral;
  /** A partner code was given, also when it earns nothing. Then no other partner earns on this order. */
  codeGiven?: true;
  components: Array<{ componentId: string; policy: ReturnType<typeof computeEffectivePolicy> }>;
}

export interface CheckoutView {
  id: string;
  status: string;
  url: string | null;
  offerSku: string;
  quantity: number;
  currency: string;
  expectedSubtotal: number;
}

function view(r: { id: string; status: string; stripe_checkout_url: string | null; quantity: number; currency: string; expected_subtotal: number; snapshot: CheckoutSnapshot }): CheckoutView {
  return { id: r.id, status: r.status, url: r.status === 'open' ? r.stripe_checkout_url : null, offerSku: r.snapshot.offer.sku, quantity: r.quantity, currency: r.currency, expectedSubtotal: r.expected_subtotal };
}

export async function createCheckout(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, raw: unknown, ctx: { portalUserId?: string | null; customerId?: string | null; buyerHash?: string | null } = {}, now = new Date()): Promise<CheckoutView> {
  const input = CreateCheckoutInput.parse(raw);
  if (config.stripeProblem) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
  if (!config.purchasesOpenTo(input.email)) throw new AppError('precondition_failed', `The store is not open for purchases yet. Contact ${config.supportEmail} to buy a licence.`);
  // Idempotent replay: same key returns the same checkout (and refuses a different request).
  const [existing] = await sql<{ id: string; status: string; stripe_checkout_url: string | null; quantity: number; currency: string; expected_subtotal: number; snapshot: CheckoutSnapshot; email: string; livemode: boolean; stripe_checkout_session_id: string | null }[]>`
    SELECT id, status, stripe_checkout_url, quantity, currency, expected_subtotal, snapshot, email, livemode, stripe_checkout_session_id FROM checkouts WHERE idempotency_key = ${input.idempotencyKey}`;
  if (existing) {
    if (existing.snapshot.offer.sku !== input.sku || existing.quantity !== input.quantity || existing.currency !== input.currency || existing.email !== input.email) {
      throw conflict('Idempotency key was already used for a different checkout');
    }
    if (existing.livemode !== stripe.livemode) throw conflict('This checkout is no longer valid. Please start again from the store.');
    // Only a checkout that never reached Stripe is retried: a failed one that did may have been paid.
    if (existing.stripe_checkout_session_id || (existing.status !== 'creating' && existing.status !== 'failed')) return view(existing);
    return startStripeSession(sql, config, stripe, actor, existing.id, now);
  }

  const purchasable = await resolvePurchasable(sql, input.sku, input.currency, now);
  const { offer, price } = purchasable;
  if (input.quantity < offer.min_quantity || input.quantity > offer.max_quantity) throw invalid(`Quantity must be between ${offer.min_quantity} and ${offer.max_quantity}`);
  const needsOrganisation = requiresOrganisation(offer, purchasable.components.map(c => c.policy.ownership));
  if (needsOrganisation && (!input.businessName || !input.country)) {
    throw invalid('Business name and country are required for this licence');
  }
  if (offer.customer_kind === 'individual' && input.businessName) throw invalid('This offer is only available to individual customers');
  // Refuse before anything is created or paid: a licence that cannot be signed cannot be delivered.
  for (const c of purchasable.components) {
    if (!(await usableSigningKeyIds(sql, c.policy.major.id, protocolOf(c.policy))).length) throw new AppError('precondition_failed', `${c.policy.product.name} is temporarily unavailable. Please try again later.`);
    if (needsOrganisation) assertIssuable(c.policy, { kind: 'organisation', display_name: '', organisation_name: null }, input.businessName!, now);
  }
  // One customer per email, created (or found) before Stripe is called, so Checkout opens on
  // that customer with the email locked and nothing is ever duplicated.
  const customerId = ctx.customerId ?? await sql.begin((tx) => resolveStoreCustomer(tx, actor, {
    email: input.email, name: input.name ?? input.businessName ?? input.email.split('@')[0]!,
    organisation: needsOrganisation ? { businessName: input.businessName!, country: input.country!, businessIdentifier: input.businessIdentifier ?? null } : null,
  }));
  const [cust] = await sql<{ kind: string; status: string; display_name: string; organisation_name: string | null }[]>`SELECT kind, status, display_name, organisation_name FROM customers WHERE id = ${customerId}`;
  if (!cust || cust.status !== 'active') throw notFound('Customer');
  if (offer.customer_kind !== 'any' && offer.customer_kind !== cust.kind) throw invalid(`This offer is only available to ${offer.customer_kind} customers`);
  // Upgrades are a new SKU, usually with a coupon; an expired subscription may be bought again.
  const order = { components: purchasable.components, price: { unitAmount: price.unit_amount } };
  const refusal = await purchaseConflict(sql, customerId, stripe.livemode, order, now);
  if (refusal) throw conflict(refusal);
  // Quantity-adjusted policies, validated again at purchase time.
  const components = [];
  for (const c of purchasable.components) {
    const comp = await sql<{ edition_policy_id: string }[]>`SELECT edition_policy_id FROM offer_entitlement_components WHERE id = ${c.componentId}`;
    const policy = computeEffectivePolicy(await loadPolicyRows(sql, comp[0]!.edition_policy_id, c.componentId), input.quantity);
    const problems = validatePolicy(policy);
    if (problems.length) throw new AppError('protocol_incompatible', problems.map((p) => p.message).join('; '));
    assertIssuable(policy, cust, needsOrganisation ? input.businessName! : null, now);
    components.push({ componentId: c.componentId, policy });
  }
  // Before any earlier order is closed, so a mistyped code changes nothing.
  const codeGiven = !!input.partnerCode && config.partnersEnabled && price.unit_amount > 0;
  const referral = codeGiven ? await referralFor(sql, config, actor, input.partnerCode!, { offerId: offer.id, customerId, email: input.email }) : null;
  await closeEarlierCheckouts(sql, stripe, actor, customerId, components, ctx);
  const snapshot: CheckoutSnapshot = {
    version: 1,
    offer: { id: offer.id, sku: offer.sku, name: offer.name, kind: offer.kind, billing: offer.billing },
    price: { id: price.id, currency: price.currency, unitAmount: price.unit_amount, recurringInterval: price.recurring_interval, recurringIntervalCount: price.recurring_interval_count, taxBehavior: price.tax_behavior,
      taxRateBps: price.tax_rate_bps, taxLabel: price.tax_label },
    quantity: input.quantity,
    organisationName: needsOrganisation ? input.businessName! : null,
    ...(components.some((c) => c.policy.term.trialDays) && await hadBefore(sql, customerId, stripe.livemode, order, now) ? { trialUsed: true } : {}),
    ...(codeGiven ? { codeGiven: true as const } : {}), ...(referral ? { referral } : {}),
    components,
  };
  const id = newId('chk');
  await sql`
    INSERT INTO checkouts (id, idempotency_key, customer_id, portal_user_id, email, offer_id, price_version_id, stripe_price_id, quantity, currency, unit_amount,
                           expected_subtotal, mode, snapshot, status, expires_at, livemode, buyer_hash)
    VALUES (${id}, ${input.idempotencyKey}, ${customerId}, ${ctx.portalUserId ?? null}, ${input.email}, ${offer.id}, ${price.id}, ${null},
            ${input.quantity}, ${price.currency}, ${price.unit_amount}, ${price.unit_amount * input.quantity},
            ${offer.billing === 'recurring' ? 'subscription' : 'payment'}, ${sql.json(snapshot as never)}, 'creating', ${new Date(now.getTime() + 23 * 3600_000)}, ${stripe.livemode}, ${ctx.buyerHash ?? null})
    ON CONFLICT (idempotency_key) DO NOTHING`;
  await audit(sql, actor, { action: 'checkout.created', resourceType: 'checkout', resourceId: id, detail: { sku: offer.sku, priceVersionId: price.id, quantity: input.quantity, currency: price.currency } });
  return startStripeSession(sql, config, stripe, actor, id, now);
}

/**
 * A buyer has at most one payable checkout per edition, so two open tabs cannot both be paid.
 * Anyone can type someone else's email address, so only checkouts from the same browser, or of the
 * signed-in owner of the address, are closed. Any other pair is caught when paid: fulfilment
 * delivers one and holds the other (see billing.ts).
 */
async function closeEarlierCheckouts(sql: Sql, stripe: StripeClient, actor: Actor, customerId: string, components: CheckoutSnapshot['components'], ctx: { portalUserId?: string | null; buyerHash?: string | null }): Promise<void> {
  const key = (p: { major: { id: string }; edition: { editionId: string } }) => `${p.major.id}/${p.edition.editionId}`;
  const wanted = new Set(components.map((c) => key(c.policy)));
  const rows = await sql<{ id: string; status: string; stripe_checkout_session_id: string; snapshot: CheckoutSnapshot; buyer_hash: string | null }[]>`
    SELECT id, status, stripe_checkout_session_id, snapshot, buyer_hash FROM checkouts
    WHERE customer_id = ${customerId} AND livemode = ${stripe.livemode} AND status IN ('open', 'awaiting_payment', 'needs_review') AND stripe_checkout_session_id IS NOT NULL AND snapshot->'partnerOrder' IS NULL
    ORDER BY created_at DESC LIMIT 20`;
  for (const r of rows.filter((x) => x.snapshot.components.some((c) => wanted.has(key(c.policy))))) {
    const mine = !!ctx.portalUserId || (!!ctx.buyerHash && ctx.buyerHash === r.buyer_hash);
    if (r.status === 'open' && !mine) {
      const s = await stripe.request<{ status: string }>('GET', `/v1/checkout/sessions/${r.stripe_checkout_session_id}`).catch(() => null);
      if (s?.status !== 'complete') continue;
    } else if (r.status === 'open') {
      try {
        await stripe.request('POST', `/v1/checkout/sessions/${r.stripe_checkout_session_id}/expire`, {}, `repass-expire-${r.id}`);
        await sql`UPDATE checkouts SET status = 'expired' WHERE id = ${r.id} AND status = 'open'`;
        await audit(sql, actor, { action: 'checkout.superseded', resourceType: 'checkout', resourceId: r.id });
        continue;
      } catch (e) {
        if (!(e instanceof StripeError)) throw e;
        if (e.retryable) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
        // Not open any more: it was paid (we have not heard yet) or it expired by itself.
        const s = await stripe.request<{ status: string }>('GET', `/v1/checkout/sessions/${r.stripe_checkout_session_id}`).catch(() => null);
        if (s?.status === 'expired') {
          await sql`UPDATE checkouts SET status = 'expired' WHERE id = ${r.id} AND status = 'open'`;
          continue;
        }
      }
    }
    throw conflict('A payment for this licence is already being processed for this email address. We will email you when it completes; please do not pay again.');
  }
}

/** The buyer was signed in with a confirmed email that owns, or may pay for, this checkout's customer. */
async function buyerIsCustomer(db: Db, checkoutId: string): Promise<boolean> {
  return (await db`
    SELECT 1 FROM checkouts k JOIN customers c ON c.id = k.customer_id
    JOIN portal_users u ON u.id = k.portal_user_id AND u.status = 'active' AND u.email_verified_at IS NOT NULL
    WHERE k.id = ${checkoutId} AND (u.email = c.billing_email OR EXISTS (
      SELECT 1 FROM customer_members m WHERE m.customer_id = c.id AND m.portal_user_id = u.id AND m.role <> 'member'))`).length > 0;
}

/**
 * Buyers can save a card on Stripe's page. Checkout opens on the customer whose email was typed, so saved cards are
 * only for someone who has proved the customer is theirs. Stripe has no "show none" setting, so anyone else's page is
 * limited to `unspecified` cards. This server never saves that kind, but other projects in the Stripe account may have:
 * if this customer has one, or Stripe will not say, the buyer has to sign in.
 */
async function savedCardOptions(db: Db, stripe: StripeClient, checkoutId: string, stripeCustomerId: string): Promise<Record<string, unknown>> {
  if (await buyerIsCustomer(db, checkoutId)) return { payment_method_save: 'enabled', payment_method_remove: 'enabled' };
  const cards = await stripe.request<{ data: Array<{ allow_redisplay?: string }>; has_more: boolean }>('GET', `/v1/customers/${stripeCustomerId}/payment_methods`, { limit: 100 })
    .catch((e) => { if (e instanceof StripeError && (e.status === 401 || e.status === 403)) return null; throw e; });
  if (!cards || cards.has_more || cards.data.some((m) => m.allow_redisplay !== 'always' && m.allow_redisplay !== 'limited')) {
    throw new AppError('precondition_failed', 'Please sign in first, under "Manage my licences", with the email address you want to buy with. Then place your order again.');
  }
  return { allow_redisplay_filters: ['unspecified'] };
}

/** Open the Stripe page for a stored checkout. Its caller decided who may pay what. */
export async function startStripeSession(sql: Sql, config: Config, stripe: StripeClient, actor: Actor, checkoutId: string, now: Date): Promise<CheckoutView> {
  const [c] = await sql<{ id: string; status: string; stripe_checkout_url: string | null; quantity: number; currency: string; expected_subtotal: number; snapshot: CheckoutSnapshot; email: string; mode: string; customer_id: string | null; expires_at: Date }[]>`
    SELECT * FROM checkouts WHERE id = ${checkoutId}`;
  if (!c) throw notFound('Checkout');
  const [offer] = await sql<{ allow_promotion_codes: boolean; automatic_tax: boolean; billing_address_collection: string; tax_id_collection: boolean }[]>`
    SELECT allow_promotion_codes, automatic_tax, billing_address_collection, tax_id_collection FROM offers WHERE id = ${c.snapshot.offer.id}`;
  const base = config.publicBaseUrl;
  const partnerPage = c.snapshot.partnerOrder ? new URL(`/portal/partner/${c.customer_id}/orders/${c.snapshot.partnerOrder.id}`, base).href : null;
  const trialDays = c.snapshot.trialUsed ? 0 : Math.max(0, ...c.snapshot.components.map((x) => x.policy.term.trialDays ?? 0));
  // Our flat tax (if any) is attached to the line item as a Stripe Tax Rate: exclusive, so the
  // customer pays price + tax (e.g. 100 + 10% GST = 110), computed from database values.
  const p = c.snapshot.price;
  let taxRateId: string | null = null;
  let stripeCustomerId: string | null = null;
  let savedCards: Record<string, unknown> | null = null;
  let stripeProductId: string;
  try {
    stripeProductId = await ensureStripeProduct(sql, stripe, c.snapshot.offer.id);
    if (p.taxRateBps && p.taxLabel) taxRateId = await ensureStripeTaxRate(sql, stripe, p.taxLabel, p.taxRateBps);
    if (c.customer_id) stripeCustomerId = await ensureStripeCustomer(sql, stripe, c.customer_id);
    if (stripeCustomerId && p.unitAmount > 0) savedCards = await savedCardOptions(sql, stripe, c.id, stripeCustomerId);
  } catch (e) {
    await sql`UPDATE checkouts SET status = 'failed', failure_reason = ${(e as Error).message.slice(0, 500)} WHERE id = ${c.id} AND status IN ('creating', 'failed')`;
    if (e instanceof StripeError) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
    throw e;
  }
  const params: Record<string, unknown> = {
    mode: c.mode,
    client_reference_id: c.id,
    currency: c.currency,
    // The amount comes from the database price version the buyer was shown; no Stripe Price object.
    line_items: [{
      price_data: {
        currency: p.currency, unit_amount: p.unitAmount, product: stripeProductId,
        ...(p.recurringInterval ? { recurring: { interval: p.recurringInterval, interval_count: p.recurringIntervalCount ?? 1 } } : {}),
        ...(p.taxBehavior !== 'unspecified' ? { tax_behavior: p.taxBehavior } : {}),
      },
      quantity: c.quantity,
      ...(taxRateId ? { tax_rates: [taxRateId] } : {}),
    }],
    success_url: partnerPage ?? `${new URL(`/checkout/${c.id}/return`, base)}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: partnerPage ?? new URL(`/checkout/${c.id}/cancelled`, base).toString(),
    metadata: { repass_checkout_id: c.id },
    // Tells this server's sessions apart in a Stripe account shared with other projects.
    integration_identifier: 'repass_licences_kqzvhmtw',
    billing_address_collection: offer!.billing_address_collection,
    expires_at: Math.floor(Math.min(c.expires_at.getTime(), now.getTime() + 23.5 * 3600_000) / 1000),
  };
  if (offer!.allow_promotion_codes && !partnerPage) params.allow_promotion_codes = true;
  if (offer!.automatic_tax) params.automatic_tax = { enabled: true };
  if (offer!.tax_id_collection && !partnerPage) params.tax_id_collection = { enabled: true };
  // Checkout always opens on the customer's single Stripe customer: the (lowercase) email is
  // already filled in and cannot be changed, and Stripe never creates another customer.
  if (!stripeCustomerId) throw new AppError('precondition_failed', 'Checkout requires a customer');
  params.customer = stripeCustomerId;
  if (offer!.automatic_tax || params.tax_id_collection) params.customer_update = { address: 'auto', name: 'auto' };
  if (savedCards) params.saved_payment_method_options = savedCards;
  if (c.mode === 'subscription') {
    params.subscription_data = { metadata: { repass_checkout_id: c.id }, ...(trialDays ? { trial_period_days: trialDays } : {}) };
  } else {
    params.payment_intent_data = c.snapshot.price.unitAmount > 0 ? { metadata: { repass_checkout_id: c.id } } : undefined;
  }
  try {
    const session = await stripe.request<{ id: string; url: string }>('POST', '/v1/checkout/sessions', params as never, `repass-checkout-${c.id}`);
    const [u] = await sql<{ id: string; status: string; stripe_checkout_url: string | null; quantity: number; currency: string; expected_subtotal: number; snapshot: CheckoutSnapshot }[]>`
      UPDATE checkouts SET stripe_checkout_session_id = ${session.id}, stripe_checkout_url = ${session.url}, stripe_product_id = ${stripeProductId}, status = 'open', failure_reason = NULL
      WHERE id = ${c.id} AND status IN ('creating', 'failed') RETURNING id, status, stripe_checkout_url, quantity, currency, expected_subtotal, snapshot`;
    if (!u) {
      const [cur] = await sql<{ id: string; status: string; stripe_checkout_url: string | null; quantity: number; currency: string; expected_subtotal: number; snapshot: CheckoutSnapshot }[]>`SELECT id, status, stripe_checkout_url, quantity, currency, expected_subtotal, snapshot FROM checkouts WHERE id = ${c.id}`;
      return view(cur!);
    }
    await audit(sql, actor, { action: 'checkout.session_created', resourceType: 'checkout', resourceId: c.id, detail: { stripeSessionId: session.id } });
    return view(u);
  } catch (e) {
    await sql`UPDATE checkouts SET status = 'failed', failure_reason = ${(e as Error).message.slice(0, 500)} WHERE id = ${c.id} AND status IN ('creating', 'failed')`;
    if (e instanceof StripeError) throw new AppError('provider_unavailable', 'Payment provider is unavailable. Please try again shortly.');
    throw e;
  }
}

/** Customer-facing status. Never fulfils: fulfilment is webhook/reconciliation driven. */
export async function getCheckoutStatus(db: Db, checkoutId: string) {
  const [c] = await db<{ id: string; status: string; snapshot: CheckoutSnapshot; completed_at: Date | null; refunded_at: Date | null; quantity: number; currency: string }[]>`
    SELECT id, status, snapshot, completed_at, refunded_at, quantity, currency FROM checkouts WHERE id = ${checkoutId}`;
  if (!c) throw notFound('Checkout');
  const [p] = await db<{ id: string; status: string }[]>`SELECT id, status FROM purchases WHERE checkout_id = ${checkoutId}`;
  return { id: c.id, status: c.refunded_at || p?.status === 'refunded' ? 'refunded' : c.status, offerName: c.snapshot.offer.name, purchaseId: p?.id ?? null, completedAt: c.completed_at,
    sku: c.snapshot.offer.sku, quantity: c.quantity, currency: c.currency, free: c.snapshot.price.unitAmount === 0 };
}

export async function listCheckouts(db: Db, opts: { status?: string; limit?: number }) {
  return db<{ id: string; email: string; status: string; currency: string; expected_subtotal: number; quantity: number; created_at: Date; completed_at: Date | null; stripe_checkout_session_id: string | null; failure_reason: string | null; sku: string }[]>`
    SELECT c.id, c.email, c.status, c.currency, c.expected_subtotal, c.quantity, c.created_at, c.completed_at, c.stripe_checkout_session_id, c.failure_reason, c.snapshot->'offer'->>'sku' AS sku
    FROM checkouts c WHERE (${opts.status ?? null}::text IS NULL OR c.status = ${opts.status ?? null}) ORDER BY c.created_at DESC LIMIT ${Math.min(opts.limit ?? 50, 500)}`;
}
