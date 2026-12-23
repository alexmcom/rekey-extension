"""Change-password matrix (0.1.35, Alex 2 Dec 2026: "run multiple rounds with other websites, different scenarios").

Every scenario is its own site (<id>.test). Each one is modelled on how a real class of site answers a
password change. For each scenario the test checks, on the real built extension:
  ACCEPT scenarios: the vault holds the new password, and how many seconds after Save it got there.
  REJECT scenarios: the vault still holds the old password, while the page is open AND after the tab closes.
Fill modes: TYPED (user types all boxes), CARD (Rekey's card fills current + new).
SLEEP=1 stops Rekey's service worker right before Save (what Chrome does after ~30 s idle).

    python3 test-e2e-change-matrix.py <built extension dir>   [env: SLEEP=1, ONLY=id1,id2, MODES=typed,card]
"""
import sys, asyncio, threading, tempfile, shutil, os, time, json
sys.dont_write_bytecode = True
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
EXT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'rekey-chrome-store')
PORT = int(os.environ.get('PORT', '8941'))
SLEEP = bool(os.environ.get('SLEEP'))

EN = ('Current password', 'New password', 'Confirm new password')
FR = ('Mot de passe actuel', 'Nouveau mot de passe', 'Confirmer le nouveau mot de passe')
ES = ('Contraseña actual', 'Nueva contraseña', 'Confirmar nueva contraseña')
DE = ('Aktuelles Passwort', 'Neues Passwort', 'Neues Passwort bestätigen')

# id: dict(kind=post|fetch, ok=True/False, labels, ...). Comment = the real site class it stands for.
S = {}
def sc(i, **k): k.setdefault('labels', EN); k.setdefault('ok', True); S[i] = k
# ---- full-page POST (server-rendered) ----
sc('lichess',     kind='post', after='same', flash='<div class="flash flash-success"><div class="flash__content">Success</div></div>')   # lichess.org
sc('postchanged', kind='post', after='same', flash='<div class="alert alert-success">Your password has been changed.</div>')            # Rails/Devise, Django
sc('postprofile', kind='post', after='profile', flash='<p class="notice">Password updated.</p>')                                     # Discourse-ish, redirect to profile
sc('postaway',    kind='post', after='profile', flash='')                                                                              # Hacker News: front page, no message
sc('postlogin',   kind='post', after='login', flash='<p>Please sign in again.</p>')                                                    # kills session, back to sign-in (Microsoft, banks)
sc('postsilent',  kind='post', after='same', flash='')                                                                                 # same empty form, no message at all
sc('postslow',    kind='post', after='same', delay=4, flash='<div class="flash flash-success">Saved</div>')                            # slow server
sc('postnocur',   kind='post', after='same', nocur=True, flash='<div class="flash-success">Success</div>')                             # logged-in "set new password", no current box (Wikipedia)
sc('postfr',      kind='post', after='same', labels=FR, flash='<div class="alert alert-success">Votre mot de passe a été modifié.</div>')
sc('postde',      kind='post', after='same', labels=DE, flash='<div class="alert alert-success">Ihr Passwort wurde geändert.</div>')
sc('postplace',   kind='post', after='same', placeholders=True, flash='<div class="flash-success">Password changed</div>')           # no labels, placeholders only
sc('postiframe',  kind='post', after='same', iframe=True, flash='<div class="flash flash-success">Success</div>')                       # account settings inside an iframe
sc('dangerzone',  kind='post', after='same', danger=True, flash='<div class="ui positive message flash-success"><p>Your password has been updated.</p></div>')  # gitea/GitHub: red delete section on the page
sc('dangerquiet', kind='post', after='same', danger=True, flash='')                                                                      # same, success with no message
# ---- fetch / SPA (React, Vue) ----
sc('toast',       kind='fetch', effect='toast', msg='Saved!')                     # generic toast that vanishes after 1.5 s
sc('inline',      kind='fetch', effect='inline', msg='Password updated successfully')
sc('silent',      kind='fetch', effect='none')                                     # nothing on screen, boxes stay filled
sc('clear',       kind='fetch', effect='clear')                                    # boxes emptied, no message
sc('modal',       kind='fetch', effect='modal', msg='Password changed')            # Shopify: modal closes, then toast
sc('spanav',      kind='fetch', effect='spanav')                                   # pushState to another view, form removed
sc('remount',     kind='fetch', effect='remount', msg='Saved')                     # React re-renders the form, new empty inputs
sc('code',        kind='fetch', effect='code', msg='Your password has been changed')  # Ticketmaster: email code after Save
sc('enterkey',    kind='fetch', effect='inline', msg='Password changed', enter=True)  # user presses Enter, no click
sc('divbtn',      kind='fetch', effect='toast', msg='Saved', save='div')         # Save is a <div role=button>
sc('linkbtn',     kind='fetch', effect='inline', msg='Password changed', save='a')  # Save is an <a>
sc('shadow',      kind='fetch', effect='inline', msg='Password changed', shadow=True)  # web component (shadow DOM)
sc('noconfirm',   kind='fetch', effect='toast', msg='Saved', noconfirm=True)    # current + new, no retype box
sc('fetches',     kind='fetch', effect='inline', labels=ES, msg='Contraseña actualizada')
sc('slowfetch',   kind='fetch', effect='toast', msg='Saved', delay=5)          # API takes 5 s
# ---- rejections ----
sc('r_lichess',   kind='post', ok=False, after='same', err='<p class="error">Incorrect password</p>')
sc('r_postcur',   kind='post', ok=False, after='same', err='<div class="alert alert-danger">Current password is incorrect.</div>')
sc('r_postweak',  kind='post', ok=False, after='same', err='<p class="error">Password is too weak</p>')
sc('r_postgen',   kind='post', ok=False, after='same', err='<div class="flash flash-error">Error</div>')
sc('r_danger',    kind='post', ok=False, after='same', danger=True, err='<div class="ui negative message flash-error"><p>Current password is not correct.</p></div>')
sc('r_postfr',    kind='post', ok=False, after='same', labels=FR, err='<p class="error">Mot de passe actuel incorrect</p>')
sc('r_inline',    kind='fetch', ok=False, effect='inline', msg='The password you entered is incorrect.', err=True)
sc('r_toast',     kind='fetch', ok=False, effect='toast', msg='Wrong password', err=True)      # red toast that VANISHES after 1.5 s
sc('r_generic',   kind='fetch', ok=False, effect='toast', msg='Something went wrong. Please try again.', err=True)
sc('r_reuse',     kind='fetch', ok=False, effect='inline', msg='Your new password cannot be the same as a previously used password.', err=True)

def fields_html(c, ids=('cur', 'new', 'conf')):
    lab = c['labels']; out = []
    rows = [] if c.get('nocur') else [(ids[0], lab[0], 'current-password')]
    rows.append((ids[1], lab[1], 'new-password'))
    if not c.get('noconfirm'): rows.append((ids[2], lab[2], 'new-password'))
    for i, l, ac in rows:
        if c.get('placeholders'): out.append(f'<div><input type="password" id="{i}" name="{i}" placeholder="{l}" autocomplete="{ac}"></div>')
        else: out.append(f'<div class="field"><label for="{i}">{l}</label><input type="password" id="{i}" name="{i}" autocomplete="{ac}"></div>')
    return '\n'.join(out)

def save_html(c):
    s = c.get('save', 'button')
    if s == 'div': return '<div id="save" role="button" tabindex="0" class="btn">Update password</div>'
    if s == 'a': return '<a id="save" href="#" class="btn">Save changes</a>'
    return '<button id="save" type="%s" class="btn">Save</button>' % ('submit' if c['kind'] == 'post' else 'button')

FETCH_JS = r"""
<script>
const C = __CFG__;
function root() { return C.shadow ? document.getElementById('host').shadowRoot : document; }
function val(id) { const e = root().getElementById(id); return e ? e.value : undefined; }
function show(html, ms) { const m = document.getElementById('msg'); m.innerHTML = html; if (ms) setTimeout(() => { m.innerHTML = ''; }, ms); }
async function doSave(ev) {
  if (ev) ev.preventDefault();
  const body = { cur: val('cur'), new: val('new'), conf: val('conf') };
  const r = await fetch('/api/change', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) {
    if (C.effect === 'toast') show('<div class="toast toast-error" role="alert" style="color:#b00">' + C.msg + '</div>', 1500);
    else show('<p class="error" role="alert" style="color:#b00">' + C.msg + '</p>');
    return;
  }
  if (j.code) { show('<div id="codebox"><label for="code">Enter the code we emailed you</label><input id="code" inputmode="numeric"><button id="verify" type="button">Verify</button></div>');
    document.getElementById('verify').onclick = async () => { const r2 = await fetch('/api/code', { method: 'POST', body: document.getElementById('code').value }); const j2 = await r2.json(); if (j2.ok) show('<p class="success">' + C.msg + '</p>'); };
    return; }
  const form = root().getElementById('pwform');
  if (C.effect === 'toast') show('<div class="toast">' + C.msg + '</div>', 1500);
  else if (C.effect === 'inline') show('<p class="success">' + C.msg + '</p>');
  else if (C.effect === 'clear') { for (const id of ['cur','new','conf']) { const e = root().getElementById(id); if (e) e.value = ''; } }
  else if (C.effect === 'modal') { document.getElementById('modal').remove(); setTimeout(() => show('<div class="toast">' + C.msg + '</div>', 3000), 1000); }
  else if (C.effect === 'spanav') { history.pushState({}, '', '/settings/profile'); form.parentElement.innerHTML = '<h2>Profile</h2><p>Display name: Alex</p>'; }
  else if (C.effect === 'remount') { const h = form.outerHTML; form.outerHTML = h; show('<div class="toast">' + C.msg + '</div>', 1500); bind(); }
}
function bind() {
  const s = root().getElementById('save'); if (s) s.onclick = doSave;
  const f = root().getElementById('pwform'); if (f) f.onsubmit = doSave;
  if (C.enter) for (const id of ['cur','new','conf']) { const e = root().getElementById(id); if (e) e.onkeydown = (ev) => { if (ev.key === 'Enter') doSave(ev); }; }
}
if (C.shadow) { const h = document.getElementById('host'); const sr = h.attachShadow({ mode: 'open' }); sr.innerHTML = document.getElementById('tpl').innerHTML; }
bind();
</script>"""

def page(cid, extra=''):
    c = S[cid]
    title = '<h1>Change password</h1>'
    if c['kind'] == 'post':
        form = f'<form id="pwform" method="post" action="/settings/password">{fields_html(c)}{extra}{save_html(c)}</form>'
        body = form
        if c.get('iframe') and not extra.startswith('<!--frame-->'):
            return f'<!doctype html><html><body><h1>Account</h1><iframe id="f" src="/frame/password" style="width:900px;height:600px"></iframe></body></html>'
    else:
        inner = f'<div id="pwform" class="card">{fields_html(c)}{save_html(c)}</div>'
        if c.get('enter'): inner = f'<form id="pwform">{fields_html(c)}</form>'
        if c.get('shadow'): body = f'<template id="tpl">{inner}</template><div id="host"></div>'
        elif c.get('effect') == 'modal': body = f'<div id="modal" class="modal" role="dialog">{inner}</div>'
        else: body = f'<div id="app">{inner}</div>'
        body += FETCH_JS.replace('__CFG__', json.dumps(c))
    danger = ('<h4 class="ui top attached error header">Delete Your Account</h4><div class="ui attached error segment"><div class="ui red message"><p>This operation will permanently delete your user account. It CANNOT be undone.</p></div>'
              '<form method="post" action="/settings/delete"><label for="delpw">Password</label><input id="delpw" name="password" type="password" autocomplete="off"><button type="submit" class="ui red button">Confirm Deletion</button></form></div>') if c.get('danger') else ''
    return f'<!doctype html><html><head><title>Settings</title></head><body><nav>Home Settings Log out</nav>{title}<div id="msg"></div>{body}{danger}</body></html>'

LOGIN = '<!doctype html><html><body><h1>Sign in</h1><form method="post" action="/login"><label for="u">Email</label><input id="u" name="u" type="email" autocomplete="username"><label for="p">Password</label><input id="p" name="p" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>__MSG__</body></html>'
PROFILE = '<!doctype html><html><body><h1>Your profile</h1>__MSG__<p>Alex</p></body></html>'

STATE = {}   # cid -> {'pw': current site password, 'pending': new pw awaiting code}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def cid(self): return (self.headers.get('Host') or '').split('.')[0]
    def out(self, body, ctype='text/html; charset=utf-8', code=200, headers=()):
        self.send_response(code); self.send_header('Content-Type', ctype)
        for k, v in headers: self.send_header(k, v)
        self.end_headers(); self.wfile.write(body.encode())
    def do_GET(self):
        cid = self.cid(); c = S.get(cid); p = urlparse(self.path).path
        if not c: return self.out('no scenario', code=404)
        flash = 'flash=1' in (self.headers.get('Cookie') or '')
        clear = [('Set-Cookie', 'flash=; Max-Age=0; Path=/')] if flash else []
        if p.startswith('/login'): return self.out(LOGIN.replace('__MSG__', c.get('flash', '') if flash else ''), headers=clear)
        if p.startswith('/profile'): return self.out(PROFILE.replace('__MSG__', c.get('flash', '') if flash else ''), headers=clear)
        if p.startswith('/frame'): return self.out(page(cid, '<!--frame-->').replace('<h1>Change password</h1>', '<h1>Change password</h1>' + (c.get('flash', '') if flash else '')), headers=clear)
        html = page(cid)
        if flash and c['kind'] == 'post' and not c.get('iframe'): html = html.replace('<div id="msg"></div>', '<div id="msg">' + c.get('flash', '') + '</div>')
        self.out(html, headers=clear)
    def do_POST(self):
        cid = self.cid(); c = S.get(cid); p = urlparse(self.path).path
        n = int(self.headers.get('Content-Length') or 0); raw = self.rfile.read(n).decode()
        st = STATE.setdefault(cid, {})
        if p == '/login':
            st['login'] = {k: v[0] for k, v in parse_qs(raw).items()}.get('p', '')
            return self.out(PROFILE.replace('__MSG__', '<p>Signed in</p>'))
        if p == '/api/code':
            if c.get('delay'): time.sleep(c['delay'])
            if raw.strip() == '123456' and st.get('pending'): st['pw'] = st.pop('pending'); return self.out('{"ok":true}', 'application/json')
            return self.out('{"ok":false}', 'application/json')
        if p == '/api/change':
            f = json.loads(raw or '{}')
            if c.get('delay'): time.sleep(c['delay'])
            good = c['ok'] and (c.get('nocur') or f.get('cur') == st.get('pw')) and (c.get('noconfirm') or f.get('new') == f.get('conf'))
            if not good: return self.out('{"ok":false}', 'application/json')
            if c.get('effect') == 'code': st['pending'] = f['new']; return self.out('{"ok":true,"code":true}', 'application/json')
            st['pw'] = f['new']; return self.out('{"ok":true}', 'application/json')
        # classic POST
        f = {k: v[0] for k, v in parse_qs(raw).items()}
        time.sleep(c.get('delay', 0.3))
        good = c['ok'] and (c.get('nocur') or f.get('cur') == st.get('pw')) and (c.get('noconfirm') or f.get('new') == f.get('conf'))
        back = '/frame/password' if p.startswith('/frame') or c.get('iframe') else '/settings/password'
        if not good:
            html = page(cid, '<!--frame-->' if c.get('iframe') else '').replace('<div id="msg"></div>', '<div id="msg">' + (c.get('err') or '') + '</div>')
            html = html.replace('<h1>Change password</h1>', '<h1>Change password</h1>' + ('' if not c.get('iframe') else (c.get('err') or '')))
            return self.out(html)
        st['pw'] = f['new']
        loc = {'same': back, 'profile': '/profile', 'login': '/login'}[c['after']]
        self.send_response(303); self.send_header('Location', loc); self.send_header('Set-Cookie', 'flash=1; Path=/'); self.end_headers()

results = []   # (scenario, mode, check, ok, detail)
def check(cid, mode, label, cond, detail=''):
    results.append((cid, mode, label, bool(cond), detail))
    print(('PASS ' if cond else 'FAIL ') + f'[{cid}/{mode}] {label}' + ('' if cond else f'  -> {detail}'), flush=True)

VAULT_JS = """async () => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
  const key = await c.importKeyB64(sk); const blob = (await chrome.storage.local.get('vault')).vault; return [c, key, await c.decryptJSON(key, blob)]; }"""

async def behaviours(ctx, pop, seed, accts, vault_pw, fill_and_save, sleep_worker):
    """User-behaviour scenarios on top of representative site patterns."""
    U = 'alex@example.test'
    async def wait_for(site, new, limit=12, user=U):
        t0 = time.time()
        while time.time() - t0 < limit:
            if await vault_pw(site, user) == new: return round(time.time() - t0, 1)
            await asyncio.sleep(0.25)
        return None
    async def open_settings(site):
        pg = await ctx.new_page(); await pg.goto(f'http://{site}:{PORT}/settings/password'); await asyncio.sleep(3); return pg
    base = ['lichess', 'postsilent', 'toast', 'silent', 'inline', 'spanav', 'postlogin', 'code']
    n = 0
    behs = os.environ.get('BEHS', 'leave1s,close1s,twice,double,signin,twoacct,popupflow,dupwww,dupnouser').split(',')
    if os.environ.get('BASE'): base = os.environ['BASE'].split(',')
    for beh in behs:
        for cid in base:
            if beh == 'twice' and S[cid].get('after') == 'login': continue
            if beh == 'double' and S[cid].get('effect') == 'code': continue
            n += 1; bid = f'b{n}'
            S[bid] = dict(S[cid]); site = f'{bid}.test'; old = f'Old-{bid}-pw-1A!'; new = f'New-{bid}-pw-2B!x'
            STATE[bid] = {'pw': old}
            entries = [(site, U, old)] + ([(site, 'bob@example.test', 'Bob-keeps-this-9Z!')] if beh == 'twoacct' else [])
            # Duplicates the way a Chrome/1Password CSV import leaves them. Listed FIRST so the
            # sign-in lookup meets the duplicate before the entry the change form matched.
            if beh == 'dupwww': entries = [('www.' + site, U, old)] + entries
            if beh == 'dupnouser': entries = [(site, '', old)] + entries
            await seed(entries)
            if beh == 'popupflow':
                # Popup > Change password > "Open site + copy a new password": Rekey stashes the
                # generated password, the user pastes it on the site's form.
                new = await pop.evaluate("""async (site) => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
                  const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
                  const a = v.accounts.find((x) => x.site === site); const pw = c.genPassword(20);
                  await chrome.storage.session.set({ pendingManual: await c.encryptJSON(key, { accountId: a.id, site: a.site, newPw: pw, ts: Date.now() }) });
                  return pw; }""", site)
            label = f'{beh} on {cid}'
            pg = await open_settings(site)
            got, why = await fill_and_save(pg, S[bid], 'typed', old, new)
            if beh == 'double':
                try: await pg.locator('#save').click(timeout=1500)
                except Exception: pass
            if beh == 'leave1s':
                await asyncio.sleep(1); await pg.goto('about:blank')
                at = await wait_for(site, new); check(bid, 'typed', f'{label}: left the site 1 s after Save -> saved (after {at}s)', at is not None, await accts(site))
            elif beh == 'close1s':
                await asyncio.sleep(1); await pg.close(); pg = None
                at = await wait_for(site, new); check(bid, 'typed', f'{label}: closed the tab 1 s after Save -> saved (after {at}s)', at is not None, await accts(site))
            elif beh == 'twice':
                at = await wait_for(site, new); check(bid, 'typed', f'{label}: first change saved (after {at}s)', at is not None, await accts(site))
                await asyncio.sleep(2)
                if pg.url.split('/')[-1] != 'password' or S[bid]['kind'] == 'fetch' and S[bid].get('effect') == 'spanav':
                    await pg.goto(f'http://{site}:{PORT}/settings/password')
                await asyncio.sleep(3)
                new2 = f'Second-{bid}-pw-3C!y'
                for fid in ('cur', 'new', 'conf'):
                    loc = pg.locator(f'#{fid}')
                    if await loc.count(): await loc.fill('')
                got2, _ = await fill_and_save(pg, S[bid], 'typed', new, new2)
                at2 = await wait_for(site, new2); check(bid, 'typed', f'{label}: SECOND change saved (after {at2}s)', at2 is not None and STATE[bid]['pw'] == new2, (STATE[bid]['pw'], await accts(site)))
            elif beh == 'double':
                at = await wait_for(site, new); a = [x for x in await accts(site) if x['u'] == U]
                check(bid, 'typed', f'{label}: Save clicked twice -> saved once, old kept as previous (after {at}s)', at is not None and a and a[0]['prev'] == old, a)
            elif beh == 'signin':
                at = await wait_for(site, new); check(bid, 'typed', f'{label}: saved (after {at}s)', at is not None, await accts(site))
                lp = await ctx.new_page(); await lp.goto(f'http://{site}:{PORT}/login'); await asyncio.sleep(3)
                STATE[bid].pop('login', None)
                try:
                    await lp.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
                    await asyncio.sleep(1.5)
                    filled = STATE[bid].get('login')
                    if filled is None: filled = await lp.input_value('#p', timeout=3000)
                except Exception as e: filled = 'no card: ' + str(e)[:60]
                check(bid, 'typed', f'{label}: next sign-in, Rekey fills the NEW password', filled == new, filled)
                await lp.close()
            elif beh in ('popupflow', 'dupwww', 'dupnouser'):
                at = await wait_for(site, new)
                check(bid, 'typed', f'{label}: saved (after {at}s)', at is not None, await accts(site))
                await asyncio.sleep(2)
                lp = await ctx.new_page(); await lp.goto(f'http://{site}:{PORT}/login'); await asyncio.sleep(3)
                STATE[bid].pop('login', None)
                try:
                    await lp.evaluate("() => document.getElementById('rekey-prompt').shadowRoot.getElementById('go').click()")
                    await asyncio.sleep(1.5)
                    filled = STATE[bid].get('login')
                    if filled is None: filled = await lp.input_value('#p', timeout=3000)
                except Exception as e: filled = 'no card: ' + str(e)[:60]
                allv = await accts(site) + await accts('www.' + site)
                check(bid, 'typed', f'{label}: log out + sign in -> Rekey fills the NEW password', filled == new, (filled, allv))
                await lp.close()
            elif beh == 'twoacct':
                at = await wait_for(site, new); bob = await vault_pw(site, 'bob@example.test')
                check(bid, 'typed', f'{label}: two accounts on the site -> the right one changed (after {at}s), other untouched', at is not None and bob == 'Bob-keeps-this-9Z!', await accts(site))
            if pg: await pg.close()

async def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
    udd = tempfile.mkdtemp()
    only = set(filter(None, os.environ.get('ONLY', '').split(',')))
    modes = os.environ.get('MODES', 'typed,card').split(',')
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(udd, headless=False, args=['--headless=new', f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--host-resolver-rules=MAP *.test 127.0.0.1'], viewport={'width': 1400, 'height': 950})
        sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker')
        ext_id = sw.url.split('/')[2]
        LOG = os.environ.get('LOG')
        async def hook():
            for w in ctx.service_workers:
                try: await w.evaluate("() => { if (self.__h) return; self.__h = 1; self.__log = []; chrome.runtime.onMessage.addListener((m, s) => { if (/change|password|signup|capture|manual/.test(m.type)) self.__log.push([Date.now() % 100000, m.type, m.verdict || '', m.accepted, (m.password||'').slice(0,12), (s.url||'').slice(-30)]); }); }")
                except Exception as e: print('hook fail', e)
        async def dump():
            for w in ctx.service_workers:
                try: print('   SWLOG', await w.evaluate("() => { const l = self.__log || []; self.__log = []; return l; }"))
                except Exception as e: print('dump fail', e)
        pop = await ctx.new_page(); await pop.goto(f'chrome-extension://{ext_id}/popup.html')
        await pop.fill('#mp1', 'Master-pass-123!xyz'); await pop.fill('#mp2', 'Master-pass-123!xyz'); await pop.click('#createBtn')
        await pop.wait_for_selector('#kitView:not(.hidden)', timeout=15000); await pop.check('#kitAck'); await pop.click('#kitDone')
        await pop.wait_for_selector('#app:not(.hidden)', timeout=15000)
        await pop.evaluate("() => chrome.storage.local.set({ lockAfterMin: 0 })")

        async def seed(entries):  # [(site, username, pw)]
            await pop.evaluate("""async (entries) => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
              const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
              for (const [s, u, pw] of entries) v.accounts.push(c.newAccount(s, u, pw));
              await chrome.storage.local.set({ vault: await c.encryptJSON(key, v) }); }""", entries)
        async def accts(site):
            return await pop.evaluate("""async (site) => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
              const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
              return v.accounts.filter((a) => a.site === site).map((a) => ({ u: a.username, s: a.secret, verify: a.verify || null, prev: a.prevSecret || null })); }""", site)
        async def vault_pw(site, user='alex@example.test'):
            a = [x for x in await accts(site) if x['u'] == user]
            return a[0]['s'] if a else None
        cdp_target = None
        async def sleep_worker(pg):
            try:
                s = await ctx.new_cdp_session(pg); await s.send('ServiceWorker.enable'); await s.send('ServiceWorker.stopAllWorkers'); await s.detach()
            except Exception as e: print('   (could not stop worker:', e, ')')

        def frame_of(pg, c):
            return pg.frames[1] if c.get('iframe') and len(pg.frames) > 1 else pg.main_frame
        def q(c, sel):  # selector that pierces shadow DOM
            return sel
        async def fill_and_save(pg, c, mode, old, new):
            fr = frame_of(pg, c)
            if mode == 'card':
                ok = await fr.evaluate("() => { const h = document.getElementById('rekey-prompt'); if (!h || !h.shadowRoot) return false; h.shadowRoot.getElementById('go').click(); return true; }")
                if not ok: return None, 'no Rekey card on the page'
                await asyncio.sleep(1.5)
                new = await fr.evaluate("() => { const r = document.getElementById('host') ? document.getElementById('host').shadowRoot : document; const e = r.getElementById('new'); return e ? e.value : ''; }")
                if not new: return None, 'card did not fill the new box'
            else:
                for fid, v in (('cur', old), ('new', new), ('conf', new)):
                    loc = fr.locator(f'#{fid}')
                    if await loc.count() == 0: continue
                    await loc.click(); await pg.keyboard.type(v, delay=2)
            if SLEEP: await sleep_worker(pg); await asyncio.sleep(0.5)
            if c.get('enter'): await pg.keyboard.press('Enter')
            else: await fr.locator('#save').click()
            if c.get('effect') == 'code':
                await asyncio.sleep(1.5 + c.get('delay', 0)); await fr.locator('#code').fill('123456'); await fr.locator('#verify').click()
            return new, ''

        async def run(cid, mode):
            c = S[cid]; site = f'{cid}.test'; old = f'Old-{cid}-pw-1A!'
            STATE[cid] = {'pw': old}
            pg = await ctx.new_page()
            try:
                if LOG: await hook()
                await pg.goto(f'http://{site}:{PORT}/settings/password'); await asyncio.sleep(3)
                new, why = await fill_and_save(pg, c, mode, old, f'New-{cid}-pw-2B!x')
                if new is None: check(cid, mode, 'Rekey card offered and filled', False, why); return
                t0 = time.time(); at = None; limit = 12 + c.get('delay', 0)
                while time.time() - t0 < limit:
                    await asyncio.sleep(0.25)
                    if await vault_pw(site) == new: at = round(time.time() - t0, 1); break
                site_pw = STATE[cid].get('pw')
                if c['ok']:
                    check(cid, mode, 'site took it', site_pw == new, site_pw)
                    check(cid, mode, f'vault saved new password (after {at}s)', at is not None, await accts(site))
                else:
                    check(cid, mode, 'rejected: vault unchanged with page open (12 s)', await vault_pw(site) == old, await accts(site))
            finally:
                await pg.close()
            await asyncio.sleep(1.5)
            if LOG: await dump()
            if not c['ok']: check(cid, mode, 'rejected: vault unchanged after tab closed', await vault_pw(site) == old, await accts(site))

        ids = [i for i in S if not only or i in only]
        conc = int(os.environ.get('CONC', '1'))
        for mode in modes:
            await seed([(f'{i}.test', 'alex@example.test', f'Old-{i}-pw-1A!') for i in ids])
            todo = [(i, mode) for i in ids]
            for k in range(0, len(todo), conc):
                await asyncio.gather(*[run(i, m) for i, m in todo[k:k + conc]])
            # every scenario gets its own site; rerun card-mode needs fresh sites
            if mode != modes[-1]:
                for i in ids: STATE.pop(i, None)
                # card mode reuses hosts: wipe their vault entries
                await pop.evaluate("""async () => { const c = await import('./core.js'); const sk = (await chrome.storage.session.get('sk')).sk;
                  const key = await c.importKeyB64(sk); const v = await c.decryptJSON(key, (await chrome.storage.local.get('vault')).vault);
                  v.accounts = []; v.history = []; await chrome.storage.local.set({ vault: await c.encryptJSON(key, v) }); }""")
        if os.environ.get('BEHAV'):
            await behaviours(ctx, pop, seed, accts, vault_pw, fill_and_save, sleep_worker)
        await ctx.close()
    srv.shutdown(); shutil.rmtree(udd, ignore_errors=True)
    bad = [r for r in results if not r[3]]
    print('\nSUMMARY (SLEEP=%s)' % SLEEP)
    for r in bad: print('  FAIL', r[0], r[1], r[2], str(r[4])[:160])
    print(('ALL MATRIX CHECKS PASSED' if not bad else f'{len(bad)} FAILED') + f' ({len(results) - len(bad)}/{len(results)})')
    sys.exit(1 if bad else 0)
asyncio.run(main())
