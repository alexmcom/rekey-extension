// lab-recorder.js - Rekey Lab Recorder (OFF by default).
//
// Records "real-life examples" for the replay lab: when a page has a password box, it saves a
// sanitised snapshot of the page, a timeline of clicks/typing (never the typed text) and the HTTP
// status codes the site returned. The cloud lab replays these against every new Rekey build.
//
// Safety rules (do not loosen):
//  - Loaded only when the user switched it on (capture.js checks the flag first).
//  - Never stores what was typed: input/textarea values, hidden fields and value attributes are
//    dropped; typing is logged as a length plus whether it was a real keystroke.
//  - Emails become user@example.test, digit runs become #, long token-like strings become [tok].
//  - Scripts and on* handlers are never stored. Nothing is sent anywhere: recordings stay in this
//    browser until the user exports them.
//  - Bug flags (rec.flags) mark recordings that look like a Rekey problem, so the lab works those first:
//      fill-did-nothing, retyped-after-rekey-fill, rejected-after-rekey-fill, login-error-after-submit,
//      site-ignored-rekey-click.
//  - Hard caps: 4 snapshots per page, 250 KB per snapshot, 600 KB per page, 300 events,
//    200 network entries, watches for a password box for 60 s then stops. Every hook is wrapped so
//    a recorder failure can never break the page or the rest of Rekey.

import { detectLoginError } from './capture-core.js';

export const LIMITS = {
  snapshotsPerPage: 4, snapshotBytes: 250000, pageBytes: 600000, cssBytes: 120000,
  events: 300, net: 200, flags: 20, watchMs: 60000, afterSubmitMs: 2500, nextPageMs: 1500, fillCheckMs: 2000, saveDebounceMs: 2000,
};
export const FORMAT = 'rekey-lab-recording/1';

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const DROP_TAGS = new Set(['script', 'noscript']);
const KEEP_DIGIT_ATTRS = new Set(['id', 'name', 'for', 'class', 'style', 'type', 'autocomplete', 'role',
  'maxlength', 'minlength', 'size', 'width', 'height', 'tabindex', 'colspan', 'rowspan', 'data-rk-rect']);
const BUTTONISH_INPUT = new Set(['submit', 'button', 'reset', 'image']);

// ---------- redaction ----------
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const TOKEN_RE = /[A-Za-z0-9+/_=-]{32,}/g;
export function redactText(s) {
  return String(s).replace(EMAIL_RE, 'user@example.test').replace(TOKEN_RE, '[tok]').replace(/\d+/g, '#');
}
export function redactAttr(name, v) {
  let s = String(v).replace(EMAIL_RE, 'user@example.test');
  if (name === 'class' || name === 'style') return s;
  s = s.replace(TOKEN_RE, '[tok]');
  return KEEP_DIGIT_ATTRS.has(name) || name.startsWith('aria-') ? s : s.replace(/\d+/g, '#');
}
export function stripUrl(u) {
  try { const x = new URL(u, (typeof location !== 'undefined' && location.href) || 'https://x.invalid/'); return x.origin + x.pathname; }
  catch (_) { return ''; }
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escA = (s) => esc(s).replace(/"/g, '&quot;');

// ---------- element description (for the timeline; never includes values) ----------
export function describe(el) {
  if (!el || el.nodeType !== 1) return '';
  let d = el.tagName.toLowerCase();
  if (el.id) d += '#' + el.id;
  const t = el.getAttribute && el.getAttribute('type'); if (t) d += '[type=' + t + ']';
  const n = el.getAttribute && el.getAttribute('name'); if (n) d += '[name=' + n + ']';
  const ac = el.getAttribute && el.getAttribute('autocomplete'); if (ac) d += '[autocomplete=' + ac + ']';
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
    const txt = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (txt) d += ' "' + redactText(txt) + '"';
  }
  return d;
}

function rectOf(el) {
  try {
    const r = el.getBoundingClientRect();
    let vis = 1;
    if (typeof el.checkVisibility === 'function') vis = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ? 1 : 0;
    else if (!r.width || !r.height) vis = 0;
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), vis].join(',');
  } catch (_) { return ''; }
}
const NEEDS_RECT = new Set(['input', 'button', 'form', 'dialog', 'select', 'textarea', 'a', 'iframe']);

// ---------- serializer ----------
// Walks the live DOM (including OPEN shadow roots, written out as declarative <template
// shadowrootmode>) and writes sanitised HTML. Reads only; never changes the page.
export function serialize(root, maxBytes = LIMITS.snapshotBytes) {
  const out = []; let size = 0; let truncated = false;
  const push = (s) => { if (truncated) return; if (size + s.length > maxBytes) { truncated = true; return; } out.push(s); size += s.length; };
  // One huge <style> block or text node must not end the whole snapshot (RBC, 3 Nov 2026: a single
  // inline stylesheet over the cap left an 832-byte snapshot). Oversized chunks are trimmed instead.
  let trimmed = 0;
  const pushText = (s, cap) => { if (s.length > cap) { trimmed++; s = s.slice(0, cap); } push(s); };
  const fields = [];
  const walk = (node, inStyle) => {
    if (truncated) return;
    if (node.nodeType === 3) { if (inStyle) pushText(node.data, 40000); else pushText(esc(redactText(node.data)), 4000); return; }
    if (node.nodeType !== 1) {
      if (node.nodeType === 11 || node.nodeType === 9) for (const c of node.childNodes) walk(c, false);
      return;
    }
    const tag = node.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) return;
    if (tag === 'link') {
      const rel = (node.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('stylesheet') || rel.includes('preload') || rel.includes('icon') || rel.includes('modulepreload')) return;
    }
    let attrs = '';
    const type = tag === 'input' ? (node.getAttribute('type') || 'text').toLowerCase() : '';
    for (const a of Array.from(node.attributes || [])) {
      const n = a.name.toLowerCase();
      if (n.startsWith('on') || n === 'srcset' || n === 'nonce' || n === 'integrity') continue;
      if (n === 'value' && (tag === 'input' && !BUTTONISH_INPUT.has(type))) continue;
      if (n === 'value' && tag !== 'input' && tag !== 'button' && tag !== 'option') continue;
      if (n === 'src' || n === 'href' || n === 'action' || n === 'formaction' || n === 'poster') {
        if (/^\s*javascript:/i.test(a.value)) continue;
        const u = stripUrl(a.value);
        attrs += ' ' + (n === 'src' || n === 'poster' ? 'data-rk-src' : n) + '="' + escA(redactAttr('href', u)) + '"';
        continue;
      }
      if (n.startsWith('data-rk-')) continue;
      attrs += ' ' + n + '="' + escA(redactAttr(n, a.value)) + '"';
    }
    if (NEEDS_RECT.has(tag) || node.getAttribute('role') === 'dialog') {
      const r = rectOf(node); if (r) attrs += ' data-rk-rect="' + r + '"';
      if (tag === 'input' || tag === 'button') {
        fields.push({ d: describe(node), rect: r, form: !!node.form });
      }
    }
    try { if (node.matches && node.matches(':modal')) attrs += ' data-rk-modal="1"'; } catch (_) {}
    if (node === (node.ownerDocument && node.ownerDocument.activeElement) && tag !== 'body') attrs += ' data-rk-focus="1"';
    push('<' + tag + attrs + '>');
    if (VOID.has(tag)) return;
    if (tag === 'textarea') { push('</textarea>'); return; }
    if (node.shadowRoot) {
      push('<template shadowrootmode="open">');
      for (const c of node.shadowRoot.childNodes) walk(c, false);
      push('</template>');
    }
    const kids = tag === 'template' && node.content ? node.content.childNodes : node.childNodes;
    for (const c of kids) walk(c, tag === 'style');
    push('</' + tag + '>');
  };
  walk(root, false);
  return { html: out.join(''), bytes: size, truncated, trimmed, fields: fields.slice(0, 150) };
}

// Same-origin CSS text the page is using (cross-origin sheets are unreadable and skipped).
export function collectCss(doc, max = LIMITS.cssBytes) {
  let css = ''; let skipped = 0;
  try {
    for (const sh of Array.from(doc.styleSheets || [])) {
      if (sh.ownerNode && sh.ownerNode.tagName === 'STYLE') continue; // already inline in the snapshot
      try {
        for (const r of Array.from(sh.cssRules || [])) { if (css.length + r.cssText.length > max) return { css, skipped, truncated: true }; css += r.cssText + '\n'; }
      } catch (_) { skipped++; }
    }
  } catch (_) {}
  return { css, skipped, truncated: false };
}

// Password boxes anywhere in this document, including open shadow roots.
export function hasPasswordBox(doc) {
  try {
    if (doc.querySelector('input[type="password" i]')) return true;
    const stack = [doc]; let n = 0;
    while (stack.length && n < 5000) {
      const r = stack.pop();
      for (const el of r.querySelectorAll('*')) {
        if (++n > 5000) break;
        if (el.shadowRoot) { if (el.shadowRoot.querySelector('input[type="password" i]')) return true; stack.push(el.shadowRoot); }
      }
    }
  } catch (_) {}
  return false;
}

// Lengths of every text-like box (including open shadow roots), as one string. Never the values.
export function fieldLengths(doc) {
  const out = []; const stack = [doc]; let n = 0;
  try {
    while (stack.length && n < 5000) {
      const r = stack.pop();
      for (const el of r.querySelectorAll('*')) {
        if (++n > 5000) break;
        if (el.tagName === 'INPUT' && !BUTTONISH_INPUT.has((el.type || '').toLowerCase())) out.push(String(el.value || '').length);
        if (el.shadowRoot) stack.push(el.shadowRoot);
      }
    }
  } catch (_) {}
  return out.join(',');
}

// ---------- recorder (browser glue) ----------
let started = false;
export function _resetForTests() { started = false; }
export function start(opts = {}) {
  if (started) return null; started = true;
  const doc = opts.document || document; const win = opts.window || window;
  const send = opts.send || ((m) => new Promise((res) => { try { chrome.runtime.sendMessage(m, (r) => { void chrome.runtime.lastError; res(r); }); } catch (_) { res(null); } }));
  const now = () => Math.round(win.performance.now());
  const rec = {
    format: FORMAT, id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    rekeyVersion: (() => { try { return chrome.runtime.getManifest().version; } catch (_) { return ''; } })(),
    url: stripUrl(win.location.href), host: win.location.hostname, top: win.top === win,
    viewport: [win.innerWidth, win.innerHeight], startedAt: new Date().toISOString(),
    trigger: '', snapshots: [], events: [], net: [], notes: [], flags: [],
  };
  let bytes = 0; let saveTimer = 0; let afterTimer = 0; let active = false;
  const saveNow = () => { clearTimeout(saveTimer); saveTimer = 0; if (active) send({ type: 'rekey_lab_save', rec }); };
  const save = () => { if (!saveTimer) saveTimer = setTimeout(saveNow, LIMITS.saveDebounceMs); };
  const flag = (k, detail) => {
    if (rec.flags.length >= LIMITS.flags || rec.flags.some((f) => f.k === k)) return;
    rec.flags.push({ t: now(), k, detail: detail ? redactText(String(detail)).slice(0, 120) : '' }); saveNow();
  };
  // Rekey-side state used for the bug flags.
  let rekeyFilledAt = 0; let rekeyPwFilledAt = 0; const rekeyFilledFields = new Set(); let pendingFillCheck = 0;
  const loginErrorNow = () => { try { return !!detectLoginError(doc); } catch (_) { return false; } };
  const badStatusSince = (t) => rec.net.some((n) => n.t >= t - 50 && (n.status === 400 || n.status === 401 || n.status === 403 || n.status === 422));
  const ev = (k, el, extra) => {
    if (!active || rec.events.length >= LIMITS.events) return;
    rec.events.push(Object.assign({ t: now(), k, el: describe(el) }, extra || {}));
    save();
  };
  const snap = (reason) => {
    if (rec.snapshots.length >= LIMITS.snapshotsPerPage) return;
    try {
      const room = Math.max(0, Math.min(LIMITS.snapshotBytes, LIMITS.pageBytes - bytes));
      const s = room > 2000 ? serialize(doc.documentElement, room) : { html: '', bytes: 0, truncated: true, fields: [] };
      const c = rec.snapshots.length === 0 ? collectCss(doc) : { css: '', skipped: 0 };
      bytes += s.bytes + c.css.length;
      rec.snapshots.push({ t: now(), reason, url: stripUrl(win.location.href), title: redactText(doc.title || ''),
        html: s.html, css: c.css, cssSkipped: c.skipped, truncated: s.truncated, fields: s.fields,
        dialogs: doc.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"]').length,
        rekeyCard: !!doc.querySelector('#rekey-prompt, [id^="rekey-"]') });
      readNet(); saveNow();
    } catch (e) { rec.notes.push('snapshot failed: ' + String(e && e.message).slice(0, 80)); }
  };
  const seen = new Set();
  const readNet = () => {
    try {
      const nav = win.performance.getEntriesByType('navigation')[0];
      if (nav && !seen.has('nav')) { seen.add('nav'); rec.net.push({ t: 0, kind: 'navigation', url: rec.url, status: nav.responseStatus || 0 }); }
      for (const e of win.performance.getEntriesByType('resource')) {
        if (rec.net.length >= LIMITS.net) break;
        if (e.initiatorType !== 'fetch' && e.initiatorType !== 'xmlhttprequest' && e.initiatorType !== 'beacon') continue;
        const key = e.name + '@' + Math.round(e.startTime); if (seen.has(key)) continue; seen.add(key);
        rec.net.push({ t: Math.round(e.startTime), kind: e.initiatorType, url: stripUrl(e.name), status: e.responseStatus || 0, ms: Math.round(e.duration) });
      }
    } catch (_) {}
  };
  let submitAt = 0; let lastAutoSubmit = null;
  const submitted = (el) => {
    clearTimeout(afterTimer); submitAt = now();
    afterTimer = setTimeout(() => { snap('after-submit'); judgeOutcome(!!rekeyPwFilledAt); }, LIMITS.afterSubmitMs);
    send({ type: 'rekey_lab_follow', rekeyFilled: !!rekeyPwFilledAt }); // password fills only: login.live.com, 15 Nov 2026 // the next page in this tab gets one snapshot too
    ev('submit-ish', el);
  };
  // Did the login we just watched fail? Error text on the page, or a 4xx from the site.
  const judgeOutcome = (filledByRekey, sinceT) => {
    readNet();
    const failed = loginErrorNow() || badStatusSince(sinceT != null ? sinceT : submitAt);
    if (!failed) return;
    if (filledByRekey) flag('rejected-after-rekey-fill', 'site refused the password Rekey filled');
    else flag('login-error-after-submit', 'site showed an error after submit');
  };
  const inRekeyCard = (e) => { try { return (e.composedPath() || []).some((n) => n && n.id === 'rekey-prompt'); } catch (_) { return false; } };
  const isButtonish = (el) => {
    for (let i = 0, e = el; e && i < 4; i++, e = e.parentElement) {
      const tag = e.tagName; const ty = (e.getAttribute && (e.getAttribute('type') || '')).toLowerCase();
      if (tag === 'BUTTON' || (tag === 'INPUT' && BUTTONISH_INPUT.has(ty)) || (e.getAttribute && e.getAttribute('role') === 'button')) return e;
    }
    return null;
  };
  // Show/hide password eyes, clear-field crosses and similar toggles next to a box are not a Sign in
  // press (lichess 'Show password', 2 Dec 2026): they must not count as a submit or an ignored click.
  const FIELD_TOOL = /(show|hide|reveal|clear|toggle|visib|eye)/i;
  const isFieldTool = (b) => {
    try {
      if (b.tagName === 'BUTTON' && (b.getAttribute('type') || '').toLowerCase() !== 'button') return false;
      if (b.tagName === 'INPUT') return false;
      if (b.hasAttribute('aria-pressed')) return true;
      return FIELD_TOOL.test([b.getAttribute('aria-label'), b.getAttribute('title'), String(b.className || ''), (b.textContent || '').trim().slice(0, 30)].join(' '));
    } catch (_) { return false; }
  };
  // Is this real click a second press of what Rekey pressed? The same button, a submit control (RBC swaps
  // its Sign In for a new submit "Loading" button), or a button with the same label. A different plain
  // type=button is a new question, not a re-press (FanDuel, 17 Dec 2026: "Yes, I'm fit to play" after
  // Rekey's Log In worked was flagged 9 times as an ignored click).
  const btnLabel = (x) => { try { return String(x.innerText || x.textContent || x.value || '').replace(/\s+/g, ' ').trim().toLowerCase(); } catch (_) { return ''; } };
  const looksLikeRepress = (b, was) => {
    try {
      if (b === was) return true;
      const ty = (b.getAttribute('type') || '').toLowerCase();
      if (b.tagName === 'BUTTON' && (ty === '' || ty === 'submit')) return true;
      if (b.tagName === 'INPUT' && (ty === 'submit' || ty === 'image')) return true;
      const l = btnLabel(b); return !!l && !!was && l === btnLabel(was);
    } catch (_) { return true; }
  };
  const rekeyMayHavePressed = (b) => {
    if (rekeyFilledAt && now() - rekeyFilledAt < 20000) return true;
    try {
      const f = b.form || (b.closest && b.closest('form'));
      if (f) for (const i of f.querySelectorAll('input[type="password"]')) if (i.value) return true;
    } catch (_) {}
    return false;
  };
  const target = (e) => { try { const p = e.composedPath && e.composedPath(); return (p && p[0] && p[0].nodeType === 1) ? p[0] : e.target; } catch (_) { return e.target; } };
  const safe = (fn) => (e) => { try { fn(e); } catch (_) {} };
  const listen = () => {
    doc.addEventListener('click', safe((e) => {
      const t = target(e);
      if (inRekeyCard(e)) {
        const label = (t && (t.innerText || t.textContent) || '').trim().slice(0, 40);
        ev('rekey-card-click', t, { label: redactText(label) });
        if (/fill|use previous|sign in/i.test(label)) {
          // Two checks, because Rekey's synthetic input events inside a shadow root never reach this
          // document listener: no untrusted input seen AND no text/password box changed length.
          const before = rekeyFilledAt; const lens = fieldLengths(doc); clearTimeout(pendingFillCheck);
          pendingFillCheck = setTimeout(() => {
            if (rekeyFilledAt === before && fieldLengths(doc) === lens) flag('fill-did-nothing', 'clicked "' + label + '" and no field changed');
          }, LIMITS.fillCheckMs);
        }
        return; // Rekey's own buttons are not the site's submit
      }
      ev('click', t, { trusted: e.isTrusted }); const b0 = isButtonish(t); let b = b0 && !isFieldTool(b0) ? b0 : null;
      // An untrusted click is Rekey's only if Rekey just filled something (it always fills before it presses
      // Sign in) or the button's form holds a filled password. Otherwise it is the site's own script, e.g. a
      // photo gallery clicking its Next button (leolist.cc, 9 Dec 2026: 15 false submits + a false
      // site-ignored-rekey-click while the sign-in modal stayed closed and empty).
      if (b && !e.isTrusted && !rekeyMayHavePressed(b)) b = null;
      if (b && !e.isTrusted) lastAutoSubmit = { t: now(), d: describe(b), el: b };
      else if (b && lastAutoSubmit && now() - lastAutoSubmit.t < 8000 && looksLikeRepress(b, lastAutoSubmit.el)) // RBC swaps its button for a "Loading" one
        flag('site-ignored-rekey-click', 'you pressed ' + lastAutoSubmit.d + ' again after Rekey pressed it');
      if (b) submitted(b);
    }), true);
    doc.addEventListener('submit', safe((e) => { ev('submit', e.target, { trusted: e.isTrusted }); submitted(e.target); }), true);
    doc.addEventListener('input', safe((e) => { const t = target(e); const v = t && 'value' in t ? String(t.value || '') : '';
      ev('input', t, { len: v.length, trusted: e.isTrusted });
      const key = describe(t);
      if (!e.isTrusted) { rekeyFilledAt = now(); rekeyFilledFields.add(key); if (t && (t.type || '').toLowerCase() === 'password') rekeyPwFilledAt = rekeyFilledAt; }
      else if (rekeyFilledFields.has(key) && t && (t.type || '').toLowerCase() === 'password') flag('retyped-after-rekey-fill', 'typed over the password Rekey filled in ' + key);
    }), true);
    doc.addEventListener('keydown', safe((e) => { if (e.key === 'Enter') { const t = target(e); ev('enter', t, { trusted: e.isTrusted }); if (t && t.tagName === 'INPUT') submitted(t); } }), true);
    win.addEventListener('pagehide', safe(() => { readNet(); if (active) send({ type: 'rekey_lab_save', rec }); }));
  };
  const activate = (trigger) => {
    if (active) return; active = true; rec.trigger = trigger; listen();
    snap(trigger);
  };
  // 1) Is this the page right after a submit in this tab? Snapshot it even without a password box.
  send({ type: 'rekey_lab_follow_q' }).then((r) => {
    try {
      if (r && r.follow) setTimeout(() => { if (!active) activate('next-page'); judgeOutcome(!!r.rekeyFilled, 0); }, LIMITS.nextPageMs);
    } catch (_) {}
  });
  // 2) Watch for a password box: now, then on DOM changes (debounced), for at most 60 s.
  if (hasPasswordBox(doc)) { activate('password-box'); return rec; }
  let mo = null; let deb = 0;
  const stop = () => { try { mo && mo.disconnect(); } catch (_) {} clearTimeout(deb); };
  try {
    mo = new win.MutationObserver(() => {
      if (deb) return;
      deb = setTimeout(() => { deb = 0; if (!active && hasPasswordBox(doc)) { stop(); activate('password-box'); } }, 1000);
    });
    mo.observe(doc.documentElement, { childList: true, subtree: true });
    setTimeout(stop, LIMITS.watchMs);
  } catch (_) {}
  return rec;
}
