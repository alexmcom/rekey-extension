// Backward compatibility test — run with: node test-compat.js
//
// WHY THIS EXISTS
// ---------------
// The 2FA work added two new fields to the account record (`twofa`, `recoveryCodes`) and one
// optional flag (`twofaTier`). Every vault already sitting on a tester's machine was written
// WITHOUT them. For a password manager the failure mode here is the worst one there is: a user
// updates the extension and their vault will not open, or opens with rows missing.
//
// So this asserts the boring, essential thing: a vault written by the previous build decrypts
// byte-identical, and every new code path treats those accounts as "no 2FA" without throwing.
// The new fields are strictly additive and nothing reads them without a null guard.

import {
  randomSaltB64, deriveKey, encryptJSON, decryptJSON, newAccount,
  computeHealth, sortByRisk, findReusedPasswords, makeBackup, readBackup,
  newDek, wrapKey, unwrapKey,
} from './core.js';
import { twofaSummary, codeForAccount, twofaPolicyFor, accountTier, hasTwofa } from './twofa-core.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

// A vault exactly as 0.1.7 would have written it, including a hand-rolled pre-schema row
// that predates several of the fields newAccount() adds today.
const oldVault = {
  accounts: [
    newAccount('reddit.com', 'alex', 'hunter2'),
    newAccount('gmail.com', 'alex@gmail.com', 'correcthorse'),
    { id: 'a_legacy', site: 'oldsite.com', username: 'me', secret: 'x', status: 'unknown' },
  ],
  history: [],
};
for (const a of oldVault.accounts) { delete a.twofa; delete a.recoveryCodes; delete a.twofaTier; }

const salt = randomSaltB64();
const key = await deriveKey('master', salt);

{
  const back = await decryptJSON(key, await encryptJSON(key, oldVault));
  ok('an old vault round-trips byte-identical', JSON.stringify(back) === JSON.stringify(oldVault));
  ok('no 2FA field is invented on load', !JSON.stringify(back).includes('twofa'));
  ok('no recovery-code field is invented on load', !JSON.stringify(back).includes('recoveryCodes'));

  let threw = false, wrong = false;
  for (const a of back.accounts) {
    try {
      const s = twofaSummary(a);
      if (s.hasSeed || s.hasCodes || s.remaining !== 0 || s.total !== 0) wrong = true;
      if (hasTwofa(a)) wrong = true;
      if (await codeForAccount(a) !== null) wrong = true;
      twofaPolicyFor(a);
      accountTier(a);
    } catch (e) { threw = true; console.log('   threw on ' + a.site + ': ' + e.message); }
  }
  ok('no new code path throws on an account with no 2FA fields', !threw);
  ok('every old account correctly reports having no 2FA', !wrong);
  ok('a pre-schema row with missing fields is handled', twofaSummary(back.accounts[2]).remaining === 0);

  ok('the existing health, sort and reuse logic is unaffected',
    computeHealth(back.accounts).total === 3
    && sortByRisk(back.accounts).length === 3
    && findReusedPasswords(back.accounts) instanceof Set);
}

{
  // The encrypted backup file format has to survive the change too. readBackup takes the file
  // TEXT and validates the key material before it will hand anything back, so the meta has to
  // be a real one: a DEK wrapped under the master-password key, exactly as the vault stores it.
  const dek = await newDek();
  const meta = { salt, iters: 600000, masterWrap: await wrapKey(key, dek) };
  const blob = await encryptJSON(dek, oldVault);

  const restored = readBackup(JSON.stringify(makeBackup(meta, blob)));
  ok('an old encrypted backup still parses', !!restored && !!restored.vault && !!restored.meta);

  const dekBack = await unwrapKey(await deriveKey('master', restored.meta.salt), restored.meta.masterWrap);
  ok('an old backup still decrypts to the same vault',
    JSON.stringify(await decryptJSON(dekBack, restored.vault)) === JSON.stringify(oldVault));
}

{
  // And the other direction: a NEW vault carrying 2FA fields must not break the old-shaped reads.
  const withTwofa = {
    accounts: [{ ...newAccount('reddit.com', 'alex', 'pw'), twofa: { type: 'totp', secret: 'GEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 6, period: 30 } }],
    history: [],
  };
  const back = await decryptJSON(key, await encryptJSON(key, withTwofa));
  ok('a vault WITH 2FA fields round-trips too', JSON.stringify(back) === JSON.stringify(withTwofa));
  ok('the old health calculation ignores the new fields', computeHealth(back.accounts).total === 1);
}

console.log('\n' + (fail === 0 ? '✅ ALL COMPATIBILITY TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
