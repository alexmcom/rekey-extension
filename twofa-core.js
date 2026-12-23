// twofa-core.js — pure logic for the second factor: TOTP codes, recovery codes, and the
// policy that decides which accounts Rekey is allowed to generate codes for. No chrome APIs
// here, so it runs in both the extension AND plain Node (which is how we unit-test it).
//
// THE DESIGN ARGUMENT, because it is not obvious and someone will want to change it later:
//
// Storing recovery codes ALREADY collapses the two factors. A recovery code is a 2FA bypass:
// whoever holds the vault has the password and can burn a code. So "we only store the backup
// codes, we're still two-factor" is not true, and refusing to also hold the TOTP seed buys
// less than it looks like it does.
//
// What the distinction DOES buy is noise. A recovery code is one-time and usually triggers a
// "recovery code used" email, and the remaining count visibly drops, so the user has a decent
// chance of noticing. A TOTP seed is silent and reusable forever. Same outcome, no receipt.
//
// So the split is by ACCOUNT VALUE, not by secret type:
//   • standard accounts  → Rekey holds the seed and generates codes. This is the whole point.
//   • critical accounts  → Rekey holds recovery codes but REFUSES the seed (see CRITICAL_SITES).
//     Primary email, banking, the domain registrar and the vault's own recovery path are the
//     accounts where a single vault compromise is unrecoverable, so the second factor stays
//     on a phone or a hardware key. The user can override per account, deliberately.
//
// Two rules the UI must not undo:
//   1. Seed material and recovery codes are reveal-on-request, never rendered by default.
//   2. Rekey NEVER autofills a generated code. Filling the password and the OTP into the same
//      page turns one phishing hit into a complete takeover with no friction at all. Show it,
//      let the user copy it.

// ---------------------------------------------------------------------------
// Base32 (RFC 4648, no padding needed on decode). Authenticator seeds are always base32.
// ---------------------------------------------------------------------------
const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(s) {
  const clean = String(s || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!clean) return new Uint8Array(0);
  let bits = 0, value = 0, i = 0;
  const out = new Uint8Array(Math.floor((clean.length * 5) / 8));
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('not valid base32: ' + ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out[i++] = (value >>> (bits - 8)) & 0xff; bits -= 8; }
  }
  return out.slice(0, i);
}

export function base32Encode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bits = 0, value = 0, out = '';
  for (const byte of b) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

// Is this string plausibly a base32 authenticator seed? Used to accept a hand-typed
// "manual entry" secret when the user cannot scan the QR.
export function looksLikeBase32Secret(s) {
  const clean = String(s || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  return clean.length >= 16 && /^[A-Z2-7]+$/.test(clean);
}

// ---------------------------------------------------------------------------
// otpauth:// parsing. This is what the QR code on a 2FA setup page actually encodes, so
// reading it off the page beats making the user point a phone camera at their own screen.
// Shape: otpauth://totp/Issuer:account@example.com?secret=BASE32&issuer=Issuer&algorithm=SHA1&digits=6&period=30
// ---------------------------------------------------------------------------
const ALGOS = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };

export function parseOtpauth(uri) {
  const raw = String(uri || '').trim();
  if (!/^otpauth:\/\//i.test(raw)) return null;
  let u;
  // The label often contains an unescaped ':' and spaces, which older URL parsers dislike,
  // so we normalise spaces before handing it over.
  try { u = new URL(raw.replace(/ /g, '%20')); } catch (_) { return null; }

  const type = String(u.host || '').toLowerCase();
  if (type !== 'totp' && type !== 'hotp') return null;

  const p = u.searchParams;
  const secretRaw = p.get('secret') || '';
  if (!secretRaw) return null;
  let secret;
  try { secret = String(secretRaw).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, ''); base32Decode(secret); }
  catch (_) { return null; }
  if (!secret) return null;

  // Label is "Issuer:account" or just "account". The issuer query param wins when both exist.
  const label = decodeURIComponent(String(u.pathname || '').replace(/^\//, ''));
  const colon = label.indexOf(':');
  const labelIssuer = colon > -1 ? label.slice(0, colon).trim() : '';
  const account = (colon > -1 ? label.slice(colon + 1) : label).trim();

  const algorithm = String(p.get('algorithm') || 'SHA1').toUpperCase();
  if (!ALGOS[algorithm]) return null;

  const digits = Number(p.get('digits') || 6);
  if (![6, 7, 8].includes(digits)) return null;

  const period = Number(p.get('period') || 30);
  if (!Number.isFinite(period) || period < 1 || period > 300) return null;

  return {
    type, secret, account,
    issuer: (p.get('issuer') || labelIssuer || '').trim(),
    algorithm, digits, period,
    counter: type === 'hotp' ? Number(p.get('counter') || 0) : null,
  };
}

// Rebuild the URI, so a user can move the seed to a phone authenticator later without
// being locked into Rekey. Exporting your own secrets is not a leak, it is the exit door.
export function buildOtpauth(cfg) {
  const issuer = cfg.issuer || '';
  const label = issuer ? `${encodeURIComponent(issuer)}:${encodeURIComponent(cfg.account || '')}`
    : encodeURIComponent(cfg.account || '');
  const q = new URLSearchParams({ secret: cfg.secret, algorithm: cfg.algorithm || 'SHA1', digits: String(cfg.digits || 6) });
  if (issuer) q.set('issuer', issuer);
  if ((cfg.type || 'totp') === 'hotp') q.set('counter', String(cfg.counter || 0));
  else q.set('period', String(cfg.period || 30));
  return `otpauth://${cfg.type || 'totp'}/${label}?${q.toString()}`;
}

// ---------------------------------------------------------------------------
// RFC 4226 (HOTP) + RFC 6238 (TOTP). Verified against the published test vectors.
// ---------------------------------------------------------------------------
async function hmac(algorithm, keyBytes, msgBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: ALGOS[algorithm] || 'SHA-1' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msgBytes));
}

function counterBytes(counter) {
  const b = new Uint8Array(8);
  let n = BigInt(counter);
  for (let i = 7; i >= 0; i--) { b[i] = Number(n & 0xffn); n >>= 8n; }
  return b;
}

export async function hotpCode(secretB32, counter, { digits = 6, algorithm = 'SHA1' } = {}) {
  const h = await hmac(algorithm, base32Decode(secretB32), counterBytes(counter));
  // Dynamic truncation: the low nibble of the last byte picks a 4-byte window.
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// The current code. `now` is milliseconds, injectable so the tests are not clock-dependent.
export async function totpCode(secretB32, { digits = 6, algorithm = 'SHA1', period = 30, now = Date.now() } = {}) {
  return hotpCode(secretB32, Math.floor(Math.floor(now / 1000) / period), { digits, algorithm });
}

// Seconds until the current code rolls over, for the countdown ring in the UI.
export function totpRemainingSeconds(period = 30, now = Date.now()) {
  const s = Math.floor(now / 1000);
  return period - (s % period);
}

// ---------------------------------------------------------------------------
// Recovery codes.
// ---------------------------------------------------------------------------

// Pull the codes out of a pasted or scraped block of text.
//
// The trick that makes this reliable: real recovery codes arrive as a BLOCK of tokens that all
// share one shape (same length, same hyphen positions), because a machine generated them.
// Surrounding prose does not. So we find the dominant shape among digit-bearing tokens and then
// take every token of that shape, which rescues the occasional all-letters code (GitHub's are
// hex, so "deadbeef-cafebabe" is a real possibility) without swallowing the page's English.
export function parseRecoveryCodes(text) {
  const tokens = String(text || '')
    .split(/[\s,;|]+/)
    .map((t) => t.replace(/^[•*\-–—]+/, '').replace(/[.,;:)\]]+$/, '').trim())
    .filter((t) => /^[A-Za-z0-9][A-Za-z0-9-]{4,31}$/.test(t));
  if (!tokens.length) return [];

  // Shape signature: length plus where the hyphens fall. "d6d98-3e583" → "11:5".
  const shapeOf = (t) => t.length + ':' + [...t].map((c, i) => (c === '-' ? i : -1)).filter((i) => i >= 0).join(',');

  const counts = new Map();
  for (const t of tokens) {
    if (!/\d/.test(t)) continue; // prose words rarely carry digits; letters-only joins later
    const s = shapeOf(t);
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  if (!counts.size) return [];

  let best = null, bestN = 0;
  for (const [shape, n] of counts) if (n > bestN) { best = shape; bestN = n; }
  // A single match is far more likely to be a stray order number than a code block.
  if (bestN < 2) return [];

  const out = [];
  const seen = new Set();
  for (const t of tokens) {
    if (shapeOf(t) !== best) continue;
    const k = normalizeRecoveryCode(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

// Match leniently: users retype these from a printout, with or without the hyphen, any case.
export function normalizeRecoveryCode(code) {
  return String(code || '').toLowerCase().replace(/[\s-]/g, '');
}

export function newRecoveryCodeSet(codes, { issuedAt = new Date().toISOString(), source = 'manual' } = {}) {
  const list = (Array.isArray(codes) ? codes : parseRecoveryCodes(codes)).filter(Boolean);
  return {
    issuedAt, source,
    codes: list.map((code) => ({ code, used: false, usedAt: null })),
  };
}

export function remainingRecoveryCodes(set) {
  if (!set || !Array.isArray(set.codes)) return 0;
  return set.codes.filter((c) => c && !c.used).length;
}

// Below this, the site should be visited and a fresh set generated. Chosen low deliberately:
// nagging at 8-of-16 trains people to dismiss the warning.
export const RECOVERY_LOW_WATERMARK = 3;

export function recoveryCodesLow(set) {
  if (!set || !Array.isArray(set.codes) || !set.codes.length) return false;
  return remainingRecoveryCodes(set) <= RECOVERY_LOW_WATERMARK;
}

// Mark one code as spent. Returns a NEW set (or the same object when nothing matched), in the
// same immutable style as core.js. One-time-use is the whole point: a code shown again after
// it has been burned is worse than no code at all, because the user trusts it.
export function consumeRecoveryCode(set, code) {
  if (!set || !Array.isArray(set.codes)) return set;
  const want = normalizeRecoveryCode(code);
  const idx = set.codes.findIndex((c) => c && !c.used && normalizeRecoveryCode(c.code) === want);
  if (idx === -1) return set;
  const codes = set.codes.slice();
  codes[idx] = { ...codes[idx], used: true, usedAt: new Date().toISOString() };
  return { ...set, codes };
}

// The user regenerated the set on the site. The old codes are dead the instant the new set
// is issued, so replacing wholesale (not merging) is the only correct behaviour.
export function replaceRecoveryCodeSet(_oldSet, codes, opts) {
  return newRecoveryCodeSet(codes, opts);
}

// ---------------------------------------------------------------------------
// Account tiering: where Rekey draws the line on holding a TOTP seed.
// ---------------------------------------------------------------------------

// Registrable domains where a vault compromise is unrecoverable, so the seed stays elsewhere.
// Grouped by why, because the next person to edit this will want to know the reasoning.
export const CRITICAL_SITES = new Set([
  // Primary email — the reset link for everything else lands here.
  'gmail.com', 'google.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'microsoft.com', 'yahoo.com', 'aol.com', 'proton.me', 'protonmail.com', 'tutanota.com',
  'fastmail.com', 'zoho.com', 'icloud.com', 'apple.com', 'me.com',
  // Domain, DNS and hosting — losing these loses the site itself.
  'cloudflare.com', 'namecheap.com', 'godaddy.com', 'gandi.net', 'hover.com', 'porkbun.com',
  'name.com', 'dynadot.com', 'netlify.com', 'vercel.com', 'digitalocean.com', 'linode.com',
  'aws.amazon.com', 'amazon.com', 'heroku.com',
  // Source control and package registries — a push is a supply-chain event.
  'github.com', 'gitlab.com', 'bitbucket.org', 'npmjs.com', 'pypi.org',
  // Money.
  'paypal.com', 'stripe.com', 'wise.com', 'revolut.com', 'venmo.com', 'cash.app',
  'chase.com', 'wellsfargo.com', 'bankofamerica.com', 'citi.com', 'capitalone.com',
  'americanexpress.com', 'discover.com', 'usbank.com', 'pnc.com', 'schwab.com',
  'fidelity.com', 'vanguard.com', 'robinhood.com', 'wealthsimple.com',
  'rbc.com', 'td.com', 'scotiabank.com', 'bmo.com', 'cibc.com', 'tangerine.ca', 'eqbank.ca',
  // Crypto — irreversible by design.
  'coinbase.com', 'kraken.com', 'binance.com', 'gemini.com', 'crypto.com', 'ledger.com',
  'trezor.io', 'blockchain.com', 'bitstamp.net',
  // Other password managers and the identity providers everything else federates to.
  '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'keepersecurity.com',
  'okta.com', 'auth0.com', 'onelogin.com', 'duo.com', 'authy.com',
  // Government and tax.
  'irs.gov', 'ssa.gov', 'canada.ca', 'gov.uk',
]);

// Word-level fallback for the long tail we cannot enumerate: regional banks and credit unions.
const CRITICAL_PATTERNS = [
  /(^|\.)bank(ing)?\./i, /(^|\.)[a-z-]*bank\.[a-z.]+$/i, /creditunion/i, /(^|\.)cu\.[a-z]{2,}$/i,
  /building-?society/i, /\bbanque\b/i, /\bcaisse\b/i,
];

// Strip to the registrable domain the same way core.js does, without importing it (this module
// stays dependency-free so it can be unit-tested and reasoned about on its own).
function baseDomain(site) {
  let h = String(site || '').trim().toLowerCase();
  h = h.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^www\./, '');
  return h;
}

// Match the domain itself or any subdomain of it (mail.google.com is still Google).
function matchesCriticalSite(host) {
  if (CRITICAL_SITES.has(host)) return true;
  for (const d of CRITICAL_SITES) if (host.endsWith('.' + d)) return true;
  return false;
}

export function classifyTier(site) {
  const host = baseDomain(site);
  if (!host) return 'standard';
  if (matchesCriticalSite(host)) return 'critical';
  if (CRITICAL_PATTERNS.some((re) => re.test(host))) return 'critical';
  return 'standard';
}

// The account's effective tier, honouring an explicit user override in either direction.
export function accountTier(account) {
  if (!account) return 'standard';
  if (account.twofaTier === 'critical' || account.twofaTier === 'standard') return account.twofaTier;
  return classifyTier(account.site);
}

// The one function the UI should ask before doing anything with a seed.
export function twofaPolicyFor(account) {
  const tier = accountTier(account);
  const overridden = !!account && (account.twofaTier === 'critical' || account.twofaTier === 'standard');
  if (tier === 'critical') {
    return {
      tier, overridden, canGenerate: false,
      reason: 'This is a high-value account, so Rekey keeps the recovery codes but not the code generator. Losing this account is not something a backup can undo, so the second factor should stay on your phone or a hardware key.',
    };
  }
  return { tier, overridden, canGenerate: true, reason: 'Rekey can generate codes for this account.' };
}

// ---------------------------------------------------------------------------
// Attaching secrets to an account record. Both are additive fields, so a vault written by an
// older build still opens and an account without them behaves exactly as it does today.
// ---------------------------------------------------------------------------

// Returns { ok, account, reason }. Refuses on a critical account unless the caller passes
// force:true, which the UI must only set from an explicit, worded user confirmation.
export function attachTotp(account, uriOrSecret, { force = false } = {}) {
  if (!account) return { ok: false, account, reason: 'No account.' };

  let cfg = parseOtpauth(uriOrSecret);
  if (!cfg && looksLikeBase32Secret(uriOrSecret)) {
    cfg = {
      type: 'totp', secret: String(uriOrSecret).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, ''),
      account: account.username || '', issuer: baseDomain(account.site), algorithm: 'SHA1', digits: 6, period: 30, counter: null,
    };
  }
  if (!cfg) return { ok: false, account, reason: 'That is not a valid authenticator setup code.' };

  const policy = twofaPolicyFor(account);
  if (!policy.canGenerate && !force) return { ok: false, account, reason: policy.reason, needsConfirm: true };

  const twofa = {
    type: cfg.type, secret: cfg.secret, algorithm: cfg.algorithm, digits: cfg.digits,
    period: cfg.period, counter: cfg.counter, issuer: cfg.issuer, label: cfg.account,
    addedAt: new Date().toISOString(),
  };
  return { ok: true, account: { ...account, twofa }, reason: '' };
}

export function detachTotp(account) {
  if (!account || !account.twofa) return account;
  const { twofa, ...rest } = account;
  return rest;
}

export function attachRecoveryCodes(account, codesOrText, opts) {
  if (!account) return { ok: false, account, reason: 'No account.' };
  const set = newRecoveryCodeSet(codesOrText, opts);
  if (!set.codes.length) return { ok: false, account, reason: 'No recovery codes found in that text.' };
  return { ok: true, account: { ...account, recoveryCodes: set }, reason: '' };
}

export function hasTwofa(account) { return !!(account && (account.twofa || (account.recoveryCodes && account.recoveryCodes.codes || []).length)); }

// Generate the live code for an account. Throws rather than returning a code when policy says
// no, so a UI bug cannot quietly turn a critical account into a generated one.
export async function codeForAccount(account, now = Date.now()) {
  if (!account || !account.twofa) return null;
  const policy = twofaPolicyFor(account);
  if (!policy.canGenerate && account.twofaTier !== 'standard') {
    throw new Error('Rekey does not generate codes for this account.');
  }
  const t = account.twofa;
  if (t.type === 'hotp') return hotpCode(t.secret, t.counter || 0, { digits: t.digits, algorithm: t.algorithm });
  return totpCode(t.secret, { digits: t.digits, algorithm: t.algorithm, period: t.period, now });
}

// What the vault row should say about this account's second factor, in one call.
export function twofaSummary(account, now = Date.now()) {
  const policy = twofaPolicyFor(account);
  const set = account && account.recoveryCodes;
  const remaining = remainingRecoveryCodes(set);
  return {
    tier: policy.tier,
    canGenerate: policy.canGenerate,
    hasSeed: !!(account && account.twofa),
    hasCodes: remaining > 0,
    remaining,
    total: set && Array.isArray(set.codes) ? set.codes.length : 0,
    low: recoveryCodesLow(set),
    secondsLeft: account && account.twofa && account.twofa.type !== 'hotp'
      ? totpRemainingSeconds(account.twofa.period || 30, now) : null,
  };
}

// ---------------------------------------------------------------------------
// Detecting a recovery-code page, so Rekey can offer to file the codes instead of making the
// user copy them somewhere. Deliberately conservative: an offer on the wrong page is noise, and
// noise is how a security prompt gets trained into a reflex click.
// ---------------------------------------------------------------------------
const RECOVERY_PAGE_RE = /(recovery|backup|one[\s-]?time)\s*codes?|save\s+your\s+codes|download\s+your\s+recovery/i;

export function looksLikeRecoveryCodePage(text) {
  const t = String(text || '');
  if (!RECOVERY_PAGE_RE.test(t)) return false;
  return parseRecoveryCodes(t).length >= 4;
}
