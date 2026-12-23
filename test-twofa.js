// Unit test for twofa-core.js — run with: node test-twofa.js
//
// The TOTP and HOTP sections check against the test vectors published IN the RFCs (4226
// Appendix D, 6238 Appendix B). That matters more than usual here: a code generator that is
// subtly wrong still produces six plausible digits, and the only way you find out is a user
// locked out of their account. Home-grown assertions would not have caught it.

import {
  base32Decode, base32Encode, looksLikeBase32Secret, parseOtpauth, buildOtpauth,
  hotpCode, totpCode, totpRemainingSeconds,
  parseRecoveryCodes, normalizeRecoveryCode, newRecoveryCodeSet, remainingRecoveryCodes,
  recoveryCodesLow, consumeRecoveryCode, replaceRecoveryCodeSet, RECOVERY_LOW_WATERMARK,
  classifyTier, accountTier, twofaPolicyFor, attachTotp, detachTotp, attachRecoveryCodes,
  hasTwofa, codeForAccount, twofaSummary, looksLikeRecoveryCodePage, CRITICAL_SITES,
} from './twofa-core.js';
import { newAccount } from './core.js';

let pass = 0, fail = 0;
const ok = (label, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); cond ? pass++ : fail++; };

const ascii = (s) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));

// ---------------------------------------------------------------------------
// 1. Base32
// ---------------------------------------------------------------------------
ok('base32 round-trips', base32Encode(ascii('12345678901234567890')) === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
ok('base32 decodes back to the same bytes',
  [...base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')].join(',') === [...ascii('12345678901234567890')].join(','));
ok('base32 tolerates spaces, hyphens, lowercase and padding',
  base32Encode(base32Decode('gezd gnbv-gy3tqojq====')) === base32Encode(base32Decode('GEZDGNBVGY3TQOJQ')));
{
  let threw = false;
  try { base32Decode('NOT-BASE32-!!!'); } catch (_) { threw = true; }
  ok('base32 rejects invalid characters', threw);
}
ok('a real seed looks like base32', looksLikeBase32Secret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'));
ok('a short string does not look like a seed', !looksLikeBase32Secret('ABC123'));
ok('a hex string with 0/1/8/9 is not mistaken for base32', !looksLikeBase32Secret('d6d983e5835d8e18e80f1189'));

// ---------------------------------------------------------------------------
// 2. otpauth:// parsing
// ---------------------------------------------------------------------------
{
  const uri = 'otpauth://totp/GitHub:alex%40example.com?secret=GEZDGNBVGY3TQOJQ&issuer=GitHub&algorithm=SHA1&digits=6&period=30';
  const c = parseOtpauth(uri);
  ok('parses a standard otpauth URI', !!c && c.type === 'totp' && c.secret === 'GEZDGNBVGY3TQOJQ');
  ok('reads issuer, account, digits and period', c.issuer === 'GitHub' && c.account === 'alex@example.com' && c.digits === 6 && c.period === 30);
}
{
  const c = parseOtpauth('otpauth://totp/Example%20Site:me@x.com?secret=GEZDGNBVGY3TQOJQ');
  ok('defaults to SHA1 / 6 digits / 30s when unspecified', c.algorithm === 'SHA1' && c.digits === 6 && c.period === 30);
  ok('falls back to the label issuer when there is no issuer param', c.issuer === 'Example Site');
}
{
  const c = parseOtpauth('otpauth://hotp/Bank:me@x.com?secret=GEZDGNBVGY3TQOJQ&counter=7');
  ok('parses an hotp URI with its counter', c && c.type === 'hotp' && c.counter === 7);
}
ok('rejects a non-otpauth URI', parseOtpauth('https://example.com/?secret=GEZDGNBVGY3TQOJQ') === null);
ok('rejects an otpauth URI with no secret', parseOtpauth('otpauth://totp/X?issuer=X') === null);
ok('rejects an otpauth URI whose secret is not base32', parseOtpauth('otpauth://totp/X?secret=!!!!!!!!') === null);
ok('rejects an unsupported algorithm', parseOtpauth('otpauth://totp/X?secret=GEZDGNBVGY3TQOJQ&algorithm=MD5') === null);
ok('rejects a nonsense digit count', parseOtpauth('otpauth://totp/X?secret=GEZDGNBVGY3TQOJQ&digits=99') === null);
{
  const orig = 'otpauth://totp/GitHub:alex@example.com?secret=GEZDGNBVGY3TQOJQ&issuer=GitHub&algorithm=SHA1&digits=6&period=30';
  const rebuilt = parseOtpauth(buildOtpauth(parseOtpauth(orig)));
  ok('a parsed URI rebuilds to an equivalent URI (the exit door works)',
    rebuilt.secret === 'GEZDGNBVGY3TQOJQ' && rebuilt.issuer === 'GitHub' && rebuilt.account === 'alex@example.com');
}

// ---------------------------------------------------------------------------
// 3. HOTP — RFC 4226 Appendix D test vectors
// ---------------------------------------------------------------------------
{
  const secret = base32Encode(ascii('12345678901234567890'));
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  let allOk = true;
  for (let i = 0; i < expected.length; i++) {
    const got = await hotpCode(secret, i, { digits: 6, algorithm: 'SHA1' });
    if (got !== expected[i]) { allOk = false; console.log(`   counter ${i}: expected ${expected[i]}, got ${got}`); }
  }
  ok('HOTP matches all 10 RFC 4226 test vectors', allOk);
}

// ---------------------------------------------------------------------------
// 4. TOTP — RFC 6238 Appendix B test vectors, all three hash algorithms
// ---------------------------------------------------------------------------
{
  const seeds = {
    SHA1: base32Encode(ascii('12345678901234567890')),
    SHA256: base32Encode(ascii('12345678901234567890123456789012')),
    SHA512: base32Encode(ascii('1234567890123456789012345678901234567890123456789012345678901234')),
  };
  const vectors = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [algIdx, alg] of ['SHA1', 'SHA256', 'SHA512'].entries()) {
    let allOk = true;
    for (const row of vectors) {
      const t = row[0], want = row[algIdx + 1];
      const got = await totpCode(seeds[alg], { digits: 8, algorithm: alg, period: 30, now: t * 1000 });
      if (got !== want) { allOk = false; console.log(`   ${alg} T=${t}: expected ${want}, got ${got}`); }
    }
    ok(`TOTP matches all 6 RFC 6238 test vectors (${alg})`, allOk);
  }
}
{
  const secret = base32Encode(ascii('12345678901234567890'));
  const a = await totpCode(secret, { now: 1700000000000 });
  const b = await totpCode(secret, { now: 1700000000000 + 5000 });
  const c = await totpCode(secret, { now: 1700000000000 + 60000 });
  ok('the code is stable within its window', a === b);
  ok('the code changes in a later window', a !== c);
  ok('a default code is 6 digits', /^\d{6}$/.test(a));
}
ok('countdown is correct at the start of a window', totpRemainingSeconds(30, 1700000000000) === 30 - (1700000000 % 30));
ok('countdown never exceeds the period', [0, 7, 15, 29, 30].every((s) => totpRemainingSeconds(30, s * 1000) <= 30));
ok('countdown is never zero or negative', [0, 7, 15, 29, 30].every((s) => totpRemainingSeconds(30, s * 1000) > 0));

// ---------------------------------------------------------------------------
// 5. Recovery-code parsing — against the real GitHub screen this was built from
// ---------------------------------------------------------------------------
const GITHUB_PAGE = `
Download your recovery codes
You can use recovery codes as a second factor to authenticate in case you lose access to your
device. We recommend saving them with a secure password manager such as 1Password, Authy, or Keeper.
Keep your recovery codes in a safe spot
If you lose your device and don't have the recovery codes, you will lose access to your account.
  d6d98-3e583    102a1-e120f
  5d8e1-8e80f    f28d6-cde21
  b89a4-a6faf    0986e-9dd07
  45a9e-8dee1    dea1f-b400d
  b15a9-c40ee    73a67-a41a6
  f1c83-750a3    1bc3d-627d6
  07876-538ac    07a7a-9b1e0
  12980-b5479    3821a-bb89f
Download   Cancel   I have saved my recovery codes
`;
{
  const codes = parseRecoveryCodes(GITHUB_PAGE);
  ok('pulls all 16 codes off a real GitHub recovery screen', codes.length === 16);
  ok('keeps the codes exactly as displayed', codes[0] === 'd6d98-3e583' && codes[15] === '3821a-bb89f');
  ok('does not swallow the surrounding prose', !codes.some((c) => /recovery|password|account|Download/i.test(c)));
  ok('detects the page as a recovery-code page', looksLikeRecoveryCodePage(GITHUB_PAGE));
}
{
  // Codes with no hyphen and mixed case, the other common shape.
  const codes = parseRecoveryCodes('Your backup codes:\n7h3k9q2m\n4b8n1p6r\nz5w7t2y9\nq1a3s5d7');
  ok('handles unhyphenated 8-character codes', codes.length === 4 && codes[0] === '7h3k9q2m');
}
ok('a page with no codes yields nothing', parseRecoveryCodes('Welcome back. Please enter your password to continue.').length === 0);
ok('a lone order number is not treated as a code block', parseRecoveryCodes('Order 4829-11 confirmed. Thank you for shopping.').length === 0);
ok('ordinary prose is not a recovery-code page', !looksLikeRecoveryCodePage('Here are some recovery codes for you.'));
ok('normalisation ignores case, spaces and hyphens', normalizeRecoveryCode('D6D98-3E583') === normalizeRecoveryCode('d6d98 3e583'));

// ---------------------------------------------------------------------------
// 6. Recovery-code set: one-time-use semantics
// ---------------------------------------------------------------------------
{
  let set = newRecoveryCodeSet(GITHUB_PAGE, { source: 'github.com' });
  ok('a new set holds 16 unused codes', set.codes.length === 16 && remainingRecoveryCodes(set) === 16);
  ok('a fresh set is not low', !recoveryCodesLow(set));

  const before = set;
  set = consumeRecoveryCode(set, 'D6D98 3E583'); // retyped from a printout, wrong case, no hyphen
  ok('consuming a code matches leniently', remainingRecoveryCodes(set) === 15);
  ok('consuming does not mutate the original set (immutable, like core.js)', remainingRecoveryCodes(before) === 16);
  ok('the consumed code is marked used with a timestamp', set.codes[0].used === true && !!set.codes[0].usedAt);

  const again = consumeRecoveryCode(set, 'd6d98-3e583');
  ok('a spent code cannot be spent twice', remainingRecoveryCodes(again) === 15);
  ok('an unknown code changes nothing', consumeRecoveryCode(set, 'ffffff-fffff') === set);

  // Burn down to the watermark.
  let low = set;
  for (const c of low.codes.filter((c) => !c.used).slice(0, 15 - RECOVERY_LOW_WATERMARK)) low = consumeRecoveryCode(low, c.code);
  ok('warns once the remaining count hits the watermark', recoveryCodesLow(low) && remainingRecoveryCodes(low) === RECOVERY_LOW_WATERMARK);

  const fresh = replaceRecoveryCodeSet(low, ['aaaa-1111', 'bbbb-2222', 'cccc-3333', 'dddd-4444']);
  ok('regenerating replaces the old set wholesale (old codes are dead)', fresh.codes.length === 4 && remainingRecoveryCodes(fresh) === 4);
  ok('the replaced set no longer contains any old code', !fresh.codes.some((c) => c.code === 'd6d98-3e583'));
}

// ---------------------------------------------------------------------------
// 7. Tiering and policy
// ---------------------------------------------------------------------------
ok('primary email is critical', classifyTier('gmail.com') === 'critical');
ok('a bank is critical', classifyTier('chase.com') === 'critical');
ok('the domain registrar is critical', classifyTier('namecheap.com') === 'critical');
ok('source control is critical', classifyTier('github.com') === 'critical');
ok('another password manager is critical', classifyTier('1password.com') === 'critical');
ok('a subdomain of a critical site is critical', classifyTier('mail.google.com') === 'critical');
ok('a URL, not just a host, classifies correctly', classifyTier('https://github.com/settings/security') === 'critical');
ok('www is ignored', classifyTier('www.paypal.com') === 'critical');
ok('an unknown regional bank is caught by the word pattern', classifyTier('firstcitizensbank.com') === 'critical');
ok('a credit union is caught by the word pattern', classifyTier('navyfederalcreditunion.org') === 'critical');
ok('an ordinary site is standard', classifyTier('reddit.com') === 'standard');
ok('a dev tool is standard', classifyTier('figma.com') === 'standard');
ok('a lookalike domain does NOT inherit the critical tier', classifyTier('github.com.evil.tld') === 'standard');
ok('an empty site is standard, not a crash', classifyTier('') === 'standard');
ok('the critical list is a real list, not a stub', CRITICAL_SITES.size > 50);

{
  const reddit = newAccount('reddit.com', 'alex', 'pw');
  const gmail = newAccount('gmail.com', 'alex', 'pw');
  ok('policy allows generation on a standard account', twofaPolicyFor(reddit).canGenerate === true);
  ok('policy refuses generation on a critical account', twofaPolicyFor(gmail).canGenerate === false);
  ok('the refusal explains itself in plain language', /high-value account/.test(twofaPolicyFor(gmail).reason));
  ok('an explicit override is honoured', accountTier({ ...gmail, twofaTier: 'standard' }) === 'standard');
  ok('an override is reported as such', twofaPolicyFor({ ...gmail, twofaTier: 'standard' }).overridden === true);
  ok('a user can also promote a standard account to critical', twofaPolicyFor({ ...reddit, twofaTier: 'critical' }).canGenerate === false);
}

// ---------------------------------------------------------------------------
// 8. Attaching secrets to an account
// ---------------------------------------------------------------------------
const URI = 'otpauth://totp/Reddit:alex?secret=GEZDGNBVGY3TQOJQ&issuer=Reddit';
{
  const acct = newAccount('reddit.com', 'alex', 'pw');
  const r = attachTotp(acct, URI);
  ok('attaches a seed to a standard account', r.ok && r.account.twofa.secret === 'GEZDGNBVGY3TQOJQ');
  ok('attaching does not mutate the original account', acct.twofa === undefined);
  ok('an account with a seed reports having 2FA', hasTwofa(r.account));
  ok('detaching removes the seed entirely', detachTotp(r.account).twofa === undefined);

  const manual = attachTotp(acct, 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq');
  ok('accepts a hand-typed manual-entry secret', manual.ok && manual.account.twofa.secret === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  ok('rejects gibberish', attachTotp(acct, 'hello there').ok === false);
}
{
  const gmail = newAccount('gmail.com', 'alex', 'pw');
  const refused = attachTotp(gmail, 'otpauth://totp/Google:alex?secret=GEZDGNBVGY3TQOJQ');
  ok('REFUSES to store a seed for a critical account', refused.ok === false && !refused.account.twofa);
  ok('the refusal asks for confirmation rather than failing silently', refused.needsConfirm === true);
  const forced = attachTotp(gmail, 'otpauth://totp/Google:alex?secret=GEZDGNBVGY3TQOJQ', { force: true });
  ok('an explicit force still works (the user is allowed to decide)', forced.ok === true);
}
{
  const acct = newAccount('reddit.com', 'alex', 'pw');
  const r = attachRecoveryCodes(acct, GITHUB_PAGE);
  ok('attaches parsed recovery codes', r.ok && r.account.recoveryCodes.codes.length === 16);
  ok('an account with only codes still reports having 2FA', hasTwofa(r.account));
  ok('refuses text containing no codes', attachRecoveryCodes(acct, 'nothing here').ok === false);
}

// ---------------------------------------------------------------------------
// 9. Generating for an account, and the summary the UI renders
// ---------------------------------------------------------------------------
{
  const acct = attachTotp(newAccount('reddit.com', 'alex', 'pw'), URI).account;
  const code = await codeForAccount(acct, 1700000000000);
  ok('generates a 6-digit code for a standard account', /^\d{6}$/.test(code));
  ok('the code matches a direct TOTP call', code === await totpCode('GEZDGNBVGY3TQOJQ', { now: 1700000000000 }));
  ok('an account with no seed yields no code', await codeForAccount(newAccount('x.com', 'a', 'p')) === null);

  // A seed force-attached to a critical account, then the override removed: generation must stop.
  const gmail = attachTotp(newAccount('gmail.com', 'alex', 'pw'), URI, { force: true }).account;
  let threw = false;
  try { await codeForAccount(gmail, 1700000000000); } catch (_) { threw = true; }
  ok('THROWS rather than generating for a critical account (a UI bug cannot leak a code)', threw);

  const s = twofaSummary(attachRecoveryCodes(acct, GITHUB_PAGE).account, 1700000000000);
  ok('summary reports tier, seed, codes and countdown',
    s.tier === 'standard' && s.hasSeed && s.remaining === 16 && s.total === 16 && s.secondsLeft > 0 && s.secondsLeft <= 30);
  ok('summary of a bare account is all-zero, not a crash',
    twofaSummary(newAccount('x.com', 'a', 'p')).remaining === 0);
  ok('summary of null does not crash', twofaSummary(null).remaining === 0);
}

// ---------------------------------------------------------------------------
// 10. Leak checks
// ---------------------------------------------------------------------------
{
  const acct = attachTotp(newAccount('reddit.com', 'alex', 'pw'), URI).account;
  const withCodes = attachRecoveryCodes(acct, GITHUB_PAGE).account;
  const summary = twofaSummary(withCodes);
  ok('the summary never carries the seed', !JSON.stringify(summary).includes('GEZDGNBVGY3TQOJQ'));
  ok('the summary never carries a recovery code', !JSON.stringify(summary).includes('d6d98'));
  const policy = twofaPolicyFor(withCodes);
  ok('the policy object never carries the seed', !JSON.stringify(policy).includes('GEZDGNBVGY3TQOJQ'));
}

console.log('\n' + (fail === 0 ? '✅ ALL 2FA TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
