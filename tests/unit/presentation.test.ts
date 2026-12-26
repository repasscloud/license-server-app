import { expect, it } from 'vitest';
import { capacityText, clampQuantity, fromPrice, licenceLabel, licenceKey, offerView, offerViews, price, selectStoreOffer } from '../../src/views/store-offer.ts';
import type { StoreOffer } from '../../src/services/catalogue.ts';
const offer = (billing: string, termType: string, recurringInterval: string | null): StoreOffer => ({ sku: 'long-name', name: 'CurseDelete 2 Business Edition (annual subscription, no device limit)', description: '', billing, kind: 'single', products: '', minQuantity: 1, maxQuantity: 1, needsOrganisation: false, automaticTax: false, components: [{ slug: 'cd', name: 'CurseDelete', description: '', imageUrl: null, major: 2, edition: 'Business', editionId: 'business', termType, termInterval: null, termIntervalCount: null, concurrentUsers: null, quantityScales: false, seatsPerUnit: null, trialDays: null, keyByEmail: true }], prices: [{ currency: 'aud', unitAmount: billing === 'free' ? 0 : 7900, recurringInterval, recurringIntervalCount: recurringInterval ? 1 : null, taxRateBps: null, taxLabel: null }] });
it('derives concise licence labels from billing and term data, not the long offer name', () => {
  expect(licenceLabel(offer('recurring', 'subscription', 'year'))).toBe('Annual subscription');
  expect(licenceLabel(offer('recurring', 'subscription', 'month'))).toBe('Monthly subscription');
  expect(licenceLabel(offer('free', 'perpetual', null))).toBe('Perpetual');
});

it('resolves separate edition/version choices when the previous SKU no longer matches', () => {
  const community = { ...offer('free', 'perpetual', null), sku: 'community', components: [{ ...offer('free', 'perpetual', null).components[0]!, editionId: 'community', edition: 'Community' }] };
  const annual = { ...offer('recurring', 'subscription', 'year'), sku: 'annual' };
  const monthly = { ...offer('recurring', 'subscription', 'month'), sku: 'monthly' };
  const next = { ...community, sku: 'community-v3', components: [{ ...community.components[0]!, major: 3 }] };
  expect(selectStoreOffer([community, annual, monthly, next], { sku: 'annual', edition: 'community', version: '2' }).sku).toBe('community');
  expect(selectStoreOffer([community, annual, monthly, next], { sku: 'monthly', edition: 'business', version: '3' }).sku).toBe('community-v3');
  expect(selectStoreOffer([community, annual, monthly, next], { sku: 'monthly', edition: 'business', version: '2' }).sku).toBe('monthly');
});

it('distinguishes fixed terms by duration and preserves duration across versions', () => {
  const base = offer('one_time', 'fixed_term', null);
  const days = { ...base, sku: 'days', components: [{ ...base.components[0]!, termInterval: 'day', termIntervalCount: 30 }] };
  const months = { ...base, sku: 'months', components: [{ ...base.components[0]!, termInterval: 'month', termIntervalCount: 12 }] };
  const days3 = { ...days, sku: 'days3', components: [{ ...days.components[0]!, major: 3 }] };
  const months3 = { ...months, sku: 'months3', components: [{ ...months.components[0]!, major: 3 }] };
  expect(licenceLabel(days)).toBe('30 days');
  expect(licenceLabel(months)).toBe('12 months');
  expect(licenceKey(days)).not.toBe(licenceKey(months));
  expect(selectStoreOffer([days, months, days3, months3], { sku: 'months', version: '3', edition: 'business' }).sku).toBe('months3');
});

it('says what a buyer gets, when it ends and how it arrives, for every kind of licence', () => {
  const base = offer('one_time', 'perpetual', null), c = base.components[0]!;
  const server = offerView({ ...base, maxQuantity: 20, components: [{ ...c, concurrentUsers: 5, quantityScales: true }] });
  expect([1, 2].map((n) => capacityText(server.capacity, n))).toEqual(['5 users at once', '10 users at once']);
  expect(server).toMatchObject({ renewal: 'Never expires. Covers every 2.x release.', delivery: expect.stringMatching(/^Licence file/), cta: 'Continue to payment' });
  expect(capacityText(offerView({ ...base, components: [{ ...c, concurrentUsers: 'unlimited' }] }).capacity, 3)).toBe('Unlimited users');
  expect(capacityText(offerView({ ...base, components: [{ ...c, concurrentUsers: 25 }] }).capacity, 3)).toBe('25 users at once'); // does not grow with quantity
  const device = offerView({ ...offer('recurring', 'subscription', 'year'), components: [{ ...c, termType: 'subscription', seatsPerUnit: 1, quantityScales: true, trialDays: 30 }] });
  expect(capacityText(device.capacity, 1)).toBe('1 device');
  expect(device).toMatchObject({ renewal: 'Renews every year until you cancel. The first 30 days are free on your first subscription.', delivery: 'Activation key by email' });
  const free = offer('free', 'fixed_term', null);
  expect(offerView({ ...free, components: [{ ...c, termType: 'fixed_term', termInterval: 'day', termIntervalCount: 14 }] })).toMatchObject({ term: '14-day free trial', renewal: 'Ends 14 days after you order. Does not renew.', cta: 'Start free trial' });
  const bundle = offerView({ ...base, kind: 'bundle', components: [{ ...c, concurrentUsers: 5 }, { ...c, name: 'Other', major: 3, seatsPerUnit: 2 }] });
  expect(bundle.includes).toEqual(['CurseDelete 2 Business: 5 users at once, perpetual', 'Other 3 Business: 2 devices, perpetual']);
  expect(bundle.renewal).toBe('Never expires. Covers every 2.x and 3.x release.');
});

it('never claims a price without its tax, and starts on something that is sold', () => {
  const paid = (sku: string, unitAmount: number, taxRateBps: number | null) => ({ ...offer('one_time', 'perpetual', null), sku, prices: [{ currency: 'aud', unitAmount, recurringInterval: null, recurringIntervalCount: null, taxRateBps, taxLabel: taxRateBps ? 'GST' : null }] });
  expect(fromPrice([paid('b', 249900, 1000), paid('a', 99900, 1000)].map(offerView), 'aud')).toBe('From $1,098.90 AUD incl. GST');
  expect(offerView({ ...paid('a', 100, null), automaticTax: true }).prices.aud!.tax).toBe('Worked out at payment');
  expect([price(1234567, 'jpy'), price(59, 'chf'), price(100000, 'eur')]).toEqual(['¥1,234,567 JPY', '0.59 CHF', '€1,000.00 EUR']);
  const trial = { ...offer('free', 'fixed_term', null), sku: 'trial', components: [{ ...offer('free', 'fixed_term', null).components[0]!, editionId: 'trial' }] };
  expect(selectStoreOffer([trial, paid('a', 99900, 1000)], {}).sku).toBe('a');
  expect(['3', '99', '0', '-1', 'x', undefined, '2.9'].map((q) => clampQuantity({ min: 1, max: 20 }, q))).toEqual([3, 20, 1, 1, 1, 1, 2]);
});
it('says when each licence in a mixed bundle ends, and how the key really arrives', () => {
  const base = offer('one_time', 'perpetual', null), c = base.components[0]!;
  const mixed = offerView({ ...base, kind: 'bundle', components: [{ ...c, name: 'App', major: 2, edition: 'Business' }, { ...c, name: 'Tool', major: 1, edition: 'Pro', termType: 'fixed_term', termInterval: 'year', termIntervalCount: 1 }] });
  expect(mixed.renewal).toBe('App 2 Business: never expires. Tool 1 Pro: ends 1 year after you order. Nothing renews.');
  expect(mixed.term).toBe('Different terms');
  expect(mixed.includes).toEqual(['App 2 Business: perpetual', 'Tool 1 Pro: 1 year']);
  const yearly = offer('recurring', 'subscription', 'year');
  expect(offerView({ ...yearly, kind: 'bundle', components: [yearly.components[0]!, { ...c, name: 'Tool', major: 1, edition: 'Pro' }] }).renewal).toBe('Renews every year until you cancel. Tool 1 Pro: never expires.');
  expect(offerView({ ...base, components: [{ ...c, keyByEmail: false }] }).delivery).toBe('Activation key in the customer portal');
});
it('tells apart choices with the same term: by what they allow, then by name', () => {
  const base = offer('recurring', 'subscription', 'year'), c = base.components[0]!;
  const seats = (sku: string, n: number | null, name = sku) => ({ ...base, sku, name, components: [{ ...c, seatsPerUnit: n }] });
  expect(offerViews([seats('a', 5), seats('b', 25), { ...offer('recurring', 'subscription', 'month'), sku: 'm' }]).map((v) => v.option))
    .toEqual(['Annual subscription · 5 devices', 'Annual subscription · 25 devices', 'Monthly subscription']);
  expect(offerViews([seats('a', 5, 'Standard'), seats('b', 5, 'With support')]).map((v) => v.option)).toEqual(['Annual subscription · Standard', 'Annual subscription · With support']);
  // The summary keeps the plain term, and other versions and editions are not compared.
  expect(offerViews([seats('a', 5), { ...seats('b', 25), components: [{ ...c, major: 9, seatsPerUnit: 25 }] }]).map((v) => [v.term, v.option])).toEqual(Array(2).fill(['Annual subscription', 'Annual subscription']));
});
