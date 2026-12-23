#!/usr/bin/env python3
"""Real-browser battery for Rekey's autofill and capture.

WHY THIS EXISTS
---------------
The rest of the suite runs in jsdom, which has no layout engine and only approximates event
semantics. Both bugs found on 2026-07-28 were invisible to it:

  * goodlifefitness.com posts the login from a click handler, so no native `submit` event ever
    fires and capture saw nothing.
  * The fill put characters in the box, but the site's own model never registered them, so it
    printed "Please enter your password" over a filled field.

Each fixture in fixtures/browser/ exposes `window.__probe`, which reflects the SITE's internal
state rather than the DOM. That is the distinction that matters: `el.value` being right proves
nothing if the page still believes the field is empty.

The real autofill-core.js and capture-core.js are imported into the page, so this exercises the
shipping code, not a copy of it.

RUNNING IT
----------
    pip install playwright --break-system-packages
    python3 -m playwright install chromium
    python3 test-browser-battery.py

The script serves this directory itself; nothing else needs to be running.
"""

import sys
# Chrome refuses to load an unpacked extension containing a directory starting with
# "_", so this must never leave a __pycache__ beside the manifest.
sys.dont_write_bytecode = True

import asyncio, functools, http.server, socketserver, threading, os, sys

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = 8873
BASE = f"http://localhost:{PORT}"

results = []
def check(label, cond, detail=""):
    results.append((label, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + label + (("  -> " + str(detail)) if (detail and not cond) else ""))


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


# Runs inside the page: import the SHIPPING modules and do exactly what capture.js does when the
# user accepts a fill, then report both the DOM value and the site's own model.
FILL = """
async ([user, secret]) => {
  const af = await import('/autofill-core.js');
  const login = af.findLoginFields(document);
  if (!login || !login.pass) return { found: false };
  const filledUser = login.user ? af.setFieldValue(login.user, user) : null;
  const filledPass = af.setFieldValue(login.pass, secret);
  return {
    found: true,
    filledUser, filledPass,
    domUser: login.user ? login.user.value : null,
    domPass: login.pass.value,
    probe: JSON.parse(JSON.stringify(window.__probe || {})),
  };
}
"""

CAPTURE_INSTALL = """
async () => {
  const cc = await import('/capture-core.js');
  window.__captured = [];
  cc.install((cred) => window.__captured.push(cred));
  return true;
}
"""


async def main():
    from playwright.async_api import async_playwright
    httpd = serve()
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(args=["--no-sandbox"])
            ctx = await browser.new_context(viewport={"width": 1100, "height": 800})
            pg = await ctx.new_page()

            # 1. React-style: the tracker must be rewound or the component never sees the fill.
            await pg.goto(f"{BASE}/fixtures/browser/react-tracker.html")
            r = await pg.evaluate(FILL, ["me@example.com", "Str0ng!Pass#9"])
            check("react: login fields found", r.get("found"))
            check("react: password lands in the DOM", r.get("domPass") == "Str0ng!Pass#9", r.get("domPass"))
            check("react: component state actually updates", r["probe"]["model"]["p"] == "Str0ng!Pass#9", r["probe"]["model"])
            check("react: email reaches component state too", r["probe"]["model"]["u"] == "me@example.com", r["probe"]["model"])
            await pg.click("button[type=submit]")
            err = await pg.evaluate("window.__probe.error")
            check("react: submit is accepted, no 'enter your password'", err == "", err)

            # 2. Blur-gated validator — the GoodLife failure, reproduced. Fails on the old code.
            await pg.goto(f"{BASE}/fixtures/browser/blur-validator.html")
            r = await pg.evaluate(FILL, ["me@example.com", "Str0ng!Pass#9"])
            check("blur: model updated", r["probe"]["model"]["p"] == "Str0ng!Pass#9", r["probe"]["model"])
            check("blur: the field actually got validated", r["probe"]["validated"]["p"] is True, r["probe"])
            await pg.click("#go")
            probe = await pg.evaluate("window.__probe")
            check("blur: no 'Please enter your password' over a filled box", probe["error"] == "", probe["error"])
            check("blur: the form accepts the submit", probe["submitted"] is True, probe)

            # 3. keyup-only listeners.
            await pg.goto(f"{BASE}/fixtures/browser/keyup-only.html")
            r = await pg.evaluate(FILL, ["alex", "Str0ng!Pass#9"])
            check("keyup: a keyup-only site still sees the value", r["probe"]["model"]["p"] == "Str0ng!Pass#9", r["probe"]["model"])

            # 4. Captcha-gated submit: fill everything, touch nothing that looks like a bot check.
            await pg.goto(f"{BASE}/fixtures/browser/captcha-gated.html")
            r = await pg.evaluate(FILL, ["me@example.com", "Str0ng!Pass#9"])
            check("captcha: credentials still fill", r["probe"]["model"]["p"] == "Str0ng!Pass#9", r["probe"]["model"])
            checked = await pg.evaluate("document.getElementById('bot').checked")
            check("captcha: Rekey NEVER ticks the bot check", checked is False)

            # 5. Modal login with a JS-only submit: capture has to fire from the click.
            await pg.goto(f"{BASE}/fixtures/browser/modal-login.html")
            await pg.evaluate(CAPTURE_INSTALL)
            await pg.click("#open")
            r = await pg.evaluate(FILL, ["me@example.com", "Gym!pw22"])
            check("modal: fields found only after the modal opens", r.get("found"))
            await pg.click(".js-login-submit")
            await pg.wait_for_timeout(150)
            captured = await pg.evaluate("window.__captured")
            posted = await pg.evaluate("window.__probe.posted")
            natives = await pg.evaluate("window.__probe.nativeSubmits")
            check("modal: the site received the credentials", posted and posted.get("pass") == "Gym!pw22", posted)
            check("modal: capture fired despite no native submit event",
                  len(captured) == 1 and captured[0]["password"] == "Gym!pw22", captured)
            check("modal: captured the email as the username",
                  bool(captured) and captured[0]["username"] == "me@example.com", captured)
            check("modal: the same login is captured once, not twice", len(captured) == 1, len(captured))

            # 6. A signup modal that says nothing in its buttons (higgsfield.ai). jsdom agrees
            #    with the fix, but the real browser is where innerText and layout actually exist.
            await pg.goto(f"{BASE}/fixtures/browser/spa-signup-modal.html")
            kind = await pg.evaluate("""async () => {
              const af = await import('/autofill-core.js');
              const login = af.findLoginFields(document);
              const nu = af.findNewPasswordFields(document);
              return { login: !!login, newPw: !!(nu && nu.newPass) };
            }""")
            check("signup modal: no saved-login fill offered on a create-account box",
                  kind["login"] is False, kind)
            check("signup modal: a generated password IS offered instead", kind["newPw"] is True, kind)

            # 7. The card must not outlive the form it is talking about. On the real site the
            #    app threw its error screen and "Save this login to Rekey?" stayed on top of it.
            gone = await pg.evaluate("""async () => {
              const p = await import('/capture-prompt.js');
              const pw = document.querySelector('input[type=password]');
              p.showFillPrompt({ title: 'Fill a new strong password?', site: 'test',
                                 actionLabel: 'Generate & fill', anchor: pw, onFill: () => ({ ok: true }) });
              const shownBefore = !!document.getElementById('rekey-prompt');
              document.getElementById('crash').click();
              await new Promise((r) => setTimeout(r, 1500));
              return { shownBefore, stillThere: !!document.getElementById('rekey-prompt') };
            }""")
            check("prompt: the card is shown while the form is there", gone["shownBefore"] is True, gone)
            check("prompt: the card clears itself when the form disappears",
                  gone["stillThere"] is False, gone)

            # 8. …but a card the user is acting on must not be yanked away mid-action.
            await pg.goto(f"{BASE}/fixtures/browser/spa-signup-modal.html")
            kept = await pg.evaluate("""async () => {
              const p = await import('/capture-prompt.js');
              const pw = document.querySelector('input[type=password]');
              p.showFillPrompt({ title: 'Fill a new strong password?', site: 'test',
                                 actionLabel: 'Generate & fill', anchor: pw, onFill: () => ({ ok: true }) });
              const host = document.getElementById('rekey-prompt');
              host.shadowRoot.getElementById('go').click();
              document.getElementById('crash').click();
              await new Promise((r) => setTimeout(r, 900));
              const h = document.getElementById('rekey-prompt');
              return { stillThere: !!h, text: h ? h.shadowRoot.textContent : '' };
            }""")
            check("prompt: the confirmation survives long enough to read",
                  kept["stillThere"] is True and kept["text"].split("}")[-1].strip() == "Filled", kept)

            # 6. Signing up with your OWN password (the monster.com report). The user ignores the
            #    generate card and types their own, so the only thing that can save the account is
            #    the generic capture, which used to skip password+confirm as a change form.
            await pg.goto(f"{BASE}/fixtures/browser/signup-own-password.html")
            await pg.evaluate(CAPTURE_INSTALL)
            await pg.fill("input[type=email]", "alex@example.com")
            await pg.fill("input[name=password]", "MyOwnP4ss!")
            await pg.fill("input[name=confirmPassword]", "MyOwnP4ss!")
            await pg.click("#signup button")
            await pg.wait_for_timeout(200)
            created = await pg.evaluate("window.__probe.created")
            captured = await pg.evaluate("window.__captured")
            check("signup: the site created the account", created and created.get("pass") == "MyOwnP4ss!", created)
            check("signup: a self-typed password is captured", len(captured) >= 1 and captured[0]["password"] == "MyOwnP4ss!", captured)
            check("signup: the email is captured as the username",
                  bool(captured) and captured[0]["username"] == "alex@example.com", captured)

            # 7. Enter in the password box is a submit on these same sites.
            await pg.goto(f"{BASE}/fixtures/browser/modal-login.html")
            await pg.evaluate(CAPTURE_INSTALL)
            await pg.click("#open")
            await pg.evaluate(FILL, ["me@example.com", "Gym!pw22"])
            await pg.focus("input[type=password]")
            await pg.keyboard.press("Enter")
            await pg.wait_for_timeout(150)
            captured = await pg.evaluate("window.__captured")
            check("enter: pressing Enter in the password box captures", len(captured) >= 1, captured)

            # 8. leolist.cc: closed modals hidden by a CSS class, error text pre-rendered as display:none.
            await pg.goto(f"{BASE}/fixtures/browser/hidden-modal-errors.html")
            hidden_err = await pg.evaluate("async () => (await import('/capture-core.js')).detectLoginError(document)")
            check("hidden modals: CSS-hidden error/activation text is NOT a login error (leolist)", hidden_err is False, hidden_err)
            await pg.click("#open-bad")
            shown_err = await pg.evaluate("async () => (await import('/capture-core.js')).detectLoginError(document)")
            check("hidden modals: once the sign-in modal opens with a visible error, it IS detected", shown_err is True, shown_err)

            await browser.close()
    finally:
        httpd.shutdown()

    failed = [r for r in results if not r[1]]
    print("\nChecks: %d passed, %d failed." % (len(results) - len(failed), len(failed)))
    print("\n" + ("✅ BROWSER BATTERY: all checks passed." if not failed else "❌ BROWSER BATTERY: %d FAILED" % len(failed)))
    sys.exit(0 if not failed else 1)


asyncio.run(main())
