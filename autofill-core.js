// autofill-core.js — pure DOM helpers for filling forms. Loaded by the capture.js
// content script (dynamic import) AND unit-tested in Node/jsdom. No chrome APIs here.

// Walk the light DOM AND any open shadow roots beneath it.
//
// `document.querySelectorAll` stops at every shadow boundary, so a login rendered by web
// components is invisible to it. That is not exotic any more: Salesforce Experience sites, most
// Lightning and Polymer apps, and a growing share of design systems put their inputs inside
// shadow roots. Rekey was blind to all of them, which is how a Robert Half sign-in page could sit
// on screen with the extension showing nothing at all.
//
// Cost is bounded: the fast path is a plain query, the walk only happens when that comes back
// empty, and both the depth and the number of elements inspected are capped, so a huge page
// cannot turn a scan into a stall.
const SHADOW_MAX_DEPTH = 8;
const SHADOW_MAX_NODES = 20000;

export function deepQueryAll(root, selector) {
  if (!root || !root.querySelectorAll) return [];
  const direct = [...root.querySelectorAll(selector)];
  let budget = SHADOW_MAX_NODES;
  const visit = (node, depth) => {
    if (depth > SHADOW_MAX_DEPTH || budget <= 0) return;
    let hosts;
    try { hosts = node.querySelectorAll('*'); } catch (_) { return; }
    budget -= hosts.length;
    for (const el of hosts) {
      const sr = el.shadowRoot;
      if (!sr) continue;
      try { direct.push(...sr.querySelectorAll(selector)); } catch (_) { /* closed or detached */ }
      visit(sr, depth + 1);
    }
  };
  visit(root, 0);
  return direct;
}

// The scope to search for a field's siblings: its form, else its shadow root, else the document.
// A field inside a shadow root has no `form` and no light-DOM ancestors worth searching.
export function scopeFor(el, doc) {
  if (!el) return doc || null;
  if (el.form) return el.form;
  const root = el.getRootNode ? el.getRootNode() : null;
  if (root && root.querySelector && root !== doc) return root;
  return doc || null;
}

// Is an input actually fillable (visible-ish, not hidden/disabled)? jsdom has no layout,
// so we stay lenient: reject only clearly-hidden/disabled fields.
function fillable(el) {
  if (!el || el.disabled || el.readOnly) return false;
  if (el.type === 'hidden') return false;
  const style = (el.getAttribute && (el.getAttribute('style') || '')) || '';
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return false;
  // Hidden from people on purpose (aria-hidden decoy boxes, e.g. Forgejo's "autofill-dummy").
  try { if (el.closest && el.closest('[aria-hidden="true"]')) return false; } catch (_) {}
  // Not rendered at all. chess.com (1 Dec 2026) keeps a hidden COPY of its username + password boxes
  // inside a display:none div (set by a stylesheet, not an inline style) in the same form as the real
  // ones. Rekey picked the hidden password box, saw "2 password boxes = change form", and anchored its
  // card to a box with no size, so the card flashed for a split second and vanished. Only judged where
  // the browser has a layout engine (jsdom has none: every box would look unrendered there).
  try {
    const d = el.ownerDocument;
    if (d && d.body && d.body.offsetHeight > 0 && el.offsetParent === null
      && !(el.getClientRects && el.getClientRects().length > 0)) return false;
  } catch (_) {}
  return true;
}

// Does THIS form's own button clearly say "create account / sign up / register" (and not login)?
// Used to pick the login form over a register form when a page shows both.
function formLooksLikeSignup(form) {
  const t = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')]
    .map((b) => ((b.textContent || '') + ' ' + (b.value || ''))).join(' ').toLowerCase();
  return /sign[\s-]?up|create\s+account|register|\bjoin\b/.test(t) && !/sign[\s-]?in|log[\s-]?in/.test(t);
}

// A password box that confirms something destructive: "Delete your account" on Codeberg's
// settings page asks for the password in a one-box form, which is the shape of a login. Rekey
// offered "Fill & sign in" there (Row 11, 2 Oct 2026 8:30 PM). Never fill or submit those. Read
// from the form's own action/id/class, its buttons, and the nearest heading above it.
const DESTRUCTIVE_RE = /\b(delete|deletion|deactivat\w*|remove|destroy|erase|terminate|close)\b[\s\S]{0,20}\b(account|profile|user|data|everything)\b|\bdelete[-_ ]?(account|form|user)\b|account[-_ ]?delet|confirm deletion|danger zone/i;
export function inDestructiveForm(pw) {
  try {
    const form = pw.form || (pw.closest && pw.closest('form'));
    const bits = [];
    if (form) {
      bits.push(form.getAttribute('action') || '', form.id || '', String(form.className || ''));
      for (const b of form.querySelectorAll('button, input[type="submit"], input[type="button"]')) bits.push((b.textContent || '') + ' ' + (b.value || ''));
    }
    // The closest heading before the box (walk up a few levels, look at preceding headings).
    let n = form || pw.parentElement;
    for (let depth = 0; n && depth < 4; depth++, n = n.parentElement) {
      let sib = n.previousElementSibling, hops = 0;
      while (sib && hops++ < 3) {
        if (/^H[1-6]$/.test(sib.tagName) || /header|title/i.test(String(sib.className || ''))) { bits.push(sib.textContent || ''); break; }
        sib = sib.previousElementSibling;
      }
    }
    return DESTRUCTIVE_RE.test(bits.join(' \n '));
  } catch (_) { return false; }
}

// Find a LOGIN form's username + password fields (for filling a saved login).
// Skips create/change-password forms (those have a new-password field).
export function findLoginFields(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  const pws = deepQueryAll(doc, 'input[type="password"]').filter(fillable);
  if (!pws.length) return null;
  // Reject change/create forms at the FORM level, not the whole page: a single page can hold a
  // login form AND a separate register form (e.g. Hacker News, many older sites), which is still
  // fillable. Only a form with 2+ password fields, or a new-password field, is a change/create
  // form to skip. (The old page-wide "2+ passwords = change form" bail missed every such page.)
  const isChangeOrNew = (p) => {
    if (p.getAttribute('autocomplete') === 'new-password') return true;
    // A lone box whose label or card says "New Password" / "Update Password" (Ticketmaster's
    // Sign In & Security, 4 Oct 2026). It carries no new-password tag, so Rekey read it as a
    // login and offered "Fill your saved login": Fill only put the CURRENT password in the new
    // box, twice. Ticketmaster's reuse rule caught it; a site without one would have "changed"
    // the password to itself.
    if (looksNewPasswordBox(p, doc)) return true;
    // A box labelled "Current password" on a page with other password boxes and no <form> around
    // them is the first box of a change form, not a login (chess.com settings, 1 Dec 2026).
    if (!p.form && pws.length >= 2 && /\b(current|old|existing)\b/.test(labelTexts(p) + ' ' + wordingHint(p))) return true;
    const form = p.form;
    if (form) {
      const fpws = [...form.querySelectorAll('input[type="password"]')].filter(fillable);
      if (fpws.length >= 2) return true;
      if (fpws.some((q) => q.getAttribute('autocomplete') === 'new-password')) return true;
    }
    return false;
  };
  const candidates = pws.filter((p) => !isChangeOrNew(p) && !inDestructiveForm(p));
  if (!candidates.length) return null;
  // When a page has both, prefer the form that is NOT a signup (button says login, not "create
  // account"); otherwise take the first in DOM order (login usually precedes register).
  const loginPw = candidates.find((p) => !p.form || !formLooksLikeSignup(p.form)) || candidates[0];
  // A create-account form is one email + one password too, so everything above still "finds" a
  // login on a signup modal, which is how "Save this login to Rekey?" ended up on higgsfield.ai's
  // Create an account box. If the surrounding context says signup, there is no saved login to
  // fill here: return null so the generate-a-strong-password offer is what the user gets.
  // Only when no OTHER form on the page looks like a real login (that page keeps working).
  if (signupContext(doc, loginPw, true) === 'signup') {
    const otherLogin = candidates.find((p) => p !== loginPw && signupContext(doc, p, true) !== 'signup');
    if (!otherLogin) return null;
    return buildLoginFields(otherLogin, doc);
  }

  return buildLoginFields(loginPw, doc);
}

// Given the chosen password field, pick the username box that goes with it.
function buildLoginFields(loginPw, doc) {
  const scope = scopeFor(loginPw, doc);
  // Use ~= (whitespace-token match) not = : real sites set autocomplete to token lists like
  // "username webauthn" or "email username" (e.g. Wikipedia), which an exact match would miss.
  // First USABLE match, not the first match: chess.com's first email box is a hidden copy (see fillable).
  let user = [...scope.querySelectorAll('input[autocomplete~="username"], input[autocomplete~="email"], input[type="email"]')].find(fillable) || null;
  if (!user) {
    const texts = [...scope.querySelectorAll('input[type="text"], input:not([type])')].filter(fillable);
    user = texts.length ? texts[texts.length - 1] : null;
  }
  return { user: user && fillable(user) ? user : null, pass: loginPw };
}

// ---- Lone "new password" boxes (4 Oct 2026, Ticketmaster) -------------------------------
// Some change forms are ONE box: no current password, no confirm, no new-password tag.
// Ticketmaster's "Update Password" card is exactly that. Read the field's own wording first,
// then the small card around it. "Reset" and "create" are left out on purpose: login pages
// carry "Reset password" links and signups say "Create a password".
const NEW_PW_WORD_RE = /\bnew\s*(?:pass(?:word)?|pwd|pw)\b|\bnewpass/;
const CHANGE_CTX_RE = /\b(?:update|change|set|choose)\s+(?:your\s+|a\s+)?(?:new\s+)?password\b|\bnew\s+password\b|\bpassword\s+must\s+(?:include|contain|have)\b|\bmust\s+include\s+at\s+least\b/i;


// The <label> sitting just above a box (or just above its wrapper), for pages whose labels are not
// tied to the box. chess.com Settings > Change Password (1 Dec 2026): <label for="current-password">
// over a box with NO id, name, placeholder or aria-label, so Rekey could not tell the current box
// from the new one and offered nothing. Stops climbing once a wrapper holds another password box,
// so one box never borrows its neighbour's label.
function precedingLabelText(el) {
  try {
    for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentElement, i++) {
      if (n !== el && n.querySelectorAll && n.querySelectorAll('input[type="password"]').length > 1) break;
      let s = n.previousElementSibling;
      while (s && /^(BR|SCRIPT|STYLE)$/.test(s.tagName)) s = s.previousElementSibling;
      if (s && s.tagName === 'LABEL') return ((s.textContent || '') + ' ' + (s.getAttribute('for') || '').replace(/[^a-z0-9]+/gi, ' ')).toLowerCase();
      if (s) break;
    }
  } catch (_) { /* detached */ }
  return '';
}

function labelTexts(el) {
  const out = [];
  try {
    const lab = el.closest && el.closest('label');
    if (lab) out.push(lab.textContent || '');
    else out.push(precedingLabelText(el));
    const ids = String((el.getAttribute && el.getAttribute('aria-labelledby')) || '').split(/\s+/).filter(Boolean);
    const doc = el.ownerDocument;
    for (const id of ids) { const n = doc && doc.getElementById(id); if (n) out.push(n.textContent || ''); }
  } catch (_) { /* optional */ }
  return out.join(' ').toLowerCase();
}

export function looksNewPasswordBox(pw, doc) {
  if (!pw || !pw.getAttribute) return false;
  if (pw.getAttribute('autocomplete') === 'current-password') return false;
  const own = wordingHint(pw) + ' ' + labelTexts(pw);
  if (CURRENT_WORD_RE.test(own)) return false;
  if (NEW_PW_WORD_RE.test(own)) return true;
  doc = doc || pw.ownerDocument;
  // The card around the box: the innermost container whose text says change/update/new
  // password decides. If that same container also says "sign in", it is a login, not a change.
  const texts = scopeTextsFor(pw, doc).filter((t) => t.length <= 800).slice(0, 4);
  const hit = texts.find((t) => CHANGE_CTX_RE.test(t));
  if (!hit) return false;
  return !LOGIN_RE.test(hit);
}

// A change form that is just ONE new-password box (see above). Returns the same shape as
// capture-core's findChangePasswordForm, with current and confirm null, so the change watcher
// and "Generate & fill" handle it. Never a signup, a delete-account box, or a box sitting next
// to a username/email field (that is a login or a signup).
export function findSoloChangeForm(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  const pws = deepQueryAll(doc, 'input[type="password"]').filter(fillable);
  for (const p of pws) {
    const scope = scopeFor(p, doc);
    const mates = pws.filter((q) => scopeFor(q, doc) === scope);
    if (mates.length !== 1) continue;
    if (looksCurrentPw(p) || inDestructiveForm(p)) continue;
    if (signupContext(doc, p, true) === 'signup') continue;
    if (p.form) {
      const idBox = [...p.form.querySelectorAll('input[type="email"], input[autocomplete~="username"], input[autocomplete~="email"]')].filter(fillable);
      if (idBox.length) continue;
    }
    if (!looksNewPasswordBox(p, doc)) continue;
    return { current: null, newPass: p, confirm: null, form: p.form || null };
  }
  return null;
}

// Build a lowercase "hints" string from a field's attributes + its <label>, so we can
// recognise current/new/confirm password fields even on forms that DON'T set autocomplete.
function fieldHints(el) {
  if (!el || !el.getAttribute) return '';
  const parts = [
    el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'),
    el.getAttribute('aria-label'), el.getAttribute('autocomplete'),
  ];
  try {
    const id = el.getAttribute('id');
    const doc = el.ownerDocument;
    if (id && doc) {
      const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const lab = doc.querySelector('label[for="' + esc + '"]');
      if (lab) parts.push(lab.textContent || '');
    }
  } catch (_) { /* label lookup optional */ }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

// A field is a CURRENT-password field if tagged as such, OR its name/id/placeholder/label
// says so. Recognising the untagged case is what stops F3 (typing a fresh password into
// the current-password box on a change form that omits autocomplete attributes).
function looksCurrentPw(el) {
  if (el.getAttribute('autocomplete') === 'current-password') return true;
  if (/\b(current|old|existing|previous)\b/.test(fieldHints(el))) return true;
  // The visible label too, wrapping or just above (airtable.com/account, 15 Dec 2026: no attributes
  // at all, so the current box was taken for a confirm box and got the generated password).
  return CURRENT_WORD_RE.test(labelTexts(el));
}

// "Confirm / repeat / re-enter your password" - the SECOND box, never the one being set.
const CONFIRM_FIELD_RE = /\b(confirm|confirmation|repeat|re|retype|reenter|verify|verification|again|match)\b/;
const CURRENT_WORD_RE = /\b(current|old|existing|previous|orig|original)\b/;

// A field's WORDING - name, id, placeholder, aria-label, <label> - with the autocomplete
// attribute deliberately left out. fieldHints() folds autocomplete in, which is fine everywhere
// except the one question below, where that attribute is precisely what is on trial.
function wordingHint(el) {
  if (!el || !el.getAttribute) return '';
  const raw = (el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' '
    + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '');
  let out = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').toLowerCase();
  try {
    const id = el.getAttribute('id');
    const doc = el.ownerDocument;
    if (id && doc) {
      const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const lab = doc.querySelector('label[for="' + esc + '"]');
      if (lab) out += ' ' + String(lab.textContent || '').toLowerCase();
    }
  } catch (_) { /* label lookup optional */ }
  return out;
}

export function looksConfirmField(el) { return CONFIRM_FIELD_RE.test(wordingHint(el)); }

// Rails/Devise - and everything that copied it - puts autocomplete="current-password" on the
// password box of a SIGN-UP form (`f.password_field :password` defaults to it) while the
// confirmation box gets autocomplete="new-password". Read literally that pair says "current +
// new", i.e. a change form, so Rekey refuses to touch the box it reads as the current password
// and drops its generated password into the CONFIRMATION box alone. app.airops.com did exactly
// that on 24 Aug 2026: Password stayed empty, "Password confirmation" held 20 random characters,
// and the signup could not be completed. Alex's note on the recording: 'not filling in the
// "passwords section"'.
//
// The tell is structural, not site-specific: a real change form always has a box for the NEW
// password. A form whose ONLY other password box is a confirmation box has nowhere to put one,
// so the box tagged "current" IS the new password. The "current" claim has to rest on the
// autocomplete attribute alone - if the name, id, placeholder or label really says
// current/old/existing, we believe it and stay out.
export function looksLikeCreatePair(pws) {
  if (!pws || pws.length !== 2) return false;
  const first = pws[0], second = pws[1];
  if (!first || !second || !first.getAttribute) return false;
  if (!looksConfirmField(second) || looksConfirmField(first)) return false;
  if (first.getAttribute('autocomplete') !== 'current-password') return false;
  return !CURRENT_WORD_RE.test(wordingHint(first));
}

const SIGNUP_RE = /(sign[\s-]?up|create\s+(?:an?\s+|your\s+)?account|create\s+account|register|registration|get\s+started|join\s+(?:free|now|us|today)|new\s+account)/i;
const LOGIN_RE = /(sign[\s-]?in|log[\s-]?in|welcome\s+back|let\s+me\s+in)/i; // "Let me in!": last.fm, 4 Dec 2026
// The "switch to the other form" line, the single most reliable tell on a modal that has no
// telling button text. A form that offers you the way OUT to login IS the signup form, and
// vice versa. Checked before the generic word match, because "Already have an account? Log in"
// contains BOTH a signup and a login word and would otherwise read as ambiguous.
const SWITCH_TO_LOGIN_RE = /already\s+(?:have|got)\s+an?\s+account|already\s+(?:registered|a\s+member|signed\s+up)/i;
// last.fm: "Don‘t have a profile? Sign up for FREE" (curly apostrophe, profile not account).
const SWITCH_TO_SIGNUP_RE = /(?:don[‘’'`]?t|do\s+not)\s+have\s+an?\s+(?:account|profile)|not\s+(?:registered|a\s+member)\s*\??|new\s+(?:here|to\s+\w+)\s*\?/i;

// The text of each container around this password field, innermost first (a few levels only).
// A signup modal's tell ("Create an account", "Already have an account? Log in") usually sits
// just OUTSIDE the <form>, which holds nothing but inputs. That is exactly why a form-scoped
// button check alone reads a signup modal as a login, and why higgsfield.ai got "Save this
// login to Rekey?" on its Create an account box. We stop climbing once a container gets big
// enough to be the page shell, whose header almost always carries a "Sign up" link that would
// make every login page look like a signup.
function scopeTextsFor(pw, doc) {
  const out = [];
  try {
    const body = doc && doc.body;
    let el = pw && pw.parentElement;
    for (let i = 0; i < 6 && el && el !== body && el.tagName !== 'HTML'; i++) {
      const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t.length > 1500) break; // page shell, not this form's own copy
      if (t.length >= 12) out.push(t);
      el = el.parentElement;
    }
  } catch (_) { /* detached node */ }
  return out;
}

// Classify the context around a password field: 'signup' | 'login' | null (unknown).
// Signals in confidence order: the form's own button text → the surrounding "already have an
// account?" switch line → generic wording in that same container → the page URL.
// `strict` drops the weakest signal (a bare "sign up" somewhere in the container with no login
// word). Refusing to autofill is more costly than not offering to generate, so the code path
// that SUPPRESSES a saved-login fill asks for strict, and only decisive tells can silence it.
export function signupContext(doc, pw, strict) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  const scope = scopeFor(pw, doc);
  // Strongest signal: the field's OWN form action button — signup word present, login absent.
  let btnText = '';
  try {
    btnText = [...scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')]
      .map((b) => (((b.textContent || '') + ' ' + (b.value || '')))).join(' | ').toLowerCase();
  } catch (_) { /* no scope */ }
  const signupBtn = SIGNUP_RE.test(btnText), loginBtn = LOGIN_RE.test(btnText);
  if (signupBtn && !loginBtn) return 'signup';  // the form's own button clearly says "create account"
  if (loginBtn && !signupBtn) return 'login';   // clearly a login form, a signup-y URL must NOT override it

  // The switch line is directional and specific, so it is safe to look for it a few levels out.
  const texts = scopeTextsFor(pw, doc);
  for (const t of texts) {
    if (SWITCH_TO_LOGIN_RE.test(t)) return 'signup';
    if (SWITCH_TO_SIGNUP_RE.test(t)) return 'login';
  }
  // A bare "sign up" / "sign in" word is much weaker, so only the field's own innermost
  // container gets to vote with it, and never when the caller asked for strict.
  if (!strict && texts.length) {
    const s = SIGNUP_RE.test(texts[0]), l = LOGIN_RE.test(texts[0]);
    if (s && !l) return 'signup';
    if (l && !s) return 'login';
  }
  // Ambiguous everywhere → fall back to the page URL.
  try {
    const url = (((typeof location !== 'undefined' && location.href) || (doc && doc.location && doc.location.href) || '')).toLowerCase();
    if (/sign[\s-]?up|signup|register|\/join\b|create[\s-]?account/.test(url)) return 'signup';
    if (/sign[\s-]?in|signin|\/login\b|log[\s-]?in/.test(url)) return 'login';
  } catch (_) { /* no location */ }
  return null;
}

// Does this page/form look like a SIGN-UP (create account), not a login? A signup page and a
// login page can BOTH be one password box + an email, so we only treat a lone password as
// "generate a new one here" when there's a positive signup signal AND no login signal. This
// lets Rekey offer strong passwords on single-field signups without misfiring on logins.
// 0.1.41: the loose check alone let a stray "Sign up" link inside a login form win, while
// findLoginFields (strict) called the same box a login. Both claimed it: the Fill card went up and
// "Fill a new strong password?" replaced it, and the signup watcher saved the sign-in as a new
// account (last.fm, 4 Dec 2026). Real login evidence (button, switch line or URL) now vetoes.
function looksLikeSignup(doc, pw) {
  return signupContext(doc, pw) === 'signup' && signupContext(doc, pw, true) !== 'login';
}

// Find a CREATE / RESET password form's fields (to fill a fresh strong password).
// Only PURE "set a new password" forms — never a change form that also asks for the
// current password (that's the rotation engine's job). Bailing on change forms — even
// untagged ones — is the F3 fix: generate-&-fill must never touch a current-password box.
export function findNewPasswordFields(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  const pws = deepQueryAll(doc, 'input[type="password"]').filter(fillable);
  if (!pws.length) return null;

  // Any current-password field (tagged OR inferred) → this is a change form → bail. The one
  // exception is a signup form that mislabels its password box as current-password (see
  // looksLikeCreatePair): there is no current password on it to protect.
  const createPair = looksLikeCreatePair(pws);
  if (!createPair && pws.some(looksCurrentPw)) return null;
  // 3+ password fields is almost always current + new + confirm → also a change form.
  if (pws.length >= 3) return null;

  const hasNew = pws.some((p) => p.getAttribute('autocomplete') === 'new-password');
  // A single lone password with no "new-password" marker is normally a login/re-auth — EXCEPT
  // when the page is clearly a SIGN-UP (create account), where that one box IS a new password
  // worth generating. Login pages (button says "Sign in") stay excluded via looksLikeSignup.
  if (!hasNew && pws.length < 2 && !looksLikeSignup(doc, pws[0])) return null;

  // No current-password field is present, so the first (or explicitly-marked) field is
  // safely the new password and the other is confirm.
  // Never let the CONFIRM box be the primary: Rails tags it autocomplete="new-password" too, so
  // picking the first new-password field alone lands the generated password in "Password
  // confirmation" and leaves "Password" empty.
  const newPass = pws.find((p) => p.getAttribute('autocomplete') === 'new-password' && !looksConfirmField(p))
    || pws.find((p) => !looksConfirmField(p))
    || pws[0];
  const confirm = pws.find((p) => p !== newPass) || null;
  return { newPass, confirm };
}

// Is the element actually visible on screen right now (not a hidden/off-screen pre-rendered
// form)? Used to avoid offering "generate a password" on a signup modal that isn't shown.
// Lenient on failure (returns true) so we never suppress a legit prompt by mistake.
export function isOnScreen(el) {
  try {
    if (!el || !el.getBoundingClientRect) return true;
    const r = el.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return false;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || (el.ownerDocument && el.ownerDocument.documentElement.clientWidth) || 0;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || (el.ownerDocument && el.ownerDocument.documentElement.clientHeight) || 0;
    if (!vw || !vh) return true; // no layout info (e.g. tests) → don't suppress
    return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
  } catch (_) { return true; }
}

// Set a field's value so the site's own form model actually notices.
//
// Writing `el.value` puts characters on screen but leaves many sites believing the field is
// still empty, so their validator says "Please enter your password" over a box that visibly
// has one, and the submit button stays dead. Three separate mechanisms cause that, and a fill
// has to satisfy all of them:
//   1. React keeps a private `_valueTracker` and SWALLOWS an input event whose value matches
//      what it last recorded. Rewinding the tracker first makes the change look real.
//   2. Frameworks bind to different events. Angular and Vue listen for `input`, older widgets
//      listen for `change`, and hand-rolled validators often listen for keyup or only run on
//      blur. We emit the whole sequence a human keystroke would produce.
//   3. Validators frequently gate on the field being focused-then-blurred ("touched"), so we
//      focus before typing and blur afterwards to let validation run against the real value.
export function setFieldValue(el, value) {
  if (!el) return false;
  const fire = (Ctor, type, init) => {
    try { el.dispatchEvent(new Ctor(type, { bubbles: true, ...(init || {}) })); }
    catch (_) { try { el.dispatchEvent(new Event(type, { bubbles: true })); } catch (__) {} }
  };
  const K = (typeof KeyboardEvent !== 'undefined') ? KeyboardEvent : Event;
  const I = (typeof InputEvent !== 'undefined') ? InputEvent : Event;

  const previous = el.value;
  try { if (el.focus) el.focus(); } catch (_) { /* focus optional */ }
  fire(K, 'keydown', { key: 'Unidentified' });
  try {
    const proto = (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement)
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
  } catch (_) { el.value = value; }
  // React 16+: rewind its private tracker so the coming input event is not discarded.
  try { if (el._valueTracker && el._valueTracker.setValue) el._valueTracker.setValue(previous); } catch (_) {}
  fire(I, 'input', { inputType: 'insertText', data: value });
  fire(K, 'keyup', { key: 'Unidentified' });
  fire(Event, 'change');
  // Let "you must fill this in" validators re-run now that the value is really there.
  fire(Event, 'blur');
  fire(Event, 'focusout');
  return el.value === value;
}

// ---- "Fill & sign in" (29 Sep 2026) ------------------------------------------------------
// 1Password signs you in with one click from its bar; Rekey used to fill and then leave you to
// find the site's own button. This finds that button for a filled password field. It must NEVER
// pick a button that does something else: social sign-in ("Continue with Google"), "Forgot
// password?", "Sign up", show-password toggles. When unsure it returns null and the caller
// falls back to filling only, which is what Rekey did before.
const SUBMIT_WORDS = /^\s*(log\s*-?\s*in|sign\s*-?\s*in|login|signin|continue|next|submit|go)\b/i;
const NOT_SUBMIT = /delete|remove|deactivate|destroy|close (?:my |your |the )?account|erase|google|apple|facebook|microsoft|github|twitter|linkedin|amazon|passkey|forgot|reset|sign\s*-?\s*up|create|register|join|show|hide|cancel|back|code|without|magic link|sso|single sign/i;

function controlText(el) {
  return String((el.textContent || '') + ' ' + (el.value || '') + ' ' + ((el.getAttribute && el.getAttribute('aria-label')) || '')).replace(/\s+/g, ' ').trim();
}

function usableControl(el) {
  if (!el || el.disabled) return false;
  if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
  const style = (el.getAttribute && (el.getAttribute('style') || '')) || '';
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return false;
  return true;
}

export function findSubmitControl(passField, doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!passField || !doc) return null;
  const sel = 'button, input[type="submit"], input[type="button"], [role="button"]';
  // Visibility is only checked when the page has layout at all (the password field itself has a
  // size); without layout (tests, odd embeds) every control would look invisible.
  let hasLayout = false;
  try { const r = passField.getBoundingClientRect(); hasLayout = !!(r && (r.width || r.height)); } catch (_) {}
  const good = (el) => usableControl(el) && (!hasLayout || isOnScreen(el)) && !NOT_SUBMIT.test(controlText(el));
  const form = passField.form;
  if (form) {
    const all = [...form.querySelectorAll(sel)].filter(good);
    // An explicit submit control first: that is what pressing Enter in the form would press.
    const explicit = all.filter((el) => (el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit')
      || (el.tagName === 'INPUT' && el.type === 'submit'));
    // A <button> with no type is a submit button too, which includes unlabelled icon toggles. So
    // prefer one that says sign in, then one with any label, and take an unlabelled one only if
    // it is the form's single submit control.
    const pick = explicit.find((el) => SUBMIT_WORDS.test(controlText(el)))
      || explicit.find((el) => controlText(el).length > 0)
      || (explicit.length === 1 ? explicit[0] : null);
    if (pick) return pick;
    const worded = all.find((el) => SUBMIT_WORDS.test(controlText(el)));
    if (worded) return worded;
    return null;
  }
  // No <form> (single-page apps): look outward from the field, a few levels at most, for a
  // control whose text says it signs in. Never guess on text alone beyond that.
  let node = passField.parentElement;
  for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
    const hit = [...node.querySelectorAll(sel)].filter(good).find((el) => SUBMIT_WORDS.test(controlText(el)));
    if (hit) return hit;
  }
  return null;
}
