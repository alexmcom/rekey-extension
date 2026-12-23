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
  let username = user && user.value ? String(user.value).trim() : '';
  // Two-step sign-in (email on one screen, password on the next: Ticketmaster, Canva, Google).
  // The email box is gone by the time the password is submitted, so the login was saved with
  // "(no username)" (4 Oct 2026). Those screens almost always SHOW the address ("Sign in using
  // email you@x.com"), or keep it in a hidden field. Read it from there.
  if (!username) username = identifierShownNear(form);
  return { username, password: pw.value };
}

// Read per text node (see identifierShownNear): Ticketmaster's whole-container text came out as
// "you@x.comPasswordYour" on 4 Oct 2026.
const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}\b/;
export function identifierShownNear(root) {
  try {
    for (const h of root.querySelectorAll('input[type="hidden"], input[readonly], input[disabled]')) {
      const v = String(h.value || '').trim();
      if (EMAIL_IN_TEXT_RE.test(v) && v.length < 120 && /mail|user|login|ident|account/i.test((h.name || '') + ' ' + (h.id || ''))) return v;
    }
    let n = root;
    for (let i = 0; i < 5 && n && n.tagName !== 'BODY' && n.tagName !== 'HTML'; i++, n = n.parentElement) {
      if (String(n.textContent || '').length > 1500) break; // page shell: an address up there may be anyone's
      // One text node at a time: a page's whole textContent glues neighbours together
      // ("email" + "you@x.com" + "Password"), which corrupts both ends of the address.
      const doc = n.ownerDocument;
      const walker = doc && doc.createTreeWalker ? doc.createTreeWalker(n, 4 /* SHOW_TEXT */) : null;
      for (let tn = walker && walker.nextNode(); tn; tn = walker.nextNode()) {
        const m = EMAIL_IN_TEXT_RE.exec(String(tn.nodeValue || ''));
        if (m) return m[0];
      }
    }
  } catch (_) { /* detached */ }
  return '';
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
    // Needs the thing not recognised: a bare "don't recognize" is ordinary settings copy ("see something
    // you don't recognize? Sign out of all other devices", ifttt.ai/settings, Lab Recorder 9 Dec 2026).
    "(?:don['\u2019]?t|do not|didn['\u2019]?t|did not) recogni[sz]e (?:that|this|the|your|those|these)(?: [\\w-]+){0,2} (?:e-?mail|password|username|user ?name|login|account|credentials?|details|combination)",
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

// "You are already logged in as R11d-rekeytest." Wikipedia shows this on its sign-in page (with a
// generic "unexpected error ... cookies" box under it) when the sign-in actually WORKED on another
// of its domains. 0.1.12 read that page as a rejection and flagged the correct password as wrong
// (Row 11, D-RK, 2 Oct 2026 9:45 PM). A page that says you are signed in is never a rejection.
const ALREADY_IN_RE = /\b(?:you are|you're|you have|you've)\s+already\s+(?:been\s+)?(?:logged|signed)\s+in\b|\balready\s+(?:logged|signed)\s+in\s+as\b/i;
export function looksAlreadySignedIn(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  const nodes = doc.querySelectorAll('[role="alert"], [role="status"], p, span, div, strong, li');
  for (let i = 0; i < nodes.length; i++) {
    const t = String(nodes[i].textContent || '').trim();
    if (t && t.length < 160 && ALREADY_IN_RE.test(t)) return true;
  }
  return false;
}

export function detectLoginError(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  if (looksAlreadySignedIn(doc)) return false;
  // Only meaningful while we're still looking at a login. Normally that means a password box is
  // on screen - but a multi-step sign-in answers a bad password by throwing you back to the
  // USERNAME step, which has no password box at all. Bailing there is why secure.royalbank.com
  // could reject a filled password (POST /sgw5/idp/signin -> 400, 27 Aug 2026) without Rekey ever
  // noticing, so the bad password was never flagged suspect and kept being offered. Keep scanning
  // while the URL still says we are inside the auth flow.
  if (!doc.querySelector('input[type="password"]')
    && !looksLikeAuthUrl(doc.location && doc.location.href)) return false;

  // Only text a person can SEE counts. Sites keep closed sign-in modals in the DOM with their error
  // paragraphs pre-rendered as display:none (leolist.cc, Lab Recorder 22 Nov 2026: 5 false
  // "login error" flags on pages where nobody signed in). The raw text is tested first (cheap); only
  // a match pays for the visibility check, which drops hidden descendants as well.
  const isErr = (t) => LOGIN_ERROR_RE.test(t) || LOGIN_ERROR_I18N_RE.test(t);
  const hasLayout = docHasLayout(doc);
  // Prefer explicit alert regions — that's where sites announce sign-in errors.
  const alerts = doc.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"]');
  for (const el of alerts) {
    const t = plainText(el.textContent).trim();
    if (t && isErr(t) && isErr(plainText(shownText(el, hasLayout)).trim())) return true;
  }
  // Fallback: short visible-ish text blocks (skip giant containers to avoid whole-page matches).
  // Link text is a title pointing elsewhere, not a message: a forum's "Related topics" list can hold a
  // topic called "That didn't work. Check your password and try again." (1password.community, Lab
  // Recorder 11 Dec 2026). Outside alert regions, text inside <a> does not count.
  const nodes = doc.querySelectorAll('p, span, div, label, strong, small');
  for (let i = 0; i < nodes.length; i++) {
    const t = (nodes[i].textContent || '').trim();
    if (!(t.length > 0 && t.length < 160 && isErr(t))) continue;
    if (nodes[i].closest && nodes[i].closest('a')) continue;
    let st = shownText(nodes[i], hasLayout);
    for (const a of nodes[i].querySelectorAll('a')) { const at = (a.textContent || '').trim(); if (at) st = st.split(at).join(' '); }
    if (isErr(st.trim())) return true;
  }
  return false;
}

// Is this element (and every ancestor) rendered? Real browser: layout boxes + computed visibility.
// jsdom / detached docs: the attribute ways a closed modal or pre-rendered error is hidden.
function shown(el, hasLayout) {
  if (!el || el.nodeType !== 1) return false;
  if (hasLayout) {
    if (!(el.getClientRects && el.getClientRects().length > 0)) return false;
    try { const cs = el.ownerDocument.defaultView.getComputedStyle(el); if (cs && cs.visibility === 'hidden') return false; } catch (_) {}
    return true;
  }
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (selfHidden(n)) return false;
  return true;
}
function selfHidden(n) {
  if (n.hidden) return true;
  const style = (n.getAttribute && (n.getAttribute('style') || '')) || '';
  return /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
}
// The text of `el` minus anything hidden inside it ('' when `el` itself is hidden).
function shownText(el, hasLayout) {
  if (!shown(el, hasLayout)) return '';
  if (hasLayout && typeof el.innerText === 'string') return el.innerText; // innerText already skips hidden parts
  let out = '';
  const walk = (n) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out += c.nodeValue;
      else if (c.nodeType === 1 && !selfHidden(c) && c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE') walk(c);
    }
  };
  walk(el);
  return out;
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
  if (looksAlreadySignedIn(doc)) return false; // signed in; the form below is "log in as another user
  // Cheap selector first. Reading a layout metric (offsetHeight/offsetParent) forces the browser
  // to flush layout, which on a page with pending web fonts also forces those to be decoded —
  // any failure there is then logged against OUR stack frame even though the asset is the site's.
  // No password field on the page means no login form, so there is nothing to measure.
  const all = deepAll(doc, 'input[type="password"]');
  if (!all.length) return false;
  const hasLayout = docHasLayout(doc);
  const pws = all.filter((p) => visibleInput(p, hasLayout));
  if (!pws.length) return false;
  // The boxes of a change-password form are not a sign-in. chess.com (1 Dec 2026): sign in with
  // Rekey, open Settings > Change Password (no <form>, three boxes) and this said "bounced back to
  // the login form", so the password that had just WORKED was marked rejected and the change card
  // fell back to "Use a new strong password?" without your saved login.
  let changeBoxes = null;
  try { const cf = findChangePasswordForm(doc); if (cf) changeBoxes = new Set([cf.current, cf.newPass, cf.confirm].filter(Boolean)); } catch (_) {}
  return pws.some((pw) => {
    if (changeBoxes && changeBoxes.has(pw)) return false;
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
  // A current-password box means a change form - unless it is the mislabelled Rails signup pair,
  // where capturing the password the user typed themselves is exactly what we want.
  if (!looksLikeCreatePair(pws) && pws.some(looksCurrentPassword)) return false;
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

// ---- Change-password forms -------------------------------------------------------------
// The one place Rekey was completely blind. Login capture rejects a change form on purpose
// (its boxes are not a login), and generate-&-fill refuses to touch any page carrying a
// current-password box (the F3 fix, so we can never clobber it). Between the two, a password
// you changed YOURSELF on a site's own settings page was never seen: the vault kept the
// password you used to have, the next sign-in failed, and there was nothing to restore to.
// Found by Alex on Spotify - generated once, changed again by hand, vault learned neither.
//
// These are pure and unit-tested. capture.js does the watching, background.js does the commit.
// None of this touches the login-capture path, which still ignores change forms exactly as before.

function fieldHint(el) {
  if (!el || !el.getAttribute) return '';
  return ((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' '
    + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' '
    + (el.getAttribute('autocomplete') || '')).toLowerCase();
}

// Field names on change forms are overwhelmingly camelCase or snake_case ("oldPassword",
// "new_password_confirmation"), where a plain \b word match never fires because the word is
// welded to the next one. Split those apart before matching. Local on purpose: the shared
// looksCurrentPassword() keeps its existing, more conservative behaviour everywhere else.
function splitHint(el) {
  if (!el || !el.getAttribute) return '';
  // Built from the RAW attributes: fieldHint() lowercases, which erases the camelCase boundary
  // this split exists to find.
  const raw = (el.getAttribute('name') || '') + ' ' + (el.id || '') + ' '
    + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' '
    + (el.getAttribute('autocomplete') || '');
  return raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').toLowerCase();
}
const CURRENT_RE = /\b(current|old|existing|previous|orig|original)\b/;
// "Confirm / repeat / re-enter your new password" - the second box, not the one being set.
const CONFIRM_RE = /\b(confirm|confirmation|repeat|re|retype|verify|again|match)\b/;

// splitHint() folds the autocomplete attribute in with the wording. This is the same wording
// WITHOUT it - name, id, placeholder, aria-label and the visible <label> - for the one question
// where that attribute is precisely what is on trial (looksLikeCreatePair, below).
function wordingHint(el) {
  if (!el || !el.getAttribute) return '';
  const raw = (el.getAttribute('name') || '') + ' ' + (el.id || '') + ' '
    + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '');
  let out = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').toLowerCase();
  try {
    const doc = el.ownerDocument;
    const lbl = el.id && doc ? doc.querySelector('label[for="' + el.id + '"]') : null;
    if (lbl) out += ' ' + String(lbl.textContent || '').toLowerCase();
    else out += ' ' + precedingLabelText(el);
  } catch (_) { /* detached */ }
  return out;
}

// Rails/Devise - and everything that copied it - puts autocomplete="current-password" on the
// password box of a SIGN-UP form (`f.password_field :password` defaults to it) while the
// confirmation box gets autocomplete="new-password". Read literally that pair says "current +
// new", i.e. a CHANGE form. findChangePasswordForm then claims the page, refuses to touch the
// box it reads as the current password (rightly - that is the F3 rule) and puts the generated
// password in the CONFIRMATION box alone. app.airops.com/users/sign_up did exactly that on
// 24 Aug 2026: Password stayed empty, "Password confirmation" held 20 random characters, and the
// signup could not be submitted. Alex's note on the recording: 'not filling in the "passwords
// section"'.
//
// The tell is structural, not site-specific: a real change form always has a box for the NEW
// password. A form whose ONLY other password box is a confirmation box has nowhere to put one,
// so the box tagged "current" IS the new password. The "current" claim has to rest on the
// autocomplete attribute alone - when the name, id, placeholder or label really says
// current/old/existing we believe it and stay out, and three boxes is a change form regardless.
export function looksLikeCreatePair(pws) {
  if (!pws || pws.length !== 2) return false;
  const first = pws[0], second = pws[1];
  if (!first || !second || !first.getAttribute) return false;
  if (!CONFIRM_RE.test(wordingHint(second)) || CONFIRM_RE.test(wordingHint(first))) return false;
  if (first.getAttribute('autocomplete') !== 'current-password') return false;
  return !CURRENT_RE.test(wordingHint(first));
}

// A current-password box, read leniently enough for camelCase names. Also accepts the visible
// label text, since plenty of change forms carry no useful attributes at all.

// The <label> sitting just above a box (or just above its wrapper), for pages whose labels are not
// tied to the box. chess.com Settings > Change Password (1 Dec 2026): <label for="current-password">
// over a box with NO id, name, placeholder or aria-label, so Rekey could not tell the current box
// from the new one and offered nothing. Stops climbing once a wrapper holds another password box,
// so one box never borrows its neighbour's label.
function precedingLabelText(el) {
  try {
    // airtable.com/account (15 Dec 2026): <label><div>Current password</div><input></label>, no id,
    // name, placeholder or form. The box sits INSIDE its label, so the sibling walk below never saw
    // it, the current box went unrecognised and "Generate & fill" put the new password in BOTH boxes
    // ("Invalid password"). A wrapping label that holds only this one password box is its label.
    const wrap = el.closest && el.closest('label');
    if (wrap && wrap.querySelectorAll('input[type="password"]').length === 1) return String(wrap.textContent || '').toLowerCase();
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

function looksCurrentish(el) {
  if (looksCurrentPassword(el)) return true;
  if (CURRENT_RE.test(splitHint(el))) return true;
  if (CURRENT_RE.test(precedingLabelText(el))) return true;
  try {
    const doc = el.ownerDocument;
    const lbl = el.id && doc ? doc.querySelector('label[for="' + el.id + '"]') : null;
    if (lbl && CURRENT_RE.test((lbl.textContent || '').toLowerCase())) return true;
  } catch (_) { /* detached */ }
  return false;
}

function usableInput(el) {
  if (!el || el.disabled || el.readOnly) return false;
  if (el.type === 'hidden') return false;
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (n.hidden) return false;
    // A box the page hides from people on purpose: Forgejo/Gitea (codeberg.org) put a 1px
    // aria-hidden "autofill-dummy" password box INSIDE the change form to soak up browser
    // autofill. 0.1.11 took it for the confirm box (Row 11, 2 Oct 2026).
    if (n.getAttribute && n.getAttribute('aria-hidden') === 'true') return false;
    const style = (n.getAttribute && (n.getAttribute('style') || '')) || '';
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return false;
  }
  return true;
}

// Find a CHANGE-password form: the current password plus the new one (and usually a confirm).
// Returns { current, newPass, confirm, form } or null.
//
// Requires a current-password box on purpose. Without one the page is a RESET or a signup,
// which findNewPasswordFields + the signup watcher already own - claiming those here would
// double-commit the same password down two paths.
export function findChangePasswordForm(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;
  const all = deepAll(doc, 'input[type="password"]').filter(usableInput);
  if (all.length < 2) return null;
  const current = all.find(looksCurrentish);
  if (!current) return null;
  // Scope to the current-password box's own form when it has one, so a change form sitting on a
  // settings page beside some other password widget can't borrow that widget's field.
  const form = current.form || (current.closest && current.closest('form')) || null;
  const pws = form ? all.filter((p) => (p.form || (p.closest && p.closest('form'))) === form) : all;
  // A signup form that mislabels its password box as current-password is NOT a change form.
  if (looksLikeCreatePair(pws)) return null;
  const rest = pws.filter((p) => p !== current);
  if (!rest.length) return null;
  const newPass = rest.find((p) => p.getAttribute('autocomplete') === 'new-password' && !CONFIRM_RE.test(splitHint(p)))
    || rest.find((p) => !CONFIRM_RE.test(splitHint(p)))
    || rest[0];
  // The confirm box is the one that SAYS confirm/repeat/again when there is one; DOM order only
  // as a fallback, so an extra stray box in the form can't take the confirm slot.
  const others = rest.filter((p) => p !== newPass);
  const confirm = others.find((p) => CONFIRM_RE.test(splitHint(p)) || CONFIRM_RE.test(wordingHint(p)))
    || others[0] || null;
  return { current, newPass, confirm, form };
}

// Did the site just REJECT the password change? Same fail-closed spirit as detectLoginError:
// we only commit a change to the vault when we're confident the site took it, because writing
// a password the site never accepted is exactly what leaves you locked out with no way back.
const CHANGE_ERROR_RE = new RegExp([
  "(?:current|old|existing) password.{0,30}(?:is |was )?(?:in)?correct",
  "(?:current|old|existing) password.{0,30}(?:wrong|invalid|(?:do(?:es)?|did)(?:n'?t| not) match)",
  "(?:incorrect|wrong|invalid) (?:current|old|existing) password",
  // lichess.org (2 Dec 2026): the current-password box gets just "Incorrect password" under it.
  "^\\s*(?:incorrect|wrong|invalid) password\\s*[.!]?\\s*$",
  "passwords? (?:do|does|did)(?:n'?t| not)? ?match",
  "passwords? must match",
  "password (?:is |was )?too (?:short|weak|common|simple)",
  "password (?:is )?not strong enough",
  "(?:please )?(?:choose|pick|use) a (?:stronger|different|new) password",
  "(?:new )?password (?:can ?not|cannot|must not|may not) be (?:the same|reused|one you)",
  // Ticketmaster, 4 Oct 2026: "your new password cannot match a previously used password".
  "password (?:can ?not|cannot|can't|must not|may not) (?:match|be) (?:a |any |one of )?(?:your )?(?:previous(?:ly used)?|recent(?:ly used)?|old|past)",
  "(?:you )?(?:have )?already used this password",
  "(?:does|do)(?:n'?t| not) meet (?:the )?(?:password )?requirements",
  "(?:could ?n'?t|couldn't|could not|unable to|failed to) (?:update|change|save) (?:your )?password",
  // Django ("The two password fields didn't match.", "This password is entirely numeric.").
  "password fields? (?:do|does|did)(?:n'?t| not) match",
  "password is (?:entirely numeric|too similar)",
  // 0.1.35 change matrix (2 Dec 2026): wording that slipped through and got a REJECTED change saved.
  "password (?:you (?:entered|typed|provided|supplied) )?(?:is |was )?(?:incorrect|wrong|invalid|not correct)",
  "something went wrong", "(?:an )?(?:unexpected )?error (?:has )?occurred", "please try again",
  "mot de passe (?:actuel )?(?:est )?(?:incorrect|invalide|erron)", "(?:le )?mot de passe (?:ne correspond|est trop)",
  "contrase(?:ñ|n)a (?:actual )?(?:es )?(?:incorrecta|inv(?:á|a)lida|err(?:ó|o)nea)", "las contrase(?:ñ|n)as no coinciden",
  "(?:falsches|ungültiges) passwort", "passwort (?:ist )?(?:falsch|ungültig|zu schwach)", "passwörter stimmen nicht",
  "senha (?:atual )?(?:incorreta|inválida)", "password (?:attuale )?(?:errata|non valida)",
].join('|'), 'i');

// Messages STYLED as errors (red banners, alerts, error toasts), whatever they say: "Error",
// "Something went wrong", a language Rekey has no wording for. On the page that stays, one that
// APPEARS after Save means the site said no; on a change form reloaded after a submit, one showing
// at all means the same. Success-worded text never counts, nor blocks that hold form controls.
const ERROR_STYLE_SEL = '[role="alert"], .error, .errors, .alert-danger, .alert-error, .flash-error, .flash-danger, .flash-failure, .flash-alert, .text-danger, .invalid-feedback, .toast-error, .notification-error, .message-error, .is-error, .field-error, .form-error';
export function findStyledErrorNodes(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return [];
  const hasLayout = docHasLayout(doc);
  const out = [];
  let nodes = [];
  try { nodes = deepAll(doc, ERROR_STYLE_SEL); } catch (_) { try { nodes = [...doc.querySelectorAll(ERROR_STYLE_SEL)]; } catch (__) { nodes = []; } }
  for (const el of nodes) {
    if (!el || /^(INPUT|TEXTAREA|SELECT|FORM|BODY|HTML|H1|H2|H3|H4|H5|H6|LEGEND|LABEL|BUTTON|A)$/.test(el.tagName)) continue;
    // Red section titles and danger-zone warnings are styling, not an answer (gitea.com: the
    // "Delete Your Account" header carries class "error", 0.1.35).
    const cls = String((el.className && el.className.baseVal) || el.className || '');
    if (/header|heading|title|segment|section|zone|label/i.test(cls)) continue;
    const t = plainText(shownText(el, hasLayout)).trim();
    if (!t || t.length > 200) continue;
    if (/\b(?:delet(?:e|ion|ing)|permanent(?:ly)?|danger zone|cannot be undone|irreversible)\b/i.test(t)) continue;
    if (CHANGE_SUCCESS_RE.test(t) || /^\s*(?:success|saved|done|updated|changed)\b/i.test(t)) continue;
    try { if (el.querySelector && el.querySelector('input, button, select, textarea')) continue; } catch (_) {}
    out.push(el);
  }
  return out;
}

// 0.1.49: the site's own password rules, as short lines of text near the new-password box, with the
// colour each has now. A line that turns red after Save is a refusal, in a site that says it no
// other way. Colour is only compared with itself, so a design that is always red never counts.
const RULE_TEXT_RE = /\b(?:at least|minimum|maximum|no more than|up to|must (?:be|have|contain|include)|one|a)\b[^.]{0,60}\b(?:characters?|letters?|numbers?|digits?|symbols?|uppercase|lowercase|capital)\b|\b\d+\+? (?:or more )?characters\b/i;
const isRed = (c) => { const m = String(c || '').match(/[\d.]+/g); if (!m || (m.length > 3 && Number(m[3]) === 0)) return false; const [r, g, b] = m.map(Number); return r > 130 && r - g > 70 && r - b > 50; };
const colourOf = (el) => { try { return (el.ownerDocument.defaultView || globalThis).getComputedStyle(el).color; } catch (_) { return ''; } };
export function passwordRuleTexts(doc, box) {
  let scope = box && (box.form || box.parentElement); for (let i = 0; scope && !box.form && i < 5 && scope.parentElement && scope.parentElement !== doc.body; i++) scope = scope.parentElement;
  if (!scope) return []; const out = [];
  for (const el of scope.querySelectorAll('li, p, span, small, div, dd')) {
    if (el.children.length > 2) continue; const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t.length < 4 || t.length > 120 || !RULE_TEXT_RE.test(t) || out.some((o) => o.el.contains(el) && o.el !== el && o.text === t)) continue;
    out.push({ el, text: t, red: isRed(colourOf(el)) }); if (out.length > 30) break;
  }
  return out;
}
export function ruleTurnedRed(before) { const hit = (before || []).find((o) => !o.red && o.el.isConnected && isRed(colourOf(o.el))); return hit ? hit.text.replace(/[.\s]+$/, '') : ''; }

// Curly apostrophes ("didn’t") are what most sites actually render; every pattern here is
// written with a straight one.
const plainText = (t) => String(t || '').replace(/[\u2018\u2019\u02BC]/g, "'");

// The site saying the change went through. Kept to short visible messages so instructions like
// "after your password has been changed you will be signed out" in a long paragraph don't count.
const CHANGE_SUCCESS_RE = new RegExp([
  "password (?:has been|was|is now|has|is) (?:successfully )?(?:changed|updated|reset|saved|set)",
  "password (?:successfully )?(?:changed|updated|reset|saved)(?: successfully)?\\s*[.!]?\\s*$",
  "(?:successfully|you(?:'ve| have)(?: successfully)?) (?:changed|updated|reset) (?:your )?password",
  "new password (?:has been |was )?(?:saved|set)",
].join('|'), 'i');

// Every element currently saying "your password was changed". Kept separate from the yes/no
// check so the change watcher can tell a FRESH confirmation from one left over by an earlier
// change on the same page (chess.com keeps its banner up until you reload, 1 Dec 2026).
export function findPasswordChangeSuccessNodes(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return [];
  const out = [];
  const hasLayout = docHasLayout(doc);
  const nodes = doc.querySelectorAll('[role="alert"], [role="status"], [aria-live], .flash, .alert, .message, .notice, .toast, p, span, div, strong, li, h1, h2, h3');
  for (let i = 0; i < nodes.length; i++) {
    // A banner's own close button ("\u00D7") sits inside the same box as the message (Shopify).
    const t = plainText(nodes[i].textContent).replace(/[\u00D7\u2715\u2716]/g, ' ').trim();
    if (!t || t.length >= 200) continue;
    const m = CHANGE_SUCCESS_RE.exec(t);
    if (!m) continue;
    // A confirmation leads with it ("Your password has been updated."). Help text mentions it in
    // passing ("After your password has been changed, you'll be signed out"): not a verdict.
    const before = t.slice(0, m.index);
    if (m.index > 40 || /\b(after|once|when|if|before|until|whenever|make sure|ensure|check|verify|remember|confirm)\b/i.test(before)) continue;
    // Visible only: a hidden "password changed" template is not an answer.
    if (!CHANGE_SUCCESS_RE.test(plainText(shownText(nodes[i], hasLayout)).replace(/[\u00D7\u2715\u2716]/g, ' ').trim())) continue;
    out.push(nodes[i]);
  }
  return out;
}

export function detectPasswordChangeSuccess(doc) {
  return findPasswordChangeSuccessNodes(doc).length > 0;
}

// The page we LANDED on after a change form submitted with a full reload (Codeberg, Hacker News,
// PythonAnywhere: Row 11, 2 Oct 2026). The leaving page can't see the answer, so this one decides:
//   'failure' : a change error is showing          -> drop it, never touch the vault
//   'success' : the site says the password changed -> save it as accepted
//   'away'    : sent on to an ordinary page with no password box and no error (Hacker News goes
//               to the front page) -> it went through; a refused change comes back to a form
//   'gone'    : no change form, but some other password box is here (a sign-in page, say)
//               -> save it, unconfirmed, so the previous password stays one click away
//   'form'    : the change form is back, no message -> undecided; keep looking until the caller's deadline
// A generic success banner on the page a change landed on: lichess.org answers a password change
// with a reload of the same, now empty, form under a green "Success" flash (div.flash.flash-success),
// with no password wording at all (Alex, 2 Dec 2026). Only used on the landing page, right after a
// change was submitted, and only for a visible, short, success-styled message.
const GENERIC_SUCCESS_RE = /^\s*(?:success(?:ful(?:ly)?)?|saved|done|updated|changed|changes saved|all set)\s*[.!]?\s*$/i;
export function detectGenericSuccessBanner(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  const hasLayout = docHasLayout(doc);
  let nodes = [];
  try { nodes = doc.querySelectorAll('[class*="success" i], [role="status"], [role="alert"], [aria-live]'); } catch (_) { return false; }
  for (const el of nodes) {
    const t = plainText(el.textContent || '').trim();
    if (!t || t.length > 40 || !GENERIC_SUCCESS_RE.test(t)) continue;
    if (GENERIC_SUCCESS_RE.test(plainText(shownText(el, hasLayout)).trim())) return true;
  }
  return false;
}

// Every visible short element that says just "Saved!", "Success", "Done"... in any styling (a
// toast is often a plain div). Only meaningful as a NEW element after a Save click, which is how
// the change watcher uses it (0.1.35 matrix: "Saved!" toast on a page that stays).
export function findGenericSuccessNodes(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return [];
  const hasLayout = docHasLayout(doc);
  const out = [];
  let nodes = [];
  try { nodes = deepAll(doc, '[role="status"], [role="alert"], [aria-live], div, p, span, strong, li'); } catch (_) { nodes = []; }
  for (const el of nodes) {
    const raw = plainText(el.textContent || '').trim();
    if (!raw || raw.length > 40 || !GENERIC_SUCCESS_RE.test(raw)) continue;
    if (GENERIC_SUCCESS_RE.test(plainText(shownText(el, hasLayout)).trim())) out.push(el);
  }
  return out;
}

export function classifyChangeLanding(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return 'form';
  if (detectPasswordChangeError(doc)) return 'failure';
  if (findStyledErrorNodes(doc).length && findChangePasswordForm(doc)) return 'failure'; // reloaded form + red banner
  if (detectPasswordChangeSuccess(doc)) return 'success';
  if (detectGenericSuccessBanner(doc)) return 'success';
  if (!findChangePasswordForm(doc)) {
    const anyPw = deepAll(doc, 'input[type="password"]').filter(usableInput).length > 0;
    // detectLoginError() wants a password box on the page; here there is none, so read the text.
    let errText = false;
    try {
      const nodes = doc.querySelectorAll('[role="alert"], p, span, div, strong, li');
      for (let i = 0; i < nodes.length && !errText; i++) {
        const t = plainText(nodes[i].textContent).trim();
        if (t && t.length < 200 && (LOGIN_ERROR_RE.test(t) || CHANGE_ERROR_RE.test(t))) errText = true;
      }
    } catch (_) {}
    if (!anyPw && !errText) return 'away';
    return 'gone';
  }
  return 'form';
}

// Web vaults of other password managers. Their "add login" forms hold a website, a username and
// a password, which is the exact shape of a login, so Rekey saved six vault.bitwarden.com
// "accounts" with the website as the username (Row 6, 30 Sep 2026). Rekey stays out of them.
const VAULT_HOSTS = [
  'vault.bitwarden.com', 'vault.bitwarden.eu', 'pass.proton.me', 'app.dashlane.com',
  'lastpass.com', 'keepersecurity.com', 'keepersecurity.eu', 'app.nordpass.com',
  'app.getrekey.com', // Rekey's own web vault: never offer to save the master password inside the vault it opens
];
export function isPasswordManagerVault(host) {
  const h = String(host || '').replace(/^www\./, '').toLowerCase();
  if (!h) return false;
  if (/(^|\.)1password\.(com|ca|eu)$/.test(h)) return true;
  return VAULT_HOSTS.some((v) => h === v || h.endsWith('.' + v));
}

export function detectPasswordChangeError(doc) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  // Only text a person can SEE counts, same rule as sign-in errors (0.1.24). React settings pages
  // keep their validation messages in the page, hidden, and a hidden "passwords do not match" read
  // as a rejection made Rekey drop a change chess.com had accepted (Alex, 1 Dec 2026 8:35 PM).
  const hasLayout = docHasLayout(doc);
  const seen = (el) => CHANGE_ERROR_RE.test(plainText(shownText(el, hasLayout)).trim());
  const alerts = doc.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"], .error, .invalid-feedback');
  for (const el of alerts) {
    const t = plainText(el.textContent || '').trim();
    if (t && CHANGE_ERROR_RE.test(t) && seen(el)) return true;
  }
  const nodes = doc.querySelectorAll('p, span, div, label, strong, small, li');
  for (let i = 0; i < nodes.length; i++) {
    const t = plainText(nodes[i].textContent).trim();
    if (t.length > 0 && t.length < 200 && CHANGE_ERROR_RE.test(t) && seen(nodes[i])) return true;
  }
  return false;
}

// After a save was attempted on a change form, what happened? Poll until it stops returning
// 'pending'. Same three-way, fail-closed shape as classifyOutcome() for logins:
//   'failure' : the site visibly rejected the change  -> never touch the vault.
//   'success' : the change form is gone, or both boxes were cleared with no error showing.
//   'pending' : no verdict yet, keep polling until the caller's deadline.
// Anything that never resolves stays 'pending' and the caller gives up WITHOUT saving, so an
// unproven password can't reach the vault.
export function classifyChangeOutcome(doc, fields) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || !fields || !fields.newPass) return 'pending';
  if (detectPasswordChangeError(doc)) return 'failure';
  const stillThere = (el) => {
    if (!el) return false;
    try {
      if (typeof el.isConnected === 'boolean') return el.isConnected; // true inside open shadow roots too
      return !!(doc.body && doc.body.contains(el));
    } catch (_) { return false; }
  };
  if (!stillThere(fields.newPass)) return 'success';   // form replaced / page navigated
  // Sites that stay put commonly blank the boxes and show "Password updated". Requiring the
  // CURRENT box to be empty too keeps a user who merely retyped the new one from counting.
  const cleared = !fields.newPass.value && (!fields.current || !fields.current.value);
  if (cleared) return 'success';
  return 'pending';
}

// Controls that sit on a change form but do NOT save it. "generate"/"suggest" matter because
// Rekey (and Chrome) put their own buttons there, and clicking one is not a save attempt.
const NOT_SAVE_RE = /show|hide|reveal|toggle|cancel|close|dismiss|\bback\b|help|search|menu|language|generate|suggest|copy|forgot/i;
// Wording that marks the button which commits a password change. Wider than the login list:
// change forms say "Save", "Update password", "Set new password", rarely "Sign in".
const SAVE_RE = /save|update|change|set\b|confirm|apply|submit|continue|next|done|finish|ok\b|enregistrer|guardar|speichern|salva|сохранить|保存|저장/i;

// Walk up from a clicked node to the button it belongs to, and decide whether that button is
// the one that saves the change. Returns the element, or null. Deliberately generous: a change
// form's save button is often a plain <button> with no type="submit" (React), which is the same
// submit-less gap that used to lose JS/SPA logins.
export function changeSaveControlFor(target) {
  for (let n = target; n && n.nodeType === 1; n = n.parentElement) {
    const tag = n.tagName;
    const type = String((n.getAttribute && n.getAttribute('type')) || n.type || '').toLowerCase();
    const isBtn = tag === 'BUTTON'
      || (tag === 'INPUT' && /^(submit|button|image)$/.test(type))
      || (n.getAttribute && n.getAttribute('role') === 'button')
      || tag === 'A'; // 0.1.35: a link styled as Save ("Save changes" <a href="#">), matrix linkbtn
    if (!isBtn) continue;
    const label = ((n.textContent || '') + ' ' + (n.value || '') + ' ' + ((n.getAttribute && n.getAttribute('aria-label')) || '')).trim();
    if (NOT_SAVE_RE.test(label)) return null;
    if (type === 'submit') return n;
    const hint = label + ' ' + String((n.className && n.className.baseVal) || n.className || '');
    if (SAVE_RE.test(hint)) return n;
    return null;
  }
  return null;
}

// Is this button-ish node a plausible "submit this form" control? Used by the signup/new-password
// watcher, which previously only recognised a native submit event or an input/button[type=submit]
// - so a React form whose button carries no type saved nothing at all (the submit-less gap that
// was fixed for logins in v0.1.2 but never applied here).
export function looksLikeSubmitControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  const type = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase();
  const isBtn = tag === 'BUTTON'
    || (tag === 'INPUT' && /^(submit|button|image)$/.test(type))
    || (el.getAttribute && el.getAttribute('role') === 'button');
  if (!isBtn) return false;
  const label = ((el.textContent || '') + ' ' + (el.value || '') + ' ' + ((el.getAttribute && el.getAttribute('aria-label')) || '')).trim();
  if (NOT_SAVE_RE.test(label)) return false;
  if (type === 'submit') return true;
  const hint = label + ' ' + String((el.className && el.className.baseVal) || el.className || '');
  return SAVE_RE.test(hint) || /sign[\s-]?up|create\s+account|register|\bjoin\b|sign[\s-]?in|log[\s-]?in/i.test(hint);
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
