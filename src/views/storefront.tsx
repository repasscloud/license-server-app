/** @jsxImportSource hono/jsx */
import type { Child } from 'hono/jsx';
import { raw } from 'hono/html';
import { COUNTRIES } from '../lib/countries.ts';
import { newId } from '../lib/ids.ts';
import type { StoreOffer } from '../services/catalogue.ts';
import { Csrf } from './layout.tsx';
import { byPrice, capacityText, fromPrice, isBundle, isFree, offerView, offerViews, price, taxOn, type OfferView } from './store-offer.ts';

export const SUPPORT_URL = 'https://repasscloud.com/contact/';

export type StoreEntry = { key: string; href: string; name: string; description: string; imageUrl: string | null; offers: StoreOffer[] };
export function storeEntries(offers: StoreOffer[]): StoreEntry[] {
  const entries = new Map<string, StoreEntry>();
  for (const offer of byPrice(offers)) {
    const c = offer.components[0]!, bundle = isBundle(offer), key = bundle ? `bundle:${offer.sku}` : c.slug;
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, href: bundle ? `/store/bundles/${encodeURIComponent(offer.sku)}` : `/store/products/${encodeURIComponent(c.slug)}`,
        name: bundle ? offer.name : c.name, description: bundle ? offer.description : c.description, imageUrl: bundle ? null : c.imageUrl, offers: [] };
      entries.set(key, entry);
    }
    entry.offers.push(offer);
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const ProductArt = ({ imageUrl, name }: { imageUrl: string | null; name: string }) => imageUrl
  ? <img class="product-art" src={imageUrl} alt="" width="72" height="72" loading="lazy" />
  : <span class="product-art monogram" aria-hidden="true">{name.slice(0, 1)}</span>;

const CurrencyOptions = ({ currencies, currency }: { currencies: string[]; currency: string }) => <>{currencies.map((c) => <option value={c} selected={c === currency}>{c.toUpperCase()}</option>)}</>;

const ProductCards = ({ entries, currency }: { entries: StoreEntry[]; currency: string }) => <ul class="product-grid">{entries.map((e) => {
  const trial = e.offers.some((o) => isFree(o) && o.components[0]!.termType === 'fixed_term');
  const editions = new Set(e.offers.map((o) => o.components[0]!.editionId)).size;
  return <li class="product-card"><div class="product-card-head"><ProductArt imageUrl={e.imageUrl} name={e.name} /><h3><a href={`${e.href}?currency=${currency}`}>{e.name}</a></h3></div>
    <p class="product-card-text">{e.description || 'See editions and prices.'}</p>
    <p class="product-card-price"><b>{fromPrice(e.offers.map(offerView), currency)}</b><span class="muted">{[isBundle(e.offers[0]!) ? 'Bundle' : `${editions} ${editions === 1 ? 'edition' : 'editions'}`, trial ? 'Free trial available' : ''].filter(Boolean).join(' · ')}</span></p></li>;
})}</ul>;

const NoProducts = () => <div class="empty-state"><h3>Nothing is on sale just yet</h3><p>New software will appear here as soon as it is released. If you were sent a link to something, or need a quote, ask us.</p><a class="button secondary" href={SUPPORT_URL}>Contact support</a></div>;
export const StoreClosed = () => <p class="notice" role="note"><b>Orders are not open yet.</b> You can look at editions and prices, but you cannot buy for now.</p>;

export const Home = ({ entries, currency }: { entries: StoreEntry[]; currency: string }) => <>
  <section class="hero"><h1>Choose your software. Have the licence in minutes.</h1>
    <p>Pick an edition, pay securely, and your licence arrives by email. Every licence you own stays in one place, ready to download again.</p>
    <div class="actions"><a class="button" href="/store">Browse software</a><a class="button secondary" href="/portal">Manage my licences</a></div></section>
  <section class="home-section" aria-labelledby="home-products"><h2 id="home-products">Software</h2>{entries.length ? <ProductCards entries={entries} currency={currency} /> : <NoProducts />}</section>
  <section class="home-section" aria-labelledby="home-how"><h2 id="home-how">How buying works</h2>
    <ol class="steps"><li><h3>Choose an edition</h3><p>See what each edition allows, what it costs with tax, and whether it renews before you pay.</p></li>
      <li><h3>Pay through Stripe</h3><p>Your card details go straight to Stripe. We never see or store them.</p></li>
      <li><h3>Install your licence</h3><p>We email your licence details and invoice. Sign in with the same email address to find them later.</p></li></ol></section>
  <section class="home-section support-strip"><div><h2>Already a customer?</h2><p>Sign in with the email address you used to buy. There is no password to remember.</p></div><div class="actions"><a class="button secondary" href="/portal">Manage my licences</a><a class="button secondary" href={SUPPORT_URL}>Contact support</a></div></section>
</>;

export const Catalogue = ({ entries, currency, currencies, open }: { entries: StoreEntry[]; currency: string; currencies: string[]; open: boolean }) => <>
  <div class="page-head"><div><h1>Software</h1><p>Prices include tax where it applies.</p></div>
    {entries.length ? <form method="get" action="/store" class="currency-form" data-autosubmit><label for="currency">Currency</label><select id="currency" name="currency"><CurrencyOptions currencies={currencies} currency={currency} /></select><button class="secondary" type="submit">Update</button></form> : null}</div>
  {entries.length && !open ? <StoreClosed /> : null}
  {entries.length ? <ProductCards entries={entries} currency={currency} /> : <NoProducts />}
</>;

const Row = ({ name, label, children, hidden }: { name: string; label: string; children?: Child; hidden?: boolean }) => <div data-row={name} hidden={hidden}><dt>{label}</dt><dd data-out={name}>{children}</dd></div>;
export function totals(v: OfferView, currency: string, quantity: number) {
  const p = v.prices[currency]!, net = p.net * quantity, tax = taxOn(net, p.bps);
  return { unit: price(p.net, currency), net: price(net, currency), taxLabel: p.tax, tax: p.bps ? price(tax, currency) : '', total: v.free ? 'Free' : price(net + tax, currency) };
}

export const ProductDetail = ({ entry, selected, quantity, currency, currencies, csrf, email, partnerCode, country, open, missing }: { entry: StoreEntry; selected: StoreOffer; quantity: number; currency: string; currencies: string[]; csrf: string; email: string | null; partnerCode: string | null; country: string; open: boolean; missing: boolean }) => {
  const views = offerViews(entry.offers), v = views.find((x) => x.sku === selected.sku)!, bundle = isBundle(selected);
  const majors = [...new Set(views.map((x) => x.major))].sort((a, b) => b - a);
  const editions = [...new Map(views.map((x) => [x.editionId, x])).values()];
  const terms = views.filter((x) => x.major === v.major && x.editionId === v.editionId);
  const t = totals(v, currency, quantity);
  return <>
    <nav class="breadcrumb" aria-label="Breadcrumb"><a href={`/store?currency=${currency}`} data-store-link>Software</a> <span aria-hidden="true">/</span> {entry.name}</nav>
    <div class="product-heading"><ProductArt imageUrl={entry.imageUrl} name={entry.name} /><div><h1>{entry.name}</h1>{entry.description ? <p>{entry.description}</p> : null}</div></div>
    {missing ? <p class="notice" role="status"><b>That option is no longer sold.</b> Here is what is available now.</p> : null}
    {open ? null : <StoreClosed />}
    <div class="buy">
      <form id="selection" method="get" action={entry.href} class="buy-options" data-selection>
        {bundle ? <section><h2>What is included</h2><ul class="includes">{v.includes.map((x) => <li>{x}</li>)}</ul></section> : <>
          {majors.length > 1 ? <div class="field narrow"><label for="version">Version</label><select id="version" name="version">{majors.map((m) => <option value={String(m)} selected={m === v.major}>{m}</option>)}</select></div> : <input type="hidden" name="version" value={String(v.major)} />}
          <fieldset class="editions"><legend>Edition</legend>{editions.map((x) => {
            const mine = views.filter((o) => o.major === v.major && o.editionId === x.editionId), first = mine[0];
            return <label class="edition" hidden={!first}><input type="radio" name="edition" value={x.editionId} checked={x.editionId === v.editionId} disabled={!first} />
              <span class="edition-name" data-edition-name={x.editionId}>{(first ?? x).edition}</span><span class="edition-price" data-edition-price={x.editionId}>{first ? fromPrice(mine, currency) : ''}</span><span class="edition-note" data-edition-note={x.editionId}>{first ? [capacityText(first.capacity, first.min), first.term].filter(Boolean).join(' · ') : ''}</span></label>;
          })}</fieldset></>}
        <div class="field-row">
          <div class="field" data-field="term" hidden={terms.length < 2}><label for="term">Licence term</label><select id="term" name="sku">{terms.map((x) => <option value={x.sku} selected={x.sku === v.sku}>{x.option}</option>)}</select></div>
          <div class="field" data-field="quantity" hidden={v.min === v.max}><label for="quantity">Quantity</label><input id="quantity" name="quantity" type="number" inputmode="numeric" min={v.min} max={v.max} value={String(quantity)} required /></div>
          <div class="field"><label for="currency">Currency</label><select id="currency" name="currency"><CurrencyOptions currencies={currencies} currency={currency} /></select></div>
        </div>
        <button class="secondary" type="submit" data-nojs>Update summary</button>
      </form>
      <section class="summary" aria-labelledby="summary-title"><h2 id="summary-title">Your order</h2>
        <div aria-live="polite"><p class="summary-title" data-out="title">{v.title}</p><p class="summary-text" data-out="description" hidden={!v.description}>{v.description}</p>
          <dl><Row name="term" label="Licence">{v.term}</Row><Row name="allows" label="Allows" hidden={!v.capacity}>{capacityText(v.capacity, quantity)}</Row>
            <Row name="renewal" label="Expiry">{v.renewal}</Row><Row name="delivery" label="Delivery">{v.delivery}</Row></dl>
          <dl class="amounts"><Row name="unit" label="Price each" hidden={v.min === v.max}>{t.unit}</Row><Row name="net" label="Subtotal">{t.net}</Row>
            <div><dt data-out="taxName">{t.tax ? t.taxLabel : 'Tax'}</dt><dd data-out="tax">{t.tax || t.taxLabel}</dd></div>
            <div class="total"><dt>Total</dt><dd data-out="total">{t.total}</dd></div></dl></div>
        <form method="post" action="/checkout" data-checkout><Csrf token={csrf} />
          <input type="hidden" name="sku" value={v.sku} /><input type="hidden" name="currency" value={currency} /><input type="hidden" name="quantity" value={String(quantity)} />
          <input type="hidden" name="idempotencyKey" value={newId('req').replace('req_', 'ck_')} />
          <label for="buyer-email">Email</label><input id="buyer-email" name="email" type="email" required autocomplete="email" readonly={!!email} value={email ?? ''} aria-describedby="email-hint" />
          <p class="hint" id="email-hint">{email ? 'You are signed in, so this is added to your account.' : <>Your licence is sent here. If you have bought before, use the same address. To save your card or use a saved one, <a href="/portal/login">sign in first</a>.</>}</p>
          <label for="buyer-name">Your name</label><input id="buyer-name" name="name" required maxlength={200} autocomplete="name" />
          <fieldset data-organisation hidden={!v.org} disabled={!v.org}><legend>Organisation</legend>
            <label for="business">Registered name</label><input id="business" name="businessName" required maxlength={200} autocomplete="organization" aria-describedby="business-hint" /><p class="hint" id="business-hint">This name is written into the licence.</p>
            <label for="country">Country</label><select id="country" name="country" required autocomplete="country"><option value="">Choose a country</option>{COUNTRIES.map((c) => <option value={c.code} selected={c.code === country}>{c.name}</option>)}</select>
            <label for="business-id">Business number <span class="muted">(optional)</span></label><input id="business-id" name="businessIdentifier" maxlength={64} aria-describedby="business-id-hint" /><p class="hint" id="business-id-hint">Such as an ABN, VAT number or EIN.</p>
          </fieldset>
          {partnerCode === null ? null : <><label for="partner-code">Partner code <span class="muted">(optional)</span></label><input id="partner-code" name="partnerCode" maxlength={40} autocomplete="off" value={partnerCode} aria-describedby="partner-code-hint" /><p class="hint" id="partner-code-hint">If a partner told you about us. They earn a commission, and your price stays the same.</p></>}
          <button class="buy-button" type="submit" data-out="cta" disabled={!open}>{v.cta}</button>
          <p class="hint">Payment is taken by Stripe. See our <a href="https://repasscloud.com/legal/terms-of-service/">terms</a> and <a href="https://repasscloud.com/legal/refund-policy/">refund policy</a>, or <a href={SUPPORT_URL}>ask a question</a>.</p>
        </form></section>
    </div>
    <script type="application/json" id="store-data">{raw(JSON.stringify(views).replace(/</g, '\\u003c'))}</script>
  </>;
};

// ---------------------------------------------------------------------------------------------
// After checkout
// ---------------------------------------------------------------------------------------------

export interface OrderView { id: string; status: string; offerName: string; free: boolean }
const STATES: Record<string, { title: string; text: string; tone: 'ok' | 'wait' | 'bad'; waiting?: boolean }> = {
  completed: { tone: 'ok', title: 'Your licence is ready', text: 'We have emailed your licence details. You can also find them, and your invoice, by signing in with the same email address.' },
  open: { tone: 'wait', waiting: true, title: 'Confirming your payment', text: 'This usually takes a few seconds. You can close this page: we email your licence as soon as it is confirmed.' },
  creating: { tone: 'wait', waiting: true, title: 'Preparing your order', text: 'This usually takes a few seconds.' },
  awaiting_payment: { tone: 'wait', title: 'Your payment is still processing', text: 'Some payment methods take a few days. We will email your licence when the money arrives. Please do not pay again.' },
  needs_review: { tone: 'wait', title: 'We are checking your order', text: 'We received your payment, but could not deliver the licence automatically. We have been alerted and will email you. Please do not pay again.' },
  failed: { tone: 'bad', title: 'The payment did not go through', text: 'No licence was issued. You can try again, or ask us for help.' },
  refunded: { tone: 'wait', title: 'This order was refunded', text: 'We returned your payment in full. Your bank can take a few days to show it.' },
  expired: { tone: 'bad', title: 'This checkout has expired', text: 'Nothing was charged. Start again when you are ready.' },
};
export const OrderStatus = ({ order, again }: { order: OrderView; again: string }) => {
  const s = STATES[order.status] ?? STATES.creating!, title = order.free && order.status === 'open' ? 'Confirming your order' : s.title;
  return <section class={`outcome ${s.tone}`} data-order={s.waiting ? `/checkout/${order.id}/status.json` : undefined} data-status={order.status}><h1>{title}</h1>
    <p>{s.text}</p><dl class="order-facts"><div><dt>Order</dt><dd>{order.offerName}</dd></div><div><dt>Reference</dt><dd><code>{order.id}</code></dd></div></dl>
    <div class="actions">{order.status === 'completed' ? <a class="button" href="/portal">View my licences</a> : s.tone === 'bad' ? <a class="button" href={again}>Try again</a> : order.status === 'refunded' ? <a class="button secondary" href="/store">Browse software</a> : <a class={`button${s.waiting ? '' : ' secondary'}`} href={`/checkout/${order.id}/return`}>Check again</a>}<a class="button secondary" href={SUPPORT_URL}>Contact support</a></div>
    <p class="hint">Quote the reference if you contact us.</p></section>;
};
export const OrderCancelled = ({ order, again }: { order: OrderView; again: string }) => <section class="outcome"><h1>You left checkout</h1>
  <p>Nothing was charged for {order.offerName}. Your selection is saved if you want to carry on.</p><div class="actions"><a class="button" href={again}>Return to my selection</a><a class="button secondary" href="/store">Browse software</a></div></section>;
export const Problem = ({ title, text, again }: { title: string; text: string; again: string }) => <section class="outcome bad" role="alert"><h1>{title}</h1><p>{text}</p>
  <div class="actions"><a class="button" href={again}>{again === '/store' ? 'Browse software' : 'Back to my selection'}</a><a class="button secondary" href={SUPPORT_URL}>Contact support</a></div></section>;
