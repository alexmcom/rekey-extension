"""End-to-end, real Chromium + real extension: two-step sign-ins (email first, password on a second
screen), the Canva-style report open since 0.1.14: "Fill only left the password field empty and the
prompt open". Four ways real sites build step 2; for each, Fill only must leave the saved password in
the box that is on screen, and the card must say Filled.

    python3 test-e2e-two-step-login.py      (REKEY_EXT=<built extension dir> optional)
"""
import sys
sys.dont_write_bytecode = True
import asyncio, os, threading, tempfile, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8898
PW = 'Canva-pw-5678'
EMAIL = 'alex@example.test'

HEAD = '<!doctype html><html><head><title>Log in</title><style>.is-hidden{display:none}</style></head><body><main id="app"></main><script>'
TAIL = '</script></body></html>'
# A: password box pre-rendered on the email step, hidden by a CSS CLASS; Continue just unhides it.
A = HEAD + r"""
app.innerHTML = `<form id="f" onsubmit="return false"><input type="email" id="email" autocomplete="username">
 <div id="pwrow" class="is-hidden"><input type="password" id="pw" autocomplete="current-password"></div>
 <button type="button" id="next">Continue</button></form>`;
next.onclick = () => { pwrow.classList.remove('is-hidden'); next.textContent = 'Log in'; next.onclick = null; };
""" + TAIL
# B: Continue throws the whole step away and mounts step 2 a moment later (SPA route change).
B = HEAD + r"""
app.innerHTML = `<form id="f1" onsubmit="return false"><input type="email" id="email" autocomplete="username"><button type="button" id="next">Continue</button></form>`;
next.onclick = () => { const e = email.value; app.innerHTML = '<p>Loading...</p>';
  setTimeout(() => { app.innerHTML = `<form id="f2" onsubmit="return false"><p>${e}</p><input type="password" id="pw" autocomplete="current-password"><button type="submit">Log in</button></form>`; }, 1200); };
""" + TAIL
# C: like B, but the password box is replaced by a fresh one the first time it gets focus (re-render).
C = HEAD + r"""
app.innerHTML = `<form id="f1" onsubmit="return false"><input type="email" id="email" autocomplete="username"><button type="button" id="next">Continue</button></form>`;
const mount = () => { const w = document.getElementById('w'); w.innerHTML = '<input type="password" id="pw" autocomplete="current-password">';
  const p = document.getElementById('pw'); if (!window.__remounted) p.addEventListener('focus', () => { window.__remounted = true; setTimeout(mount, 0); }, { once: true }); };
next.onclick = () => { app.innerHTML = '<form id="f2" onsubmit="return false"><div id="w"></div><button type="submit">Log in</button></form>'; setTimeout(mount, 800); };
""" + TAIL
# D: step 2 keeps the email box (read-only, still holding the email) next to the new password box.
D = HEAD + r"""
app.innerHTML = `<form id="f" onsubmit="return false"><input type="email" id="email" autocomplete="username"><div id="w"></div><button type="button" id="next">Continue</button></form>`;
next.onclick = () => { email.readOnly = true; w.innerHTML = '<input type="password" id="pw" autocomplete="current-password">'; next.textContent = 'Log in'; next.onclick = null; };
""" + TAIL
# E: chess.com (1 Dec 2026): ONE step, but the form also holds a hidden COPY of the username and password
# boxes inside a div a stylesheet hides. The site mirrors what you type into the copies and submits those.
# Rekey anchored its card to the hidden copy, so the card flashed and vanished.
E = '<!doctype html><html><head><title>Log in</title><style>.mirror{display:none}</style></head><body><main>' + r"""
<form id="f" onsubmit="return false"><div class="mirror"><input type="email" id="username" name="_username" aria-label="Username"><input type="password" id="password" name="_password" aria-label="Password"></div>
 <input type="email" id="login-username" autocomplete="email" placeholder="Username, Phone, or Email">
 <input type="password" id="login-password" autocomplete="current-password" placeholder="Password">
 <button type="submit">Log In</button></form>
<script>for (const [a, b] of [['login-username', 'username'], ['login-password', 'password']])
  document.getElementById(a).addEventListener('input', (e) => { document.getElementById(b).value = e.target.value; });</script>
</main></body></html>"""
# F: chess.com Settings > Change Password (1 Dec 2026). No <form>; boxes with no id/name/autocomplete;
# labels point at ids that do not exist. The site's Save button posts with fetch and shows a message.
F = '<!doctype html><html><head><title>Account - Settings</title></head><body><main>' + r"""
<div data-is-setting="true"><div><span>Change Password</span></div><div class="rows">
 <label for="current-password"><span>Current password</span></label><div><input type="password" spellcheck="false"><button type="button" aria-label="Toggle password visibility"></button></div>
 <label for="new-password"><span>New password</span></label><div><input type="password" spellcheck="false"><button type="button" aria-label="Toggle password visibility"></button></div>
 <label for="retype-password"><span>Retype password</span></label><div><input type="password" spellcheck="false"><button type="button" aria-label="Toggle password visibility"></button></div>
</div><div><button type="button" id="save">Save</button></div><p id="msg"></p></div>
<script>save.onclick = () => { const b = [...document.querySelectorAll('input[type=password]')];
  if (b[1].value && b[1].value === b[2].value) { fetch('/api/pw', { method: 'POST', body: JSON.stringify({ cur: b[0].value, pw: b[1].value }) });
    setTimeout(() => { msg.textContent = 'Your password has been changed.'; b.forEach((x) => { x.value = ''; }); }, 300); }
  else msg.textContent = 'Passwords do not match.'; };</script>
</main></body></html>"""
# G: Alex's real sequence on chess.com (1 Dec 2026): change page that saves SILENTLY (no message, boxes stay
# filled), then Log Out, then log back in. The vault must hold the NEW password.
STATE = {'pw': PW}
G = '<!doctype html><html><head><title>Account - Settings</title></head><body><main>' + r"""
<div data-is-setting="true"><div><span>Change Password</span></div><div class="rows">
 <label for="current-password"><span>Current password</span></label><div><input type="password" spellcheck="false"></div>
 <label for="new-password"><span>New password</span></label><div><input type="password" spellcheck="false"></div>
 <label for="retype-password"><span>Retype password</span></label><div><input type="password" spellcheck="false"></div>
</div><div><button type="button" id="save">Save</button></div></div>
<a id="logout" href="/logout">Log Out</a>
<script>save.onclick = () => { const b = [...document.querySelectorAll('input[type=password]')];
  fetch('/api/pw', { method: 'POST', body: JSON.stringify({ cur: b[0].value, pw: b[1].value }) }); };</script>
</main></body></html>"""
LOGIN = '<!doctype html><html><head><title>Log in</title></head><body><form method="post" action="/dologin">' + \
  '<input type="email" name="u" autocomplete="username"><input type="password" name="p" autocomplete="current-password"><button type="submit">Log In</button></form></body></html>'
# H: change page that blanks its boxes on Save, but the site REFUSED the change (server keeps the old one).
H = G.replace("fetch('/api/pw', { method: 'POST', body: JSON.stringify({ cur: b[0].value, pw: b[1].value }) });",
              "b.forEach((x) => { x.value = ''; });")
# I: "New password / Confirm" page (no current box) on a site you already have saved. Site accepts on Save.
I = '<!doctype html><html><head><title>Reset password</title></head><body><main>' + r"""
<form id="r" onsubmit="return false"><h2>Choose a new password</h2>
 <input type="password" id="n1" autocomplete="new-password" placeholder="New password">
 <input type="password" id="n2" autocomplete="new-password" placeholder="Confirm new password">
 <button type="submit" id="go">Save password</button></form><p id="msg"></p>
<script>r.addEventListener('submit', () => { if (n1.value && n1.value === n2.value) {
  fetch('/api/reset', { method: 'POST', body: JSON.stringify({ pw: n1.value }) });
  r.remove(); msg.textContent = 'Your password has been changed.'; } });</script>
</main></body></html>"""
LOGIN_ERR = LOGIN.replace('<form', '<p style="color:red">Incorrect password.</p><form')
# J: the REAL chess.com behaviour from Alex's screen recording (1 Dec 2026 2:43 PM): Save shows a green
# "Password changed successfully." banner and leaves all three boxes FILLED. Then Log Out goes to the
# public home page (no password box) and Log In opens the sign-in page.
J = G.replace("fetch('/api/pw', { method: 'POST', body: JSON.stringify({ cur: b[0].value, pw: b[1].value }) });",
              "fetch('/api/pw', { method: 'POST', body: JSON.stringify({ cur: b[0].value, pw: b[1].value }) }).then(() => { const d = document.createElement('div'); d.innerHTML = '<span>Password changed successfully.</span>'; document.querySelector('.rows').before(d); });"
              ).replace('href="/logout"', 'href="/home-out"')
PAGES = {'/a': A, '/b': B, '/c': C, '/d': D, '/e': E, '/f': F, '/g': G, '/h': H, '/i': I, '/j': J, '/login': LOGIN,
         '/home-out': '<!doctype html><html><body><h1>Play Chess Online</h1><a id="li" href="/login">Log In</a></body></html>'}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        import json as _j
        from urllib.parse import parse_qs
        n = int(self.headers.get('Content-Length') or 0); raw = self.rfile.read(n).decode()
        if self.path == '/api/pw':
            d = _j.loads(raw or '{}')
            if d.get('cur') == STATE['pw'] and d.get('pw'): STATE['pw'] = d['pw']
            self.send_response(204); self.end_headers(); return
        if self.path == '/api/reset':
            d = _j.loads(raw or '{}')
            if d.get('pw'): STATE['pw'] = d['pw']
            self.send_response(204); self.end_headers(); return
        if self.path == '/dologin':
            f = parse_qs(raw); ok = (f.get('p') or [''])[0] == STATE['pw']
            self.send_response(303); self.send_header('Location', '/home' if ok else '/login?err=1'); self.end_headers(); return
        self.send_response(404); self.end_headers()
    def do_GET(self):
        if self.path == '/logout':
            self.send_response(302); self.send_header('Location', '/login'); self.end_headers(); return
        body = LOGIN_ERR if self.path.startswith('/login?err') else PAGES.get(self.path.split('?')[0], '<!doctype html><p>home</p>')
        self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body.encode())

results = []
def check(label, cond, detail=''):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label + ('' if cond else f'  -> {detail}'), flush=True)

async def card_text(page):
    try:
        return await page.evaluate("""() => { const h = document.getElementById('rekey-prompt');
            return h && h.shadowRoot ? h.shadowRoot.textContent.replace(/\\s+/g,' ') : ''; }""")
    except Exception: return ''

async def wait_card(page, needle, secs=10):
    for _ in range(secs * 4):
        t = await card_text(page)
        if needle in t: return t
        await asyncio.sleep(0.25)
    return await card_text(page)

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=[
            '--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}',
            '--host-resolver-rules=MAP canva.test 127.0.0.1, MAP newsite.test 127.0.0.1'])
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        pop = await ctx.new_page()
        await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz')
        await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000)
        await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)
        await pop.click('#addToggle')
        await pop.fill('#fSite', 'canva.test'); await pop.fill('#fUser', EMAIL); await pop.fill('#fPass', PW)
        await pop.click('#fSave'); await asyncio.sleep(1)
        page = await ctx.new_page()
        for path, name in (('/a', 'A css-hidden pre-rendered box'), ('/b', 'B step 2 mounts later'),
                           ('/c', 'C box re-mounts on focus'), ('/d', 'D email kept read-only')):
            await page.goto(f'http://canva.test:{PORT}{path}')
            await asyncio.sleep(1.2)
            early = await card_text(page)
            check(f'{name}: no fill card on the email-only step', 'Fill your saved login' not in early, early)
            await page.fill('#email', EMAIL); await page.click('#next')
            t = await wait_card(page, 'Fill only', 8)
            check(f'{name}: card offers Fill only on the password step', 'Fill only' in t, t)
            if 'Fill only' not in t: continue
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go2').click()")
            await asyncio.sleep(0.6)  # "✓ Filled" stays up 1.4 s, then the card closes
            val = await page.evaluate("() => { const p = [...document.querySelectorAll('input[type=password]')].find((x) => x.offsetParent); return p ? p.value : null; }")
            check(f'{name}: the visible password box holds the saved password', val == PW, val)
            t = await card_text(page)
            check(f'{name}: card says Filled (not an error, not re-offered)', 'Filled' in t and "Couldn't" not in t and 'Fill your saved login' not in t, t[-200:])
            await asyncio.sleep(2.5)
            t = await card_text(page)
            check(f'{name}: no fill card comes back afterwards', 'Fill your saved login' not in t, t[-200:])
        # E. chess.com: hidden mirror boxes. Saved site -> the fill card must STAY up and fill the visible box.
        await page.goto(f'http://canva.test:{PORT}/e')
        t = await wait_card(page, 'Fill only', 6)
        check('E chess.com mirror: fill card appears', 'Fill only' in t, t[-200:])
        await asyncio.sleep(3)
        t = await card_text(page)
        check('E chess.com mirror: fill card is still up 3 s later (no split-second flash)', 'Fill only' in t, t[-200:])
        if 'Fill only' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go2').click()")
            await asyncio.sleep(0.6)
            check('E chess.com mirror: the VISIBLE password box is filled', (await page.input_value('#login-password')) == PW)
            check('E chess.com mirror: the site mirrored it into its hidden copy', (await page.input_value('#password')) == PW)
            check('E chess.com mirror: visible username box filled', (await page.input_value('#login-username')) == EMAIL)
        # Same page on a site that is NOT saved -> "Save this login" must stay up too (Alex's report).
        await page.goto(f'http://newsite.test:{PORT}/e')
        t = await wait_card(page, 'Save', 6)
        check('E chess.com mirror, unsaved site: save card appears', 'Save this login' in t, t[-200:])
        await asyncio.sleep(3)
        t = await card_text(page)
        check('E chess.com mirror, unsaved site: save card still up 3 s later', 'Save this login' in t, t[-200:])
        # F. chess.com change-password page: Rekey must offer the change and fill current + new + retype.
        await page.goto(f'http://canva.test:{PORT}/f')
        t = await wait_card(page, 'Change your password?', 6)
        check('F chess.com change page: "Change your password?" card appears', 'Change your password?' in t, t[-200:])
        check('F chess.com change page: NOT offered as a sign-in', 'Fill your saved login' not in t, t[-200:])
        check('F: the password that just worked is NOT marked "rejected" on the change page', 'rejected' not in t, t[-200:])
        await asyncio.sleep(3)
        t = await card_text(page)
        check('F chess.com change page: card still up 3 s later', 'Change your password?' in t, t[-200:])
        if 'Fill current + new' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.8)
            v = await page.evaluate("() => [...document.querySelectorAll('input[type=password]')].map((x) => x.value)")
            check('F: current box = saved password', v[0] == PW, v[0])
            check('F: new + retype hold the same generated password', v[1] and v[1] == v[2] and v[1] != PW and len(v[1]) >= 16, v[1:])
            await page.click('#save')
            t = await wait_card(page, 'Rekey saved', 12)
            check('F: after the site says changed, Rekey saves the new password', 'Rekey saved your new password' in t, t[-200:])
        # G. Alex's sequence: generate on the change page, Save (site says nothing), Log Out, log back in.
        await page.goto(f'http://canva.test:{PORT}/g')
        t = await wait_card(page, 'Fill current + new', 8)
        check('G: change card on the silent-save page', 'Fill current + new' in t, t[-200:])
        if 'Fill current + new' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.8)
            newpw = (await page.evaluate("() => [...document.querySelectorAll('input[type=password]')].map((x) => x.value)"))[1]
            await page.click('#save'); await asyncio.sleep(1.5)
            check('G: the site took the generated password', STATE['pw'] == newpw and newpw != PW, STATE['pw'])
            await page.click('#logout'); await page.wait_for_url('**/login', timeout=8000)
            await asyncio.sleep(1.5)
            vault_pw = await pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: 'canva.test' }, (x) => r(x && x.secret)))")
            check('G: after Log Out, Rekey\'s vault holds the NEW password', vault_pw == newpw, (vault_pw or '')[:4])
            t = await wait_card(page, 'Fill', 8)
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.6)
            if page.url.endswith('/login'):
                try: await page.click('button[type=submit]')
                except Exception: pass
            await page.wait_for_url('**/home', timeout=8000)
            check('G: logging back in with Rekey works (new password)', page.url.endswith('/home'), page.url)

        lookup = lambda: pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: 'canva.test' }, (x) => r(x || {})))")
        # H. The site REFUSES the change but blanks the boxes. Next sign-in must not leave you stuck.
        site_pw = STATE['pw']
        await page.goto(f'http://canva.test:{PORT}/h')
        t = await wait_card(page, 'Fill current + new', 8)
        check('H: change card on the refusing site', 'Fill current + new' in t, t[-200:])
        if 'Fill current + new' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.8)
            await page.click('#save'); await asyncio.sleep(4)
            check('H: the site really kept the old password', STATE['pw'] == site_pw)
            await page.click('#logout'); await page.wait_for_url('**/login', timeout=8000)
            t = await wait_card(page, 'Fill', 8)
            check('H: sign-in card keeps the previous password one click away', 'Use previous password' in t, t[-200:])
            # Worst case: you press Fill (the refused password), it fails.
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.5); await page.click('button[type=submit]')
            await page.wait_for_url('**/login?err=1', timeout=8000)
            t = await wait_card(page, 'Use previous password', 8)
            check('H: after the rejection Rekey offers "Use previous password" (no dead end)', 'Use previous password' in t, t[-200:])
            if 'Use previous password' in t:
                await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
                await asyncio.sleep(0.6); await page.click('button[type=submit]')
                await page.wait_for_url('**/home', timeout=8000)
                check('H: the previous password signs you in', page.url.endswith('/home'))
                await asyncio.sleep(2.5)
                v = await lookup()
                check('H: the vault now holds the password that works', v.get('secret') == site_pw and not v.get('pending'), (v.get('secret') or '')[:4])

        # J. Real chess.com: success banner, boxes stay filled, Log Out to the public home page, Log In again.
        await page.goto(f'http://canva.test:{PORT}/j')
        t = await wait_card(page, 'Fill current + new', 8)
        check('J: change card on the chess.com page', 'Fill current + new' in t, t[-200:])
        if 'Fill current + new' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.8)
            newj = (await page.evaluate("() => [...document.querySelectorAll('input[type=password]')].map((x) => x.value)"))[1]
            # Press Save well after the page loaded, like Alex (11 s in his recording). Pressing it in the
            # first 3 s let the page's own start-up check rescue the save and hid this bug from 0.1.28's tests.
            await asyncio.sleep(6)
            await page.click('#save')
            t = await wait_card(page, 'Rekey saved', 8)
            check('J: with boxes still filled, the success banner makes Rekey save (and say so)', 'Rekey saved your new password' in t and STATE['pw'] == newj, t[-200:])
            check('J: vault holds the new password right away', (await lookup()).get('secret') == newj)
            await page.click('#logout'); await page.wait_for_url('**/home-out', timeout=8000); await asyncio.sleep(1)
            await page.click('#li'); await page.wait_for_url('**/login', timeout=8000)
            t = await wait_card(page, 'Fill', 8)
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(0.6)
            if page.url.endswith('/login'):
                try: await page.click('button[type=submit]')
                except Exception: pass
            await page.wait_for_url('**/home', timeout=8000)
            check('J: log out, log back in with Rekey: signed in with the NEW password', page.url.endswith('/home'), page.url)

        # I. "New + confirm" page for a site you already have saved: vault changes only after the site accepts.
        before = (await lookup()).get('secret')
        await page.goto(f'http://canva.test:{PORT}/i')
        t = await wait_card(page, 'Generate & fill', 8)
        check('I: reset page offers Generate & fill', 'Generate & fill' in t, t[-200:])
        if 'Generate & fill' in t:
            await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(1)
            gen = await page.input_value('#n1')
            check('I: after Generate & fill, BEFORE Save, the vault is unchanged', (await lookup()).get('secret') == before)
            await page.click('#go'); await asyncio.sleep(4)
            check('I: after the site accepts, the vault holds the new password', (await lookup()).get('secret') == gen and STATE['pw'] == gen)
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)

asyncio.run(main())
