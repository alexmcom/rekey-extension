// test-row11.js: the gaps the Row 11 capture study exposed (2 Oct 2026).
//  1. Full-reload change forms (Codeberg, Hacker News, PythonAnywhere): the landing page decides.
//  2. Codeberg's aria-hidden decoy password box inside the change form.
//  3. A change the site confirmed is saved as working, with a 10-minute Undo.
//  4. Other password managers' web vaults are left alone.
// Run: node test-row11.js
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { looksAlreadySignedIn, detectLoginError, stillShowingLoginForm, classifyChangeLanding, detectPasswordChangeSuccess, detectPasswordChangeError, findChangePasswordForm, isPasswordManagerVault } from './capture-core.js';
import { planPasswordChange, undoAdoptedSecret, fillOffer, reconcileCapturedLogin } from './core.js';
import { findLoginFields } from './autofill-core.js';
import { hostMatchesSite } from './recipes.js';

let pass = 0, fail = 0;
const ok = (label, cond, detail) => { if (cond) pass++; else fail++; console.log((cond ? 'PASS ' : 'FAIL ') + label + (cond || !detail ? '' : '  →  ' + detail)); };
const doc = (html) => new JSDOM('<!doctype html><body>' + html + '</body>').window.document;
const fx = (name) => readFileSync(new URL('./fixtures/realsite/' + name + '.html', import.meta.url), 'utf8');

console.log('── landing page verdicts');
const cbForm = fx('real-codeberg-change-password');
const paForm = fx('real-pythonanywhere-change-password');
const withMsg = (page, msg) => page.replace('<body>', '<body>' + msg);
ok('Codeberg success flash over the re-rendered form → success',
  classifyChangeLanding(doc(withMsg(cbForm, '<div class="ui positive message flash flash-success"><p>Your password has been updated. From now on, use your new password to sign in.</p></div>'))) === 'success');
ok('Codeberg wrong current password → failure',
  classifyChangeLanding(doc(withMsg(cbForm, '<div class="ui negative message flash flash-error"><p>The current password is not correct.</p></div>'))) === 'failure');
ok('PythonAnywhere "Your password has been changed." → success',
  classifyChangeLanding(doc(withMsg(paForm, '<div class="alert alert-success">Your password has been changed.</div>'))) === 'success');
ok('PythonAnywhere "old password was entered incorrectly" → failure',
  classifyChangeLanding(doc(withMsg(paForm, '<ul class="errorlist"><li>Your old password was entered incorrectly. Please enter it again.</li></ul>'))) === 'failure');
ok('Django curly-apostrophe mismatch "didn’t match" → failure',
  classifyChangeLanding(doc(withMsg(paForm, '<ul class="errorlist"><li>The two password fields didn’t match.</li></ul>'))) === 'failure');
ok('Hacker News redirect to the front page (no password box, no error) → away (accepted)',
  classifyChangeLanding(doc('<table><tr><td><a href="news">Hacker News</a></td></tr></table>')) === 'away');
ok('redirect to a sign-in page → gone (saved unconfirmed, previous kept one click away)',
  classifyChangeLanding(doc('<form><input name="u"><input type="password" name="p"><button>Sign in</button></form>')) === 'gone');
ok('redirect to a page showing a sign-in error → not away',
  classifyChangeLanding(doc('<p>Wrong username or password.</p>')) !== 'away');
ok('Form back with no message → form (undecided)', classifyChangeLanding(doc(paForm)) === 'form');
ok('Help text that mentions a changed password is not a verdict',
  !detectPasswordChangeSuccess(doc('<p>After your password has been changed, you will be signed out everywhere.</p>')));
ok('"Make sure your new password has been saved" is not a verdict',
  !detectPasswordChangeSuccess(doc('<p>Make sure your new password has been saved somewhere safe.</p>')));
ok('Todoist hint "must be at least 8 characters" is not an error',
  !detectPasswordChangeError(doc(fx('real-todoist-change-password'))));

console.log('── Codeberg decoy box');
const cb = findChangePasswordForm(doc(cbForm));
ok('confirm box is "retype", not the aria-hidden dummy', cb && cb.confirm && cb.confirm.name === 'retype', cb && cb.confirm && cb.confirm.name);
const cbLogin = doc('<form><div aria-hidden="true"><input type="text" name="_autofill_dummy_username" tabindex="-1"><input type="password" name="_autofill_dummy_password" tabindex="-1"></div><input name="user_name" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>');
const lf = findLoginFields(cbLogin);
ok('login with a decoy box still finds the real password field', lf && lf.pass && lf.pass.name === 'password', lf && lf.pass && lf.pass.name);

console.log('── saving a change');
const when = '2026-10-02T22:00:00.000Z';
const acct = { id: 'a1', site: 'codeberg.org', username: 'r11a-rekeytest', secret: 'OLD-pass-1234', authType: 'password' };
const acc = planPasswordChange([acct], { host: 'codeberg.org', password: 'NEW-pass-5678', current: 'OLD-pass-1234', accepted: true }, hostMatchesSite, when);
ok('site-confirmed change → update', acc.action === 'update');
ok('site-confirmed change → verify ok (one-click sign-in next time)', acc.updated.verify === 'ok');
ok('site-confirmed change keeps the old password as prevSecret', acc.updated.prevSecret === 'OLD-pass-1234');
ok('site-confirmed change → receipt verified', acc.receipt.verified === true);
ok('fillOffer is not "pending" after a confirmed change', fillOffer(acc.updated).pending === false);
const un = planPasswordChange([acct], { host: 'codeberg.org', password: 'NEW-pass-5678', current: 'OLD-pass-1234' }, hostMatchesSite, when);
ok('unconfirmed change → verify pending (0.1.11 behaviour kept)', un.updated.verify === 'pending' && un.receipt.verified === false);
ok('unconfirmed change → fillOffer offers the previous password too', fillOffer(un.updated).pending === true && fillOffer(un.updated).altSecret === 'OLD-pass-1234');
const back = undoAdoptedSecret(acc.updated, Date.parse(when) + 60000);
ok('Undo within 10 minutes restores the old password', back && back.secret === 'OLD-pass-1234' && !back.undo);
ok('Undo restores the old verify state (none)', back && back.verify === undefined);
ok('Undo after 10 minutes is refused', undoAdoptedSecret(acc.updated, Date.parse(when) + 11 * 60000) === null);
ok('Undo is refused once the vault holds a different password', undoAdoptedSecret({ ...acc.updated, secret: 'OTHER' }, Date.parse(when) + 60000) === null);
const pend = { ...acct, secret: 'UNPROVEN', prevSecret: 'OLD-pass-1234', verify: 'pending' };
const over = planPasswordChange([pend], { host: 'codeberg.org', password: 'NEW-pass-5678', current: 'OLD-pass-1234', accepted: true }, hostMatchesSite, when);
ok('over a pending rotation, prevSecret stays the proven password (invariant 2)', over.updated.prevSecret === 'OLD-pass-1234');
ok('Undo over a pending rotation puts that exact state back', (() => { const b = undoAdoptedSecret(over.updated, Date.parse(when) + 1000); return b && b.secret === 'UNPROVEN' && b.prevSecret === 'OLD-pass-1234' && b.verify === 'pending'; })());
ok('reconcile leaves a confirmed change alone', reconcileCapturedLogin(acc.updated, 'NEW-pass-5678') === null);
const created = planPasswordChange([], { host: 'news.ycombinator.com', password: 'NEW-pass-5678', accepted: true }, hostMatchesSite, when);
ok('no saved login + confirmed change → create, marked ok', created.action === 'create' && created.account.verify === 'ok');

console.log('── other password managers\' vaults');
for (const [h, e] of [['vault.bitwarden.com', true], ['vault.bitwarden.eu', true], ['pass.proton.me', true], ['my.1password.com', true], ['start.1password.ca', true], ['app.dashlane.com', true],
  ['codeberg.org', false], ['proton.me', false], ['account.proton.me', false], ['bitwarden.com', false], ['fake1password.com', false], ['todoist.com', false]]) {
  ok(`isPasswordManagerVault(${h}) == ${e}`, isPasswordManagerVault(h) === e);
}

console.log('── 0.1.13: "already logged in" is not a rejection');
const wikiAlready = doc(fx('real-wikipedia-already-logged-in'));
ok('Wikipedia "You are already logged in" page is recognised', looksAlreadySignedIn(wikiAlready));
ok('...and is NOT a sign-in error, despite the cookie error box', detectLoginError(wikiAlready) === false);
ok('...and does NOT count as bounced back to the login form', stillShowingLoginForm(wikiAlready) === false);
const wikiBad = doc('<p role="alert">Incorrect username or password entered. Please try again.</p><form><input name="wpName"><input type="password" name="wpPassword"><button>Log in</button></form>');
ok('a real Wikipedia rejection is still a sign-in error', detectLoginError(wikiBad) === true);
ok('"already" wording elsewhere does not count ("Already have an account? Log in")', !looksAlreadySignedIn(doc('<p>Already have an account? Log in</p>')));
const wcc = findChangePasswordForm(doc(fx('real-wikipedia-change-credentials')));
ok('Wikipedia Change credentials is not a current+new change form (handled by the new-password path)', wcc === null);
const sole = { id: 'w1', site: 'auth.wikimedia.org', username: 'ExampleUser', secret: 'BJkQ-old', suspect: true, authType: 'password' };
const wplan = planPasswordChange([sole], { host: 'auth.wikimedia.org', password: 'nXUO-new', current: '', username: '' }, hostMatchesSite, when);
ok('username-less change on a site with one saved login updates THAT login', wplan.action === 'update' && wplan.updated.id === 'w1' && wplan.updated.secret === 'nXUO-new');
ok('...and clears the false "rejected" flag', !wplan.updated.suspect);

console.log(`\n${fail ? '❌' : '✅'} ROW 11 TESTS ${fail ? 'FAILED' : 'PASSED'}  (${pass}/${pass + fail})`);
process.exit(fail ? 1 : 0);
