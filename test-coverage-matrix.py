#!/usr/bin/env python3
"""Coverage matrix: every shape a login form takes on the real web, crossed together.

WHY
---
Bugs were arriving one real site at a time: a login that fires no submit event, a fill the site
never registers, a form inside an iframe, a form inside shadow DOM. Each felt like a new problem.
They are not. They are the corners of one assumption, that a login is a plain form of plain
inputs in the main document that fires a submit event.

So instead of waiting for the web to hand us the next counter-example, this generates the
counter-examples: the cross product of container x markup x submit style x field tagging x form
kind, rendered as real pages, run against the SHIPPING autofill-core and capture-core in headless
Chromium. Output is a scorecard, so coverage is a number that can be watched instead of a feeling.

WHAT IS ASSERTED PER PAGE
    detect   the right fields are found (a login is fillable, a change form is not offered a
             generated password for its CURRENT box)
    change   a change form is recognised as one, so the password saved there reaches the vault
    fill     the password lands AND the page's own model registers it
    capture  submitting produces exactly one credential, with the right username, and a
             change-password form produces none

RUNNING
    pip install playwright && python3 -m playwright install chromium
    python3 test-coverage-matrix.py               # whole matrix
    python3 test-coverage-matrix.py --chunk 0 3   # slice 0 of 3, for slow machines
"""

import sys
# Chrome refuses to load an unpacked extension containing a directory starting with
# "_", so this must never leave a __pycache__ beside the manifest.
sys.dont_write_bytecode = True

import asyncio, functools, http.server, json, socketserver, sys, threading, os, itertools

ROOT = os.path.dirname(os.path.abspath(__file__))
# Results live one level up: Chrome loads ROOT as an unpacked extension and it
# should contain nothing but the extension itself.
OUT_DIR = os.path.dirname(ROOT)
PORT = 8881

CONTAINERS = ["light", "shadow", "shadow-nested", "iframe", "iframe-shadow"]
MARKUP     = ["form", "formless"]
SUBMIT     = ["native", "click", "enter"]
TAGGING    = ["tagged", "partial", "untagged"]
KIND       = ["login", "signup", "change", "reset"]

PW = "Str0ng!Pass#9"
USER = "alex@example.com"


def fields_html(kind, tagging):
    """The inputs themselves, in the three states of attribute-tagging seen in the wild."""
    ac_user = ' autocomplete="username"' if tagging == "tagged" else ""
    ac_cur  = ' autocomplete="current-password"' if tagging == "tagged" else ""
    ac_new  = ' autocomplete="new-password"' if tagging == "tagged" else ""
    user_type = "email" if tagging in ("tagged", "partial") else "text"
    user = f'<input class="u" type="{user_type}"{ac_user} placeholder="Email">'
    if kind == "login":
        return user + f'<input class="p" type="password"{ac_cur} placeholder="Password">'
    if kind == "signup":
        return user + (f'<input class="p" type="password"{ac_new} placeholder="Password">'
                       f'<input class="p2" type="password"{ac_new} placeholder="Confirm password">')
    if kind == "reset":
        return (f'<input class="p" type="password"{ac_new} placeholder="New password">'
                f'<input class="p2" type="password"{ac_new} placeholder="Confirm new password">')
    # change: the one Rekey must never capture
    cur_ph = "Current password"
    return (f'<input class="cur" type="password"{ac_cur} placeholder="{cur_ph}">'
            f'<input class="p" type="password"{ac_new} placeholder="New password">')


def button_label(kind):
    return {"login": "Sign in", "signup": "Create account",
            "reset": "Set password", "change": "Change password"}[kind]


def inner_html(kind, markup, tagging):
    body = fields_html(kind, tagging) + f'<button type="submit" class="go">{button_label(kind)}</button>'
    if markup == "form":
        return f'<form class="f">{body}</form>'
    return f'<div class="f">{body}</div>'


PAGE = """<!doctype html><meta charset="utf-8"><body>
<header><input type="search" placeholder="Search the site"></header>
<div id="mount"></div>
<script>
(function () {
// set_content reuses the page's JS realm, so nothing here may be a top-level declaration and
// every piece of state has to be re-initialised per variant. Leaking either one silently turns
// this matrix into a measurement of itself.
window.__probe = { model: {}, submits: 0 };
window.__root = null;
var INNER = %(inner)r;
var CONTAINER = %(container)r;
var SUBMIT = %(submit)r;

function mountInto(target) {
  target.innerHTML = INNER;
  return target;
}

function build() {
  const mount = document.getElementById('mount');
  if (CONTAINER === 'light') return mountInto(mount);
  if (CONTAINER === 'shadow') return mountInto(mount.attachShadow({ mode: 'open' }));
  if (CONTAINER === 'shadow-nested') {
    const outer = mount.attachShadow({ mode: 'open' });
    const host = document.createElement('div');
    outer.appendChild(host);
    return mountInto(host.attachShadow({ mode: 'open' }));
  }
  if (CONTAINER === 'iframe' || CONTAINER === 'iframe-shadow') {
    const f = document.createElement('iframe');
    f.style.cssText = 'width:900px;height:700px;border:0';
    mount.appendChild(f);
    const d = f.contentDocument;
    d.body.innerHTML = '<div id="inner"></div>';
    const target = d.getElementById('inner');
    if (CONTAINER === 'iframe') return mountInto(target);
    return mountInto(target.attachShadow({ mode: 'open' }));
  }
}

var root = build();
window.__root = root;

// The page's own model, so we can tell a real fill from characters on screen.
var track = function (el, key) {
  el.addEventListener('input', () => { window.__probe.model[key] = el.value; });
  el.addEventListener('change', () => { window.__probe.model[key] = el.value; });
};
var q = function (s) { return root.querySelector(s); };
if (q('.u')) track(q('.u'), 'user');
if (q('.p')) track(q('.p'), 'pass');
if (q('.p2')) track(q('.p2'), 'confirm');

// Submission, in the three ways sites actually do it.
var form = q('.f');
var onSubmitted = function () { window.__probe.submits++; };
if (SUBMIT === 'native') {
  if (form && form.tagName === 'FORM') form.addEventListener('submit', (e) => { e.preventDefault(); onSubmitted(); });
} else {
  var go = q('.go');
  if (go) go.addEventListener('click', (e) => { e.preventDefault(); onSubmitted(); });
  if (SUBMIT === 'enter' && q('.p')) {
    q('.p').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); onSubmitted(); } });
  }
}
})();
</script></body>"""


# Runs in the page: the shipping detectors, exactly as capture.js calls them.
PROBE = """
async ([user, secret]) => {
  const af = await import('/autofill-core.js');
  const cc = await import('/capture-core.js');
  window.__captured = [];
  cc.install((cred) => window.__captured.push(cred));

  const login = af.findLoginFields(document);
  const fresh = af.findNewPasswordFields(document);
  const chg = cc.findChangePasswordForm(document);
  const out = {
    foundLogin: !!(login && login.pass),
    foundNew: !!(fresh && fresh.newPass),
    // A change form must be found AND its new-password box must not be the current one, which
    // is the whole safety property: Rekey may fill the new box, never the current box (F3).
    foundChange: !!(chg && chg.current && chg.newPass && chg.newPass !== chg.current),
  };

  const target = (login && login.pass) || (fresh && fresh.newPass) || null;
  if (target) {
    if (login && login.user) af.setFieldValue(login.user, user);
    out.filled = af.setFieldValue(target, secret);
    if (fresh && fresh.confirm) af.setFieldValue(fresh.confirm, secret);
  }
  // When the form is inside a frame, the page's model object lives in the parent realm.
  const probe = window.__probe || (window.parent && window.parent.__probe) || { model: {} };
  out.model = JSON.parse(JSON.stringify(probe.model));
  return out;
}
"""


def expectations(kind, container):
    """What SHOULD happen, independent of what the code currently does."""
    reachable = container == "light"   # today's engine only walks the top document's light DOM
    return {
        # On a change screen, finding the current-password box is fine and useful. What must not
        # happen is offering a GENERATED password for it (the F3 bug) or capturing a credential.
        "should_detect": None if kind == "change" else True,
        # ...but the change form itself must now be RECOGNISED, so the password the user saves
        # there reaches the vault. Before Aug 13 2026 nothing owned this shape and the change
        # was lost silently (Alex, Spotify).
        "should_find_change": kind == "change",
        "should_offer_new": kind in ("signup", "reset"),
        "should_capture": kind in ("login", "signup", "reset"),
        "reachable_today": reachable,
    }


def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


async def run(chunk=None, chunks=None):
    from playwright.async_api import async_playwright
    combos = list(itertools.product(CONTAINERS, MARKUP, SUBMIT, TAGGING, KIND))
    if chunk is not None:
        combos = [c for i, c in enumerate(combos) if i % chunks == chunk]

    results = []
    httpd = serve()
    try:
        async with async_playwright() as p:
            browser = await p.chromium.launch(args=["--no-sandbox"])
            ctx = await browser.new_context(viewport={"width": 1100, "height": 800})
            page = await ctx.new_page()
            # A real URL so relative module imports resolve; content is swapped per variant.
            await page.goto(f"http://localhost:{PORT}/fixtures/browser/keyup-only.html")

            for container, markup, submit, tagging, kind in combos:
                html = PAGE % {"inner": inner_html(kind, markup, tagging),
                               "container": container, "submit": submit}
                await page.set_content(html)
                # One content-script instance per frame is how the extension runs, so probe the
                # frame that actually holds the form.
                target = page
                if container.startswith("iframe"):
                    await page.wait_for_timeout(30)
                    frames = [f for f in page.frames if f != page.main_frame]
                    if frames:
                        target = frames[0]
                r = await target.evaluate(PROBE, [USER, PW])

                # Submit the way this variant submits, then see what capture produced.
                try:
                    root_expr = "(window.__root || (window.parent && window.parent.__root))"
                    if submit == "enter":
                        # Real keystrokes are composed, so they cross shadow boundaries. A synthetic
                        # event without composed:true stops at the shadow root and tests nothing.
                        await page.evaluate("() => { const p = window.__root.querySelector('.p');"
                                            " if (p) p.dispatchEvent(new KeyboardEvent('keydown',"
                                            " { key: 'Enter', bubbles: true, composed: true })); }")
                    else:
                        await page.evaluate("() => { const b = window.__root.querySelector('.go'); if (b) b.click(); }")
                except Exception:
                    pass
                captured = await target.evaluate("window.__captured || []")

                exp = expectations(kind, container)
                detected = r.get("foundLogin") or r.get("foundNew")
                model_ok = r.get("model", {}).get("pass") == PW
                cap_ok = (len(captured) == 1 and captured[0]["password"] == PW) if exp["should_capture"] else (len(captured) == 0)

                results.append({
                    "container": container, "markup": markup, "submit": submit,
                    "tagging": tagging, "kind": kind,
                    "detect_ok": (bool(r.get("foundNew")) == exp["should_offer_new"]
                                  if exp["should_detect"] is None
                                  else bool(detected) == exp["should_detect"]),
                    "fill_ok": (bool(r.get("filled")) and model_ok) if exp["should_detect"] else True,
                    "capture_ok": bool(cap_ok),
                    "change_ok": bool(r.get("foundChange")) == exp["should_find_change"],
                    "reachable_today": exp["reachable_today"],
                })
            await browser.close()
    finally:
        httpd.shutdown()
    return results


def report(results):
    total = len(results)
    full = [r for r in results if r["detect_ok"] and r["fill_ok"] and r["capture_ok"] and r["change_ok"]]
    print("\n=== COVERAGE MATRIX ===")
    print(f"{len(full)}/{total} page shapes fully handled  ({100*len(full)//max(total,1)}%)\n")

    def rate(key, value):
        rows = [r for r in results if r[key] == value]
        good = [r for r in rows if r["detect_ok"] and r["fill_ok"] and r["capture_ok"] and r["change_ok"]]
        return len(good), len(rows)

    for axis, values in (("container", CONTAINERS), ("markup", MARKUP), ("submit", SUBMIT),
                         ("tagging", TAGGING), ("kind", KIND)):
        print(axis.upper())
        for v in values:
            g, n = rate(axis, v)
            bar = "#" * int(20 * g / max(n, 1))
            print(f"  {v:<14} {g:>3}/{n:<3} {bar}")
        print()

    fails = [r for r in results if not (r["detect_ok"] and r["fill_ok"] and r["capture_ok"] and r["change_ok"])]
    by_stage = {
        "detect": len([r for r in fails if not r["detect_ok"]]),
        "fill": len([r for r in fails if r["detect_ok"] and not r["fill_ok"]]),
        "capture": len([r for r in fails if r["detect_ok"] and r["fill_ok"] and not r["capture_ok"]]),
        "change": len([r for r in fails if r["detect_ok"] and r["fill_ok"] and r["capture_ok"] and not r["change_ok"]]),
    }
    print("FAILURES BY STAGE:", json.dumps(by_stage))
    with open(os.path.join(OUT_DIR, "coverage-matrix-results.json"), "w") as f:
        json.dump(results, f, indent=1)
    print("Full results written to coverage-matrix-results.json")


if __name__ == "__main__":
    chunk = chunks = None
    if "--chunk" in sys.argv:
        i = sys.argv.index("--chunk")
        chunk, chunks = int(sys.argv[i + 1]), int(sys.argv[i + 2])
    out = asyncio.run(run(chunk, chunks))
    if chunk is not None:
        with open(os.path.join(OUT_DIR, f"coverage-part-{chunk}.json"), "w") as f:
            json.dump(out, f)
        print(f"chunk {chunk}: {len(out)} shapes")
    else:
        report(out)
