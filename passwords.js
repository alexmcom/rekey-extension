// passwords.js: makes passwords, passphrases and usernames, and knows what a site allows.
import { RULES, CHANGE, TFA } from './site-data.js';
import { changePasswordUrlForSite, manualChangeForSite } from './recipes.js';

const rnd = (n) => { const max = Math.floor(2 ** 32 / n) * n; let x; do x = crypto.getRandomValues(new Uint32Array(1))[0]; while (x >= max); return x % n; };
const pick = (s) => s[rnd(s.length)];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const hostOf = (s) => String(s || '').toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/:?#]/)[0];
// www.shop.example.co.uk -> tries each parent, longest first
const lookup = (map, site) => { const p = hostOf(site).split('.'); for (let i = 0; i < p.length - 1; i++) { const k = p.slice(i).join('.'); if (Object.prototype.hasOwnProperty.call(map, k)) return map[k]; } return null; };

export const ruleFor = (site) => { const r = lookup(RULES, site); return r ? parseRule(r) : null; };
// Our own checked pages first, then the open list. Never a guessed address.
export const changePageFor = (a) => (/^https:\/\//i.test(a.changePasswordUrl || '') && a.changePasswordUrl) || changePasswordUrlForSite(a.site) || (manualChangeForSite(a.site) || {}).url || lookup(CHANGE, a.site) || null;
const TFA_NAMES = { t: 'an authenticator app', k: 'a security key', s: 'text message codes', e: 'email codes', a: "the site's own app", h: 'its own device', c: 'phone calls' };
export function twofaOffered(site) { const e = lookup(TFA, site); return e ? { app: e[0].includes('t'), key: e[0].includes('k'), ways: [...e[0]].map((c) => TFA_NAMES[c]), help: e[1] || null } : null; }

const LOWER = 'abcdefghijkmnopqrstuvwxyz', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ', DIGIT = '23456789', SPECIAL = '-~!@#$%^&*_+=`|(){}[:;"\'<>,.?]', SAFE = '!@#$%^&*';
const CLASS = { lower: LOWER, upper: UPPER, digit: DIGIT, special: SPECIAL, 'ascii-printable': LOWER + UPPER + DIGIT + SPECIAL, unicode: LOWER + UPPER + DIGIT + SPECIAL };
// The passwordrules format: "minlength: 8; maxlength: 16; required: lower; required: digit, [-!]; max-consecutive: 2"
export function parseRule(text) {
  const out = { min: 0, max: 0, required: [], allowed: '', consecutive: 0, text }; const parts = []; let cur = '', inSet = false;
  for (const ch of text) { if (ch === '[') inSet = true; if (ch === ';' && !inSet) { parts.push(cur); cur = ''; continue; } if (ch === ']' && inSet) inSet = false; cur += ch; } parts.push(cur);
  for (const p of parts) {
    const i = p.indexOf(':'); if (i < 0) continue; const k = p.slice(0, i).trim().toLowerCase(), v = p.slice(i + 1).trim();
    if (k === 'minlength') out.min = parseInt(v, 10) || 0; else if (k === 'maxlength') out.max = parseInt(v, 10) || 0; else if (k === 'max-consecutive') out.consecutive = parseInt(v, 10) || 0;
    else if (k === 'required' || k === 'allowed') {
      let set = ''; const custom = v.match(/\[([\s\S]*)\]/); if (custom) set += custom[1]; for (const w of v.replace(/\[[\s\S]*\]/, '').split(',')) set += CLASS[w.trim().toLowerCase()] || '';
      set = [...new Set(set)].filter((c) => c > ' ' && c <= '~').join(''); if (set) { if (k === 'required') out.required.push(set); else out.allowed += set; }
    }
  }
  out.symbols = [...new Set((out.required.join('') + out.allowed).replace(/[a-z0-9]/gi, ''))].join('');
  return out;
}
export function ruleInWords(r) {
  const w = []; if (r.min && r.max) w.push(`${r.min} to ${r.max} characters`); else if (r.max) w.push(`up to ${r.max} characters`); else if (r.min) w.push(`at least ${r.min} characters`);
  if (r.required.length || r.allowed) w.push(!r.symbols ? 'no symbols' : r.symbols.length > 20 ? 'symbols allowed' : 'only these symbols: ' + [...r.symbols].join(' '));
  if (r.consecutive) w.push(`no character more than ${plural(r.consecutive)} in a row`); return w.join(', ');
}
const plural = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : n + ' times');

// len and symbols are what the person asked for. A site rule wins where they clash.
export function makePassword({ len = 20, symbols = true, rule = null } = {}) {
  let sets = rule && rule.required.length ? [...rule.required] : [], pool = rule ? rule.required.join('') + rule.allowed : '';
  if (!pool || (!rule.required.length && !rule.allowed)) { sets = [LOWER, UPPER, DIGIT, ...(symbols ? [SAFE] : [])]; pool = sets.join(''); }
  else {
    // Rules that only say what is required still allow letters and digits on nearly every site; stay inside what is listed.
    if (!symbols && sets.every((s) => /[a-z0-9]/i.test(s))) { sets = sets.map((s) => s.replace(/[^a-z0-9]/gi, '')); pool = pool.replace(/[^a-z0-9]/gi, ''); }
    pool = [...new Set(pool)].filter((c) => !'lIO01'.includes(c)).join('') || pool;
    for (const s of [LOWER, UPPER, DIGIT]) if (!sets.some((x) => x === s) && [...s].some((c) => pool.includes(c)) && sets.length < 4) sets.push([...s].filter((c) => pool.includes(c)).join(''));
  }
  len = Math.max(len, sets.length, 4); if (rule && rule.min) len = Math.max(len, rule.min); if (rule && rule.max) len = Math.min(len, rule.max);
  for (let tries = 0; tries < 200; tries++) {
    const out = sets.slice(0, len).map((s) => pick([...s].filter((c) => !'lIO01'.includes(c)).join('') || s)); while (out.length < len) out.push(pick(pool)); shuffle(out);
    const s = out.join(''), m = rule && rule.consecutive; if (!m || !new RegExp(`(.)\\1{${m}}`).test(s)) return s;
  }
  throw new Error('No password fits those rules.');
}
let words; export async function makePassphrase({ count = 5, sep = '-', caps = false, number = false } = {}) {
  words = words || (await import('./words.js')).WORDS; const w = Array.from({ length: count }, () => pick(words)).map((x) => (caps ? x[0].toUpperCase() + x.slice(1) : x)); if (number) w[rnd(w.length)] += rnd(10); return w.join(sep);
}
export async function fourWords(bytes) { words = words || (await import('./words.js')).WORDS; const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); return [0, 2, 4, 6, 8].map((i) => words[((h[i] << 8) | h[i + 1]) % words.length]).join(' '); }
export async function makeUsername({ kind = 'words', email = '', site = '' } = {}) {
  if (kind === 'plus' && /@/.test(email)) { const [u, d] = email.split('@'); const tag = hostOf(site).split('.')[0] || Array.from({ length: 6 }, () => pick('abcdefghjkmnpqrstuvwxyz23456789')).join(''); return `${u.split('+')[0]}+${tag}@${d}`; }
  const p = await makePassphrase({ count: 2, sep: ' ', caps: true }); return p.replace(/[^a-z]/gi, '') + (10 + rnd(90));
}
export { hostOf };
