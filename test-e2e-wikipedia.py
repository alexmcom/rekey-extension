"""Real-Chromium check of the two 0.1.13 fixes, against a mock that behaves like Wikipedia in the
Row 11 D-RK run (2 Oct 2026):
  A. Signing in when the site is already signed in shows "You are already logged in as X" plus a
     generic cookie error. That is not a rejection; the saved password must not be flagged.
  B. Change credentials has New + Retype only (no current box, no username box) and posts with a
     full reload to Preferences. The change must update the ONE saved login, not add a blank one.

    python3 test-e2e-wikipedia.py
"""
import sys
sys.dont_write_bytecode = True
import asyncio, os, threading, tempfile, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8897
STATE = {'password': 'OLDpw-wk-111', 'signed_in': False, 'posts': []}

def login_page(err=''):
    already = ('<div><span>You are already logged in as ExampleUser.</span></div><button type="button">Continue as ExampleUser</button>'
               '<h2>Log in as another user</h2><div role="alert"><span>There was an unexpected error logging in. Please try again. '
               'If the problem persists, it may be because you have cookies disabled.</span></div>') if STATE['signed_in'] and not err else ''
    e = f'<div role="alert">{err}</div>' if err else ''
    return f"""<!doctype html><html><body><h1>Log in</h1>{already}{e}
<form method="post" action="/login"><label for="u">Username</label><input id="u" name="wpName" autocomplete="username">
<label for="p">Password</label><input type="password" id="p" name="wpPassword" autocomplete="current-password">
<button type="submit" id="go">Log in</button></form></body></html>"""

CHANGE = """<!doctype html><html><body><h1>Change credentials</h1>
<form method="post" action="/changecreds"><p>Account name: ExampleUser</p>
<label for="n1">New password:</label><input type="password" id="n1" name="password" autocomplete="new-password">
<label for="n2">Retype new password:</label><input type="password" id="n2" name="retype" autocomplete="new-password">
<button type="submit" id="chg">Change credentials</button></form></body></html>"""

PREFS = """<!doctype html><html><body><h1>Preferences</h1><p>Username: ExampleUser</p><a href="/logout">Log out</a></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body='', loc=None):
        self.send_response(code)
        if loc: self.send_header('Location', loc)
        self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        p = self.path
        if p.startswith('/login'): self._send(200, login_page('Incorrect username or password entered.' if 'err=1' in p else ''))
        elif p.startswith('/changecreds'): self._send(200, CHANGE)
        elif p.startswith('/prefs'): self._send(200, PREFS)
        elif p.startswith('/logout'): STATE['signed_in'] = False; self._send(302, '', '/login')
        else: self._send(200, PREFS)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        f = {k: v[0] for k, v in parse_qs(self.rfile.read(n).decode()).items()}
        if self.path.startswith('/login'):
            STATE['posts'].append(f.get('wpPassword', ''))
            if STATE['signed_in']:   # like Wikipedia: a second sign-in while signed in -> the "already" page
                return self._send(200, login_page())
            if f.get('wpPassword') == STATE['password']:
                STATE['signed_in'] = True; return self._send(303, '', '/prefs')
            return self._send(303, '', '/login?err=1')
        if self.path.startswith('/changecreds'):
            if f.get('password') and f.get('password') == f.get('retype'):
                STATE['password'] = f['password']; return self._send(303, '', '/prefs')
            return self._send(200, CHANGE.replace('<form', '<p role="alert">The passwords you entered do not match.</p><form'))

results = []
def check(label, cond):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label, flush=True)

async def card_text(page):
    try:
        return await page.evaluate("""() => { const h = document.getElementById('rekey-prompt');
            return h && h.shadowRoot ? h.shadowRoot.textContent.replace(/\\s+/g,' ') : ''; }""")
    except Exception: return ''

async def wait_card(page, needle, secs=12):
    for _ in range(secs * 4):
        t = await card_text(page)
        if needle in t: return t
        await asyncio.sleep(0.25)
    return await card_text(page)

async def click_card(page, btn_id):
    await page.evaluate("(id) => document.getElementById('rekey-prompt').shadowRoot.getElementById(id).click()", btn_id)

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=[
            '--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}',
            '--host-resolver-rules=MAP wiki.test 127.0.0.1'])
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
        await pop.fill('#fSite', 'wiki.test'); await pop.fill('#fUser', 'ExampleUser'); await pop.fill('#fPass', 'OLDpw-wk-111')
        await pop.click('#fSave'); await asyncio.sleep(1)

        page = await ctx.new_page()
        base = f'http://wiki.test:{PORT}'

        # Sign in normally first.
        await page.goto(base + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        await page.wait_for_url('**/prefs', timeout=10000)

        # A. Sign in again while signed in -> "already logged in" + cookie error. Must NOT be a rejection.
        await page.goto(base + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        await asyncio.sleep(1)
        seen = []
        for _ in range(16):
            seen.append(await card_text(page)); await asyncio.sleep(0.25)
        check('A: "You are already logged in" page does not trigger "The site rejected your saved password"',
              not any('rejected' in x for x in seen))
        await page.goto(base + '/login'); t = await wait_card(page, 'Fill', 8)
        check('A: the saved password is still offered afterwards (not flagged as wrong)', 'Fill' in t and 'rejected' not in t)

        # B. Change credentials: New + Retype only, full reload to Preferences.
        await page.goto(base + '/changecreds'); await asyncio.sleep(1.5)
        await page.fill('#n1', 'NEWpw-wk-222'); await page.fill('#n2', 'NEWpw-wk-222')
        await page.click('#chg'); await page.wait_for_url('**/prefs', timeout=10000)
        t = await wait_card(page, 'saved your new password', 10)
        check('B: after the change, Rekey says it saved the new password', 'Rekey saved your new password' in t)
        check('B: ...on the existing login (card names ExampleUser)', 'ExampleUser' in t)
        check('B: site really changed', STATE['password'] == 'NEWpw-wk-222')

        # One item only, holding the new password.
        await pop.reload(); await asyncio.sleep(1.5)
        n = await pop.evaluate("() => [...document.querySelectorAll('#vaultView .acct')].filter(e => /wiki\\.test/.test(e.textContent)).length")
        print('   [info] popup text: ' + (await pop.evaluate("() => document.body.innerText.split('\\n').filter(l => /wiki\\.test|R11d|NEWpw|OLDpw/.test(l)).join(' | ')")), flush=True)
        check('B: still ONE wiki.test login in the vault, not two (%d card title(s))' % n, n == 1)
        await page.goto(base + '/logout'); await page.goto(base + '/login')
        t = await wait_card(page, 'Fill & sign in', 8); await click_card(page, 'go')
        try: await page.wait_for_url('**/prefs', timeout=10000)
        except Exception: pass
        check('B: next sign-in fills the NEW password and gets in', STATE['posts'][-1] == 'NEWpw-wk-222' and page.url.endswith('/prefs'))

        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')

asyncio.run(main())
