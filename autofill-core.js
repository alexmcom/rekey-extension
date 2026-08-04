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
  return true;
}

// Does THIS form's own button clearly say "create account / sign up / register" (and not login)?
// Used to pick the login form over a register form when a page shows both.
function formLooksLikeSignup(form) {
  const t = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')]
    .map((b) => ((b.textContent || '') + ' ' + (b.value || ''))).join(' ').toLowerCase();
  return /sign[\s-]?up|create\s+account|register|\bjoin\b/.test(t) && !/sign[\s-]?in|log[\s-]?in/.test(t);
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
    const form = p.form;
    if (form) {
      const fpws = [...form.querySelectorAll('input[type="password"]')].filter(fillable);
      if (fpws.length >= 2) return true;
      if (fpws.some((q) => q.getAttribute('autocomplete') === 'new-password')) return true;
    }
    return false;
  };
  const candidates = pws.filter((p) => !isChangeOrNew(p));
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
  let user = scope.querySelector('input[autocomplete~="username"], input[autocomplete~="email"], input[type="email"]');
  if (!user || !fillable(user)) {
    const texts = [...scope.querySelectorAll('input[type="text"], input:not([type])')].filter(fillable);
    user = texts.length ? texts[texts.length - 1] : null;
  }
  return { user: user && fillable(user) ? user : null, pass: loginPw };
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
  return /\b(current|old|existing|previous)\b/.test(fieldHints(el));
}

const SIGNUP_RE = /(sign[\s-]?up|create\s+(?:an?\s+|your\s+)?account|create\s+account|register|registration|get\s+started|join\s+(?:free|now|us|today)|new\s+account)/i;
const LOGIN_RE = /(sign[\s-]?in|log[\s-]?in|welcome\s+back)/i;
// The "switch to the other form" line, the single most reliable tell on a modal that has no
// telling button text. A form that offers you the way OUT to login IS the signup form, and
// vice versa. Checked before the generic word match, because "Already have an account? Log in"
// contains BOTH a signup and a login word and would otherwise read as ambiguous.
const SWITCH_TO_LOGIN_RE = /already\s+(?:have|got)\s+an?\s+account|already\s+(?:registered|a\s+member|signed\s+up)/i;
const SWITCH_TO_SIGNUP_RE = /(?:don'?t|do\s+not|dont)\s+have\s+an?\s+account|not\s+(?:registered|a\s+member)\s*\??|new\s+(?:here|to\s+\w+)\s*\?/i;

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
function looksLikeSignup(doc, pw) {
  return signupContext(doc, pw) === 'signup';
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

  // Any current-password field (tagged OR inferred) → this is a change form → bail.
  if (pws.some(looksCurrentPw)) return null;
  // 3+ password fields is almost always current + new + confirm → also a change form.
  if (pws.length >= 3) return null;

  const hasNew = pws.some((p) => p.getAttribute('autocomplete') === 'new-password');
  // A single lone password with no "new-password" marker is normally a login/re-auth — EXCEPT
  // when the page is clearly a SIGN-UP (create account), where that one box IS a new password
  // worth generating. Login pages (button says "Sign in") stay excluded via looksLikeSignup.
  if (!hasNew && pws.length < 2 && !looksLikeSignup(doc, pws[0])) return null;

  // No current-password field is present, so the first (or explicitly-marked) field is
  // safely the new password and the other is confirm.
  const newPass = pws.find((p) => p.getAttribute('autocomplete') === 'new-password') || pws[0];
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
