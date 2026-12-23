"""End-to-end, real Chromium + real extension: CARD MUST STAY UP, ALL LOGIN TYPES (backlog, Alex 2026-12-01,
after chess.com's card flashed and vanished). For every login container/flow variant:
  - the Rekey fill card appears, is still up 3 s later, and is on top (not covered by the page);
  - "Fill only" fills the VISIBLE password box (and the page's own model sees it), never a hidden decoy box;
  - on a site that is NOT saved, typing a login and submitting brings up "Save this login", still up 3 s later.
Two-step and hidden-mirror (chess.com) variants live in test-e2e-two-step-login.py.

    REKEY_EXT=rekey-chrome-store python3 test-e2e-card-stays-up.py
"""
import sys
sys.dont_write_bytecode = True
import asyncio, os, threading, tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.async_api import async_playwright

EXT = os.environ.get('REKEY_EXT') or os.path.dirname(os.path.abspath(__file__))
PORT = 8902
PW = 'Stay-up-pw-4821'
EMAIL = 'alex@example.test'

# Every page keeps a hidden decoy password box that must stay EMPTY, and records what its own
# "model" saw (input events) in window.__model, like React/Vue state would.
DECOY = '<div style="display:none"><input type="password" id="decoy" name="decoy"></div>'
MODEL = """<script>window.__model = {}; document.addEventListener('input', (e) => {
  const t = e.composedPath()[0]; if (t && t.type === 'password' || t && t.id === 'pw') window.__model.pw = t.value; }, true);</script>"""

def page(body, title='Log in'):
    return f'<!doctype html><html><head><title>{title}</title></head><body>{DECOY}{body}{MODEL}</body></html>'

FORM = ('<form id="f" action="/done" method="get"><input type="email" id="email" autocomplete="username" placeholder="Email">'
        '<input type="password" id="pw" autocomplete="current-password" placeholder="Password">'
        '<button type="submit" id="go">Log in</button></form>')

PAGES = {
  '/plain': page(FORM),
  '/shadow': page('<div id="host"></div><script>const r = host.attachShadow({mode:"open"}); r.innerHTML = `' + FORM + '`;'
                  'window.__root = r;'
                  # A framework mounted inside the shadow root listens there (React/Lit do), not on document.
                  'r.addEventListener("input", (e) => { if (e.target.id === "pw") window.__model.pw = e.target.value; });</script>'),
  '/iframe': page('<iframe id="fr" src="/plain-inner" style="width:520px;height:420px;border:0"></iframe>'),
  '/plain-inner': '<!doctype html><html><body>' + FORM + MODEL + '</body></html>',
  '/modal': page('<button id="open" onclick="dlg.showModal()">Log in</button><dialog id="dlg">' + FORM + '</dialog>'
                 '<script>setTimeout(() => dlg.showModal(), 300);</script>'),
  '/late': page('<main id="app"><p>Loading...</p></main><script>setTimeout(() => { app.innerHTML = `' + FORM + '`; }, 3500);</script>'),
  '/toggle': page(FORM.replace('</form>', '<button type="button" id="show" onclick="pw.type = pw.type === \'password\' ? \'text\' : \'password\'">Show</button></form>')),
  '/devise': page('<form class="new_user" id="new_user" action="/done" accept-charset="UTF-8" method="get">'
                  '<input type="hidden" name="authenticity_token" value="abc123">'
                  '<div class="field"><label for="user_email">Email</label><input autofocus="autofocus" autocomplete="email" type="email" value="" name="user[email]" id="user_email"></div>'
                  '<div class="field"><label for="user_password">Password</label><input autocomplete="current-password" type="password" name="user[password]" id="user_password"></div>'
                  '<div class="field"><input name="user[remember_me]" type="hidden" value="0"><input type="checkbox" value="1" name="user[remember_me]" id="user_remember_me"><label for="user_remember_me">Remember me</label></div>'
                  '<div class="actions"><input type="submit" name="commit" value="Log in" data-disable-with="Log in"></div></form>'),
  '/pwless': page('<form id="f" action="/done" method="get"><input type="email" id="email" autocomplete="username" placeholder="Email">'
                  '<div id="w"></div><button type="button" id="magic">Email me a sign-in link</button>'
                  '<a href="#" id="usepw">Use password instead</a></form>'
                  '<script>usepw.onclick = (e) => { e.preventDefault(); w.innerHTML = \'<input type="password" id="pw" autocomplete="current-password" placeholder="Password">\';'
                  ' magic.textContent = "Log in"; magic.type = "submit"; usepw.remove(); };</script>'),
}
PW_SEL = {'/devise': '#user_password'}

CHANGE_ROWS = ('<div class="rows"><label for="cur"><span>Current password</span></label><input type="password" class="c">'
               '<label for="new"><span>New password</span></label><input type="password" class="n">'
               '<label for="rep"><span>Retype password</span></label><input type="password" class="r"></div>'
               '<button type="button" id="save">Save</button>')
PAGES.update({
  '/clogin': page('<form action="/settings" method="get"><input type="email" name="u" autocomplete="username">'
                  '<input type="password" name="p" autocomplete="current-password"><button type="submit">Log in</button></form>'),
  '/settings': page('<h1>Account settings</h1><div data-setting><span>Change Password</span>' + CHANGE_ROWS + '</div>', 'Settings'),
  '/cshadow': page('<h1>Settings</h1><div id="host"></div><script>const r = host.attachShadow({mode:"open"}); r.innerHTML = `<span>Change Password</span>' + CHANGE_ROWS + '`; window.__root = r;</script>', 'Settings'),
  '/ciframe': page('<h1>Settings</h1><iframe src="/settings" style="width:560px;height:480px;border:0"></iframe>', 'Settings'),
})


class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = PAGES.get(self.path.split('?')[0], '<!doctype html><p>home</p>')
        self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body.encode())

results = []
def check(label, cond, detail=''):
    results.append((label, bool(cond))); print(('PASS ' if cond else 'FAIL ') + label + ('' if cond else f'  -> {detail}'), flush=True)

def frames(page):
    return [page.main_frame] + [f for f in page.frames if f != page.main_frame]

CARD_JS = """() => { const h = document.getElementById('rekey-prompt');
  if (!h || !h.shadowRoot) return null;
  const c = h.shadowRoot.querySelector('.card') || h.shadowRoot.firstElementChild;
  let onTop = false;
  try { const r = (c || h).getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(20, r.height / 2));
        onTop = e === h || (e && h.contains(e)); } catch (_) {}
  return { text: h.shadowRoot.textContent.replace(/\\s+/g, ' '), onTop }; }"""

async def card(page):
    for f in frames(page):
        try:
            r = await f.evaluate(CARD_JS)
            if r and r['text'].strip(): return r, f
        except Exception: pass
    return {'text': '', 'onTop': False}, None

async def wait_card(page, needle, secs=10):
    for _ in range(secs * 4):
        r, f = await card(page)
        if needle in r['text']: return r, f
        await asyncio.sleep(0.25)
    return await card(page)

async def form_frame(page):
    return next((f for f in frames(page) if f != page.main_frame), page.main_frame) if page.url.endswith('/iframe') else page.main_frame

PW_JS = """(sel) => { const root = window.__root || document; const p = root.querySelector(sel);
  return { v: p ? p.value : null, decoy: document.getElementById('decoy') ? document.getElementById('decoy').value : '', model: (window.__model || {}).pw || null }; }"""

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, viewport={'width': 1200, 'height': 850}, args=[
            '--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}',
            '--host-resolver-rules=MAP saved.test 127.0.0.1, MAP unsaved.test 127.0.0.1, MAP change.test 127.0.0.1'])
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
        await pop.fill('#fSite', 'saved.test'); await pop.fill('#fUser', EMAIL); await pop.fill('#fPass', PW)
        await pop.click('#fSave'); await asyncio.sleep(1)
        page = await ctx.new_page()

        variants = [('/plain', 'plain form'), ('/shadow', 'shadow DOM'), ('/iframe', 'same-origin iframe'),
                    ('/modal', 'modal <dialog>'), ('/late', 'late SPA mount (3.5 s)'), ('/toggle', 'show-password toggle'),
                    ('/devise', 'Rails/Devise'), ('/pwless', 'passwordless-first')]
        for path, name in variants:
            await page.goto(f'http://saved.test:{PORT}{path}')
            # Human timing (1 Dec 2026 rule): nothing is pressed in the first seconds.
            if path == '/pwless':
                await asyncio.sleep(1.5)
                r, _ = await card(page)
                check(f'{name}: no fill card before a password box exists', 'Fill only' not in r['text'], r['text'][-160:])
                await page.click('#usepw')
            r, fr = await wait_card(page, 'Fill only', 10)
            check(f'{name}: fill card appears', 'Fill only' in r['text'], r['text'][-160:])
            if 'Fill only' not in r['text']: continue
            if path == '/toggle':
                await page.click('#show')   # box is now type=text
            await asyncio.sleep(3)
            r, fr = await card(page)
            check(f'{name}: fill card still up 3 s later', 'Fill only' in r['text'], r['text'][-160:])
            check(f'{name}: card is on top (not covered by the page)', r['onTop'], r)
            if 'Fill only' not in r['text']: continue
            await fr.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go2').click()")
            await asyncio.sleep(0.6)
            ff = await form_frame(page)
            v = await ff.evaluate(PW_JS, PW_SEL.get(path, '#pw'))
            check(f'{name}: the visible password box holds the saved password', v['v'] == PW, v)
            check(f'{name}: the page\'s own model saw the password', v['model'] == PW, v)
            top = await page.evaluate(PW_JS, '#nothing')
            check(f'{name}: the hidden decoy box stays empty', not top['decoy'] and not v['decoy'], (top, v))

        # Unsaved site: "Save this login" shows on the sign-in page and must stay up, also while you type.
        for path, name in (('/plain', 'plain form'), ('/shadow', 'shadow DOM'), ('/iframe', 'same-origin iframe'), ('/devise', 'Rails/Devise')):
            await page.goto(f'http://unsaved.test:{PORT}{path}')
            r, _ = await wait_card(page, 'Save this login', 8)
            check(f'unsaved {name}: save card appears', 'Save this login' in r['text'], r['text'][-160:])
            ff = await form_frame(page)
            sel_p = PW_SEL.get(path, '#pw')
            try:
                await ff.evaluate("""(sel) => { const root = window.__root || document; const p = root.querySelector(sel); p.focus(); }""", sel_p)
                await page.keyboard.type('Typed-77!', delay=40)
            except Exception as e: print('type failed', e)
            await asyncio.sleep(3)
            r, _ = await card(page)
            check(f'unsaved {name}: save card still up 3 s later (after typing)', 'Save this login' in r['text'], r['text'][-160:])
            check(f'unsaved {name}: save card is on top', r['onTop'], r)

        # CHANGE-password layouts (formless, labels pointing at ids that do not exist), incl. a settings page
        # reached right after a Rekey "Fill & sign in": change card appears, stays up, the password that just
        # worked is NOT called rejected, and the vault still offers it.
        await pop.bring_to_front()
        await pop.click('#addToggle')
        await pop.fill('#fSite', 'change.test'); await pop.fill('#fUser', EMAIL); await pop.fill('#fPass', PW)
        await pop.click('#fSave'); await asyncio.sleep(1)
        await page.bring_to_front()
        lookup = lambda: pop.evaluate("() => new Promise((r) => chrome.runtime.sendMessage({ type: 'rekey_lookup', host: 'change.test' }, (x) => r(x || {})))")
        await page.goto(f'http://change.test:{PORT}/clogin')
        r, fr = await wait_card(page, 'Fill & sign in', 10)
        check('change: sign-in card on the login page', 'Fill & sign in' in r['text'], r['text'][-160:])
        if 'Fill & sign in' in r['text']:
            await asyncio.sleep(5)   # human timing
            await fr.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
            try: await page.wait_for_url('**/settings*', timeout=8000)
            except Exception: pass
            check('change: Fill & sign in landed on the settings page', '/settings' in page.url, page.url)
        variants = [('/settings', 'settings page right after a Rekey sign-in', True), ('/cshadow', 'shadow DOM change form', False),
                    ('/ciframe', 'iframe change form', False), ('/settings', 'formless change form, fresh visit', False)]
        for path, name, landed in variants:
            if not landed: await page.goto(f'http://change.test:{PORT}{path}')
            r, fr = await wait_card(page, 'Change your password?', 10)
            check(f'change {name}: "Change your password?" card appears', 'Change your password?' in r['text'], r['text'][-160:])
            check(f'change {name}: password that just worked is NOT called rejected', 'rejected' not in r['text'], r['text'][-160:])
            await asyncio.sleep(3)
            r, fr = await card(page)
            check(f'change {name}: card still up 3 s later', 'Change your password?' in r['text'], r['text'][-160:])
            check(f'change {name}: card is on top', r['onTop'], r)
            lk = await lookup()
            check(f'change {name}: vault still offers the saved password (not marked suspect)', lk.get('found') and not lk.get('suspect'), {k: lk.get(k) for k in ('found', 'suspect')})
        await ctx.close()
    srv.shutdown()
    ok = sum(1 for _, c in results if c)
    print(f'\n{"ALL E2E CHECKS PASSED" if ok == len(results) else "E2E FAILURES"} ({ok}/{len(results)})')
    sys.exit(0 if ok == len(results) else 1)

asyncio.run(main())
