"""Replay of gitea.com Settings > Account (Alex's recording 2 Dec 2026 12:12 AM): Gitea's real markup,
including the 1px "autofill-dummy" username + password inputs at the top of every form, the
delete-account form with its own password box, a classic POST that answers 303 back to the same page
with the flash "Your password has been updated...", then Sign Out and Fill & sign in.

    python3 test-e2e-gitea.py <built extension dir>      (default rekey-chrome-store)
"""
import sys, time, asyncio, threading, tempfile, shutil, os, urllib.parse
sys.dont_write_bytecode = True
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
EXT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'rekey-chrome-store')
PORT = 8913; OLD = 'Old-gitea-pass-11!'; USER = 'alex@example.test'
STATE = {'pw': OLD, 'flash': '', 'signed': True}
CSS = """<style>.ui .form .autofill-dummy, .ui.form .autofill-dummy{position:absolute;width:1px;height:1px;overflow:hidden;z-index:-10000}
.field{margin:8px 0} input{display:block;width:300px}</style>"""
DUMMY = '<div class="autofill-dummy" aria-hidden="true"><input type="text" name="_autofill_dummy_username" class="ays-ignore" tabindex="-1"><input type="password" name="_autofill_dummy_password" class="ays-ignore" tabindex="-1"></div>'
def account():
    fl = STATE['flash']; STATE['flash'] = ''
    flash = f'<div class="ui positive message flash-message flash-success"><p>{fl}</p></div>' if fl.startswith('Your') else (f'<div class="ui negative message flash-message flash-error"><p>{fl}</p></div>' if fl else '')
    return f"""<!doctype html><html><head><title>Account - Gitea</title>{CSS}</head><body>
<nav><a href="/">Gitea</a> <a id="signout" href="/user/logout">Sign Out</a></nav>
<div class="page-content user settings account"><div class="ui container">{flash}
<div class="user-setting-content"><h4 class="ui top attached header">Password</h4><div class="ui attached segment">
<form class="ui form ignore-dirty" action="/user/settings/account" method="post">{DUMMY}
<div class="required field"><label for="old_password">Current Password</label><input id="old_password" name="old_password" type="password" autocomplete="current-password" autofocus required></div>
<div class="required field"><label for="password">New Password</label><input id="password" name="password" type="password" autocomplete="new-password" required></div>
<div class="required field"><label for="retype">Confirm New Password</label><input id="retype" name="retype" type="password" autocomplete="new-password" required></div>
<div class="field"><button type="submit" class="ui primary button">Update Password</button> <a href="/user/forgot_password">Forgot password?</a></div>
</form></div>
<h4 class="ui top attached header">Manage Email Addresses</h4><div class="ui attached segment">
<form class="ui form form-fetch-action" action="/user/settings/account/email" method="post"><div class="required field"><label for="email">Add New Email Address</label><input id="email" name="email" type="email" required></div><button class="ui primary button">Add Email Address</button></form></div>
<h4 class="ui top attached error header">Delete Your Account</h4><div class="ui attached error segment">
<div class="ui red message"><p class="text left">This operation will permanently delete your user account. It CANNOT be undone.</p></div>
<form class="ui form ignore-dirty form-fetch-action" action="/user/settings/account/delete" method="post">{DUMMY}
<div class="required field"><label for="password-confirmation">Password</label><input id="password-confirmation" name="password" type="password" autocomplete="off" required></div>
<div><button type="submit" class="ui red button">Confirm Deletion</button></div></form></div>
</div></div></div></body></html>"""
def login(err=False):
    e = '<div class="ui negative message flash-error"><p>Username or password is incorrect.</p></div>' if err else ''
    return f"""<!doctype html><html><head><title>Sign In - Gitea</title>{CSS}</head><body><div class="ui container">{e}<h4>Sign In</h4>
<form class="ui form" action="/user/login" method="post"><div class="required field"><label for="user_name">Username or Email Address</label><input id="user_name" type="text" name="user_name" autofocus required></div>
<div class="required field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required></div>
<button class="ui primary button">Sign In</button></form></div></body></html>"""
HOME = '<!doctype html><html><body><h1>Dashboard</h1><a href="/user/settings/account">Settings</a></body></html>'
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, body, code=200):
        self.send_response(code); self.send_header('Content-Type', 'text/html; charset=utf-8'); self.end_headers(); self.wfile.write(body.encode())
    def redirect(self, to):
        self.send_response(303); self.send_header('Location', to); self.end_headers()
    def do_GET(self):
        if self.path.startswith('/user/logout'): STATE['signed'] = False; return self.redirect('/user/login')
        if self.path.startswith('/user/login'): return self.send(login())
        if self.path.startswith('/user/settings/account'): return self.send(account())
        return self.send(HOME)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0); f = urllib.parse.parse_qs(self.rfile.read(n).decode())
        g = lambda k: (f.get(k) or [''])[0]
        if self.path.startswith('/user/settings/account'):
            STATE['last_post'] = dict((k, g(k)) for k in f); STATE['post_at'] = time.time()
            if g('old_password') != STATE['pw']: STATE['flash'] = 'The current password is not correct.'
            elif g('password') != g('retype'): STATE['flash'] = 'The passwords do not match.'
            else: STATE['pw'] = g('password'); STATE['flash'] = 'Your password has been updated. Sign in using your new password from now on.'
            return self.redirect('/user/settings/account')
        if self.path.startswith('/user/login'):
            if g('password') == STATE['pw']: STATE['signed'] = True; return self.redirect('/')
            return self.send(login(True))
        self.send(HOME)
results = []
def check(label, cond, detail=''):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label + ('' if cond else f'  -> {detail}'), flush=True)
async def card(page):
    try: return await page.evaluate("() => { const h = document.getElementById('rekey-prompt'); return h && h.shadowRoot ? h.shadowRoot.textContent.replace(/\\s+/g,' ').slice(-220) : ''; }")
    except Exception: return ''
async def wait_card(page, needle, n=40):
    t = ''
    for _ in range(n):
        t = await card(page)
        if needle in t: break
        await asyncio.sleep(0.25)
    return t
async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--host-resolver-rules=MAP gitea.test 127.0.0.1'], viewport={'width': 1500, 'height': 950})
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        pop = await ctx.new_page(); await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz'); await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000); await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)
        await pop.click('#addToggle'); await pop.fill('#fSite', 'gitea.test'); await pop.fill('#fUser', USER); await pop.fill('#fPass', OLD); await pop.click('#fSave'); await asyncio.sleep(1)
        lookup = lambda: pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: 'gitea.test' }, (x) => r(x || {})))")
        page = await ctx.new_page()
        await page.goto(f'http://gitea.test:{PORT}/user/settings/account')
        t = await wait_card(page, 'Fill current')
        check('gitea: "Change your password?" card', 'Fill current + new' in t, t)
        await page.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
        await asyncio.sleep(1)
        vals = await page.evaluate("() => ['old_password','password','retype','_autofill_dummy_password'].map((n) => (document.querySelector('form input[name='+n+']')||{}).value)")
        check('gitea: current = saved, new = retype = generated, dummy left alone', vals[0] == OLD and vals[1] and vals[1] == vals[2] and vals[1] != OLD and not vals[3], [len(v or '') for v in vals])
        newpw = vals[1]
        await asyncio.sleep(2)
        if os.environ.get('COLD'):
            # The service worker goes to sleep after ~30 s idle in real Chrome. Stop it, so the click
            # has to wake it while the page is already leaving (Alex, 2 Dec 2026 12:12 AM).
            cdp = await page.context.new_cdp_session(page)
            await cdp.send('ServiceWorker.enable'); await cdp.send('ServiceWorker.stopAllWorkers')
            await asyncio.sleep(1.5)
        if os.environ.get('SLOW'):
            # Make the background slow to take the parked change, like a service worker that has to wake up.
            await sw.evaluate("(() => { const s = chrome.storage.session; const o = s.set.bind(s); s.set = (...a) => new Promise((r, j) => setTimeout(() => o(...a).then(r, j), 1500)); })()")
        clicked = time.time()
        await page.click('text=Update Password')
        await page.wait_for_load_state('load'); 
        t = await wait_card(page, 'saved', 50)
        check('gitea: server took the change', STATE['pw'] == newpw, STATE.get('last_post'))
        if os.environ.get('SLOW'):
            held = STATE.get('post_at', 0) - clicked
            check('gitea: the form waited for Rekey to hold the change before leaving (%.2fs)' % held, held > 1.3, held)
        check('gitea: after the reload, "Rekey saved your new password"', 'saved' in t.lower(), t)
        await asyncio.sleep(1)
        got = (await lookup()).get('secret')
        check('gitea: vault holds the new password', got == newpw, f'vault={got!r}')
        await page.click('#signout'); await page.wait_for_load_state('load')
        t = await wait_card(page, 'Fill', 40)
        filled = ''
        if 'Fill & sign in' in t or 'Fill' in t:
            await page.evaluate("() => { const s = document.getElementById('rekey-prompt').shadowRoot; (s.getElementById('go') || s.querySelector('button')).click(); }")
            await asyncio.sleep(2)
        check('gitea: Fill & sign in signs in with the new password', STATE['signed'], t)
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)
asyncio.run(main())
