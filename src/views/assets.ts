import { CONSOLE_CSS, CONSOLE_JS } from './console-assets.ts';
import { STORE_CSS, STORE_JS } from './store-assets.ts';
import { THEME_CSS } from './theme.ts';

// External assets keep the UI compatible with the strict script/style CSP.
export const APP_CSS = `
${THEME_CSS}
*{box-sizing:border-box}[hidden]{display:none!important}html{font:16px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--fg);background:var(--bg)}body{margin:0;min-height:100vh;display:flex;flex-direction:column}a{color:var(--fg);text-underline-offset:3px;text-decoration-color:var(--control)}a:hover{text-decoration-color:currentColor;text-decoration-thickness:2px}p{max-width:76ch;margin:.65em 0 1em}h1,h2,h3{line-height:1.25;letter-spacing:-.025em}h1{font-size:clamp(1.7rem,3vw,2.4rem);margin:0 0 24px}h2{font-size:1.25rem;margin:28px 0 16px}h3{font-size:1.1rem;margin:20px 0 12px}h1 code{font-size:.5em;vertical-align:middle}h1 .badge{font-size:.38em;vertical-align:middle}.card h2:first-child,.card h1:first-child{margin-top:0}
.skip-link{position:absolute;left:16px;top:-80px;z-index:20;background:var(--card);padding:12px}.skip-link:focus{top:12px}:focus-visible{outline:3px solid var(--fg);outline-offset:3px}
header.top{display:flex;gap:24px;align-items:center;flex-wrap:wrap;padding:22px max(24px,calc((100vw - 1280px)/2));border-bottom:1px solid var(--line);background:var(--card)}.brand{display:inline-flex;align-items:center;gap:12px;color:var(--fg);text-decoration:none;font-weight:750;font-size:1.1rem;line-height:1.2;white-space:nowrap}.brand small{display:block;color:var(--muted);font-size:.75rem;font-weight:500;margin-top:4px}.brand img{flex-shrink:0}.top nav{display:flex;gap:6px 18px;flex-wrap:wrap;align-items:center;flex:1}.top nav a{color:var(--muted);text-decoration:none;font-weight:550;font-size:.9rem;padding:6px 0}.top nav a:hover,.top nav a[aria-current=page]{color:var(--fg)}.top nav a[aria-current=page]{border-bottom:2px solid var(--fg)}.top .who{font-size:.82rem;color:var(--muted);overflow-wrap:anywhere}.realm-admin .top nav{order:3;flex-basis:100%;border-top:1px solid var(--line);padding-top:14px}.theme-toggle{margin-left:auto!important;white-space:nowrap;font-size:.85rem}
main{width:100%;max-width:1280px;margin:0 auto;padding:40px 28px 64px;flex:1}.realm-public main{max-width:1180px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;margin:0 0 24px}.grid{display:grid;gap:20px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));margin-bottom:24px}.grid .card{margin:0}.stat b{display:block;font-size:2rem;margin-top:8px}.row{display:flex;gap:20px;flex-wrap:wrap;align-items:flex-start}.row>div{flex:1 1 220px;min-width:0}.row>form.card{flex:1 1 300px;min-width:0}.row>label{flex:1 1 220px}.row>input,.row>select{flex:1 1 160px}.row>button{align-self:flex-end}
.table-wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px;margin:20px 0 28px;max-width:100%}table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:14px 16px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}th{background:var(--bg);color:var(--muted);font-weight:650;white-space:nowrap}tr:last-child td{border-bottom:0}tbody tr:hover{background:var(--bg)}td p{margin:0}td form{min-width:180px}td input,td select{min-width:140px}td details[open]{min-width:280px;max-width:350px}.key-action{padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}.key-action[open]{padding:18px}.key-action summary{font-weight:650}.key-action-row .key-action,.key-action-row .key-action[open]{margin:0;max-width:none;min-width:0}.key-action-row form{max-width:860px}.key-action-row td{padding:12px 16px}code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85em;background:var(--soft);padding:3px 6px;border-radius:5px;overflow-wrap:anywhere;word-break:break-word}pre{overflow-x:auto}.secret{display:block;padding:16px;font-size:1.05em;margin:12px 0}
form.inline{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}label{display:block;font-weight:600;font-size:.9rem;margin:16px 0 6px}input,select,textarea{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--control);border-radius:6px;padding:10px 12px;width:100%;max-width:100%;min-height:44px}input:hover,select:hover,textarea:hover{border-color:var(--fg)}input[readonly]{background:var(--bg)}input[type=checkbox],input[type=radio]{width:18px;min-width:18px;min-height:18px;height:18px;vertical-align:middle;margin:0 5px 2px 0;accent-color:var(--primary)}input[type=hidden]{display:none}textarea{min-height:140px;resize:vertical}fieldset{border:0;padding:0;margin:24px 0 0;min-width:0}legend{font-weight:650;border-top:1px solid var(--line);padding:20px 0 0;width:100%}
button,.button{display:inline-flex;align-items:center;justify-content:center;gap:8px;font:600 .9rem/1.4 system-ui,sans-serif;border:1px solid var(--primary);background:var(--primary);color:var(--on-primary);border-radius:6px;padding:11px 18px;cursor:pointer;text-decoration:none;margin:18px 8px 0 0;min-height:44px}button:hover,.button:hover{background:var(--primary-hover);border-color:var(--primary-hover);color:var(--on-primary)}button.secondary,.button.secondary{background:transparent;color:var(--fg);border-color:var(--control)}button.secondary:hover,.button.secondary:hover{background:var(--soft);border-color:var(--fg);color:var(--fg)}.danger-text{color:var(--danger)}
button.danger{background:var(--danger);border-color:var(--danger);color:var(--on-danger)}button.danger:hover{background:var(--card);color:var(--danger);border-color:var(--danger)}button:disabled{opacity:.5;cursor:not-allowed}.inline button{margin:0 6px 4px 0}.flash{padding:16px 20px;border-radius:8px;margin:0 0 28px;background:var(--card);border:1px solid var(--line);border-left:4px solid var(--line)}.flash::before{font-weight:700;margin-right:10px}.flash.ok{border-left-color:var(--ok)}.flash.ok::before{content:'\\2713' / '';color:var(--ok)}.flash.err{border-left-color:var(--danger)}.flash.err::before{content:'!' / '';color:var(--danger)}.badge{display:inline-block;padding:3px 9px;border-radius:6px;font-size:.78rem;line-height:1.4;background:var(--bg);border:1px solid var(--line);white-space:nowrap}.badge.ok{color:var(--ok)}.badge.bad{color:var(--danger)}.badge.warn{color:var(--warn)}.muted{color:var(--muted)}details{margin:14px 0}summary{cursor:pointer;color:var(--fg);font-weight:550;padding:4px 0}details.card>summary{font-weight:650}details.card[open]>summary{padding-bottom:16px;border-bottom:1px solid var(--line);margin-bottom:16px}details form{margin-top:16px}.table-empty{margin:0;padding:24px;color:var(--muted)}.empty-state{padding:40px 28px;border:1px dashed var(--line);border-radius:12px;background:var(--card)}
.site-footer{background:var(--card);color:var(--muted);border-top:1px solid var(--line);padding:48px max(28px,calc((100vw - 1224px)/2)) 24px;font-size:.9rem}.footer-content{display:grid;grid-template-columns:1.4fr 1fr 1.2fr;gap:48px;padding-bottom:32px}.footer-brand{display:inline-flex;align-items:center;gap:12px;color:var(--fg);font-weight:750;font-size:1.15rem;text-decoration:none}.footer-brand:hover{color:var(--fg)}.footer-intro p{max-width:36ch;margin:18px 0 0}.site-footer h2{font-size:.95rem;letter-spacing:0;color:var(--fg);margin:0 0 16px}.footer-nav{display:flex;flex-direction:column;align-items:flex-start;gap:10px}.footer-nav h2{margin-bottom:6px}.site-footer a{color:var(--fg)}.site-footer a:hover{color:var(--fg)}.footer-payments p{margin:0 0 12px}.site-footer .stripe-attribution{color:var(--muted);font-size:.9rem}.footer-bottom{display:flex;align-items:center;justify-content:space-between;gap:24px;border-top:1px solid var(--line);padding-top:24px;font-size:.8rem}.footer-bottom nav{display:flex;gap:20px;flex-wrap:wrap}

.install-steps{white-space:pre-line}.stripe-attribution{font-size:.85rem;color:var(--muted);margin-top:24px}.stripe-attribution a{display:inline-flex;vertical-align:middle;background:white;padding:4px 8px;border-radius:4px}.stripe-attribution img{display:block;object-fit:contain}.realm-customer main>div.card:only-child,.realm-admin main>div.card:only-child{max-width:760px;margin:20px auto}.realm-customer .card .card{border-radius:8px;margin-top:24px}
@media(max-width:900px){header.top{gap:16px;padding:18px 24px}.top nav{order:3;flex-basis:100%;border-top:1px solid var(--line);padding-top:12px}.top .who{margin-left:auto}}
@media(max-width:640px){main{padding:28px 18px 40px}header.top{padding:16px 18px}.top .who{order:4;flex-basis:100%}.card{padding:20px}.row{gap:16px}.row>form.card{flex-basis:100%}th,td{padding:12px}h1{overflow-wrap:anywhere}.realm-admin .top nav{flex-wrap:nowrap;overflow-x:auto;padding-bottom:8px;gap:18px}.realm-admin .top nav a{white-space:nowrap}}
@media(prefers-reduced-motion:no-preference){button,a,input,select,textarea{transition:background-color .15s,border-color .15s,color .15s}}
.key-table td{vertical-align:middle}.nowrap,.table-action{white-space:nowrap}.table-action{display:inline-flex;align-items:center;min-height:36px;font-weight:600;text-decoration:none}.audit-wrap{max-height:640px}.audit-wrap th{position:sticky;top:0;z-index:1}.audit-table{min-width:1000px}.audit-table td{padding-top:18px;padding-bottom:18px;vertical-align:middle}.audit-table td:nth-child(3){min-width:240px}.cell-stack{display:grid;gap:10px;min-width:230px;max-width:380px}.cell-stack>code{justify-self:start}.cell-stack .metadata{font-size:.8rem;line-height:1.5;overflow-wrap:anywhere;padding-top:2px}.key-forms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;align-items:stretch}.key-forms>form.card{display:flex;flex-direction:column;margin:0}.key-forms h2{margin:0 0 20px}.key-forms input,.key-forms select{flex-shrink:0}.key-forms button[type=submit]{align-self:flex-start;margin-top:auto}.key-forms label:last-of-type{margin-bottom:14px}.key-forms .form-actions{margin-top:auto;padding-top:24px}.key-forms .form-actions button{margin:0}
.detail-dialog{width:min(760px,calc(100vw - 36px));max-height:85vh;overflow-y:auto;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}.detail-dialog::backdrop{background:rgba(0,0,0,.6)}.dialog-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:24px}.dialog-heading h2{margin:0 0 24px;overflow-wrap:anywhere}.dialog-heading button{margin:0;flex-shrink:0}.public-key-value{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-all;background:var(--bg);padding:20px;border:1px solid var(--line);border-radius:8px;font-size:.9rem;max-height:50vh;overflow:auto}.detail-json{white-space:pre;overflow:auto;background:var(--bg);padding:20px;border:1px solid var(--line);border-radius:8px;font-size:.85rem;max-height:60vh}.dialog-actions{display:flex;align-items:center;gap:16px;flex-wrap:wrap}.dialog-actions button{margin:0}.dialog-actions [role=status]{font-size:.85rem;color:var(--muted)}.stripe-button-logo{background:#fff;padding:4px 6px;border-radius:4px;box-sizing:content-box;flex-shrink:0}

@media(max-width:1000px){.key-forms{grid-template-columns:1fr}.key-forms button[type=submit]{margin-top:24px}.key-forms>form.card{min-height:0}}
@media(max-width:900px){.theme-toggle{order:2}}
@media(max-width:640px){.detail-dialog{padding:20px}.dialog-heading{gap:12px}.dialog-heading h2{font-size:1.1rem}.cell-stack{min-width:200px}}

.top .account-controls{display:flex;align-items:center;gap:16px;margin-left:auto;min-width:0}.top .account-controls .who{margin:0;line-height:1.4;order:0;flex-basis:auto}.account-controls .signout-form{display:flex;align-items:center;margin:0}.account-controls button{margin:0!important;height:44px;min-height:44px;white-space:nowrap}.account-controls .theme-toggle{margin-left:0!important;order:0}.billing-actions{display:flex;align-items:center;gap:18px;flex-wrap:wrap;margin:20px 0 28px}.billing-actions form{margin:0}.billing-actions .billing-button{margin:0;padding:12px 22px;min-height:50px;gap:16px;border-radius:8px;font-size:1rem;font-weight:650}
@media(max-width:900px){.top .account-controls{order:2}.footer-content{gap:28px;grid-template-columns:1.2fr 1fr}.footer-payments{grid-column:1/-1}}
@media(max-width:640px){.top .account-controls{flex-basis:100%;flex-wrap:wrap;justify-content:flex-start;gap:12px}.top .account-controls .who{flex-basis:100%;overflow-wrap:anywhere}.site-footer{padding:36px 18px 24px}.footer-content{grid-template-columns:1fr;gap:28px}.footer-payments{grid-column:auto}.footer-bottom{align-items:flex-start;flex-direction:column;gap:16px}.billing-actions{align-items:flex-start;gap:10px;flex-direction:column}}
${STORE_CSS}${CONSOLE_CSS}
`;

export const APP_JS = `(() => {
  const root = document.documentElement;
  try { const saved = localStorage.getItem('repass-theme'); if (saved === 'light' || saved === 'dark') root.dataset.theme = saved; } catch {}
  document.addEventListener('DOMContentLoaded', () => {
    const theme = document.querySelector('[data-theme-toggle]');
    const dark = () => root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    const label = () => { if (theme) { theme.textContent = dark() ? '☀ Light mode' : '☾ Dark mode'; theme.setAttribute('aria-label', 'Switch to ' + (dark() ? 'light' : 'dark') + ' mode'); } };
    if (theme) { theme.hidden = false; label(); theme.addEventListener('click', () => { root.dataset.theme = dark() ? 'light' : 'dark'; try { localStorage.setItem('repass-theme', root.dataset.theme); } catch {} label(); }); }
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', label);
    for (const link of document.querySelectorAll('header nav a')) {
      if (new URL(link.href).pathname === location.pathname || (link.pathname !== '/admin' && link.pathname !== '/portal' && location.pathname.startsWith(link.pathname + '/'))) link.setAttribute('aria-current', 'page');
    }
    for (const wrap of document.querySelectorAll('.table-wrap')) {
      const table = wrap.querySelector('table');
      if (table && table.tBodies.length && [...table.tBodies].every(body => !body.rows.length)) {
        const message = document.createElement('p'); message.className = 'table-empty'; message.textContent = 'No records yet.'; wrap.append(message);
      }
      if (wrap.scrollWidth > wrap.clientWidth || wrap.scrollHeight > wrap.clientHeight) { wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Scrollable data table'); }
    }
    // Connect legacy server-rendered field labels to adjacent controls as well.
    for (const label of document.querySelectorAll('label:not([for])')) {
      const control = label.nextElementSibling;
      if (control && control.matches('input:not([type=hidden]), select, textarea')) {
        if (!control.id) control.id = 'field-' + [...document.querySelectorAll('input, select, textarea')].indexOf(control);
        label.htmlFor = control.id;
      }
    }
    for (const el of document.querySelectorAll('input[type=email]')) {
      el.setAttribute('autocapitalize', 'none'); el.setAttribute('spellcheck', 'false');
      const lower = () => { el.value = el.value.trim().toLowerCase(); };
      el.addEventListener('blur', lower); lower();
    }
    for (const link of document.querySelectorAll('[data-dialog-open]')) {
      link.addEventListener('click', event => {
        const dialog = document.getElementById(link.dataset.dialogOpen);
        if (dialog && typeof dialog.showModal === 'function') { event.preventDefault(); dialog.showModal(); }
      });
    }
    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.querySelector('[data-dialog-close]').addEventListener('click', () => dialog.close());
      dialog.addEventListener('click', event => {
        if (event.target !== dialog) return;
        const box = dialog.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
      });
    }
    for (const button of document.querySelectorAll('[data-copy-target]')) {
      button.addEventListener('click', async () => {
        const source = document.getElementById(button.dataset.copyTarget);
        const status = (button.closest('dialog') || button.parentElement).querySelector('[data-copy-status]');
        try { await navigator.clipboard.writeText(source.textContent); status.textContent = 'Copied.'; }
        catch { const range = document.createRange(); range.selectNodeContents(source); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); status.textContent = 'Text selected. Use your keyboard to copy.'; }
      });
    }
${CONSOLE_JS}${STORE_JS}  });
})();
`;

// Content-derived URLs invalidate cached assets automatically after any UI deployment.
let assetHash = 2166136261;
for (const character of APP_CSS + APP_JS) assetHash = Math.imul(assetHash ^ character.charCodeAt(0), 16777619) >>> 0;
export const APP_ASSET_VERSION = assetHash.toString(16);
