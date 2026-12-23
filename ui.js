// ui.js: the small pieces every Rekey screen uses, the same ones as the web vault. Text always goes in
// as text, never as HTML, so a login name or an imported note can't run code in the pop-up.
import { monogramFor, registrableDomain } from './core.js';

export const h = (tag, props, ...kids) => {
  const [name, ...cls] = tag.split('.'), el = document.createElement(name || 'div'); if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) { if (v == null || v === false) continue; if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v; else el.setAttribute(k, v === true ? '' : v); }
  el.append(...kids.flat(9).filter((x) => x != null && x !== false && x !== '')); return el;
};
// Like replaceChildren, but skips the parts that aren't there.
export const swap = (el, ...kids) => el.replaceChildren(...kids.flat(9).filter((x) => x != null && x !== false && x !== ''));
const P = {
  out: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>', key: '<circle cx="8" cy="15" r="5"/><path d="m11.500 11.500 8-8M16 7l3 3"/>', star: '<path d="m12 3 2.700 5.800 6.300.800-4.600 4.300 1.200 6.200L12 17l-5.600 3.100 1.200-6.200L3 9.600l6.300-.800z"/>', fix: '<path d="M12 3 2.500 20h19z"/><path d="M12 10v4M12 17v.100"/>', code: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  folder: '<path d="M3 6h6l2 2h10v11H3z"/>', tag: '<path d="M3 12V4h8l10 10-8 8z"/><path d="M7.500 8.500v.100"/>', check: '<path d="M12 3 4 6v6c0 5 3.500 8 8 9 4.500-1 8-4 8-9V6z"/><path d="m8.500 12 2.500 2.500 4.500-5"/>', dice: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9v.100M15 15v.100M15 9v.100M9 15v.100"/>', link: '<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"/>',
  box: '<path d="M3 4h18v4H3zM5 8v12h14V8M10 12h4"/>', bin: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>', gear: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>', lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', plus: '<path d="M12 5v14M5 12h14"/>', find: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.500-3.500"/>',
  eye: '<path d="M1.500 12S5 5 12 5s10.500 7 10.500 7-3.500 7-10.500 7S1.500 12 1.500 12z"/><circle cx="12" cy="12" r="3"/>', off: '<path d="M4 4l16 16M9.500 5.300A10 10 0 0 1 12 5c7 0 10.500 7 10.500 7a17 17 0 0 1-3 3.800M6 7.500A17 17 0 0 0 1.500 12S5 19 12 19a10 10 0 0 0 4.500-1.100"/>', copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H3V3h12v2"/>', back: '<path d="M15 5l-7 7 7 7"/>', more: '<path d="M4 6h16M4 12h16M4 18h16"/>', close: '<path d="M6 6l12 12M18 6 6 18"/>', again: '<path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M7 15h4"/>', identity: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-5 4-7 8-7s7 2 8 7"/>', note: '<path d="M5 3h10l4 4v14H5zM9 11h6M9 15h6"/>', file: '<path d="M20 11l-8.500 8.500a5 5 0 0 1-7-7L13 4a3.300 3.300 0 0 1 4.700 4.700l-8.500 8.500a1.700 1.700 0 0 1-2.400-2.400L14 7.500"/>',
};
// The one place HTML is parsed: the fixed drawings above. The page's security policy blocks it anywhere else.
const raw = globalThis.trustedTypes?.createPolicy ? trustedTypes.createPolicy('rk-icons', { createHTML: (x) => x }) : { createHTML: (x) => x };
export const icon = (n, s = 20) => { const t = document.createElement('template'); t.innerHTML = raw.createHTML(`<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n]}</svg>`); return t.content.firstChild; };
export const btn = (label, onclick, cls = '', extra) => h('button.btn' + (cls ? '.' + cls : ''), { type: 'button', onclick, ...extra }, label);
export const link = (label, onclick, extra) => h('button.link', { type: 'button', onclick, ...extra }, label);
export const iconBtn = (n, label, onclick, extra) => h('button.icon', { type: 'button', 'aria-label': label, title: label, onclick, ...extra }, icon(n));
export const field = (label, props, hint) => { const { rows, value, ...rest } = props, input = h(rows ? 'textarea' : 'input', { autocomplete: 'off', spellcheck: 'false', autocapitalize: 'none', rows, ...rest }); input.value = value ?? ''; return { input, el: h('div', {}, h('label.f', {}, label, input), hint && h('p.hint', {}, hint)) }; };
export const select = (label, options, value, onchange) => h('select', { 'aria-label': label, onchange: (e) => onchange && onchange(e.target.value) }, options.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
export const tick = (label, checked, onchange) => { const input = h('input', { type: 'checkbox', checked: !!checked, onchange: (e) => onchange && onchange(e.target.checked) }); return { input, el: h('label.tick', {}, input, h('span', {}, label)) }; };
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
export const day = (d) => (d && !isNaN(new Date(d)) ? new Date(d).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : 'not known');
export const when = (d) => new Date(d).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
export const ago = (n) => (n == null ? 'not known' : n < 1 ? 'today' : n < 60 ? plural(n, 'day') + ' ago' : n < 730 ? plural(Math.round(n / 30.4), 'month') + ' ago' : plural(Math.round(n / 365), 'year') + ' ago');
export const size = (n) => (n < 1024 ? n + ' bytes' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

let toastT;
export function toast(text, action, run) {
  clearTimeout(toastT); const box = document.getElementById('toast');
  box.replaceChildren(h('div', {}, text, action && link(action, () => { box.replaceChildren(); run(); }))); toastT = setTimeout(() => box.replaceChildren(), action ? 8000 : 4000);
}
// A copied secret is reported to the background as a hash, so it can be cleared later if you turned that on.
export async function copy(text, what, secret = true) {
  try { await navigator.clipboard.writeText(text); toast(what + ' copied'); } catch (_) { return toast("Chrome didn't allow copying. Show it and copy by hand."); }
  if (secret) { const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))); chrome.runtime.sendMessage({ type: 'rekey_clip', hash: [...d].map((b) => b.toString(16).padStart(2, '0')).join('') }, () => void chrome.runtime.lastError); }
}
export const fail = (m) => { throw Object.assign(new Error(m), { plain: true }); };
export const words = (x) => (x.plain ? x.message : (console.error(x), 'Something went wrong. Try again.'));

// Runs a form: disables the button, shows the error in words, puts the button back.
export function form(kids, label, run, { cancel, cls = 'main' } = {}) {
  const err = h('div.err', { role: 'alert' }), go = h('button.btn.' + cls, { type: 'submit' }, label);
  const f = h('form', { novalidate: true, onsubmit: async (e) => { e.preventDefault(); if (go.disabled) return; err.textContent = ''; go.disabled = true; go.textContent = 'One moment…'; await new Promise((r) => setTimeout(r, 30)); try { await run(); } catch (x) { err.textContent = words(x); err.scrollIntoView?.({ block: 'nearest' }); } if (f.isConnected) { go.disabled = false; go.textContent = label; } } }, kids, err, h('div.acts', {}, cancel && btn('Cancel', cancel), go));
  if (!cancel) go.classList.add('wide'); return f;
}
export function dialog(title, ...kids) { const d = h('dialog', { onclose: () => d.remove(), 'aria-label': title }, h('h2', {}, title), kids); document.body.append(d); d.showModal(); return d; }
export function ask({ title, body, go: label, cls, run }) { const d = dialog(title, h('p.soft', {}, body), form([], label, async () => { await run(); d.close(); }, { cancel: () => d.close(), cls })); }
export const TYPES = { login: 'Login', card: 'Card', identity: 'Identity', note: 'Note' };
export const nameOf = (a) => a.title || a.site;
export const typeOf = (a) => a.type || 'login';
// The site's own icon out of Chrome's cache (no request leaves the computer), over a coloured letter.
export function avatar(a, big) {
  const t = typeOf(a), el = h('span.av' + (big ? '.big' : ''), { 'aria-hidden': 'true' }, t === 'login' ? monogramFor(nameOf(a)).letter : icon(t, big ? 24 : 18));
  if (t !== 'login') { el.classList.add('kind'); return el; }
  el.style.background = monogramFor(a.site).bg;
  try { const u = new URL(chrome.runtime.getURL('/_favicon/')); u.searchParams.set('pageUrl', 'https://' + (registrableDomain(a.site) || a.site)); u.searchParams.set('size', '32'); const img = h('img', { alt: '', src: u.href, onload: () => { if (img.naturalWidth > 1) el.classList.add('pic'); }, onerror: () => img.remove() }); el.append(img); } catch (_) { /* letter only */ }
  return el;
}
export function download(name, data, type) { const u = URL.createObjectURL(new Blob([data], { type })), a = h('a', { href: u, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 5000); }
export async function applyTheme() { const t = await new Promise((r) => chrome.storage.local.get('theme', (o) => r((o || {}).theme))); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
