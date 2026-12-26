// Styles and script for the public pages. Joined into the site's one stylesheet and script (assets.ts).

export const STORE_CSS = `
.realm-public header.top{padding-inline:max(28px,calc((100vw - 1124px)/2))}.realm-public .site-footer{padding-inline:max(28px,calc((100vw - 1124px)/2))}.realm-public .button,.realm-public button{margin-top:0}
.actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}.actions .button{margin:0}.hint{font-size:.85rem;line-height:1.5;color:var(--muted);margin:6px 0 0}.notice{max-width:none;padding:16px 20px;border:1px solid var(--line);border-left:4px solid var(--warn);border-radius:8px;background:var(--card);margin:0 0 28px}
.hero{padding:56px 0 72px;max-width:760px}.hero h1{font-size:clamp(2.2rem,5.2vw,3.6rem);line-height:1.08;letter-spacing:-.04em;margin:0 0 20px;text-wrap:balance}.hero p{font-size:1.15rem;color:var(--muted);max-width:56ch;margin:0}.hero .button{padding:14px 24px;font-size:1rem}
.home-section{border-top:1px solid var(--line);padding:40px 0 48px}.home-section>h2,.support-strip h2{font-size:1.5rem;margin:0 0 24px}.support-strip{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:20px 40px;padding-bottom:0}.support-strip h2{margin-bottom:8px}.support-strip p{margin:0;color:var(--muted)}.support-strip .actions{margin:0}
.product-grid{list-style:none;padding:0;margin:0;display:grid;gap:20px;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr))}.product-card{position:relative;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}.product-card:hover,.product-card:focus-within{border-color:var(--fg)}.product-card-head{display:flex;align-items:center;gap:16px}.product-card h3{margin:0;font-size:1.3rem}.product-card h3 a{text-decoration:none}.product-card h3 a::after{content:'';position:absolute;inset:0;border-radius:14px}.product-card h3 a:focus-visible{outline:none}.product-card h3 a:focus-visible::after{outline:3px solid var(--fg);outline-offset:3px}.product-card-text{color:var(--muted);margin:16px 0 24px;flex:1;white-space:pre-line}.product-card-price{margin:0;padding-top:16px;border-top:1px solid var(--line)}.product-card-price b{display:block;font-size:1.05rem}.product-card-price span{font-size:.88rem}
.product-art{width:52px;height:52px;object-fit:contain;border-radius:12px;flex-shrink:0}.monogram{display:grid;place-items:center;background:var(--fg);color:var(--bg);font-size:1.5rem;font-weight:700}
.empty-state h3{margin:0 0 8px}.empty-state p{color:var(--muted);margin:0 0 20px}
.steps{list-style:none;counter-reset:step;padding:0;margin:0;display:grid;gap:28px 40px;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))}.steps li{counter-increment:step}.steps li::before{content:counter(step);display:grid;place-items:center;width:32px;height:32px;border:1px solid var(--control);border-radius:50%;font-weight:650;font-size:.9rem;margin-bottom:14px}.steps h3{margin:0 0 6px}.steps p{margin:0;color:var(--muted)}
.page-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:20px;margin-bottom:32px}.page-head h1{margin:0 0 6px}.page-head p{margin:0;color:var(--muted)}.currency-form{display:flex;align-items:center;gap:10px}.currency-form label{margin:0}.currency-form select{width:104px}
.breadcrumb{font-size:.9rem;color:var(--muted);margin:0 0 24px}.product-heading{display:flex;align-items:flex-start;gap:20px;margin-bottom:36px}.product-heading .product-art{width:64px;height:64px}.product-heading h1{margin:0 0 8px}.product-heading p{margin:0;color:var(--muted);font-size:1.05rem;white-space:pre-line}
.buy{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,420px);gap:48px;align-items:start}.buy-options h2{margin:0 0 16px}.buy-options .field label{margin-top:0}.field.narrow{max-width:160px;margin-bottom:24px}.field-row{display:flex;flex-wrap:wrap;gap:16px;margin:24px 0}.field-row .field{flex:1 1 120px;min-width:0;max-width:260px}.field-row [data-field=term]{flex:3 1 220px;max-width:none}
.editions{margin:0;display:grid;gap:12px}.editions legend{border:0;padding:0 0 12px}.edition{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:2px 14px;align-items:center;margin:0;padding:16px 18px;border:1px solid var(--line);border-radius:12px;background:var(--card);cursor:pointer;font-weight:400}.edition:hover{border-color:var(--control)}.edition:has(:checked){border-color:var(--fg);box-shadow:inset 0 0 0 1px var(--fg)}.edition:has(:focus-visible){outline:3px solid var(--fg);outline-offset:3px}.edition input{grid-row:1/3;margin:0}.edition input:focus-visible{outline:none}.edition-name{font-weight:650;font-size:1rem}.edition-price{text-align:right;font-weight:600}.edition-note{grid-column:2/-1;color:var(--muted)}
.includes{margin:0;padding:0;list-style:none}.includes li{padding:14px 0;border-bottom:1px solid var(--line)}
.summary{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}.summary h2{margin:0 0 16px}.summary-title{font-weight:650;margin:0}.summary-text{color:var(--muted);font-size:.92rem;margin:6px 0 0;white-space:pre-line}.summary dl{margin:18px 0 0;font-size:.92rem}.summary dl>div{display:grid;grid-template-columns:92px minmax(0,1fr);gap:12px;padding:6px 0}.summary dt{color:var(--muted)}.summary dd{margin:0;overflow-wrap:anywhere}.summary .amounts{border-top:1px solid var(--line);padding-top:12px}.summary .amounts>div{grid-template-columns:minmax(0,1fr) auto}.summary .amounts dd{text-align:right;font-variant-numeric:tabular-nums}.summary .total{font-size:1.25rem;font-weight:700}.summary .total dt{color:var(--fg)}.summary form{border-top:1px solid var(--line);margin-top:18px;padding-top:4px}.buy-button{width:100%;min-height:50px;font-size:1rem;margin:28px 0 14px!important}
.outcome{max-width:640px;margin:24px auto;background:var(--card);border:1px solid var(--line);border-top:4px solid var(--fg);border-radius:14px;padding:36px}.outcome.ok{border-top-color:var(--ok)}.outcome.wait{border-top-color:var(--warn)}.outcome.bad{border-top-color:var(--danger)}.outcome h1{font-size:1.8rem;margin:0 0 12px}.order-facts{margin:24px 0 0;padding:16px 0 0;border-top:1px solid var(--line)}.order-facts div{display:grid;grid-template-columns:92px minmax(0,1fr);gap:12px;padding:4px 0}.order-facts dt{color:var(--muted)}.order-facts dd{margin:0;overflow-wrap:anywhere}.outcome .hint{margin-top:18px}
@media(max-width:900px){.buy{grid-template-columns:minmax(0,1fr);gap:28px}}
@media(max-width:640px){.realm-public .top .account-controls{flex-basis:auto}.realm-public header.top,.realm-public .site-footer{padding-inline:18px}.hero{padding:24px 0 44px}.hero p{font-size:1.05rem}.actions .button{flex:1 1 auto}.home-section{padding:32px 0 36px}.product-heading{gap:14px;margin-bottom:28px}.product-heading .product-art{width:48px;height:48px;font-size:1.3rem}.edition{padding:14px}.edition-price{grid-column:2/-1;grid-row:3;text-align:left}.edition input{grid-row:1/4}.summary,.outcome{padding:22px}.empty-state{padding:28px 20px}}
`;

export const STORE_JS = `
    for (const form of document.querySelectorAll('[data-autosubmit]')) { form.querySelector('button').hidden = true; form.addEventListener('change', () => form.submit()); }
    const waiting = document.querySelector('[data-order]');
    if (waiting) {
      let tries = 0;
      const poll = async () => {
        try { const r = await fetch(waiting.dataset.order); if (r.ok && (await r.json()).status !== waiting.dataset.status) { location.reload(); return; } } catch {}
        if (++tries < 40) setTimeout(poll, tries < 10 ? 2000 : 6000);
      };
      setTimeout(poll, 1500);
    }
    const form = document.querySelector('[data-selection]'), source = document.getElementById('store-data');
    if (!form || !source) return;
    const offers = JSON.parse(source.textContent), checkout = document.querySelector('[data-checkout]');
    const field = name => form.elements.namedItem(name), out = (name, text) => { const el = document.querySelector('[data-out=' + name + ']'); if (el.textContent !== text) el.textContent = text; };
    const zero = ['jpy'], symbols = { aud: '$', usd: '$', cad: '$', nzd: '$', sgd: '$', hkd: '$', eur: '€', gbp: '£', jpy: '¥', cny: '¥' };
    const price = (minor, currency) => { const d = zero.includes(currency) ? 0 : 2; return (symbols[currency] || '') + (minor / 10 ** d).toLocaleString('en-AU', { minimumFractionDigits: d, maximumFractionDigits: d }) + ' ' + currency.toUpperCase(); };
    const tax = (net, bps) => Math.round(net * bps / 10000);
    const allows = (c, quantity) => { if (!c) return ''; if (c.perUnit === null) return c.many; const n = c.perUnit * (c.scales ? quantity : 1); return n + ' ' + (n === 1 ? c.one : c.many); };
    let current = offers.find(o => o.sku === checkout.elements.namedItem('sku').value), key = '';
    form.querySelector('[data-nojs]').hidden = true;
    form.addEventListener('submit', event => event.preventDefault());
    const update = settle => {
      const major = field('version') ? Number(field('version').value) : current.major, currency = field('currency').value;
      const choices = offers.filter(o => o.major === major);
      let edition = field('edition') ? field('edition').value : current.editionId;
      if (!choices.some(o => o.editionId === edition)) edition = (choices.find(o => !o.free) || choices[0]).editionId;
      for (const radio of form.querySelectorAll('[name=edition]')) {
        const mine = choices.filter(o => o.editionId === radio.value);
        radio.disabled = !mine.length; radio.closest('label').hidden = !mine.length; radio.checked = radio.value === edition;
      }
      const terms = choices.filter(o => o.editionId === edition), select = field('sku');
      const chosen = terms.find(o => o.sku === select.value) || terms.find(o => o.termKey === current.termKey) || terms[0];
      if ([...select.options].map(o => o.value).join() !== terms.map(o => o.sku).join()) select.replaceChildren(...terms.map(o => new Option(o.option, o.sku)));
      select.value = chosen.sku; form.querySelector('[data-field=term]').hidden = terms.length < 2;
      const box = field('quantity'); box.min = chosen.min; box.max = chosen.max; form.querySelector('[data-field=quantity]').hidden = chosen.min === chosen.max;
      const quantity = Math.min(chosen.max, Math.max(chosen.min, Math.trunc(Number(box.value)) || chosen.min));
      if (settle || chosen !== current) box.value = quantity;
      current = chosen;
      const p = chosen.prices[currency], net = p.net * quantity, added = tax(net, p.bps);
      out('title', chosen.title); out('description', chosen.description); document.querySelector('[data-out=description]').hidden = !chosen.description;
      out('term', chosen.term); out('allows', allows(chosen.capacity, quantity)); document.querySelector('[data-row=allows]').hidden = !chosen.capacity;
      out('renewal', chosen.renewal); out('delivery', chosen.delivery);
      out('unit', price(p.net, currency)); document.querySelector('[data-row=unit]').hidden = chosen.min === chosen.max;
      out('net', price(net, currency)); out('taxName', p.bps ? p.tax : 'Tax'); out('tax', p.bps ? price(added, currency) : p.tax);
      out('total', chosen.free ? 'Free' : price(net + added, currency)); out('cta', chosen.cta);
      const organisation = checkout.querySelector('[data-organisation]'); organisation.hidden = organisation.disabled = !chosen.org;
      const next = [chosen.sku, currency, quantity].join();
      if (next !== key) {
        checkout.elements.namedItem('sku').value = chosen.sku; checkout.elements.namedItem('currency').value = currency; checkout.elements.namedItem('quantity').value = quantity;
        // A changed order is a new request, so it must not reuse the last one's key.
        if (key && crypto.randomUUID) checkout.elements.namedItem('idempotencyKey').value = 'ck_' + crypto.randomUUID();
        key = next;
      }
      const url = new URL(location.href); url.search = new URLSearchParams({ sku: chosen.sku, currency, ...(quantity > chosen.min ? { quantity } : {}) }).toString(); history.replaceState(null, '', url);
      for (const link of document.querySelectorAll('[data-store-link]')) { const to = new URL(link.href); to.searchParams.set('currency', currency); link.href = to.href; }
    };
    const editionPrices = () => {
      const major = field('version') ? Number(field('version').value) : current.major, currency = field('currency').value;
      for (const el of document.querySelectorAll('[data-edition-price]')) {
        const mine = offers.filter(o => o.major === major && o.editionId === el.dataset.editionPrice); if (!mine.length) continue;
        const gross = o => o.prices[currency].net + tax(o.prices[currency].net, o.prices[currency].bps);
        const paid = mine.filter(o => !o.free).sort((a, b) => gross(a) - gross(b));
        el.textContent = paid.length ? (paid.length > 1 ? 'From ' : '') + price(gross(paid[0]), currency) + (paid[0].prices[currency].bps ? ' incl. ' + paid[0].prices[currency].label : '') + paid[0].every : 'Free';
        document.querySelector('[data-edition-name="' + el.dataset.editionPrice + '"]').textContent = mine[0].edition;
        document.querySelector('[data-edition-note="' + el.dataset.editionPrice + '"]').textContent = [allows(mine[0].capacity, mine[0].min), mine[0].term].filter(Boolean).join(' · ');
      }
    };
    form.addEventListener('change', () => { update(true); editionPrices(); });
    form.addEventListener('input', event => { if (event.target.name === 'quantity') update(false); });
    // The browser restores fields after Back, so read them again.
    addEventListener('pageshow', () => { update(true); editionPrices(); });
`;
