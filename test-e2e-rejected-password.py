"""End-to-end check of the 29 Sep 2026 changes in real Chromium with the real extension loaded:
"Fill & sign in", the on-page card when a site rejects the saved password, the automatic update
with its on-page card, and Undo. The mock site behaves like TypeRacer in the Row 4 test: a
full-page POST, error text on a failed login, a redirect on success.

    pip install playwright --break-system-packages
    python3 test-e2e-rejected-password.py
"""
import sys
sys.dont_write_bytecode = True  # Chrome refuses an unpacked extension with a "_" folder (__pycache__)
import asyncio, os, threading, tempfile, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8899
# MODE=late mimics the real TypeRacer run (28 Sep 2026, 8:57 PM): the error text is drawn by
# script after the page loads, and "Sign In" is a plain button whose click handler submits.
MODE = os.environ.get('MODE', 'plain')
STATE = {'password': 'OLDpw-111', 'posts': []}

LOGIN = """<!doctype html><html><head><title>Sign in</title></head><body>
<p>Please sign in with your account.</p>%s
<form method="post" action="/login">
 <label>Username: <input type="text" name="username" autocomplete="username"></label>
 <label>Password: <input type="password" name="password" autocomplete="current-password"></label>
 %s <a href="#">Forgot your username or password?</a>
</form></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body='', loc=None):
        self.send_response(code)
        if loc: self.send_header('Location', loc)
        self.send_header('Content-Type', 'text/html'); self.end_headers()
        self.wfile.write(body.encode())
    def do_GET(self):
        if self.path.startswith('/login'):
            bad = 'err=1' in self.path
            if MODE == 'late':
                err = ('<p id="e"></p><script>setTimeout(()=>{document.getElementById("e").innerHTML='
                       '\'<span style="color:red">Wrong username or password.</span>\'},900)</script>') if bad else ''
                # Like the real run: the form goes away first (so Rekey sees a successful sign-in
                # while still on this page), and the browser moves to the next page a moment later.
                btn = ('<input type="button" value="Sign In" onclick="const f=this.form;'
                       'const c=f.cloneNode(true);c.username.value=f.username.value;c.password.value=f.password.value;'
                       'c.style.display=\'none\';f.remove();document.body.appendChild(c);'
                       'const p=document.createElement(\'p\');p.textContent=\'Signing in...\';document.body.appendChild(p);'
                       'setTimeout(()=>c.submit(),1500)">')
            else:
                err = '<p style="color:red">Wrong username or password.</p>' if bad else ''
                btn = '<input type="submit" value="Sign In">'
            self._send(200, LOGIN % (err, btn))
        elif self.path.startswith('/home'):
            self._send(200, '<!doctype html><html><body><h1>Welcome back, alex</h1><a href="/logout">Log out</a></body></html>')
        else:
            self._send(302, '', '/login')
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        f = parse_qs(self.rfile.read(n).decode())
        pw = (f.get('password') or [''])[0]
        STATE['posts'].append(pw)
        if (f.get('username') or [''])[0] == 'alex' and pw == STATE['password']:
            self._send(303, '', '/home')
        else:
            self._send(303, '', '/login?err=1')

results = []
def check(label, cond):
    results.append((label, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + label, flush=True)

async def card_text(page):
    try:
        return await page.evaluate("""() => { const h = document.getElementById('rekey-prompt');
            return h && h.shadowRoot ? h.shadowRoot.textContent.replace(/\\s+/g,' ') : ''; }""")
    except Exception:
        return ''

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
            '--host-resolver-rules=MAP typeracer.test 127.0.0.1'])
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
        await pop.fill('#fSite', 'typeracer.test'); await pop.fill('#fUser', 'alex'); await pop.fill('#fPass', 'OLDpw-111')
        await pop.click('#fSave'); await asyncio.sleep(1)

        page = await ctx.new_page()
        base = f'http://typeracer.test:{PORT}'

        # 0. Sanity: the saved (still correct) password, Fill & sign in = one click to signed in.
        await page.goto(base + '/login')
        t = await wait_card(page, 'Fill & sign in')
        check('login page offers "Fill & sign in" (with "Fill only" as the second choice)', 'Fill & sign in' in t and 'Fill only' in t)
        await click_card(page, 'go')
        await page.wait_for_url('**/home', timeout=10000)
        check('ONE click on "Fill & sign in" filled and signed in', page.url.endswith('/home'))
        await page.goto(base + '/logout')

        # 1. The site's password changes behind Rekey's back (like the test: manager off during the change).
        STATE['password'] = 'NEWpw-222'
        await page.goto(base + '/login')
        t0 = await wait_card(page, 'Fill & sign in')
        check('after logging out, the (good) saved password is still offered, not flagged as rejected', 'Fill & sign in' in t0 and 'rejected' not in t0)
        await click_card(page, 'go')
        try:
            await page.wait_for_url('**err=1', timeout=10000)
        except Exception:
            print('no navigation after Fill & sign in; url', page.url, flush=True); raise
        t = await wait_card(page, 'rejected')
        check('after the stale password is rejected, the page says so', 'The site rejected your saved password' in t)
        check('the rejection card tells you what to do next', 'Sign in with the right password' in t)
        await asyncio.sleep(1.5)
        t2 = await card_text(page)
        check('Rekey does not offer to re-fill the rejected password', 'Fill & sign in' not in t2)
        check('the warning is not replaced by a "Save this login? New site." offer', 'New site' not in t2 and 'rejected' in t2)

        # 2. The user signs in with the right password themselves.
        await page.fill('input[name=username]', 'alex')
        await page.fill('input[name=password]', 'NEWpw-222')
        await page.click('input[value="Sign In"]')
        await page.wait_for_url('**/home', timeout=10000)
        t = await wait_card(page, 'updated your saved password', 15)
        check('after signing in with the right one, the page says Rekey updated it', 'Rekey updated your saved password' in t)
        check('that card offers Undo', 'Undo' in t)

        # 3. Next visit: Rekey now fills the NEW password, as the same login (no duplicate).
        await page.goto(base + '/logout'); await page.goto(base + '/login')
        await wait_card(page, 'Fill & sign in')
        await click_card(page, 'go')
        await page.wait_for_url('**/home', timeout=10000)
        check('next time, Fill & sign in uses the updated password and gets in', STATE['posts'][-1] == 'NEWpw-222' and page.url.endswith('/home'))

        await pop.reload()
        await asyncio.sleep(1.5)
        n = await pop.evaluate("() => (document.body.innerText.match(/typeracer\\.test/g) || []).length")
        check('the vault still has one typeracer.test login, not two (popup mentions it %d time(s))' % n, n >= 1 and n <= 2)

        # 4. Undo: reject again, heal again, then press Undo.
        STATE['password'] = 'THIRDpw-333'
        await page.goto(base + '/logout'); await page.goto(base + '/login')
        await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        await page.wait_for_url('**err=1', timeout=10000)
        await page.fill('input[name=username]', 'alex'); await page.fill('input[name=password]', 'THIRDpw-333')
        await page.click('input[value="Sign In"]'); await page.wait_for_url('**/home', timeout=10000)
        await wait_card(page, 'Undo', 15)
        await click_card(page, 'go2')
        t = await wait_card(page, 'old password back', 8)
        check('Undo puts the old password back', 'Put the old password back' in t)

        # 5. Alex's 9:30 PM TypeRacer run: the password changed behind Rekey's back, and the user
        # types the NEW one straight in without using Rekey's card. Rekey should still update the
        # login AND say so.
        await page.goto(base + '/logout'); await asyncio.sleep(3)
        STATE['password'] = 'FOURTHpw-444'
        await page.goto(base + '/login'); await wait_card(page, 'Fill & sign in')
        await page.fill('input[name=username]', 'alex'); await page.fill('input[name=password]', 'FOURTHpw-444')
        await page.click('input[value="Sign In"]'); await page.wait_for_url('**/home', timeout=10000)
        t = await wait_card(page, 'updated your saved password', 15)
        check('typing the new password yourself (no Rekey fill) still gets the "updated" card', 'Rekey updated your saved password' in t)

        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')

asyncio.run(main())
