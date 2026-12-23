// Structural test for vault.html + vault.js — run with: node test-vault-structure.js
//
// WHY THIS EXISTS
// ---------------
// test-vault-view.py is the real browser test, but it needs Playwright and Chromium installed,
// so it does not run everywhere and it does not run fast. The bugs it would catch on a change
// like "add a column" are dumb ones with loud consequences:
//   * a cell appended in buildRow with no matching <th>, so every column after it is shifted
//   * a $('someId') in the JS that does not exist in the HTML, which throws on load and leaves
//     the page dead with an empty table
//   * an unbalanced tag from a hand edit
// All three are findable by reading the two files together, in under a second, with no browser.
// This is the cheap gate. Playwright stays the thorough one.

import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };

const html = readFileSync(new URL('./vault.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('./vault.js', import.meta.url), 'utf8');
const dom = new JSDOM(html);
const doc = dom.window.document;

// ---------------------------------------------------------------------------
// 1. Column count: every cell appended to the row needs a header above it.
// ---------------------------------------------------------------------------
const headers = [...doc.querySelectorAll('thead th')];
const appendMatch = js.match(/\btr\.append\(([^)]*)\)/);
ok('buildRow ends with a tr.append of the row cells', !!appendMatch);
const appended = appendMatch ? appendMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
ok(`the table has ${headers.length} headers and buildRow appends ${appended.length} cells, and they match`,
  headers.length === appended.length);

const headerText = headers.map((th) => th.textContent.replace(/[▲▼]/g, '').trim());
ok('a login code column header exists', headerText.includes('Login code'));
ok('the 2FA cell is built and appended', appended.includes('tdTfa') && /function buildTfaCell/.test(js));
ok('the 2FA column sits directly after Password',
  headerText.indexOf('Login code') === headerText.indexOf('Password') + 1
  && appended.indexOf('tdTfa') === appended.indexOf('tdPw') + 1);

// ---------------------------------------------------------------------------
// 2. Every element id the script reaches for must exist in the page.
// ---------------------------------------------------------------------------
{
  const ids = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  const missing = [...ids].filter((id) => !doc.getElementById(id));
  ok('every $(id) in vault.js exists in vault.html' + (missing.length ? ' — missing: ' + missing.join(', ') : ''),
    missing.length === 0);
  ok('the id list is real, not an empty scan', ids.size > 10);
}
{
  // querySelector/addEventListener on a null element is the same crash by another route.
  const needed = ['tfaModal', 'tfaInput', 'tfaSave', 'tfaCancel', 'tfaTitle', 'tfaSub', 'tfaNote'];
  const missing = needed.filter((id) => !doc.getElementById(id));
  ok('the 2FA dialog markup is complete' + (missing.length ? ' — missing: ' + missing.join(', ') : ''),
    missing.length === 0);
}

// ---------------------------------------------------------------------------
// 3. The dialog starts hidden. A modal that ships visible covers the whole app.
// ---------------------------------------------------------------------------
ok('the 2FA dialog starts hidden', doc.getElementById('tfaModal').classList.contains('hidden'));

// ---------------------------------------------------------------------------
// 4. Tag balance. jsdom silently repairs bad HTML, so we compare the serialised
//    output's element count against the source's opening tags instead.
// ---------------------------------------------------------------------------
{
  const selfClosing = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const opens = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*?(\/?)>/gi)]
    .filter((m) => !selfClosing.has(m[1].toLowerCase()) && m[2] !== '/').length;
  const closes = [...html.matchAll(/<\/([a-z][a-z0-9]*)\s*>/gi)].length;
  ok(`opening and closing tags balance (${opens} open, ${closes} close)`, opens === closes);
}

// ---------------------------------------------------------------------------
// 5. The secrecy rules this page is built on, asserted as text so a future edit
//    that quietly drops one is visible in a diff.
// ---------------------------------------------------------------------------
ok('revealing a 2FA code clears its timer on hide', /clearInterval/.test(js) && /totpTimers/.test(js));
ok('locking stops the 2FA timers', /function lockNow[\s\S]{0,400}stopTotpTimers\(\)/.test(js));
ok('locking also closes the 2FA dialog (it can hold a pasted seed)',
  /function lockNow[\s\S]{0,600}closeTfaModal\(\)/.test(js));
ok('re-rendering stops the 2FA timers too', /revealed\.clear\(\);\s*\n\s*stopTotpTimers\(\)/.test(js));
ok('the 2FA code is never written into the DOM before a reveal', /'••• •••'/.test(js));
ok('a refusal to generate is surfaced, not swallowed', /needsConfirm/.test(js));

// ---------------------------------------------------------------------------
// 6. The new modules are reachable from a content script.
// ---------------------------------------------------------------------------
{
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  const war = (manifest.web_accessible_resources || []).flatMap((r) => r.resources || []);
  ok('twofa-core.js is web accessible', war.includes('twofa-core.js'));
  ok('identity-core.js is web accessible', war.includes('identity-core.js'));
  ok('the manifest is still valid JSON with a version', !!manifest.version);
}

console.log('\n' + (fail === 0 ? '✅ ALL VAULT STRUCTURE TESTS PASSED' : '❌ ' + fail + ' FAILED') + '  (' + pass + '/' + (pass + fail) + ')');
process.exit(fail === 0 ? 0 : 1);
