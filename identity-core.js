// identity-core.js — pure logic for filling the boring half of a signup form: name, email,
// phone, address, country. Loaded by the capture.js content script (dynamic import) AND
// unit-tested in Node/jsdom. No chrome APIs here.
//
// Why this exists: the password half of a signup is already solved. What is left is the twelve
// fields the user retypes every time, which is the part that actually makes signing up feel
// like work. Rekey already knows how to find fields on hostile pages (autofill-core.js), so
// this reuses that machinery rather than inventing a second, worse copy of it.
//
// THREE RULES, all of them load-bearing:
//   1. Never fill without an explicit user action. Silent autofill is how password managers
//      get farmed by invisible forms, and it is worse here because identity data is not
//      origin-scoped the way a saved password is: the browser will not stop us filling a real
//      name and address into any page that asks. The user says yes, every time.
//   2. Never fill a field the user already typed into, unless they ask for an overwrite.
//   3. Never fill payment data, one-time codes, or anything on the blocklist below. Rekey does
//      not store card numbers and must not learn to want them.

import { deepQueryAll, setFieldValue, signupContext } from './autofill-core.js';

// The canonical field names. A profile is a flat object using exactly these keys, so the
// detector and the store never disagree about spelling.
export const IDENTITY_FIELDS = [
  'firstName', 'lastName', 'fullName', 'email', 'phone', 'company', 'jobTitle',
  'address1', 'address2', 'city', 'region', 'postalCode', 'country', 'countryName',
  'birthday', 'username', 'website',
];

export function newProfile(label, kind = 'personal', fields = {}) {
  const clean = {};
  for (const k of IDENTITY_FIELDS) if (fields[k] != null && String(fields[k]).trim()) clean[k] = String(fields[k]).trim();
  // A full name is derivable, so the user only has to type the parts.
  if (!clean.fullName && (clean.firstName || clean.lastName)) {
    clean.fullName = [clean.firstName, clean.lastName].filter(Boolean).join(' ');
  }
  return {
    id: 'idp_' + Math.random().toString(36).slice(2, 9),
    label: String(label || 'Personal').trim(),
    kind, // 'personal' | 'work' | 'burner'
    fields: clean,
    addedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Field detection.
// ---------------------------------------------------------------------------

// Anything matching this never gets filled, whatever else it looks like. Payment fields are
// here because a form asking for "name on card" would otherwise read as a name field.
// Deliberately NOT a bare /card/: component libraries put "card" on half the DOM, and blocking
// every input inside a <div class="signup-card"> would quietly disable the whole feature.
const BLOCKED_RE = /password|passwd|\bpwd\b|\bcvv\b|\bcvc\b|credit[\s_-]?card|debit[\s_-]?card|creditcard|card[\s_-]?(number|holder|name|num|expiry|exp)|(number|name|expiry|exp)[\s_-]?on[\s_-]?card|security[\s_-]?code|\biban\b|routing[\s_-]?number|account[\s_-]?number|sort[\s_-]?code|captcha|coupon|promo[\s_-]?code|discount[\s_-]?code|\botp\b|one[\s_-]?time|verification[\s_-]?code|\bsearch\b|\bquery\b/i;

// autocomplete is the spec-blessed answer and, when a site bothers to set it, it is right far
// more often than any guess we could make. So it is checked first and alone.
const AUTOCOMPLETE_MAP = {
  'given-name': 'firstName', 'additional-name': null, 'family-name': 'lastName',
  name: 'fullName', nickname: 'username', username: 'username',
  email: 'email', tel: 'phone', 'tel-national': 'phone', 'tel-local': 'phone',
  organization: 'company', 'organization-title': 'jobTitle',
  'street-address': 'address1', 'address-line1': 'address1', 'address-line2': 'address2',
  'address-level2': 'city', 'address-level1': 'region',
  'postal-code': 'postalCode', country: 'country', 'country-name': 'countryName',
  bday: 'birthday', url: 'website',
};

// Ordered heuristics, first match wins. Specific before generic, which is why the bare
// /name/ rule sits below first/last: "first_name" contains "name" and must not win as fullName.
const HEURISTICS = [
  [/(first|given|fore)[\s_-]*name|\bf[\s_-]?name\b|firstname|givenname/i, 'firstName'],
  [/(last|family|sur)[\s_-]*name|\bl[\s_-]?name\b|lastname|surname|familyname/i, 'lastName'],
  [/e[\s_-]?mail/i, 'email'],
  [/\b(phone|mobile|telephone|tel|cell)\b|phonenumber|mobilenumber/i, 'phone'],
  [/company|organi[sz]ation|\bemployer\b|business[\s_-]?name/i, 'company'],
  [/job[\s_-]?title|\bposition\b|\boccupation\b|job[\s_-]?role/i, 'jobTitle'],
  [/address[\s_-]*(line)?[\s_-]*2|\bapt\b|apartment|\bsuite\b|\bunit\b/i, 'address2'],
  [/address[\s_-]*(line)?[\s_-]*1|street[\s_-]?address|\bstreet\b|\baddress\b|\baddr\b/i, 'address1'],
  [/\bcity\b|\btown\b|locality|\bsuburb\b/i, 'city'],
  [/\bstate\b|province|\bregion\b|\bcounty\b/i, 'region'],
  [/\bzip\b|postal[\s_-]?code|postcode|\bpost[\s_-]?code\b/i, 'postalCode'],
  [/country/i, 'country'],
  [/birth|\bdob\b|\bbday\b|date[\s_-]?of[\s_-]?birth/i, 'birthday'],
  [/user[\s_-]?name|\bhandle\b|nickname|display[\s_-]?name/i, 'username'],
  [/website|homepage|\bur[li]\b/i, 'website'],
  [/(full|display|your|contact)[\s_-]*name|^name$|\bname\b/i, 'fullName'],
];

// Everything the page tells us about a field, lowercased into one haystack.
function hints(el) {
  if (!el || !el.getAttribute) return '';
  const parts = [
    el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'),
    el.getAttribute('aria-label'), el.getAttribute('data-testid'), el.getAttribute('title'),
  ];
  try {
    const doc = el.ownerDocument;
    const id = el.getAttribute('id');
    if (id && doc) {
      const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const lab = doc.querySelector('label[for="' + esc + '"]');
      if (lab) parts.push(lab.textContent || '');
    }
    // A wrapping <label> is just as common as the for= form.
    if (el.closest) {
      const wrap = el.closest('label');
      if (wrap) parts.push(wrap.textContent || '');
    }
  } catch (_) { /* label lookup is a bonus, never a requirement */ }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function fillableIdentityField(el) {
  if (!el || el.disabled || el.readOnly) return false;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'select' || tag === 'textarea') return true;
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  return ['text', 'email', 'tel', 'url', 'number', 'date', ''].includes(type);
}

// The canonical key for one element, or null if we should leave it alone.
export function classifyField(el) {
  if (!fillableIdentityField(el)) return null;
  const ac = String(el.getAttribute('autocomplete') || '').toLowerCase().trim();
  const haystack = hints(el) + ' ' + ac;
  if (BLOCKED_RE.test(haystack)) return null;

  if (ac) {
    // Real sites write token lists like "shipping address-line1", so we scan the tokens.
    for (const tok of ac.split(/\s+/)) {
      if (Object.prototype.hasOwnProperty.call(AUTOCOMPLETE_MAP, tok)) return AUTOCOMPLETE_MAP[tok];
    }
    if (ac === 'off' || ac === 'on') { /* carries no meaning, fall through to heuristics */ }
  }

  const h = hints(el);
  for (const [re, key] of HEURISTICS) if (re.test(h)) return key;

  // Last resort: the input TYPE. A type=email is self-describing even when every other
  // attribute is a minified class name, which on a framework-built page is most of them.
  const type = String(el.getAttribute('type') || '').toLowerCase();
  if (type === 'email') return 'email';
  if (type === 'tel') return 'phone';
  return null;
}

// ---------------------------------------------------------------------------
// Selects (country, region) need an option that exists, not a raw value.
// ---------------------------------------------------------------------------
const COUNTRY_ALIASES = {
  US: ['us', 'usa', 'united states', 'united states of america'],
  GB: ['gb', 'uk', 'united kingdom', 'great britain', 'england'],
  CA: ['ca', 'can', 'canada'],
  AU: ['au', 'aus', 'australia'],
  NZ: ['nz', 'new zealand'],
  IE: ['ie', 'ireland'],
  DE: ['de', 'deu', 'germany', 'deutschland'],
  FR: ['fr', 'fra', 'france'],
  NL: ['nl', 'nld', 'netherlands'],
  IN: ['in', 'ind', 'india'],
};

function candidateStrings(key, profile) {
  const f = profile.fields || {};
  const out = [];
  if (key === 'country' || key === 'countryName') {
    const code = String(f.country || '').toUpperCase();
    const name = String(f.countryName || '');
    if (name) out.push(name);
    if (code) out.push(code);
    if (COUNTRY_ALIASES[code]) out.push(...COUNTRY_ALIASES[code]);
  } else if (f[key]) {
    out.push(String(f[key]));
  }
  return out.filter(Boolean);
}

// Find the option that means `wants`, comparing both value and visible text.
export function matchOption(select, wants) {
  const opts = [...(select.options || [])];
  if (!opts.length) return null;
  const norm = (s) => String(s || '').trim().toLowerCase();
  for (const want of wants) {
    const w = norm(want);
    if (!w) continue;
    const exact = opts.find((o) => norm(o.value) === w || norm(o.textContent) === w);
    if (exact) return exact;
  }
  for (const want of wants) {
    const w = norm(want);
    if (w.length < 3) continue; // a 2-letter prefix match hits far too much
    const partial = opts.find((o) => norm(o.textContent).startsWith(w));
    if (partial) return partial;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Planning a fill. Separated from doing it so the UI can show exactly what is about to be
// written before the user agrees, and so the whole thing is testable without side effects.
// ---------------------------------------------------------------------------

export function planIdentityFill(doc, profile, { overwrite = false } = {}) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || !profile) return { fills: [], skipped: [] };

  const els = deepQueryAll(doc, 'input, select, textarea');
  const fills = [], skipped = [], usedKeys = new Set();

  for (const el of els) {
    const key = classifyField(el);
    if (!key) continue;

    const wants = candidateStrings(key, profile);
    if (!wants.length) { skipped.push({ el, key, why: 'no value in profile' }); continue; }

    const tag = (el.tagName || '').toLowerCase();
    // Rule 2: never clobber something the user typed.
    //
    // A <select> is the awkward case: it ALWAYS reports a value, because the browser selects
    // the first option when nothing else is chosen. Reading that as "the user already answered"
    // meant a country dropdown could never be filled at all. A selection the page made for the
    // user (index 0, or a geo-guessed default) is not user intent, so only a deliberate change
    // counts as filled.
    const current = tag === 'select'
      ? (el.selectedIndex > 0 ? (el.value || '') : '')
      : (el.value || '');
    if (current && !overwrite) { skipped.push({ el, key, why: 'already filled' }); continue; }

    if (tag === 'select') {
      const opt = matchOption(el, wants);
      if (!opt) { skipped.push({ el, key, why: 'no matching option' }); continue; }
      fills.push({ el, key, value: opt.value, option: opt, kind: 'select' });
    } else {
      // A page showing first+last separately AND a combined full name is rare, but filling both
      // is wrong, so the first sighting of a key wins.
      if (usedKeys.has(key)) { skipped.push({ el, key, why: 'duplicate field' }); continue; }
      fills.push({ el, key, value: wants[0], kind: 'text' });
    }
    usedKeys.add(key);
  }

  // A form asking only for an email is a newsletter box, not a signup worth a profile fill.
  return { fills, skipped };
}

// Apply a plan. Returns the count actually written, since a page can reject a value.
export function applyIdentityFill(plan) {
  const list = (plan && plan.fills) || [];
  let done = 0;
  for (const f of list) {
    if (f.kind === 'select') {
      try {
        f.el.value = f.value;
        f.el.dispatchEvent(new Event('input', { bubbles: true }));
        f.el.dispatchEvent(new Event('change', { bubbles: true }));
        if (f.el.value === f.value) done++;
      } catch (_) { /* detached */ }
    } else if (setFieldValue(f.el, f.value)) done++;
  }
  return done;
}

// ---------------------------------------------------------------------------
// When to offer. Conservative on purpose.
// ---------------------------------------------------------------------------

// Rule 1's other half: identity data is not origin-bound, so the only safe posture is to offer
// on a page the user is demonstrably signing up to, and to compare origins exactly. No
// substring matching, ever: "github.com.evil.tld" contains "github.com".
export function originAllowed(pageOrigin, expectedOrigin) {
  if (!pageOrigin || !expectedOrigin) return false;
  try {
    const a = new URL(pageOrigin), b = new URL(expectedOrigin);
    return a.protocol === b.protocol && a.host === b.host;
  } catch (_) { return false; }
}

// Worth offering an identity fill here? Needs a signup context AND enough recognised fields
// that filling is actually a saving. One email box is not worth a prompt.
export const MIN_FIELDS_TO_OFFER = 3;

export function shouldOfferIdentityFill(doc, profile, { minFields = MIN_FIELDS_TO_OFFER } = {}) {
  doc = doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || !profile) return false;
  const pw = deepQueryAll(doc, 'input[type="password"]')[0] || null;
  // signupContext falls back to the URL when there is no password field to anchor on.
  if (signupContext(doc, pw) !== 'signup') return false;
  return planIdentityFill(doc, profile).fills.length >= minFields;
}

// Remember which profile the user picked for a host, so a return visit is consistent.
// `prefs` is a plain object persisted in the vault: { 'example.com': 'idp_abc123' }.
export function profileForHost(profiles, prefs, host) {
  const list = Array.isArray(profiles) ? profiles : [];
  if (!list.length) return null;
  const h = String(host || '').replace(/^www\./, '').toLowerCase();
  const wantId = prefs && prefs[h];
  return list.find((p) => p.id === wantId) || list.find((p) => p.kind === 'personal') || list[0];
}

export function rememberProfileForHost(prefs, host, profileId) {
  const h = String(host || '').replace(/^www\./, '').toLowerCase();
  if (!h || !profileId) return prefs || {};
  return { ...(prefs || {}), [h]: profileId };
}

// A human summary of what a fill would do, for the confirmation prompt. Values are shown in
// full: the user is confirming their OWN data going onto a page they can see, and hiding it
// would make the prompt impossible to check.
export function describeFill(plan) {
  const LABELS = {
    firstName: 'First name', lastName: 'Last name', fullName: 'Full name', email: 'Email',
    phone: 'Phone', company: 'Company', jobTitle: 'Job title', address1: 'Address',
    address2: 'Address line 2', city: 'City', region: 'State or province', postalCode: 'Postal code',
    country: 'Country', countryName: 'Country', birthday: 'Date of birth', username: 'Username',
    website: 'Website',
  };
  return ((plan && plan.fills) || []).map((f) => ({ label: LABELS[f.key] || f.key, value: f.value }));
}
