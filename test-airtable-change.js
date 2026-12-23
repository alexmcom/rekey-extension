// airtable.com/account change form (15 Dec 2026, Row 139 clip). Each box sits INSIDE its label,
// with no id, name, placeholder, autocomplete or <form>. 0.1.43 missed the current box and
// "Generate & fill" wrote the new password into both boxes. Run: node test-airtable-change.js
import { JSDOM } from 'jsdom';
import { findChangePasswordForm } from './capture-core.js';
import { findNewPasswordFields, findLoginFields } from './autofill-core.js';
let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };
const AIRTABLE = `<div class="flex flex-wrap mt2"><div class="py2 pr3 col-6">
  <div>Update your password</div>
  <label class="col-12 block mb1"><div>New password</div><input type="password" class="col-12"></label>
  <label class="col-12 block mb1"><div>Current password</div><input type="password" class="col-12"></label>
  <div><button>Cancel</button><button>Save new password</button></div></div></div>`;
const dom = new JSDOM(AIRTABLE, { url: 'https://airtable.com/account' });
global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
const [newBox, curBox] = [...document.querySelectorAll('input[type=password]')];
ok('generate & fill stays off the change form', findNewPasswordFields(document) === null);
const cf = findChangePasswordForm(document);
ok('change form found', !!cf);
ok('current = the box labelled Current password', cf && cf.current === curBox);
ok('new = the box labelled New password', cf && cf.newPass === newBox);
ok('no confirm box invented', cf && cf.confirm === null);
// A plain signup with password + confirm inside labels must still get Generate & fill.
const SIGNUP = `<form><label>Email<input type="email"></label><label><div>Password</div><input type="password"></label>
  <label><div>Confirm password</div><input type="password"></label><button>Create account</button></form>`;
const d2 = new JSDOM(SIGNUP, { url: 'https://example.com/signup' });
global.window = d2.window; global.document = d2.window.document; global.location = d2.window.location;
const nf = findNewPasswordFields(document);
ok('wrapped-label signup still offered generate & fill', !!nf && nf.newPass === document.querySelectorAll('input[type=password]')[0]);
ok('wrapped-label signup is not a change form', findChangePasswordForm(document) === null);
console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1);
