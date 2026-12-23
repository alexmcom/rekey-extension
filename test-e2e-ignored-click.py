"""End-to-end check of the 3 Nov 2026 RBC fix, in real Chromium with the real extension:
some sites ignore a click made by a program. RBC turned its Sign In button into "Loading" and
did nothing until Alex clicked it himself. Rekey must notice, say so, and next time only fill.

    python3 test-e2e-ignored-click.py      (REKEY_EXT=<built extension dir> optional)
"""
import sys
sys.dont_write_bytecode = True
import asyncio, os, threading, tempfile, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8897
PW = 'Bank-pw-1234'

# strict=1: like RBC. An untrusted click swaps the button for a new "Loading" one and nothing else
# happens. A real click on it submits. strict=0: a normal site where Rekey's click works.
LOGIN = """<!doctype html><html><head><title>Sign in</title></head><body>
<form method="post" action="/login" id="f">
 <label>Username <input type="text" name="username" autocomplete="username"></label>
 <label>Password <input type="password" name="password" autocomplete="current-password"></label>
 <span id="slot"><button type="submit" id="signinNext">Sign In</button></span>
</form>
<script>
const STRICT = %d;
document.getElementById('slot').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || !STRICT) return;
  if (!e.isTrusted) {
    e.preventDefault();
    const n = document.createElement('button'); n.type = 'submit'; n.textContent = 'Loading';
    b.replaceWith(n);
  }
}, true);
</script></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body='', loc=None):
        self.send_response(code)
        if loc: self.send_header('Location', loc)
        self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        strict = 0 if self.headers.get('Host', '').startswith('ok.test') else 1
        if self.path.startswith('/login'): self._send(200, LOGIN % strict)
        elif self.path.startswith('/home'): self._send(200, '<!doctype html><html><body><h1>Welcome back</h1></body></html>')
        else: self._send(302, '', '/login')
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0); f = parse_qs(self.rfile.read(n).decode())
        ok = (f.get('password') or [''])[0] == PW
        self._send(303, '', '/home' if ok else '/login?err=1')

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
            '--host-resolver-rules=MAP rbc.test 127.0.0.1, MAP rbc2.test 127.0.0.1, MAP ok.test 127.0.0.1'])
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        pop = await ctx.new_page()
        await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz')
        await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000)
        await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)
        for site in ('rbc.test', 'rbc2.test', 'ok.test'):
            await pop.click('#addToggle')
            await pop.fill('#fSite', site); await pop.fill('#fUser', 'alex'); await pop.fill('#fPass', PW)
            await pop.click('#fSave'); await asyncio.sleep(1)
        # Lab Recorder on, so the new flag is checked too.
        await pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lab_toggle', on: true }, r))")
        page = await ctx.new_page()

        # 1. Strict site, first visit: Rekey clicks, the site ignores it, nobody re-clicks.
        b = f'http://rbc.test:{PORT}'
        await page.goto(b + '/login')
        t = await wait_card(page, 'Fill & sign in'); check('RBC-like site: card offers Fill & sign in', 'Fill & sign in' in t)
        await click_card(page, 'go')
        t = await wait_card(page, "ignored Rekey", 10)
        check('after 6 s with nothing happening, Rekey says the site ignored its click', "This site ignored Rekey's click" in t)
        check('...and tells you to press the button yourself', 'Press the site' in t)
        check('password is still filled, page did not move', (await page.input_value('input[name=password]')) == PW and page.url.endswith('/login'))
        await page.click('#slot button'); await page.wait_for_url('**/home', timeout=10000)
        check('your own click on the "Loading" button signs in', page.url.endswith('/home'))

        # 2. Strict site, next visit: Rekey only fills and leaves the button alone.
        await page.goto(b + '/login')
        await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        t = await wait_card(page, 'needs you to press', 5)
        check('next time on that site, Rekey fills and says to press the button', 'needs you to press its sign-in button' in t)
        await asyncio.sleep(1.0)
        t2 = await card_text(page)
        check('the fill card is NOT re-offered on top of the fill (focus-before-value bug)', 'Fill your saved login' not in t2)
        check('...and does NOT click it (no "Loading" swap)', (await page.text_content('#slot')).strip() == 'Sign In')
        check('...password filled', (await page.input_value('input[name=password]')) == PW)
        await page.click('#slot button'); await page.wait_for_url('**/home', timeout=10000)
        check('one click from you signs in', page.url.endswith('/home'))

        # 3. Alex's actual move: Rekey clicks, he clicks the "Loading" button himself straight away.
        b2 = f'http://rbc2.test:{PORT}'
        await page.goto(b2 + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        await asyncio.sleep(0.6)
        await page.click('#slot button'); await page.wait_for_url('**/home', timeout=10000)
        check('re-clicking yourself right away gets you in', page.url.endswith('/home'))
        await asyncio.sleep(3)
        await page.goto(b2 + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        t = await wait_card(page, 'needs you to press', 5)
        check('Rekey learned from your re-click (fill only next time)', 'needs you to press its sign-in button' in t)

        # 4. Normal site: Rekey's click works and nothing is learned.
        b3 = f'http://ok.test:{PORT}'
        for i in (1, 2):
            await page.goto(b3 + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
            await page.wait_for_url('**/home', timeout=10000)
            check(f'normal site, visit {i}: one click on Fill & sign in still signs you in', page.url.endswith('/home'))
            await asyncio.sleep(1)

        learned = await pop.evaluate("() => new Promise((r) => chrome.storage.local.get('rekeyNoAutoSubmit', (o) => r(Object.keys(o.rekeyNoAutoSubmit || {}).sort())))")
        check('learned list is exactly the two strict sites (%s)' % learned, learned == ['rbc.test', 'rbc2.test'])

        exp = await pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lab_export' }, r))")
        fl = [(r['host'], f['k']) for r in exp['recordings'] for f in (r.get('flags') or [])]
        check('Lab Recorder flags the re-click as site-ignored-rekey-click', ('rbc2.test', 'site-ignored-rekey-click') in fl)
        check('no such flag on the normal site', not any(h == 'ok.test' and k == 'site-ignored-rekey-click' for h, k in fl))
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)

asyncio.run(main())
