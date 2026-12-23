// Real-browser check of the Lab Recorder (cloud only: needs Playwright + Chromium).
// Run: node e2e-lab-recorder.cjs <path-to-built-extension> <path-to-source>
const { chromium } = require('playwright');
const http = require('http'); const fs = require('fs'); const path = require('path'); const os = require('os');
const EXT = path.resolve(process.argv[2] || 'rekey-chrome-store'); const SRC = path.resolve(process.argv[3] || '.');
let pass = 0, fail = 0; const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };
const page = (body) => `<!doctype html><html><head><title>T</title><style>.x{color:red}</style></head><body>${body}</body></html>`;
const LOGIN = (action, err = '') => page(`${err}<form method="post" action="${action}"><input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>`);
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const send = (code, html, h = {}) => { res.writeHead(code, Object.assign({ 'content-type': 'text/html' }, h)); res.end(html); };
  if (u.pathname.startsWith('/src/')) { const f = path.join(SRC, u.pathname.slice(5)); if (!f.startsWith(SRC) || !fs.existsSync(f)) return send(404, ''); res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(fs.readFileSync(f)); }
  if (u.pathname === '/plain') return send(200, page('<p>No login here</p>'));
  if (u.pathname === '/login' && req.method === 'GET') return send(200, LOGIN('/login'));
  if (u.pathname === '/login' && req.method === 'POST') return send(401, LOGIN('/login', '<p class="error">Incorrect password. Try again.</p>'));
  if (u.pathname === '/good' ) return send(200, LOGIN('/login-ok'));
  if (u.pathname === '/login-ok') { res.writeHead(302, { location: '/dash' }); return res.end(); }
  if (u.pathname === '/dash') return send(200, page('<h1>Welcome alex@gmail.com</h1><p>Balance 1234.56 on card 4520 1111 2222 3333</p>'));
  if (u.pathname === '/spa') return send(200, page(`<p id="msg"></p><input id="e" type="email"><input id="p" type="password"><button id="go">Continue</button>
    <script>go.onclick=()=>fetch('/api/login?x=1',{method:'POST',body:'{}'}).then(r=>{msg.textContent='Wrong password ('+r.status+')'})</script>`));
  if (u.pathname === '/api/login') return send(401, '{"error":"bad credentials"}', { 'content-type': 'application/json' });
  if (u.pathname === '/shadow') return send(200, page(`<div id="h"></div><script>h.attachShadow({mode:'open'}).innerHTML='<input type=email><input type=password><button>Log in</button>'</script>`));
  // lichess-style login with a Show password eye button (type=button, aria-pressed), 2 Dec 2026 recording mx6f2gwy-rsu816
  if (u.pathname === '/reveal' || u.pathname === '/reveal2') return send(200, page(`<form onsubmit="event.preventDefault()"><input type="email" autocomplete="username"><input id="pw" type="password" autocomplete="current-password"><button class="password-reveal" type="button" title="Show password" aria-label="Show password" aria-pressed="false" data-icon="E" style="width:24px;height:24px" onclick="pw.type=pw.type==='password'?'text':'password';this.setAttribute('aria-pressed',pw.type==='text')"></button><button type="submit">Sign in</button></form>`));
  // FanDuel-style login (17 Dec 2026, 9 recordings e.g. mxqjiljt-chzx59): Rekey's Log In press submits the form,
  // then the site asks "Yes, I'm fit to play" (a type=button in a modal). That answer is not pressing Log In again.
  if (u.pathname === '/fitplay') return send(200, page(`<form onsubmit="event.preventDefault();q.style.display='block'"><input type="email" autocomplete="username"><input type="password" autocomplete="current-password"><button type="submit">Log In</button></form>
    <div id="q" style="display:none"><button type="button" id="fit" style="width:200px;height:40px"><span>Yes, I'm fit to play</span></button></div>`));
  // leolist.cc-style listing (9 Dec 2026, mxgdbw6y-071vzn): closed sign-in modal + a gallery that clicks its own Next button.
  if (u.pathname === '/carousel') return send(200, page(`<div id="gal"><img alt="photo" width="200" height="100"><button id="next" style="width:40px;height:40px"><i style="display:inline-block;width:20px;height:20px"></i></button></div>
    <div class="modal" style="display:none"><form><input type="email" autocomplete="username"><input type="password" autocomplete="current-password"><button type="submit">Sign in</button></form></div>
    <script>setInterval(()=>next.click(),400)</script>`));
  if (u.pathname === '/spaok') return send(200, page(`<div id="box"><input id="e" type="email" autocomplete="username"><input id="p" type="password" autocomplete="current-password"><button id="go">Log in</button></div>
    <script>go.onclick=()=>setTimeout(()=>{box.outerHTML='<h1>Welcome back</h1>'},300)</script>`));
  if (u.pathname === '/heavy') return send(200, page('<input type="password">' + Array.from({ length: 8000 }, (_, i) => `<div class="c${i % 50}"><span>row ${i}</span></div>`).join('')));
  send(404, 'nope');
});
function testCopy(ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-ext-')); fs.cpSync(ext, dir, { recursive: true });
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.permissions = m.permissions.concat(m.optional_permissions || []); delete m.optional_permissions;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m)); return dir;
}
(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const B = 'http://127.0.0.1:' + srv.address().port;
  const X = testCopy(EXT); const DL = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-dl-'));
  const ctx = await chromium.launchPersistentContext('', { headless: true, channel: 'chromium', acceptDownloads: true, downloadsPath: DL, args: [`--disable-extensions-except=${X}`, `--load-extension=${X}`] });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  const pageErrors = [];
  const lab = await ctx.newPage(); await lab.goto(`chrome-extension://${id}/lab.html`); await lab.waitForTimeout(500);
  const ask = (m) => lab.evaluate((m) => new Promise((r) => chrome.runtime.sendMessage(m, r)), m);
  const visit = async (url, fn) => { const p = await ctx.newPage(); p.on('pageerror', (e) => pageErrors.push(url + ': ' + e.message)); await p.goto(B + url); await p.waitForTimeout(800); if (fn) await fn(p); await p.waitForTimeout(3500); await p.close(); };
  const typeLogin = async (p) => { await p.fill('input[type=email]', 'alex@gmail.com'); await p.click('input[type=password]'); await p.keyboard.type('TopSecretPw!77'); await p.click('button[type=submit]'); await p.waitForLoadState(); };

  ok('lab page shows OFF by default', (await lab.textContent('#state')) === 'OFF');
  await visit('/login', typeLogin);
  ok('OFF: nothing recorded', (await ask({ type: 'rekey_lab_list' })).recs.length === 0);
  await lab.click('#toggle'); await lab.waitForTimeout(300);
  ok('toggle turns it ON', (await lab.textContent('#state')) === 'ON');

  await visit('/plain');
  await visit('/login', typeLogin);                       // 401 + error page (form again)
  await visit('/good', typeLogin);                        // 302 -> /dash, no password box there
  await visit('/spa', async (p) => { await p.fill('#e', 'alex@gmail.com'); await p.fill('#p', 'SpaSecret#42'); await p.click('#go'); });
  await visit('/shadow', async (p) => { await p.click('#h >> input[type=password]'); await p.keyboard.type('ShadowSecret9'); });
  const t0 = Date.now(); await visit('/heavy'); const heavyMs = Date.now() - t0;
  // Rekey-style fill (an untrusted input event, like Rekey's) of a password the site then rejects.
  const fakeRekeyFill = (p, v) => p.evaluate((v) => { const el = document.querySelector('input[type=password]'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, v);
  await visit('/login?case=rejected', async (p) => { await p.fill('input[type=email]', 'alex@gmail.com'); await fakeRekeyFill(p, 'RekeyFilledPw1'); await p.click('button[type=submit]'); await p.waitForLoadState(); });
  // Rekey fills, the user types over it, and the login works.
  await visit('/good', async (p) => { await p.fill('input[type=email]', 'alex@gmail.com'); await fakeRekeyFill(p, 'RekeyFilledPw2'); await p.click('input[type=password]'); await p.keyboard.press('End'); await p.keyboard.type('X'); await p.click('button[type=submit]'); await p.waitForLoadState(); });

  // Rekey presses Sign in (untrusted click), the site does nothing visible, then the user clicks the eye button / Sign in again.
  const rekeyPress = async (p) => { await p.fill('input[type=email]', 'alex@gmail.com'); await fakeRekeyFill(p, 'RekeyFilledPw3'); await p.evaluate(() => document.querySelector('button[type=submit]').click()); await p.waitForTimeout(600); };
  await visit('/reveal', async (p) => { await rekeyPress(p); await p.click('button.password-reveal'); });
  await visit('/reveal2', async (p) => { await rekeyPress(p); await p.click('button[type=submit]'); });
  await visit('/fitplay', async (p) => { await rekeyPress(p); await p.click('#fit span'); });
  await visit('/carousel', async (p) => { await p.waitForTimeout(1500); await p.click('#next i'); });
  // Same-page (SPA) login that WORKS: the form disappears. 0.1.30-0.1.38 threw 'stopObs is not defined' here.
  await visit('/spaok', async (p) => { await p.fill('#e', 'alex@gmail.com'); await p.click('#p'); await p.keyboard.type('SpaOkSecret#5'); await p.click('#go'); });
  const list = (await ask({ type: 'rekey_lab_list' })).recs;
  const exp = await ask({ type: 'rekey_lab_export' });
  const blob = JSON.stringify(exp);
  const byPath = (p) => exp.recordings.filter((r) => r.url === B + p);
  ok('export format tagged', exp.format === 'rekey-lab-export/1' && exp.count === exp.recordings.length);
  ok('plain page NOT recorded', byPath('/plain').length === 0);
  ok('login page recorded with password-box trigger', byPath('/login').some((r) => r.trigger === 'password-box'));
  ok('failed login: next page has the error text', byPath('/login').some((r) => r.snapshots.some((s) => s.html.includes('Incorrect password'))));
  ok('failed login: 401 navigation status captured', byPath('/login').some((r) => r.net.some((n) => n.kind === 'navigation' && n.status === 401)));
  const dash = byPath('/dash');
  ok('success page after redirect recorded (next-page)', dash.length >= 1 && dash.every((r) => r.trigger === 'next-page'));
  ok('success page: balance and card digits masked', dash.length && !dash[0].snapshots[0].html.includes('1234') && !dash[0].snapshots[0].html.includes('4520'));
  ok('SPA fetch 401 captured, query stripped', byPath('/spa').some((r) => r.net.some((n) => n.kind === 'fetch' && n.status === 401 && n.url === B + '/api/login')));
  ok('SPA after-submit snapshot shows the error', byPath('/spa').some((r) => r.snapshots.some((s) => s.reason === 'after-submit' && s.html.includes('Wrong password'))));
  ok('shadow DOM page recorded as declarative shadow DOM', byPath('/shadow').some((r) => r.snapshots[0].html.includes('shadowrootmode="open"')));
  ok('real keystrokes marked trusted', byPath('/login').some((r) => r.events.some((e) => e.k === 'input' && e.trusted === true)));
  ok('NO typed password anywhere in the export', !/TopSecretPw|SpaSecret|ShadowSecret|SpaOkSecret/.test(blob));
  ok('NO real email anywhere in the export', !blob.includes('alex@gmail.com'));
  ok('NO scripts in snapshots', !exp.recordings.some((r) => r.snapshots.some((s) => /<script/i.test(s.html))));
  ok('every recording under 1 MB', list.every((r) => r.size < 1024 * 1024));
  const heavy = byPath('/heavy')[0];
  ok('heavy page recorded within caps', heavy && heavy.snapshots[0].html.length <= 250000);
  const flagged = (k) => exp.recordings.filter((r) => (r.flags || []).some((f) => f.k === k));
  ok('flag: rejected-after-rekey-fill on the 401 after a Rekey-style fill', flagged('rejected-after-rekey-fill').some((r) => r.url === B + '/login'));
  ok('flag: retyped-after-rekey-fill when the user typed over Rekey', flagged('retyped-after-rekey-fill').some((r) => r.url === B + '/good'));
  ok('no rejected flag on the login that worked', !flagged('rejected-after-rekey-fill').some((r) => r.url === B + '/dash'));
  ok('plain failed login (typed by hand) flagged as login error, not as a Rekey fill', flagged('login-error-after-submit').length >= 1 && flagged('rejected-after-rekey-fill').length === 1);
  ok('Show-password eye click after Rekey pressed Sign in is NOT flagged as an ignored click', byPath('/reveal').length >= 1 && !flagged('site-ignored-rekey-click').some((r) => r.url === B + '/reveal'));
  ok('Show-password eye click is not logged as a submit', byPath('/reveal').every((r) => !r.events.some((e) => e.k === 'submit-ish' && /type=button/.test(e.el || ''))));
  ok('pressing Sign in again after Rekey pressed it IS flagged (control)', flagged('site-ignored-rekey-click').some((r) => r.url === B + '/reveal2'));
  ok('answering a different (type=button) question after Rekey pressed Log In is NOT an ignored click (FanDuel fit-to-play)', byPath('/fitplay').length >= 1 && !flagged('site-ignored-rekey-click').some((r) => r.url === B + '/fitplay'));
  ok('site-scripted gallery clicks + a real click on the gallery are NOT an ignored Rekey click (leolist)', byPath('/carousel').length >= 1 && !flagged('site-ignored-rekey-click').some((r) => r.url === B + '/carousel'));
  ok('site-scripted gallery clicks are not logged as sign-in submits (only the real click is)', byPath('/carousel').length >= 1 && byPath('/carousel').every((r) => r.events.filter((e) => e.k === 'click' && e.trusted === false).length >= 3 && r.events.filter((e) => e.k === 'submit-ish').length <= r.events.filter((e) => e.k === 'click' && e.trusted === true).length));
  ok('SPA login that succeeds raises no Rekey page error (stopObs regression)', !pageErrors.some((e) => e.startsWith('/spaok')));
  ok('export lists suspect ids', Array.isArray(exp.suspect) && exp.suspect.length >= 2);
  ok('NO Rekey-filled passwords in the export', !/RekeyFilledPw/.test(JSON.stringify(exp)));
  const alarms = await sw.evaluate(() => chrome.alarms.getAll().then((a) => a.map((x) => x.name)));
  ok('6-hourly auto-save alarm set when turned on', alarms.includes('rekey-lab-export'));
  ok('quick auto-save queued after a bug-flagged recording', alarms.includes('rekey-lab-export-soon'));
  const ex = await ask({ type: 'rekey_lab_export_now' });
  await lab.waitForTimeout(2500);
  const files = fs.readdirSync(DL).map((f) => path.join(DL, f)).filter((f) => fs.statSync(f).size > 0);
  const saved = files.map((f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } }).find((j) => j && j.format === 'rekey-lab-export/1');
  ok('auto-save writes the export file to disk', ex && ex.ok && !!saved && saved.count === exp.count);
  ok('last auto-save time recorded', ((await ask({ type: 'rekey_lab_list' })).lastExportAt || 0) > 0);

  // Speed: run the serializer in a heavy page and time it.
  const hp = await ctx.newPage(); await hp.goto(B + '/heavy');
  const ms = await hp.evaluate(async (u) => { const m = await import(u); const t = performance.now(); for (let i = 0; i < 3; i++) m.serialize(document.documentElement); return (performance.now() - t) / 3; }, B + '/src/lab-recorder.js');
  console.log(`   serialize() on an 8,000-element page: ${ms.toFixed(1)} ms per snapshot`);
  ok('snapshot of a heavy page under 150 ms', ms < 150);
  // A website trying to read recordings through Rekey gets nothing.
  const leak = await hp.evaluate(() => typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage ? 'api-visible' : 'no-api');
  ok('websites have no route to the recordings (no extension API in page)', leak === 'no-api');
  await hp.close(); await lab.waitForTimeout(1500); // let the closed page's last save land first

  await ask({ type: 'rekey_lab_clear' });
  ok('clear empties the store', (await ask({ type: 'rekey_lab_list' })).recs.length === 0);
  ok('no page errors caused by the recorder', pageErrors.filter((e) => !/attachShadow|go is not/.test(e)).length === 0);
  if (pageErrors.length) console.log('   page errors:', pageErrors);
  await ctx.close(); srv.close();
  console.log(fail ? `\n❌ LAB RECORDER E2E FAILED (${fail} failed, ${pass} passed)` : `\n✅ LAB RECORDER E2E PASSED  (${pass}/${pass})`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
