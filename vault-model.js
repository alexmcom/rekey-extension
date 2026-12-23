// vault-model.js: what the pop-up, the vault page and the background all need to know about a vault.
// No chrome.* and no page here, so it is tested in Node (test-model.js). The words and the shapes
// are the same ones the web vault uses, so a login looks the same in both places.
import { findReusedPasswords, scorePassword, isSampleAccount, isStale, withPast, commitRotation, computeHealth } from './core.js';
import { twofaOffered } from './passwords.js';

export const TRASH_DAYS = 30, GEN_MAX = 50;
const iso = () => new Date().toISOString();
export const uid = (p) => p + '_' + crypto.randomUUID();
export const hasPassword = (a) => !!a && a.authType !== 'sso' && a.authType !== 'passkey' && !!a.secret;
export const typeOf = (a) => a.type || 'login';
export const nameOf = (a) => a.title || a.site || 'Untitled';
export const times = (n) => `${Number(n || 1).toLocaleString('en-US')} time${Number(n) === 1 ? '' : 's'}`;

// What is wrong with each login, in words. Age is not on this list: a strong password doesn't go bad.
export function problems(accounts) {
  const all = (accounts || []).filter((a) => a && !a.archived && !isSampleAccount(a)), out = new Map(), reused = findReusedPasswords(all);
  for (const a of all) {
    const why = [];
    if (a.draftSecret) why.push({ kind: 'draft', rank: -1, short: 'change not finished', text: 'You started a change here. The new password is saved, waiting for you to say if the site took it.' });
    if (hasPassword(a)) {
      if (a.status === 'breached') why.push({ kind: 'leaked', rank: 0, short: 'leaked', text: `This exact password shows up ${times(a.breachCount)} in known leaks. The leak list doesn't say which site it came from.` });
      if (a.suspect) why.push({ kind: 'rejected', rank: 1, short: 'rejected', text: 'The site turned this password down last time, so Rekey stopped filling it. Sign in with the right one and Rekey saves that.' });
      if (reused.has(a.id)) { const same = all.filter((b) => b.id !== a.id && hasPassword(b) && b.secret === a.secret); if (same.length) why.push({ kind: 'reused', rank: 2, short: 'reused', text: 'The same password is also on ', same: same.map((b) => ({ id: b.id, site: nameOf(b), username: b.username || '' })) }); }
      if (scorePassword(a.secret).score <= 1) why.push({ kind: 'weak', rank: 3, short: 'weak', text: `It's ${a.secret.length} characters and simple enough to guess.` });
    }
    const left = why.filter((w) => !(a.ignore || []).includes(w.kind)); if (left.length) out.set(a.id, left);
  }
  return out;
}
export const worst = (why) => Math.min(...why.map((w) => w.rank));
export const isOld = (a) => hasPassword(a) && isStale(a, 365);
export const no2fa = (a) => { if (!hasPassword(a) || a.twofa || a.has2fa || a.archived || isSampleAccount(a)) return null; const t = twofaOffered(a.site); return t && (t.app || t.key) ? t : null; };
export const leakedCount = (accounts) => computeHealth((accounts || []).filter((a) => !a.archived)).breached;

// Every old password, however it got replaced.
export function oldPasswords(a) { const l = [...(a.past || [])]; if (a.prevSecret && a.prevSecret !== a.secret && !l.some((p) => p.secret === a.prevSecret)) l.unshift({ secret: a.prevSecret, at: null }); return l; }

// ---- changes to the vault object itself ----
const LISTS = ['accounts', 'items', 'trash', 'gen', 'shares'];
export const bucket = (a) => (typeOf(a) === 'login' ? 'accounts' : 'items');
export const everything = (v) => [...(v.accounts || []), ...(v.items || [])];
export const find = (v, id) => everything(v).find((a) => a.id === id) || null;
export function put(v, a) { a = { ...a, updatedAt: iso() }; const k = bucket(a); v[k] = v[k] || []; const i = v[k].findIndex((x) => x.id === a.id); if (i < 0) v[k].unshift(a); else v[k][i] = a; return a; }
export function edit(v, id, patch) {
  const a = find(v, id); if (!a) return null; let next = { ...a, ...patch };
  if ('secret' in patch && patch.secret !== a.secret) { if (a.secret) next.prevSecret = a.secret; next.status = 'unknown'; next.breachCount = 0; next.lastRotated = iso(); for (const k of ['suspect', 'suspectAt', 'ignore', 'draftSecret', 'verify']) delete next[k]; next = withPast(next, a.secret); }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return put(v, next);
}
export function drop(v, id) { for (const k of LISTS) if (v[k]) v[k] = v[k].filter((x) => x.id !== id); v.deleted = [...new Set([...(v.deleted || []), id])]; }
// Delete goes to the trash for 30 days. A restored login gets a new id, so a slow device that still
// has the old one can't remove the wrong copy.
export function remove(v, id) { const a = find(v, id); if (!a) return null; const t = { id: uid('t'), updatedAt: iso(), data: a }; drop(v, id); v.trash = [t, ...(v.trash || [])]; return t; }
export function restore(v, t) { drop(v, t.id); return put(v, { ...t.data, id: uid(typeOf(t.data) === 'login' ? 'a' : 'i') }); }
export function emptyExpired(v, now = Date.now()) { const old = (v.trash || []).filter((t) => now - new Date(t.updatedAt) > TRASH_DAYS * 864e5); for (const t of old) drop(v, t.id); return old.length; }
// A password that was made but never saved is still findable.
export function remember(v, value, kind = 'password') { if (!value) return; v.gen = [{ id: uid('g'), v: value, kind, updatedAt: iso() }, ...(v.gen || []).filter((g) => g.v !== value)]; while (v.gen.length > GEN_MAX) drop(v, v.gen.at(-1).id); }

// ---- a change that is not finished yet ----
export const startChange = (v, id, draft) => put(v, { ...find(v, id), draftSecret: draft });
export function cancelChange(v, id) { const a = find(v, id); if (!a) return null; const { draftSecret, ...rest } = a; return put(v, rest); }
// `used` is what the site's box really held, when we know it. It wins over what we made.
export function finishChange(v, id, used) {
  const a = find(v, id); if (!a) return null; const next = used || a.draftSecret; if (!next) return a;
  const { draftSecret, ignore, ...rest } = a; if (next === rest.secret) return put(v, rest);
  const { updated, receipt } = commitRotation(rest, next); v.history = [receipt, ...(v.history || [])]; return put(v, updated);
}

// The logins for a page. `matches` says if a login belongs to it (core.accountMatchesHost).
// Copies of the same username count once: the one that was proven or changed last.
export function loginsFor(accounts, matches, pick) {
  const groups = new Map();
  for (const a of accounts || []) { if (!a || a.archived || isSampleAccount(a) || !matches(a)) continue; const u = String(a.username || '').trim().toLowerCase(); groups.set(u, [...(groups.get(u) || []), a]); }
  if (groups.size > 1 && groups.has('')) { const named = [...groups].filter(([u]) => u).flatMap(([, l]) => l); if (groups.get('').every((b) => named.some((n) => n.secret === b.secret))) groups.delete(''); }
  return [...groups.values()].map((l) => (l.length > 1 && pick(l)) || l[0]);
}
