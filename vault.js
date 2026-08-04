// vault.js — the full-tab vault manager.
//
// WHY THIS EXISTS
// ---------------
// The popup is 340px wide and carries ten views. It answers "what is my password for this site".
// It cannot answer "what is the state of everything I own", which is the actual promise Rekey
// makes. This page is that second surface: every account as a row, sortable, searchable,
// filterable.
//
// THREAT MODEL DIFFERENCE FROM THE POPUP
// --------------------------------------
// A popup closes the moment you click away. A tab sits open on a monitor for hours. So this page
// is deliberately stricter than the popup:
//   * secrets are NEVER written into the DOM until the row is explicitly revealed
//   * a revealed row re-hides itself after REVEAL_MS
//   * mask() (which shows the first and last two characters) is not used here — a wide always-on
//     screen should not leak four characters of every password at once. Full dots only.
//   * locking wipes the table out of the DOM, not just hides it behind an overlay
//   * the tab follows the popup: if the vault locks anywhere, chrome.storage.session tells us

import {
  deriveKey, unwrapKey, decryptJSON, encryptJSON, importKeyB64, LEGACY_PBKDF2_ITERS,
  scorePassword, passwordAgeDays, isStale, filterAccounts, sortByRisk, isExpired,
  computeHealth, findReusedPasswords, makeBackup, monogramFor,
} from './core.js';
import { changePasswordUrlForSite } from './recipes.js';

const REVEAL_MS = 30000;     // a revealed password re-hides itself after this long
const LOCK_POLL_MS = 15000;  // how often we re-check the auto-lock clock

// Inline SVG rather than emoji: an extension page cannot rely on a system emoji font being
// present, and a missing glyph renders as a tofu box, which on a password manager reads as broken.
const SVG = (d) => `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON_EYE = SVG('<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/>');
const ICON_EYE_OFF = SVG('<path d="M17.9 17.9A10.1 10.1 0 0112 20C5 20 1 12 1 12a18.5 18.5 0 015.1-5.9M9.9 4.2A9.1 9.1 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.2 3.2m-6.7-1.1a3 3 0 11-4.2-4.2"/><line x1="1" y1="1" x2="23" y2="23"/>');
const ICON_COPY = SVG('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>');

const local = {
  get: (k) => new Promise((r) => chrome.storage.local.get(k, (o) => r(o[k]))),
  set: (k, v) => new Promise((r) => chrome.storage.local.set({ [k]: v }, r)),
};
const session = {
  get: (k) => new Promise((r) => chrome.storage.session.get(k, (o) => r(o[k]))),
  set: (k, v) => new Promise((r) => chrome.storage.session.set({ [k]: v }, r)),
  remove: (k) => new Promise((r) => chrome.storage.session.remove(k, r)),
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- state ----
let key = null;
let vault = null;              // { accounts, history }
let reused = new Set();
const revealed = new Map();    // accountId -> timeout id
const selected = new Set();
let rowRefs = [];              // { a, txt, eye } for the currently rendered password rows
let sortKey = 'risk';
let sortDir = 1;
let filter = 'all';
let query = '';
let lockTimer = null;

// ============================ boot ============================
init();

async function init() {
  wireStaticHandlers();
  const meta = await local.get('meta');
  if (!meta) {
    $('lockTitle').textContent = 'No vault on this browser yet';
    $('lockSub').textContent = 'Open the Rekey popup to create one first.';
    $('mp').classList.add('hidden');
    $('unlockBtn').classList.add('hidden');
    return;
  }
  // Reuse the session key the popup already established, exactly like popup.js does,
  // so opening this page does not demand the master password a second time.
  const sk = await session.get('sk');
  if (sk) {
    const unlockedAt = await session.get('unlockedAt');
    const mins = await getLockMinutes();
    if (!isExpired(unlockedAt, mins)) {
      try {
        key = await importKeyB64(sk);
        vault = await decryptJSON(key, await local.get('vault'));
        await session.set('unlockedAt', Date.now());
        return openApp();
      } catch (_) { await session.remove('sk'); }
    } else {
      await session.remove('sk');
    }
  }
  $('mp').focus();
}

async function getLockMinutes() {
  const v = await local.get('lockAfterMin');
  return v == null ? 30 : v;
}

async function doUnlock() {
  const mp = $('mp').value;
  if (!mp) return;
  $('lockErr').textContent = '';
  $('unlockBtn').disabled = true;
  try {
    const meta = await local.get('meta');
    key = await unwrapKey(await deriveKey(mp, meta.salt, meta.iters || LEGACY_PBKDF2_ITERS), meta.masterWrap);
    vault = await decryptJSON(key, await local.get('vault'));
    const { exportKeyB64 } = await import('./core.js');
    await session.set('sk', await exportKeyB64(key));
    await session.set('unlockedAt', Date.now());
    $('mp').value = '';
    openApp();
  } catch (_) {
    $('lockErr').textContent = 'That master password did not work.';
    key = null; vault = null;
  } finally {
    $('unlockBtn').disabled = false;
  }
}

function openApp() {
  $('lockOverlay').classList.add('hidden');
  $('app').classList.remove('hidden');
  render();
  startLockWatch();
}

// ============================ locking ============================
// Wipes state AND the DOM. Hiding the table behind an overlay would leave every rendered
// row sitting in the document for anything that can read it.
function lockNow(reason) {
  revealed.forEach((t) => clearTimeout(t));
  revealed.clear();
  selected.clear();
  key = null; vault = null;
  $('rows').replaceChildren();
  $('stats').replaceChildren();
  $('app').classList.add('hidden');
  $('lockOverlay').classList.remove('hidden');
  $('lockTitle').textContent = 'Vault locked';
  $('lockSub').textContent = reason || 'Enter your master password to view your accounts.';
  $('mp').value = '';
  if (lockTimer) { clearInterval(lockTimer); lockTimer = null; }
  session.remove('sk');
}

function startLockWatch() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = setInterval(async () => {
    if (!vault) return;
    const unlockedAt = await session.get('unlockedAt');
    const mins = await getLockMinutes();
    if (unlockedAt == null || isExpired(unlockedAt, mins)) lockNow('Rekey locked itself after a period of inactivity.');
  }, LOCK_POLL_MS);
}

// If the vault is locked anywhere else (popup Lock button, auto-lock in the service worker),
// this tab must not keep showing a decrypted table.
if (chrome.storage.session.onChanged) {
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.sk && changes.sk.newValue === undefined && vault) {
      lockNow('The vault was locked in another window.');
    }
  });
}

// Coming back to a tab that has been in the background counts as a moment to re-check the clock.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !vault) return;
  const unlockedAt = await session.get('unlockedAt');
  const mins = await getLockMinutes();
  if (unlockedAt == null || isExpired(unlockedAt, mins)) lockNow('Rekey locked itself while this tab was in the background.');
});

// ============================ derived rows ============================
function rowsFor() {
  const accounts = vault ? vault.accounts : [];
  reused = findReusedPasswords(accounts);

  let list = accounts.filter((a) => {
    switch (filter) {
      case 'breached': return a.status === 'breached';
      case 'reused':   return reused.has(a.id);
      case 'weak':     return isPassword(a) && a.secret && scorePassword(a.secret).score <= 1;
      case 'stale':    return isPassword(a) && isStale(a);
      case 'sso':      return a.authType === 'sso' || a.authType === 'passkey';
      default:         return true;
    }
  });
  if (query.trim()) list = filterAccounts(list, query.trim());

  if (sortKey === 'risk') return sortByRisk(list);
  const val = (a) => {
    switch (sortKey) {
      case 'site':     return (a.site || '').toLowerCase();
      case 'username': return (a.username || '').toLowerCase();
      case 'strength': return isPassword(a) && a.secret ? scorePassword(a.secret).score : -1;
      case 'status':   return a.status === 'breached' ? 0 : reused.has(a.id) ? 1 : 2;
      case 'age':      { const d = passwordAgeDays(a); return d == null ? -1 : d; }
      default:         return 0;
    }
  };
  return [...list].sort((x, y) => {
    const a = val(x), b = val(y);
    if (a < b) return -sortDir;
    if (a > b) return sortDir;
    return 0;
  });
}

const isPassword = (a) => !a.authType || a.authType === 'password';

// ============================ render ============================
function render() {
  if (!vault) return;
  const all = vault.accounts;
  const h = computeHealth(all);

  // stat chips double as filters
  const chips = [
    ['all', 'All', h.total, ''],
    ['breached', 'Breached', h.breached, 'risk'],
    ['reused', 'Reused', h.reused, 'warnc'],
    ['weak', 'Weak', h.weak, 'warnc'],
    ['stale', 'Over 90 days', h.stale, ''],
    ['sso', 'SSO / passkey', h.sso + h.passkey, ''],
  ];
  $('stats').replaceChildren(...chips.map(([id, label, n, cls]) => {
    const b = document.createElement('button');
    b.className = 'chip ' + cls;
    b.setAttribute('aria-pressed', String(filter === id));
    b.innerHTML = `<span class="n">${n}</span> ${esc(label)}`;
    b.addEventListener('click', () => { filter = id; selected.clear(); render(); });
    return b;
  }));

  const list = rowsFor();
  $('countLbl').textContent = `${all.length} account${all.length === 1 ? '' : 's'}`;

  // sort indicators
  document.querySelectorAll('th.sortable').forEach((th) => {
    if (th.dataset.sort === sortKey) th.setAttribute('aria-sort', sortDir === 1 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
    const arrow = th.querySelector('.arrow');
    if (arrow) arrow.innerHTML = th.dataset.sort === sortKey && sortDir === -1 ? '&#9660;' : '&#9650;';
  });

  // Re-rendering destroys the old cells, so any reveal timers pointing at them are dead weight.
  revealed.forEach((t) => clearTimeout(t));
  revealed.clear();
  rowRefs = [];
  $('revealAll').textContent = 'Reveal all';

  const tbody = $('rows');
  tbody.replaceChildren(...list.map(buildRow));

  const none = list.length === 0;
  $('empty').classList.toggle('hidden', !none);
  if (none) {
    $('emptyMsg').textContent = all.length === 0
      ? 'This vault has no accounts yet. Sign in somewhere and Rekey will offer to save it.'
      : 'No accounts match this filter.';
  }
  renderBulk();
  $('ckAll').checked = list.length > 0 && list.every((a) => selected.has(a.id));
}

function buildRow(a) {
  const tr = document.createElement('tr');
  if (selected.has(a.id)) tr.classList.add('sel');
  const mg = monogramFor(a.site);
  const pw = isPassword(a) && a.secret;
  const sc = pw ? scorePassword(a.secret) : null;
  const age = passwordAgeDays(a);

  // checkbox
  const tdCk = document.createElement('td');
  tdCk.className = 'ckcol';
  const ck = document.createElement('input');
  ck.type = 'checkbox';
  ck.checked = selected.has(a.id);
  ck.setAttribute('aria-label', `Select ${a.site}`);
  ck.addEventListener('change', () => {
    if (ck.checked) selected.add(a.id); else selected.delete(a.id);
    tr.classList.toggle('sel', ck.checked);
    renderBulk();
  });
  tdCk.appendChild(ck);

  // site
  const tdSite = document.createElement('td');
  tdSite.innerHTML =
    `<div class="site"><div class="mono-av" style="background:${mg.bg}">${esc(mg.letter)}</div>` +
    `<span class="sitename">${esc(a.site)}</span></div>`;

  // username
  const tdUser = document.createElement('td');
  tdUser.innerHTML = `<span class="user" title="${esc(a.username)}">${esc(a.username || '—')}</span>`;

  // password: dots until explicitly revealed
  const tdPw = document.createElement('td');
  if (!pw) {
    tdPw.innerHTML = `<span class="pwtext">${a.authType === 'passkey' ? 'passkey' : 'single sign-on'}</span>`;
  } else {
    const box = document.createElement('div'); box.className = 'pw';
    const txt = document.createElement('span'); txt.className = 'pwtext'; txt.textContent = '••••••••••';
    const eye = document.createElement('button');
    eye.className = 'icobtn'; eye.title = 'Reveal'; eye.innerHTML = ICON_EYE;
    eye.addEventListener('click', () => toggleReveal(a, txt, eye));
    const cp = document.createElement('button');
    cp.className = 'icobtn'; cp.title = 'Copy password'; cp.innerHTML = ICON_COPY;
    cp.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(a.secret); toast('Password copied to the clipboard'); }
      catch (_) { toast('Could not reach the clipboard'); }
    });
    box.append(txt, eye, cp);
    tdPw.appendChild(box);
    rowRefs.push({ a, txt, eye });
  }

  // strength
  const tdStr = document.createElement('td');
  if (sc) {
    const colors = ['var(--danger)', 'var(--danger)', 'var(--warn)', 'var(--ok)', 'var(--ok)'];
    tdStr.innerHTML =
      `<div class="bar"><i style="width:${(sc.score / 4) * 100}%;background:${colors[sc.score]}"></i></div>` +
      `<span class="slab">${esc(sc.label)}</span>`;
  } else {
    tdStr.innerHTML = '<span class="slab">—</span>';
  }

  // status tags
  const tdSt = document.createElement('td');
  const tags = [];
  if (a.status === 'breached') tags.push(`<span class="tag t-breach">breached${a.breachCount ? ' ×' + a.breachCount : ''}</span>`);
  if (a.suspect) tags.push('<span class="tag t-susp">looks wrong</span>');
  if (reused.has(a.id)) tags.push('<span class="tag t-reuse">reused</span>');
  if (sc && sc.score <= 1) tags.push('<span class="tag t-weak">weak</span>');
  if (isPassword(a) && isStale(a)) tags.push('<span class="tag t-stale">over 90 days</span>');
  if (!isPassword(a)) tags.push(`<span class="tag t-sso">${a.authType === 'passkey' ? 'passkey' : 'SSO'}</span>`);
  if (!tags.length) tags.push('<span class="tag t-ok">no issues found</span>');
  tdSt.innerHTML = tags.join('');

  // age
  const tdAge = document.createElement('td');
  tdAge.innerHTML = `<span class="age">${age == null ? '—' : age === 0 ? 'today' : age + ' day' + (age === 1 ? '' : 's') + ' ago'}</span>`;

  // actions
  const tdAct = document.createElement('td');
  const acts = document.createElement('div'); acts.className = 'rowacts';
  const url = trustedChangeUrl(a);
  if (url) {
    const open = document.createElement('button');
    open.className = 'btn sm'; open.textContent = 'Change';
    open.title = 'Open this site\'s change-password page';
    open.addEventListener('click', () => chrome.tabs.create({ url }));
    acts.appendChild(open);
  }
  const del = document.createElement('button');
  del.className = 'btn sm danger'; del.textContent = 'Remove';
  del.addEventListener('click', () => removeAccounts([a.id]));
  acts.appendChild(del);
  tdAct.appendChild(acts);

  tr.append(tdCk, tdSite, tdUser, tdPw, tdStr, tdSt, tdAge, tdAct);
  return tr;
}

// Never guess a change URL. Learned value first, then the curated recipe list, else nothing —
// the same rule the rotation hand-off follows, so this page can't resurrect the /.well-known/ 404.
function trustedChangeUrl(a) {
  if (a.changePasswordUrl) return a.changePasswordUrl;
  try { return changePasswordUrlForSite(a.site) || null; } catch (_) { return null; }
}

function toggleReveal(a, txt, eye) {
  const on = revealed.has(a.id);
  if (on) {
    clearTimeout(revealed.get(a.id));
    revealed.delete(a.id);
    txt.textContent = '••••••••••';
    txt.classList.remove('shown');
    eye.innerHTML = ICON_EYE; eye.title = 'Reveal';
  } else {
    txt.textContent = a.secret;
    txt.classList.add('shown');
    eye.innerHTML = ICON_EYE_OFF; eye.title = 'Hide';
    revealed.set(a.id, setTimeout(() => {
      txt.textContent = '••••••••••';
      txt.classList.remove('shown');
      eye.innerHTML = ICON_EYE; eye.title = 'Reveal';
      revealed.delete(a.id);
    }, REVEAL_MS));
  }
}

// ============================ bulk ============================
function renderBulk() {
  const n = selected.size;
  $('bulkBar').classList.toggle('hidden', n === 0);
  if (n) $('bulkLbl').textContent = `${n} selected`;
}

async function removeAccounts(ids) {
  const n = ids.length;
  if (!confirm(`Remove ${n} account${n === 1 ? '' : 's'} from this vault? The password itself is not changed on the site.`)) return;
  const set = new Set(ids);
  vault.accounts = vault.accounts.filter((a) => !set.has(a.id));
  if (Array.isArray(vault.history)) vault.history = vault.history.filter((r) => !set.has(r.accountId));
  ids.forEach((id) => selected.delete(id));
  await persist();
  render();
  toast(`Removed ${n} account${n === 1 ? '' : 's'}`);
}

async function persist() {
  await local.set('vault', await encryptJSON(key, vault));
}

// ============================ static handlers ============================
function wireStaticHandlers() {
  $('unlockBtn').addEventListener('click', doUnlock);
  $('mp').addEventListener('keydown', (e) => { if (e.key === 'Enter') doUnlock(); });
  $('lockNow').addEventListener('click', () => lockNow('Locked.'));

  $('q').addEventListener('input', (e) => { query = e.target.value; render(); });

  document.querySelectorAll('th.sortable').forEach((th) => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
      render();
    });
  });

  $('ckAll').addEventListener('change', (e) => {
    const list = rowsFor();
    if (e.target.checked) list.forEach((a) => selected.add(a.id));
    else list.forEach((a) => selected.delete(a.id));
    render();
  });

  $('bulkClear').addEventListener('click', () => { selected.clear(); render(); });
  $('bulkDelete').addEventListener('click', () => removeAccounts([...selected]));

  // Opens only the change pages we actually know. Accounts without a verified URL are
  // reported, never guessed at.
  $('bulkChange').addEventListener('click', () => {
    const chosen = vault.accounts.filter((a) => selected.has(a.id));
    const known = chosen.map((a) => [a, trustedChangeUrl(a)]).filter(([, u]) => u);
    known.forEach(([, u]) => chrome.tabs.create({ url: u, active: false }));
    const missing = chosen.length - known.length;
    toast(known.length
      ? `Opened ${known.length} change page${known.length === 1 ? '' : 's'}` +
        (missing ? `. ${missing} have no verified change page yet.` : '')
      : 'None of those have a verified change page yet.');
  });

  $('revealAll').addEventListener('click', () => {
    const anyHidden = rowRefs.some(({ a }) => !revealed.has(a.id));
    if (anyHidden && !confirm('Show every password on screen? Anyone who can see this display, or a screenshot of it, will see them too.')) return;
    rowRefs.forEach((ref) => {
      const isOn = revealed.has(ref.a.id);
      if (anyHidden ? !isOn : isOn) toggleReveal(ref.a, ref.txt, ref.eye);
    });
    $('revealAll').textContent = anyHidden ? 'Hide all' : 'Reveal all';
  });

  $('exportBtn').addEventListener('click', async () => {
    const meta = await local.get('meta');
    const blob = await local.get('vault');           // the ENCRYPTED blob, never plaintext
    const data = JSON.stringify(makeBackup(meta, blob), null, 2);
    const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `rekey-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Encrypted backup downloaded');
  });
}

let toastT = null;
function toast(msg) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  clearTimeout(toastT);
  toastT = setTimeout(() => el.remove(), 3200);
}
