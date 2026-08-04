// capture-core.js — passive login-capture logic (single source of truth).
// Loaded as a module by the capture.js content script (via dynamic import) AND
// unit-tested in Node/jsdom. Uses page globals (document/location) + its args.


// Walk the light DOM AND any open shadow roots. Kept local so capture-core stays dependency-free,
// mirroring deepQueryAll in autofill-core. Without this, a login rendered by web components (any
// Lightning/Salesforce page, many design systems) is invisible: querySelectorAll stops dead at
// every shadow boundary.
function deepAll(root, selector) {
  if (!root || !root.querySelectorAll) return [];
  const found = [...root.querySelectorAll(selector)];
  let budget = 20000;
  const visit = (node, depth) => {
    if (depth > 8 || budget <= 0) return;
    let els;
    try { els = node.querySelectorAll('*'); } catch (_) { return; }
    budget -= els.length;
    for (const el of els) {
      const sr = el.shadowRoot;
      if (!sr) continue;
      try { found.push(...sr.querySelectorAll(selector)); } catch (_) {}
      visit(sr, depth + 1);
    }
  };
  visit(root, 0);
  return found;
}

// The element a user actually clicked. Inside shadow DOM an event's `target` is retargeted to the
// host, so without composedPath every click on a web-component login button looks like a click on
// an anonymous wrapper.
function realTarget(e) {
  try { const path = e.composedPath && e.composedPath(); if (path && path.length) return path[0]; } catch (_) {}
  return e.target;
}

// Pull the username + password out of a submitted login form.
export function extractLogin(form) {
  const pw = form.querySelector('input[type="password"]');
  if (!pw || !pw.value) return null;
  let user = form.querySelector('input[autocomplete="username"]')
    || form.querySelector('input[type="email"]')
    || form.querySelector('input[autocomplete="email"]');
  if (!user) {
    // Untagged form (e.g. a signup with Company/Website/Email all as plain text). Pick the real
    // login identifier: prefer an email-ish field, and NEVER a company/website/name/phone field
    // (that's the "2pacforsure org name saved as username" bug).
    const texts = [...form.querySelectorAll('input[type="text"], input:not([type])')];
    const hint = (el) => (((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('autocomplete') || '')).toLowerCase());
    const isBad = (el) => /company|organi[sz]ation|\borg\b|website|\burl\b|first.?name|last.?name|\bfname\b|\blname\b|full.?name|phone|\btel\b|address|zip|postal|city|country|coupon|promo/.test(hint(el));
    const looksId = (el) => /e-?mail|user|login|account/.test(hint(el)) || (el.value && String(el.value).includes('@'));
    user = texts.find((t) => looksId(t) && !isBad(t))   // clear identifier, not an org field
      || texts.filter((t) => !isBad(t)).pop()           // else the last non-org text field
      || (texts.length ? texts[texts.length - 1] : null); // last resort
  }
  return { username: user && user.value ? String(user.value).trim() : '', password: pw.value };
}

// Don't mistake a change-password form (2+ password fields, or a new-password field)
// for a login — those are handled by the rotation flow, not capture.
export function looksLikeChangePassword(form) {
  if (form.querySelectorAll('input[type="password"]').length >= 2) return true;
  if (form.querySelector('input[autocomplete="new-password"]')) return true;
  return false;
}

// Did the login just VISIBLY fail? We only offer to save a password once we're
// confident it was accepted — never a rejected/typo'd one. A failure looks like:
// a password field is still on the page AND a visible message says the credentials
// were wrong. Pure + testable (pass a document/root); conservative on purpose so it
// suppresses saves only when it's genuinely sure the login was rejected.
const LOGIN_ERROR_RE = new RegExp(
  [
    'incorrect', 'wrong password',
    "wrong (?:e-?mail|username|credentials?)",
    "invalid (?:e-?mail|password|login|username|credentials?)",
    // "…password is incorrect", "these credentials do not match our records" (Laravel's default),
    // "username and password did not match". Covers don't/doesn't/do not/does not/did not.
    "(?:password|e-?mail|username|login|credentials?).{0,20}(?:is |are |was |were )?(?:incorrect|invalid|(?:do(?:es)?|did)(?:n'?t| not) match|not recogni[sz]ed)",
    "couldn'?t (?:log|sign) you in", "could not (?:log|sign) you in",
    "couldn'?t find (?:your )?account", 'account (?:was )?not found',
    "that password (?:is|was) (?:incorrect|wrong)",
    // Generic failure banners that carry no field name — common on redirect-style logins,
    // which is exactly where a rejected password could otherwise reach the popup save offer.
    "(?:authentication|authorization|login|log-?in|sign-?\\s?in) (?:has )?failed",
    "failed to (?:log|sign) (?:you )?in",
    "unable to (?:log|sign) (?:you )?in",
    'bad credentials', // Spring Security's default
    "(?:please )?check your (?:details|credentials|e-?mail|password|username|login details)",
    "(?:we )?(?:don'?t|do not|didn'?t) recogni[sz]e",
    "no account (?:found|exists|matches)",
    "(?:e-?mail|username) (?:and|or) password (?:you entered )?(?:is|are|was|were)? ?(?:not )?(?:correct|right)",
  ].join('|'),
  'i',
);

// Non-English sign-in failures. NOTE ON SCOPE: the security guarantee does NOT rest on this list —
// stillShowingLoginForm() (structural) and the SPA timeout both fail closed regardless of language,
// so an unrecognised error never lets a wrong password be saved. What these phrases add is the
// SUSPECT-PASSWORD signal: correctly flagging a *saved* password as wrong when it stops working on
// a non-English site. Kept to high-confidence phrasings that pair a credential noun with a failure
// word, so ordinary copy ("forgot your password?", "password must be 8 characters") can't match.
const LOGIN_ERROR_I18N_RE = new RegExp(
  [
    // Spanish
    "contrase(?:ñ|n)a (?:incorrecta|inv(?:á|a)lida|err(?:ó|o)nea)",
    "(?:usuario|correo) (?:o|y) contrase(?:ñ|n)a (?:incorrectos|inv(?:á|a)lidos|no coinciden)",
    "credenciales (?:incorrectas|inv(?:á|a)lidas)",
    "no (?:pudimos|se pudo) iniciar sesi(?:ó|o)n",
    // French
    "mot de passe (?:incorrect|invalide|erron(?:é|e))",
    "identifiant(?:s)? (?:ou mot de passe )?(?:incorrect|invalide)",
    "(?:é|e)chec de (?:la )?connexion",
    "impossible de vous connecter",
    // German
    "falsches passwort", "passwort .{0,15}(?:falsch|ung(?:ü|u)ltig)",
    "ung(?:ü|u)ltige (?:anmeldedaten|zugangsdaten)",
    "anmeldung fehlgeschlagen",
    "benutzername oder passwort .{0,15}falsch",
    // Portuguese
    "senha (?:incorreta|inv(?:á|a)lida)",
    "(?:usu(?:á|a)rio|e-?mail) (?:ou|e) senha (?:incorretos|inv(?:á|a)lidos)",
    "credenciais inv(?:á|a)lidas",
    "falha ao (?:entrar|fazer login)",
    // Italian
    "password (?:errata|non valida)",
    "credenziali non valide",
    "accesso non riuscito",
    // Dutch
    "(?:onjuist|ongeldig) wachtwoord", "wachtwoord is onjuist",
    "ongeldige inloggegevens", "inloggen mislukt",
    // Polish
    "(?:nieprawid(?:ł|l)owe|b(?:łę|le)dne) has(?:ł|l)o",
    "nieprawid(?:ł|l)owy login",
    // Russian
    "неверный пароль", "неправильный пароль",
    "неверный (?:логин|email|адрес).{0,20}парол",
    "не удалось войти",
    // Turkish
    "(?:parola|şifre|sifre) (?:hatal(?:ı|i)|yanl(?:ı|i)ş)",
    "hatal(?:ı|i) (?:parola|şifre|sifre)",
    "ge(?:ç|c)ersiz kullan(?:ı|i)c(?:ı|i)",
    // Japanese
    "パスワードが(?:正しくありません|違います|間違)",
    "ログインできません", "認証に失敗",
    // Chinese (simplified + traditional)
    "密码错误", "密碼錯誤",
    "(?:用户名|帳號|账号)(?:或|和)密(?:码|碼)错误",
    "登录失败", "登入失敗",
    // Korean
    "비밀번호가 (?:올바르지|일치하지) 않",
    "잘못된 비밀번호",
    "로그인에? 실패",
  ].join('|'),
  'i',
);

export function detectLoginError(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  // Only meaningful while we're still looking at a login form.
  if (!doc.querySelector('input[type="password"]')) return false;

  // Prefer explicit alert regions — that's where sites announce sign-in errors.
  const alerts = doc.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]');
  for (const el of alerts) {
    const t = (el.textContent || '').trim();
    if (t && (LOGIN_ERROR_RE.test(t) || LOGIN_ERROR_I18N_RE.test(t))) return true;
  }
  // Fallback: short visible-ish text blocks (skip giant containers to avoid whole-page matches).
  const nodes = doc.querySelectorAll('p, span, div, label, strong, small');
  for (let i = 0; i < nodes.length; i++) {
    const t = (nodes[i].textContent || '').trim();
    if (t.length > 0 && t.length < 160 && (LOGIN_ERROR_RE.test(t) || LOGIN_ERROR_I18N_RE.test(t))) return true;
  }
  return false;
}

// Is this input actually on screen (not hidden/disabled)? Mirrors autofill-core's `fillable`,
// kept local so capture-core stays dependency-free. Uses layout when the browser offers it
// (offsetParent is null for display:none subtrees) and falls back to attribute checks in jsdom.
function visibleInput(el, hasLayout) {
  if (!el || el.disabled || el.type === 'hidden') return false;
  if (hasLayout) {
    // Authoritative in a real browser: display:none subtrees have no offsetParent and no rects.
    // (getClientRects covers position:fixed, whose offsetParent is legitimately null.)
    return el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0);
  }
  // No layout engine (jsdom, detached document): inspect the ancestor chain for the two ways
  // a hidden login modal is normally suppressed.
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (n.hidden) return false;
    const style = (n.getAttribute && (n.getAttribute('style') || '')) || '';
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return false;
  }
  return true;
}

// Does this document have a working layout engine? jsdom reports 0 for every offset metric,
// so `offsetParent === null` there means "no layout", not "hidden".
function docHasLayout(doc) {
  return !!(doc && doc.body && doc.body.offsetHeight > 0);
}

// Does this form's own button clearly say "create account / sign up / register" (and not login)?
// Modern signup modals often fail that test, their submit button says something neutral like
// "Continue with Email" and the only wording that identifies the form ("Create an account",
// "Already have an account? Log in") lives just outside the <form>. So when the button is
// uninformative, read the text of the smallest container around the form.
function formLooksLikeSignup(form) {
  const t = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')]
    .map((b) => ((b.textContent || '') + ' ' + (b.value || ''))).join(' ').toLowerCase();
  if (/sign[\s-]?up|create\s+account|register|\bjoin\b/.test(t) && !/sign[\s-]?in|log[\s-]?in/.test(t)) return true;
  const SWITCH_TO_LOGIN_RE = /already\s+(?:have|got)\s+an?\s+account|already\s+(?:registered|a\s+member|signed\s+up)/i;
  return nearbyTexts(form).some((t) => SWITCH_TO_LOGIN_RE.test(t));
}

// The text of each container around `el`, innermost first. Only used to look for the very
// specific "Already have an account?" switch line, so a few levels out is safe. Stops once a
// container is big enough to be the page shell, whose header nearly always carries a "Sign up"
// link that would otherwise make every login page look like a signup.
function nearbyTexts(el) {
  const out = [];
  try {
    const doc = el && el.ownerDocument;
    const body = doc && doc.body;
    let n = el;
    for (let i = 0; i < 6 && n && n !== body && n.tagName !== 'HTML'; i++) {
      const t = String(n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim();
      if (t.length > 1500) break;
      if (t.length >= 12) out.push(t);
      n = n.parentElement;
    }
  } catch (_) { /* detached node */ }
  return out;
}

// Is a LOGIN form still on screen? Used to fail closed after a login navigates: if we submitted
// credentials and the page we land on is still asking for a password, that login was almost
// certainly rejected — regardless of whether the URL looks auth-ish or the site's error wording
// is one we recognise. That combination (redirect + unfamiliar error text + non-auth URL) was the
// one path by which a wrong password could still reach the popup's "Save this login?" offer.
//
// Deliberately excludes forms that legitimately appear AFTER a successful login:
//   • change-password / set-password forms (2+ password fields, or a new-password field)
//   • signup/registration forms
//   • hidden login modals kept in the DOM of a logged-in page
export function stillShowingLoginForm(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  // Cheap selector first. Reading a layout metric (offsetHeight/offsetParent) forces the browser
  // to flush layout, which on a page with pending web fonts also forces those to be decoded —
  // any failure there is then logged against OUR stack frame even though the asset is the site's.
  // No password field on the page means no login form, so there is nothing to measure.
  const all = deepAll(doc, 'input[type="password"]');
  if (!all.length) return false;
  const hasLayout = docHasLayout(doc);
  const pws = all.filter((p) => visibleInput(p, hasLayout));
  if (!pws.length) return false;
  return pws.some((pw) => {
    const form = (pw.closest && pw.closest('form')) || null;
    if (!form) return true; // form-less SPA login (e.g. Etsy) — still a visible password prompt
    if (looksLikeChangePassword(form)) return false;
    if (formLooksLikeSignup(form)) return false;
    return true;
  });
}

// Does this URL still look like a sign-in / auth page? A rejected login often reloads the
// login page or bounces to another auth step (e.g. Amazon's /ap/signin challenge) that has
// no password field yet — which would otherwise be misread as success. Used to fail closed.
export function looksLikeAuthUrl(url) {
  url = String(url || (typeof location !== 'undefined' ? location.href : '')).toLowerCase();
  return /(sign-?in|log-?in|signin|login|\/auth\b|authenticate|challenge|\/ap\/signin|sessions\/new|account\/login|u\/login)/.test(url);
}

// After a login is submitted, what happened? Poll this until it stops returning 'pending'.
//  - 'failure' : a wrong-credentials error is visible → never offer to save.
//  - 'success' : the login form is gone AND we've left the auth page → safe to offer.
//  - 'pending' : still on the login form (or a challenge/auth URL) with no error yet →
//                keep waiting. "No password field yet" is NOT success on an auth URL, so a
//                slow rejection or a re-auth challenge can't slip a wrong-password save through.
export function classifyOutcome(doc, url) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return 'pending';
  if (detectLoginError(doc)) return 'failure';
  if (!doc.querySelector('input[type="password"]')) {
    // Password field gone. Only call it success once we've also left the auth page.
    // Fail closed: still on an auth/challenge URL → 'pending' (never save an unproven login).
    if (looksLikeAuthUrl(url)) return 'pending';
    return 'success';
  }
  return 'pending';
}

// ── Submit-less logins ────────────────────────────────────────────────────────
// A native `submit` event is NOT how most modern sites log you in. They hang a click
// handler on the button, call preventDefault (or never use a <form> at all), post the
// credentials with fetch/XHR, then reload or redirect. Rekey used to listen for `submit`
// only, so on those sites it captured NOTHING: the user got the "Save this login?" card,
// accepted it, signed in, and nothing was ever saved. The shape that breaks it is common,
// a form with no action (or no <form> at all) whose button handler does the work.
// So we also treat a click on a login button, and Enter in a password box, as a login
// attempt. This only ever BUFFERS a candidate: the existing outcome checks still decide
// whether it's ever stored, so a rejected password still can't be saved.

// Is this password box asking for the password you ALREADY have? Tagged, or named like it.
function looksCurrentPassword(el) {
  if (!el || !el.getAttribute) return false;
  if (el.getAttribute('autocomplete') === 'current-password') return true;
  const hint = ((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' '
    + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
  return /\b(current|old|existing|previous)\b/.test(hint);
}

// A sign-up form normally has "password" plus "confirm password". Two password fields is also
// the signature of a CHANGE-password form, so capture used to skip both, which meant an account
// you created by typing your own password was never saved. This tells the two apart: a signup
// pair has no current-password box, and either both boxes are marked new-password or they simply
// hold the same value. Reported by Alex after signing up to monster.com without using the
// generated password, and finding nothing in his vault afterwards.
export function looksLikeSignupPair(form) {
  if (!form) return false;
  const pws = [...form.querySelectorAll('input[type="password"]')];
  if (pws.length !== 2) return false;
  if (pws.some(looksCurrentPassword)) return false;
  const first = pws[0].value;
  if (!first) return false;
  const bothNew = pws.every((p) => p.getAttribute('autocomplete') === 'new-password');
  return bothNew || first === pws[1].value;
}

// Buttons that sit next to a password field but are not "log me in".
const NOT_SUBMIT_RE = /show|hide|reveal|toggle|forgot|reset|cancel|close|dismiss|remember|back|help|search|menu|language/i;
// Words that mark a button as the one that submits the credentials.
const SUBMITTY_RE = /log[\s-]?in|sign[\s-]?in|log[\s-]?on|continue|next|submit|enter|go\b|access|proceed|connexion|se connecter|iniciar sesi|entrar|anmelden|accedi|войти|ログイン|로그인|登录|登入/i;

// Walk up from the clicked node to the button-ish element it belongs to, and decide
// whether that button is the login submit. Returns the element, or null.
function submitControlFor(target) {
  for (let n = target; n && n.nodeType === 1; n = n.parentElement) {
    const tag = n.tagName;
    const type = String((n.getAttribute && n.getAttribute('type')) || n.type || '').toLowerCase();
    const isBtn = tag === 'BUTTON'
      || (tag === 'INPUT' && /^(submit|button|image)$/.test(type))
      || (n.getAttribute && n.getAttribute('role') === 'button');
    if (!isBtn) continue;
    const label = ((n.textContent || '') + ' ' + (n.value || '') + ' ' + ((n.getAttribute && n.getAttribute('aria-label')) || '')).trim();
    if (NOT_SUBMIT_RE.test(label)) return null;         // a "show password" / "forgot?" control
    if (type === 'submit') return n;                    // native submit control
    const hint = label + ' ' + String((n.className && n.className.baseVal) || n.className || '');
    if (SUBMITTY_RE.test(hint)) return n;               // "Log in" / js-login-submit / etc.
    return null;                                        // some other button
  }
  return null;
}

// The smallest container around a form-less password field that also holds an identifier
// field. Keeps username-guessing off the rest of the page (site search boxes, newsletter
// inputs) when an SPA login has no <form> at all.
// Step from a node up through its shadow host, so the climb does not stop at the boundary.
function hostOfRoot(node) {
  try { const r = node.getRootNode && node.getRootNode(); return (r && r.host) || null; } catch (_) { return null; }
}

function nearestScope(pw, doc) {
  const ID_SEL = 'input[type="email"], input[autocomplete~="username"], input[autocomplete~="email"], input[type="text"], input:not([type])';
  let n = pw.parentElement || hostOfRoot(pw), hops = 0;
  while (n && hops++ < 8) {
    if (n.querySelector && n.querySelector(ID_SEL)) return n;
    n = n.parentElement || hostOfRoot(n);
  }
  return pw.getRootNode ? (pw.getRootNode().querySelector ? pw.getRootNode() : doc) : doc;
}

// Build a credential from a filled password field, whether or not it lives in a <form>.
// Returns null for change/create-password forms (the rotation flow owns those).
export function extractLoginNear(pw, doc) {
  if (!pw || !pw.value) return null;
  doc = doc || pw.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const form = pw.form || (pw.closest && pw.closest('form'));
  if (form) {
    // A change form is not ours. A signup's password + confirm pair IS: that account is
    // worth saving whether or not the password came from Rekey.
    if (looksLikeChangePassword(form) && !looksLikeSignupPair(form)) return null;
    return extractLogin(form);
  }
  if (!doc) return null;
  const pws = deepAll(doc, 'input[type="password"]');
  const filled = pws.filter((p) => p.value);
  // A change screen with no <form> around it: several password boxes, one of them asking for the
  // password you already have. There is no form to reject at the form level, so reject here.
  // A plain login is untouched: it has a single password box, even though it is correctly tagged
  // autocomplete="current-password".
  if (pws.length >= 2 && pws.some(looksCurrentPassword)) return null;
  // Two filled boxes holding the same value, with no current-password box, is a form-less
  // signup rather than a change form.
  const formlessSignupPair = filled.length === 2 && filled[0].value === filled[1].value
    && !pws.some(looksCurrentPassword);
  if (filled.length >= 2 && !formlessSignupPair) return null;
  if (!formlessSignupPair && pws.some((p) => p.getAttribute('autocomplete') === 'new-password')) return null;
  return extractLogin(nearestScope(pw, doc));
}

// Did this click land on a login button, with a password already typed in? If so, return
// the credential it is about to send. Exported so it can be unit-tested directly.
export function credentialsForSubmitClick(doc, target) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || !target) return null;
  const btn = submitControlFor(target);
  if (!btn) return null;
  const form = btn.form || (btn.closest && btn.closest('form'));
  const filled = (root) => deepAll(root, 'input[type="password"]').filter((p) => p.value);
  const pw = (form ? filled(form)[0] : null) || filled(doc)[0];
  if (!pw) return null;
  return extractLoginNear(pw, doc);
}

// Attach the capture listeners. `send` gets {host, username, password} for each login
// attempt: on a real form submit, on a login-button click, and on Enter in a password
// field. The same login often triggers two of these, so identical credentials sent within
// a few seconds are collapsed into one.
export function install(send) {
  const recent = new Map();
  const fire = (cred) => {
    if (!cred || !cred.password) return;
    const host = (location.hostname || '').replace(/^www\./, '');
    const key = host + ' ' + (cred.username || '') + ' ' + cred.password;
    const now = Date.now();
    if (now - (recent.get(key) || 0) < 3000) return;
    recent.set(key, now);
    if (recent.size > 20) recent.clear();
    send({ host, username: cred.username, password: cred.password });
  };

  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (!f || f.tagName !== 'FORM') return;
    if (looksLikeChangePassword(f) && !looksLikeSignupPair(f)) return;
    fire(extractLogin(f));
  }, true);

  // JS-driven logins that never fire `submit`.
  document.addEventListener('click', (e) => {
    try { fire(credentialsForSubmitClick(document, realTarget(e))); } catch (_) { /* never break the page */ }
  }, true);

  // Enter in the password box submits on most of those same sites.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const t = realTarget(e);
    if (!t || t.tagName !== 'INPUT' || String(t.type).toLowerCase() !== 'password' || !t.value) return;
    try { fire(extractLoginNear(t, document)); } catch (_) { /* never break the page */ }
  }, true);
}
