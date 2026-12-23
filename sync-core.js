// sync-core.js — pure logic for zero-knowledge sync. No chrome APIs, so it runs in the
// extension AND in Node for unit tests. The server only ever stores CIPHERTEXT plus a
// salted hash of an auth token — it can never decrypt your vault.
//
// Two secrets come out of your master password, kept separate so one can't derive the other:
//   • the ENCRYPTION key (existing code) wraps the DEK — never leaves the device.
//   • the AUTH hash (here) proves who you are to the sync server — derived with a DIFFERENT
//     salt namespace and then hashed, so it can't decrypt anything even if the server sees it.

const te = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// The token the client sends to the server to authenticate. Derived from the master password
// with an auth-only salt ("rekey-auth|<email>"), then SHA-256'd. Distinct from the encryption
// key (which uses the vault's own salt), so knowing this reveals nothing about the vault.
export async function deriveAuthHash(masterPassword, email, iterations = 600000) {
  const salt = te.encode('rekey-auth|' + String(email || '').trim().toLowerCase());
  const base = await crypto.subtle.importKey('raw', te.encode(masterPassword), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256);
  const digest = await crypto.subtle.digest('SHA-256', bits);
  return toHex(digest);
}

// Whichever copy of a login wins, keep the old passwords both copies knew about, including the
// losing copy's current one. Two devices changing the same password can never erase one of them.
function withAllPast(win, lose) {
  if (!lose || !(win.past || lose.past || (lose.secret && lose.secret !== win.secret))) return win;
  const seen = new Map();
  const add = (secret, when) => { if (secret && secret !== win.secret && !seen.has(secret)) seen.set(secret, { secret, at: when }); };
  for (const p of win.past || []) add(p.secret, p.at);
  for (const p of lose.past || []) add(p.secret, p.at);
  add(lose.secret, lose.updatedAt || lose.lastRotated || lose.addedAt || new Date(0).toISOString());
  if (!seen.size) return win;
  return { ...win, past: [...seen.values()].sort((x, y) => new Date(y.at || 0) - new Date(x.at || 0)).slice(0, 100) };
}

// Merge a local vault with the server's copy. Rules:
//   • accounts: keyed by stable id; the newer one wins (by updatedAt/lastRotated/addedAt).
//   • deletions: tombstoned ids (either side) are removed and the tombstone list is unioned,
//     so a deleted account doesn't resurrect on the next sync.
//   • history: union of receipts by id, newest first.
// Returns the merged vault (shape compatible with the local vault).
export function mergeVaults(localV, remoteV) {
  const L = localV || { accounts: [], history: [] };
  const R = remoteV || { accounts: [], history: [] };
  // 0.1.47: updatedAt counts too. It is set on edits that are not password changes (username, notes,
  // folder, a 2FA setup code). Without it those edits tied on time and the other device's old copy won.
  const at = (d) => new Date(d || 0).getTime() || 0;
  const ts = (a) => Math.max(at(a.updatedAt), at(a.lastRotated), at(a.addedAt), (a.undo && a.undo.at) || 0);

  const deleted = new Set([...(L.deleted || []), ...(R.deleted || [])]);

  // Same rule for every list: newer copy wins, ties go to this device, deleted ids stay gone.
  const byIdNewest = (mine = [], theirs = []) => {
    const m = new Map();
    for (const a of theirs) m.set(a.id, a);
    for (const a of mine) { const ex = m.get(a.id); m.set(a.id, !ex || ts(a) >= ts(ex) ? withAllPast(a, ex) : withAllPast(ex, a)); }
    return [...m.values()].filter((a) => !deleted.has(a.id));
  };
  const accounts = byIdNewest(L.accounts, R.accounts);
  // 0.1.48: cards, identities and notes (items), the trash, and passwords the generator made (gen).
  // Added only when either side has them, so a vault without them keeps its old shape.
  const lists = {};
  for (const k of ['items', 'trash', 'gen', 'shares', 'keys']) if (L[k] || R[k]) lists[k] = byIdNewest(L[k], R[k]);
  if (lists.gen) lists.gen = lists.gen.sort((x, y) => at(y.updatedAt) - at(x.updatedAt)).slice(0, 100);

  const hById = new Map();
  for (const r of (R.history || [])) hById.set(r.id, r);
  for (const r of (L.history || [])) if (!hById.has(r.id)) hById.set(r.id, r);
  const history = [...hById.values()].sort((x, y) => new Date(y.when) - new Date(x.when));

  // R first: anything the other device stored that this version doesn't know about is kept, not dropped.
  return { ...R, ...L, ...lists, accounts, history, deleted: [...deleted] };
}

// Do two vault snapshots differ in a way worth pushing? (cheap identity check on the
// parts that matter, so we don't push no-op syncs).
export function vaultChanged(a, b) {
  const norm = (v) => JSON.stringify({
    accounts: (v.accounts || []).map((x) => [x.id, x.secret, x.status, x.username, x.site, x.verify, x.updatedAt, (x.past || []).length]).sort(),
    other: ['items', 'trash', 'gen', 'shares', 'keys'].map((k) => (v[k] || []).map((x) => [x.id, x.updatedAt]).sort()),
    deleted: [...(v.deleted || [])].sort(),
  });
  return norm(a || {}) !== norm(b || {});
}

// 0.1.48: marks what changed since `before`, so the other devices know which copy is newer. Many
// changes (undo, revert, a linked sign-in page, "rejected") never touched a date, so sync could
// put the old copy back. Breach results are left out: a scan is not an edit.
export function stampChanges(before, vault, when = new Date().toISOString()) {
  const canon = (x) => (Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().filter((k) => x[k] !== undefined).map((k) => [k, canon(x[k])])) : x);
  const shape = (a) => { const { updatedAt, status, breachCount, ...rest } = a || {}; return JSON.stringify(canon(rest)); };
  const old = new Map((before || []).map((a) => [a && a.id, shape(a)]));
  let n = 0;
  for (const a of (vault && vault.accounts) || []) if (a && old.has(a.id) && old.get(a.id) !== shape(a)) { a.updatedAt = when; n++; }
  return n;
}
