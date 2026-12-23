// Tests passive-capture detection against realistic forms (jsdom).
// Run: node test-capture.js
import { JSDOM } from 'jsdom';
import { extractLogin, looksLikeChangePassword, install, detectLoginError, classifyOutcome, looksLikeAuthUrl, stillShowingLoginForm, credentialsForSubmitClick, extractLoginNear, looksLikeSignupPair } from './capture-core.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

function setup(html, url = 'https://www.example.com/login') {
  const dom = new JSDOM(html, { url });
  global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
  return dom;
}

// 1. A normal login form.
{
  setup(`<form id="f"><input type="email" value="me@x.com"><input type="password" value="s3cret"><button type="submit">Log in</button></form>`);
  const c = extractLogin(document.getElementById('f'));
  ok('extracts username + password from a login form', c.username === 'me@x.com' && c.password === 's3cret');
  ok('login form is NOT flagged as change-password', looksLikeChangePassword(document.getElementById('f')) === false);
}

// 2. A change-password form should be ignored by capture.
{
  setup(`<form id="f"><input type="password" autocomplete="current-password"><input type="password" autocomplete="new-password"></form>`);
  ok('change-password form IS flagged (so capture skips it)', looksLikeChangePassword(document.getElementById('f')) === true);
}

// 3. install() fires on submit, with the (www-stripped) host.
{
  setup(`<form id="f"><input type="text" value="alex"><input type="password" value="pw123"><button type="submit">Go</button></form>`);
  let got = null;
  install((c) => { got = c; });
  document.getElementById('f').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  ok('install() captures on submit with host stripped of www', got && got.password === 'pw123' && got.username === 'alex' && got.host === 'example.com');
}

// 4. An empty password submit captures nothing.
{
  setup(`<form id="f"><input type="text" value="alex"><input type="password" value=""><button type="submit">Go</button></form>`);
  ok('empty password yields no credential', extractLogin(document.getElementById('f')) === null);
}

// 5. A rejected login (Spotify-style inline error) is detected as a failure.
{
  setup(`<div role="alert">Incorrect email address or password.</div>
    <form id="f"><input type="email" value="me@x.com"><input type="password" value="wrongpw"><button type="submit">Log in</button></form>`);
  ok('detects a login failure (wrong password error + password field present)', detectLoginError(document) === true);
}

// 6. A successful login (form gone, no error) is NOT a failure.
{
  setup(`<h1>Welcome back!</h1><nav>Your Library</nav>`, 'https://open.spotify.com/');
  ok('no failure when the login form is gone (success)', detectLoginError(document) === false);
}

// 7. A login page sitting idle (no error yet) is NOT a failure.
{
  setup(`<form id="f"><input type="email"><input type="password"><button type="submit">Log in</button></form>`);
  ok('no failure on a fresh login form with no error message', detectLoginError(document) === false);
}

// 8. Unrelated page text containing "invalid" elsewhere doesn't trip it without a password field.
{
  setup(`<p>Your session was invalid, please continue.</p><a href="/">Home</a>`, 'https://example.com/');
  ok('no false failure when there is no password field on the page', detectLoginError(document) === false);
}

// 9. Outcome polling: the login form still present with no error yet is 'pending'
//    (NOT success) — this is the race fix so a slow rejection can't slip a save through.
{
  setup(`<form id="f"><input type="email" value="me@x.com"><input type="password" value="pw"><button type="submit">Log in</button></form>`);
  ok("still on the login form, no error → 'pending' (don't offer yet)", classifyOutcome(document) === 'pending');
}

// 10. A visible error → 'failure'.
{
  setup(`<div role="alert">Incorrect email address or password.</div>
    <form id="f"><input type="email"><input type="password" value="pw"><button>Log in</button></form>`);
  ok("wrong-password error → 'failure'", classifyOutcome(document) === 'failure');
}

// 11. Login form gone AND we've left the auth page → 'success'.
{
  setup(`<h1>Welcome back</h1><nav>Home</nav>`, 'https://open.spotify.com/');
  ok("login form gone on a non-auth URL → 'success'", classifyOutcome(document) === 'success');
}

// 12. F7 REGRESSION: password field gone but we're STILL on an auth/challenge URL (Amazon-style
//     re-auth after a failed sign-in). This must be 'pending', NOT 'success' — otherwise Rekey
//     prompts to save a password the site never accepted.
{
  setup(`<div><h1>Authentication required</h1><p>For your security, please continue.</p></div>`, 'https://www.amazon.com/ap/signin?ie=UTF8');
  ok("F7: no password field but still on an auth URL → 'pending' (don't offer to save)", classifyOutcome(document) === 'pending');
}

// 13. looksLikeAuthUrl recognises common sign-in URLs and clears real destinations.
{
  ok('auth URL: amazon /ap/signin', looksLikeAuthUrl('https://www.amazon.com/ap/signin') === true);
  ok('auth URL: spotify /login', looksLikeAuthUrl('https://accounts.spotify.com/login') === true);
  ok('non-auth URL: a logged-in home page', looksLikeAuthUrl('https://open.spotify.com/') === false);
  ok('non-auth URL: an account dashboard', looksLikeAuthUrl('https://www.amazon.com/gp/css/homepage.html') === false);
}

// 14. F1 REGRESSION (real Amazon repro): the exact "There was a problem / Your password is
//     incorrect" error, with the password field still present, is detected — this is what
//     now suppresses the "Fill your saved login?" prompt on a failed sign-in page.
{
  setup(`<div><h4>There was a problem</h4><p>Your password is incorrect</p></div>
    <form id="f"><input type="email" value="me@x.com"><input type="password"><button>Sign in</button></form>`,
    'https://www.amazon.ca/ap/signin');
  ok('F1: Amazon "Your password is incorrect" is detected as a login error', detectLoginError(document) === true);
}

// 15. #90 REGRESSION (RegFox-style): multi-field signup with Company + Website + Email + Password.
//     The username must be the EMAIL, never the organization/company name.
{
  setup(`<form id="f">
    <input type="text" name="organization" placeholder="Organization or company name" value="2pacforsure">
    <input type="text" name="website" placeholder="Website URL (optional)" value="">
    <input type="text" name="email" placeholder="Enter email address" value="burner@gmail.com">
    <input type="password" value="Str0ng!pw"><button type="submit">Create account</button></form>`);
  const c = extractLogin(document.getElementById('f'));
  ok('#90: captures the email, not the company name', c.username === 'burner@gmail.com');
}

// 16. Same, but the email field is a proper type=email — still the email, never the org.
{
  setup(`<form id="f">
    <input type="text" name="company" value="AcmeCo">
    <input type="email" value="me@x.com">
    <input type="password" value="pw"><button>Sign up</button></form>`);
  ok('captures type=email username over a company text field', extractLogin(document.getElementById('f')).username === 'me@x.com');
}

// ── Wrong-password-on-a-NEW-site guard (Jul 21) ───────────────────────────────
// Reported by Alex: "if I get the password wrong on a new site, does it still save it?"
// Two layers stop that: (a) a widened error-phrase list, (b) stillShowingLoginForm(), which
// fails closed when the page we land on is still asking for a password.

// 17. Real-world error wordings the old regex missed.
{
  const wordings = [
    'These credentials do not match our records',   // Laravel default
    'Authentication failed',
    'Login failed',
    'Sign-in failed',
    'Bad credentials',                              // Spring Security default
    'Unable to sign in',
    'Failed to log in',
    'Please check your details and try again',
    "We don't recognise that email address",
    'No account found with that email',
    'Your username and password did not match',
    'Your password is incorrect',                   // regression: previously matched
  ];
  let missed = [];
  for (const w of wordings) {
    setup(`<form><input type="text"><input type="password"></form><div role="alert">${w}</div>`);
    if (!detectLoginError(document)) missed.push(w);
  }
  ok('detects all real-world login-failure wordings (' + wordings.length + ')', missed.length === 0);
  if (missed.length) console.log('   missed: ' + JSON.stringify(missed));
}

// 18. Still-innocent text must NOT be read as a login failure (false-positive guard).
{
  const innocent = [
    'Password must be at least 8 characters',
    'Forgot your password?',
    'Show password',
    'Keep me signed in on this device',
    'Your account is protected by two-factor authentication',
  ];
  let falsePos = [];
  for (const w of innocent) {
    setup(`<form><input type="text"><input type="password"></form><div role="alert">${w}</div>`);
    if (detectLoginError(document)) falsePos.push(w);
  }
  ok('does NOT flag innocent password-related copy as a failure', falsePos.length === 0);
  if (falsePos.length) console.log('   false positives: ' + JSON.stringify(falsePos));
}

// 18b. Account-settings copy is not a sign-in error (ifttt.ai/settings, Lab Recorder 9 Dec 2026,
// recording mxfea7i8-6r93no): "...see something you don't recognize?" matched the bare
// "don't recognize" phrase, so the page with the change form read as a failed login.
{
  const innocent = [
    "Lost a device, or see something you don\u2019t recognize? Use \u201cSign out of all other devices\u201d to be sure you're signed out everywhere else.",
    "Lost a device, or see something you don't recognize? Sign out of all other devices.",
    "If you don't recognize this sign-in, change your password.",
    "Didn't recognise a device below? Remove it.",
  ];
  const fp = [];
  for (const w of innocent) {
    setup(`<form><input type="password" name="password"></form><p>${w}</p>`, 'https://ifttt.ai/settings');
    if (detectLoginError(document)) fp.push(w);
  }
  ok('settings-page "don\'t recognize" copy is NOT a login error (ifttt)', fp.length === 0);
  if (fp.length) console.log('   false positives: ' + JSON.stringify(fp));
  const real = [
    "We don't recognise that email address",
    "We didn't recognize that username or password",
    "Sorry, we don't recognize those details",
    "We do not recognize your login details",
    "We don't recognize this email. Try again or create an account.",
  ];
  const missed = [];
  for (const w of real) {
    setup(`<form><input type="text"><input type="password"></form><div role="alert">${w}</div>`);
    if (!detectLoginError(document)) missed.push(w);
  }
  ok('real "we don\'t recognize that email/password" errors still detected (' + real.length + ')', missed.length === 0);
  if (missed.length) console.log('   missed: ' + JSON.stringify(missed));
}

// 18c. A LINK titled like an error is not an error (1password.community forum thread, Lab Recorder
// 11 Dec 2026, recording mxj3meqc-zs5a5l): the "Related topics" sidebar lists a forum topic called
// "That didn't work. Check your password and try again." next to a closed sign-in modal, so the
// thread page read as a failed login. Link text is a title pointing elsewhere, never a message.
{
  setup(`<div class="modal" style="display:none"><form name="login"><input type="text" name="u"><input type="password" name="login[password]"></form></div>
    <div><span><div class="box"><h3>Related topics</h3><ul><li><h4><a href="/topic/show">That didn't work. Check your password and try again.</a><span class="icon">icon</span></h4></li>
    <li><h4><a href="/t/2">Incorrect password after update</a></h4></li></ul></div></span></div>`,
    'https://www.1password.community/1password-at-home-31/auto-generated-password-for-external-hard-drive-incorrect-26463');
  ok('forum topic LINK titled like a password error is NOT a login error (1password.community)', !detectLoginError(document));
  const missed = [];
  for (const h of [
    `<form><input type="text"><input type="password"></form><div class="err">Incorrect password. <a href="/reset">Reset it</a></div>`,
    `<form><input type="text"><input type="password"></form><p>That didn't work. Check your password and try again. <a href="/help">Help</a></p>`,
    `<form><input type="text"><input type="password"></form><div role="alert"><a href="/reset">Wrong password. Reset it?</a></div>`,
  ]) { setup(h); if (!detectLoginError(document)) missed.push(h.slice(60, 140)); }
  ok('real errors that merely CONTAIN a link are still detected (3)', missed.length === 0);
  if (missed.length) console.log('   missed: ' + JSON.stringify(missed));
}

// 19. THE HOLE: redirect to a non-auth URL, error wording we don't know, login form still there.
{
  setup(`<div class="msg">Something went wrong. Give it another go.</div>
    <form><input type="text" name="user"><input type="password" name="pass"><button>Continue</button></form>`,
    'https://app.example.com/home');
  ok('unknown error wording is NOT matched by the phrase list (as expected)', detectLoginError(document) === false);
  ok('...but stillShowingLoginForm() catches it → capture is dropped', stillShowingLoginForm(document) === true);
  ok('...and the old auth-URL check would have MISSED it', looksLikeAuthUrl('https://app.example.com/home') === false);
}

// 20. A form-less SPA login prompt still counts as "rejected" (Etsy-style).
{
  setup(`<div><input type="text"><input type="password"><button>Sign in</button></div>`, 'https://app.example.com/');
  ok('form-less SPA login prompt counts as still-showing-login', stillShowingLoginForm(document) === true);
}

// 21. Pages that legitimately show a password field AFTER a successful login must NOT be
//     treated as failures — otherwise we'd drop good captures (armed saves, heals).
{
  setup(`<h1>Account settings</h1><form>
    <input type="password" autocomplete="current-password">
    <input type="password" autocomplete="new-password">
    <button>Update password</button></form>`, 'https://app.example.com/settings');
  ok('change-password settings page is NOT treated as a failed login', stillShowingLoginForm(document) === false);
}
{
  setup(`<form><input type="email"><input type="password"><button>Create account</button></form>`,
    'https://app.example.com/welcome');
  ok('signup form is NOT treated as a failed login', stillShowingLoginForm(document) === false);
}
{
  setup(`<div style="display:none"><form><input type="text"><input type="password"><button>Log in</button></form></div>
    <h1>Welcome back, Alex</h1>`, 'https://app.example.com/dashboard');
  ok('hidden login modal on a logged-in page is NOT treated as a failed login', stillShowingLoginForm(document) === false);
}
{
  setup(`<h1>Welcome back, Alex</h1><p>You have 3 new messages.</p>`, 'https://app.example.com/dashboard');
  ok('a clean logged-in page is NOT treated as a failed login', stillShowingLoginForm(document) === false);
}

// 22. A page with BOTH a login form and a register form (Hacker News pattern) still counts as
//     a failure — the login half is what we landed back on.
{
  setup(`<form><input type="text"><input type="password"><button>login</button></form>
    <form><input type="text"><input type="password"><button>create account</button></form>`,
    'https://news.example.com/');
  ok('login-beside-register page counts as still-showing-login', stillShowingLoginForm(document) === true);
}

// 23. Non-English sign-in failures (powers the suspect-password flag on international sites).
{
  const wordings = [
    ['es', 'Contraseña incorrecta'],
    ['es', 'Usuario o contraseña incorrectos'],
    ['es', 'Credenciales inválidas'],
    ['fr', 'Mot de passe incorrect'],
    ['fr', 'Échec de la connexion'],
    ['fr', 'Impossible de vous connecter'],
    ['de', 'Falsches Passwort'],
    ['de', 'Anmeldung fehlgeschlagen'],
    ['de', 'Benutzername oder Passwort ist falsch'],
    ['pt', 'Senha incorreta'],
    ['pt', 'Credenciais inválidas'],
    ['it', 'Password errata'],
    ['it', 'Credenziali non valide'],
    ['nl', 'Onjuist wachtwoord'],
    ['nl', 'Inloggen mislukt'],
    ['pl', 'Nieprawidłowe hasło'],
    ['ru', 'Неверный пароль'],
    ['ru', 'Не удалось войти'],
    ['tr', 'Parola hatalı'],
    ['ja', 'パスワードが正しくありません'],
    ['zh', '密码错误'],
    ['zh', '登录失败'],
    ['ko', '잘못된 비밀번호'],
  ];
  let missed = [];
  for (const [lang, w] of wordings) {
    setup(`<form><input type="text"><input type="password"></form><div role="alert">${w}</div>`);
    if (!detectLoginError(document)) missed.push(lang + ': ' + w);
  }
  ok('detects non-English login failures (' + wordings.length + ' across 12 languages)', missed.length === 0);
  if (missed.length) console.log('   missed: ' + JSON.stringify(missed, null, 1));
}

// 24. Innocent non-English copy must NOT trip the detector (false-positive guard).
{
  const innocent = [
    ['es', '¿Olvidaste tu contraseña?'],
    ['es', 'La contraseña debe tener al menos 8 caracteres'],
    ['fr', 'Mot de passe oublié ?'],
    ['fr', 'Afficher le mot de passe'],
    ['de', 'Passwort vergessen?'],
    ['de', 'Angemeldet bleiben'],
    ['pt', 'Esqueceu sua senha?'],
    ['it', 'Password dimenticata?'],
    ['nl', 'Wachtwoord vergeten?'],
    ['ru', 'Забыли пароль?'],
    ['ja', 'パスワードをお忘れですか'],
    ['zh', '忘记密码？'],
    ['ko', '비밀번호를 잊으셨나요?'],
  ];
  let falsePos = [];
  for (const [lang, w] of innocent) {
    setup(`<form><input type="text"><input type="password"></form><div role="alert">${w}</div>`);
    if (detectLoginError(document)) falsePos.push(lang + ': ' + w);
  }
  ok('does NOT flag innocent non-English copy as a failure', falsePos.length === 0);
  if (falsePos.length) console.log('   false positives: ' + JSON.stringify(falsePos, null, 1));
}

// ── Submit-less logins (Jul 28) ───────────────────────────────────────────────
// Found by Alex on goodlifefitness.com: the login is <form method="get"> with no action,
// no name/id/autocomplete on either field, and a js-login-submit button that posts the
// credentials itself. No native `submit` event ever fires, so Rekey captured nothing and
// the accepted "Save this login?" offer silently saved nothing.
const GOODLIFE = `<div class="c-login-block"><form class="c-form" name="login-form" method="get">
  <input type="email" placeholder="Enter email address" value="me@x.com">
  <input type="password" placeholder="Enter password" value="Gym!pw22">
  <a class="c-link">Forgot password</a>
  <button type="submit" class="cmp-button js-login-submit">Log in</button>
</form></div>`;

{
  setup(GOODLIFE, 'https://www.goodlifefitness.com/');
  const btn = document.querySelector('button');
  const c = credentialsForSubmitClick(document, btn);
  ok('GoodLife: a click on the login button yields the credential', !!c && c.username === 'me@x.com' && c.password === 'Gym!pw22');
}

{
  // The same click through install(), which is what actually runs on the page.
  setup(GOODLIFE, 'https://www.goodlifefitness.com/');
  const sent = [];
  install((c) => sent.push(c));
  document.querySelector('button').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  ok('GoodLife: install() captures a login with no native submit event',
    sent.length >= 1 && sent[0].password === 'Gym!pw22' && sent[0].host === 'goodlifefitness.com');
  ok('GoodLife: the same login is sent only once (submit + click de-duped)', sent.length === 1);
}

{
  // Clicking the eye / "Forgot password" next to a filled password is not a login attempt.
  setup(`<form><input type="email" value="me@x.com"><input type="password" value="pw">
    <button type="button" class="toggle">Show password</button><a href="/reset">Forgot password?</a>
    <button type="button" class="submit-cta">Sign in</button></form>`);
  const byText = (s) => [...document.querySelectorAll('button, a')].find((b) => (b.textContent || '').includes(s));
  ok('a "Show password" click captures nothing', credentialsForSubmitClick(document, byText('Show password')) === null);
  ok('a "Forgot password?" click captures nothing', credentialsForSubmitClick(document, byText('Forgot')) === null);
  ok('a non-submit "Sign in" button still captures', !!credentialsForSubmitClick(document, byText('Sign in')));
}

{
  // Clicking a child node inside the button (icon/span) still counts.
  setup(`<form><input type="email" value="me@x.com"><input type="password" value="pw">
    <button type="submit"><span id="lbl">Log in</span></button></form>`);
  ok('a click on a span inside the login button captures', !!credentialsForSubmitClick(document, document.getElementById('lbl')));
}

{
  // Form-less SPA login: no <form> anywhere, just two inputs and a div-button.
  setup(`<header><input type="search" value="dumbbells"></header>
    <div class="auth"><input type="email" value="spa@x.com"><input type="password" value="spapw">
    <div role="button" class="login-btn">Sign in</div></div>`, 'https://app.example.com/');
  const c = credentialsForSubmitClick(document, document.querySelector('[role="button"]'));
  ok('form-less SPA login captures, and takes the email not the search box',
    !!c && c.username === 'spa@x.com' && c.password === 'spapw');
}

{
  // Enter in the password box is a login attempt too.
  setup(`<div><input type="email" value="key@x.com"><input type="password" id="p" value="keypw"></div>`);
  const sent = [];
  install((c) => sent.push(c));
  const p = document.getElementById('p');
  p.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  ok('Enter in the password field captures the login', sent.length === 1 && sent[0].password === 'keypw');
}

{
  // Change-password forms stay out of capture on every new path.
  setup(`<form><input type="password" id="cur" autocomplete="current-password" value="old">
    <input type="password" id="nw" autocomplete="new-password" value="new">
    <button type="submit">Update password</button></form>`);
  ok('change-password form: button click captures nothing', credentialsForSubmitClick(document, document.querySelector('button')) === null);
  ok('change-password form: Enter captures nothing', extractLoginNear(document.getElementById('nw'), document) === null);
}

{
  // Form-less pair, no current-password box: this is a signup or a reset "set your password"
  // screen, and the password the user just committed to IS worth saving. (Changed Jul 31 with
  // the monster.com fix; it used to be skipped, which is how self-typed signups got lost.)
  setup(`<div><input type="email" value="me@x.com">
    <input type="password" value="new1"><input type="password" value="new1">
    <div role="button">Continue</div></div>`);
  const c = credentialsForSubmitClick(document, document.querySelector('[role="button"]'));
  ok('form-less matching pair is captured as a signup/reset', !!c && c.password === 'new1');
}

{
  // Form-less CHANGE form (a current-password box is present) is still never captured.
  setup(`<div><input type="password" placeholder="Current password" value="oldpw">
    <input type="password" placeholder="New password" value="newpw">
    <div role="button">Continue</div></div>`);
  ok('form-less change form (current + new) captures nothing',
    credentialsForSubmitClick(document, document.querySelector('[role="button"]')) === null);
}

{
  // An empty password box means the user hasn't typed anything yet.
  setup(`<form><input type="email" value="me@x.com"><input type="password" value=""><button type="submit">Log in</button></form>`);
  ok('clicking Log in with an empty password captures nothing', credentialsForSubmitClick(document, document.querySelector('button')) === null);
}

// ── Signing up with your OWN password (Jul 31) ────────────────────────────────
// Alex on monster.com: Rekey offered to generate a password, he ignored the card and typed his
// own, finished signing up, and the account was never saved. Two password fields (password +
// confirm) also read as a change-password form, so the generic capture skipped it as well.
{
  setup(`<form id="f">
    <input type="email" value="alex@example.com">
    <input type="password" autocomplete="new-password" value="MyOwnP4ss!">
    <input type="password" autocomplete="new-password" value="MyOwnP4ss!">
    <button type="submit">Create account</button></form>`);
  const f = document.getElementById('f');
  ok('signup password + confirm is recognised as a signup pair', looksLikeSignupPair(f) === true);
  const c = credentialsForSubmitClick(document, document.querySelector('button'));
  ok('a self-typed signup is captured', !!c && c.password === 'MyOwnP4ss!' && c.username === 'alex@example.com');
}

{
  // Untagged version: no autocomplete attributes, the two boxes just match.
  setup(`<form id="f">
    <input type="text" name="email" value="alex@example.com">
    <input type="password" name="password" value="MyOwnP4ss!">
    <input type="password" name="password2" value="MyOwnP4ss!">
    <button type="submit">Sign up</button></form>`);
  ok('untagged signup pair (matching values) is recognised', looksLikeSignupPair(document.getElementById('f')) === true);
  ok('untagged self-typed signup is captured', !!credentialsForSubmitClick(document, document.querySelector('button')));
}

{
  // The guard that must NOT loosen: a real change-password form.
  setup(`<form id="f">
    <input type="password" autocomplete="current-password" value="oldpw">
    <input type="password" autocomplete="new-password" value="newpw">
    <button type="submit">Update</button></form>`);
  ok('change form (current + new) is NOT a signup pair', looksLikeSignupPair(document.getElementById('f')) === false);
  ok('change form still captures nothing', credentialsForSubmitClick(document, document.querySelector('button')) === null);
}

{
  // Untagged change form: "Current password" named field plus a new one, values differ.
  setup(`<form id="f">
    <input type="password" name="current_password" value="oldpw">
    <input type="password" name="new_password" value="newpw">
    <button type="submit">Change password</button></form>`);
  ok('untagged change form is NOT a signup pair', looksLikeSignupPair(document.getElementById('f')) === false);
}

{
  // Two new-password boxes that do not match yet (mid-typing) still count, so a submit is not lost.
  setup(`<form id="f">
    <input type="password" autocomplete="new-password" value="MyOwnP4ss!">
    <input type="password" autocomplete="new-password" value="MyOwnP4s">
    <button type="submit">Create account</button></form>`);
  ok('both boxes marked new-password counts even if they differ', looksLikeSignupPair(document.getElementById('f')) === true);
}

{
  // An empty pair is not a credential.
  setup(`<form id="f">
    <input type="password" autocomplete="new-password" value="">
    <input type="password" autocomplete="new-password" value="">
    <button type="submit">Create account</button></form>`);
  ok('empty signup pair captures nothing', credentialsForSubmitClick(document, document.querySelector('button')) === null);
}


// ── R3. secure.royalbank.com, 27 Aug 2026 ─────────────────────────────────────
// A multi-step sign-in answers a bad password by throwing you back to the USERNAME step, which
// has no password box at all. detectLoginError used to bail on sight of that, so the rejection
// was invisible: the filled password was never flagged suspect and Rekey kept offering it.
{
  setup(`<body><div role="alert">The password you entered is incorrect.</div>
    <input id="userName" type="text"><a id="signinNext">Next</a></body>`,
    'https://secure.royalbank.com/statics/login-service-ui/index#/full/signin');
  ok('a sign-in error on a step with no password box is still detected',
    detectLoginError(document) === true);
}
{
  setup(`<body><h1>Account summary</h1><p>Your last sign-in was incorrect only if you say so.</p></body>`,
    'https://www1.royalbank.com/sgw1/olb/index-en#/summary');
  ok('a page off the auth flow with no password box is not scanned for errors',
    detectLoginError(document) === false);
}
{
  setup(`<body><h1>Welcome back</h1><p>Signed in.</p></body>`,
    'https://example.com/login/success');
  ok('an auth-ish URL with no error text is not a failure',
    detectLoginError(document) === false);
}

// F16. leolist.cc (Lab Recorder, 22 Nov 2026, 5 false alarms): every page carries a closed sign-in
// modal whose error paragraphs sit in the DOM with style="display:none". Hidden error text is not
// a rejection - reading it would mark a good password suspect on any page with such a modal.
{
  setup(`<div class="ll-modal js-modal" id="modal-auth"><form><input type="email" name="login_email">
    <input type="password" name="login_password" class="auth__input">
    <p class="auth__error auth__error--standalone" id="auth-global-error" style="display: none;">
      Something went wrong. You can try again or contact our customer support team</p>
    <button type="submit">Sign In</button></form></div>
    <div class="ll-modal js-modal" id="modal-password-recovery"><p>No worries. Type in your email and we'll send you a new password</p>
    <div> <p class="auth__error js-generic-error" style="display: none;">Something went wrong. You can try again or <a href="/kb">contact us</a></p> </div></div>
    <div class="auth-mfa__errors"><p class="auth__error" id="mfa-incorrect-code" style="display: none;">Incorrect code. Please try again</p></div>`,
    'https://www.leolist.cc/personals/female-escorts/greater-toronto');
  ok('F16: error text inside display:none is NOT a login error (leolist hidden modal)', detectLoginError(document) === false);
  setup(`<form><input type="email"><input type="password"><p hidden>Incorrect password. Try again.</p>
    <div role="alert" style="visibility:hidden">Incorrect password.</div><button>Sign in</button></form>`);
  ok('F16: error text in [hidden] / visibility:hidden alert is NOT a login error', detectLoginError(document) === false);
  setup(`<form><input type="email"><input type="password"><p style="display:none">Incorrect password.</p>
    <p class="err">Incorrect password. Try again.</p><button>Sign in</button></form>`);
  ok('F16: a visible error next to a hidden one is still detected', detectLoginError(document) === true);
}


console.log('\n' + (fail === 0 ? '✅ ALL CAPTURE TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
