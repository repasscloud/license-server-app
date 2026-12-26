// Styles and behaviour for the customer portal and admin site. Joined into app.css / app.js.

export const CONSOLE_CSS = `
.realm-admin .top nav{display:flex;gap:14px 36px;align-items:flex-start}.nav-group{display:flex;gap:4px 18px;flex-wrap:wrap;align-items:baseline}.nav-group>span{flex-basis:100%;font-size:.72rem;color:var(--muted);line-height:1.2}
.badge::first-letter{text-transform:uppercase}
.copy-id{display:inline-flex;align-items:center;gap:6px;max-width:100%;flex-wrap:wrap}.copy-id a{text-decoration:none}button.copy{margin:0;min-height:28px;padding:2px 9px;font-size:.75rem;background:transparent;color:var(--fg);border-color:var(--line)}button.copy:hover{background:var(--soft);color:var(--fg);border-color:var(--control)}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:18px 28px;margin:20px 0}.facts dt{color:var(--muted);font-size:.85rem}.facts dd{margin:4px 0 0;font-weight:550;overflow-wrap:anywhere}
td:first-child:has(.copy-id),td:first-child:has(br){min-width:210px}td{overflow-wrap:break-word}.licence td{vertical-align:middle}
main>.flash{position:sticky;top:12px;z-index:5}
input[type=hidden]:first-child+label,input[type=hidden]:first-child+.row>div>label:first-child,.card>.row:first-child>div>label:first-child,form.row>div>label:first-child,form.card>label:first-child{margin-top:0}form.inline button,.card>form>input[type=hidden]+button{margin-top:0}
form.filters{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end;margin:0 0 20px}form.filters>div{flex:1 1 180px;min-width:0}form.filters>div.wide{flex:3 1 280px}form.filters label{margin-top:0}form.filters button,form.filters .button{margin:0}
details.card>summary{font-weight:650;cursor:pointer}details.card[open]>summary{margin-bottom:18px}details.card{margin-bottom:14px;padding:18px 24px}
.page-head{display:flex;gap:16px 24px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;margin-bottom:24px}.page-head h1{margin-bottom:6px}.page-head p{margin:0}.page-head>.actions{display:flex;gap:10px;flex-wrap:wrap}.page-head .button,.page-head button{margin:0}
a.card.stat{text-decoration:none;color:var(--fg)}a.card.stat:hover{border-color:var(--fg)}.attention{list-style:none;padding:0;margin:0 0 28px;border:1px solid var(--line);border-radius:10px;background:var(--card)}.attention li{padding:14px 20px;border-bottom:1px solid var(--line)}.attention li:last-child{border:0}
.progress{list-style:none;padding:0;margin:0;display:grid;gap:14px}.progress li{display:grid;grid-template-columns:110px 90px 1fr;gap:6px 14px;align-items:baseline}.progress b{font-weight:650}
.agreement{max-width:72ch}.agreement h2{font-size:1.1rem;margin:28px 0 8px}.agreement li{margin:6px 0}label.check{display:inline-flex;gap:10px;align-items:flex-start;font-weight:500}label.check input{width:auto;margin:4px 0 0}.supplier{margin:28px 0 8px;font-size:1.05rem}fieldset{border:1px solid var(--line);border-radius:10px;padding:8px 18px 16px;margin:16px 0}legend{font-weight:600;padding:0 6px;border:0;width:auto;margin:0}fieldset p label{display:inline-flex;gap:8px;align-items:center;margin:4px 0;font-weight:500}fieldset input[type=radio],fieldset input[type=checkbox]{width:auto;margin:0}.choices{margin-left:26px;max-height:240px;overflow:auto}.account{margin:0 0 48px}.account>.page-head{border-bottom:1px solid var(--line);padding-bottom:18px}.account h2{margin:0 0 4px;font-size:1.4rem}.licence{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;margin:0 0 20px}.licence .page-head{margin:0}.licence h3{margin:0;font-size:1.2rem}.licence h3 .badge{margin-left:8px;vertical-align:middle}.licence details{border-top:1px solid var(--line);padding-top:16px;margin-top:16px}.licence summary,.account>details>summary{font-weight:650;cursor:pointer}.licence .table-wrap{margin:14px 0}.licence form button{margin-top:0}.people{list-style:none;padding:0;margin:0 0 20px}.people li{display:flex;gap:8px 16px;align-items:center;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--line)}.people li>span:first-child{flex:1 1 220px;overflow-wrap:anywhere}.people button{margin:0}
@media(max-width:640px){.realm-admin .top nav{flex-wrap:nowrap;overflow-x:auto;gap:28px}.nav-group{flex:none;flex-wrap:nowrap;align-items:center}.nav-group>span{flex-basis:auto}.progress li{grid-template-columns:1fr auto}.progress li>span:last-child{grid-column:1/-1}main>.flash{top:6px}.licence{padding:20px}.licence .page-head .button{width:100%}}
`;

export const CONSOLE_JS = `
    for (const button of document.querySelectorAll('[data-copy]')) {
      button.hidden = false;
      button.addEventListener('click', async () => {
        const code = button.parentElement.querySelector('code');
        try { await navigator.clipboard.writeText(button.dataset.copy); button.textContent = 'Copied'; }
        catch { getSelection().selectAllChildren(code); button.textContent = 'Selected'; }
        setTimeout(() => { button.textContent = 'Copy'; }, 2000);
      });
    }
    // After saving, come back to the same place on the same page.
    const PLACE = 'repass-place';
    try {
      const place = JSON.parse(sessionStorage.getItem(PLACE) || 'null');
      sessionStorage.removeItem(PLACE);
      if (place && place.path === location.pathname && Date.now() - place.at < 60000) scrollTo(0, place.y);
      document.addEventListener('submit', event => {
        if (event.target.method === 'post') sessionStorage.setItem(PLACE, JSON.stringify({ path: location.pathname, y: scrollY, at: Date.now() }));
      });
    } catch {}
`;
