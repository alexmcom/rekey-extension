// Tests for the 4 Oct 2026 Ticketmaster / Canva run fixes (jsdom).
// Run: node test-solo-change.js
import { JSDOM } from 'jsdom';
import { findLoginFields, findNewPasswordFields, findSoloChangeForm, looksNewPasswordBox } from './autofill-core.js';
import { extractLogin, detectPasswordChangeError, classifyChangeOutcome, detectPasswordChangeSuccess } from './capture-core.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };
function setup(html, url = 'https://my.ticketmaster.com/security') {
  const dom = new JSDOM(html, { url });
  global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
  global.HTMLInputElement = dom.window.HTMLInputElement; global.Event = dom.window.Event;
  return dom;
}

const sidebar = `<nav><p>Welcome back! Alex</p><a>My Tickets</a><a>Profile Details</a><a>Sign In &amp; Security</a><a>Sign Out</a></nav>`;

// 1. Ticketmaster's Update Password card: one box, visible label, no autocomplete.
{
  setup(`${sidebar}<main><section><h2>Update Password</h2><span>Last Update: 10/04</span>
    <div><div class="lbl">New Password</div><div><input type="password" name="pw"><button type="button">show</button></div></div>
    <p>YOUR PASSWORD MUST INCLUDE AT LEAST:</p><ul><li>12 characters</li><li>1 letter</li><li>1 number</li></ul>
    <button type="button">Update Password</button></section></main>`);
  ok('TM card: NOT treated as a login (no "Fill your saved login")', findLoginFields(document) === null);
  const cf = findSoloChangeForm(document);
  ok('TM card: claimed as a one-box change form', !!cf && cf.newPass && cf.newPass.name === 'pw' && cf.current === null && cf.confirm === null);
  ok('TM card: not handed to the signup path', findNewPasswordFields(document) === null);
}

// 2. Same card inside a <form> with a <label for>.
{
  setup(`<form><label for="np">New Password</label><input id="np" type="password"><button>Update Password</button></form>`);
  ok('labelled one-box form: not a login', findLoginFields(document) === null);
  ok('labelled one-box form: solo change form', !!findSoloChangeForm(document));
}

// 3. Password-only SIGN-IN step (Ticketmaster / Canva) must stay a login.
{
  setup(`<div><h1>Enter your password</h1><p>Sign in to your Ticketmaster account using email me@x.com</p>
    <form><label for="p">Password</label><input id="p" type="password"><a>Forgot Password?</a><button>Sign in</button></form></div>`,
    'https://auth.ticketmaster.com/as/authorization.oauth2');
  ok('password-only sign-in step: still a login', !!findLoginFields(document));
  ok('password-only sign-in step: NOT a solo change form', findSoloChangeForm(document) === null);
}
{
  setup(`<div><h2>Log in to your account</h2><p>with me@x.com</p><label for="p">Password</label><input id="p" type="password" placeholder="Enter password"><a>Forgot password?</a><button>Log in</button></div>`,
    'https://www.canva.com/');
  ok('Canva password step: still a login', !!findLoginFields(document));
  ok('Canva password step: not a solo change form', findSoloChangeForm(document) === null);
}

// 4. Plain login, login with "Reset password" link, signup with "Create a password": untouched.
{
  setup(`<form><input type="email"><input type="password"><a>Reset password</a><button>Log in</button></form>`);
  ok('login with a Reset password link: still a login', !!findLoginFields(document));
  ok('login: no solo change form', findSoloChangeForm(document) === null);
}
{
  setup(`<div><h2>Create an account</h2><form><input type="email"><label for="p">Create a password</label><input id="p" type="password"><button>Sign up</button></form><p>Already have an account? Log in</p></div>`, 'https://x.com/signup');
  ok('signup: not a solo change form', findSoloChangeForm(document) === null);
}
// Camel-case name attribute.
{
  setup(`<div><input type="password" name="newPassword"><button>Save</button></div>`);
  ok('name="newPassword" reads as new', looksNewPasswordBox(document.querySelector('input')));
  ok('name="newPassword": not a login', findLoginFields(document) === null);
}
// Full change form still goes to the 3-box path, not here.
{
  setup(`<form><input type="password" autocomplete="current-password" name="old"><input type="password" name="new"><input type="password" name="confirm"></form>`);
  ok('full change form: solo detector stays out (3 boxes in one form)', findSoloChangeForm(document) === null);
}

// 5. Ticketmaster's reuse error counts as a failed change.
{
  setup(`<div role="alert"><b>Please try again</b><p>To keep your account safe and secure, your new password cannot match a previously used password</p></div><input type="password" id="np" value="x">`);
  ok('TM reuse message is a change error', detectPasswordChangeError(document) === true);
  ok('TM reuse message → classify failure', classifyChangeOutcome(document, { newPass: document.getElementById('np'), current: null }) === 'failure');
}

// 6. Two-step sign-in: username read from the address shown on screen.
{
  setup(`<div><h1>Enter your password</h1><p>Sign in to your Ticketmaster account using email <b>me@x.com</b></p>
    <form id="f"><input type="password" value="pw123"><button>Sign in</button></form></div>`);
  const c = extractLogin(document.getElementById('f'));
  ok('two-step sign-in: username picked up from the page', c && c.username === 'me@x.com');
}
{
  setup(`<form id="f"><input type="hidden" name="username" value="hid@x.com"><input type="password" value="pw"><button>Sign in</button></form>`);
  ok('two-step sign-in: username from a hidden field', extractLogin(document.getElementById('f')).username === 'hid@x.com');
}
{
  setup(`<form id="f"><input type="email" value="real@x.com"><input type="password" value="pw"></form><p>Contact help@site.com</p>`);
  ok('normal login: typed email still wins', extractLogin(document.getElementById('f')).username === 'real@x.com');
}


// 7. Shopify's success banner carries its own close button.
{
  setup(`<div class="banner"><svg></svg>Password changed<button aria-label="close">\u00D7</button></div>`);
  ok('Shopify "Password changed" banner with a close button counts as success', detectPasswordChangeSuccess(document) === true);
  setup(`<p>After your password has been changed you will be signed out.</p>`);
  ok('help text still does not count', detectPasswordChangeSuccess(document) === false);
}

// 8. Run-together page text must not glue the next word onto the address.
{
  setup(`<div><p>Sign in using email</p><b>alex@example.com</b><span>Password</span><span>Your</span><form id="f"><input type="password" value="pw"></form></div>`);
  ok('run-together text: username is the address only', extractLogin(document.getElementById('f')).username === 'alex@example.com');
  setup(`<div><p>Signed in as a.b+tag@mail.example.co.uk.</p><form id="f"><input type="password" value="pw"></form></div>`);
  ok('multi-part domain read whole', extractLogin(document.getElementById('f')).username === 'a.b+tag@mail.example.co.uk');
}

console.log(fail ? `\n❌ ${fail} FAILED (${pass} passed)` : `\n✅ ALL SOLO-CHANGE TESTS PASSED  (${pass}/${pass})`);
process.exit(fail ? 1 : 0);
