// Rekey service worker (module).
// Buffers passively-captured logins from the content script and, because the session
// key IS the vault key this session, can also save a captured login straight into the
// vault when the user clicks "Save login" on the on-page prompt (no popup needed).
// Captures are ENCRYPTED with the session key before being held in session storage, so
// no plaintext password is ever written to disk. If the vault is locked, captures drop.
import { importKeyB64, encryptJSON, decryptJSON, newAccount, commitRotation, isSampleAccount, reconcileCapturedLogin, markSuspect, adoptWorkingSecret, undoAdoptedSecret, isOfferable, fillOffer, pickFillAccount, markReceiptVerified, accountMatchesHost, withPast, linkLoginHost, linkCandidate, planPasswordChange } from './core.js';
import { hostMatchesSite, manualChangeForSite } from './recipes.js';
import { installLabStore } from './lab-store.js';
import { ruleFor, parseRule, makePassword } from './passwords.js';
import { remember, loginsFor } from './vault-model.js';
import { codeForAccount, twofaPolicyFor, twofaSummary } from './twofa-core.js';
import { syncApi, mergeVaults, vaultChanged, stampChanges } from './sync.js';
installLabStore(); // Lab Recorder storage (off unless switched on in lab.html)

chrome.runtime.onInstalled.addListener(() => { console.log('Rekey dev preview installed.'); sessionKey().then((sk) => setLockBadge(!sk)); });

const local = {
  get: (k) => new Promise((r) => chrome.storage.local.get(k, (o) => r(o[k]))),
  set: (k, v) => new Promise((r) => chrome.storage.local.set({ [k]: v }, r)),
};
const sessGet = (k) => new Promise((r) => chrome.storage.session.get(k, (o) => r(o[k])));
const sessSet = (k, v) => new Promise((r) => chrome.storage.session.set({ [k]: v }, r));

// Lock badge on the toolbar icon: a 🔒 whenever the vault is locked, cleared when unlocked.
// A passive, always-visible reminder so people notice they need to unlock before autofill -
// the popup sets it on unlock/lock; the background sets it here on AUTO-lock.
function setLockBadge(locked) {
  try {
    chrome.action.setBadgeText({ text: locked ? '🔒' : '' });
    if (locked) chrome.action.setBadgeBackgroundColor({ color: '#db2777' });
  } catch (_) { /* action API unavailable */ }
}

// The cached vault key, but ONLY if the auto-lock window hasn't lapsed. The popup checks
// this on open; the background must check it too, or autofill/capture/rotation would keep
// serving secrets after the vault should have locked (while the popup stayed closed).
// Time-since-last-popup-unlock; background reads never refresh the clock.
async function sessionKey() {
  const sk = await sessGet('sk');
  if (!sk) return null;
  const unlockedAt = await sessGet('unlockedAt');
  const mins = (await local.get('lockAfterMin')) ?? 30;
  if (mins > 0 && unlockedAt && (Date.now() - unlockedAt) > mins * 60000) {
    await chrome.storage.session.remove('sk'); // lock it
    setLockBadge(true);                          // show the lock on the icon after auto-lock
    return null;
  }
  return sk;
}

// Refresh the idle clock on GENUINE user activity, a successful sign-in we captured, or an
// explicit "Generate & fill", so an actively-used vault doesn't auto-lock out from under the
// user mid-session (the F10 complaint: it locked too eagerly, so people ended up signed in
// while locked and nothing got captured). Passive page-load reads (status/lookup) deliberately
// do NOT call this. Never un-expires a vault that's already locked.
async function touchSession() {
  const sk = await sessGet('sk');
  if (!sk) return;
  await sessSet('unlockedAt', Date.now());
}

// ---- 0.1.36: change trail -------------------------------------------------------------------
// A short log of every password-change decision (no passwords, lengths only), exported with the
// Lab Recorder file, so a live failure shows WHAT Rekey decided instead of us guessing (Alex,
// 2 Dec 2026: six fixes in a row passed the lab and failed in his Chrome).
async function trail(kind, data) {
  try {
    const cur = (await local.get('changeTrail')) || [];
    cur.push({ at: new Date().toISOString(), kind, ...(data || {}) });
    while (cur.length > 300) cur.shift();
    await local.set('changeTrail', cur);
  } catch (_) {}
}
// Vault writes from the background run one at a time. A sign-in being confirmed and a password
// change being saved used to read the vault at the same moment, and whichever wrote last won.
// 0.1.48: every write marks the logins it changed, so sync knows this copy is the newer one.
async function putVault(key, vault) {
  try { const blob = await local.get('vault'); if (blob) stampChanges((await decryptJSON(key, blob)).accounts, vault); } catch (_) {}
  await local.set('vault', await encryptJSON(key, vault));
}
let vaultQ = Promise.resolve();
function serial(fn) { const p = vaultQ.then(fn, fn); vaultQ = p.then(() => {}, () => {}); return p; }
const SERIAL_TYPES = new Set(['rekey_password_changed', 'rekey_change_settle', 'rekey_change_tentative', 'rekey_confirm_recent',
  'rekey_capture', 'rekey_save_signup', 'rekey_manual_submitted', 'rekey_save_capture', 'rekey_forget_recent', 'rekey_undo_heal',
  'rekey_remember', 'rekey_fill_new', 'rekey_filled_saved', 'rekey_fill_previous', 'rekey_heal_seen', 'rekey_link_host', 'rekey_arm_save']);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && SERIAL_TYPES.has(msg.type) && !msg.__serial) {
    serial(() => new Promise((done) => {
      let answered = false;
      const reply = (r) => { if (answered) return; answered = true; try { sendResponse(r); } catch (_) {} done(); };
      const sync = handleMessage({ ...msg, __serial: true }, sender, reply);
      if (sync !== true) reply(undefined);
      setTimeout(() => reply({ ok: false, timeout: true }), 20000);
    }));
    return true;
  }
  return handleMessage(msg, sender, sendResponse);
});
function handleMessage(msg, _sender, sendResponse) {
  if (!msg) return undefined;

  // Popup's "Sync now".
  if (msg.type === 'rekey_sync_now') {
    if (_sender && _sender.tab && !String(_sender.url || '').startsWith(chrome.runtime.getURL(''))) return undefined; // extension pages only
    syncVault(true).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false, error: 'Sync failed. Try again.' }));
    return true;
  }

  // Lightweight lock-state check (no vault touched), lets the content script proactively
  // prompt "unlock first" on a page where Rekey could help, before the user tries an action.
  if (msg.type === 'rekey_status') {
    sessionKey().then((sk) => sendResponse({ unlocked: !!sk })).catch(() => sendResponse({ unlocked: false }));
    return true;
  }

  if (msg.type === 'rekey_capture' && msg.password) {
    // Buffer if unlocked, and tell the content script whether to show the prompt.
    bufferCapture(msg).then((r) => sendResponse(r));
    return true; // async response
  }

  if (msg.type === 'rekey_save_capture' && msg.password) {
    saveCapture(msg).then((ok) => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'rekey_forget_capture') {
    forgetCapture(msg).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'rekey_forget_recent') {
    // A page loaded showing a login error → drop any buffered capture, AND if we recently
    // autofilled a SAVED password for this host, flag that stored password 'suspect' (F1).
    // Returns { suspected: {site, username} } when a saved password was just flagged, so the page
    // can say so on the spot instead of staying silent (29 Sep 2026).
    // 0.1.46: msg.bounce = the page only shows a login form again, with no error text. That alone
    // is not a rejection unless a sign-in was actually SUBMITTED after the fill (a reload, or a link
    // to another sign-in page, right after "Fill only" flagged a good password as rejected).
    forgetRecent(msg.host)
      .then(() => markSuspectIfRecentlyFilled(msg.host, { needSubmit: !!msg.bounce }))
      .then((suspected) => sendResponse({ ok: true, suspected: suspected || null })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // The content script just autofilled a SAVED login. Remember it (host + username + time) so
  // that if a sign-in error shows up right after, we know which stored password to suspect.
  // A sign-in was just submitted on this host (the site's own submit, Enter, or Rekey's button press).
  if (msg.type === 'rekey_login_submitted' && msg.host) {
    noteLoginSubmitted(msg.host).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'rekey_filled_saved' && msg.host) {
    noteFilledSaved(msg.host, msg.username).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // A page loaded with NO login error → confirm recently buffered captures (auto-save armed
  // sites, heal suspect/pending accounts) even when the login succeeded via a redirect.
  if (msg.type === 'rekey_confirm_recent') {
    // A clean page on this host means the login we filled went through: that fill is proven
    // good, so a later bounce to the sign-in page (logging out, say) must not blame it.
    clearFilledSaved(msg.host)
      .then(() => confirmRecentCaptures())
      .then(async (healed) => healed || takePendingHeal(msg.host))
      .then((healed) => sendResponse({ ok: true, healed: healed || null })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // The page that showed "Rekey updated your saved password" is still on screen, so the
  // next page must not show it again.
  if (msg.type === 'rekey_heal_seen') {
    sessSet('pendingHeal', null).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Undo the automatic "adopt the password that just worked" update (on-page card button).
  if (msg.type === 'rekey_undo_heal' && msg.host) {
    undoHeal(msg.host, msg.username).then((ok) => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Autofill: return the saved login for this host so the content script can fill it.
  // 0.1.28: the saved password was just rejected, but the one from BEFORE an unconfirmed change is
  // still in the vault. Hand it over so the rejected card can offer it (no more dead end).
  if (msg.type === 'rekey_fill_previous') {
    previousFor(msg.host).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'rekey_lookup') {
    lookupLogin(msg.host, msg.referrer, msg.accountId).then((r) => sendResponse(r)).catch(() => sendResponse({ found: false }));
    return true;
  }

  // Autofill on a reset/create page: generate a strong password. Saves immediately only for
  // an EXISTING account (a real reset); for a new site it returns saved:false and the content
  // script commits via rekey_save_signup after the signup is actually submitted.
  if (msg.type === 'rekey_fill_new') {
    fillNew(msg.host, msg).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, message: 'Rekey hit an error making a password here (' + String((e && e.message) || e).slice(0, 80) + '). Open Rekey and use Copy new password instead.' }));
    return true;
  }

  // 0.1.20: a change the user started from the Rekey popup ("Open the change-password page +
  // copy a new password"). The page asks whether one is waiting, fills THAT password, and tells
  // us when the page's own Save is clicked, so the vault ends up holding what the site holds.
  if (msg.type === 'rekey_pending_manual') {
    pendingManualFor(msg.host).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'rekey_manual_submitted' && msg.password) {
    commitPendingManual(msg.host, msg.password).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // A strong password for a CHANGE form, with no vault write. The change hasn't happened yet:
  // storing it now is exactly how a rejected change leaves you locked out. The content script
  // watches the form and commits via rekey_password_changed once the site accepts it.
  if (msg.type === 'rekey_generate_password') {
    sessionKey().then((sk) => {
      if (!sk) { sendResponse({ ok: false, locked: true }); return; }
      touchSession().catch(() => {}); // explicit user action → keep the vault awake (F10)
      const password = sitePassword(msg.host, msg);
      sendResponse({ ok: true, password });
      serial(() => rememberMade(password)); // 0.1.49: findable even if the page never saves it
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // A password change on the site's own change form actually went through. This is the path
  // that did not exist: capture ignores change forms (their boxes are not a login) and
  // generate-&-fill refuses to run on one (it must never touch the current-password box), so a
  // password you changed yourself was never recorded and the vault silently went stale.
  if (msg.type === 'rekey_password_changed' && msg.password) {
    applyPasswordChange(msg).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // A change form that submits with a FULL RELOAD (Codeberg, Hacker News, PythonAnywhere). The
  // leaving page can't see the site's answer, so it parks the change here (encrypted, session
  // storage only) and the page that loads next decides with rekey_change_settle. Until 0.1.12 the
  // leaving page wrote the vault on the way out, accepted or not, and said nothing.
  if (msg.type === 'rekey_change_tentative' && msg.password) {
    parkChange(msg).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'rekey_change_waiting') {
    takeParkedChange(msg.host, false).then((p) => sendResponse({ waiting: !!p, t: p ? (p.t || 0) : 0 })).catch(() => sendResponse({ waiting: false }));
    return true;
  }
  if (msg.type === 'rekey_change_settle') {
    settleParkedChange(msg.host, msg.verdict).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // 0.1.49: the login code for this page's own login, to show on the page with a Copy button. Only
  // for a login that belongs to this address, and never for one Rekey keeps codes off for.
  if (msg.type === 'rekey_code' && msg.host) {
    codeFor(msg.host, msg.accountId).then((r) => sendResponse(r)).catch(() => sendResponse({ ok: false }));
    return true;
  }
  // 0.1.49: "Never ask on this site". Kept outside the vault because the "unlock first" card has to
  // obey it while the vault is locked. It holds site names only.
  if (msg.type === 'rekey_quiet' && msg.host) {
    local.get('quietHosts').then((l) => local.set('quietHosts', [...new Set([...(l || []), bareHost(msg.host)])])).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'rekey_open') { chrome.action.openPopup().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false })); return true; }
  if (msg.type === 'rekey_clip' && fromUs(_sender)) { watchClipboard(msg.hash).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false })); return true; }

  // Commit a signup ONLY after the form was submitted and went through (no phantom accounts).
  if (msg.type === 'rekey_save_signup' && msg.password) {
    saveSignup(msg).then((r) => sendResponse(r && typeof r === 'object' ? r : { ok: !!r })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Proactive save: the user accepted the "save this site?" nudge on a login page. Arm the
  // host so the NEXT successful login here is saved automatically (never a failed one).
  if (msg.type === 'rekey_arm_save' && msg.host) {
    armSave(msg.host).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // The user confirmed that this host is a sign-in page for an existing account (cross-domain
  // auth link). Remember it on that account so it fills/matches here from now on.
  if (msg.type === 'rekey_link_host' && msg.host && msg.accountId) {
    linkHost(msg.host, msg.accountId).then((ok) => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  return undefined;
}

// Remember a user-confirmed extra login host on an account (cross-domain auth linking).
async function linkHost(rawHost, accountId) {
  const sk = await sessionKey();
  if (!sk) return false;
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return false;
  const vault = await decryptJSON(key, blob);
  const idx = vault.accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) return false;
  vault.accounts[idx] = linkLoginHost(vault.accounts[idx], (rawHost || '').replace(/^www\./, ''));
  await putVault(key, vault);
  return true;
}

async function armSave(rawHost) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  const cur = (await sessGet('armedSaves')) || [];
  if (!cur.includes(host)) cur.push(host);
  await sessSet('armedSaves', cur);
}

// Remember a freshly generated signup password (encrypted, session-scoped) so the follow-up
// login/reset page for the SAME site can autofill it. Many signups redirect you to a separate
// login screen where you'd otherwise have no way to retrieve the password you just generated,
// which dead-ends the whole flow. No plaintext at rest (encrypted with the session key), and no
// explicit cleanup needed: once the account is actually saved, lookupLogin returns the saved
// account first, and any leftover pending entry expires (30 min) and is never surfaced again.
async function stashPendingSignup(key, rawHost, password) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (!host || !password) return;
  let arr = [];
  try { const b = await sessGet('pendingSignups'); if (b) arr = await decryptJSON(key, b); } catch (_) { arr = []; }
  arr = (Array.isArray(arr) ? arr : []).filter((p) => p && p.host !== host); // freshest wins per host
  arr.push({ host, password, ts: Date.now() });
  while (arr.length > 10) arr.shift();
  await sessSet('pendingSignups', await encryptJSON(key, arr));
}

// Only accounts with a real, fillable password for a domain that matches the page -
// never SSO/passkey, and never a different site (anti-phishing).
function fillableAccount(a, host) {
  const t = a.authType;
  if (t === 'sso' || t === 'passkey') return false;
  if (!a.secret) return false;
  if (isSampleAccount(a)) return false; // never autofill the demo placeholder onto a real site
  // Matches the account's own domain OR any user-confirmed cross-domain login host. With no
  // loginHosts (every existing account), this is identical to the old hostMatchesSite check.
  return accountMatchesHost(a, host, hostMatchesSite);
}

async function lookupLogin(rawHost, referrer, accountId) {
  const sk = await sessionKey();
  if (!sk) return { found: false, unlocked: false }; // locked
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return { found: false, unlocked: true };
  const vault = await decryptJSON(key, blob);
  const host = rawHost || '';
  // A 'suspect' saved password (one the site just rejected after we filled it) is held back:
  // we don't re-offer a known-bad password. The account still exists, so we fall through to the
  // "save this login" offer, letting the user's correct password get captured on next success.
  const cands = vault.accounts.filter((a) => fillableAccount(a, host) && isOfferable(a));
  // 0.1.49: more than one login for this site. The best guess still comes first, and the page can ask
  // for another by id. Only the names go along, never the other passwords.
  const people = loginsFor(cands, () => true, (l) => (pickFillAccount(l) || {}).acct);
  const asked = accountId && cands.find((a) => a.id === accountId);
  const pick = asked ? { acct: asked, username: asked.username || '' } : pickFillAccount(cands);
  const acct = pick && pick.acct;
  if (acct) {
    trail('lookup', { host: String(host).replace(/^www\./, ''), site: acct.site, len: String(acct.secret || '').length, verify: acct.verify || '',
      copies: vault.accounts.filter((a) => fillableAccount(a, host)).length, user: pick.username ? (acct.username ? 'own' : 'borrowed') : 'none' });
    // "Keeping the old until the new works" has to hold at FILL time too, not just in the vault.
    // While verify === 'pending' the stored secret is one Rekey generated that the site has never
    // confirmed; prevSecret is the one that demonstrably worked. Offer the new one first (a
    // rotation that did go through is the common case) but hand the proven password over WITH it,
    // so a rejection is one click to recover from instead of a lockout. secure.royalbank.com,
    // 27 Aug 2026: Rekey filled an unproven 20-character password, the bank answered 400, and the
    // password that actually worked was sitting in prevSecret the whole time.
    const others = people.length > 1 ? people.map((a) => ({ id: a.id, username: a.username || '', title: a.title || '' })).sort((x, y) => (y.id === acct.id) - (x.id === acct.id)) : undefined;
    return { found: true, unlocked: true, id: acct.id, ...fillOffer(acct), username: pick.username, others };
  }
  // 0.1.48: the login is here, but it was archived or set to never fill in the web vault. Say
  // nothing on the page: no fill, and no "Save this login?" for something already saved.
  if (vault.accounts.some((a) => fillableAccount({ ...a, match: a.match === 'never' ? undefined : a.match }, host) && (a.archived || a.match === 'never'))) return { found: false, unlocked: true, quiet: true };
  // The saved login exists but the site just rejected it. Say THAT, not "Save this login? New
  // site." (Alex's TypeRacer run, 28 Sep 2026 8:57 PM, 1:21: the save offer replaced the warning).
  const sus = vault.accounts.find((a) => fillableAccount(a, host) && a.suspect);
  if (sus) return { found: false, unlocked: true, suspect: { site: sus.site || host, username: sus.username || '', recent: !!sus.suspectAt && Date.now() - sus.suspectAt < 120000, previous: hasPrevious(sus) } };
  if (((await local.get('quietHosts')) || []).includes(bareHost(host))) return { found: false, unlocked: true, quiet: true };
  // A password we generated during a signup on THIS host but haven't saved yet (no confirmed
  // login). Offer it so the follow-up login/reset page can autofill it and you can actually sign
  // in, that successful sign-in is what commits it to the vault (via the armed-save path).
  try {
    const b = await sessGet('pendingSignups');
    if (b) {
      const arr = await decryptJSON(key, b);
      const h = (host || '').replace(/^www\./, '').toLowerCase();
      const ps = Array.isArray(arr) && arr.find((p) => p && p.host === h && Date.now() - (p.ts || 0) < 30 * 60 * 1000);
      if (ps) return { found: true, unlocked: true, username: '', secret: ps.password };
    }
  } catch (_) { /* no usable pending signup */ }
  // No direct match. If the referrer that sent us here points at a saved account's domain, this
  // is likely that account's auth/sign-in page (e.g. app.com → auth.provider.com). SUGGEST a
  // link the user must confirm, never auto-link. No secret is sent until they confirm.
  const cand = linkCandidate(vault.accounts, host, referrer, hostMatchesSite);
  if (cand) return { found: false, unlocked: true, link: { accountId: cand.id, site: cand.site, username: cand.username || '' } };
  return { found: false, unlocked: true }; // unlocked but nothing offerable saved for this site yet
}

// The pending popup-started change, if it belongs to the page asking. "Belongs" = the page is on
// the account's own site, or on the change page Rekey itself opened for it (Outlook and Hotmail
// passwords are changed on account.live.com, which is neither outlook.com nor hotmail.com).
async function readPendingManual(rawHost) {
  const sk = await sessionKey();
  if (!sk) return null;
  const blob = await sessGet('pendingManual');
  if (!blob) return null;
  const key = await importKeyB64(sk);
  let pm; try { pm = await decryptJSON(key, blob); } catch (_) { return null; }
  if (!pm || !pm.newPw || !pm.ts || Date.now() - pm.ts > 2 * 60 * 60 * 1000) return null;
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  const manual = manualChangeForSite(pm.site);
  let manualHost = '';
  try { manualHost = manual ? new URL(manual.url).hostname.toLowerCase() : ''; } catch (_) {}
  if (!(hostMatchesSite(host, pm.site) || (manualHost && manualHost === host))) return null;
  return { pm, key };
}
async function pendingManualFor(rawHost) {
  const got = await readPendingManual(rawHost);
  if (!got) return { ok: false };
  await touchSession();
  return { ok: true, password: got.pm.newPw, site: got.pm.site };
}
async function commitPendingManual(rawHost, password) {
  const got = await readPendingManual(rawHost);
  if (!got) return { ok: false };
  const { pm, key } = got;
  const blob = await local.get('vault');
  if (!blob) return { ok: false };
  const vault = await decryptJSON(key, blob);
  const idx = vault.accounts.findIndex((a) => a.id === pm.accountId);
  if (idx < 0) return { ok: false };
  // The same sign-in can also be saved under the change page's own domain (Alex's vault had both
  // microsoft.com and account.live.com). Sign-in happens on login.live.com, which fills the
  // live.com entry, so that one has to move too or the next sign-in fills the old password.
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  const uname = String(vault.accounts[idx].username || '').toLowerCase();
  const targets = [idx];
  vault.accounts.forEach((a, i) => {
    if (i === idx || isSampleAccount(a) || a.authType === 'sso' || a.authType === 'passkey') return;
    const u = String(a.username || '').toLowerCase();
    // 0.1.22: also entries that share the same change page (microsoft.com when the change was
    // started from the account.live.com card, fourth recording 9:34 AM), whichever card was used.
    const mine = manualChangeForSite(vault.accounts[idx].site), theirs = manualChangeForSite(a.site);
    const sameFamily = hostMatchesSite(host, a.site) || (mine && theirs && mine.url === theirs.url);
    if (sameFamily && (!u || !uname || u === uname)) targets.push(i);
  });
  let wrote = false;
  if (!Array.isArray(vault.history)) vault.history = [];
  for (const i of targets) {
    if (vault.accounts[i].secret === password) continue;
    const { updated, receipt } = commitRotation(vault.accounts[i], password);
    vault.accounts[i] = updated;
    vault.history.unshift(receipt);
    wrote = true;
  }
  if (wrote) await putVault(key, vault);
  try { await chrome.storage.session.remove('pendingManual'); } catch (_) {}
  await touchSession();
  return { ok: true, site: vault.accounts[idx].site };
}

// 0.1.49: a new password that this site will take. Its own rule comes first (from the page, else from
// the open list of site rules), then the size of the box. Before this every site got the same 20
// characters, and sites with a lower limit cut them or turned them down.
function sitePassword(host, { max, rules } = {}) {
  let rule = null; try { rule = rules ? parseRule(String(rules)) : null; } catch (_) {}
  rule = rule || ruleFor(host);
  if (max >= 6 && max < 64 && (!rule || !rule.max || max < rule.max)) rule = { min: 0, required: [], allowed: '', consecutive: 0, ...(rule || {}), max };
  try { return makePassword({ len: 20, rule }); } catch (_) { return makePassword({ len: max >= 6 ? Math.min(20, max) : 20 }); }
}
async function rememberMade(password) {
  const sk = await sessionKey(), blob = await local.get('vault'); if (!sk || !blob) return;
  const key = await importKeyB64(sk), vault = await decryptJSON(key, blob); remember(vault, password); await putVault(key, vault);
}
async function codeFor(rawHost, accountId) {
  const sk = await sessionKey(); if (!sk) return { ok: false, locked: true };
  const vault = await decryptJSON(await importKeyB64(sk), await local.get('vault'));
  const list = vault.accounts.filter((a) => a.twofa && !isSampleAccount(a) && !a.archived && a.match !== 'never' && twofaPolicyFor(a).canGenerate && accountMatchesHost(a, rawHost || '', hostMatchesSite));
  const used = ((await sessGet('filledSaved')) || []).filter((x) => x.host === bareHost(rawHost) && Date.now() - x.ts < 300000).pop();
  const a = list.find((x) => x.id === accountId) || (list.length === 1 ? list[0] : used && list.find((x) => String(x.username || '').toLowerCase() === used.username)) || null; if (!a) return { ok: false, many: list.length > 1 };
  return { ok: true, code: await codeForAccount(a), left: twofaSummary(a).secondsLeft, username: a.username || '', site: a.site, id: a.id };
}

async function fillNew(rawHost, opts) {
  const sk = await sessionKey();
  if (!sk) return { ok: false, locked: true }; // vault locked → tell the user to unlock (no silent fail)
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return { ok: false };
  const vault = await decryptJSON(key, blob);
  await touchSession(); // explicit user action (Generate & fill) → keep the vault awake (F10)
  const host = (rawHost || '').replace(/^www\./, '');
  const password = sitePassword(host, opts);
  remember(vault, password); await putVault(key, vault);
  const idx = vault.accounts.findIndex((a) => hostMatchesSite(host, a.site) && a.authType !== 'sso' && a.authType !== 'passkey' && !isSampleAccount(a));
  if (idx >= 0) {
    // You already have an account here → a password RESET or change. 0.1.28: do NOT write the vault
    // yet. Saving at click time made Rekey say "saved" for passwords the site never accepted (Alex,
    // 1 Dec 2026: "it says Rekey has saved it... log back in... it's incorrect", on several sites).
    // The page watches the save and commits through rekey_password_changed once the site takes it,
    // like any change form. Stash it too, so a redirect straight to sign-in can still fill it.
    try { await stashPendingSignup(key, host, password); } catch (_) { /* best-effort */ }
    return { ok: true, password, saved: false, existing: true };
  }
  // New site → this is likely a SIGNUP. Give a strong password to fill, but DON'T save yet:
  // the content script commits it (rekey_save_signup) only after the signup is submitted and
  // goes through, so merely filling a form (or a signup modal that popped up) never creates
  // a phantom account for a site you didn't actually register on.
  //
  // Also ARM this host: many signups (especially SPA/Next.js sites) submit via JS with no native
  // form 'submit' event and then redirect straight to a login page, so the content-script
  // rekey_save_signup path can miss and the freshly generated password would be lost. Arming
  // means the user's first real sign-in here, the confirmed login that carries this password -
  // gets auto-saved by applyConfirmedLogin, even across that redirect. Still no phantom account,
  // because nothing is saved until a login actually succeeds.
  try { await armSave(host); } catch (_) { /* arming is best-effort */ }
  // Persist the generated password so the follow-up login/reset page can autofill it (see
  // stashPendingSignup), otherwise a redirect after signup strands you with no way to retrieve it.
  try { await stashPendingSignup(key, host, password); } catch (_) { /* best-effort */ }
  return { ok: true, password, saved: false };
}

// The site accepted a password change made on its own change form. Record it the same way a
// rotation is recorded: new password in, the password that genuinely still worked kept as
// prevSecret, marked 'pending' until a real sign-in proves it. So even if we read the site wrong,
// "restore the old one" still hands back something that works, and the next successful login
// reconciles it automatically. Creates the account if this site was not in the vault at all.
// 0.1.37: Alex's 12:19 PM trail: settle said "success", then the save step left no trace at all, it
// died. Whatever in a 166-account imported vault trips the normal path, the change must not be lost:
// log the exact error, then save it with a minimal, defensive fallback.
async function applyPasswordChange(msg) {
  try {
    return await applyPasswordChangeMain(msg);
  } catch (e) {
    trail('error', { where: 'applyPasswordChange', host: bareHost(msg && msg.host), message: String((e && e.message) || e).slice(0, 200),
      stack: String((e && e.stack) || '').split('\n').slice(0, 4).join(' | ').slice(0, 400) });
    try { return await applyPasswordChangeFallback(msg); }
    catch (e2) { trail('error', { where: 'fallback', message: String((e2 && e2.message) || e2).slice(0, 200), stack: String((e2 && e2.stack) || '').split('\n').slice(0, 4).join(' | ').slice(0, 400) }); throw e2; }
  }
}

async function applyPasswordChangeFallback(msg) {
  const sk = await sessionKey();
  if (!sk) return { ok: false, locked: true };
  const key = await importKeyB64(sk);
  const vault = await decryptJSON(key, await local.get('vault'));
  const host = bareHost(msg.host);
  const norm = (x) => { try { return String(x || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]; } catch (_) { return ''; } };
  const sameSite = (site) => { const s = norm(site); return !!s && (s === host || s.endsWith('.' + host) || host.endsWith('.' + s)); };
  const when = new Date().toISOString();
  const accs = Array.isArray(vault.accounts) ? vault.accounts : [];
  let idxs = [];
  accs.forEach((a, i) => { try { if (a && sameSite(a.site) && msg.current && (a.secret === msg.current || a.prevSecret === msg.current)) idxs.push(i); } catch (_) {} });
  if (!idxs.length) accs.forEach((a, i) => { try { if (a && sameSite(a.site) && a.authType !== 'sso' && a.authType !== 'passkey') idxs.push(i); } catch (_) {} });
  if (!idxs.length) { trail('apply-fallback', { host, result: 'no matching entry' }); return { ok: false }; }
  for (const i of idxs) {
    const a = accs[i];
    if (a.secret === msg.password) continue;
    accs[i] = withPast({ ...a, prevSecret: a.secret, secret: msg.password, lastRotated: when, status: 'fresh', verify: msg.accepted ? 'ok' : 'pending' }, a.secret, when);
    delete accs[i].suspect;
  }
  vault.accounts = accs;
  await putVault(key, vault);
  trail('apply-fallback', { host, result: 'saved', entries: idxs.length, newLen: String(msg.password || '').length });
  try { await dropCapturesFor(key, msg.host); } catch (_) {}
  const first = accs[idxs[0]];
  return { ok: true, changed: true, accepted: !!msg.accepted, site: first.site, username: first.username || '' };
}

async function applyPasswordChangeMain(msg) {
  // Saved on the page itself (no reload): the parked copy is no longer needed.
  try { const pk = await sessGet('parkedChange'); if (pk && pk.host === bareHost(msg.host)) await chrome.storage.session.remove('parkedChange'); } catch (_) {}
  const sk = await sessionKey();
  if (!sk) { trail('apply', { host: bareHost(msg.host), result: 'LOCKED - vault locked, nothing saved' }); return { ok: false, locked: true }; }
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return { ok: false };
  const vault = await decryptJSON(key, blob);
  const plan = planPasswordChange(vault.accounts, {
    host: msg.host, password: msg.password, current: msg.current, username: msg.username,
    accepted: !!msg.accepted,
  }, hostMatchesSite);
  if (plan.action === 'none') { trail('apply', { host: bareHost(msg.host), result: 'none (already up to date)', newLen: String(msg.password || '').length }); return { ok: true, changed: false }; }
  let acct;
  if (plan.action === 'update') {
    const before = vault.accounts[plan.index];
    vault.accounts[plan.index] = plan.updated;
    acct = plan.updated;
    if (!Array.isArray(vault.history)) vault.history = [];
    vault.history.unshift(plan.receipt);
    // 0.1.36: the same login saved more than once (www.site next to site, or a copy with no
    // username, which is what a password-manager import leaves behind). Only one copy used to
    // change; the other kept the old password, and whichever the popup showed or the sign-in
    // filled could be the stale one: "it never saved the new one" (Alex, 2 Dec 2026 11:04 AM).
    // Move every copy for this site with the same (or no) username that held the old password.
    const uname = String(acct.username || '').toLowerCase();
    const olds = new Set([before && before.secret, msg.current, before && before.prevSecret].filter(Boolean));
    vault.accounts.forEach((a, i) => {
      if (i === plan.index || !a || isSampleAccount(a) || a.authType === 'sso' || a.authType === 'passkey') return;
      if (!accountMatchesHost(a, msg.host, hostMatchesSite)) return;
      const u = String(a.username || '').toLowerCase();
      if (u && uname && u !== uname) return;
      if (a.secret === msg.password || !olds.has(a.secret)) return;
      const { updated, receipt } = commitRotation(a, msg.password);
      delete updated.suspect;
      if (msg.accepted) { updated.verify = 'ok'; receipt.verified = true; }
      vault.accounts[i] = updated;
      vault.history.unshift(receipt);
    });
  } else {
    vault.accounts.push(plan.account);
    acct = plan.account;
  }
  await putVault(key, vault);
  trail('apply', { host: bareHost(msg.host), result: plan.action, accepted: !!msg.accepted, site: acct.site, user: acct.username ? 'set' : 'blank',
    newLen: String(msg.password || '').length, copiesForSite: vault.accounts.filter((a) => a && accountMatchesHost(a, msg.host, hostMatchesSite)).length,
    copiesWithNew: vault.accounts.filter((a) => a && accountMatchesHost(a, msg.host, hostMatchesSite) && a.secret === msg.password).length });
  await dropCapturesFor(key, msg.host);
  await touchSession(); // the user is actively working → don't auto-lock out from under them
  return { ok: true, changed: true, created: plan.action === 'create', accepted: !!msg.accepted,
    site: acct.site, username: acct.username || '' };
}

const PARK_MS = 2 * 60 * 1000; // a parked change only counts for the page that loads right after
const bareHost = (h) => String(h || '').replace(/^www\./, '').toLowerCase();

async function parkChange(msg) {
  const sk = await sessionKey();
  if (!sk) return { ok: false, locked: true }; // locked → nothing can be saved; never hold plaintext
  const key = await importKeyB64(sk);
  const blob = await encryptJSON(key, {
    host: msg.host || '', password: msg.password, current: msg.current || '', username: msg.username || '',
  });
  // t: when the change was submitted (the Save click), so the landing page can tell a change
  // from the page before it from one submitted on itself. A re-park of the same change keeps it.
  await sessSet('parkedChange', { host: bareHost(msg.host), blob, at: Date.now(), t: Number(msg.t) || Date.now() });
  trail('park', { host: bareHost(msg.host), newLen: String(msg.password || '').length, curLen: String(msg.current || '').length });
  await dropCapturesFor(key, msg.host); // the sign-in before this change is the old password now
  // A change is not a new account: cancel any "save the next sign-in here" armed by a page that
  // looked like a sign-up (Wikipedia's Change credentials).
  try {
    const armed = (await sessGet('armedSaves')) || [];
    const h = bareHost(msg.host);
    if (armed.includes(h)) await sessSet('armedSaves', armed.filter((x) => x !== h));
  } catch (_) {}
  return { ok: true };
}

async function takeParkedChange(host, remove) {
  const p = await sessGet('parkedChange');
  if (!p || !p.blob) return null;
  if (Date.now() - (p.at || 0) > PARK_MS) { await chrome.storage.session.remove('parkedChange'); return null; }
  const h = bareHost(host);
  if (!(h === p.host || hostMatchesSite(h, p.host) || hostMatchesSite(p.host, h))) return null;
  if (remove) await chrome.storage.session.remove('parkedChange');
  return p;
}

async function peekParkedChange(host) {
  return !!(await takeParkedChange(host, false));
}

// verdict: 'failure' → drop it; 'success' → save as accepted; 'gone' / 'form' (no message by
// the deadline) → save it the way 0.1.11 did, unconfirmed, so the old password stays one click away.
async function settleParkedChange(host, verdict) {
  const p = await takeParkedChange(host, true);
  trail('settle', { host: bareHost(host), verdict, found: !!p });
  if (!p) return { ok: false, none: true };
  if (verdict === 'failure') return { ok: true, dropped: true };
  const sk = await sessionKey();
  if (!sk) { trail('apply', { host: bareHost(host), result: 'LOCKED at settle - nothing saved' }); return { ok: false, locked: true }; }
  const key = await importKeyB64(sk);
  let change;
  try { change = await decryptJSON(key, p.blob); }
  catch (e) { trail('error', { where: 'settle-decrypt', message: String((e && e.message) || e).slice(0, 200) }); return { ok: false }; }
  return applyPasswordChange({ ...change, accepted: verdict === 'success' || verdict === 'away' });
}

// Commit a signup only after the form was actually submitted successfully (deduped).
async function saveSignup(msg) {
  const sk = await sessionKey();
  if (!sk) return false;
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return false;
  const vault = await decryptJSON(key, blob);
  const host = (msg.host || '').replace(/^www\./, '');
  const username = (msg.username || '');
  // A "new password + retype" form with NO username box, on a site where you already have exactly
  // one saved login, is that login's password being changed (Wikipedia's Change credentials page,
  // signed in, has no current-password box). 0.1.12 saved it as a second, username-less item, so
  // the real login kept the old password (Row 11, D-RK, 2 Oct 2026). Update the login instead.
  if (!username) {
    const cands = vault.accounts.filter((a) => a && !isSampleAccount(a) && a.authType !== 'sso' && a.authType !== 'passkey'
      && accountMatchesHost(a, host, hostMatchesSite));
    // 0.1.36: also when the same login is saved more than once (a copy with no username, or
    // www.site next to site, from an import). One person, one login: change them all.
    const names = new Set(cands.map((a) => String(a.username || '').toLowerCase()).filter(Boolean));
    if (cands.length === 1 || (cands.length > 1 && names.size <= 1)) {
      const named = cands.find((a) => a.username) || cands[0];
      const r = await applyPasswordChange({ host, password: msg.password, current: named.secret || '', username: named.username || '' });
      return r && r.ok ? r : false;
    }
  }
  const dupe = vault.accounts.some((a) => hostMatchesSite(host, a.site) && (a.username || '').toLowerCase() === username.toLowerCase());
  if (!dupe) {
    const acct = newAccount(host, username, msg.password);
    acct.lastRotated = new Date().toISOString();
    acct.status = 'fresh';
    vault.accounts.push(acct);
    await putVault(key, vault);
  }
  return true;
}

// Encrypt + hold a capture in session storage. Returns { unlocked, dupe }, dupe is true
// when this login is already saved, so the content script can skip the "Save?" prompt.
async function bufferCapture(msg) {
  try {
    const sk = await sessionKey();
    if (!sk) return { unlocked: false, dupe: false }; // locked → never buffer a plaintext password
    const key = await importKeyB64(sk);
    let dupe = false;
    let healed = null;
    try {
      const vblob = await local.get('vault');
      if (vblob) {
        const vault = await decryptJSON(key, vblob);
        const u = (msg.username || '').toLowerCase();
        const match = (a) => accountMatchesHost(a, msg.host || '', hostMatchesSite) && (a.username || '').toLowerCase() === u;
        // A CONFIRMED (non-tentative) capture proves msg.password just worked → apply it to the
        // vault now (reconcile a pending rotation, heal a suspect/stale password, or auto-save an
        // armed site). A TENTATIVE pre-navigation capture is left buffered: confirmRecentCaptures()
        // promotes it once the destination page loads without a login error, so a login that
        // REDIRECTS on success (e.g. auth.webconnex.com → /products) still auto-saves.
        if (!msg.tentative) {
          const changed = await applyConfirmedLogin(vault, { host: msg.host, username: msg.username, password: msg.password });
          if (changed) { await putVault(key, vault); trail('capture-applied', { host: bareHost(msg.host), len: String(msg.password || '').length }); }
          if (changed && changed.healed) {
            healed = changed.healed;
            // The sign-in was confirmed on the page the user is LEAVING. If the site moves on
            // right away, a card shown there vanishes with it, which is what happened on the real
            // TypeRacer (28 Sep 2026, 8:57 PM). Keep it for the next page on this host.
            await sessSet('pendingHeal', { ...healed, host: (msg.host || '').replace(/^www\./, '').toLowerCase(), at: Date.now() });
          }
        }
        dupe = vault.accounts.some(match); // existing OR just auto-saved → skip the on-page "save?" prompt
      }
    } catch (_) { /* if we can't read the vault, just don't claim dupe */ }
    const blob = await encryptJSON(key, {
      host: msg.host || '', username: msg.username || '', password: msg.password, ts: Date.now(),
    });
    const cur = (await sessGet('pendingCaptures')) || [];
    cur.push(blob);
    while (cur.length > 25) cur.shift();
    await sessSet('pendingCaptures', cur);
    // A confirmed sign-in is real user activity → keep the vault awake (F10 anti-eager-lock).
    if (!msg.tentative) await touchSession();
    if (!msg.tentative) await clearFilledSaved(msg.host);
    return { unlocked: true, dupe, healed };
  } catch (_) { return { unlocked: false, dupe: false }; }
}

// Apply a CONFIRMED successful login (cred.password just worked) to the vault. Mutates `vault`:
//   • matching account, rotation pending → reconcile (confirm or auto-revert) + verify receipt.
//   • matching account, suspect/stale secret → adopt the password that just worked, clear suspect.
//   • no matching account, site ARMED for save → auto-save it (and disarm).
// Never auto-creates an account for an UN-armed new login (that stays a popup "save?" offer, so
// we don't create phantom accounts). Returns true if the vault changed. Shared by the confirmed
// live capture AND confirmRecentCaptures (promoting a redirect login's buffered capture).
async function applyConfirmedLogin(vault, cred) {
  const host = (cred.host || '').replace(/^www\./, '').toLowerCase();
  const u = (cred.username || '').toLowerCase();
  const match = (a) => accountMatchesHost(a, cred.host || '', hostMatchesSite) && (a.username || '').toLowerCase() === u;
  const idx = vault.accounts.findIndex((a) => match(a) && !isSampleAccount(a));
  if (idx >= 0) {
    if (vault.accounts[idx].verify === 'pending') {
      const acc = vault.accounts[idx];
      // The user signed in with a password that is neither the unconfirmed new one nor the
      // proven previous one: they changed it on the site themselves. Adopt it like any other
      // heal, so it gets the on-page "updated" card and a working Undo. (Spotify run, 28 Sep
      // 2026 9:19 PM: the login was updated silently because it went down this branch.)
      if (cred.password !== acc.secret && cred.password !== acc.prevSecret) {
        const healed = adoptWorkingSecret(acc, cred.password);
        vault.accounts[idx] = healed;
        return { healed: { site: healed.site || host, username: healed.username || '' } };
      }
      const fixed = reconcileCapturedLogin(acc, cred.password);
      if (fixed) {
        vault.accounts[idx] = fixed;
        if (fixed.verify === 'ok') vault.history = markReceiptVerified(vault.history, fixed.id);
        return true;
      }
      return false;
    }
    if (vault.accounts[idx].suspect || vault.accounts[idx].secret !== cred.password) {
      const healed = adoptWorkingSecret(vault.accounts[idx], cred.password);
      if (healed !== vault.accounts[idx]) {
        vault.accounts[idx] = healed;
        // Truthy like `true`, but tells the caller WHAT was updated so the page can show it.
        return { healed: { site: healed.site || host, username: healed.username || '' } };
      }
    }
    return false; // existing account already correct, nothing to do, and never auto-save a dupe
  }
  const armed = (await sessGet('armedSaves')) || [];
  if (armed.includes(host)) {
    // A username-less "sign-in" on a site that already has a saved login is that login, not a new
    // account. Wikipedia's Change credentials page (new + retype, no username) armed this and
    // produced a second, blank auth.wikimedia.org item (Row 11 D-RK, 2 Oct 2026).
    if (!cred.username && vault.accounts.some((a) => accountMatchesHost(a, cred.host || host, hostMatchesSite) && !isSampleAccount(a))) {
      await sessSet('armedSaves', armed.filter((h) => h !== host));
      return false;
    }
    vault.accounts.push(newAccount(cred.host || host, cred.username || '', cred.password));
    await sessSet('armedSaves', armed.filter((h) => h !== host));
    return true;
  }
  return false;
}

// A page loaded WITHOUT a login error → any login just submitted likely SUCCEEDED. Promote
// recently-buffered captures (armed auto-save, suspect heal, pending reconcile) even when the
// success arrived via a full-page redirect (so only a tentative capture was ever sent). The
// complement of forgetRecent(): errors drop buffered captures, clean loads confirm them.
// Was this login's password changed (on the site's change form) after the capture was taken?
function changedSince(vault, c) {
  const u = (c.username || '').toLowerCase();
  return (vault.accounts || []).some((a) => accountMatchesHost(a, c.host || '', hostMatchesSite)
    && (!u || (a.username || '').toLowerCase() === u)
    && a.lastRotated && Date.parse(a.lastRotated) > (c.ts || 0));
}

// Drop buffered sign-ins for a host. Called when a password change for it is parked or saved:
// whatever was captured before then is the old password.
async function dropCapturesFor(key, rawHost) {
  const host = String(rawHost || '').replace(/^www\./, '').toLowerCase();
  const cur = (await sessGet('pendingCaptures')) || [];
  if (!cur.length) return;
  const kept = [];
  for (const blob of cur) {
    let c; try { c = await decryptJSON(key, blob); } catch (_) { continue; }
    const h = String(c.host || '').replace(/^www\./, '').toLowerCase();
    if (h === host || hostMatchesSite(h, host) || hostMatchesSite(host, h)) continue;
    kept.push(blob);
  }
  if (kept.length !== cur.length) await sessSet('pendingCaptures', kept);
}

async function confirmRecentCaptures() {
  const sk = await sessionKey();
  if (!sk) return;
  const key = await importKeyB64(sk);
  const cur = (await sessGet('pendingCaptures')) || [];
  if (!cur.length) return;
  const vblob = await local.get('vault');
  if (!vblob) return;
  let vault; try { vault = await decryptJSON(key, vblob); } catch (_) { return; }
  const now = Date.now();
  const kept = [];
  let changedAny = false;
  let healedAny = null;
  for (const blob of cur) {
    let c; try { c = await decryptJSON(key, blob); } catch (_) { continue; }
    if (now - (c.ts || 0) > 30000) { kept.push(blob); continue; } // too old to attribute to this nav
    // A sign-in seen BEFORE the password was changed describes the OLD password. It must never
    // undo the change. Found 2 Oct 2026 (Row 11 prep): sign in, change the password within 30 s,
    // and every page load re-"healed" the vault back to the password you had just replaced.
    if (changedSince(vault, c)) { trail('confirm-skip', { host: bareHost(c.host), why: 'changed since sign-in', len: String(c.password || '').length }); continue; }
    const changed = await applyConfirmedLogin(vault, c);
    if (changed) trail('confirm-applied', { host: bareHost(c.host), len: String(c.password || '').length, healed: !!(changed && changed.healed) });
    if (changed && changed.healed) healedAny = changed.healed;
    if (changed) changedAny = true;      // committed (saved/healed) → drop it from the buffer
    else kept.push(blob);                // unarmed new login → leave it for the popup "save?" banner
  }
  if (changedAny) {
    await putVault(key, vault);
    await sessSet('pendingCaptures', kept);
    await touchSession();
  }
  return healedAny;
}

// Undo the last automatic update for this host/username (see undoAdoptedSecret for the rules).
async function undoHeal(rawHost, username) {
  const sk = await sessionKey();
  if (!sk) return false;
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return false;
  const vault = await decryptJSON(key, blob);
  const u = (username || '').toLowerCase();
  const idx = vault.accounts.findIndex((a) => accountMatchesHost(a, rawHost || '', hostMatchesSite)
    && (a.username || '').toLowerCase() === u && a.undo && !isSampleAccount(a));
  if (idx < 0) return false;
  const back = undoAdoptedSecret(vault.accounts[idx]);
  if (!back) return false;
  vault.accounts[idx] = back;
  await putVault(key, vault);
  return true;
}

// Save a captured login straight into the vault (used by the on-page "Save login" button).
// Deduped by site|username so it can't create a duplicate the popup would also offer.
async function saveCapture(msg) {
  const sk = await sessionKey();
  if (!sk) return false; // locked, can't touch the vault
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return false;
  const vault = await decryptJSON(key, blob);
  const host = (msg.host || '').replace(/^www\./, '');
  const username = msg.username || '';
  // 0.1.40: a Save with an empty username box is not a new account when this site already holds
  // the same password under a username. It used to add a second, nameless copy, and that copy is
  // what got filled on last.fm (username box left empty).
  const dupe = vault.accounts.some(
    (a) => (a.site + '|' + a.username).toLowerCase() === (host + '|' + username).toLowerCase(),
  ) || (!username.trim() && vault.accounts.some((a) => a && a.secret === msg.password && accountMatchesHost(a, host, hostMatchesSite)));
  if (!dupe) {
    vault.accounts.push(newAccount(host, username, msg.password));
    await putVault(key, vault);
  }
  // Either way, drop any buffered copy so the popup won't re-offer this login.
  await forgetCapture({ host, username });
  return true;
}

// Drop recently-buffered captures for a host (last ~25s), used when a page loads
// showing a login error, meaning a login that just navigated here actually failed.
async function forgetRecent(rawHost) {
  const sk = await sessionKey();
  if (!sk) return;
  const key = await importKeyB64(sk);
  const cur = (await sessGet('pendingCaptures')) || [];
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  const now = Date.now();
  const kept = [];
  for (const blob of cur) {
    let c; try { c = await decryptJSON(key, blob); } catch (_) { continue; }
    const same = (c.host || '').replace(/^www\./, '').toLowerCase() === host;
    if (same && now - (c.ts || 0) < 25000) continue; // recent + this host → drop it
    kept.push(blob);
  }
  await sessSet('pendingCaptures', kept);
}

// Hand over an update notice that the previous page may not have lived long enough to show.
async function takePendingHeal(rawHost) {
  const p = await sessGet('pendingHeal');
  if (!p) return null;
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (Date.now() - (p.at || 0) > 20000) { await sessSet('pendingHeal', null); return null; }
  if (!host || !(p.host === host || hostMatchesSite(host, p.host))) return null;
  await sessSet('pendingHeal', null);
  return { site: p.site, username: p.username };
}

// The fill for this host is settled (the login went through): stop holding it on trial.
// Without this, logging out within 30s of a successful Fill & sign in landed on the sign-in page,
// which reads as a bounced login, and flagged a GOOD password as rejected (found 29 Sep 2026).
async function clearFilledSaved(rawHost) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (!host) return;
  const cur = (await sessGet('filledSaved')) || [];
  if (cur.some((e) => e.host === host)) await sessSet('filledSaved', cur.filter((e) => e.host !== host));
}

// Record that we just autofilled a SAVED login for this host, so a sign-in error moments later
// can pin the blame on that stored password. Kept in session storage (last ~10 entries).
async function noteFilledSaved(rawHost, username) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (!host) return;
  const cur = (await sessGet('filledSaved')) || [];
  cur.push({ host, username: (username || '').toLowerCase(), ts: Date.now() });
  while (cur.length > 10) cur.shift();
  await sessSet('filledSaved', cur);
}

// A login-error page loaded. If we filled a SAVED password for this host in the last ~30s, the
// stored password is almost certainly wrong → mark it 'suspect' so autofill stops offering it.
// This is the F1 fix: a known-bad saved password gets flagged instead of re-filled forever.
// A previous password worth offering: the account was changed (by Rekey or on a change form) and the
// new one is not proven yet, or was just rejected.
function hasPrevious(a) {
  return !!(a && a.prevSecret && a.prevSecret !== a.secret && (a.verify === 'pending' || a.suspect));
}
async function previousFor(rawHost) {
  const sk = await sessionKey();
  if (!sk) return { ok: false, locked: true };
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return { ok: false };
  const vault = await decryptJSON(key, blob);
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  const acct = vault.accounts.find((a) => hostMatchesSite(host, a.site) && hasPrevious(a) && !isSampleAccount(a));
  if (!acct) return { ok: false };
  await touchSession();
  return { ok: true, username: acct.username || '', secret: acct.prevSecret };
}

async function noteLoginSubmitted(rawHost) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (!host) return;
  const m = (await sessGet('loginSubmits')) || {};
  m[host] = Date.now();
  for (const k of Object.keys(m)) if (Date.now() - m[k] > 120000) delete m[k];
  await sessSet('loginSubmits', m);
}

async function markSuspectIfRecentlyFilled(rawHost, opts) {
  const host = (rawHost || '').replace(/^www\./, '').toLowerCase();
  if (!host) return;
  const cur = (await sessGet('filledSaved')) || [];
  const now = Date.now();
  const hit = cur.find((e) => e.host === host && now - (e.ts || 0) < 30000);
  if (!hit) return;
  if (opts && opts.needSubmit) {
    // Keep the arm: a real submit + bounce a moment later must still flag a wrong password.
    const sub = ((await sessGet('loginSubmits')) || {})[host] || 0;
    if (!(sub >= (hit.ts || 0) - 2000)) return;
  }
  const sk = await sessionKey();
  if (!sk) return; // locked, can't touch the vault
  const key = await importKeyB64(sk);
  const blob = await local.get('vault');
  if (!blob) return;
  const vault = await decryptJSON(key, blob);
  const idx = vault.accounts.findIndex((a) => hostMatchesSite(host, a.site)
    && (!hit.username || (a.username || '').toLowerCase() === hit.username) && a.secret && !isSampleAccount(a));
  let flagged = null;
  if (idx >= 0 && !vault.accounts[idx].suspect) {
    const before = vault.accounts[idx];
    vault.accounts[idx] = { ...markSuspect(before), suspectAt: Date.now() };
    await putVault(key, vault);
    flagged = { site: vault.accounts[idx].site || host, username: vault.accounts[idx].username || '', previous: hasPrevious(vault.accounts[idx]) };
  }
  // Clear the arm for this host so a later, unrelated error can't re-flag it.
  await sessSet('filledSaved', cur.filter((e) => e.host !== host));
  return flagged;
}

// Remove any buffered capture matching this host/username (on Save or "Not now").
async function forgetCapture(msg) {
  const sk = await sessionKey();
  if (!sk) return;
  const key = await importKeyB64(sk);
  const cur = (await sessGet('pendingCaptures')) || [];
  const host = (msg.host || '').replace(/^www\./, '');
  const username = msg.username || '';
  const kept = [];
  for (const blob of cur) {
    let c; try { c = await decryptJSON(key, blob); } catch (_) { continue; }
    const same = (c.host || '').replace(/^www\./, '').toLowerCase() === host.toLowerCase()
      && (c.username || '').toLowerCase() === username.toLowerCase();
    if (!same) kept.push(blob);
  }
  await sessSet('pendingCaptures', kept);
}

// ---- 0.1.48: sync by itself ------------------------------------------------------------------
// Before this, a change stayed in this browser until somebody pressed "Sync now". Now it goes up a
// few seconds after any change, and new things come down on unlock and every 5 minutes. Only while
// the vault is unlocked, and the server still only ever gets the encrypted vault.
let syncRun = null, syncTimer = null, lastSyncWrite = '';
function syncSoon(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(() => { syncVault(false).catch(() => {}); }, ms); }
async function syncVault(manual) {
  if (syncRun) { const r = await syncRun; if (!manual) return r; }
  syncRun = syncOnce(manual).finally(() => { syncRun = null; });
  return syncRun;
}
async function setSync(email, patch) { const c = await local.get('sync'); if (c && c.email === email) await local.set('sync', { ...c, ...patch }); } // signed out meanwhile: leave it signed out
async function syncOnce(manual) {
  const cfg = await local.get('sync');
  if (!cfg || !cfg.email) return { ok: false, off: true };
  if (cfg.stopped && !manual) return { ok: false, stopped: cfg.stopped }; // never keep retrying a refused password
  const sk = await sessionKey(), ah = await sessGet('ah');
  if (!sk || !ah) return { ok: false, error: 'Lock and unlock with your master password, then sync.' };
  const key = await importKeyB64(sk), who = { email: cfg.email, authHash: ah, deviceToken: cfg.deviceToken || undefined };
  const stop = async (why) => { await setSync(cfg.email, { stopped: why }); return { ok: false, stopped: why }; };
  const refused = (r) => (r.need2fa ? stop('code') : r.status === 401 ? stop('password') : r.status === 404 ? stop('gone') : { ok: false, error: r.error || ('Sync failed (status ' + r.status + ').') });
  let server = await syncApi(cfg.url, '/pull', who);
  if (server.status !== 200 || !server.blob) return refused(server);
  for (let i = 0; i < 4; i++) {
    let remote; try { remote = await decryptJSON(key, server.blob); } catch (_) { return stop('key'); }
    const merged = await serial(async () => {
      const disk = await decryptJSON(key, await local.get('vault')), m = mergeVaults(disk, remote);
      if (vaultChanged(disk, m)) { const out = await encryptJSON(key, m); lastSyncWrite = JSON.stringify(out); await local.set('vault', out); }
      return m;
    });
    // Same master password wrap, so only the recovery part can differ: take the account's. That is how a recovery key made on the website starts working in this browser.
    const meta = await local.get('meta');
    if (meta && server.meta && JSON.stringify(server.meta.masterWrap) === JSON.stringify(meta.masterWrap) && server.meta.salt === meta.salt && JSON.stringify(server.meta) !== JSON.stringify(meta)) await local.set('meta', server.meta);
    if (!vaultChanged(merged, remote)) { await setSync(cfg.email, { version: server.version, lastSyncAt: new Date().toISOString(), stopped: null }); return { ok: true }; }
    const push = await syncApi(cfg.url, '/push', { ...who, blob: await encryptJSON(key, merged), baseVersion: server.version });
    if (push.ok) { await setSync(cfg.email, { version: push.version, lastSyncAt: new Date().toISOString(), stopped: null }); return { ok: true }; }
    if (!push.conflict) return refused(push);
    server = { ...server, ...push }; // another device saved first: merge its copy and try again
  }
  return { ok: false, error: 'Another device keeps saving at the same time. Try again in a minute.' };
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.vault && ch.vault.newValue && JSON.stringify(ch.vault.newValue) !== lastSyncWrite) syncSoon(3000);
  if (area === 'session' && ((ch.sk && ch.sk.newValue) || (ch.ah && ch.ah.newValue))) syncSoon(1200);
});
try {
  chrome.alarms.get('rk-sync', (a) => { if (!a) chrome.alarms.create('rk-sync', { periodInMinutes: 5 }); });
  chrome.alarms.onAlarm.addListener((a) => { if (a && a.name === 'rk-sync') syncVault(false).catch(() => {}); });
} catch (_) {}

// ---- 0.1.49: keyboard shortcut, right-click menu, clearing copied passwords -----------------------
const fromUs = (sender) => !!sender && String(sender.url || '').startsWith(chrome.runtime.getURL(''));
async function askPage(tab, msg, frameId) {
  if (!tab || !tab.id || !/^https?:/.test(tab.url || 'https:')) return null;
  return new Promise((r) => { try { chrome.tabs.sendMessage(tab.id, msg, frameId == null ? {} : { frameId }, (x) => r(chrome.runtime.lastError ? null : x)); } catch (_) { r(null); } });
}
async function openRekey() { try { await chrome.action.openPopup(); } catch (_) { /* older Chrome: the badge already shows the lock */ } }
try {
  chrome.commands.onCommand.addListener(async (cmd, tab) => {
    if (cmd !== 'fill-login') return;
    if (!(await sessionKey())) return openRekey();
    const r = await askPage(tab, { type: 'rekey_fill_now' }); if (!r || !r.ok) openRekey();
  });
  const MENU = [['fill', 'Fill my login'], ['make', 'Make a strong password here'], ['code', 'Copy my login code']];
  chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => MENU.forEach(([id, title]) => chrome.contextMenus.create({ id, title, contexts: ['editable'], documentUrlPatterns: ['http://*/*', 'https://*/*'] }))));
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!(await sessionKey())) return openRekey();
    await askPage(tab, { type: { fill: 'rekey_fill_now', make: 'rekey_make_here', code: 'rekey_copy_code' }[info.menuItemId], fromMenu: true }, info.frameId);
  });
} catch (_) { /* tests without these APIs */ }

// Clears a password you copied, but only if it is still the thing on the clipboard. Rekey keeps a
// hash of what it copied, never the text. Off until you turn it on, because reading the clipboard
// is a permission Chrome asks you about.
async function watchClipboard(hash) {
  const secs = Number(await local.get('clearClip')) || 0; if (!secs || !hash) return;
  await sessSet('clip', { hash, at: Date.now() }); chrome.alarms.create('rk-clip', { when: Date.now() + secs * 1000 });
}
async function clearClipboard() {
  const c = await sessGet('clip'); if (!c) return; await chrome.storage.session.remove('clip');
  try { await chrome.offscreen.createDocument({ url: 'clip.html', reasons: ['CLIPBOARD'], justification: 'Clear a password you copied from Rekey' }); } catch (_) { /* already open */ }
  await new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_clip_clear', hash: c.hash }, () => { void chrome.runtime.lastError; r(); }));
  try { await chrome.offscreen.closeDocument(); } catch (_) {}
}
try { chrome.alarms.onAlarm.addListener((a) => { if (a && a.name === 'rk-clip') clearClipboard().catch(() => {}); }); } catch (_) {}
