// Tests the pure sync logic (auth-hash derivation + vault merge). Run: node test-sync.js
import { deriveAuthHash, mergeVaults, vaultChanged } from './sync-core.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

// 1. Auth hash: deterministic, email-bound, and NOT equal to a plain encryption derivation.
{
  const h1 = await deriveAuthHash('correct horse', 'me@x.com', 1000);
  const h2 = await deriveAuthHash('correct horse', 'me@x.com', 1000);
  const h3 = await deriveAuthHash('correct horse', 'other@x.com', 1000);
  const h4 = await deriveAuthHash('wrong pw', 'me@x.com', 1000);
  ok('auth hash is deterministic for same inputs', h1 === h2);
  ok('auth hash is 64 hex chars (SHA-256)', /^[0-9a-f]{64}$/.test(h1));
  ok('different email → different hash (email-bound)', h1 !== h3);
  ok('different password → different hash', h1 !== h4);
}

// 2. Merge: newer account wins by timestamp.
{
  const local = { accounts: [{ id: 'a1', site: 'x.com', username: 'u', secret: 'NEW', addedAt: '2026-01-01', lastRotated: '2026-07-10' }], history: [] };
  const remote = { accounts: [{ id: 'a1', site: 'x.com', username: 'u', secret: 'OLD', addedAt: '2026-01-01', lastRotated: '2026-05-01' }], history: [] };
  const m = mergeVaults(local, remote);
  ok('newer account version wins on merge', m.accounts.length === 1 && m.accounts[0].secret === 'NEW');
}

// 3. Merge: accounts unique to each side are both kept.
{
  const local = { accounts: [{ id: 'a1', site: 'x.com', addedAt: '2026-01-01' }], history: [] };
  const remote = { accounts: [{ id: 'a2', site: 'y.com', addedAt: '2026-01-01' }], history: [] };
  const m = mergeVaults(local, remote);
  ok('accounts from both sides are unioned', m.accounts.length === 2 && m.accounts.some((a) => a.id === 'a1') && m.accounts.some((a) => a.id === 'a2'));
}

// 4. Deletion tombstone: a deleted account does NOT resurrect from the remote copy.
{
  const local = { accounts: [], deleted: ['a1'], history: [] };
  const remote = { accounts: [{ id: 'a1', site: 'x.com', addedAt: '2026-01-01' }], history: [] };
  const m = mergeVaults(local, remote);
  ok('tombstoned account stays deleted after merge', !m.accounts.some((a) => a.id === 'a1') && m.deleted.includes('a1'));
}

// 5. History is unioned by receipt id, newest first.
{
  const local = { accounts: [], history: [{ id: 'r1', when: '2026-07-01' }] };
  const remote = { accounts: [], history: [{ id: 'r2', when: '2026-07-09' }, { id: 'r1', when: '2026-07-01' }] };
  const m = mergeVaults(local, remote);
  ok('history unioned without dupes, newest first', m.history.length === 2 && m.history[0].id === 'r2');
}

// 5b. 0.1.47: edits that are not password changes, and fields this version doesn't know.
{
  const base = { id: 'a1', site: 'x.com', username: 'old', secret: 's', addedAt: '2026-01-01', lastRotated: '2026-02-01' };
  const m = mergeVaults({ accounts: [base], history: [] }, { accounts: [{ ...base, username: 'new', updatedAt: '2026-03-01' }], history: [], extra: 1 });
  ok('a newer username edit on the other device wins', m.accounts[0].username === 'new');
  ok('unknown vault fields from the other device survive', m.extra === 1);
  const n = mergeVaults({ accounts: [{ ...base, secret: 'NEW', lastRotated: '2026-04-01' }], history: [] }, { accounts: [{ ...base, updatedAt: '2026-03-01' }], history: [] });
  ok('a newer password change still beats an older edit', n.accounts[0].secret === 'NEW');
}

// 5c. 0.1.48: cards and notes, trash, and nobody's password lost when two devices change it.
{
  const a = { id: 'a1', site: 'x.com', secret: 'ONE', addedAt: '2026-01-01' };
  const m = mergeVaults({ accounts: [{ ...a, secret: 'TWO', lastRotated: '2026-02-01' }], items: [{ id: 'i1', title: 'old', updatedAt: '2026-01-01' }], history: [] },
    { accounts: [{ ...a, secret: 'THREE', lastRotated: '2026-03-01' }], items: [{ id: 'i1', title: 'new', updatedAt: '2026-02-01' }, { id: 'i2', title: 'b' }], trash: [{ id: 't1' }], deleted: ['i2'], history: [] });
  ok('both devices changed it: newest is current, the other is in the old passwords', m.accounts[0].secret === 'THREE' && m.accounts[0].past.some((p) => p.secret === 'TWO'));
  ok('cards and notes merge like logins', m.items.length === 1 && m.items[0].title === 'new');
  ok('trash comes across', m.trash.length === 1);
  ok('a vault without cards keeps its old shape', !('items' in mergeVaults({ accounts: [a], history: [] }, { accounts: [a], history: [] })));
}

// 6. vaultChanged detects a real change and ignores a no-op.
{
  const a = { accounts: [{ id: 'a1', secret: 'x', status: 'safe', username: 'u', site: 's', verify: 'ok' }], deleted: [] };
  const b = { accounts: [{ id: 'a1', secret: 'x', status: 'safe', username: 'u', site: 's', verify: 'ok' }], deleted: [] };
  const c = { accounts: [{ id: 'a1', secret: 'CHANGED', status: 'safe', username: 'u', site: 's', verify: 'ok' }], deleted: [] };
  ok('identical vaults are not flagged as changed', vaultChanged(a, b) === false);
  ok('a changed secret is detected', vaultChanged(a, c) === true);
}

console.log('\n' + (fail === 0 ? '✅ ALL SYNC TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
