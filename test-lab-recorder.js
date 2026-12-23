// Tests the Lab Recorder's privacy rules, serializer, caps and eviction (jsdom).
// Run: node test-lab-recorder.js
import { JSDOM } from 'jsdom';
import { serialize, redactText, stripUrl, hasPasswordBox, describe, start, LIMITS, FORMAT, fieldLengths, _resetForTests } from './lab-recorder.js';
import { planEviction, toBase64 } from './lab-store.js';

let pass = 0, fail = 0;
const ok = (l, c) => { console.log((c ? 'PASS ' : 'FAIL ') + l); c ? pass++ : fail++; };
const mk = (html, url = 'https://bank.example.com/signin?session=abc123') => {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true });
  global.window = dom.window; global.document = dom.window.document; global.location = dom.window.location;
  return dom;
};

{ // 1. Values and secrets never reach the snapshot
  const d = mk(`<form action="/login?next=/acct&token=zzz"><input type="email" value="alex@gmail.com">
    <input type="password" id="pw" value="Hunter2Secret!">
    <input type="hidden" name="csrf" value="9f8e7d6c5b4a39f8e7d6c5b4a39f8e7d6c5b4a3">
    <textarea>my private note</textarea><button type="submit" value="go">Sign in</button></form>
    <script>var apiKey="SECRETKEY"</script><div onclick="steal()">Hi alex@gmail.com, acct 4520-1234-9999</div>`);
  d.window.document.getElementById('pw').value = 'TypedNotSaved99';
  const s = serialize(d.window.document.documentElement);
  ok('typed password not in snapshot', !s.html.includes('TypedNotSaved99'));
  ok('value attribute password not in snapshot', !s.html.includes('Hunter2Secret'));
  ok('hidden CSRF value dropped', !s.html.includes('9f8e7d6c'));
  ok('textarea text dropped', !s.html.includes('private note'));
  ok('email masked everywhere', !s.html.includes('alex@gmail.com') && s.html.includes('user@example.test'));
  ok('account digits masked', !s.html.includes('4520') && s.html.includes('#-#-#'));
  ok('scripts dropped', !s.html.includes('SECRETKEY') && !s.html.includes('<script'));
  ok('on* handlers dropped', !s.html.includes('onclick') && !s.html.includes('steal'));
  ok('query strings stripped from action', s.html.includes('action="https://bank.example.com/login"') && !s.html.includes('token=zzz'));
  ok('button value kept (label, not a secret)', s.html.includes('value="go"'));
  ok('password field kept with id', s.html.includes('id="pw"') && s.html.includes('type="password"'));
  ok('fields list has the inputs and button', s.fields.length === 4 && s.fields.some((f) => f.d.includes('#pw')));
  ok('fields list carries no values', !JSON.stringify(s.fields).includes('Hunter2') && !JSON.stringify(s.fields).includes('Typed'));
}
{ // 2. Shadow DOM is written as declarative shadow DOM
  const d = mk(`<div id="host"></div>`);
  const sr = d.window.document.getElementById('host').attachShadow({ mode: 'open' });
  sr.innerHTML = '<input type="password" value="InShadow1">';
  const s = serialize(d.window.document.documentElement);
  ok('open shadow root serialized as <template shadowrootmode>', s.html.includes('<template shadowrootmode="open"><input type="password"'));
  ok('shadow value dropped', !s.html.includes('InShadow1'));
  ok('hasPasswordBox sees password inside shadow root', hasPasswordBox(d.window.document));
}
{ // 3. Caps
  const big = '<p>' + 'word '.repeat(200) + '</p>';
  const d = mk('<input type="password">' + big.repeat(600));
  const s = serialize(d.window.document.documentElement, 50000);
  ok('snapshot respects byte cap', s.bytes <= 50000 && s.truncated === true);
  ok('hasPasswordBox false on a plain page', !hasPasswordBox(mk('<p>hello</p>').window.document));
}
{ // 4. Redaction helpers
  ok('redactText masks long tokens', redactText('token ' + 'a'.repeat(40)) === 'token [tok]');
  ok('stripUrl keeps origin+path only', stripUrl('https://a.com/x/y?q=1#h') === 'https://a.com/x/y');
  ok('describe never includes an input value', (() => { const d = mk('<input id="u" value="secret@x.com">'); const el = d.window.document.getElementById('u'); el.value = 'typed'; return !describe(el).includes('typed') && !describe(el).includes('secret'); })());
}
{ // 5. Live recorder: triggers on a password page, logs typing as length only, snapshots after submit
  const d = mk('<form id="f"><input id="u" type="email"><input id="p" type="password"><button id="b" type="submit">Log in</button></form>');
  const sent = [];
  global.chrome = { runtime: { getManifest: () => ({ version: 'test' }) } };
  const send = (m) => { sent.push(JSON.parse(JSON.stringify(m))); return Promise.resolve(m.type === 'rekey_lab_follow_q' ? { follow: false } : { ok: true }); };
  const rec = start({ document: d.window.document, window: d.window, send });
  ok('recorder started on password page', rec && rec.trigger === 'password-box' && rec.format === FORMAT);
  ok('first snapshot taken', rec.snapshots.length === 1 && rec.snapshots[0].reason === 'password-box');
  ok('recording url has no query string', rec.url === 'https://bank.example.com/signin');
  const p = d.window.document.getElementById('p');
  p.value = 'SuperSecret123'; p.dispatchEvent(new d.window.Event('input', { bubbles: true }));
  const inp = rec.events.find((e) => e.k === 'input');
  ok('typing logged as length only', inp && inp.len === 14 && !JSON.stringify(rec).includes('SuperSecret'));
  ok('synthetic event marked untrusted (tells Rekey fills from real typing)', inp && inp.trusted === false);
  d.window.document.getElementById('f').addEventListener('submit', (e) => e.preventDefault());
  d.window.document.getElementById('b').click();
  ok('click on submit button logged', rec.events.some((e) => e.k === 'click' && e.el.startsWith('button#b')));
  await new Promise((r) => setTimeout(r, LIMITS.afterSubmitMs + 500));
  ok('after-submit snapshot taken', rec.snapshots.some((s) => s.reason === 'after-submit'));
  ok('asked background to follow the next page', sent.some((m) => m.type === 'rekey_lab_follow'));
  ok('recording saved to background', sent.some((m) => m.type === 'rekey_lab_save'));
  ok('second start() is a no-op', start({ document: d.window.document, window: d.window, send }) === null);
}
{ // 6. Eviction keeps the newest inside both caps
  const recs = Array.from({ length: 30 }, (_, i) => ({ id: 'r' + i, savedAt: i, size: 100 }));
  const e = planEviction(recs, { maxRecordings: 25, maxBytes: 1e9 });
  ok('keeps newest 25', e.keep.length === 25 && e.keep.includes('r29') && e.drop.includes('r0'));
  const e2 = planEviction([{ id: 'a', savedAt: 3, size: 6 }, { id: 'b', savedAt: 2, size: 6 }, { id: 'c', savedAt: 1, size: 1 }], { maxRecordings: 25, maxBytes: 8 });
  ok('byte cap drops what does not fit', e2.keep.includes('a') && e2.drop.includes('b'));
}

{ // 7. Bug flags
  const mkRec = (html) => {
    _resetForTests();
    const d = mk(html, 'https://shop.example.com/login');
    const send = (m) => Promise.resolve(m.type === 'rekey_lab_follow_q' ? { follow: false } : { ok: true });
    return { d, rec: start({ document: d.window.document, window: d.window, send }) };
  };
  const card = (d, label) => { const h = d.window.document.createElement('div'); h.id = 'rekey-prompt';
    const r = h.attachShadow({ mode: 'open' }); r.innerHTML = '<button id="go">' + label + '</button>'; d.window.document.body.appendChild(h); return r.getElementById('go'); };
  { // Fill clicked, nothing changed (the Canva report)
    const { d, rec } = mkRec('<input type="email"><input id="p" type="password">');
    card(d, 'Fill & sign in').click();
    await new Promise((r) => setTimeout(r, LIMITS.fillCheckMs + 300));
    ok('flag: fill-did-nothing when Rekey Fill changes no field', rec.flags.some((f) => f.k === 'fill-did-nothing'));
    ok('Rekey card click logged as rekey-card-click, not a site submit', rec.events.some((e) => e.k === 'rekey-card-click') && !rec.events.some((e) => e.k === 'submit-ish'));
  }
  { // Fill clicked and the field DID change (inside a shadow root, so no input event reaches us)
    const { d, rec } = mkRec('<div id="h"></div>');
    const sr = d.window.document.getElementById('h').attachShadow({ mode: 'open' }); sr.innerHTML = '<input id="p" type="password">';
    const b = card(d, 'Fill only');
    b.addEventListener('click', () => { const p = sr.getElementById('p'); p.value = 'abc123'; p.dispatchEvent(new d.window.Event('input', { bubbles: true })); });
    b.click();
    await new Promise((r) => setTimeout(r, LIMITS.fillCheckMs + 300));
    ok('no false fill-did-nothing when a shadow-DOM field was filled', !rec.flags.some((f) => f.k === 'fill-did-nothing'));
  }
  { // login.live.com (Lab Recorder, 15 Nov 2026): Rekey filled the EMAIL step, Alex typed the password,
    // Microsoft rejected it - and the flag blamed Rekey. Only a Rekey PASSWORD fill counts.
    const run = (fillSel) => {
      _resetForTests();
      const d = mk('<form id="f"><input id="u" type="email"><input id="p" type="password"><button type="submit">Next</button></form>', 'https://login.live.com/login.srf');
      const sent = [];
      const send = (m) => { sent.push(m); return Promise.resolve(m.type === 'rekey_lab_follow_q' ? { follow: false } : { ok: true }); };
      start({ document: d.window.document, window: d.window, send });
      const el = d.window.document.querySelector(fillSel); el.value = 'x@y.test';
      el.dispatchEvent(new d.window.Event('input', { bubbles: true }));
      d.window.document.getElementById('f').dispatchEvent(new d.window.Event('submit', { bubbles: true }));
      const f = sent.find((m) => m.type === 'rekey_lab_follow'); return f && f.rekeyFilled;
    };
    ok('Rekey filling only the username does NOT count as "Rekey filled the password"', run('#u') === false);
    ok('Rekey filling the password still counts', run('#p') === true);
  }
  // retyped-after-rekey-fill needs a real keystroke (isTrusted), so it is checked in e2e-lab-recorder.cjs.
  ok('fieldLengths reports lengths only', (() => { const d = mk('<input value="abcd"><input type="submit" value="Go">'); return fieldLengths(d.window.document) === '4'; })());
  ok('toBase64 handles non-ASCII', Buffer.from(toBase64('é✓'), 'base64').toString('utf8') === 'é✓');
}

{ // 8. One giant <style> must not end the snapshot (RBC, 3 Nov 2026: 832-byte snapshot)
  const d = mk('<html><head><style>' + '.a{color:red}'.repeat(30000) + '</style></head><body><form><input type="password" id="pw"><button>Sign In</button></form></body></html>');
  const s = serialize(d.window.document.documentElement);
  ok('giant stylesheet trimmed, rest of page still captured', s.html.includes('id="pw"') && s.html.includes('Sign In') && s.trimmed >= 1);
}
{ // 9. A site's own scripted button clicks are not Rekey pressing Sign in (leolist.cc, 9 Dec 2026,
  //    recording mxgdbw6y-071vzn: a photo gallery clicked its own button 15 times, the closed sign-in
  //    modal was never filled, and the recorder blamed Rekey: 15 submit-ish + site-ignored-rekey-click).
  _resetForTests && _resetForTests();
  const d = mk(`<div id="gal"><img src="a.jpg"><button id="next"><i></i></button></div>
    <div class="modal" style="display:none"><form id="f"><input type="email" id="u"><input type="password" id="p"><button type="submit" id="b">Sign in</button></form></div>`,
    'https://www.leolist.cc/personals/x-11214621');
  const send = (m) => Promise.resolve(m.type === 'rekey_lab_follow_q' ? { follow: false } : { ok: true });
  const rec = start({ document: d.window.document, window: d.window, send });
  const next = d.window.document.getElementById('next');
  for (let i = 0; i < 5; i++) next.click(); // untrusted, like the gallery's setInterval
  ok('site-scripted gallery clicks (nothing filled) are logged as clicks', rec && rec.events.filter((e) => e.k === 'click').length >= 5);
  ok('...but NOT as sign-in submits (no submit-ish)', rec && !rec.events.some((e) => e.k === 'submit-ish'));
  // Control: Rekey fills the password, then presses Sign in (untrusted) - that IS a submit.
  d.window.document.getElementById('f').addEventListener('submit', (e) => e.preventDefault());
  const p = d.window.document.getElementById('p'); p.value = 'RekeyPw12345'; p.dispatchEvent(new d.window.Event('input', { bubbles: true }));
  d.window.document.getElementById('b').click();
  ok('Rekey fill + untrusted Sign in press still counts as a submit', rec && rec.events.some((e) => e.k === 'submit-ish' && /#b/.test(e.el || '')));
}
console.log(fail ? `\n❌ LAB RECORDER TESTS FAILED (${fail} failed, ${pass} passed)` : `\n✅ ALL LAB RECORDER TESTS PASSED  (${pass}/${pass})`);
process.exit(fail ? 1 : 0);
