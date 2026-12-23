// popup.js: the Rekey pop-up. First what's saved for the page you're on, then the whole vault, and
// what needs fixing, a generator and the settings one tap away. 0.1.49 redrew all of it. The rules
// underneath (nothing replaced until the site took it, newest copy wins, no guessed links) are the same.
import {
  randomSaltB64, deriveKey, PBKDF2_ITERS, LEGACY_PBKDF2_ITERS, encryptJSON, decryptJSON,
  seedVault, exportKeyB64, importKeyB64, newAccount, pwnedParts, countFromRange, parseLoginsCsv, providerSecurityUrl,
  providerConnectionsUrl, keystoneGroups, makeBackup, readBackup, scorePassword, isExpired, filterAccounts, breachedRotatable,
  newDek, wrapKey, unwrapKey, generateRecoveryKey, normalizeRecoveryKey, dedupeAccounts, isSampleAccount, revertRotation, markReceiptVerified,
  linkLoginHost, registrableDomain, accountMatchesHost, pickFillAccount, passwordAgeDays,
} from './core.js';
import { rotateInPage, learnRecipe } from './rotate-dom.js';
import { recipeForSite, hostMatchesSite, normalizeDomain, changePasswordUrlForSite, resetUrlForSite, manualChangeForSite } from './recipes.js';
import { recordSuccess, recordFailure } from './learn-core.js';
import { syncApi, deriveAuthHash, mergeVaults, stampChanges } from './sync.js';
import { ruleFor, ruleInWords, makePassword, makePassphrase, makeUsername, changePageFor } from './passwords.js';
import { twofaSummary, codeForAccount, twofaPolicyFor, attachTotp, attachRecoveryCodes, parseRecoveryCodes, consumeRecoveryCode } from './twofa-core.js';
import * as M from './vault-model.js';
import { h, swap, icon, btn, link, iconBtn, field, select, tick, form, dialog, ask, toast, copy, avatar, plural, day, when, ago, fail, words, download, applyTheme, nameOf, typeOf, TYPES } from './ui.js';

const local = {
  get: (k) => new Promise((r) => chrome.storage.local.get(k, (o) => r(o[k]))),
  set: (k, v) => new Promise((r) => chrome.storage.local.set({ [k]: v }, r)),
  del: (k) => new Promise((r) => chrome.storage.local.remove(k, r)),
};
const session = {
  get: (k) => new Promise((r) => chrome.storage.session.get(k, (o) => r(o[k]))),
  set: (k, v) => new Promise((r) => chrome.storage.session.set({ [k]: v }, r)),
  remove: (k) => new Promise((r) => chrome.storage.session.remove(k, r)),
};
const $ = (id) => document.getElementById(id);
const show = (el, on) => el.classList.toggle('hidden', !on);
const tell = (msg) => new Promise((r) => chrome.runtime.sendMessage(msg, (x) => r(chrome.runtime.lastError ? null : x)));

// ---- what is on screen ----
let key = null, vault = null, probs = new Map();
let learnedRecipes = {};      // change pages Rekey learned, by site
let recoveryPending = false;  // the recovery key was never marked as saved
let captureQueue = [];        // logins caught while browsing, waiting for a yes
let page = { host: '', tabId: null, can: null }; // the tab you're on
const S = { view: 'list', id: null, edit: false, change: null, q: '', kind: '', shown: new Set(), okUntil: 0, open: '', busy: false };
const VIEWS = { list: 'listView', item: 'itemView', add: 'addForm', fix: 'fixView', gen: 'genView', settings: 'settingsPanel' };

// A lock on the toolbar icon while the vault is locked, the number of leaked passwords when it's open.
const badge = (text) => { try { chrome.action.setBadgeText({ text }); chrome.action.setBadgeBackgroundColor({ color: '#a9327f' }); } catch (_) {} };
const SIDE = location.search === '?side'; if (SIDE) document.documentElement.classList.add('side'); // shown next to the table on the vault page
const live = () => vault.accounts.filter((a) => !a.archived);

// ---- boot ----
applyTheme();
init();
async function init() {
  for (const [id, f] of [['setupForm', createVault], ['unlockForm', unlock], ['recForm', unlockWithRecovery], ['rmForm', saveNewMaster]]) $(id).onsubmit = async (e) => { e.preventDefault(); const b = e.target.querySelector('[type=submit]'); if (b.disabled) return; b.disabled = true; try { await f(); } finally { b.disabled = false; } };
  $('mp1').oninput = () => { const v = $('mp1').value, s = scorePassword(v); $('mpMeter').className = 'meter s' + (v ? s.score : 0); $('mpMeter').firstElementChild.style.width = v ? 12 + s.score * 22 + '%' : 0; $('mpStrength').textContent = v ? s.label + (s.score < 2 ? '. Make it longer, or add another word.' : '.') : 'A few unrelated words work well.'; };
  $('forgotLink').onclick = () => { showGate('recoveryView'); $('recInput').focus(); };
  $('backToUnlock').onclick = showUnlock;
  const meta = await local.get('meta');
  if (!meta) { showGate('setupView'); $('mp1').focus(); return; }
  const sk = await session.get('sk');
  if (sk && !isExpired(await session.get('unlockedAt'), await lockMinutes())) {
    try { key = await importKeyB64(sk); vault = await decryptJSON(key, await local.get('vault')); takeSnap(); await session.set('unlockedAt', Date.now()); return openApp(); } catch (_) { /* fall through to unlock */ }
  }
  if (sk) await session.remove('sk');
  showUnlock();
}
const lockMinutes = async () => (await local.get('lockAfterMin')) ?? 30; // 0 = never
function showGate(view) { show($('app'), false); show($('gate'), true); for (const v of ['setupView', 'kitView', 'unlockView', 'recoveryView', 'resetMasterView']) show($(v), v === view); }

// The vault is locked with a random key. That key is locked twice, with the master password and with
// the recovery key, so either one opens it.
async function createVault() {
  const p1 = $('mp1').value, err = $('setupErr');
  if (p1.length < 8) return (err.textContent = 'Use at least 8 characters.');
  if (scorePassword(p1).score < 2) return (err.textContent = 'That one is too easy to guess, and it protects everything. Make it longer.');
  if (p1 !== $('mp2').value) return (err.textContent = "The two don't match.");
  err.textContent = '';
  const dek = await newDek(), salt = randomSaltB64(), recoverySalt = randomSaltB64(), recoveryKey = generateRecoveryKey(), iters = PBKDF2_ITERS;
  const masterWrap = await wrapKey(await deriveKey(p1, salt, iters), dek), recoveryWrap = await wrapKey(await deriveKey(recoveryKey, recoverySalt, iters), dek);
  key = dek; vault = seedVault();
  await local.set('meta', { v: 2, salt, recoverySalt, masterWrap, recoveryWrap, iters });
  await saveVault(); await session.set('sk', await exportKeyB64(dek)); await session.set('unlockedAt', Date.now());
  showRecoveryKit(recoveryKey);
}

// Shown at setup but never a wall: you can go in and save it later, and the list keeps reminding you.
async function showRecoveryKit(recoveryKey) {
  showGate('kitView'); $('kitKey').textContent = recoveryKey; $('kitAck').checked = false;
  await session.set('pendingRecoveryKey', recoveryKey); await local.set('recoveryPending', true);
  $('kitCopy').onclick = () => copy(recoveryKey, 'Recovery key');
  $('kitDownload').onclick = async () => { download('rekey-recovery-key.txt', `Rekey recovery key\nMade ${new Date().toLocaleDateString()}\n\n${recoveryKey}\n\nThis opens your vault if you forget your master password. Print it or keep it somewhere only you can get to. Anyone who has it and your vault can read everything in it.\n`, 'text/plain'); $('kitAck').checked = true; await clearRecoveryPending(); };
  $('kitAck').onchange = async () => { if ($('kitAck').checked) await clearRecoveryPending(); };
  $('kitDone').onclick = () => openApp();
}
async function clearRecoveryPending() { recoveryPending = false; await local.set('recoveryPending', false); await session.remove('pendingRecoveryKey'); }

function showUnlock() { showGate('unlockView'); $('mpUnlock').focus(); }
async function unlock() {
  const err = $('unlockErr'), meta = await local.get('meta'), mp = $('mpUnlock').value;
  if (!meta || !meta.masterWrap) { err.textContent = 'This vault was made by a very old version. Restore a backup, or remove Rekey and add it again.'; return; }
  try {
    key = await unwrapKey(await deriveKey(mp, meta.salt, meta.iters || LEGACY_PBKDF2_ITERS), meta.masterWrap);
    vault = await decryptJSON(key, await local.get('vault')); takeSnap();
    await session.set('sk', await exportKeyB64(key)); await session.set('unlockedAt', Date.now()); await cacheAuthIfSynced(mp);
    $('mpUnlock').value = ''; err.textContent = ''; openApp();
  } catch (_) { err.textContent = "That's not the master password for this vault."; $('mpUnlock').select(); }
}
async function unlockWithRecovery() {
  const meta = await local.get('meta');
  try {
    key = await unwrapKey(await deriveKey(normalizeRecoveryKey($('recInput').value), meta.recoverySalt, meta.iters || LEGACY_PBKDF2_ITERS), meta.recoveryWrap);
    vault = await decryptJSON(key, await local.get('vault')); takeSnap();
    await session.set('sk', await exportKeyB64(key)); await session.set('unlockedAt', Date.now());
    $('recInput').value = ''; $('recErr').textContent = ''; showGate('resetMasterView'); $('rm1').focus();
  } catch (_) { $('recErr').textContent = "That recovery key doesn't open this vault. Check for a missing group."; }
}
async function saveNewMaster() {
  const n1 = $('rm1').value, e = $('rmErr');
  if (n1.length < 8) return (e.textContent = 'Use at least 8 characters.');
  if (scorePassword(n1).score < 2) return (e.textContent = 'That one is too easy to guess. Make it longer.');
  if (n1 !== $('rm2').value) return (e.textContent = "The two don't match.");
  const meta = await local.get('meta'), salt = randomSaltB64();
  await local.set('meta', { ...meta, salt, masterWrap: await wrapKey(await deriveKey(n1, salt, meta.iters || LEGACY_PBKDF2_ITERS), key) });
  $('rm1').value = $('rm2').value = ''; openApp();
}

// ---- saving ----
// The pop-up holds the whole vault while it is open, and other parts of Rekey write to it too. So every
// save reads the stored copy first and keeps whichever copy of each login is newer (0.1.36, 0.1.48).
let snap = [], lastPopupBlob = '', syncingFromDisk = false;
function takeSnap() { snap = JSON.parse(JSON.stringify(vault.accounts || [])); }
function adopt(next) {
  const mine = new Map((vault.accounts || []).map((a) => [a && a.id, a]));
  vault.accounts = (next.accounts || []).map((d) => {
    const p = d && mine.get(d.id); if (!p || p === d) return d;
    const checked = p.secret === d.secret && (!d.status || d.status === 'unknown') ? { status: p.status, breachCount: p.breachCount } : null;
    for (const k of Object.keys(p)) if (!(k in d)) delete p[k];
    return Object.assign(p, d, checked);
  });
  for (const k of Object.keys(next)) if (k !== 'accounts') vault[k] = next[k];
}
function mergeNewer(disk) {
  if (!disk || !vault) return 0;
  const before = new Map((vault.accounts || []).map((a) => [a.id, JSON.stringify(a)])); adopt(mergeVaults(vault, disk));
  return vault.accounts.filter((a) => before.get(a.id) !== JSON.stringify(a)).length;
}
function syncFromDisk(disk) {
  if (!disk || !vault) return;
  const mine = new Map((vault.accounts || []).map((a) => [a && a.id, a])), at = (d) => Date.parse(d || 0) || 0, ts = (a) => Math.max(at(a && a.updatedAt), at(a && a.lastRotated), (a && a.undo && a.undo.at) || 0);
  adopt({ ...disk, accounts: (disk.accounts || []).map((d) => { const p = d && mine.get(d.id); return p && ts(p) > ts(d) ? p : d; }), history: disk.history || vault.history }); takeSnap();
}
async function saveVault() {
  if (!key || !vault) return;
  let merged = 0; stampChanges(snap, vault);
  try { const blob = await local.get('vault'); if (blob && key && vault) merged = mergeNewer(await decryptJSON(key, blob)); } catch (_) {}
  const out = await encryptJSON(key, vault); lastPopupBlob = JSON.stringify(out); await local.set('vault', out); takeSnap();
  if (merged) { try { const cur = (await local.get('changeTrail')) || []; cur.push({ at: new Date().toISOString(), kind: 'popup-save-kept-newer', merged }); while (cur.length > 300) cur.shift(); await local.set('changeTrail', cur); } catch (_) {} }
}
const saved = async (msg, action, run) => { render(); await saveVault(); render(); if (msg) toast(msg, action, run); };
if (chrome.storage && chrome.storage.onChanged) chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area !== 'local' || !ch.vault || !ch.vault.newValue || !key || !vault || JSON.stringify(ch.vault.newValue) === lastPopupBlob) return;
  try { syncFromDisk(await decryptJSON(key, ch.vault.newValue)); syncingFromDisk = true; try { if (!S.edit && S.view !== 'add') render(true); } finally { syncingFromDisk = false; } } catch (_) {}
});

// ---- the frame ----
function openApp() {
  show($('gate'), false); show($('app'), true);
  const put = (id, ic, label, run) => { const b = $(id); b.className = 'icon'; swap(b, icon(ic)); b.title = label; b.setAttribute('aria-label', label); b.onclick = run; };
  put('addToggle', 'plus', 'Add a login', () => { A = null; go('add'); }); put('openVaultBtn', 'out', 'Open the full vault', () => { chrome.runtime.openOptionsPage(); window.close(); }); put('lockBtn', 'lock', 'Lock', lock);
  for (const [id, v] of [['tabVault', 'list'], ['tabFix', 'fix'], ['tabGen', 'gen'], ['settingsToggle', 'settings']]) $(id).onclick = () => go(v);
  const q = $('searchInput'); if (!q.previousElementSibling) q.before(icon('find', 18)); q.value = S.q = '';
  q.oninput = () => { S.q = q.value; drawNotes(); drawList(); };
  $('listView').onkeydown = (e) => {
    const rows = [...document.querySelectorAll('.mine .who, #vaultView .acct>.open')], i = rows.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); (rows[i + 1] || rows[0])?.focus(); } else if (e.key === 'ArrowUp') { e.preventDefault(); (i > 0 ? rows[i - 1] : q).focus(); } else if (e.key === 'Enter' && e.target === q) document.querySelector('#vaultView .acct>.open')?.click();
  };
  Object.assign(S, { view: 'list', id: null, edit: false, change: null }); render(); q.focus();
  const [where, id] = location.hash.slice(1).split('&')[0].split('='); if (SIDE && where) { history.replaceState(null, '', location.pathname + location.search); if (id) { S.id = id; S.view = 'item'; if (where === 'change' && M.find(vault, id)) openChange(M.find(vault, id)); else render(); } else if (VIEWS[where]) go(where); }
  local.get('recoveryPending').then((v) => { recoveryPending = !!v; drawNotes(); });
  local.get('learnedRecipes').then((r) => { learnedRecipes = r || {}; });
  if (M.emptyExpired(vault)) saveVault();
  dropStaleChange(); lookAtPage(); processPendingCaptures(); autoScanUnchecked();
}
async function lock() { await session.remove('sk'); key = null; vault = null; probs = new Map(); S.shown.clear(); S.okUntil = 0; for (const v of ['notes', 'here', 'vaultView', 'itemView', 'addForm', 'fixView', 'genView', 'settingsPanel']) swap($(v)); G.value = ''; badge('🔒'); showUnlock(); }
function go(view, id = null) { if (S.busy) return; Object.assign(S, { view, id, edit: false, change: null }); S.shown.clear(); render(); $('main').scrollTop = 0; if (view === 'list') $('searchInput').focus(); }

// soft: something changed underneath. Never redraws a form you may be typing in.
function render(soft) {
  if (!vault) return;
  // Copies of one login (spotify.com and accounts.spotify.com) are joined. Not while copying in someone
  // else's save: a refresh must never write the vault itself.
  const dd = dedupeAccounts(vault.accounts);
  if (dd.removed > 0 && !syncingFromDisk) { const kept = new Set(dd.accounts.map((a) => a.id)); vault.deleted = [...new Set([...(vault.deleted || []), ...vault.accounts.map((a) => a.id).filter((id) => !kept.has(id))])]; vault.accounts = dd.accounts; saveVault(); }
  probs = M.problems(vault.accounts);
  if (S.view === 'item' && !M.find(vault, S.id)) Object.assign(S, { view: 'list', id: null, edit: false, change: null });
  for (const [v, id] of Object.entries(VIEWS)) show($(id), v === S.view);
  const tab = (id, v, ic, label, n) => { const b = $(id); swap(b, icon(ic, 21), h('span', {}, label), n ? h('b', { 'aria-label': `, ${n} to fix` }, String(n)) : ''); if (v === S.view || (v === 'list' && ['item', 'add'].includes(S.view))) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); };
  tab('tabVault', 'list', 'key', 'Vault'); tab('tabFix', 'fix', 'check', 'Check-up', probs.size); tab('tabGen', 'gen', 'dice', 'Generator'); tab('settingsToggle', 'settings', 'gear', 'Settings');
  const n = M.leakedCount(vault.accounts); badge(n ? String(n) : '');
  drawNotes(); drawHere(); drawList();
  if (S.view === 'item') drawItem(); if (S.view === 'add') drawAdd(); if (S.view === 'fix') drawFix(); if (S.view === 'gen') drawGen(); if (S.view === 'settings' && !soft) drawSettings();
}

// "Ask for my master password before showing this" is set per item in the web vault. It counts here too.
function unlocked(a, run) {
  if (!a.reprompt || Date.now() < S.okUntil) return run();
  const p = field('Master password', { type: 'password', autocomplete: 'current-password' });
  const d = dialog('Confirm it is you', h('p.soft', {}, `You asked to be checked before ${nameOf(a)} is shown.`), form([p.el], 'Continue', async () => { const m = await local.get('meta'); try { await unwrapKey(await deriveKey(p.input.value, m.salt, m.iters || LEGACY_PBKDF2_ITERS), m.masterWrap); } catch (_) { fail("That's not your master password."); } S.okUntil = Date.now() + 300000; d.close(); run(); }, { cancel: () => d.close() })); p.input.focus();
}

// ---- the page you're on ----
const safeHost = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : ''; } catch (_) { return ''; } };
async function getActiveTabInfo() { try { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return { id: t && t.id, url: (t && t.url) || '' }; } catch (_) { return { id: null, url: '' }; } }
async function lookAtPage() {
  const t = await getActiveTabInfo(); page = { host: safeHost(t.url), tabId: t.id, can: null }; if (!page.host || !vault) return drawHere(); drawHere();
  page.can = await sendToTab(t.id, { type: 'rekey_page' }, 1200) || {}; drawHere();
}
const mineHere = () => (page.host ? M.loginsFor(live(), (a) => accountMatchesHost(a, page.host, hostMatchesSite), (l) => (pickFillAccount(l) || {}).acct) : []);
async function fillPage(a, submit) {
  const r = await sendToTab(page.tabId, { type: 'rekey_fill_now', accountId: a.id, submit }, 6000);
  if (r && r.ok) return window.close();
  toast((r && r.message) || (a.suspect ? 'The site rejected this password last time, so Rekey is not filling it.' : "Couldn't fill this page. Copy it instead."));
}
function drawHere() {
  const box = $('here'); if (!vault || !page.host || S.q || /chrome\.google\.com|chromewebstore/.test(page.host)) return swap(box);
  const list = mineHere(), can = page.can || {};
  if (!list.length) return swap(box, h('div.row', {}, h('div.grow', {}, h('h2', {}, page.host), h('p.small.soft', {}, 'Nothing saved for this site.')), btn('Add a login', () => { A = { site: page.host }; go('add'); }, 'small')));
  swap(box, h('h2', {}, page.host), ...list.slice(0, 6).flatMap((a) => {
    const why = probs.get(a.id), pw = M.hasPassword(a), code = a.twofa && twofaPolicyFor(a).canGenerate, label = can.login === 'full' && a.verify !== 'pending' ? 'Sign in' : 'Fill';
    return [h('div.mine', {}, avatar(a), h('button.who', { type: 'button', onclick: () => go('item', a.id) }, h('b', {}, a.username || nameOf(a)), why ? h('small.badt', {}, why.map((w) => w.short).join(', ').replace(/^./, (c) => c.toUpperCase())) : h('small', {}, !pw ? signsIn(a) : !a.username ? 'No username saved' : a.title || (a.site === page.host ? '' : a.site))),
      pw && iconBtn('copy', 'Copy password for ' + (a.username || nameOf(a)), () => unlocked(a, () => copy(a.secret, 'Password'))), pw && can.login && !a.suspect && a.match !== 'never' && btn(label, () => fillPage(a, can.login === 'full'), 'main.small', { title: can.login === 'full' ? 'Fills in this login and presses the sign-in button' : 'Fills in this login' })),
    code ? h('div.mycode', {}, h('span.code', { 'data-code': a.id }, ''), ...codeBits(a)) : null].filter(Boolean);
  })); tickCodes();
}
const signsIn = (a) => (a.authType === 'passkey' ? 'Signs in with a passkey' : a.authType === 'sso' ? `Signs in with ${a.provider || 'another account'}` : a.authType === 'emaillink' ? 'Signs in with an email code' : 'No password saved');

// Live login codes, wherever one is on screen.
const codeBits = (a) => [h('span.ring', { 'data-ring': a.id, 'aria-hidden': 'true' }, h('span')), iconBtn('copy', 'Copy login code', async () => copy(await codeForAccount(a), 'Login code'))];
async function tickCodes() { for (const el of document.querySelectorAll('[data-code]')) { const a = vault && M.find(vault, el.dataset.code); if (!a) continue; try { const c = await codeForAccount(a); el.textContent = c.length === 6 ? c.slice(0, 3) + ' ' + c.slice(3) : c; } catch (_) { el.textContent = 'not available'; } } for (const r of document.querySelectorAll('[data-ring]')) { const a = vault && M.find(vault, r.dataset.ring); if (!a) continue; const left = twofaSummary(a).secondsLeft; r.style.setProperty('--p', String((left / ((a.twofa && a.twofa.period) || 30)) * 100)); r.firstElementChild.textContent = left ?? ''; } }
setInterval(tickCodes, 1000);

// ---- notes at the top: only things that need you ----
function drawNotes() {
  if (!vault) return; const out = [], c = captureQueue[0], draft = vault.accounts.find((a) => a.draftSecret && !a.archived), n = [...probs.values()].filter((w) => w.some((x) => x.kind !== 'draft')).length;
  if (c) out.push(h('div.note.calm', { id: 'captureBanner' }, icon('key'), h('span', {}, `Save your login for ${c.host}?`, h('small', {}, c.username || 'no username')), btn('Save', async () => { captureQueue.shift(); if (!vault.accounts.some((a) => sameLogin(a, c.host, c.username))) vault.accounts.push(newAccount(c.host, c.username || '', c.password)); await saved('Saved'); autoScanUnchecked(); }, 'small', { id: 'capSave' }), iconBtn('close', "Don't save", () => { captureQueue.shift(); drawNotes(); }, { id: 'capSkip' })));
  if (draft) out.push(h('button.note.calm', { type: 'button', onclick: () => go('item', draft.id) }, icon('again'), h('span', {}, `Did ${draft.site} take the new password?`, h('small', {}, 'Both are saved until you say.')), icon('back', 16)));
  else if (n && !S.q) out.push(h('button.note', { type: 'button', onclick: () => go('fix') }, icon('fix'), h('span', {}, `${plural(n, 'password')} to fix`, h('small', {}, summary())), icon('back', 16)));
  if (recoveryPending) out.push(h('button.note.calm', { type: 'button', id: 'recRemind', onclick: reopenRecoveryKit }, icon('key'), h('span', {}, 'Save your recovery key', h('small', {}, 'Without it, a forgotten master password locks you out for good.')), icon('back', 16)));
  swap($('notes'), ...out);
}
const summary = () => { const k = (x) => [...probs.values()].filter((w) => w.some((y) => y.kind === x)).length; return [['leaked', 'leaked'], ['rejected', 'rejected'], ['reused', 'reused'], ['weak', 'weak']].map(([x, t]) => k(x) && `${k(x)} ${t}`).filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase()); };
const sameLogin = (a, site, user) => registrableDomain(a.site) === registrableDomain(site) && String(a.username || '').toLowerCase() === String(user || '').toLowerCase();

// ---- the list ----
const KINDS = [['', 'Everything'], ['login', 'Logins'], ['card', 'Cards'], ['identity', 'Identities'], ['note', 'Notes'], ['fav', 'Favourites']];
function matching() {
  const q = S.q.trim().toLowerCase(), items = (vault.items || []).filter((a) => !a.archived);
  let l = q ? [...filterAccounts(live(), S.q), ...live().filter((a) => String(a.title || '').toLowerCase().includes(q) || String(a.folder || '').toLowerCase().includes(q) || (a.tags || []).some((t) => t.toLowerCase().includes(q))), ...items.filter((a) => [a.title, a.note, a.data && a.data.email, a.data && a.data.brand, a.data && a.data.lastName].some((t) => String(t || '').toLowerCase().includes(q)))] : [...live(), ...items];
  l = [...new Set(l)]; if (S.kind === 'fav') l = l.filter((a) => a.fav); else if (S.kind) l = l.filter((a) => typeOf(a) === S.kind);
  return l.sort((a, b) => (!!b.fav - !!a.fav) || nameOf(a).toLowerCase().localeCompare(nameOf(b).toLowerCase()) || String(a.username || '').localeCompare(String(b.username || '')));
}
function rowSub(a) {
  const why = probs.get(a.id), t = typeOf(a), d = a.data || {};
  if (why) return [h('b' + (M.worst(why) > 1 || M.worst(why) < 0 ? '.w' : ''), {}, why.map((w) => w.short).join(', ').replace(/^./, (c) => c.toUpperCase())), a.username ? ' · ' + a.username : ''];
  return t === 'card' ? [d.brand, d.number && 'ending ' + String(d.number).replace(/\s/g, '').slice(-4)].filter(Boolean).join(' ') || 'Card' : t === 'identity' ? d.email || 'Identity' : t === 'note' ? 'Note' : a.username || (M.hasPassword(a) ? 'No username saved' : signsIn(a));
}
function drawList() {
  if (!vault) return; const box = $('vaultView'), all = [...live(), ...(vault.items || []).filter((a) => !a.archived)];
  if (S.q) swap($('here')); else if (!$('here').firstChild) drawHere();
  if (!all.length) return swap(box, h('div.empty', {}, h('h2', {}, 'Your vault is empty'), h('p', {}, "Sign in to a site and Rekey offers to save it. Or bring over what you have."), btn('Import a file', () => { S.open = 'import'; go('settings'); }, 'main'), btn('Add a login', () => { A = null; go('add'); }), h('p.small', { style: 'margin-top:14px' }, 'Used the website or another browser? ', link('Sign in to sync', () => { S.open = 'sync'; go('settings'); }))));
  const list = matching(), kinds = KINDS.filter(([k]) => !k || (k === 'fav' ? all.some((a) => a.fav) : k !== 'login' ? all.some((a) => typeOf(a) === k) : all.some((a) => typeOf(a) !== 'login')));
  if (S.kind && !kinds.some(([k]) => k === S.kind)) S.kind = '';
  swap(box, h('div.head', {}, h('h2', {}, S.q ? `${plural(list.length, 'match', 'matches')}` : plural(list.length, S.kind === 'login' || !(vault.items || []).length ? 'login' : 'item')), kinds.length > 1 && select('Show', kinds, S.kind, (v) => { S.kind = v; drawList(); })),
    ...(list.length ? list.map((a) => h('div.acct', { 'data-id': a.id }, h('button.open', { type: 'button', onclick: () => go('item', a.id) }, avatar(a), h('span.grow', {}, h('span.t', {}, h('span', {}, nameOf(a)), a.fav && icon('star', 13)), h('span.u', {}, rowSub(a)))),
      a.username && iconBtn('identity', `Copy username for ${nameOf(a)}`, () => copy(a.username, 'Username', false)), typeOf(a) === 'login' && M.hasPassword(a) && iconBtn('copy', `Copy password for ${nameOf(a)}`, () => unlocked(a, () => copy(a.secret, 'Password'))))) : [h('div.empty', {}, h('h2', {}, 'No match'), h('p', {}, `Nothing in your vault for "${S.q}".`), btn('Add a login', () => { A = { site: /\./.test(S.q) ? S.q : '' }; go('add'); }))]));
}

// ---- one item ----
const DOTS = '••••••••••••';
const IDENTITY = { title: 'Title', firstName: 'First name', middleName: 'Middle name', lastName: 'Last name', company: 'Company', email: 'Email', phone: 'Phone', address1: 'Address', address2: 'Address line 2', address3: 'Address line 3', city: 'City', state: 'Province or state', postalCode: 'Postal code', country: 'Country', username: 'Username', ssn: 'Social insurance or security number', passportNumber: 'Passport number', licenseNumber: 'Licence number' };
const PRIVATE = new Set(['ssn', 'passportNumber', 'licenseNumber']);
function secretRow(a, label, k, value, extra) {
  const id = k + a.id, on = S.shown.has(id), low = label.toLowerCase();
  const flip = () => { if (S.shown.delete(id)) return drawItem(); unlocked(a, () => { S.shown.add(id); drawItem(); setTimeout(() => { if (S.shown.delete(id) && vault && S.view === 'item' && !S.edit) drawItem(); }, 30000); }); };
  return h('div.fld', {}, h('div.v', {}, h('dt', {}, label), h('dd.mono', {}, on ? value : DOTS)), extra, iconBtn(on ? 'off' : 'eye', (on ? 'Hide ' : 'Show ') + low, flip), iconBtn('copy', 'Copy ' + low, () => unlocked(a, () => copy(value, label))));
}
const row = (label, value, { copyable = true, extra } = {}) => h('div.fld', {}, h('div.v', {}, h('dt', {}, label), h('dd', {}, value)), extra, copyable && typeof value === 'string' && iconBtn('copy', 'Copy ' + label.toLowerCase(), () => copy(value, label, false)));
const backTo = () => { const on = S.edit || S.change; Object.assign(S, { edit: false, change: null }); if (!on) S.view = 'list'; render(); };
const backBtn = (label = 'Back', run = backTo) => h('button.back', { type: 'button', onclick: run }, icon('back', 18), label);
const patch = (id, p, msg) => { M.edit(vault, id, p); return saved(msg); };

function drawItem() {
  const a = M.find(vault, S.id), box = $('itemView'); if (!a) return;
  if (S.edit) return drawEdit(a, box); if (S.change || a.draftSecret) return drawChange(a, box);
  const type = typeOf(a), login = type === 'login', pw = login && M.hasPassword(a), why = probs.get(a.id), d = a.data || {}, t = login ? twofaSummary(a) : {}, offered = login && !why && M.no2fa(a), past = login ? M.oldPasswords(a) : [], here = login && page.host && page.can && page.can.login && accountMatchesHost(a, page.host, hostMatchesSite) && a.match !== 'never' && !a.suspect, canGen = a.twofa && twofaPolicyFor(a).canGenerate, sample = isSampleAccount(a);
  swap(box, backBtn(),
    h('div.top', {}, avatar(a, true), h('div.grow', {}, h('h1', {}, nameOf(a)), login ? (/\./.test(a.site) ? h('a', { href: 'https://' + a.site, target: '_blank', rel: 'noopener noreferrer' }, a.title ? a.site : 'Open the site') : null) : h('span.mute', {}, TYPES[type])), h('button.icon.star', { type: 'button', 'aria-pressed': String(!!a.fav), 'aria-label': 'Favourite', title: 'Favourite', onclick: () => patch(a.id, { fav: !a.fav }, a.fav ? 'No longer a favourite' : 'Added to favourites') }, icon('star'))),
    sample ? h('section.why.calm', {}, h('h2', {}, 'This is a sample'), h('p', {}, 'It never fills in anywhere. Delete it when you like.')) : null,
    why ? h('section.why', {}, h('h2', {}, why.length === 1 ? "What's wrong" : `What's wrong (${why.length} things)`), h('ul', {}, why.map((w) => h('li', {}, h('span.grow', {}, w.text, w.same && [w.same.map((s, i) => [i ? ', ' : '', link(s.site, () => go('item', s.id))]), '.']), link('Ignore', () => patch(a.id, { ignore: [...(a.ignore || []), w.kind] }, 'Ignored. You can undo it in Check-up.'), { class: 'link quiet', 'aria-label': 'Ignore: ' + w.short })))), pw && h('div.row', {}, btn('Change this password', () => openChange(a), 'main'), a.suspect && btn("It's right", () => patch(a.id, { suspect: undefined, suspectAt: undefined }, 'Okay. Rekey fills it again.')))) : null,
    a.prevSecret && a.verify === 'pending' ? h('section.why.calm', {}, h('h2', {}, 'Did the new password work?'), h('p', {}, 'Sign in once to be sure. The old password is still saved here in case.'), h('div.row', {}, btn('It works', () => { vault.history = markReceiptVerified(vault.history, a.id); patch(a.id, { verify: 'ok' }, 'Good. The old one is under Old passwords.'); }, 'main'), btn('Put the old one back', () => { M.put(vault, { ...revertRotation(a), status: 'unknown', breachCount: 0 }); saved('The old password is back').then(autoScanUnchecked); }))) : a.verify === 'reverted' ? h('p.offer', {}, "The last change didn't take, so your previous password is back in place. You're not locked out.") : null,
    here ? h('div.row', { style: 'margin-bottom:14px' }, btn(page.can.login === 'full' ? 'Sign in here' : 'Fill it in here', () => fillPage(a, page.can.login === 'full'), why ? '' : 'main'), page.can.login === 'full' && btn('Fill only', () => fillPage(a, false))) : null,
    type === 'identity' && page.can && page.can.fields > 2 ? h('div.row', { style: 'margin-bottom:14px' }, btn('Fill this page', async () => { const r = await sendToTab(page.tabId, { type: 'rekey_fill_identity', fields: { firstName: d.firstName, lastName: d.lastName, email: d.email, phone: d.phone, company: d.company, address1: d.address1, address2: d.address2, city: d.city, region: d.state, postalCode: d.postalCode, country: /^[A-Za-z]{2}$/.test(d.country || '') ? d.country : undefined, countryName: d.country, username: d.username } }, 4000, { frameId: 0 }); toast(r && r.filled ? `Filled ${plural(r.filled, 'box', 'boxes')}. Check them before you send.` : 'Found no boxes to fill on this page.'); }, 'main')) : null,
    h('dl.fields', {},
      login ? [a.username ? row('Username', a.username) : null, pw ? secretRow(a, 'Password', 'p', a.secret, h('span.str.s' + scorePassword(a.secret).score, {}, scorePassword(a.secret).label)) : row('Password', signsIn(a), { copyable: false }),
        canGen ? h('div.fld', {}, h('div.v', {}, h('dt', {}, 'Login code'), h('dd.code', { 'data-code': a.id }, '')), codeBits(a)) : a.twofa ? row('Login code', 'Kept on your phone for this account', { copyable: false }) : null,
        t.total ? h('div.fld', {}, h('div.v', {}, h('dt', {}, 'Recovery codes for this site'), h('dd', {}, `${t.remaining} of ${t.total} left`, t.low ? h('span.badt', {}, '. Get a new set from the site.') : '')), btn('View', () => unlocked(a, () => codesDialog(a)), 'small')) : null,
        (a.loginHosts || []).map((s) => row('Also used on', s, { copyable: false, extra: iconBtn('close', 'Stop using it on ' + s, () => patch(a.id, { loginHosts: a.loginHosts.filter((x) => x !== s) }, 'Removed')) }))] : null,
      type === 'card' ? [d.cardholderName && row('Name on card', d.cardholderName), d.number && secretRow(a, 'Card number', 'n', String(d.number).replace(/\s/g, '').replace(/(.{4})(?=.)/g, '$1 ')), (d.expMonth || d.expYear) && row('Expires', `${String(d.expMonth || '').padStart(2, '0')}/${d.expYear || ''}`), d.code && secretRow(a, 'Security code', 'c', d.code)] : null,
      type === 'identity' ? Object.entries(IDENTITY).map(([k, l]) => d[k] && (PRIVATE.has(k) ? secretRow(a, l, 'i' + k, d[k]) : row(l, d[k]))) : null,
      a.note ? row(type === 'note' ? 'Text' : 'Note', a.note) : null, (a.fields || []).map((f, i) => (f.hidden === false ? row(f.name, f.value) : secretRow(a, f.name, 'x' + i, f.value))),
      a.folder ? row('Folder', a.folder, { copyable: false }) : null, a.tags && a.tags.length ? row('Tags', a.tags.join(', '), { copyable: false }) : null, (a.files || []).length ? row('Files', `${plural(a.files.length, 'file')}. Open them in the web vault.`, { copyable: false }) : null, pw ? row('Password last changed', ago(passwordAgeDays(a)), { copyable: false }) : null),
    offered ? h('p.offer', {}, `${a.site} offers 2FA with ${offered.ways.filter((w) => /app|key/.test(w)).join(' or ')}, and none is saved here. `, offered.help && h('a', { href: offered.help, target: '_blank', rel: 'noopener noreferrer' }, 'How to turn it on'), offered.help && ' · ', link('I use it already', () => patch(a.id, { has2fa: true }, 'Got it'))) : null,
    h('div.acts', {}, pw && !why && btn('Change password', () => openChange(a)), btn('Edit', () => unlocked(a, () => { S.edit = true; drawItem(); })), btn('Delete', () => { const t = M.remove(vault, a.id); S.view = 'list'; saved(`${nameOf(a)} is in the trash for 30 days`, 'Undo', () => { const b = M.restore(vault, t); go('item', b.id); saved('It is back'); }); }, 'bad')),
    past.length ? h('details', {}, h('summary', {}, `Old passwords (${past.length})`), h('dl.fields', {}, past.map((p, i) => { const id = 'o' + i + a.id, v = h('dd.mono', {}, DOTS); return h('div.fld', {}, h('div.v', {}, h('dt', {}, p.at ? 'Replaced ' + day(p.at) : 'Before that'), v), iconBtn('eye', 'Show or hide old password ' + (i + 1), () => unlocked(a, () => { v.textContent = v.textContent === DOTS ? p.secret : DOTS; })), iconBtn('copy', 'Copy old password ' + (i + 1), () => unlocked(a, () => copy(p.secret, 'Old password'))), h('span', { hidden: true }, id)); }))) : null,
    login && !sample ? h('details', {}, h('summary', {}, 'How Rekey uses this login'),
      h('div.opt', {}, h('span', {}, 'Fill it in'), select('Fill it in', [['', 'Anywhere on this site'], ['host', 'Only this exact address'], ['never', 'Never']], a.match || '', (v) => patch(a.id, { match: v || undefined }, 'Saved'))),
      h('div.opt', {}, h('span', {}, 'You sign in with'), select('You sign in with', SIGNIN, signinOf(a), (v) => setSignin(a, v))),
      h('div.opt', {}, h('span', {}, 'Used on another address too'), link('Add', () => addHostDialog(a))),
      pw ? h('div.opt', {}, h('span', {}, "This site's change-password page"), link(learnedRecipes[normalizeDomain(a.site)] ? 'Show it again' : 'Show Rekey', () => teachPage(a))) : null) : null,
    h('p.small.mute.dates', {}, `Added ${day(a.addedAt)}` + (a.updatedAt ? `. Edited ${day(a.updatedAt)}.` : '.'))); tickCodes();
}
const SIGNIN = [['password', 'A password'], ['emaillink', 'An email code or link'], ['passkey', 'A passkey'], ...['Google', 'Apple', 'Microsoft', 'GitHub', 'Facebook'].map((p) => ['sso:' + p, p])];
const signinOf = (a) => (a.authType === 'sso' ? 'sso:' + (SIGNIN.some(([v]) => v === 'sso:' + a.provider) ? a.provider : 'Google') : a.authType || 'password');
function setSignin(a, v) { const sso = v.startsWith('sso:'); return patch(a.id, { authType: sso ? 'sso' : v, provider: sso ? v.slice(4) : undefined }, 'Saved'); }
function codesDialog(a) { const set = a.recoveryCodes, d = dialog('Recovery codes for ' + a.site, h('p.soft', {}, 'Press one after you use it, so the count stays right.'), h('div.lines', {}, set.codes.map((c) => h('div.line.mono', {}, c.used ? h('s.mute', {}, c.code) : link(c.code, () => { patch(a.id, { recoveryCodes: consumeRecoveryCode(set, c.code) }, 'Crossed off'); d.close(); })))), h('div.acts', {}, btn('Close', () => d.close()))); }
function addHostDialog(a) {
  const f = field('Address', { placeholder: 'login.example.com', inputmode: 'url', value: page.host && !accountMatchesHost(a, page.host, hostMatchesSite) ? page.host : '' }), d = dialog('Use this login on another address', h('p.soft', {}, `Rekey will offer your ${nameOf(a)} login there too. Only add an address you know belongs to them.`), form([f.el], 'Add it', async () => {
    const host = f.input.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0]; if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) fail("That doesn't look like a website address.");
    M.put(vault, linkLoginHost(a, host)); d.close(); await saved('Added');
  }, { cancel: () => d.close() })); f.input.focus();
}

// ---- add and edit ----
let A = null; // what the add form starts with
function loginFields(a, id = {}) {
  const site = field('Website', { value: a.site || '', placeholder: 'example.com', inputmode: 'url', id: id.site }), user = field('Username or email', { value: a.username || '', id: id.user }), pw = field('Password', { value: a.secret || '', class: 'mono', id: id.pass }), said = h('p.hint'), otp = field('Two-factor setup or recovery codes', { rows: '2', class: 'mono' }, a.twofa || a.recoveryCodes ? 'Already saved for this login. Paste here only to replace them.' : "Paste the setup code behind the QR code, the site's recovery codes, or both."), note = field('Note', { rows: '2', value: a.note || '' }), title = field('Name', { value: a.title || '', placeholder: 'Optional. The website is used if empty.' }); let okCritical = false;
  const hint = () => { const r = ruleFor(site.input.value), v = pw.input.value; said.textContent = [v && `Strength: ${scorePassword(v).label.toLowerCase()}.`, r && ruleInWords(r) && `This site asks for ${ruleInWords(r)}.`].filter(Boolean).join(' '); }; site.input.oninput = hint; pw.input.oninput = hint; hint();
  const make = () => { pw.input.value = makePassword({ rule: ruleFor(site.input.value) }); M.remember(vault, pw.input.value); hint(); };
  return { els: [site.el, user.el, h('div.row', {}, link('Make one up', async () => { user.input.value = await makeUsername(); }, { class: 'link quiet' })), pw.el, h('div.row', {}, link('Make a strong one', make, { id: id.gen, class: 'link quiet' })), said, h('details', { open: !!(a.title || a.note) }, h('summary', {}, 'Login code, name and note'), otp.el, title.el, note.el)], first: site.input,
    read() {
      const clean = normalizeDomain(site.input.value) || site.input.value.trim(); if (!clean) fail('Which website is this for?');
      const out = { site: clean, username: user.input.value.trim(), secret: pw.input.value, title: title.input.value.trim() || undefined, note: note.input.value.trim() || undefined }, text = otp.input.value.trim(); if (!text) return out;
      const uri = text.match(/otpauth:\/\/\S+/i), looks = text.split('\n').filter((l) => /^[A-Z2-7\s-]+=*$/i.test(l) && l.replace(/[\s=-]/g, '').length >= 16), lone = !uri && looks.length === 1 ? looks[0] : null; let got = false;
      if (uri || lone) {
        const base = { ...a, ...out }, policy = twofaPolicyFor(base);
        if (!policy.canGenerate && !okCritical) { okCritical = true; fail(`${clean} is an account you can't afford to lose. Its login codes are safer on your phone than next to its password. Press the button again to keep them here anyway.`); }
        const r = attachTotp(base, uri ? uri[0] : lone, { force: true }); if (!r.ok) fail(r.reason); out.twofa = r.account.twofa; if (!policy.canGenerate) out.twofaTier = 'standard'; got = true;
      }
      const rest = text.replace(uri ? uri[0] : lone || '', ' '); if (parseRecoveryCodes(rest).length >= 2) { out.recoveryCodes = attachRecoveryCodes({}, rest, { source: clean }).account.recoveryCodes; got = true; }
      if (!got) fail("That doesn't look like a setup code or recovery codes. Check what you pasted."); return out;
    } };
}
function otherFields(type, a) {
  const d = a.data || {}, fs = {}, title = field('Name', { value: a.title || '', placeholder: { card: 'Everyday Visa', identity: 'Me, at home', note: 'Alarm code' }[type] }), note = field(type === 'note' ? 'Text' : 'Note', { rows: type === 'note' ? '7' : '2', value: a.note || '' }), add = (k, label, props) => { fs[k] = field(label, { value: d[k] || '', ...props }); return fs[k].el; };
  const mid = type === 'card' ? [add('cardholderName', 'Name on card'), add('number', 'Card number', { inputmode: 'numeric', class: 'mono' }), h('div.row', { style: 'flex-wrap:nowrap' }, add('expMonth', 'Month', { inputmode: 'numeric', maxlength: '2', placeholder: '12' }), add('expYear', 'Year', { inputmode: 'numeric', maxlength: '4', placeholder: '2030' }), add('code', 'Code', { inputmode: 'numeric', maxlength: '4', class: 'mono' }))]
    : type === 'identity' ? [['firstName', 'lastName', 'email', 'phone', 'address1', 'city', 'state', 'postalCode', 'country'].map((k) => add(k, IDENTITY[k])), h('details', {}, h('summary', {}, 'More details'), Object.keys(IDENTITY).filter((k) => !fs[k]).map((k) => add(k, IDENTITY[k])))] : [];
  return { els: [title.el, mid, note.el], first: title.input, read() { const data = { ...d }; for (const [k, f] of Object.entries(fs)) { const v = f.input.value.trim(); if (v) data[k] = v; else delete data[k]; } const out = { title: title.input.value.trim(), note: note.input.value.trim() || undefined, data }; if (!out.title && !out.note && !Object.keys(data).length) fail('Fill in at least one thing.'); if (!out.title) out.title = type === 'identity' ? [data.firstName, data.lastName].filter(Boolean).join(' ') || 'Identity' : TYPES[type]; return out; } };
}
function drawAdd(type = 'login') {
  const box = $('addForm'), from = A || (page.host && !mineHere().length ? { site: page.host } : {}), f = type === 'login' ? loginFields(from, { site: 'fSite', user: 'fUser', pass: 'fPass', gen: 'fGen' }) : otherFields(type, {});
  const fm = form(f.els, 'Save', async () => { type === 'login' ? await addAccount(f.read()) : (M.put(vault, { id: M.uid('i'), type, addedAt: new Date().toISOString(), ...f.read() }), go('list'), await saved('Saved')); }, { cancel: () => go('list') });
  fm.querySelector('[type=submit]').id = 'fSave'; fm.querySelector('.err').id = 'addErr';
  swap(box, h('h1', {}, 'Add'), h('div.kinds', {}, Object.entries(TYPES).map(([k, t]) => h('button', { type: 'button', 'aria-pressed': String(k === type), onclick: () => drawAdd(k) }, t))), fm); f.first.focus();
}
async function addAccount({ site, username, secret, ...rest }) {
  if (!secret && !rest.twofa) fail('Enter a password, or press Make a strong one.');
  // Already there? Say so instead of adding a second copy without a word (15 Nov 2026).
  const root = registrableDomain(site), twin = vault.accounts.find((a) => (a.authType || 'password') === 'password' && !isSampleAccount(a) && registrableDomain(a.site) === root && String(a.username || '').toLowerCase() === username.toLowerCase() && (!a.secret || a.secret === secret));
  const acct = twin ? M.edit(vault, twin.id, { ...rest, ...(twin.secret ? {} : { secret }) }) : M.put(vault, { ...newAccount(site, username, secret), ...rest });
  A = null; go('list'); await saved(twin ? `Already saved as ${twin.site}, so no second copy was made` : 'Saved', 'Open', () => go('item', acct.id)); if (!twin) autoScanUnchecked();
}
function drawEdit(a, box) {
  const type = typeOf(a), f = type === 'login' ? loginFields(a) : otherFields(type, a), done = () => { S.edit = false; render(); };
  swap(box, backBtn('Back without saving', done), h('h1', {}, 'Edit'), form(f.els, 'Save', async () => { const p = f.read(), changed = 'secret' in p && p.secret !== a.secret; M.edit(vault, a.id, { ...p, sample: undefined }); S.edit = false; await saved(changed ? 'Saved here. The site still needs to have it too.' : 'Saved'); if (changed) autoScanUnchecked(); }, { cancel: done }));
}

// ---- changing a password ----
// The new password is in the vault, next to the old one, BEFORE anything is sent. Closing this window at
// any point loses nothing, and the old one stays in place until the site took the new one.
function openChange(a) { unlocked(a, () => { S.view = 'item'; S.id = a.id; S.change = { pw: makePassword({ rule: ruleFor(a.site) }), said: '', fail: '' }; render(); $('main').scrollTop = 0; }); }
// A page we TRUST for this site: one Rekey learned from a change that worked, or one on our own checked
// list. Never a guessed address. Only these are ever changed automatically.
function trustedChangeUrl(acct) {
  const learned = learnedRecipes[normalizeDomain(acct.site)];
  return (learned && learned.changePasswordUrl) || changePasswordUrlForSite(acct.site) || null;
}
const onItsSite = (a) => !!(page.tabId && page.host && hostMatchesSite(page.host, a.site));
function drawChange(a, box) {
  const c = S.change || (S.change = { pw: a.draftSecret, said: '', fail: '' }), site = normalizeDomain(a.site) || a.site, rule = ruleFor(a.site), asks = rule && ruleInWords(rule), manual = manualChangeForSite(a.site), started = !!a.draftSecret, auto = !started && !c.fail && !manual && (onItsSite(a) && page.can && page.can.change || !!trustedChangeUrl(a)), reset = resetUrlForSite(a.site);
  const stop = async () => { M.cancelChange(vault, a.id); await session.remove('pendingManual'); S.change = null; await saved('Your old password is still the current one'); };
  const head = [backBtn('Back', () => { if (S.busy) return; S.change = null; if (started) S.view = 'list'; render(); }), h('h1', {}, started ? `Did ${site} take it?` : `New password for ${site}`)];
  if (S.busy) return swap(box, h('h1', {}, `Changing it on ${site}`), h('p.said', { role: 'status' }, c.said), h('p.small.mute', { style: 'margin-top:10px' }, 'Keep this window open. Your old password stays saved either way.'));
  if (started) return swap(box, ...head, c.fail && h('p.said.soft', {}, c.fail), h('code.pw', {}, a.draftSecret), h('ol.steps', {}, (manual ? ['Sign in if it asks. Microsoft may email you a code first.', 'Press Fill new password on the Rekey card there, or paste it. There are two boxes and no box for the old one.', 'Save it on their page.'] : [`On ${site}, open your account settings.`, 'Look for Password or Security.', 'Paste the new password and save it there.']).map((t) => h('li', {}, t))),
    h('div.acts', {}, btn('Yes, save it', () => finishManual(a), 'main', { id: 'pmSave' }), btn('No, keep the old one', stop, '', { id: 'pmNo' })), h('div.row', { style: 'margin-top:14px;gap:16px' }, link('Copy it again', () => copy(a.draftSecret, 'New password'), { id: 'pmCopy' }), link(`Open ${site} again`, () => openForChange(a))), reset && h('p.offer', {}, "Can't get in? ", h('a', { href: reset, target: '_blank', rel: 'noopener noreferrer' }, 'Reset it by email instead'), '.'));
  swap(box, ...head, asks && h('p.soft', {}, `${site} asks for ${asks}.`), h('code.pw', {}, c.pw), h('div.row', { style: 'margin-top:8px' }, link('Another one', () => { c.pw = makePassword({ rule }); drawItem(); })),
    c.fail && h('p.said', {}, c.fail), c.mark && h('div.acts', {}, btn(c.mark.label, async () => { S.change = null; await setSignin(a, c.mark.value); }), btn('It does have a password', () => { c.mark = null; drawItem(); })),
    !c.mark && (auto ? [h('p.said.soft', {}, `Rekey can do this one: it ${onItsSite(a) && page.can && page.can.change ? 'fills in the form on this page' : `opens ${site}'s password page in the background`}, puts in both passwords and waits for the site to confirm. If it isn't sure, it asks you.`), h('div.acts', {}, btn('Change it for me', () => changeForMe(a), 'main rotate'), btn("I'll do it", () => openForChange(a)))]
      : [h('p.said.soft', {}, manual ? `${site} passwords are changed in ${manual.label}. Rekey copies the new one and opens that page.` : `Rekey copies it and opens ${changePageFor(a) ? `${site}'s password page` : site}. You paste it in, and come back here to say it worked.`), h('div.acts', {}, btn(`Copy it and open ${manual ? 'the page' : site}`, () => openForChange(a), 'main', { id: 'hoOpen' }))]));
}
const progress = (t) => { if (S.change) { S.change.said = t; if (S.view === 'item') drawItem(); } };

// Opening a tab closes this window, so everything is saved first. The new password waits in the vault,
// and the page's own Rekey card can fill it in.
async function openForChange(acct) {
  const pw = acct.draftSecret || (S.change && S.change.pw), manual = manualChangeForSite(acct.site), domain = normalizeDomain(acct.site);
  M.remember(vault, pw); M.startChange(vault, acct.id, pw); await saveVault(); await stashPendingManual(acct, pw); await copy(pw, 'New password');
  let url = manual ? manual.url : null; // curated hand-off page wins: the tab you're on is not where the form is
  if (!url) url = trustedChangeUrl(acct) || changePageFor(acct) || (onItsSite(acct) ? null : 'https://' + domain + '/');
  if (!url) { render(); return toast('Copied. Paste it on this page, then come back here.'); }
  render(); try { chrome.tabs.create({ url, active: true }); } catch (_) {}
}
async function stashPendingManual(acct, newPw) { if (key) await session.set('pendingManual', await encryptJSON(key, { accountId: acct.id, site: acct.site, newPw, ts: Date.now() })); }
// The page already saved it, or it's from another day: don't ask about it any more.
async function dropStaleChange() {
  const blob = await session.get('pendingManual'); if (!blob || !key) return; let pm; try { pm = await decryptJSON(key, blob); } catch (_) { return session.remove('pendingManual'); }
  const a = vault && vault.accounts.find((x) => x.id === pm.accountId); if (!pm.ts || Date.now() - pm.ts > 7200000 || !a || a.secret === pm.newPw) await session.remove('pendingManual');
}
async function finishManual(a) {
  const pw = a.draftSecret; M.finishChange(vault, a.id); const man = manualChangeForSite(a.site);
  // The same sign-in saved under the change page's own domain (live.com next to microsoft.com) moves too,
  // or the sign-in page keeps filling the old password (0.1.21).
  if (man) { const mh = safeHost(man.url), un = String(a.username || '').toLowerCase(); for (const b of vault.accounts.slice()) { if (b.id === a.id || isSampleAccount(b) || !M.hasPassword(b) || b.secret === pw) continue; const ub = String(b.username || '').toLowerCase(), theirs = manualChangeForSite(b.site); if (((mh && hostMatchesSite(mh, b.site)) || (theirs && theirs.url === man.url)) && (!ub || !un || ub === un)) M.finishChange(vault, b.id, pw); } }
  await session.remove('pendingManual'); S.change = null; await saved('Saved. The old one is kept until you sign in with the new one.');
}

// ---- letting Rekey do it ----
function waitForTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    let settled = false; const finish = () => { if (settled) return; settled = true; clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); setTimeout(resolve, 900); };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') finish(); }, timer = setTimeout(finish, timeout); chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (t) => { if (!chrome.runtime.lastError && t && t.status === 'complete') finish(); });
  });
}
function sendToTab(tabId, msg, timeout = 15000, only = {}) {
  return new Promise((resolve) => { let done = false; const end = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } }, timer = setTimeout(() => end(null), timeout); try { chrome.tabs.sendMessage(tabId, msg, only, (r) => end(chrome.runtime.lastError ? null : r)); } catch (_) { end(null); } });
}
const failReason = (res) => (!res ? "The page didn't answer." : res.stage === 'locate' || res.stage === 'notfound' ? "Rekey couldn't find the change-password form. You may need to sign in there first." : res.stage === 'filled' ? 'The page changed the password as it was typed in, so nothing was sent.' : res.refused ? "The site didn't accept it. Your old password is unchanged." : res.message || "That didn't work.");
async function persistLearned() { try { await local.set('learnedRecipes', learnedRecipes); } catch (_) {} }
async function learnFromTab(tabId, host, direct) {
  try { let l = null; if (direct) { const [o] = await chrome.scripting.executeScript({ target: { tabId }, func: learnRecipe }); l = o && o.result; } else l = await sendToTab(tabId, { type: 'rekey_learn' }); if (l && l.ok && l.recipe) { learnedRecipes = recordSuccess(learnedRecipes, host, l.recipe); await persistLearned(); } } catch (_) { /* learning is a bonus */ }
}
// Runs the change. Never touches the vault. ok means the site confirmed it, and `used` is what its box held.
async function runChange(acct, pw, onStep) {
  const domain = normalizeDomain(acct.site), recipe = learnedRecipes[domain] || recipeForSite(acct.site); let tab = null, keep = false;
  try {
    if (page.can && page.can.change && onItsSite(acct)) {
      onStep(`Filling in the form on ${page.host}`); let res; try { const [o] = await chrome.scripting.executeScript({ target: { tabId: page.tabId }, func: rotateInPage, args: [recipe, acct.secret, pw] }); res = o && o.result; } catch (_) { res = await sendToTab(page.tabId, { type: 'rekey_rotate', recipe, currentSecret: acct.secret, newSecret: pw }, 24000); } // no one-time permission here: the page's own Rekey script does it
      if (!res) return { ok: false, sent: true };
      if (res && res.ok) await learnFromTab(page.tabId, domain, true); else if (res && res.stage) { learnedRecipes = recordFailure(learnedRecipes, domain, res.stage); persistLearned(); } return res || { ok: false };
    }
    const url = trustedChangeUrl(acct); if (!url) return { ok: false, stage: 'nourl', message: 'Rekey has no checked change page for this site.' };
    onStep(`Opening ${domain}`); tab = await new Promise((r) => chrome.tabs.create({ url, active: false }, r)); await waitForTabComplete(tab.id); onStep(`Changing it on ${domain}`);
    const res = await sendToTab(tab.id, { type: 'rekey_rotate', recipe, currentSecret: acct.secret, newSecret: pw }, 24000);
    if (res && res.ok) await learnFromTab(tab.id, domain, false); else if (res && res.stage) { learnedRecipes = recordFailure(learnedRecipes, domain, res.stage); persistLearned(); }
    keep = !res || res.stage === '2fa' || (res.stage === 'verify' && !res.refused); return { ...(res || { ok: false }), tabId: keep ? tab.id : null, sent: !res };
  } catch (e) { return { ok: false, stage: 'error', message: "Rekey can't work on that page. Do this one yourself." }; }
  finally { if (tab && !keep) { try { chrome.tabs.remove(tab.id); } catch (_) {} } }
}
async function changeForMe(a) {
  const c = S.change, pw = c.pw; S.busy = true; c.said = 'Saving both passwords first'; render();
  M.remember(vault, pw); M.startChange(vault, a.id, pw); await saveVault(); let r = { ok: false }; try { r = await runChange(a, pw, progress); } finally { S.busy = false; }
  if (r.ok) { M.finishChange(vault, a.id, r.used || pw); S.change = null; const next = nextLeaked(a.id); return saved(`Changed on ${normalizeDomain(a.site)}. The old one is kept until you sign in.`, next && 'Fix the next one', () => openChange(next)); }
  const unsure = r.stage === '2fa' || (r.stage === 'verify' && !r.refused) || r.sent;
  if (unsure) { // It may have gone through. Keep both and ask, never guess.
    if (r.used && r.used !== pw) M.startChange(vault, a.id, r.used); S.change = { pw: r.used || pw, said: '', fail: r.stage === '2fa' ? 'The site wants a code from you. Finish it on the page, then tell Rekey here.' : "The site didn't clearly say yes or no. Look at its page, then tell Rekey." }; await saved(); if (r.tabId) { try { chrome.tabs.update(r.tabId, { active: true }); } catch (_) {} } return;
  }
  M.cancelChange(vault, a.id); const mark = r.stage === 'sso' ? { label: `Yes, with ${r.provider || 'Google'}`, value: 'sso:' + (r.provider || 'Google') } : r.stage === 'passkey' ? { label: 'Yes, a passkey', value: 'passkey' } : r.stage === 'passwordless' ? { label: 'Yes, an email code', value: 'emaillink' } : null;
  S.change = { pw, said: '', mark, fail: mark ? { sso: `This page signs in with ${r.provider || 'another account'}, so there may be no password to change here. Is that how you sign in?`, passkey: 'This looks like it uses a passkey. Is that how you sign in?', passwordless: 'This page signs in with a code by email. Is that how you sign in?' }[r.stage] : failReason(r) }; await saved();
}
const nextLeaked = (not) => live().find((a) => a.id !== not && M.hasPassword(a) && !a.draftSecret && (probs.get(a.id) || []).some((w) => w.kind === 'leaked'));

// One after another through the ones Rekey can do. The rest are listed with the reason.
async function bulkRotate(targets) {
  S.busy = true; const box = $('fixView'), says = new Map(targets.map((a) => [a.id, h('span.end', {}, 'waiting')])); let ok = 0;
  const head = h('p.soft', {}, 'One at a time. Keep this window open.'); swap(box, h('h1', {}, `Changing ${plural(targets.length, 'password')}`), head, h('div.lines', {}, targets.map((a) => h('div.line', {}, avatar(a), h('span.grow', {}, h('b', {}, nameOf(a)), h('small', {}, a.username)), says.get(a.id)))));
  for (const t of targets) {
    const a = M.find(vault, t.id), el = says.get(t.id); if (!a) continue; const pw = makePassword({ rule: ruleFor(a.site) }); M.remember(vault, pw); M.startChange(vault, a.id, pw); await saveVault();
    const r = await runChange(a, pw, () => { el.textContent = 'working on it'; });
    if (r.ok) { M.finishChange(vault, a.id, r.used || pw); ok++; el.textContent = 'changed'; el.className = 'end goodt'; }
    else if (r.stage === '2fa' || (r.stage === 'verify' && !r.refused) || r.sent) { if (r.used && r.used !== pw) M.startChange(vault, a.id, r.used); el.textContent = 'needs you'; } else { M.cancelChange(vault, a.id); el.textContent = r.stage === 'locate' ? 'sign in there first' : r.refused ? 'site said no' : 'do it by hand'; }
    await saveVault();
  }
  S.busy = false; probs = M.problems(vault.accounts); head.textContent = `Changed ${ok} of ${targets.length}. Each old password is kept until you sign in with the new one.`; box.append(h('div.acts', {}, btn('Done', () => go('fix'), 'main')));
}
// For a site Rekey can't change by itself: you open its real change page, Rekey remembers where the form is.
async function teachPage(a) {
  const site = normalizeDomain(a.site); if (!onItsSite(a)) return toast(`Open ${site}'s change-password page in this tab first, then try again.`);
  let l = null; try { const [o] = await chrome.scripting.executeScript({ target: { tabId: page.tabId }, func: learnRecipe }); l = o && o.result; } catch (_) { return toast("Couldn't read this page. Reload it and try again."); }
  if (!l || !l.ok || !l.recipe) return toast("There's no change-password form on this page. Go to the one with a New password box.");
  learnedRecipes = recordSuccess(learnedRecipes, a.site, l.recipe); await persistLearned(); toast(`Got it. Next time Rekey goes straight to this page for ${site}.`); drawItem();
}

// ---- leak check: only the first 5 characters of a hash are sent ----
async function checkLeaks(targets, onStep) {
  const seen = new Map(); let done = 0, failed = 0, changed = false;
  for (const a of targets) {
    if (!vault || !key) return null; const secret = a.secret; let n = null;
    try { const { prefix, suffix } = await pwnedParts(secret); if (!seen.has(prefix)) { const r = await fetch('https://api.pwnedpasswords.com/range/' + prefix, { headers: { 'Add-Padding': 'true' } }); if (!r.ok) throw new Error(r.status); seen.set(prefix, await r.text()); } n = countFromRange(seen.get(prefix), suffix); } catch (_) { failed++; }
    const cur = vault && M.find(vault, a.id); if (n !== null && cur && cur.secret === secret) { const st = n > 0 ? 'breached' : 'safe'; if (cur.status !== st || cur.breachCount !== n) { cur.status = st; cur.breachCount = n; changed = true; } } onStep && onStep(++done, targets.length);
  }
  if (changed && vault) await saveVault(); return vault && { checked: targets.length - failed, failed, leaked: M.leakedCount(vault.accounts) };
}
// Anything never checked is checked by itself, so a leaked password shows up without a button.
async function autoScanUnchecked() { const l = live().filter((a) => M.hasPassword(a) && !isSampleAccount(a) && (!a.status || a.status === 'unknown')); if (l.length && await checkLeaks(l).catch(() => null) && !S.edit && !S.busy && S.view !== 'add') render(true); }

// ---- check-up ----
function drawFix() {
  if (S.busy) return; const acc = live().filter((a) => !isSampleAccount(a)), kind = (k) => acc.filter((a) => (probs.get(a.id) || []).some((w) => w.kind === k)), byHand = breachedRotatable(live()).filter((a) => !a.draftSecret && trustedChangeUrl(a) && !manualChangeForSite(a.site));
  const line = (a, end) => h('button.line', { type: 'button', onclick: () => go('item', a.id) }, avatar(a), h('span.grow', {}, h('b', {}, nameOf(a)), h('small', {}, a.username || 'no username')), end && h('span.end', {}, end));
  const part = (title, text, list, none) => (list.length || none ? h('section.set', {}, h('h2', {}, title, ' ', h('span.count' + (list.length ? '' : '.zero'), {}, String(list.length))), list.length ? [text && h('p', {}, text), h('div.lines', {}, list)] : h('p', {}, none)) : null);
  const groups = new Map(); for (const a of kind('reused')) groups.set(a.secret, [...(groups.get(a.secret) || []), a]); const no2 = acc.filter((a) => M.no2fa(a)), old = acc.filter((a) => M.isOld(a)), ign = acc.filter((a) => (a.ignore || []).length), said = h('p.hint', { id: 'scanStatus', role: 'status' });
  const scan = btn('Check for leaks now', async () => { scan.disabled = true; const t = live().filter((a) => M.hasPassword(a) && !isSampleAccount(a)), r = t.length ? await checkLeaks(t, (n, of) => { said.textContent = `Checking ${n} of ${of}`; }) : { checked: 0, failed: 0, leaked: 0 }; if (!vault) return; if (r && !r.failed) await local.set('leakCheckedAt', Date.now()); render(); toast(!r ? "Couldn't finish. Try again." : !t.length ? 'No passwords to check yet' : r.failed ? `${r.failed} couldn't be checked. ${r.leaked} leaked.` : r.leaked ? `${plural(r.leaked, 'leaked password')} found` : 'None of your passwords are in known leaks'); }, '', { id: 'scanBtn' });
  local.get('leakCheckedAt').then((t) => { if (t && !said.textContent) said.textContent = `Last full check: ${when(t)}.`; });
  const leaked = kind('leaked').sort((a, b) => b.breachCount - a.breachCount), unchecked = acc.filter((a) => M.hasPassword(a) && (!a.status || a.status === 'unknown')).length, keys = [...keystoneGroups(live())];
  swap($('fixView'), h('h1', {}, 'Check-up'), h('p.soft', {}, probs.size ? `${plural(probs.size, 'login')} to fix, worst first.` : acc.length ? (unchecked ? 'Nothing to fix so far.' : 'Nothing to fix.') : 'Add or import some logins first.'), h('div.acts', { style: 'margin-top:12px' }, leaked.length ? btn('Fix the worst one', () => openChange(leaked[0]), 'main') : null, scan), said,
    part('Not finished', 'You started changing these.', kind('draft').map((a) => line(a)), ''),
    part('Leaked', "These exact passwords are in known leaks. The list doesn't say which site they came from.", leaked.map((a) => line(a, `${Number(a.breachCount).toLocaleString('en-US')}×`)), unchecked ? `${plural(unchecked, 'password')} not checked yet.` : 'None found.'),
    unchecked && leaked.length ? h('p.hint', {}, `${plural(unchecked, 'password')} not checked yet.`) : null,
    byHand.length > 1 ? h('div.acts', {}, btn(`Let Rekey change ${byHand.length} of them`, () => ask({ title: `Change ${plural(byHand.length, 'password')}?`, body: `Rekey opens ${byHand.map((a) => a.site).slice(0, 4).join(', ')}${byHand.length > 4 ? ' and others' : ''} one by one and changes the password there. You need to be signed in to each. Old passwords are kept until you sign in with the new ones.`, go: 'Start', run: async () => { setTimeout(() => bulkRotate(byHand), 50); } }))) : null,
    part('Turned down by the site', 'The saved password may be out of date.', kind('rejected').map((a) => line(a)), ''),
    h('section.set', {}, h('h2', {}, 'Reused ', h('span.count' + (groups.size ? '' : '.zero'), {}, String(kind('reused').length))), groups.size ? [...groups.values()].map((g) => [h('p', {}, `One password on ${plural(g.length, 'login')}:`), h('div.lines', {}, g.map((a) => line(a)))]) : h('p', {}, 'Every password is different.')),
    part('Weak', 'Short or simple enough to guess.', kind('weak').map((a) => line(a, `${a.secret.length} characters`)), 'None.'),
    keys.length ? h('section.set', {}, h('h2', {}, 'One login opens several'), keys.map(([p, l]) => h('div', {}, h('p', {}, `${plural(l.length, 'account')} ${l.length === 1 ? 'opens' : 'open'} with your ${p} login, so that one matters most. Turn on 2FA there first.`), h('div.row', {}, providerSecurityUrl(p) && h('a.btn.small', { href: providerSecurityUrl(p), target: '_blank', rel: 'noopener noreferrer' }, `${p} security`), providerConnectionsUrl(p) && h('a.btn.small', { href: providerConnectionsUrl(p), target: '_blank', rel: 'noopener noreferrer' }, 'What has access'))))) : null,
    part('2FA is available but not saved', 'These sites offer it, going by the open 2fa.directory list.', no2.map((a) => line(a, M.no2fa(a).key ? 'app or security key' : 'app')), ''),
    part('Not changed for over a year', "That alone isn't a reason to change a password. It's here so you can find the old ones.", old.sort((a, b) => passwordAgeDays(b) - passwordAgeDays(a)).map((a) => line(a, ago(passwordAgeDays(a)))), ''),
    ign.length ? h('section.set', {}, h('h2', {}, 'Ignored ', h('span.count.zero', {}, String(ign.length))), h('div.lines', {}, ign.map((a) => h('div.line', {}, avatar(a), h('span.grow', {}, h('b', {}, nameOf(a)), h('small', {}, a.ignore.join(', '))), link('Stop ignoring', () => patch(a.id, { ignore: undefined }, 'Back in the check-up')))))) : null);
}

// ---- generator ----
const G = { kind: 'password', len: 20, sym: true, count: 5, sep: '-', caps: false, number: false, style: 'words', site: null, value: '' };
function drawGen() {
  if (G.site === null) G.site = page.host || ''; const out = h('output.pw.big', {}), said = h('p.hint'), opts = h('div'), email = (vault.accounts.find((a) => /@/.test(a.username || '')) || {}).username || '';
  const make = async () => { const rule = G.kind === 'password' && G.site ? ruleFor(G.site) : null; G.value = G.kind === 'password' ? makePassword({ len: G.len, symbols: G.sym, rule }) : G.kind === 'phrase' ? await makePassphrase({ count: G.count, sep: G.sep, caps: G.caps, number: G.number }) : await makeUsername({ kind: G.style, email, site: G.site }); out.textContent = G.value; said.textContent = G.kind !== 'password' || !G.site ? '' : rule && ruleInWords(rule) ? `${G.site} asks for ${ruleInWords(rule)}. This one fits.` : ''; };
  const range = (k, min, max, label) => { const n = h('output', {}, String(G[k])), r = h('input', { type: 'range', min: String(min), max: String(max), value: String(G[k]), 'aria-label': label, oninput: () => { G[k] = Number(r.value); n.textContent = r.value; make(); } }); return h('label.opt', {}, h('span', {}, label), r, n); }, box = (k, label) => h('label.opt', {}, h('span', {}, label), h('input', { type: 'checkbox', checked: G[k], onchange: (e) => { G[k] = e.target.checked; make(); } }));
  const site = h('input.in', { value: G.site, placeholder: 'example.com, to follow its rules', 'aria-label': 'For a site', oninput: () => { G.site = site.value.trim(); make(); } });
  opts.append(...(G.kind === 'password' ? [range('len', 8, 64, 'Length'), box('sym', 'Symbols')] : G.kind === 'phrase' ? [range('count', 3, 10, 'Words'), h('div.opt', {}, h('span', {}, 'Between words'), select('Between words', [['-', '-'], [' ', 'space'], ['.', '.'], ['_', '_']], G.sep, (v) => { G.sep = v; make(); })), box('caps', 'Capitals'), box('number', 'Add a number')] : [h('div.opt', {}, h('span', {}, 'Style'), select('Style', [['words', 'Two random words'], ...(email ? [['plus', 'Your email with a tag']] : [])], G.style, (v) => { G.style = v; make(); }))]));
  if (!G.value) make(); else out.textContent = G.value; const past = vault.gen || [], what = { password: 'Password', phrase: 'Passphrase', user: 'Username' }[G.kind];
  swap($('genView'), h('h1', {}, 'Generator'), h('div.kinds', {}, [['password', 'Password'], ['phrase', 'Passphrase'], ['user', 'Username']].map(([k, t]) => h('button', { type: 'button', 'aria-pressed': String(G.kind === k), onclick: () => { G.kind = k; G.value = ''; drawGen(); } }, t))), out, said,
    h('div.acts', { style: 'margin:12px 0 10px' }, btn('Copy', async () => { await copy(G.value, what); M.remember(vault, G.value, G.kind); saveVault().then(() => { if (S.view === 'gen') drawGen(); }); }, 'main'), btn([icon('again', 17), 'Another'], make), btn('Save as a login', () => { M.remember(vault, G.value, G.kind); A = { site: G.site, ...(G.kind === 'user' ? { username: G.value } : { secret: G.value }) }; go('add'); })), opts, G.kind === 'phrase' ? null : h('label.f', {}, 'For a site', site),
    h('section.set', {}, h('div.row', {}, h('h2.grow', {}, 'Made before'), past.length ? link('Clear', () => ask({ title: 'Clear the list?', body: 'Any password in it that you never saved is gone for good.', go: 'Clear', cls: 'bad', run: async () => { [...past].forEach((g) => M.drop(vault, g.id)); await saved('Cleared'); } }), { class: 'link quiet' }) : null), past.length ? h('div.lines', {}, past.slice(0, 20).map((g) => { const v = h('b.mono', {}, DOTS); return h('div.line', {}, h('span.grow', {}, v, h('small', {}, when(g.updatedAt))), iconBtn('eye', 'Show or hide', () => { v.textContent = v.textContent === DOTS ? g.v : DOTS; }), iconBtn('copy', 'Copy', () => copy(g.v, 'Password'))); })) : h('p', {}, 'Every password Rekey makes is kept here for a while, in case it never got saved to a login.')));
}

// ---- settings ----
const say = (el, text, bad) => { el.textContent = text; el.className = 'said' + (bad ? ' badt' : ''); };
function drawSettings() {
  const box = $('settingsPanel'); if (box.dataset.busy) return; const rows = {};
  const pick = (label, k, options, value, onchange, hint) => h('div.srow', {}, h('div.opt', {}, h('span', {}, label), select(label, options, value, onchange)), hint && h('p.small', { style: 'padding-bottom:10px' }, hint));
  const fold = (k, label, draw, ids = {}, note) => { const panel = h('div.hidden', { id: ids.panel }), b = h('button', { type: 'button', id: ids.btn, 'aria-expanded': 'false', onclick: () => open(k, panel.classList.contains('hidden')) }, h('span', {}, label), note && h('small', {}, note), icon('back', 16)); rows[k] = { panel, b, draw }; return h('div.srow', {}, b, panel); };
  const open = (k, on) => { S.open = on ? k : ''; for (const [n, r] of Object.entries(rows)) { const yes = on && n === k; show(r.panel, yes); r.b.setAttribute('aria-expanded', String(yes)); if (yes) r.draw(r.panel); else swap(r.panel); } };
  const trash = vault.trash || [], arch = M.everything(vault).filter((a) => a.archived);
  Promise.all(['lockAfterMin', 'clearClip', 'theme', 'quietHosts', 'sync'].map(local.get)).then(([mins, clip, theme, quiet, cfg]) => {
    swap(box, h('h1', {}, 'Settings'),
      h('div.sets', {}, pick('Lock after', 'lock', [['5', '5 minutes'], ['15', '15 minutes'], ['30', '30 minutes'], ['60', '1 hour'], ['240', '4 hours'], ['0', 'When Chrome closes']], String(mins ?? 30), (v) => local.set('lockAfterMin', Number(v))),
        pick('Clear what I copy', 'clip', [['0', 'Off'], ['30', 'After 30 seconds'], ['60', 'After 1 minute'], ['120', 'After 2 minutes']], String(clip || 0), async (v) => { if (v !== '0') { const okd = await new Promise((r) => chrome.permissions.request({ permissions: ['clipboardRead', 'clipboardWrite'] }, r)); if (!okd) { toast('Chrome needs your okay for that, so it stays off'); return drawSettings(); } } await local.set('clearClip', Number(v)); }, 'Only if it is still the password you copied. Chrome asks you once.'),
        pick('Look', 'theme', [['', 'Same as my computer'], ['light', 'Light'], ['dark', 'Dark']], theme || '', async (v) => { await local.set('theme', v); applyTheme(); }),
        fold('keys', 'Keyboard shortcuts', drawKeys)),
      h('h2.group', {}, 'Your account'), h('div.sets', {}, fold('sync', 'Sync and devices', renderSyncPanel, { btn: 'syncBtn', panel: 'syncPanel' }, cfg && cfg.email ? (cfg.stopped ? 'paused' : 'on') : 'off'), fold('master', 'Change master password', drawMaster, { btn: 'cmpBtn', panel: 'cmpPanel' }), fold('recovery', 'Recovery key', drawRecovery, { btn: 'recKeyBtn' })),
      h('h2.group', {}, 'Your data'), h('div.sets', {}, fold('import', 'Import passwords', drawImport, { btn: 'importBtn' }), fold('backup', 'Backup', drawBackup, { btn: 'exportBtn' }), fold('trash', 'Trash', (p) => swap(p, h('p', {}, trash.length ? 'Emptied after 30 days.' : 'Nothing in it.'), h('div.lines', {}, trash.map((t) => h('div.line', {}, avatar(t.data), h('span.grow', {}, h('b', {}, nameOf(t.data)), h('small', {}, `Deleted ${day(t.updatedAt)}`)), link('Restore', () => { M.restore(vault, t); saved('It is back'); }), iconBtn('bin', 'Delete for good', () => ask({ title: 'Delete it for good?', body: `${nameOf(t.data)} can't be brought back after this.`, go: 'Delete', cls: 'bad', run: async () => { M.drop(vault, t.id); await saved('Deleted'); } }))))) ), {}, trash.length ? String(trash.length) : ''),
        arch.length ? fold('arch', 'Archive', (p) => swap(p, h('p', {}, 'Saved, but never filled in.'), h('div.lines', {}, arch.map((a) => h('div.line', {}, avatar(a), h('span.grow', {}, h('b', {}, nameOf(a)), h('small', {}, a.username || '')), link('Take out', () => patch(a.id, { archived: false }, 'Back in your vault')))))), {}, String(arch.length)) : null,
        fold('quiet', 'Sites Rekey stays quiet on', (p) => swap(p, h('p', {}, (quiet || []).length ? "Rekey doesn't offer to save or make passwords here." : 'None. Pick Never on this site on a Rekey card to add one.'), h('div.lines', {}, (quiet || []).map((s) => h('div.line', {}, h('b.grow', {}, s), link('Ask again', async () => { await local.set('quietHosts', quiet.filter((x) => x !== s)); drawSettings(); }))))), {}, (quiet || []).length ? String(quiet.length) : ''),
        fold('history', 'Passwords changed', (p) => swap(p, vault.history && vault.history.length ? h('div.lines', {}, vault.history.slice(0, 60).map((r) => h('div.line', {}, h('span.grow', {}, h('b', {}, r.site), h('small', {}, when(r.when))), h('span.end', {}, r.verified ? 'works' : 'not proven yet')))) : h('p', {}, 'None yet.')))),
      h('p.small.mute', { style: 'margin-top:18px' }, `Rekey ${chrome.runtime.getManifest().version}. Your vault is locked on this computer before anything is synced.`)); if (S.open && rows[S.open]) open(S.open, true);
  });
}
function drawKeys(p) { chrome.commands.getAll((l) => swap(p, h('div.lines', {}, l.map((c) => h('div.line', {}, h('span.grow', {}, c.name === 'fill-login' ? 'Fill my login on this page' : 'Open Rekey'), c.shortcut ? h('kbd', {}, c.shortcut) : h('span.mute', {}, 'not set')))), h('p', { style: 'margin-top:10px' }, link('Change them in Chrome', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })), '. You can also right-click any box on a page and pick Rekey.'))); }

function drawMaster(p) {
  const cur = field('Current master password', { type: 'password', id: 'cmpCur', autocomplete: 'current-password' }), n1 = field('New master password', { type: 'password', id: 'cmpNew1', autocomplete: 'new-password' }), n2 = field('Type it again', { type: 'password', id: 'cmpNew2', autocomplete: 'new-password' }), f = form([cur.el, n1.el, n2.el], 'Change it', () => changeMasterPassword(cur.input.value, n1.input.value, n2.input.value));
  f.querySelector('.err').id = 'cmpErr'; f.querySelector('[type=submit]').id = 'cmpSave'; swap(p, f); cur.input.focus();
}
async function changeMasterPassword(cur, n1, n2) {
  if (n1.length < 8) fail('Use at least 8 characters.'); if (scorePassword(n1).score < 2) fail('That one is too easy to guess, and it protects everything. Make it longer.'); if (n1 !== n2) fail("The two new ones don't match.");
  const meta = await local.get('meta'); try { await unwrapKey(await deriveKey(cur, meta.salt, meta.iters || LEGACY_PBKDF2_ITERS), meta.masterWrap); } catch (_) { fail("That's not your current master password."); }
  // Only the lock on the vault key changes. With sync on, the account is changed FIRST: it's everywhere or nowhere.
  const cfg = await getSyncCfg(); let base = meta, server = null;
  if (cfg && cfg.email) {
    server = { email: cfg.email, authHash: await deriveAuthHash(cur, cfg.email), deviceToken: cfg.deviceToken || undefined }; const p = await syncApi(cfg.url, '/pull', server);
    if (p.status !== 200 || !p.meta) fail(p.status === 0 ? "Couldn't reach your sync account, so nothing was changed. Try again when you're online." : "Your sync account didn't accept this, so nothing was changed. Open Sync and devices and sign in again first.");
    try { await unwrapKey(await deriveKey(cur, p.meta.salt, p.meta.iters || LEGACY_PBKDF2_ITERS), p.meta.masterWrap); base = p.meta; } catch (_) {}
  }
  const salt = randomSaltB64(), newMeta = { ...base, salt, masterWrap: await wrapKey(await deriveKey(n1, salt, base.iters || LEGACY_PBKDF2_ITERS), key) };
  if (server) {
    const newAh = await deriveAuthHash(n1, cfg.email), r = await syncApi(cfg.url, '/change-auth', { ...server, newAuthHash: newAh, meta: newMeta, label: 'Rekey extension' }); if (r.status !== 200 || !r.ok) fail((r.error || "Your sync account didn't accept the change") + '. Nothing was changed.');
    await local.set('meta', newMeta); await session.set('ah', newAh); if (cfg.deviceToken) await setSyncCfg({ ...cfg, deviceToken: null, stopped: 'code' }); // the account signs every device out
  } else await local.set('meta', newMeta);
  S.open = ''; render(); toast('Master password changed. Your recovery key still works.');
}
function drawRecovery(p) { swap(p, h('p', {}, "Your current key can't be shown again. You can make a new one, and the old one stops working."), h('div.acts', { style: 'margin-top:10px' }, btn('Make a new recovery key', () => ask({ title: 'Make a new recovery key?', body: 'The one you have now stops working. Save the new one right away.', go: 'Make a new one', run: regenerateRecoveryKey })))); }
async function reopenRecoveryKit() { const rk = await session.get('pendingRecoveryKey'); if (rk) showRecoveryKit(rk); else ask({ title: 'Make a new recovery key?', body: "The first one was never marked as saved, and it can't be shown again. A new one replaces it.", go: 'Make a new one', run: regenerateRecoveryKey }); }
async function regenerateRecoveryKey() {
  const meta = await local.get('meta'), recoveryKey = generateRecoveryKey(), recoverySalt = randomSaltB64(), recoveryWrap = await wrapKey(await deriveKey(recoveryKey, recoverySalt, meta.iters || LEGACY_PBKDF2_ITERS), key), cfg = await getSyncCfg(), no = (t) => fail(t + ' Your old recovery key still works.');
  if (cfg && cfg.email) { // a synced account has to learn the new key too
    const ah = await session.get('ah'); if (!ah) no('Lock Rekey and open it with your master password first.'); const who = { email: cfg.email, authHash: ah, deviceToken: cfg.deviceToken || undefined }, p = await syncApi(cfg.url, '/pull', who);
    if (p.status !== 200 || !p.blob) no("Couldn't reach your sync account."); if (p.account && p.account.hasRecovery) no("This account's recovery key also opens the website, so make a new one there, under Settings.");
    const r = await syncApi(cfg.url, '/push', { ...who, blob: p.blob, baseVersion: p.version, meta: { ...p.meta, recoverySalt, recoveryWrap } }); if (!r.ok) no("Your sync account didn't save the new key.");
  }
  await local.set('meta', { ...meta, recoverySalt, recoveryWrap }); setTimeout(() => showRecoveryKit(recoveryKey), 0);
}
function filePick(accept, run) { const f = h('input.sr', { type: 'file', accept, onchange: async () => { const x = f.files[0]; f.value = ''; if (x) await run(x); } }); return f; }
function drawImport(p) {
  const said = h('p.said', { role: 'status' }), f = filePick('.csv,text/csv', async (file) => {
    say(said, `Reading ${file.name}`); let list = []; try { list = parseLoginsCsv(await file.text()); } catch (_) {} if (!list.length) return say(said, 'No logins in that file. Export a CSV from your other password manager and pick that.', true);
    const have = new Set(vault.accounts.map((a) => (a.site + '|' + a.username).toLowerCase())); let added = 0, skipped = 0; for (const l of list) { const k = (l.site + '|' + l.username).toLowerCase(); if (have.has(k)) { skipped++; continue; } have.add(k); vault.accounts.push(newAccount(l.site, l.username, l.secret)); added++; }
    await saveVault(); say(said, `${plural(added, 'login')} added${skipped ? `, ${skipped} already here` : ''}. Checking them for leaks.`); const r = await checkLeaks(live().filter((a) => M.hasPassword(a) && (!a.status || a.status === 'unknown'))).catch(() => null); render(true); toast(`${plural(added, 'login')} added` + (r && r.leaked ? `. ${plural(r.leaked, 'leaked password')} found.` : !r || r.failed ? '' : '. None are in known leaks.') + (!r || r.failed ? ` ${r && r.failed < r.checked + r.failed ? `${r.failed} of them` : 'They'} couldn't be checked for leaks. Rekey tries again when you open it.` : ''), r && r.leaked ? 'See them' : null, () => go('fix'));
  }); f.id = 'importFile';
  swap(p, h('p', {}, 'Pick a CSV file from Chrome, Bitwarden, 1Password or Proton Pass. In Chrome: Google Password Manager, Settings, Download file.'), h('p', { style: 'margin-top:6px' }, 'That file is not locked. Delete it when you are done.'), f, h('div.acts', { style: 'margin-top:10px' }, btn('Choose a file', () => f.click(), 'main')), said);
}
function drawBackup(p) {
  const f = filePick('.json,application/json', async (file) => { let b; try { b = readBackup(await file.text()); } catch (e) { return toast(e.message || "That's not a Rekey backup"); } ask({ title: 'Replace your vault with this backup?', body: "Everything in this vault now is replaced. You'll need the master password the backup was made with.", go: 'Replace it', cls: 'bad', run: async () => { await local.set('meta', b.meta); await local.set('vault', b.vault); await session.remove('sk'); key = null; vault = null; captureQueue = []; showUnlock(); $('unlockErr').textContent = 'Restored. Enter the master password from that backup.'; } }); }); f.id = 'restoreFile';
  swap(p, h('p', {}, 'A backup is your vault, still locked. It opens only with your master password or recovery key.'), f, h('div.acts', { style: 'margin-top:10px' }, btn('Save a backup', exportBackup, 'main'), btn('Restore one', () => f.click())));
}
async function exportBackup() { const meta = await local.get('meta'), blob = await local.get('vault'); if (!meta || !blob) return; download('rekey-backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(makeBackup(meta, blob), null, 2), 'application/json'); toast('Backup saved'); }

// ---- logins caught while you browsed, waiting for a yes ----
async function processPendingCaptures() {
  const pending = await session.get('pendingCaptures'); if (!pending || !pending.length || !key) return; await session.remove('pendingCaptures'); const uniq = new Map();
  for (const blob of pending) { let c; try { c = await decryptJSON(key, blob); } catch (_) { continue; } if (!vault || vault.accounts.some((a) => (a.site + '|' + a.username).toLowerCase() === (c.host + '|' + (c.username || '')).toLowerCase())) continue; uniq.set(c.host + '|' + c.username, c); }
  captureQueue = [...uniq.values()]; drawNotes();
}

// ---- sync. The server only ever holds the locked vault. ----
async function getSyncCfg() { return (await local.get('sync')) || null; }
async function setSyncCfg(cfg) { await local.set('sync', cfg); }
async function cacheAuthIfSynced(mp) { try { const cfg = await getSyncCfg(); if (cfg && cfg.email && mp) await session.set('ah', await deriveAuthHash(mp, cfg.email)); } catch (_) {} }
const DEFAULT_SYNC_URL = 'https://rekey-sync.mccomas0.workers.dev';
const STOPPED = {
  code: 'Two-step login is on for this account. Enter your master password and a code to keep syncing.',
  password: "Your account didn't accept this master password. If you changed it on the website or another device, sign in with the new one.",
  key: 'The vault in your account was locked with a different key, so nothing was mixed. Sign in again to join the two.',
  gone: 'There is no sync account for this email any more. Sign out of sync, then create one again if you want it.',
};
async function renderSyncPanel() {
  const panel = $('syncPanel'); if (!panel) return; const cfg = await getSyncCfg(), status = h('p.said', { id: 'syncStatus', role: 'status' }), inp = (id, label, props) => { const f = field(label, props); f.input.id = id; return f.el; };
  const code = () => { const e = inp('syncCode', 'Code', { autocomplete: 'one-time-code' }); e.id = 'syncCodeRow'; e.classList.add('hidden'); return e; };
  if (cfg && cfg.email) {
    const stuck = cfg.stopped && STOPPED[cfg.stopped], again = stuck && cfg.stopped !== 'gone';
    swap(panel, stuck ? h('p', {}, h('b.badt', {}, 'Sync is paused. '), stuck) : h('p', {}, 'On for ', h('b', {}, cfg.email), '. Changes save by themselves while Rekey is unlocked.', cfg.lastSyncAt && ` Last sync: ${when(cfg.lastSyncAt)}.`), ...(again ? [inp('syncEmail', 'Email', { value: cfg.email }), inp('syncPw', 'Master password', { type: 'password' }), code()] : []),
      h('div.acts', { style: 'margin-top:12px' }, stuck ? again && btn('Sign in again', signInSync, 'main', { id: 'syncAgainBtn' }) : btn('Sync now', syncNow, 'main', { id: 'syncNowBtn' }), btn('Sign out of sync', () => ask({ title: 'Sign out of sync here?', body: 'Your vault stays in this browser. It stops syncing until you sign in again.', go: 'Sign out', run: async () => { await local.del('sync'); await session.remove('ah'); drawSettings(); } }), '', { id: 'syncOutBtn' })), status);
    if (cfg.stopped === 'code') askCode('Code from your app, or a backup code'); return;
  }
  const ack = tick('I understand that without my master password and my recovery key, nobody can get my vault back'); ack.input.id = 'syncAck'; const adv = h('div.hidden', { id: 'syncAdvRow' }, inp('syncUrl', 'Server address', { placeholder: 'https://' }));
  swap(panel, h('p', {}, 'Use your vault on another computer or on the website. It is locked here first, so the server only holds something it cannot read.'), inp('syncEmail', 'Email', { type: 'email' }), inp('syncPw', 'Your master password', { type: 'password' }), code(), ack.el, h('div.acts', {}, btn('Create account', enableSync, 'main', { id: 'syncCreateBtn' }), btn('I have one, sign in', signInSync, '', { id: 'syncRestoreBtn' })), status, h('p', { style: 'margin-top:12px' }, link('Use my own server', () => show(adv, adv.classList.contains('hidden')), { id: 'syncAdvBtn', class: 'link quiet' })), adv);
}
function askCode(what) { const r = $('syncCodeRow'); if (!r) return; r.querySelector('label').firstChild.textContent = what; show(r, true); }
async function syncInputs() { const u = $('syncUrl'), cfg = await getSyncCfg(); return { url: (u && u.value.trim()) || (cfg && cfg.url) || DEFAULT_SYNC_URL, email: $('syncEmail').value.trim().toLowerCase(), pw: $('syncPw').value, code: ($('syncCode') && $('syncCode').value.trim()) || '' }; }
async function enableSync() {
  const st = $('syncStatus'), { url, email, pw, code } = await syncInputs(); if (!email || !pw) return say(st, 'Enter your email and your master password.', true); if (!$('syncAck').checked) return say(st, 'Tick the box first.', true);
  const meta = await local.get('meta'); try { await unwrapKey(await deriveKey(pw, meta.salt, meta.iters || LEGACY_PBKDF2_ITERS), meta.masterWrap); } catch (_) { return say(st, "That's not your master password.", true); }
  say(st, 'Creating your account'); const ah = await deriveAuthHash(pw, email), r = await syncApi(url, '/signup', { email, authHash: ah, blob: await encryptJSON(key, vault), meta, emailCode: code || undefined, label: 'Rekey extension' });
  if (r.needEmailCode) { askCode('6-digit code from the email'); $('syncCode').focus(); return say(st, r.wrongCode ? r.error : 'We emailed you a code. Enter it above, then press Create account again.', r.wrongCode); }
  if (r.status === 409) return say(st, 'There is already an account for that email. Sign in instead.', true); if (r.status !== 200 || !r.ok) return say(st, r.error || `Couldn't create the account (status ${r.status}).`, true);
  await setSyncCfg({ url, email, version: r.version, lastSyncAt: new Date().toISOString() }); await session.set('ah', ah); say(st, 'Sync enabled. Changes save by themselves from now on.'); setTimeout(() => { if (S.view === 'settings') drawSettings(); }, 1400);
}
// Joining an account here: a second computer, after a reinstall, or after two-step login or a new
// master password was set somewhere else.
async function signInSync() {
  const st = $('syncStatus'), { url, email, pw, code } = await syncInputs(); if (!email || !pw) return say(st, 'Enter your email and your master password.', true); say(st, 'Signing in');
  const old = await getSyncCfg(), ah = await deriveAuthHash(pw, email); let deviceToken = (old && old.email === email && old.deviceToken) || null, r = await syncApi(url, '/pull', { email, authHash: ah, deviceToken: deviceToken || undefined });
  if (r.need2fa && code) { r = await syncApi(url, '/login', { email, authHash: ah, trust: true, label: 'Rekey extension', ...(/^\d{3}\s?\d{3}$/.test(code) ? { code: code.replace(/\s/g, '') } : { backupCode: code }) }); deviceToken = r.deviceToken || null; } // remembered for 30 days, useless without the master password
  if (r.need2fa) { askCode(r.app === false ? 'One of your backup codes' : 'Code from your app, or a backup code'); $('syncCode').focus(); return say(st, code ? r.error : 'Two-step login is on. Enter a code above, then press the button again.', !!code); }
  if (r.status === 404) return say(st, 'No account found for that email.', true); if (r.status === 401) return say(st, "That's not the master password for that account.", true); if (r.status !== 200 || !r.blob) return say(st, r.error || `Couldn't sign in (status ${r.status}).`, true);
  let dek, pulled; try { dek = await unwrapKey(await deriveKey(pw, r.meta.salt, r.meta.iters || LEGACY_PBKDF2_ITERS), r.meta.masterWrap); pulled = await decryptJSON(dek, r.blob); } catch (_) { return say(st, "Couldn't open the vault with that master password.", true); }
  // Logins already in this browser are joined with the account's, never replaced (0.1.48).
  vault = vault ? mergeVaults({ ...vault, accounts: vault.accounts.filter((a) => !isSampleAccount(a)) }, pulled) : pulled; key = dek; const out = await encryptJSON(dek, vault); lastPopupBlob = JSON.stringify(out);
  await new Promise((done) => chrome.storage.local.set({ meta: r.meta, vault: out, sync: { url, email, deviceToken, version: r.version, lastSyncAt: new Date().toISOString() } }, done)); takeSnap();
  await session.set('sk', await exportKeyB64(dek)); await session.set('ah', ah); await session.set('unlockedAt', Date.now()); S.open = ''; openApp(); toast('Signed in. Your vault is here, and changes save by themselves.'); tell({ type: 'rekey_sync_now' });
}
async function syncNow() { say($('syncStatus'), 'Syncing'); const r = (await tell({ type: 'rekey_sync_now' })) || { ok: false }; if (r.stopped) return renderSyncPanel(); if (!r.ok) return say($('syncStatus'), r.error || 'Sync failed. Try again.', true); await renderSyncPanel(); say($('syncStatus'), 'Synced.'); }
