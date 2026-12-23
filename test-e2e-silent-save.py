"""0.1.33: Alex, 2 Dec 2026. "When I save a new password after filling the old and then the new one,
it never saves." Every fix since 0.1.28 taught Rekey one more site's success wording. A site that saves
over fetch, keeps the page, and says nothing Rekey recognises still lost the new password: the watcher
waited 3 minutes, saw no verdict, and saved NOTHING.

Cases (one change form: current, new, confirm, Save button posting over fetch):
  A  SILENT: Save shows only a generic "Saved" toast (not password wording); page stays.
  B  CLOSE:  same, but the tab is closed 7 s after Save.
  C  REJECT: Save shows "Current password is incorrect" -> vault must NOT change.
  D  LATE:   no message for 8 s, then "Your password has been updated" -> saved and upgraded to confirmed.

    python3 test-e2e-silent-save.py <built extension dir>      (default rekey-chrome-store)
"""
import sys, asyncio, threading, tempfile, shutil, os
sys.dont_write_bytecode = True
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
EXT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'rekey-chrome-store')
PORT = 8923

def page_html(mode):
    return f"""<!doctype html><html><body><h1>Account settings</h1>
<div id="sec"><h2>Change password</h2>
<label for="c">Current password</label><input id="c" type="password" autocomplete="current-password"><br>
<label for="n">New password</label><input id="n" type="password" autocomplete="new-password"><br>
<label for="r">Confirm new password</label><input id="r" type="password" autocomplete="new-password"><br>
<button id="save" type="button">Save</button></div><div id="msg"></div>
<script>
document.getElementById('save').addEventListener('click', () => {{
  const mode = '{mode}';
  setTimeout(() => {{
    const m = document.getElementById('msg');
    if (mode === 'reject') m.innerHTML = '<p role="alert" style="color:red">Current password is incorrect.</p>';
    else if (mode === 'late') setTimeout(() => {{ m.innerHTML = '<p>Your password has been updated.</p>'; }}, 8000);
    else if (mode === 'toast') {{ m.innerHTML = '<p class="toast">Saved</p>'; setTimeout(() => {{ m.innerHTML = ''; }}, 1500); }}
  }}, 300);
}});
</script></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        mode = self.path.strip('/').split('?')[0] or 'silent'
        self.send_response(200); self.send_header('Content-Type', 'text/html; charset=utf-8'); self.end_headers()
        self.wfile.write(page_html(mode).encode())

results = []
def check(label, cond, detail=''):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label + ('' if cond else f'  -> {detail}'), flush=True)

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--host-resolver-rules=MAP *.test 127.0.0.1'], viewport={'width': 1300, 'height': 900})
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        pop = await ctx.new_page(); await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz'); await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000); await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)

        async def add(site, pw):
            await pop.click('#addToggle'); await pop.fill('#fSite', site); await pop.fill('#fUser', 'alex@example.test')
            await pop.fill('#fPass', pw); await pop.click('#fSave'); await asyncio.sleep(1)
        async def lookup(site):
            return await pop.evaluate("(h) => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: h }, (x) => r(x || {})))", site)

        async def change(site, mode, old, new, close_after=None, wait=8):
            page = await ctx.new_page()
            await page.goto(f'http://{site}:{PORT}/{mode}'); await asyncio.sleep(3)
            await page.click('#c'); await page.keyboard.type(old, delay=3)
            await page.click('#n'); await page.keyboard.type(new, delay=3)
            await page.click('#r'); await page.keyboard.type(new, delay=3)
            await page.click('#save')
            if close_after:
                await asyncio.sleep(close_after); await page.close(); await asyncio.sleep(2)
            else:
                # Look while the page is STILL OPEN: that is when Alex signs out and back in.
                await asyncio.sleep(wait); got = (await lookup(site)).get('secret'); await page.close(); return got

        await add('alpha.test', 'Old-pass-A-111')
        got = await change('alpha.test', 'silent', 'Old-pass-A-111', 'New-pass-A-222!')
        check('A SILENT: page still open 8 s after Save -> new password already saved', got == 'New-pass-A-222!', got)

        await add('echo.test', 'Old-pass-E-111')
        got = await change('echo.test', 'toast', 'Old-pass-E-111', 'New-pass-E-222!')
        check('A2 TOAST: "Saved" toast that vanishes, page still open 8 s -> new password saved', got == 'New-pass-E-222!', got)

        await add('bravo.test', 'Old-pass-B-111')
        await change('bravo.test', 'silent', 'Old-pass-B-111', 'New-pass-B-222!', close_after=7)
        lk = await lookup('bravo.test')
        check('B CLOSE: tab closed 7 s after Save -> new password saved', lk.get('secret') == 'New-pass-B-222!', lk.get('secret'))

        await add('charlie.test', 'Old-pass-C-111')
        got = await change('charlie.test', 'reject', 'Wrong-current-x', 'New-pass-C-222!', wait=10)
        check('C REJECT: site says current password incorrect -> vault unchanged (page open 10 s)', got == 'Old-pass-C-111', got)
        lk = await lookup('charlie.test')
        check('C REJECT: still unchanged after the tab closes', lk.get('secret') == 'Old-pass-C-111', lk.get('secret'))

        await add('delta.test', 'Old-pass-D-111')
        await change('delta.test', 'late', 'Old-pass-D-111', 'New-pass-D-222!', wait=12)
        lk = await lookup('delta.test')
        check('D LATE: saved', lk.get('secret') == 'New-pass-D-222!', lk.get('secret'))
        print('   D lookup', {k: lk.get(k) for k in ('secret', 'verify', 'prevSecret')})
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)
asyncio.run(main())
