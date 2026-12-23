"""End-to-end check of the 0.1.12 change-password work in real Chromium with the real extension.
Built from the Row 11 capture study (2 Oct 2026), where Proton Pass said nothing on Codeberg and
PythonAnywhere: the change form posts with a full reload, the manager never saw the answer, then
filled the dead password at the next sign-in.

Mock sites (all full-page POSTs, like the real ones):
  codeberg.test  change form re-renders at the same URL with a success or error flash, and carries
                 Forgejo's aria-hidden "autofill-dummy" password box inside the form.
  hn.test        change form with no confirm box; success redirects to /news.

    pip install playwright --break-system-packages
    python3 test-e2e-change-password.py
"""
import sys
sys.dont_write_bytecode = True
import asyncio, os, threading, tempfile, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8898
STATE = {'codeberg.test': 'OLDpw-cb-111', 'hn.test': 'OLDpw-hn-111', 'todoist.test': 'OLDpw-td-111', 'posts': []}

def login_page(host, err):
    e = '<p style="color:red">Username or password is incorrect.</p>' if err else ''
    return f"""<!doctype html><html><body><h1>Sign in</h1>{e}
<form method="post" action="/login">
 <input type="text" name="username" autocomplete="username">
 <input type="password" name="password" autocomplete="current-password">
 <input type="submit" value="Sign in"></form></body></html>"""

def cb_settings(flash):
    return f"""<!doctype html><html><body>{flash}<h4>Change password</h4>
<form class="ui form" action="/settings" method="post">
 <div class="autofill-dummy" aria-hidden="true" style="position:absolute;left:0;top:0;width:1px;height:1px;overflow:hidden">
  <input type="text" name="_autofill_dummy_username" tabindex="-1"><input type="password" name="_autofill_dummy_password" tabindex="-1"></div>
 <label for="old_password">Current password</label><input id="old_password" name="old_password" type="password" autocomplete="current-password">
 <label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password">
 <label for="retype">Confirm new password</label><input id="retype" name="retype" type="password" autocomplete="new-password">
 <button class="ui primary button">Update password</button></form>
<h4>Delete your account</h4><p>This operation will permanently delete your user account.</p>
<form id="delete-form" action="/settings/delete" method="post"><label for="password-confirmation">Password</label>
 <input id="password-confirmation" name="password" type="password" autocomplete="off">
 <button class="ui red button" type="button" onclick="document.title='DELETE CLICKED'">Confirm deletion</button></form></body></html>"""

# Todoist style: React-ish, no reload. The change posts over fetch, the form disappears, and a
# "Confirm your account" re-auth box asks for the password again (Row 11, C runs).
TD_APP = """<!doctype html><html><body><div id="app"><div role="dialog"><h1>Change password</h1>
<form id="cf" onsubmit="return false"><label for="element-1">Current password</label><input type="password" id="element-1" autocomplete="off">
<label for="element-3">New password</label><input type="password" id="element-3" autocomplete="new-password">
<label for="element-5">Confirm new password</label><input type="password" id="element-5" autocomplete="new-password">
<button type="button" id="save">Change password</button></form></div></div>
<script>
document.getElementById('save').onclick = async () => {
  const body = new URLSearchParams({cur: document.getElementById('element-1').value, pw: document.getElementById('element-3').value});
  const r = await fetch('/api/changepw', {method: 'POST', body});
  if (!r.ok) return;
  setTimeout(() => {
    document.getElementById('app').innerHTML = '<div role="dialog"><h2>Confirm your account</h2><p>Please re-authenticate.</p>' +
      '<form id="ra" onsubmit="return false"><input type="email" autocomplete="username" value="r11c@example.com">' +
      '<input type="password" id="rap" autocomplete="current-password"><button type="button" id="rab">Log in with email</button></form></div>';
    document.getElementById('rab').onclick = async () => {
      const r2 = await fetch('/api/reauth', {method: 'POST', body: new URLSearchParams({pw: document.getElementById('rap').value})});
      document.getElementById('app').innerHTML = r2.ok ? '<h1>Inbox</h1>' : '<p role="alert">Wrong password.</p>' + document.getElementById('app').innerHTML;
    };
  }, 300);
};
</script></body></html>"""

HN_CHANGE = """<!doctype html><html><body><form method="post" action="/changepw"><table>
<tr><td>Username:</td><td><input type="text" name="username" autocomplete="username"></td></tr>
<tr><td>Current Password:</td><td><input type="password" name="oldpw" autocomplete="current-password"></td></tr>
<tr><td>New Password:</td><td><input type="password" name="pw" autocomplete="new-password"></td></tr></table>
<input type="submit" value="Change"></form></body></html>"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def host(self): return (self.headers.get('Host') or '').split(':')[0]
    def _send(self, code, body='', loc=None):
        self.send_response(code)
        if loc: self.send_header('Location', loc)
        self.send_header('Content-Type', 'text/html'); self.end_headers()
        self.wfile.write(body.encode())
    def do_GET(self):
        p = self.path
        if p.startswith('/login'): self._send(200, login_page(self.host(), 'err=1' in p))
        elif p.startswith('/settings'): self._send(200, cb_settings(''))
        elif p.startswith('/changepw'): self._send(200, HN_CHANGE)
        elif p.startswith('/app'): self._send(200, TD_APP)
        elif p.startswith('/home') or p.startswith('/news'): self._send(200, '<!doctype html><html><body><h1>Home</h1><a href="/logout">Log out</a></body></html>')
        else: self._send(302, '', '/login')
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        f = {k: v[0] for k, v in parse_qs(self.rfile.read(n).decode()).items()}
        h = self.host()
        if self.path.startswith('/login'):
            STATE['posts'].append((h, f.get('password', '')))
            ok = f.get('password') == STATE[h]
            return self._send(303, '', '/home' if ok else '/login?err=1')
        if self.path.startswith('/settings'):
            if f.get('old_password') != STATE[h]:
                return self._send(200, cb_settings('<div class="ui negative message flash-error"><p>The current password is not correct.</p></div>'))
            if f.get('password') != f.get('retype'):
                return self._send(200, cb_settings('<div class="ui negative message flash-error"><p>The passwords do not match.</p></div>'))
            STATE[h] = f.get('password')
            return self._send(200, cb_settings('<div class="ui positive message flash-success"><p>Your password has been updated. From now on, use your new password to sign in.</p></div>'))
        if self.path.startswith('/api/changepw'):
            if f.get('cur') != STATE[h]: return self._send(400, 'bad')
            STATE[h] = f.get('pw'); return self._send(200, 'ok')
        if self.path.startswith('/api/reauth'):
            STATE['posts'].append((h, f.get('pw', '')))
            return self._send(200 if f.get('pw') == STATE[h] else 400, '')
        if self.path.startswith('/changepw'):
            if f.get('oldpw') != STATE[h]:
                return self._send(200, HN_CHANGE.replace('<form', '<p>Bad password.</p><form'))
            STATE[h] = f.get('pw')
            return self._send(302, '', '/news')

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
            '--host-resolver-rules=MAP codeberg.test 127.0.0.1, MAP hn.test 127.0.0.1, MAP todoist.test 127.0.0.1'])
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
        await pop.fill('#fSite', 'codeberg.test'); await pop.fill('#fUser', 'r11a'); await pop.fill('#fPass', 'OLDpw-cb-111')
        await pop.click('#fSave'); await asyncio.sleep(1)
        await pop.click('#addToggle')
        await pop.fill('#fSite', 'todoist.test'); await pop.fill('#fUser', 'r11c@example.com'); await pop.fill('#fPass', 'OLDpw-td-111')
        await pop.click('#fSave'); await asyncio.sleep(1)

        page = await ctx.new_page()
        cb = f'http://codeberg.test:{PORT}'
        hn = f'http://hn.test:{PORT}'

        # 1. Wrong current password: the site refuses. Rekey must not save, and must say so.
        await page.goto(cb + '/settings'); await asyncio.sleep(1.5)
        await page.fill('#old_password', 'WRONG-xxx'); await page.fill('#password', 'NEWpw-cb-222'); await page.fill('#retype', 'NEWpw-cb-222')
        await page.click('button.primary')
        t = await wait_card(page, "didn't accept", 10)
        check('wrong current password: Rekey says the site did not accept it', "The site didn't accept the new password" in t)

        # 2. The real change on a Codeberg-style page (decoy box in the form, full reload, flash).
        #    Like the other managers: Rekey fills the CURRENT box from the saved login; you paste the new one.
        await page.goto(cb + '/settings')
        t = await wait_card(page, 'Fill current only', 10)
        check('change form: Rekey offers to fill the current password from the saved login', 'Change your password?' in t and 'Fill current only' in t and 'Fill current + new' in t)
        await click_card(page, 'go2'); await asyncio.sleep(0.5)
        cur = await page.input_value('#old_password')
        check('"Fill current only" puts the SAVED password in the current box', cur == 'OLDpw-cb-111')
        dummy = await page.evaluate("() => document.querySelector('[name=_autofill_dummy_password]').value")
        check('...and leaves the hidden decoy box alone', dummy == '')
        n1 = await page.input_value('#password')
        check('...and leaves the new-password boxes for you', n1 == '')
        await page.fill('#password', 'NEWpw-cb-222'); await page.fill('#retype', 'NEWpw-cb-222')
        await page.click('button.primary')
        seen = []
        for _ in range(40):
            seen.append(await card_text(page)); await asyncio.sleep(0.25)
            if 'saved your new password' in seen[-1]: break
        t = seen[-1]
        check('after the reload, Rekey says it saved the new password', 'Rekey saved your new password' in t)
        check('the account-deletion password box is never offered as a login', not any('Fill your saved login' in x for x in seen))
        check('...and its "Confirm deletion" button was never pressed', 'DELETE' not in (await page.title()))
        check('...and that the site confirmed it', 'site accepted the change' in t)
        check('...with Undo', 'Undo' in t)
        check('the "use a new strong password?" offer does not cover the result', 'Generate' not in t)
        check('the site really changed (mock agrees)', STATE['codeberg.test'] == 'NEWpw-cb-222')

        # 3. The Proton miss: sign out, sign back in. Rekey must fill the NEW password, in one click.
        await page.goto(cb + '/login')
        t = await wait_card(page, 'Fill & sign in')
        check('next sign-in offers one-click "Fill & sign in" (not the unconfirmed-change card)', 'Fill & sign in' in t and 'previous' not in t.lower())
        await click_card(page, 'go')
        await page.wait_for_url('**/home', timeout=10000)
        check('one click signs in with the NEW password (no stale fill)', STATE['posts'][-1] == ('codeberg.test', 'NEWpw-cb-222') and page.url.endswith('/home'))

        # 4. Undo on a second change.
        await page.goto(cb + '/settings'); await asyncio.sleep(1.5)
        await page.fill('#old_password', 'NEWpw-cb-222'); await page.fill('#password', 'THIRDpw-cb-333'); await page.fill('#retype', 'THIRDpw-cb-333')
        await page.click('button.primary')
        await wait_card(page, 'Undo', 10)
        await click_card(page, 'go2')
        t = await wait_card(page, 'old password back', 8)
        check('Undo puts the previous password back', 'Put the old password back' in t)
        await page.goto(cb + '/login'); await wait_card(page, 'Fill & sign in'); await click_card(page, 'go')
        try: await page.wait_for_url('**/home', timeout=10000)
        except Exception: pass
        check('after Undo, Rekey fills the password from before the change', STATE['posts'][-1] == ('codeberg.test', 'NEWpw-cb-222'))

        # 4b. "Fill current + new": current from the vault, a generated password in new + confirm.
        #     After the Undo above, vault and site disagree (site kept THIRD). Put them back in step.
        STATE['codeberg.test'] = 'NEWpw-cb-222'
        await page.goto(cb + '/login'); await asyncio.sleep(1)
        await page.fill('input[name=username]', 'r11a'); await page.fill('input[name=password]', 'NEWpw-cb-222')
        await page.click('input[value="Sign in"]'); await page.wait_for_url('**/home', timeout=10000); await asyncio.sleep(5)
        await page.goto(cb + '/settings')
        await wait_card(page, 'Fill current + new', 10)
        await click_card(page, 'go'); await asyncio.sleep(0.8)
        c, n, r = await page.input_value('#old_password'), await page.input_value('#password'), await page.input_value('#retype')
        check('"Fill current + new": current = saved password', c == 'NEWpw-cb-222')
        check('"Fill current + new": new and confirm hold the same generated password (20 chars)', n and n == r and n != c and len(n) >= 16)
        await page.click('button.primary')
        t = await wait_card(page, 'site accepted', 15)
        check('"Fill current + new" end to end: saved and confirmed', 'site accepted the change' in t and STATE['codeberg.test'] == n)

        # 5. Hacker News style: no confirm box, redirect away on success, login not saved in Rekey yet.
        await page.goto(hn + '/changepw'); await asyncio.sleep(1.5)
        await page.fill('input[name=username]', 'r11b'); await page.fill('input[name=oldpw]', 'OLDpw-hn-111'); await page.fill('input[name=pw]', 'NEWpw-hn-222')
        await page.click('input[value=Change]')
        await page.wait_for_url('**/news', timeout=10000)
        t = await wait_card(page, 'Rekey saved', 10)
        check('HN-style redirect: Rekey saves the login and says so', 'Rekey saved this login' in t)
        await page.goto(hn + '/login')
        t = await wait_card(page, 'Fill', 8)
        check('HN-style: redirect to the front page counts as accepted, so the next sign-in is one-click "Fill & sign in"', 'Fill & sign in' in t and 'never confirmed' not in t)

        # 6. Todoist style: no reload, form vanishes, re-auth box appears.
        td = f'http://todoist.test:{PORT}'
        await page.goto(td + '/app'); await asyncio.sleep(1.5)
        await page.fill('#element-1', 'OLDpw-td-111'); await page.fill('#element-3', 'NEWpw-td-222'); await page.fill('#element-5', 'NEWpw-td-222')
        await page.click('#save')
        t = await wait_card(page, 'saved your new password', 10)
        check('Todoist-style (no reload): Rekey says it saved the new password', 'Rekey saved your new password' in t)
        check('...and, with the re-auth box up, offers to fill the new password on the same card', 'Fill new password' in t)
        await asyncio.sleep(1)
        await page.wait_for_selector('#rap', timeout=5000)
        t = await wait_card(page, 'Fill', 8)
        check('re-auth box: Rekey offers to fill', 'Fill' in t)
        await click_card(page, 'go')
        await asyncio.sleep(1)
        v = await page.evaluate("() => document.getElementById('rap') && document.getElementById('rap').value")
        check('re-auth box gets the NEW password, not the old one', v == 'NEWpw-td-222')

        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')

asyncio.run(main())
