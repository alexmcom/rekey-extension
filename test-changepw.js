// Change-password capture: the gap Alex hit on Spotify.
//
// He changed his Spotify password, let Rekey generate one, then changed it again by hand.
// Neither password reached the vault, because a change form was a hard blind spot: the login
// capture path rejects it (correctly - its boxes are not a login) and generate-&-fill refuses
// to run on any page with a current-password box (correctly - it must never clobber that box).
// Nothing owned the case in between.
//
// These tests pin the new path. Run: node test-changepw.js
import { JSDOM } from 'jsdom';
import {
  findChangePasswordForm, detectPasswordChangeError, classifyChangeOutcome,
  changeSaveControlFor, looksLikeSubmitControl,
  looksLikeChangePassword, extractLogin, extractLoginNear, install, stillShowingLoginForm,
} from './capture-core.js';
import { findLoginFields, findNewPasswordFields } from './autofill-core.js';
import { planPasswordChange } from './core.js';
import { hostMatchesSite as hostMatch } from './recipes.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

function setup(html, url = 'https://accounts.spotify.com/en/profile/change-password') {
  const dom = new JSDOM(html, { url });
  global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
  return dom;
}

// The shape Spotify actually serves: current + new + confirm, React, save button with no type.
const SPOTIFY = `
<div id="app">
  <form id="cf">
    <label for="cur">Current password</label>
    <input id="cur" type="password" autocomplete="current-password" value="oldpw123">
    <label for="np">New password</label>
    <input id="np" type="password" autocomplete="new-password" value="NewPw!2026">
    <label for="cp">Repeat new password</label>
    <input id="cp" type="password" autocomplete="new-password" value="NewPw!2026">
    <button id="save" class="Button-sc-1dqy6lx-0">Set new password</button>
  </form>
</div>`;

// ---- 1. Detection -----------------------------------------------------------------------
{
  setup(SPOTIFY);
  const cf = findChangePasswordForm(document);
  ok('finds the change form on a Spotify-shaped page', !!cf);
  ok('picks the current-password box', cf && cf.current === document.getElementById('cur'));
  ok('picks the NEW password box, not the confirm box', cf && cf.newPass === document.getElementById('np'));
  ok('picks the confirm box', cf && cf.confirm === document.getElementById('cp'));
  ok('scopes to the form', cf && cf.form === document.getElementById('cf'));
}

// The old behaviour that made this a blind spot - both still hold, on purpose.
{
  setup(SPOTIFY);
  ok('login autofill still ignores a change form', findLoginFields(document) === null);
  ok('generate-&-fill still refuses a page with a current-password box', findNewPasswordFields(document) === null);
  ok('login capture still flags it as a change form', looksLikeChangePassword(document.getElementById('cf')) === true);
}

// Untagged change form (no autocomplete attributes anywhere) - name/label hints only.
{
  setup(`<form id="f">
    <input type="password" name="oldPassword" value="a">
    <input type="password" name="newPassword" value="b">
    <input type="password" name="confirmNewPassword" value="b">
    <input type="submit" value="Update password">
  </form>`);
  const cf = findChangePasswordForm(document);
  ok('untagged change form is recognised from name hints', !!cf);
  ok('untagged: new box is newPassword, not confirmNewPassword',
    cf && cf.newPass.name === 'newPassword' && cf.confirm.name === 'confirmNewPassword');
}

// Two boxes only, no confirm.
{
  setup(`<form id="f"><input type="password" id="c" placeholder="Current password"><input type="password" id="n" autocomplete="new-password"><button type="submit">Save</button></form>`);
  const cf = findChangePasswordForm(document);
  ok('current + new with no confirm still resolves', cf && cf.newPass.id === 'n' && cf.confirm === null);
}

// Things that must NOT be read as a change form.
{
  setup(`<form id="f"><input type="email"><input type="password" autocomplete="current-password"><button type="submit">Log in</button></form>`);
  ok('a plain login is not a change form', findChangePasswordForm(document) === null);
}
{
  setup(`<form id="f"><input type="password" autocomplete="new-password"><input type="password" autocomplete="new-password"><button type="submit">Create account</button></form>`);
  ok('a signup pair is not a change form (no current box)', findChangePasswordForm(document) === null);
}
{
  setup(`<form id="f"><input type="password" autocomplete="new-password"><input type="password" autocomplete="new-password"><button type="submit">Set new password</button></form>`,
    'https://accounts.spotify.com/password-reset');
  ok('a reset page is left to the new-password path, not claimed here', findChangePasswordForm(document) === null);
  ok('...and the new-password path DOES claim it', !!findNewPasswordFields(document));
}
{
  setup(`<form id="f"><input type="password" autocomplete="current-password" disabled><input type="password" autocomplete="new-password"></form>`);
  ok('a disabled current box is not counted', findChangePasswordForm(document) === null);
}

// ---- 2. Save-button detection (the submit-less SPA gap) ---------------------------------
{
  setup(SPOTIFY);
  const btn = document.getElementById('save');
  ok('a typeless React "Set new password" button is recognised as the save control',
    changeSaveControlFor(btn) === btn);
  ok('...and as a generic submit control', looksLikeSubmitControl(btn) === true);
}
{
  setup(`<form><input type="password" autocomplete="current-password"><input type="password" autocomplete="new-password"><button id="b">Show password</button><span id="s">x</span></form>`);
  ok('a "Show password" toggle is NOT a save control', changeSaveControlFor(document.getElementById('b')) === null);
  ok('a non-button node is not a save control', changeSaveControlFor(document.getElementById('s')) === null);
}
{
  setup(`<form><button id="b">Cancel</button></form>`);
  ok('Cancel is not a save control', changeSaveControlFor(document.getElementById('b')) === null);
}
{
  setup(`<form><button id="b"><span id="inner">Update password</span></button></form>`);
  ok('a click on the label inside the button resolves to the button',
    changeSaveControlFor(document.getElementById('inner')) === document.getElementById('b'));
}
{
  setup(`<form><button id="b">Generate</button></form>`);
  ok("Rekey's own Generate button is not mistaken for a save", changeSaveControlFor(document.getElementById('b')) === null);
}

// ---- 3. Did the change go through? ------------------------------------------------------
{
  setup(SPOTIFY);
  const cf = findChangePasswordForm(document);
  ok('still on the untouched form -> pending', classifyChangeOutcome(document, cf) === 'pending');

  document.getElementById('cf').remove();
  ok('form gone -> success', classifyChangeOutcome(document, cf) === 'success');
}
{
  setup(SPOTIFY);
  const cf = findChangePasswordForm(document);
  cf.current.value = ''; cf.newPass.value = ''; cf.confirm.value = '';
  ok('boxes cleared with no error -> success', classifyChangeOutcome(document, cf) === 'success');
}
{
  setup(SPOTIFY);
  const cf = findChangePasswordForm(document);
  cf.newPass.value = '';
  ok('only the new box cleared (user retyping) -> still pending', classifyChangeOutcome(document, cf) === 'pending');
}
{
  setup(SPOTIFY.replace('</form>', '<div role="alert">Your current password is incorrect.</div></form>'));
  const cf = findChangePasswordForm(document);
  ok('wrong current password -> failure', classifyChangeOutcome(document, cf) === 'failure');
}
{
  setup(SPOTIFY.replace('</form>', '<span class="error">Passwords do not match</span></form>'));
  const cf = findChangePasswordForm(document);
  ok('mismatched confirm -> failure', classifyChangeOutcome(document, cf) === 'failure');
}
{
  setup(SPOTIFY.replace('</form>', '<p>Password is too weak</p></form>'));
  const cf = findChangePasswordForm(document);
  ok('too-weak rejection -> failure', classifyChangeOutcome(document, cf) === 'failure');
}
{
  setup(SPOTIFY.replace('</form>', "<p>Your new password can not be the same as your old one</p></form>"));
  ok('reused-password rejection -> failure', detectPasswordChangeError(document) === true);
}
{
  setup(SPOTIFY.replace('</form>', '<div role="alert">Password updated.</div></form>'));
  const cf = findChangePasswordForm(document);
  ok('a success banner is not read as an error', classifyChangeOutcome(document, cf) === 'pending');
}
{
  setup(SPOTIFY.replace('</form>', '<p>Your password must be at least 8 characters. Use a mix of letters and numbers.</p></form>'));
  ok('ordinary requirement helper text is not an error', detectPasswordChangeError(document) === false);
}
{
  setup(`<form><input type="password" autocomplete="current-password"><input type="password" autocomplete="new-password"><a href="/forgot">Forgot your password?</a></form>`);
  ok('a "forgot password?" link is not an error', detectPasswordChangeError(document) === false);
}

// ---- 4. No double-commit: the login path still stays out of change forms ----------------
{
  setup(SPOTIFY);
  let got = null;
  install((c) => { got = c; });
  document.getElementById('cf').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  ok('submitting a change form does NOT fire a login capture', got === null);
  ok('extractLoginNear on the new-password box returns nothing',
    extractLoginNear(document.getElementById('np'), document) === null);
}
{
  setup(SPOTIFY);
  let got = null;
  install((c) => { got = c; });
  const ev = new window.MouseEvent('click', { bubbles: true });
  document.getElementById('save').dispatchEvent(ev);
  ok('clicking Save on a change form does NOT fire a login capture', got === null);
}

// ---- 5. What the vault does with a confirmed change ------------------------------------
// Replays Alex's Spotify sequence end to end against the real vault logic.
{
  const acct = (over = {}) => ({
    id: 'a_1', site: 'spotify.com', username: 'alex@example.com', secret: 'theRealOne',
    status: 'unknown', lastRotated: null, breachCount: 0, authType: 'password', ...over,
  });

  // Nothing typed → nothing happens.
  ok('an empty password is never committed',
    planPasswordChange([acct()], { host: 'spotify.com', password: '' }, hostMatch).action === 'none');

  // The plain case: one saved account, changed on the site.
  {
    const accounts = [acct()];
    const p = planPasswordChange(accounts, { host: 'accounts.spotify.com', password: 'brandNew1', current: 'theRealOne' }, hostMatch);
    ok('a confirmed change updates the matching account', p.action === 'update' && p.index === 0);
    ok('the new password is stored', p.updated.secret === 'brandNew1');
    ok('the password that still worked is kept as prevSecret', p.updated.prevSecret === 'theRealOne');
    ok('it is pending until a real sign-in proves it', p.updated.verify === 'pending');
    ok('a history receipt is written, not yet verified', p.receipt.action === 'rotated' && p.receipt.verified === false);
    ok('subdomain of the saved site still matches', p.updated.id === 'a_1');
  }

  // ***** The actual Spotify bug, step by step. *****
  {
    // 1. Rekey generated one and (old behaviour) wrote it straight in, unproven.
    let accounts = [acct({ secret: 'rekeyGenerated', prevSecret: 'theRealOne', verify: 'pending' })];
    // 2. Alex then changed it again himself, to something else entirely.
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'typedByAlex', current: 'theRealOne' }, hostMatch);
    ok('a second change on top of an unproven one is recorded', p.action === 'update');
    ok('the vault ends up holding the password he actually set', p.updated.secret === 'typedByAlex');
    ok('prevSecret is still the password that genuinely worked, NOT the unproven generated one',
      p.updated.prevSecret === 'theRealOne');
  }

  // Matching by the current-password box beats guessing, when a site has two accounts.
  {
    const accounts = [
      acct({ id: 'a_1', username: 'work@example.com', secret: 'workPw' }),
      acct({ id: 'a_2', username: 'home@example.com', secret: 'homePw' }),
    ];
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'newHome', current: 'homePw' }, hostMatch);
    ok('the current-password box identifies WHICH account was changed', p.action === 'update' && p.index === 1);
  }
  {
    const accounts = [
      acct({ id: 'a_1', username: 'work@example.com', secret: 'workPw' }),
      acct({ id: 'a_2', username: 'home@example.com', secret: 'homePw' }),
    ];
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'newWork', username: 'WORK@example.com' }, hostMatch);
    ok('failing that, a username shown on the page picks the account', p.action === 'update' && p.index === 0);
  }

  // A stored password flagged 'suspect' is exactly the one a change is most likely fixing.
  {
    const accounts = [acct({ secret: 'staleWrongPw', suspect: true })];
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'freshPw' }, hostMatch);
    ok('the suspect flag is cleared once the site takes a new password', p.updated.suspect === undefined);
  }

  // Site not in the vault at all - Alex's "it did not save it into my Rekey accounts".
  {
    const p = planPasswordChange([], { host: 'accounts.spotify.com', password: 'newPw', username: 'alex@example.com' }, hostMatch);
    ok('a change on an unsaved site creates the account', p.action === 'create');
    ok('...with the new password and the username from the page',
      p.account.secret === 'newPw' && p.account.username === 'alex@example.com');
    ok('...marked fresh', p.account.status === 'fresh' && !!p.account.lastRotated);
  }
  {
    const p = planPasswordChange([], { host: 'spotify.com', password: 'newPw' }, hostMatch);
    ok('a blank username still saves the account rather than dropping the password',
      p.action === 'create' && p.account.username === '');
  }

  // Guards.
  {
    const accounts = [acct({ secret: 'sameAsBefore', verify: 'ok' })];
    ok('re-saving the password already stored is a no-op',
      planPasswordChange(accounts, { host: 'spotify.com', password: 'sameAsBefore' }, hostMatch).action === 'none');
  }
  {
    const accounts = [acct({ authType: 'sso' })];
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'newPw' }, hostMatch);
    ok('an SSO account is never overwritten by a password change', p.action === 'create');
  }
  {
    const accounts = [{ id: 'a_s', site: 'spotify.com', username: 'you@example.com', secret: 'ghp_demo_token', authType: 'password' }];
    const p = planPasswordChange(accounts, { host: 'spotify.com', password: 'newPw' }, hostMatch);
    ok('the sample/demo account is never overwritten', p.action === 'create');
  }
  {
    const accounts = [acct({ site: 'netflix.com' })];
    ok('a change on one site never touches an account on another',
      planPasswordChange(accounts, { host: 'spotify.com', password: 'newPw' }, hostMatch).action === 'create');
  }
}


// ── R1. app.airops.com/users/sign_up, 24 Aug 2026 ──────────────────────────────
// The exact markup the live page serves. Rails tags the SIGN-UP password box
// autocomplete="current-password" and the confirmation box autocomplete="new-password", so
// Rekey read the page as a change form, left "Password" alone and dropped its generated
// password into "Password confirmation". Alex's note on the recording: 'not filling in the
// "passwords section"'. Three attempts, three times only the confirmation box was filled.
const AIROPS_SIGNUP = `<body><form id="email-sign-up-form" class="new_user">
  <label for="user_first_name">First name</label>
  <input type="text" name="user[first_name]" id="user_first_name">
  <label for="user_email">Email</label>
  <input type="email" name="user[email]" id="user_email">
  <label for="user_password">Password</label>
  <input autocomplete="current-password" placeholder="••••••••" type="password" name="user[password]" id="user_password">
  <label for="user_password_confirmation">Password confirmation</label>
  <input autocomplete="new-password" placeholder="••••••••" type="password" name="user[password_confirmation]" id="user_password_confirmation">
  <input type="submit" name="commit" value="Sign up for AirOps">
</form></body>`;
{
  setup(AIROPS_SIGNUP, 'https://app.airops.com/users/sign_up');
  ok('AirOps signup is NOT claimed as a change-password form',
    findChangePasswordForm(document) === null);
}

// R1e. The real thing still works: current + new + confirm is a change form, and the box that
// gets the new password is the new-password box, never the confirmation.
{
  setup(`<form>
    <label for="cur">Current password</label><input type="password" id="cur" autocomplete="current-password">
    <label for="nw">New password</label><input type="password" id="nw" autocomplete="new-password">
    <label for="cf">Confirm new password</label><input type="password" id="cf" name="password_confirmation">
    <button>Save</button></form>`, 'https://example.com/settings/password');
  const cf = findChangePasswordForm(document);
  ok('a genuine change form is still detected', !!cf && cf.current.id === 'cur');
  ok('the new password goes in the new box, not the confirmation', !!cf && cf.newPass.id === 'nw');
  ok('the confirmation box is still paired', !!cf && cf.confirm && cf.confirm.id === 'cf');
}

// R1f. A two-box change form (current + new, no confirm) is still a change form.
{
  setup(`<form>
    <label for="c2">Old password</label><input type="password" id="c2" name="oldPassword">
    <label for="n2">New password</label><input type="password" id="n2" name="newPassword">
    <button>Change</button></form>`, 'https://example.com/account');
  const cf = findChangePasswordForm(document);
  ok('current + new with no confirm is still a change form', !!cf && cf.current.id === 'c2' && cf.newPass.id === 'n2');
}

// chess.com Settings > Change Password (1 Dec 2026, Alex: "the prompt to generate a new password doesn't
// work on the site"). No <form>, and the three boxes have no id, name, placeholder or autocomplete. The
// <label for="current-password"> above each box points at an id that does not exist.
{
  const CHESS = `<div data-is-setting="true"><div><span>Change Password</span></div>
    <div class="change-password-controller-input-rows">
      <label for="current-password"><span>Current password</span></label>
      <div><input type="password" spellcheck="false" value=""><button aria-label="Toggle password visibility" type="button"></button></div>
      <label for="new-password"><span>New password</span></label>
      <div><input type="password" spellcheck="false" value=""><button aria-label="Toggle password visibility" type="button"></button></div>
      <label for="retype-password"><span>Retype password</span></label>
      <div><input type="password" spellcheck="false" value=""><button aria-label="Toggle password visibility" type="button"></button></div>
    </div><div><button type="button">Save</button></div></div>`;
  setup(CHESS, 'https://www.chess.com/settings/account');
  const boxes = [...document.querySelectorAll('input[type=password]')];
  const cf = findChangePasswordForm(document);
  ok('chess.com: formless change form with unlinked labels is found', !!cf);
  ok('chess.com: current / new / retype are the right boxes', cf && cf.current === boxes[0] && cf.newPass === boxes[1] && cf.confirm === boxes[2]);
  ok('chess.com: the current-password box is NOT offered as a login', findLoginFields(document) === null);
  ok('chess.com: landing on the change page right after a sign-in is NOT a "bounced back to login"', stillShowingLoginForm(document) === false);
}

console.log('');
if (fail) { console.log(`FAILED  ${fail} of ${pass + fail}`); process.exit(1); }
console.log(`ALL CHANGE-PASSWORD TESTS PASSED  (${pass}/${pass + fail})`);
