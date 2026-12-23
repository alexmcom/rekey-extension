// capture-prompt.js, Rekey's on-page cards (Shadow DOM so the host page's CSS can't
// touch them). One generic renderer, plus thin wrappers for each use:
//   • showSavePrompt , "Save this login to Rekey?" (after a successful login)
//   • showFillPrompt , "Fill your saved login" / "Fill a new strong password"
// Pure DOM, no imports.

let host = null;      // only one card on screen at a time
let watchTimer = null; // keeps the card tied to the form it is talking about

export function dismissPrompt() {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  if (host && host.parentNode) host.parentNode.removeChild(host);
  host = null;
}

// A card is only ever ABOUT one field. On a single-page app the form it belongs to can vanish
// under it (a route change, a closed modal, or the app throwing its own error screen) without
// the page ever reloading, and the card was outliving it: Alex hit exactly that on
// higgsfield.ai, where "Save this login to Rekey?" sat on top of the site's error page.
// So watch the anchor field and take the card down the moment it is gone, off screen, or the
// URL changes under us. Stops as soon as the user actually acts on the card.
function watchAnchor(anchor) {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  if (!anchor) return;
  const startUrl = (typeof location !== 'undefined' && location.href) || '';
  const mine = host;
  watchTimer = setInterval(() => {
    if (host !== mine) { clearInterval(watchTimer); watchTimer = null; return; }
    let gone = false;
    try {
      const connected = anchor.isConnected !== undefined ? anchor.isConnected : document.contains(anchor);
      const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      gone = !connected || (r && r.width === 0 && r.height === 0)
        || (typeof location !== 'undefined' && location.href !== startUrl);
    } catch (_) { gone = true; }
    if (gone) { dismissPrompt(); return; }
    try { mountHost(mine, anchor); } catch (_) {}
  }, 600);
}

// A site's MODAL <dialog> (showModal) sits in the browser's top layer and makes everything
// outside it inert: no z-index can climb over it and clicks never reach the card. Shopify's
// "Verify your account to continue" box did exactly that on 4 Oct 2026: Rekey's "Fill your
// saved login?" card sat dimmed under the backdrop and Fill & sign in did nothing.
// So when a modal dialog is open, mount the card INSIDE it (not inert) and lift it into the
// top layer as a manual popover, which positions against the viewport like before.
function openModalDialog(anchor) {
  try {
    const own = anchor && anchor.closest ? anchor.closest('dialog') : null;
    if (own && own.open && own.matches(':modal')) return own;
    const all = document.querySelectorAll('dialog[open]');
    for (let i = all.length - 1; i >= 0; i--) { if (all[i].matches(':modal')) return all[i]; }
  } catch (_) { /* :modal unsupported */ }
  return null;
}

function mountHost(el, anchor) {
  const dlg = openModalDialog(anchor);
  if (!dlg) {
    if (el.hasAttribute && el.hasAttribute('popover')) el.removeAttribute('popover');
    if (el.parentNode !== document.documentElement) document.documentElement.appendChild(el);
    return;
  }
  if (el.parentNode !== dlg) dlg.appendChild(el);
  try {
    if (typeof el.showPopover === 'function') {
      if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
      if (!el.matches(':popover-open')) el.showPopover();
    }
  } catch (_) { /* popover unsupported: the dialog still makes it clickable */ }
}

// The Rekey name, drawn, so no font file has to be loaded into someone else's page.
const LOGO = '<svg class="logo" viewBox="-8 -150 424 195" height="21" role="img" aria-label="Rekey"><path fill="currentColor" d="M80 2Q72 2 67 -4Q61 -10 62 -21L62 -43Q62 -54 61 -60Q59 -65 55 -67Q52 -69 44 -69Q40 -69 38 -68Q36 -66 35 -63L23 -14Q22 -10 23 -8Q25 -7 30 -6L38 -5Q41 -4 41 -2Q41 0 38 0H-4Q-7 0 -7 -2Q-7 -4 -3 -5L1 -5Q5 -6 7 -8Q9 -9 9 -13L37 -131Q38 -135 37 -136Q36 -138 32 -139L28 -139Q25 -140 25 -142Q25 -144 29 -144H69Q81 -144 89 -140Q97 -136 100 -129Q104 -122 104 -113Q104 -103 99 -94Q94 -85 85 -80Q76 -74 66 -71Q65 -71 65 -70Q65 -69 66 -68Q72 -65 74 -60Q76 -54 76 -45V-25Q76 -14 78 -10Q80 -6 85 -6Q86 -6 87 -6Q89 -7 91 -8Q92 -10 94 -9Q95 -8 95 -7Q95 -4 91 -1Q86 2 80 2ZM51 -74Q61 -74 70 -80Q79 -85 84 -94Q90 -103 90 -115Q90 -126 84 -132Q79 -139 65 -139Q52 -139 50 -131L40 -85Q37 -74 51 -74ZM131 2Q120 2 114 -6Q107 -15 107 -30Q107 -43 112 -56Q117 -69 124 -80Q132 -90 141 -97Q150 -103 159 -103Q168 -103 172 -99Q176 -94 176 -87Q176 -78 170 -69Q164 -60 152 -53Q141 -46 126 -42Q122 -41 121 -37Q121 -36 121 -34Q121 -33 121 -32Q121 -20 125 -14Q129 -9 136 -9Q143 -9 150 -16Q158 -23 162 -35Q163 -37 165 -37Q166 -37 166 -36Q167 -35 166 -34Q160 -16 151 -7Q142 2 131 2ZM123 -50Q123 -49 124 -48Q125 -47 126 -47Q139 -51 147 -58Q155 -64 160 -73Q164 -82 164 -90Q164 -98 157 -98Q152 -98 145 -91Q138 -85 132 -74Q126 -63 123 -50ZM238 2Q228 2 222 -15L211 -44Q209 -49 206 -49Q203 -49 200 -44Q198 -39 196 -32Q194 -24 192 -15L189 -2Q188 0 186 0H178Q175 0 176 -3L205 -128Q206 -131 205 -133Q204 -134 202 -135L196 -135Q193 -136 193 -138Q193 -140 196 -140Q204 -141 210 -143Q215 -145 218 -147Q219 -149 220 -149Q223 -149 222 -146L204 -66Q204 -65 204 -65Q205 -65 206 -66L212 -78Q227 -103 245 -103Q252 -103 256 -100Q260 -96 260 -90Q260 -80 250 -70Q241 -60 225 -54Q220 -52 222 -48L234 -18Q236 -13 238 -11Q240 -9 243 -9Q248 -9 250 -15Q252 -20 254 -35Q255 -37 257 -37Q259 -37 259 -33Q258 -16 252 -7Q247 2 238 2ZM208 -58Q207 -56 208 -55Q208 -54 210 -54Q227 -59 237 -68Q247 -78 247 -89Q247 -97 241 -97Q234 -97 225 -86Q216 -76 208 -58ZM290 2Q279 2 273 -6Q266 -15 266 -30Q266 -43 271 -56Q276 -69 283 -80Q291 -90 300 -97Q309 -103 318 -103Q327 -103 331 -99Q335 -94 335 -87Q335 -78 329 -69Q323 -60 312 -53Q300 -46 285 -42Q281 -41 280 -37Q280 -36 280 -34Q280 -33 280 -32Q280 -20 284 -14Q288 -9 295 -9Q302 -9 310 -16Q317 -23 321 -35Q322 -37 324 -37Q325 -37 325 -36Q326 -35 325 -34Q319 -16 310 -7Q301 2 290 2ZM282 -50Q282 -49 283 -48Q284 -47 285 -47Q298 -51 306 -58Q314 -64 319 -73Q323 -82 323 -90Q323 -98 316 -98Q311 -98 304 -91Q297 -85 291 -74Q285 -63 282 -50ZM328 43Q321 43 316 39Q312 35 312 30Q312 25 314 23Q317 21 319 21Q323 21 325 23Q326 25 327 28Q328 31 330 33Q331 35 335 35Q342 35 350 29Q357 23 361 12Q366 2 365 -11L362 -82Q362 -88 361 -90Q359 -92 357 -92Q352 -92 348 -86Q344 -81 342 -66Q341 -64 339 -64Q336 -64 337 -67Q339 -81 344 -89Q348 -97 353 -100Q358 -103 362 -103Q368 -103 372 -99Q375 -95 376 -84L378 -7Q378 -6 379 -6Q380 -5 381 -7Q388 -16 394 -27Q399 -37 403 -48Q406 -58 406 -66Q406 -75 404 -80Q403 -85 401 -88Q399 -91 399 -95Q399 -103 406 -103Q415 -103 415 -82Q415 -70 411 -57Q407 -43 400 -29Q393 -15 384 -2Q376 11 366 21Q356 31 346 37Q337 43 328 43Z"/></svg>';
const CROSS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

// 'light', 'dark', or '' to follow the computer. Set by the page script from the Rekey setting.
let theme = '';
export function setTheme(t) { theme = t === 'light' || t === 'dark' ? t : ''; }

// opts: { title, site, sub, actionLabel, onAction, onDismiss, doneText, timeoutMs, hideSkip,
//   choices: [{ id, label, note }], a list to pick from. The first is picked. onAction gets the id.
//   code: { text, left, next }, a login code in big type. `next` gives the one after it.
//   link: { label, run }, a quiet choice under the buttons, like "Never on this site" }
export function showPrompt(opts) {
  dismissPrompt();
  host = document.createElement('div');
  host.id = 'rekey-prompt';
  const thisCard = host;
  host.style.cssText = `all: initial; position: fixed; z-index: 2147483647; color-scheme: ${theme || 'light dark'};`;
  const root = host.attachShadow({ mode: 'open' });

  const site = String(opts.site || '').replace(/^www\./, '');
  const sub = opts.sub || '';
  const choices = Array.isArray(opts.choices) && opts.choices.length > 1 ? opts.choices : null;

  root.innerHTML = `
    <style>
      .card { --bg: light-dark(#fff, #1d152b); --ink: light-dark(#231b36, #f5f0fb); --soft: light-dark(#554b6b, #c8bedb); --line: light-dark(#dfd9e9, #44375b); --hover: light-dark(#f4f1f9, #2a203c); --fill: light-dark(#2b2145, #f1e8fb); --on: light-dark(#fff, #211a36); --pink: light-dark(#a9327f, #f08fca); --good: light-dark(#14693f, #68d9a3);
        position: fixed; top: 14px; right: 14px; width: 330px; max-width: calc(100vw - 28px); max-height: calc(100vh - 28px); overflow: auto; box-sizing: border-box; padding: 14px 16px 16px;
        font: 400 15px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; text-align: left; background: var(--bg); color: var(--ink); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 14px 44px #0d081c3d; animation: rk-in .16s ease-out; }
      @keyframes rk-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
      @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
      .top { display: flex; align-items: center; justify-content: space-between; margin: 0 -6px 8px 0; } .logo { display: block; }
      .q { font-size: 17px; font-weight: 650; line-height: 1.25; text-wrap: balance; }
      .site { margin-top: 3px; font-weight: 600; font-size: 15px; overflow-wrap: anywhere; } .site:empty { display: none; }
      .sub { margin-top: 3px; color: var(--soft); font-size: 14px; overflow-wrap: anywhere; } .sub:empty { display: none; }
      .code { margin-top: 8px; font: 600 30px/1.2 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: .06em; }
      .row { display: flex; gap: 8px; margin-top: 14px; }
      button { font: inherit; font-weight: 600; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; border-radius: 8px; }
      button:focus-visible { outline: 2px solid var(--pink); outline-offset: 2px; }
      .go, .skip, .go2 { flex: 1; min-height: 40px; padding: 8px 12px; border: 1px solid var(--line); }
      .go { background: var(--fill); border-color: var(--fill); color: var(--on); flex: 1.5; } .go:hover { opacity: .9; }
      .skip:hover, .go2:hover, .close:hover { background: var(--hover); }
      .go2 { width: 100%; margin-top: 8px; }
      .close { display: grid; place-items: center; width: 32px; height: 32px; color: var(--soft); flex: none; }
      .never { display: block; margin: 12px 0 -2px; color: var(--soft); font-weight: 500; font-size: 14px; text-decoration: underline; text-underline-offset: 3px; }
      .who { margin-top: 10px; border-top: 1px solid var(--line); max-height: 216px; overflow: auto; }
      .who button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 42px; padding: 6px 4px; border-bottom: 1px solid var(--line); border-radius: 0; font-weight: 500; text-align: left; } .who button:hover { background: var(--hover); }
      .who span { flex: 1; min-width: 0; overflow-wrap: anywhere; } .who small { display: block; color: var(--soft); font-size: 13px; }
      .who i { flex: none; width: 16px; height: 16px; box-sizing: border-box; border: 2px solid var(--soft); border-radius: 50%; } .who [aria-checked=true] i { border: 5px solid var(--pink); }
      .done { font-weight: 600; color: var(--good); }
    </style>
    <div class="card" role="dialog" aria-label="Rekey">
      <div class="top">${LOGO}<button class="close" id="x" type="button" title="Close" aria-label="Close">${CROSS}</button></div>
      <div class="body">
        <div class="q">${esc(opts.title || '')}</div>
        <div class="site">${esc(site)}</div>
        ${opts.code ? `<div class="code">${esc(opts.code.text)}</div>` : ''}
        <div class="sub">${choices ? '' : esc(sub)}</div>
        ${choices ? `<div class="who" role="radiogroup" aria-label="Your logins here">${choices.map((c, i) => `<button type="button" role="radio" aria-checked="${i === 0}" data-i="${i}"><i></i><span>${esc(c.label)}${c.note ? `<small>${esc(c.note)}</small>` : ''}</span></button>`).join('')}</div>` : ''}
        <div class="row">
          <button class="go" id="go" type="button">${esc(opts.actionLabel || 'OK')}</button>
          ${opts.hideSkip ? '' : '<button class="skip" id="skip" type="button">Not now</button>'}
        </div>
        ${opts.action2Label ? `<button class="go2" id="go2" type="button">${esc(opts.action2Label)}</button>` : ''}
        ${opts.link ? `<button class="never" id="never" type="button">${esc(opts.link.label)}</button>` : ''}
      </div>
    </div>`;

  const bodyEl = root.querySelector('.body');
  let dismissTimer = null, picked = choices ? choices[0].id : undefined;
  if (choices) {
    const all = [...root.querySelectorAll('.who button')];
    all.forEach((b, i) => {
      b.onclick = () => { picked = choices[i].id; all.forEach((o) => o.setAttribute('aria-checked', String(o === b))); };
      b.onkeydown = (e) => { const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (d) { e.preventDefault(); const n = all[(i + d + all.length) % all.length]; n.click(); n.focus(); } };
    });
  }
  const finishDone = (text) => {
    bodyEl.innerHTML = `<div class="done">${esc(text || opts.doneText || 'Done')}</div>`;
    // Only take down THIS card, never one that replaced it meanwhile.
    setTimeout(() => { if (host === thisCard) dismissPrompt(); }, 1400);
  };
  // Honest failure state, NEVER pretend an action worked. If the vault is locked, say exactly
  // what to do and let the user retry in place (the prompt isn't lost) once they've unlocked.
  const finishFail = (res) => {
    if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; } // give them time to act
    const locked = !!(res && res.locked);
    const msg = locked
      ? 'Rekey is locked. Click the Rekey icon in your toolbar and unlock it, then press Try again.'
      : ((res && res.message) || "Couldn't do that on this page. Open Rekey and try again.");
    bodyEl.innerHTML = `<div class="q">${esc(msg)}</div>
      <div class="row">
        ${locked ? '<button class="go" id="retry" type="button">Try again</button>' : ''}
        <button class="skip" id="closeF" type="button">Close</button>
      </div>`;
    const rb = root.getElementById('retry');
    if (rb) rb.onclick = run;
    root.getElementById('closeF').onclick = dismiss;
  };
  const dismiss = () => { try { opts.onDismiss && opts.onDismiss(); } catch (_) {} dismissPrompt(); };
  // Run the action, then show success OR an honest failure. An action that returns nothing
  // (void) is treated as success, preserves the old behaviour for save/arm prompts.
  const runAction = async (fn) => {
    // The user has acted: stop watching, so a fill that navigates the app doesn't yank the
    // "Filled" confirmation off screen before they've read it.
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
    let r;
    try { r = fn ? await fn(picked) : undefined; } catch (_) { r = { ok: false }; }
    const res = (r && typeof r === 'object') ? r : { ok: true };
    if (res.ok) finishDone(res.doneText); else finishFail(res);
  };
  const run = () => runAction(opts.onAction);
  root.getElementById('go').onclick = run;
  const go2El = root.getElementById('go2');
  if (go2El) go2El.onclick = () => runAction(opts.onAction2);
  const nevEl = root.getElementById('never');
  if (nevEl) nevEl.onclick = () => runAction(opts.link.run);
  const skipEl = root.getElementById('skip');
  if (skipEl) skipEl.onclick = dismiss;
  root.getElementById('x').onclick = dismiss;

  // A login code changes every 30 seconds. Swap it in place while the card is up.
  const turn = (left) => { if (opts.code && opts.code.next && left > 0) setTimeout(async () => { const el = host === thisCard && root.querySelector('.code'); if (!el) return; const n = await opts.code.next(); if (n && el.isConnected) { el.textContent = n.text; turn(n.left); } }, left * 1000 + 300); };
  if (opts.code) turn(opts.code.left);

  mountHost(host, opts.anchor);
  watchAnchor(opts.anchor);
  const t = opts.timeoutMs || 20000;
  dismissTimer = setTimeout(() => { if (host === thisCard) dismissPrompt(); }, t);
}

// "Save this login to Rekey?" after a successful login.
export function showSavePrompt(cred, handlers) {
  showPrompt({
    title: 'Save this login to Rekey?',
    site: cred.host,
    sub: cred.username || '(no username)',
    actionLabel: 'Save login',
    doneText: 'Saved to Rekey',
    onAction: handlers.onSave,
    onDismiss: handlers.onDismiss,
    link: handlers.link,
  });
}

// "Fill your saved login" / "Fill a new strong password".
export function showFillPrompt(opts) {
  showPrompt({
    title: opts.title,
    site: opts.site,
    sub: opts.sub,
    actionLabel: opts.actionLabel || 'Fill',
    doneText: opts.doneText || 'Filled',
    onAction: opts.onFill,
    onDismiss: opts.onDismiss,
    action2Label: opts.action2Label,
    onAction2: opts.onAction2,
    anchor: opts.anchor,
    choices: opts.choices,
    link: opts.link,
  });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
