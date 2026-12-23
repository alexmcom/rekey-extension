#!/usr/bin/env python3
"""Smoke test for the full-tab vault view (vault.html + vault.js).

WHY
---
The popup was never unit-testable as a UI, and that is exactly where the GoodLife and higgsfield
bugs lived: logic that looked right in jsdom and was wrong in a browser. The vault view is a new
surface holding every password at once, so it gets a real browser test from day one.

WHAT IS ASSERTED
    lock         with no session key the table is not in the DOM at all
    unlock       the master password opens it and renders one row per account
    secrecy      NO plaintext password appears anywhere in the DOM before a reveal   <-- the one
                 that matters; a wide view leaking secrets into the document is the whole risk
    reveal       clicking the eye shows exactly that one secret, and hiding removes it again
    search       filters rows by site and by username
    filter       the breached / reused / weak chips select the right rows
    sort         clicking a column header reorders, clicking again reverses
    relock       locking wipes every row and every secret back out of the document

RUNNING
    pip install playwright && python3 -m playwright install chromium
    python3 test-vault-view.py
"""

import sys
# Chrome refuses to load an unpacked extension containing a directory starting with "_",
# so this must never leave a __pycache__ beside the manifest.
sys.dont_write_bytecode = True

import asyncio, functools, http.server, socketserver, threading, os

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8893

# A vault with deliberately shaped accounts: one breached, two sharing a password (reused),
# one weak, one old, one SSO with no password at all.
SEED = """
(async () => {
  const core = await import('/core.js');
  const iters = 1000;                                  // fast on purpose; real vaults use 600k
  const salt = core.randomSaltB64();
  const dek = await core.newDek();
  const masterWrap = await core.wrapKey(await core.deriveKey('correct horse', salt, iters), dek);
  const now = Date.now();
  const days = (n) => new Date(now - n * 86400000).toISOString();
  const mk = (site, user, secret, extra = {}) =>
    ({ ...core.newAccount(site, user, secret), ...extra });
  const accounts = [
    mk('netflix.com',  'alex@example.com', 'Sh4red!Passw0rd', { status: 'breached', breachCount: 5, addedAt: days(10) }),
    mk('spotify.com',  'alex@example.com', 'Sh4red!Passw0rd', { addedAt: days(20) }),
    mk('github.com',   'alexm',            'x7$Kd9!qLm2#pRv4Zt', { addedAt: days(5) }),
    mk('aol.com',      'old@example.com',  'abc',              { addedAt: days(400) }),
    mk('figma.com',    'alex@example.com', null,               { authType: 'sso', provider: 'google' }),
  ];
  const vault = { accounts, history: [] };
  window.__seed = {
    meta: { salt, iters, masterWrap, version: 1 },
    vault: await core.encryptJSON(dek, vault),
  };
  return accounts.length;
})()
"""

# Minimal chrome.* surface. Backed by real browser storage rather than a plain object, because
# chrome.storage.local survives a page reload and chrome.storage.session survives it too (it is
# scoped to the browser session, not the document). An in-memory stub would be wiped by reload
# and would not model either one.
STUB = """
(() => {
  const mkArea = (backing, name) => {
    const read = () => { try { return JSON.parse(backing.getItem(name) || '{}'); } catch (_) { return {}; } };
    const write = (o) => backing.setItem(name, JSON.stringify(o));
    return {
      get: (k, cb) => { const s = read(); cb(typeof k === 'string' ? { [k]: s[k] } : { ...s }); },
      set: (o, cb) => { const s = read(); Object.assign(s, o); write(s); cb && cb(); },
      remove: (k, cb) => { const s = read(); delete s[k]; write(s); cb && cb(); },
      onChanged: { addListener: () => {} },
    };
  };
  window.__readLocal   = () => JSON.parse(window.localStorage.getItem('__rekey_local') || '{}');
  window.__readSession = () => JSON.parse(window.sessionStorage.getItem('__rekey_session') || '{}');
  window.__openedTabs = [];
  window.chrome = {
    storage: {
      local:   mkArea(window.localStorage,   '__rekey_local'),
      session: mkArea(window.sessionStorage, '__rekey_session'),
    },
    tabs: { create: (o) => window.__openedTabs.push(o.url) },
    runtime: { getURL: (p) => '/' + p, openOptionsPage: () => {}, lastError: null },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  };
})();
"""

CHECKS = []
def check(name, ok, detail=''):
    CHECKS.append((name, bool(ok), detail))
    print(('PASS ' if ok else 'FAIL ') + name + (('  -- ' + str(detail)) if detail and not ok else ''))


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    httpd = socketserver.TCPServer(('127.0.0.1', PORT), handler)
    httpd.allow_reuse_address = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


async def main():
    from playwright.async_api import async_playwright
    httpd = serve()
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page()
        await page.add_init_script(STUB)

        # ---- build a real encrypted vault, then hand it to the stub storage ----
        await page.goto(f'http://127.0.0.1:{PORT}/vault.html')
        n = await page.evaluate(SEED)
        await page.evaluate("""() => new Promise((done) => {
            chrome.storage.local.set({ meta: window.__seed.meta, vault: window.__seed.vault }, done);
        })""")
        await page.reload()
        await page.wait_for_timeout(250)

        # ---- 1. locked by default ----
        app_hidden = await page.evaluate("() => document.getElementById('app').classList.contains('hidden')")
        rows = await page.evaluate("() => document.querySelectorAll('#rows tr').length")
        check('lock: the table is not rendered before unlock', app_hidden and rows == 0, f'hidden={app_hidden} rows={rows}')

        # a locked page must not be holding any secret anywhere in the document
        html = await page.content()
        check('lock: no secret in the DOM while locked', 'Sh4red!Passw0rd' not in html)

        # ---- 2. unlock ----
        await page.fill('#mp', 'correct horse')
        await page.click('#unlockBtn')
        await page.wait_for_timeout(400)
        rows = await page.evaluate("() => document.querySelectorAll('#rows tr').length")
        check('unlock: one row per account', rows == n, f'{rows} rows, expected {n}')

        # ---- 3. THE important one: no plaintext before reveal ----
        html = await page.content()
        leaked = [s for s in ['Sh4red!Passw0rd', 'x7$Kd9!qLm2#pRv4Zt', 'abc'] if s in html]
        # 'abc' is a substring risk, so check the rendered password cells directly instead
        cells = await page.evaluate("() => [...document.querySelectorAll('#rows .pwtext')].map(e => e.textContent)")
        masked_only = all((c.strip('•') == '' or c in ('single sign-on', 'passkey')) for c in cells)
        check('secrecy: no password text in any cell before reveal', masked_only, cells)
        check('secrecy: no full secret anywhere in the document', not [s for s in leaked if s != 'abc'], leaked)

        # ---- 4. reveal exactly one ----
        await page.click('#rows tr:first-child .pw .icobtn')
        await page.wait_for_timeout(150)
        cells = await page.evaluate("() => [...document.querySelectorAll('#rows .pwtext')].map(e => e.textContent)")
        shown = [c for c in cells if c.strip('•') != '' and c not in ('single sign-on', 'passkey')]
        check('reveal: exactly one secret becomes visible', len(shown) == 1 and shown[0] == 'Sh4red!Passw0rd', shown)

        await page.click('#rows tr:first-child .pw .icobtn')
        await page.wait_for_timeout(150)
        cells = await page.evaluate("() => [...document.querySelectorAll('#rows .pwtext')].map(e => e.textContent)")
        shown = [c for c in cells if c.strip('•') != '' and c not in ('single sign-on', 'passkey')]
        check('reveal: hiding puts the secret back out of the DOM', len(shown) == 0, shown)

        # ---- 5. search ----
        await page.fill('#q', 'github')
        await page.wait_for_timeout(180)
        rows = await page.evaluate("() => document.querySelectorAll('#rows tr').length")
        check('search: matches on site', rows == 1, rows)
        await page.fill('#q', 'old@example.com')
        await page.wait_for_timeout(180)
        rows = await page.evaluate("() => document.querySelectorAll('#rows tr').length")
        check('search: matches on username', rows == 1, rows)
        await page.fill('#q', '')
        await page.wait_for_timeout(180)

        # ---- 6. filter chips ----
        async def chip(label):
            await page.evaluate(
                "(l) => [...document.querySelectorAll('#stats .chip')].find(c => c.textContent.includes(l)).click()",
                label)
            await page.wait_for_timeout(180)
            return await page.evaluate("() => document.querySelectorAll('#rows tr').length")

        check('filter: leaked selects the one leaked account', await chip('Leaked') == 1)
        check('filter: reused selects both accounts sharing a password', await chip('Reused') == 2)
        check('filter: weak selects the short password', await chip('Weak') == 1)
        check('filter: over a year selects the old one', await chip('Over a year') == 1)
        check('filter: SSO selects the account with no password', await chip('No password') == 1)
        check('filter: all comes back to everything', await chip('All') == n)

        # ---- 7. sort ----
        first_asc = await page.evaluate("""() => {
            [...document.querySelectorAll('th.sortable')].find(t => t.dataset.sort === 'site').click();
            return document.querySelector('#rows tr .sitename').textContent;
        }""")
        await page.wait_for_timeout(150)
        first_desc = await page.evaluate("""() => {
            [...document.querySelectorAll('th.sortable')].find(t => t.dataset.sort === 'site').click();
            return document.querySelector('#rows tr .sitename').textContent;
        }""")
        check('sort: ascending by site starts at aol.com', first_asc == 'aol.com', first_asc)
        check('sort: clicking again reverses it', first_desc == 'spotify.com', first_desc)

        # ---- 8. relock wipes everything ----
        await page.click('#rows tr:first-child .pw .icobtn')   # reveal something first
        await page.wait_for_timeout(120)
        await page.click('#lockNow')
        await page.wait_for_timeout(200)
        rows = await page.evaluate("() => document.querySelectorAll('#rows tr').length")
        html = await page.content()
        check('relock: every row is removed from the DOM', rows == 0, rows)
        check('relock: no secret survives in the document', 'Sh4red!Passw0rd' not in html and 'x7$Kd9' not in html)
        check('relock: the session key is cleared', await page.evaluate("() => window.__readSession().sk === undefined"))

        await browser.close()
    httpd.shutdown()

    passed = sum(1 for _, ok, _ in CHECKS if ok)
    failed = len(CHECKS) - passed
    print(f"\nChecks: {passed} passed, {failed} failed.")
    if failed:
        print("\n❌ VAULT VIEW: failures above.")
        sys.exit(1)
    print("\n✅ VAULT VIEW: all checks passed.")


if __name__ == '__main__':
    asyncio.run(main())
