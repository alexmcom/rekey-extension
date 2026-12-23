"""lichess.org change password (Alex, 2 Dec 2026 1:19 AM screenshot, Rekey said "last changed Nov 14").
Markup and flow copied from lila source (modules/pref/.../AccountPages.scala password(), app/controllers/Account.scala
passwdApply): plain <form method=post class=form3> with oldPasswd / newPasswd1 / newPasswd2, a submit button "Submit",
server answers 303 to the SAME /account/passwd page, which renders the empty form again under a generic
"Success" flash (div.flash.flash-success). Lichess also rotates the session cookie.

Cases: TYPED (user types current + new + again), FILLED (Rekey card fills), WRONG (bad current -> form re-rendered with error).
    python3 test-e2e-lichess.py <built extension dir>
"""
import sys, asyncio, threading, tempfile, shutil, os, time
sys.dont_write_bytecode = True
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
EXT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'rekey-chrome-store')
PORT = 8931
STATE = {'pw': 'Old-lichess-pw-11'}

def group(name, label, ac, err=''):
    return (f'<div class="form-group"><label class="form-label" for="form3-{name}">{label}</label>'
            f'<div class="password-wrapper"><input type="password" name="{name}" id="form3-{name}" required autocomplete="{ac}" class="form-control">'
            f'<button class="password-reveal" type="button" aria-label="Show password" aria-pressed="false" data-icon="E"></button></div>{err}</div>')

def page(flash='', err=''):
    e = f'<p class="error">{err}</p>' if err else ''
    return f"""<!doctype html><html><head><title>Change password • lichess.org</title></head><body>
<header><nav>LEARN WATCH COMMUNITY TOOLS DONATE</nav></header>
<main class="account page-menu"><div class="box box-pad"><h1 class="box__top">Change password</h1>
{flash}
<form class="form3" action="/account/passwd" method="post">
{group('oldPasswd','Current password','current-password', e)}
{group('newPasswd1','New password','new-password')}
<div class="form-group"><label>Password strength</label><div class="password-complexity-meter"><span></span><span></span><span></span><span></span></div></div>
{group('newPasswd2','New password (again)','new-password')}
<div class="form-actions single"><button type="submit" data-icon="" class="submit button text">Submit</button></div>
</form></div></main></body></html>"""

FLASH = '<div class="flash flash-success"><div class="flash__content">Success</div></div>'

LOGIN = '''<!doctype html><html><head><title>Sign in • lichess.org</title></head><body><main class="auth auth-login"><div class="box box-pad"><h1 class="box__top">Sign in</h1>
<form class="form3" action="/login" method="post">
<div class="one-factor"><div class="form-group"><label class="form-label" for="form3-username">User name or email</label><input id="form3-username" name="username" class="form-control" required autocomplete="username"></div>
<div class="form-group"><label class="form-label" for="form3-password">Password</label><div class="password-wrapper"><input type="password" id="form3-password" name="password" class="form-control" required autocomplete="current-password"></div></div>
__ERR__<button type="submit" class="submit button">Sign in</button></div></form></div></main></body></html>'''
HOME = '<!doctype html><html><body><header><a href="/account/profile">Preferences</a> <form method="post" action="/logout"><button type="submit">Sign out</button></form></header><h1>lichess.org</h1></body></html>'

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send_html(self, body, cookie=None):
        self.send_response(200); self.send_header('Content-Type', 'text/html; charset=utf-8')
        if cookie: self.send_header('Set-Cookie', cookie)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        if self.path.startswith('/login'): return self.send_html(LOGIN.replace('__ERR__', ''))
        if self.path == '/' : return self.send_html(HOME)
        flash = 'flash=success' in (self.headers.get('Cookie') or '')
        self.send_html(page(FLASH if flash else ''), 'flash=; Max-Age=0; Path=/' if flash else None)
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        f = {k: v[0] for k, v in parse_qs(self.rfile.read(n).decode()).items()}
        if self.path.startswith('/logout'):
            self.send_response(303); self.send_header('Location', '/'); self.end_headers(); return
        if self.path.startswith('/login'):
            STATE.setdefault('logins', []).append(f.get('password'))
            if f.get('password') != STATE['pw']: return self.send_html(LOGIN.replace('__ERR__', '<p class="error">Invalid username or password</p>'))
            self.send_response(303); self.send_header('Location', '/'); self.end_headers(); return
        time.sleep(0.4)
        if f.get('oldPasswd') != STATE['pw'] or f.get('newPasswd1') != f.get('newPasswd2'):
            self.send_html(page(err='Incorrect password')); return
        STATE['pw'] = f['newPasswd1']
        self.send_response(303); self.send_header('Location', '/account/passwd')
        self.send_header('Set-Cookie', 'flash=success; Path=/'); self.send_header('Set-Cookie', 'lila2=newsession; Path=/'); self.end_headers()

results = []
def check(label, cond, detail=''):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label + ('' if cond else f'  -> {detail}'), flush=True)

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--host-resolver-rules=MAP lichess.test 127.0.0.1'], viewport={'width': 1400, 'height': 950})
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        pop = await ctx.new_page(); await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz'); await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000); await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)
        await pop.click('#addToggle'); await pop.fill('#fSite', 'lichess.test'); await pop.fill('#fUser', 'rkbench52649c'); await pop.fill('#fPass', STATE['pw']); await pop.click('#fSave'); await asyncio.sleep(1)
        if os.environ.get('WEIRD'):
            # A malformed imported entry elsewhere in the vault (loginHosts as text, not a list).
            await pop.evaluate("""async () => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
              const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
              v.accounts.unshift({ id: 'weird1', site: 'other.example', loginHosts: 'other2.example', username: 'z', secret: 'q', status: 'unknown' });
              await chrome.storage.local.set({ vault: await c.encryptJSON(key, v) }); }""")
        if os.environ.get('BIGVAULT'):
            # A vault the size of Alex's: 166+ imported accounts with notes, plus a long history.
            await pop.evaluate("""async () => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
              const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
              for (let i = 0; i < 400; i++) v.accounts.push({ ...c.newAccount('site' + i + '.example', 'user' + i + '@example.com', 'Imported-pw-' + i + '-xxxxxx'), notes: 'imported from Chrome '.repeat(10), status: 'unknown' });
              v.history = v.history || []; for (let i = 0; i < 600; i++) v.history.push({ id: 'h' + i, accountId: 'x', site: 'site' + i + '.example', when: new Date().toISOString(), action: 'rotated', oldMasked: 'ab••••yz', newMasked: 'cd••••wx', verified: false });
              await chrome.storage.local.set({ vault: await c.encryptJSON(key, v) }); }""")
        lookup = lambda: pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: 'lichess.test' }, (x) => r(x || {})))")
        # Let the service worker go idle like a real browser before the change (gitea lesson).
        url = f'http://lichess.test:{PORT}/account/passwd'

        async def typed_change(old, new, label, expect_saved):
            pg = await ctx.new_page(); await pg.goto(url)
            await asyncio.sleep(float(os.environ.get('IDLE', '4')))  # IDLE=40: let Chrome put the service worker to sleep
            await pg.click('#form3-oldPasswd'); await pg.keyboard.type(old, delay=4)
            await pg.click('#form3-newPasswd1'); await pg.keyboard.type(new, delay=4)
            await pg.click('#form3-newPasswd2'); await pg.keyboard.type(new, delay=4)
            await pg.click('button.submit')
            t0 = time.time(); saved_at = None
            while time.time() - t0 < 12:
                await asyncio.sleep(0.25)
                if (await lookup()).get('secret') == new: saved_at = time.time() - t0; break
            if expect_saved:
                print('    saved after', None if saved_at is None else round(saved_at, 1), 's')
                check(f'{label}: saved within 3 s of Submit (before Alex opens the popup)', saved_at is not None and saved_at < 3, saved_at)
            await asyncio.sleep(2)
            body = (await pg.inner_text('body'))[:400]
            lk = await lookup()
            print('   ', label, '| page:', 'Success' in body, 'Incorrect' in body, '| vault:', {k: lk.get(k) for k in ('secret', 'verify', 'prevSecret')})
            if expect_saved: check(f'{label}: site said Success -> vault holds new password', lk.get('secret') == new, lk.get('secret'))
            else: check(f'{label}: site said Incorrect -> vault unchanged', lk.get('secret') == old_expected, lk.get('secret'))
            await pg.close()

        async def filled_change(label):
            pg = await ctx.new_page(); await pg.goto(url)
            await asyncio.sleep(float(os.environ.get('IDLE', '4')))
            card = await pg.evaluate("() => { const h = document.getElementById('rekey-prompt'); return h && h.shadowRoot ? h.shadowRoot.textContent.replace(/\\s+/g,' ').slice(0,160) : 'NO CARD'; }")
            print('    card before:', card)
            await pg.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            await asyncio.sleep(1.5)
            cur = await pg.input_value('#form3-oldPasswd'); new = await pg.input_value('#form3-newPasswd1')
            print('    filled current ok:', cur == STATE['pw'], '| new len', len(new))
            await pg.click('button.submit')
            await asyncio.sleep(12)
            body = (await pg.inner_text('body'))[:300]; lk = await lookup()
            print('   ', label, '| page Success:', 'Success' in body, '| site pw == new:', STATE['pw'] == new, '| vault:', lk.get('secret') == new)
            check(f'{label}: Rekey card filled current + new, site said Success -> vault holds new password', lk.get('secret') == new and STATE['pw'] == new, lk.get('secret'))
            await pg.close()

        async def card_go(pg):
            for _ in range(20):
                ok = await pg.evaluate("() => { const h = document.getElementById('rekey-prompt'); if (!h || !h.shadowRoot || !h.shadowRoot.getElementById('go')) return false; h.shadowRoot.getElementById('go').click(); return true; }")
                if ok: return True
                await asyncio.sleep(0.5)
            return False

        async def real_flow(label, stay=18):
            # Alex's 2 Dec 2026 11:02-11:03 recording, step for step.
            pg = await ctx.new_page()
            await pg.goto(f'http://lichess.test:{PORT}/login'); await asyncio.sleep(2)
            STATE['logins'] = []
            await card_go(pg); await asyncio.sleep(4)                       # Fill & sign in
            check(f'{label}: first sign-in used the saved password', STATE['logins'][-1:] == [STATE['pw']], STATE['logins'])
            await asyncio.sleep(3); await pg.goto(f'http://lichess.test:{PORT}/account/profile'); await asyncio.sleep(2)
            await pg.goto(f'http://lichess.test:{PORT}/account/passwd'); await asyncio.sleep(3)
            await card_go(pg); await asyncio.sleep(3)                       # Fill current + new
            new = await pg.input_value('#form3-newPasswd1')
            await pg.click('button.submit')
            await asyncio.sleep(stay)
            lk = await lookup()
            check(f'{label}: site took the change', STATE['pw'] == new, STATE['pw'])
            check(f'{label}: vault holds the new password {stay}s after Submit', lk.get('secret') == new, (len(lk.get('secret') or ''), lk.get('verify')))
            await pg.goto(f'http://lichess.test:{PORT}/'); await asyncio.sleep(1)
            await pg.click('text=Sign out'); await asyncio.sleep(2)
            await pg.goto(f'http://lichess.test:{PORT}/login'); await asyncio.sleep(2)
            STATE['logins'] = []
            await card_go(pg); await asyncio.sleep(4)
            check(f'{label}: sign-in after the change sends the NEW password', STATE['logins'][-1:] == [new], (len((STATE['logins'] or [''])[-1] or ''), len(new)))
            await pg.close()

        if os.environ.get('CLOBBER'):
            # The popup was opened BEFORE the change (still loading / breach-scanning), and does
            # one save of its own after the change went through.
            pop2 = await ctx.new_page(); await pop2.goto(f'chrome-extension://{ext_id}/popup.html'); await asyncio.sleep(2)
            unlocked = await pop2.evaluate("() => !document.getElementById('app').classList.contains('hidden')")
            pg = await ctx.new_page(); await pg.goto(f'http://lichess.test:{PORT}/account/passwd'); await asyncio.sleep(3)
            await card_go(pg); await asyncio.sleep(2); new = await pg.input_value('#form3-newPasswd1')
            await pg.click('button.submit'); await asyncio.sleep(4)
            before = (await lookup()).get('secret') == new
            await pop2.click('#addToggle'); await pop2.fill('#fSite', 'other-site.test'); await pop2.fill('#fUser', 'x@example.test'); await pop2.fill('#fPass', 'Other-pw-123!'); await pop2.click('#fSave'); await asyncio.sleep(2)
            after = (await lookup()).get('secret') == new
            print('    popup unlocked:', unlocked, '| saved before popup save:', before, '| still saved after popup save:', after)
            check('CLOBBER: change saved', before, '')
            check('CLOBBER: a popup opened before the change does not undo it', after, '')
            await ctx.close(); srv.shutdown()
            bad = [l for l, c in results if not c]
            print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
            sys.exit(1 if bad else 0)

        if os.environ.get('REAL'):
            await real_flow('REAL FLOW')
            await real_flow('REAL FLOW again')
            await ctx.close(); srv.shutdown()
            bad = [l for l, c in results if not c]
            print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
            sys.exit(1 if bad else 0)

        old_expected = STATE['pw']
        await typed_change('Wrong-current-xx', 'Never-saved-pw-22!', 'WRONG', False)
        await typed_change(STATE['pw'], 'Typed-new-lichess-33!', 'TYPED', True)
        await filled_change('FILLED')
        await filled_change('FILLED again (second change)')
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [l for l, c in results if not c]
    print('\n' + ('ALL E2E CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)
asyncio.run(main())
