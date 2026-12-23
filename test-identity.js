// Tests identity profile detection + filling against realistic signup forms (jsdom).
// Run: node test-identity.js
import { JSDOM } from 'jsdom';
import {
  newProfile, classifyField, planIdentityFill, applyIdentityFill, matchOption,
  originAllowed, shouldOfferIdentityFill, profileForHost, rememberProfileForHost,
  describeFill, IDENTITY_FIELDS, MIN_FIELDS_TO_OFFER,
} from './identity-core.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

function setup(html, url = 'https://example.com/signup') {
  const dom = new JSDOM(html, { url });
  global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
  global.HTMLInputElement = dom.window.HTMLInputElement;
  global.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  global.HTMLSelectElement = dom.window.HTMLSelectElement;
  global.Event = dom.window.Event;
  global.CSS = dom.window.CSS;
  return dom;
}

const ALEX = newProfile('Personal', 'personal', {
  firstName: 'Alex', lastName: 'McComas', email: 'alex@example.com', phone: '416-555-0142',
  address1: '12 King Street West', city: 'Toronto', region: 'Ontario', postalCode: 'M5H 1A1',
  country: 'CA', countryName: 'Canada', company: 'Rekey', jobTitle: 'Founder',
});

// ---------------------------------------------------------------------------
// 1. Profile shape
// ---------------------------------------------------------------------------
ok('a profile derives full name from the parts', ALEX.fields.fullName === 'Alex McComas');
ok('a profile gets a stable id and a kind', /^idp_/.test(ALEX.id) && ALEX.kind === 'personal');
ok('empty fields are dropped, not stored as blanks', newProfile('X', 'burner', { firstName: '  ', email: 'a@b.c' }).fields.firstName === undefined);
ok('unknown keys are ignored', newProfile('X', 'personal', { ssn: '123-45-6789' }).fields.ssn === undefined);
ok('the canonical field list is exported for the settings UI', IDENTITY_FIELDS.includes('postalCode'));

// ---------------------------------------------------------------------------
// 2. Field detection via autocomplete (the easy, spec-compliant case)
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <input id="a" autocomplete="given-name">
    <input id="b" autocomplete="family-name">
    <input id="c" autocomplete="email" type="email">
    <input id="d" autocomplete="tel" type="tel">
    <input id="e" autocomplete="shipping address-line1">
    <input id="f" autocomplete="address-level2">
    <input id="g" autocomplete="postal-code">
    <input id="h" autocomplete="organization">
  </form>`);
  const by = (id) => classifyField(document.getElementById(id));
  ok('autocomplete given-name is a first name', by('a') === 'firstName');
  ok('autocomplete family-name is a last name', by('b') === 'lastName');
  ok('autocomplete email is an email', by('c') === 'email');
  ok('autocomplete tel is a phone', by('d') === 'phone');
  ok('a token LIST like "shipping address-line1" still resolves', by('e') === 'address1');
  ok('address-level2 is the city', by('f') === 'city');
  ok('postal-code is the postal code', by('g') === 'postalCode');
  ok('organization is the company', by('h') === 'company');
}

// ---------------------------------------------------------------------------
// 3. Field detection via heuristics (the real world, where autocomplete is absent)
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <label for="fn">First name</label><input id="fn" name="fn">
    <label for="ln">Last name</label><input id="ln" name="ln">
    <input id="em" name="user_email" placeholder="Email address">
    <input id="ph" name="mobileNumber" placeholder="Mobile">
    <label>Street address <input id="st" name="addr"></label>
    <input id="ct" name="town" placeholder="Town / City">
    <input id="pc" name="postcode" placeholder="Postcode">
    <input id="nm" name="name" placeholder="Your name">
  </form>`);
  const by = (id) => classifyField(document.getElementById(id));
  ok('a for= label identifies a first name', by('fn') === 'firstName');
  ok('a for= label identifies a last name', by('ln') === 'lastName');
  ok('a name attribute identifies an email', by('em') === 'email');
  ok('"mobileNumber" is a phone', by('ph') === 'phone');
  ok('a WRAPPING label identifies a street address', by('st') === 'address1');
  ok('"town" is the city', by('ct') === 'city');
  ok('"postcode" is the postal code', by('pc') === 'postalCode');
  ok('a bare "name" falls through to full name', by('nm') === 'fullName');
}
{
  // The ordering trap: "first_name" contains "name" and must not resolve to fullName.
  setup(`<form><input id="x" name="first_name"><input id="y" name="last_name"></form>`);
  ok('"first_name" beats the generic name rule', classifyField(document.getElementById('x')) === 'firstName');
  ok('"last_name" beats the generic name rule', classifyField(document.getElementById('y')) === 'lastName');
}
{
  setup(`<form><input id="e" type="email"><input id="t" type="tel"><input id="n" type="text"></form>`);
  ok('a bare type=email self-identifies with no other hints', classifyField(document.getElementById('e')) === 'email');
  ok('a bare type=tel self-identifies', classifyField(document.getElementById('t')) === 'phone');
  ok('an anonymous text box is left alone', classifyField(document.getElementById('n')) === null);
}

// ---------------------------------------------------------------------------
// 4. The blocklist — the part that must never regress
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <input id="pw" type="password" autocomplete="new-password">
    <input id="cc" name="cardNumber" placeholder="Card number">
    <input id="ch" name="cardholder_name" placeholder="Name on card">
    <input id="cv" name="cvv" placeholder="CVV">
    <input id="ot" name="otp" placeholder="One-time code">
    <input id="sq" name="search" placeholder="Search">
    <input id="cp" name="promo_code" placeholder="Promo code">
    <input id="ib" name="iban" placeholder="IBAN">
    <input id="hd" type="hidden" name="first_name">
    <input id="ds" name="first_name" disabled>
    <input id="ro" name="last_name" readonly>
  </form>`);
  const by = (id) => classifyField(document.getElementById(id));
  ok('never a password field', by('pw') === null);
  ok('never a card number', by('cc') === null);
  ok('never "name on card" (which otherwise reads as a name)', by('ch') === null);
  ok('never a CVV', by('cv') === null);
  ok('never a one-time code', by('ot') === null);
  ok('never a search box', by('sq') === null);
  ok('never a promo code', by('cp') === null);
  ok('never an IBAN', by('ib') === null);
  ok('never a hidden field', by('hd') === null);
  ok('never a disabled field', by('ds') === null);
  ok('never a readonly field', by('ro') === null);
}
{
  // The false-positive guard: "card" as a layout class must not disable a real name field.
  setup(`<div class="signup-card"><input id="fn" name="first_name" data-testid="signup-card-first-name"></div>`);
  ok('a "card" in a layout test id does NOT block a real name field', classifyField(document.getElementById('fn')) === 'firstName');
}

// ---------------------------------------------------------------------------
// 5. Planning a fill
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <input id="fn" autocomplete="given-name">
    <input id="ln" autocomplete="family-name">
    <input id="em" autocomplete="email">
    <input id="ph" autocomplete="tel">
    <input id="pw" type="password" autocomplete="new-password">
    <button>Create account</button>
  </form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('plans a fill for every recognised field', plan.fills.length === 4);
  ok('the plan never includes the password field', !plan.fills.some((f) => f.el.id === 'pw'));
  ok('the plan carries the right values', plan.fills.find((f) => f.key === 'firstName').value === 'Alex');

  const written = applyIdentityFill(plan);
  ok('applying the plan writes every field', written === 4);
  ok('the first name landed in the DOM', document.getElementById('fn').value === 'Alex');
  ok('the email landed in the DOM', document.getElementById('em').value === 'alex@example.com');
  ok('the password field was never touched', document.getElementById('pw').value === '');
}
{
  setup(`<form>
    <input id="fn" autocomplete="given-name" value="Alexander">
    <input id="ln" autocomplete="family-name">
  </form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a field the user already typed into is skipped', plan.fills.length === 1 && plan.fills[0].el.id === 'ln');
  ok('the skip is reported with a reason', plan.skipped.some((s) => s.why === 'already filled'));
  applyIdentityFill(plan);
  ok('the user typed value survives untouched', document.getElementById('fn').value === 'Alexander');

  const forced = planIdentityFill(document, ALEX, { overwrite: true });
  ok('an explicit overwrite includes it again', forced.fills.length === 2);
}
{
  setup(`<form><input id="a" autocomplete="given-name"><input id="b" name="first_name"></form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a duplicate key is only filled once', plan.fills.length === 1);
  ok('the duplicate is reported as skipped', plan.skipped.some((s) => s.why === 'duplicate field'));
}
{
  setup(`<form><input id="jt" autocomplete="organization-title"><input id="bd" autocomplete="bday"></form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a field with no value in the profile is skipped, not blanked', !plan.fills.some((f) => f.key === 'birthday'));
  ok('the missing value is reported', plan.skipped.some((s) => s.why === 'no value in profile'));
}

// ---------------------------------------------------------------------------
// 6. Selects: country and region need a real option
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <select id="cy" autocomplete="country">
      <option value="">Choose...</option><option value="US">United States</option>
      <option value="CA">Canada</option><option value="GB">United Kingdom</option>
    </select>
  </form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a country select is planned by option value', plan.fills.length === 1 && plan.fills[0].value === 'CA');
  applyIdentityFill(plan);
  ok('the select actually changed', document.getElementById('cy').value === 'CA');
}
{
  setup(`<form>
    <select id="cy" name="country">
      <option value="">Choose...</option><option value="1">United States</option>
      <option value="2">Canada</option>
    </select>
  </form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a country select keyed by opaque ids matches on visible TEXT', plan.fills[0].value === '2');
}
{
  setup(`<form><select id="cy" autocomplete="country"><option value="DE">Germany</option></select></form>`);
  const plan = planIdentityFill(document, ALEX);
  ok('a select with no matching option is skipped rather than set wrong', plan.fills.length === 0);
  ok('the no-match is reported', plan.skipped.some((s) => s.why === 'no matching option'));
}
{
  // Aliases are expanded from the PROFILE side: a profile holding country "GB" offers
  // "United Kingdom", "GB", "uk", "great britain" and so on as candidates, so it matches
  // whichever spelling the site's dropdown happens to use.
  const brit = newProfile('UK', 'personal', { firstName: 'Sam', country: 'GB', countryName: 'United Kingdom' });
  setup(`<form><select id="cy" autocomplete="country">
    <option value="">Choose...</option><option value="1">Great Britain</option><option value="2">Canada</option>
  </select></form>`);
  const plan = planIdentityFill(document, brit);
  ok('a GB profile matches a dropdown that says "Great Britain"', plan.fills.length === 1 && plan.fills[0].value === '1');
}
{
  setup(`<select id="s"><option value="GB">United Kingdom</option><option value="US">United States</option></select>`);
  const sel = document.getElementById('s');
  ok('matchOption finds an option by its visible text', matchOption(sel, ['United Kingdom']).value === 'GB');
  ok('matchOption finds an option by its value', matchOption(sel, ['US']).value === 'US');
  ok('matchOption is case insensitive', matchOption(sel, ['united states']).value === 'US');
  ok('a two-letter string never partial-matches', matchOption(sel, ['zz']) === null);
  ok('no candidate at all yields null', matchOption(sel, []) === null);
}
{
  // A page that geo-guessed the wrong country still gets corrected: a default selection the
  // user never touched is not an answer.
  setup(`<form><select id="cy" autocomplete="country">
    <option value="US" selected>United States</option><option value="CA">Canada</option>
  </select></form>`);
  ok('a page default selection is not treated as user input', planIdentityFill(document, ALEX).fills.length === 1);
}
{
  setup(`<form><select id="cy" autocomplete="country">
    <option value="">Choose...</option><option value="US">United States</option><option value="CA" selected>Canada</option>
  </select></form>`);
  ok('a deliberate selection further down the list IS respected',
    planIdentityFill(document, ALEX).skipped.some((s) => s.why === 'already filled'));
}

// ---------------------------------------------------------------------------
// 7. When to offer
// ---------------------------------------------------------------------------
{
  setup(`<form>
    <h1>Create an account</h1>
    <input autocomplete="given-name"><input autocomplete="family-name">
    <input autocomplete="email"><input type="password" autocomplete="new-password">
    <button>Sign up</button>
  </form>`, 'https://example.com/signup');
  ok('offers on a real signup form with enough fields', shouldOfferIdentityFill(document, ALEX) === true);
}
{
  setup(`<form>
    <h1>Welcome back</h1>
    <input autocomplete="username" type="email"><input type="password" autocomplete="current-password">
    <button>Sign in</button>
  </form>`, 'https://example.com/login');
  ok('does NOT offer on a login form', shouldOfferIdentityFill(document, ALEX) === false);
}
{
  setup(`<form><h1>Subscribe to our newsletter</h1><input autocomplete="email"><button>Sign up</button></form>`,
    'https://example.com/blog');
  ok('does NOT offer for a lone newsletter email box', shouldOfferIdentityFill(document, ALEX) === false);
  ok('the threshold is a real number, not zero', MIN_FIELDS_TO_OFFER >= 3);
}

// ---------------------------------------------------------------------------
// 8. Origin gating — the phishing guard
// ---------------------------------------------------------------------------
ok('an exact origin match is allowed', originAllowed('https://github.com/signup', 'https://github.com'));
ok('a lookalike SUBSTRING domain is rejected', !originAllowed('https://github.com.evil.tld/signup', 'https://github.com'));
ok('a hyphenated lookalike is rejected', !originAllowed('https://github-com.evil.tld/', 'https://github.com'));
ok('a subdomain is not the same origin', !originAllowed('https://evil.github.com.co/', 'https://github.com'));
ok('http is not https', !originAllowed('http://github.com/', 'https://github.com'));
ok('a different port is a different origin', originAllowed('https://github.com:8443/', 'https://github.com') === false);
ok('garbage input is rejected, not crashed on', !originAllowed('not a url', 'https://github.com'));
ok('empty input is rejected', !originAllowed('', ''));

// ---------------------------------------------------------------------------
// 9. Per-host profile memory
// ---------------------------------------------------------------------------
{
  const work = newProfile('Work', 'work', { firstName: 'Alex', lastName: 'McComas', email: 'alex@rekey.com' });
  const profiles = [ALEX, work];
  ok('falls back to the personal profile with no preference', profileForHost(profiles, {}, 'reddit.com').id === ALEX.id);
  const prefs = rememberProfileForHost({}, 'www.Reddit.com', work.id);
  ok('remembering normalises the host', prefs['reddit.com'] === work.id);
  ok('a remembered choice is honoured on a return visit', profileForHost(profiles, prefs, 'reddit.com').id === work.id);
  ok('a stale profile id falls back instead of returning nothing', profileForHost(profiles, { 'x.com': 'idp_gone' }, 'x.com').id === ALEX.id);
  ok('no profiles at all yields null, not a crash', profileForHost([], {}, 'x.com') === null);
}

// ---------------------------------------------------------------------------
// 10. The confirmation prompt
// ---------------------------------------------------------------------------
{
  setup(`<form><input autocomplete="given-name"><input autocomplete="email"></form>`);
  const rows = describeFill(planIdentityFill(document, ALEX));
  ok('the prompt lists a human label per field', rows.some((r) => r.label === 'First name'));
  ok('the prompt shows the value the user is about to send', rows.some((r) => r.value === 'alex@example.com'));
  ok('an empty plan describes as an empty list', describeFill({ fills: [] }).length === 0);
}

console.log('\n' + (fail === 0 ? '✅ ALL IDENTITY TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
