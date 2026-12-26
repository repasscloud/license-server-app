// What an offer means to a buyer, in words. The server renders these; the browser script only
// picks which offer to show and multiplies by quantity, so the two cannot describe it differently.

import { currencyDigits } from '../lib/money.ts';
import type { StoreComponent, StoreOffer } from '../services/catalogue.ts';

const SYMBOLS: Record<string, string> = { aud: '$', usd: '$', cad: '$', nzd: '$', sgd: '$', hkd: '$', eur: '€', gbp: '£', jpy: '¥', cny: '¥' };

/** "$2,748.90 AUD". */
export function price(minor: number, currency: string): string {
  const digits = currencyDigits(currency);
  const [whole, frac] = (minor / 10 ** digits).toFixed(digits).split('.');
  return `${SYMBOLS[currency] ?? ''}${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''} ${currency.toUpperCase()}`;
}
export const taxOn = (net: number, bps: number | null) => Math.round((net * (bps ?? 0)) / 10000);

const span = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;
const list = (xs: string[]) => [...new Set(xs)].join(' · ');
export const isFree = (o: StoreOffer) => o.prices.every((p) => p.unitAmount === 0);
export const isBundle = (o: StoreOffer) => o.kind === 'bundle' || o.components.length > 1;

const termText = (c: StoreComponent) => (c.termType === 'fixed_term' ? span(c.termIntervalCount ?? 1, c.termInterval ?? 'day') : c.termType === 'subscription' ? 'While you subscribe' : 'Perpetual');
/** "App 2 Business: never expires", for the parts of a bundle that a renewal does not cover. */
const ownTerms = (cs: StoreComponent[]) => cs.map((x) => `${x.name} ${x.major} ${x.edition}: ${x.termType === 'fixed_term' ? `ends ${termText(x)} after you order` : 'never expires'}`).join('. ');

export function licenceLabel(o: StoreOffer): string {
  const p = o.prices[0], c = o.components[0]!;
  if (o.billing === 'recurring' && p?.recurringInterval) {
    const n = p.recurringIntervalCount ?? 1;
    return n === 1 ? `${{ year: 'Annual', month: 'Monthly', week: 'Weekly', day: 'Daily' }[p.recurringInterval] ?? p.recurringInterval} subscription` : `Subscription, every ${span(n, p.recurringInterval)}`;
  }
  const terms = new Set(o.components.map(termText));
  if (terms.size > 1) return 'Different terms';
  return isFree(o) && c.termType === 'fixed_term' ? `${c.termIntervalCount ?? 1}-${c.termInterval ?? 'day'} free trial` : termText(c);
}

/** Two offers with the same key differ only in edition or version, so a chosen term survives the change. */
export function licenceKey(o: StoreOffer): string {
  const p = o.prices[0], c = o.components[0]!;
  return o.billing === 'recurring' ? `recurring:${p?.recurringInterval}:${p?.recurringIntervalCount ?? 1}` : [o.billing === 'free' ? 'free' : 'paid', c.termType, c.termInterval ?? '', c.termIntervalCount ?? ''].join(':');
}

function renewal(o: StoreOffer): string {
  const p = o.prices[0], c = o.components[0]!;
  if (o.billing === 'recurring' && p?.recurringInterval) {
    const n = p.recurringIntervalCount ?? 1;
    const own = o.components.filter((x) => x.termType !== 'subscription');
    const trial = Math.max(0, ...o.components.map((x) => x.trialDays ?? 0));
    return `Renews every ${n === 1 ? p.recurringInterval : span(n, p.recurringInterval)} until you cancel.${trial ? ` The first ${span(trial, 'day')} are free on your first subscription.` : ''}${own.length ? ` ${ownTerms(own)}.` : ''}`;
  }
  // A bundle can mix a perpetual licence with one that ends: say so for each.
  if (new Set(o.components.map(termText)).size > 1) return `${ownTerms(o.components)}. Nothing renews.`;
  if (c.termType === 'fixed_term') return `Ends ${span(c.termIntervalCount ?? 1, c.termInterval ?? 'day')} after you order. Does not renew.`;
  return `Never expires. Covers every ${list(o.components.map((x) => `${x.major}.x`)).replaceAll(' · ', ' and ')} release.`;
}

function every(o: StoreOffer): string {
  const p = o.prices[0];
  if (o.billing !== 'recurring' || !p?.recurringInterval) return '';
  const n = p.recurringIntervalCount ?? 1;
  return ` per ${n === 1 ? p.recurringInterval : span(n, p.recurringInterval)}`;
}

const delivery = (o: StoreOffer) => list(o.components.map((c) => (c.concurrentUsers === null ? (c.keyByEmail ? 'Activation key by email' : 'Activation key in the customer portal') : 'Licence file to download, with install steps by email')));

/** What one unit allows. `perUnit` is null for no limit; `scales` means a larger quantity allows more. */
interface Capacity { one: string; many: string; perUnit: number | null; scales: boolean }
function capacity(c: StoreComponent): Capacity | null {
  if (c.concurrentUsers === 'unlimited') return { one: 'Unlimited users', many: 'Unlimited users', perUnit: null, scales: false };
  if (c.concurrentUsers !== null) return { one: 'user at once', many: 'users at once', perUnit: c.concurrentUsers, scales: c.quantityScales };
  if (c.seatsPerUnit !== null) return { one: 'device', many: 'devices', perUnit: c.seatsPerUnit, scales: c.quantityScales };
  return null;
}
export function capacityText(c: Capacity | null, quantity: number): string {
  if (!c) return '';
  if (c.perUnit === null) return c.many;
  const n = c.perUnit * (c.scales ? quantity : 1);
  return `${n} ${n === 1 ? c.one : c.many}`;
}

export interface OfferView {
  sku: string; major: number; editionId: string; edition: string; title: string; description: string;
  term: string; termKey: string; /** The term as a choice in the list, told apart from the others beside it. */ option: string; renewal: string; delivery: string; capacity: Capacity | null;
  includes: string[]; min: number; max: number; org: boolean; free: boolean; cta: string;
  /** Per currency: net unit amount, tax rate in basis points, tax wording. */
  prices: Record<string, { net: number; bps: number; tax: string; label: string }>;
  /** " per year", or nothing. */
  every: string;
}
export function offerView(o: StoreOffer): OfferView {
  const c = o.components[0]!, bundle = isBundle(o), free = isFree(o);
  return {
    sku: o.sku, major: c.major, editionId: c.editionId, edition: c.edition,
    title: bundle ? o.name : `${c.name} ${c.major} ${c.edition}`, description: o.description,
    term: licenceLabel(o), option: licenceLabel(o), termKey: licenceKey(o), renewal: renewal(o), delivery: delivery(o), capacity: bundle ? null : capacity(c),
    includes: bundle ? o.components.map((x) => [`${x.name} ${x.major} ${x.edition}`, [capacityText(capacity(x), 1), termText(x).toLowerCase()].filter(Boolean).join(', ')].filter(Boolean).join(': ')) : [],
    min: o.minQuantity, max: o.maxQuantity, org: o.needsOrganisation, free,
    every: every(o),
    cta: !free ? 'Continue to payment' : c.termType === 'fixed_term' ? 'Start free trial' : 'Get free licence',
    prices: Object.fromEntries(o.prices.map((p) => [p.currency, {
      net: p.unitAmount, bps: p.taxRateBps ?? 0,
      label: p.taxLabel ?? '', tax: p.unitAmount === 0 ? 'None' : p.taxRateBps ? `${p.taxLabel} ${p.taxRateBps / 100}%` : o.automaticTax ? 'Worked out at payment' : 'None added',
    }])),
  };
}

/** Offers sold side by side. Those with the same term also say what they allow, or failing that their name. */
export function offerViews(offers: StoreOffer[]): OfferView[] {
  const views = offers.map(offerView);
  const twins = (v: OfferView) => views.filter((x) => x.major === v.major && x.editionId === v.editionId && x.option === v.option).length > 1;
  for (const detail of [(v: OfferView) => capacityText(v.capacity, v.min), (v: OfferView) => offers.find((o) => o.sku === v.sku)!.name]) {
    for (const v of views.filter(twins)) v.option = [v.term, detail(v)].filter(Boolean).join(' · ');
  }
  return views;
}

const compareBy = (currency: string) => (a: StoreOffer, b: StoreOffer) => amount(a, currency) - amount(b, currency);
const amount = (o: StoreOffer, currency: string) => o.prices.find((p) => p.currency === currency)?.unitAmount ?? 0;
/** Cheapest first, so editions read as a ladder whatever they are called. */
export const byPrice = (offers: StoreOffer[]) => [...offers].sort(compareBy('aud'));

/** Always returns something that can be bought: an impossible combination falls back to the nearest real one. */
export function selectStoreOffer(offers: StoreOffer[], query: { sku?: string; version?: string; edition?: string }): StoreOffer {
  const requested = offers.find((o) => o.sku === query.sku);
  const majors = offers.map((o) => o.components[0]!.major), asked = Number(query.version);
  const major = majors.includes(asked) ? asked : requested?.components[0]!.major ?? Math.max(...majors);
  const inVersion = offers.filter((o) => o.components[0]!.major === major);
  const askedEdition = query.edition ?? requested?.components[0]!.editionId;
  // Without a choice, start on the first edition that is sold rather than on a trial.
  const edition = inVersion.some((o) => o.components[0]!.editionId === askedEdition) ? askedEdition : (inVersion.find((o) => !isFree(o)) ?? inVersion[0]!).components[0]!.editionId;
  const choices = inVersion.filter((o) => o.components[0]!.editionId === edition);
  return choices.find((o) => o.sku === query.sku) ?? choices.find((o) => requested && licenceKey(o) === licenceKey(requested)) ?? choices[0]!;
}
export function clampQuantity(o: { min: number; max: number }, asked: unknown): number {
  const n = Math.trunc(Number(asked));
  return Math.min(o.max, Math.max(o.min, Number.isFinite(n) && n > 0 ? n : o.min));
}

export const gross = (v: OfferView, currency: string) => { const p = v.prices[currency]!; return p.net + taxOn(p.net, p.bps); };
/** "From $1,098.90 AUD incl. GST", for the cheapest option that costs something. */
export function fromPrice(views: OfferView[], currency: string): string {
  const paid = views.filter((v) => !v.free).sort((a, b) => gross(a, currency) - gross(b, currency)), v = paid[0];
  if (!v) return 'Free';
  const p = v.prices[currency]!;
  return `${paid.length > 1 ? 'From ' : ''}${price(gross(v, currency), currency)}${p.bps ? ` incl. ${p.label}` : ''}${v.every}`;
}
