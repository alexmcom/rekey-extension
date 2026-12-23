// test-manual-change.js - the curated hand-off page (0.1.17, Microsoft / Outlook).
// Run: node test-manual-change.js
import { manualChangeForSite, changePasswordUrlForSite, resetUrlForSite, recipeForSite } from './recipes.js';
import { readFileSync } from 'node:fs';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL: ' + m); } };
const MS = 'https://account.live.com/password/Change';
for (const site of ['outlook.live.com', 'login.live.com', 'live.com', 'https://outlook.live.com/mail/', 'www.outlook.com', 'outlook.com', 'hotmail.com', 'account.microsoft.com', 'microsoft.com']) {
  const m = manualChangeForSite(site);
  ok(m && m.url === MS, site + ' -> Microsoft change page');
  ok(m && m.label === 'your Microsoft account', site + ' label');
  // The safety property: a manual page must NEVER count as a trusted automatic change URL.
  ok(changePasswordUrlForSite(site) === null, site + ' has no automatic changePasswordUrl');
}
for (const site of ['github.com', 'goodlifefitness.com', 'notlive.com', 'live.com.evil.example', 'outlook.com.phish.net', '']) {
  ok(manualChangeForSite(site) === null, JSON.stringify(site) + ' has no manual page');
}
ok(resetUrlForSite('spotify.com') === 'https://accounts.spotify.com/en/password-reset', 'existing reset URLs untouched');
ok(manualChangeForSite('spotify.com') === null, 'spotify has no manual page');
ok(recipeForSite('live.com').newPasswordSelector.length > 0, 'curated entry still gets generic selectors');
const pop = readFileSync(new URL('./popup.js', import.meta.url), 'utf8');
ok(/function trustedChangeUrl\(acct\) \{[\s\S]{0,260}changePasswordUrlForSite\(acct\.site\)/.test(pop) && !/trustedChangeUrl[\s\S]{0,300}manualChangeForSite/.test(pop.slice(pop.indexOf('function trustedChangeUrl'), pop.indexOf('function trustedChangeUrl') + 320)), 'trustedChangeUrl does not use the manual page');
ok(pop.includes("let url = manual ? manual.url : null;"), 'hand-off opens the manual page first');
console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL MANUAL-CHANGE TESTS PASSED  (${pass}/${pass})`);
process.exit(fail ? 1 : 0);
