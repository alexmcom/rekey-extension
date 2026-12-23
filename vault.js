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
import { deriveAuthHash, stampChanges } from './sync.js';
import { h, icon, ask, toast, copy, avatar, plural, applyTheme } from './ui.js';
import { problems, remove, restore, hasPassword } from './vault-model.js';
import {
  twofaSummary, codeForAccount, attachTotp, attachRecoveryCodes, twofaPolicyFor,
  parseRecoveryCodes, parseOtpauth, looksLikeBase32Secret,
} from './twofa-core.js';

const REVEAL_MS = 30000;     // a revealed password re-hides itself after this long
const LOCK_POLL_MS = 15000;  // how often we re-check the auto-lock clock

const ICON_EYE = icon('eye', 18).outerHTML, ICON_EYE_OFF = icon('off', 18).outerHTML, ICON_COPY = icon('copy', 18).outerHTML;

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
let probs = new Map();        // what is wrong with each login, in words (vault-model.js)
const revealed = new Map();    // accountId -> timeout id
const totpTimers = new Map();  // accountId -> interval id for a revealed 2FA code
const selected = new Set();
let rowRefs = [];              // { a, txt, eye } for the currently rendered password rows
let sortKey = 'risk';
let sortDir = 1;
let filter = 'all';
let query = '';
let lockTimer = null;

// ============================ boot ============================
applyTheme();
init();

async function init() {
  wireStaticHandlers();
  const meta = await local.get('meta');
  if (!meta) {
    $('lockTitle').textContent = 'No vault here yet';
    $('lockSub').textContent = 'Click the Rekey icon in your toolbar to create one.';
    $('mp').parentElement.classList.add('hidden');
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
    // 0.1.48: so sync keeps working when the vault was opened from this page instead of the popup.
    try { const c = await local.get('sync'); if (c && c.email) await session.set('ah', await deriveAuthHash(mp, c.email)); } catch (_) {}
    $('mp').value = '';
    openApp();
  } catch (_) {
    $('lockErr').textContent = "That's not the master password for this vault.";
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
  stopTotpTimers();
  // The 2FA box can be sitting open with a pasted seed in it. Locking has to empty it too,
  // otherwise the one control that handles raw secret material survives the lock.
  $('tfaSave').textContent = 'Save';
  closeTfaModal();
  selected.clear();
  key = null; vault = null;
  $('rows').replaceChildren();
  $('stats').replaceChildren();
  $('app').classList.add('hidden');
  $('lockOverlay').classList.remove('hidden');
  $('lockTitle').textContent = 'Unlock your vault'; openSide(null);
  $('lockSub').textContent = reason || 'Every login on one page.';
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
  const accounts = vault ? vault.accounts.filter((a) => !a.archived) : []; // archived logins are under Settings
  probs = problems(accounts);
  reused = findReusedPasswords(accounts);

  let list = accounts.filter((a) => {
    switch (filter) {
      case 'breached': return a.status === 'breached';
      case 'reused':   return reused.has(a.id);
      case 'weak':     return isPassword(a) && a.secret && scorePassword(a.secret).score <= 1;
      case 'stale':    return isPassword(a) && isStale(a, 365);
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
  const all = vault.accounts.filter((a) => !a.archived);
  const h = computeHealth(all);

  // stat chips double as filters
  const chips = [
    ['all', 'All', h.total, ''],
    ['breached', 'Leaked', h.breached, 'risk'],
    ['reused', 'Reused', h.reused, 'warnc'],
    ['weak', 'Weak', h.weak, 'warnc'],
    ['stale', 'Over a year', all.filter((a) => isPassword(a) && isStale(a, 365)).length, ''],
    ['sso', 'No password', h.sso + h.passkey, ''],
  ];
  $('stats').replaceChildren(...chips.map(([id, label, n, cls]) => {
    const b = document.createElement('button');
    b.className = 'chip ' + cls;
    b.setAttribute('aria-pressed', String(filter === id));
    b.innerHTML = `${esc(label)} <span class="n${n ? '' : ' z'}">${n}</span>`;
    b.addEventListener('click', () => { filter = id; selected.clear(); render(); });
    return b;
  }));

  const list = rowsFor();
  $('countLbl').textContent = plural(all.length, 'login');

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
  stopTotpTimers();
  rowRefs = [];
  $('revealAll').textContent = 'Show all';

  const tbody = $('rows');
  tbody.replaceChildren(...list.map(buildRow));

  const none = list.length === 0;
  $('empty').classList.toggle('hidden', !none);
  if (none) {
    $('emptyMsg').textContent = all.length === 0
      ? 'Sign in to a site and Rekey offers to save it.'
      : 'Nothing matches.';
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
  tdSite.append(h('button.site', { type: 'button', title: 'Open ' + (a.title || a.site), onclick: () => openSide('item=' + a.id) }, avatar(a), h('span.sitename', {}, a.title || a.site)));

  // username
  const tdUser = document.createElement('td');
  tdUser.innerHTML = `<span class="user" title="${esc(a.username)}">${esc(a.username || '')}</span>`;

  // password: dots until explicitly revealed
  const tdPw = document.createElement('td');
  if (!pw) {
    tdPw.innerHTML = `<span class="pwtext">${a.authType === 'passkey' ? 'passkey' : 'single sign-on'}</span>`;
  } else {
    const box = document.createElement('div'); box.className = 'pw';
    const txt = document.createElement('span'); txt.className = 'pwtext'; txt.textContent = '••••••••••';
    const eye = document.createElement('button');
    eye.className = 'icobtn'; eye.title = 'Show'; eye.innerHTML = ICON_EYE;
    eye.addEventListener('click', () => toggleReveal(a, txt, eye));
    const cp = document.createElement('button');
    cp.className = 'icobtn'; cp.title = 'Copy password'; cp.innerHTML = ICON_COPY;
    cp.addEventListener('click', () => copy(a.secret, 'Password'));
    box.append(txt, eye, cp);
    tdPw.appendChild(box);
    rowRefs.push({ a, txt, eye });
  }

  // 2FA
  const tdTfa = buildTfaCell(a);

  // strength
  const tdStr = document.createElement('td');
  if (sc) tdStr.append(h('span.slab.' + ['bad', 'bad', 'mid', 'good', 'good'][sc.score], {}, sc.label));

  // status tags
  const tdSt = document.createElement('td');
  const tags = [], why = probs.get(a.id) || [], cls = { leaked: 't-breach', rejected: 't-susp', reused: 't-reuse', weak: 't-weak', draft: 't-weak' };
  for (const w of why) tags.push(`<span class="tag ${cls[w.kind]}">${esc(w.short)}</span>`);
  if (!tags.length) tags.push(`<span class="tag">${isPassword(a) ? 'nothing to fix' : 'no password to check'}</span>`);
  tdSt.innerHTML = tags.join('');

  // age
  const tdAge = document.createElement('td');
  tdAge.innerHTML = `<span class="age">${age == null ? '' : age === 0 ? 'today' : age + ' day' + (age === 1 ? '' : 's') + ' ago'}</span>`;

  // actions
  const tdAct = document.createElement('td');
  const acts = document.createElement('div'); acts.className = 'rowacts';
  if (pw) {
    const open = document.createElement('button');
    open.className = 'btn sm'; open.textContent = 'Change';
    open.title = 'Make a new password for this site';
    open.addEventListener('click', () => openSide('change=' + a.id));
    acts.appendChild(open);
  }
  const tfaBtn = document.createElement('button');
  tfaBtn.className = 'btn sm'; tfaBtn.textContent = 'Codes';
  tfaBtn.title = 'Save a setup code or recovery codes for this account';
  tfaBtn.addEventListener('click', () => openTfaModal(a));
  acts.appendChild(tfaBtn);

  const del = document.createElement('button');
  del.className = 'btn sm danger'; del.textContent = 'Delete';
  del.addEventListener('click', () => removeAccounts([a.id]));
  acts.appendChild(del);
  tdAct.appendChild(acts);

  tr.append(tdCk, tdSite, tdUser, tdPw, tdTfa, tdStr, tdSt, tdAge, tdAct);
  return tr;
}

// ============================ 2FA cell ============================
// Three states, and the difference between them is the whole policy made visible:
//   * nothing stored                  → a dash
//   * a seed Rekey may generate from  → dots, revealed on click, with a countdown
//   * a critical account              → "on your device" and the recovery-code count only,
//     because Rekey refuses to hold the generator for accounts you cannot afford to lose
//
// Same rule as the password column: nothing secret enters the DOM until the user asks, and it
// leaves again on a timer. The code is never autofilled anywhere, only shown to be copied.
function buildTfaCell(a) {
  const td = document.createElement('td');
  const s = twofaSummary(a);

  if (!s.hasSeed && !s.hasCodes) {
    td.innerHTML = '';
    return td;
  }

  const box = document.createElement('div');
  box.className = 'tfa';

  if (s.hasSeed && s.canGenerate) {
    const code = document.createElement('span');
    code.className = 'tfacode';
    code.textContent = '••• •••';
    const left = document.createElement('span');
    left.className = 'tfaleft';

    const eye = document.createElement('button');
    eye.className = 'icobtn'; eye.title = 'Show the current code'; eye.innerHTML = ICON_EYE;
    eye.addEventListener('click', () => toggleTotp(a, code, left, eye));

    const cp = document.createElement('button');
    cp.className = 'icobtn'; cp.title = 'Copy the current code'; cp.innerHTML = ICON_COPY;
    cp.addEventListener('click', async () => {
      try {
        const c = await codeForAccount(a);
        if (!c) { toast('No code available for this account'); return; }
        await copy(c, 'Login code');
      } catch (_) { toast('Could not generate a code for this account'); }
    });

    box.append(code, left, eye, cp);
  } else if (s.hasSeed) {
    // A seed exists but policy says do not generate. Say so rather than showing a dead control.
    box.innerHTML = '<span class="tag t-offdev">generator off</span>';
  } else {
    box.innerHTML = '<span class="tag t-offdev">on your device</span>';
  }

  if (s.hasCodes) {
    const tag = document.createElement('span');
    tag.className = 'tag ' + (s.low ? 't-codes-low' : 't-codes');
    tag.textContent = s.remaining + ' of ' + s.total + ' codes';
    tag.title = s.low
      ? 'Running low. Visit the site and generate a fresh set of recovery codes.'
      : 'Recovery codes saved for this account.';
    box.appendChild(tag);
  }

  td.appendChild(box);
  return td;
}

// ============================ 2FA dialog ============================
// One box that takes whatever the site gave you: the otpauth:// setup code behind the QR, a
// hand-typed manual-entry secret, a block of recovery codes, or a paste containing both. Asking
// the user to know which of those things they are holding would be asking them to do our job.
let tfaTarget = null;
let tfaForce = false;

function openTfaModal(a) {
  tfaTarget = a;
  tfaForce = false;
  const policy = twofaPolicyFor(a);
  $('tfaTitle').textContent = 'Two-factor details for ' + a.site;
  $('tfaSub').textContent = policy.canGenerate
    ? 'Rekey can hold the setup code for this account and show you a fresh code when you need one.'
    : policy.reason;
  const note = $('tfaNote');
  note.className = 'modalnote' + (policy.canGenerate ? '' : ' warn');
  note.textContent = policy.canGenerate
    ? 'Codes are shown when you ask and hidden again shortly after. Rekey never fills a code into a page for you.'
    : 'Recovery codes will still be saved. Only the code generator is declined.';
  $('tfaInput').value = '';
  $('tfaModal').classList.remove('hidden');
  $('tfaInput').focus();
}

function closeTfaModal() {
  tfaTarget = null;
  tfaForce = false;
  $('tfaInput').value = '';
  $('tfaModal').classList.add('hidden');
}

async function saveTfa() {
  if (!tfaTarget) return;
  const text = $('tfaInput').value;
  if (!text.trim()) { toast('Nothing to save'); return; }

  const idx = vault.accounts.findIndex((x) => x.id === tfaTarget.id);
  if (idx === -1) { closeTfaModal(); return; }

  let acct = vault.accounts[idx];
  const done = [];

  // A seed can arrive as a full otpauth URI anywhere in the paste, or as a lone base32 line.
  const uriMatch = text.match(/otpauth:\/\/\S+/i);
  const loneSecret = !uriMatch && text.trim().split(/\s+/).length <= 6 && looksLikeBase32Secret(text.replace(/\s+/g, ''))
    ? text.replace(/\s+/g, '') : null;
  const seedInput = uriMatch ? uriMatch[0] : loneSecret;

  if (seedInput && (uriMatch ? parseOtpauth(uriMatch[0]) : true)) {
    const r = attachTotp(acct, seedInput, { force: tfaForce });
    if (r.ok) { acct = r.account; done.push('setup code'); }
    else if (r.needsConfirm) {
      // Do not slip past a refusal. The user gets the reason and has to ask a second time.
      tfaForce = true;
      const note = $('tfaNote');
      note.className = 'modalnote warn';
      note.textContent = r.reason + ' Press Save again to store it here anyway.';
      $('tfaSave').textContent = 'Store it anyway';
      return;
    } else { toast(r.reason); return; }
  }

  // Recovery codes, but never the seed line itself masquerading as one.
  const codeText = seedInput ? text.replace(seedInput, ' ') : text;
  if (parseRecoveryCodes(codeText).length >= 2) {
    const r = attachRecoveryCodes(acct, codeText, { source: acct.site });
    if (r.ok) { acct = r.account; done.push('recovery codes'); }
  }

  if (!done.length) { toast('Could not find a setup code or recovery codes in that text'); return; }

  vault.accounts[idx] = { ...acct, updatedAt: new Date().toISOString() };
  await persist();
  $('tfaSave').textContent = 'Save';
  closeTfaModal();
  render();
  toast('Saved ' + done.join(' and ') + ' for ' + acct.site);
}

function stopTotpTimers() {
  totpTimers.forEach((t) => clearInterval(t));
  totpTimers.clear();
}

// Show the live code, refreshing it as the window rolls over, and re-hide on the same
// REVEAL_MS timer the password column uses.
function toggleTotp(a, codeEl, leftEl, eye) {
  const hide = () => {
    const t = totpTimers.get(a.id);
    if (t) clearInterval(t);
    totpTimers.delete(a.id);
    codeEl.textContent = '••• •••';
    codeEl.classList.remove('shown');
    leftEl.textContent = '';
    leftEl.classList.remove('soon');
    eye.innerHTML = ICON_EYE; eye.title = 'Show the current code';
  };

  if (totpTimers.has(a.id)) { hide(); return; }

  const startedAt = Date.now();
  const tick = async () => {
    try {
      const c = await codeForAccount(a);
      if (!c) { hide(); return; }
      const s = twofaSummary(a);
      // Group as 3+3 (or 4+4): people read and retype these, and grouping halves the errors.
      codeEl.textContent = c.length === 6 ? c.slice(0, 3) + ' ' + c.slice(3)
        : c.length === 8 ? c.slice(0, 4) + ' ' + c.slice(4) : c;
      codeEl.classList.add('shown');
      leftEl.textContent = s.secondsLeft == null ? '' : s.secondsLeft + 's';
      leftEl.classList.toggle('soon', s.secondsLeft != null && s.secondsLeft <= 5);
      if (Date.now() - startedAt >= REVEAL_MS) hide();
    } catch (_) {
      hide();
      toast('Rekey does not generate codes for this account');
    }
  };

  eye.innerHTML = ICON_EYE_OFF; eye.title = 'Hide';
  totpTimers.set(a.id, setInterval(tick, 1000));
  tick();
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
    eye.innerHTML = ICON_EYE; eye.title = 'Show';
  } else {
    txt.textContent = a.secret;
    txt.classList.add('shown');
    eye.innerHTML = ICON_EYE_OFF; eye.title = 'Hide';
    revealed.set(a.id, setTimeout(() => {
      txt.textContent = '••••••••••';
      txt.classList.remove('shown');
      eye.innerHTML = ICON_EYE; eye.title = 'Show';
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

function removeAccounts(ids) {
  const n = ids.length, one = n === 1 && vault.accounts.find((a) => a.id === ids[0]);
  ask({ title: one ? `Delete ${one.site}?` : `Delete ${plural(n, 'login')}?`, body: 'It goes to the trash for 30 days. Nothing changes on the site itself.', go: 'Delete', cls: 'bad', run: async () => {
    const gone = ids.map((id) => remove(vault, id)).filter(Boolean); ids.forEach((id) => selected.delete(id)); await persist(); render(); // marks them deleted for the other devices too
    toast(`${plural(gone.length, 'login')} deleted`, 'Undo', async () => { gone.forEach((t) => restore(vault, t)); await persist(); render(); });
  } });
}

// One login, the generator or the settings, next to the table. It is the pop-up itself, so there is one
// set of screens to keep right, and it follows the same lock.
function openSide(where) {
  $('side').classList.toggle('hidden', !where); const f = $('panel');
  if (!where) { f.src = 'about:blank'; return; } f.src = 'popup.html?side#' + where + '&' + Date.now();
}

let lastOwnBlob = ''; // the exact blob this tab last wrote, so it does not reload its own save
async function persist() {
  const was = await local.get('vault'); try { stampChanges((await decryptJSON(key, was)).accounts, vault); } catch (_) {}
  const blob = await encryptJSON(key, vault);
  lastOwnBlob = JSON.stringify(blob);
  await local.set('vault', blob);
}

// 0.1.18 (15 Nov 2026): this tab used to read the vault once and never again. An account added
// in the popup (or saved by the background capture) while this tab was open did not appear here,
// and the next edit made in this tab wrote the old copy back over it, so the new account vanished.
// Now any vault change made elsewhere is re-read and re-drawn straight away.
if (chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName !== 'local' || !changes.vault || !changes.vault.newValue) return;
    if (!key || !vault || JSON.stringify(changes.vault.newValue) === lastOwnBlob) return;
    try {
      vault = await decryptJSON(key, changes.vault.newValue);
      const ids = new Set(vault.accounts.map((a) => a.id));
      [...selected].forEach((id) => { if (!ids.has(id)) selected.delete(id); });
      render();
    } catch (_) { /* key no longer matches (master password reset elsewhere): leave as is */ }
  });
}

// ============================ static handlers ============================
function wireStaticHandlers() {
  $('tfaCancel').addEventListener('click', () => { $('tfaSave').textContent = 'Save'; closeTfaModal(); });
  $('tfaSave').addEventListener('click', saveTfa);
  $('tfaModal').addEventListener('click', (e) => {
    if (e.target === $('tfaModal')) { $('tfaSave').textContent = 'Save'; closeTfaModal(); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('tfaModal').classList.contains('hidden')) {
      $('tfaSave').textContent = 'Save';
      closeTfaModal();
    }
  });
  $('sideClose').append(icon('close')); $('sideClose').addEventListener('click', () => openSide(null));
  for (const [id, w] of [['addBtn', 'add'], ['genBtn', 'gen'], ['setBtn', 'settings']]) $(id).addEventListener('click', () => openSide(w));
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
    const flip = () => { rowRefs.forEach((ref) => { const isOn = revealed.has(ref.a.id); if (anyHidden ? !isOn : isOn) toggleReveal(ref.a, ref.txt, ref.eye); }); $('revealAll').textContent = anyHidden ? 'Hide all' : 'Show all'; };
    if (!anyHidden) return flip();
    ask({ title: 'Show every password?', body: 'Anyone who can see this screen will see them too. They hide again after 30 seconds.', go: 'Show them', run: async () => flip() });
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
    toast('Backup saved');
  });
}
