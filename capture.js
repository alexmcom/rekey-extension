// capture.js, content script injected on every web page. Two jobs:
//  1) passive login capture (offers to save logins as you browse), and
//  2) on request, run a rotation IN THIS TAB, this is what powers bulk "rotate all
//     breached": the popup opens each site in a background tab and messages that tab,
//     and this script (already injected) does the fill+submit. No broad host permission
//     needed, because content scripts are granted via the manifest matches.
(async () => {
  try {
    const mod = await import(chrome.runtime.getURL('capture-core.js'));
    __rekeyCore = mod;
    // Another password manager's web vault: its "add login" form looks exactly like a login, and
    // Rekey saved six bogus vault.bitwarden.com accounts from one (Row 6, 30 Sep 2026). Stay out.
    if (mod.isPasswordManagerVault && mod.isPasswordManagerVault(hostOf())) return;
    const inTopFrame = window.top === window;
    // Capture now runs in EVERY frame, because whole applications get rendered inside one
    // iframe (iCIMS job applications are a full-page frame, and Rekey saw nothing at all there).
    // UI is a separate question: a card may appear in the top page, or inside a frame big enough
    // to hold one, but never inside an ad slot or a tracking pixel.
    const frameBigEnough = () => {
      try { return window.innerWidth >= 320 && window.innerHeight >= 320; } catch (_) { return false; }
    };
    const mayShowUI = inTopFrame || frameBigEnough();

    // If THIS page loads already showing a login error, OR we've bounced back to a login
    // form on an auth URL, a just-submitted login (that navigated here) actually failed.
    // Tell the background to drop any capture it buffered on the way out, so we never save
    // or offer a rejected password. Bounced-back detection catches sites (e.g. Amazon) that
    // reload the sign-in page on failure without a text error string we recognise.
    // Fail closed: a VISIBLE login form on the page we landed on means the credentials we just
    // sent were rejected. No longer gated on the URL looking auth-ish, a site that redirects to
    // a plain URL and words its error in a way we don't recognise would otherwise have let a
    // wrong password survive into the popup's "Save this login?" offer.
    const bouncedBackToLogin = mod.stillShowingLoginForm(document);
    const errorShown = mod.detectLoginError(document);
    if (errorShown || bouncedBackToLogin) {
      try { chrome.runtime.sendMessage({ type: 'rekey_forget_recent', host: hostOf(), bounce: !errorShown }, (r) => {
        if (!chrome.runtime.lastError && r && r.suspected && mayShowUI) showRejectedNotice(r.suspected);
      }); } catch (_) {}
    } else {
      // No login error on load → a login we just submitted likely SUCCEEDED. Tell the background
      // to confirm any recently-buffered capture: this auto-saves an armed "Save on sign-in" site
      // and heals suspect/pending accounts even when success arrived via a full-page REDIRECT
      // (where only a tentative capture was ever sent). Harmless no-op if nothing's buffered.
      const onConfirmed = (r) => {
        if (!chrome.runtime.lastError && r && r.healed && mayShowUI) showHealedNotice(r.healed);
      };
      try { chrome.runtime.sendMessage({ type: 'rekey_confirm_recent', host: hostOf() }, onConfirmed); } catch (_) {}
      // Race guard: the outgoing page sends its capture from `pagehide`, which can reach the
      // service worker AFTER this page has already asked to confirm. One retry a moment later
      // catches that capture instead of leaving a successful login unsaved. Re-checked against
      // the page as it is NOW, so an error that appeared in the meantime still blocks it.
      // Two retries: the leaving page's vault write (encrypting the update) can take longer than
      // one short wait on a slow machine, and the held "updated" card is only handed over after it.
      [1800, 4500].forEach((ms) => setTimeout(() => {
        if (mod.detectLoginError(document) || mod.stillShowingLoginForm(document)) return;
        try { chrome.runtime.sendMessage({ type: 'rekey_confirm_recent', host: hostOf() }, onConfirmed); } catch (_) {}
      }, ms));
    }

    // A password change submitted on the PREVIOUS page with a full reload. That page couldn't see
    // the answer; this one can. Decide, tell the background, and say what happened on screen,
    // which is the moment Proton Pass stayed silent on Codeberg and PythonAnywhere (Row 11).
    // 0.1.35: also inside an iframe that holds a password box. Account settings embedded in an
    // iframe reload only the iframe on submit, and the top page never sees the answer.
    let hasPw = false;
    try { hasPw = !!document.querySelector('input[type="password"]'); } catch (_) {}
    if (inTopFrame || hasPw) settleParkedChangeHere(mod);

    let last = null; // the most recent submitted login, awaiting an outcome

    mod.install((cred) => {
      last = cred;
      noteLoginSubmitted();
      // Same-page (SPA) logins: poll the outcome instead of guessing after a fixed delay.
      // Only offer to save on a definite SUCCESS (login form gone). A visible error →
      // never offer. Still on the form with no error → keep waiting (up to ~7s) for the
      // server to answer, so a slow "Incorrect password" can't sneak a save through.
      const deadline = Date.now() + 7000;
      let settled = false;
      const tick = () => {
        if (settled) return;
        const outcome = mod.classifyOutcome(document);
        if (outcome === 'failure') { settled = true; return; } // rejected → save nothing
        if (outcome === 'success') {
          // (0.1.39) no stopObs() here: the login watcher has no observer, and the stray call threw
          // 'stopObs is not defined', so SPA logins that worked never offered Save (since 0.1.30).
          settled = true;
          try {
            chrome.runtime.sendMessage({ type: 'rekey_capture', ...cred }, (res) => {
              if (chrome.runtime.lastError) return; // background asleep, skip prompt
              if (mayShowUI && res && res.healed) {
                showHealedNotice(res.healed);
                // Still here a moment later = the card was really seen; don't repeat it on the next page.
                setTimeout(() => { try { chrome.runtime.sendMessage({ type: 'rekey_heal_seen' }); } catch (_) {} }, 2500);
                return;
              }
              if (mayShowUI && res && res.unlocked && !res.dupe) offerToSave(cred);
            });
          } catch (_) { /* not ready */ }
          return;
        }
        if (Date.now() > deadline) { settled = true; return; } // still on the form → don't offer
        setTimeout(tick, 350);
      };
      setTimeout(tick, 350);
    });

    // Full-navigation logins: the page unloads before the timer fires. Buffer the login
    // tentatively so it isn't lost, if we land on a failed-login page, the block above
    // (detectLoginError on load) will forget it.
    window.addEventListener('pagehide', () => {
      if (!last) return;
      try { chrome.runtime.sendMessage({ type: 'rekey_capture', ...last, tentative: true }); } catch (_) {}
    });

    // Autofill: offer to fill a saved login, or a fresh strong password on reset pages.
    if (mayShowUI) setupAutofill();
  } catch (_) { /* injection not allowed here */ }
})();

// 0.1.49: asks the background, resolves to null when it can't answer.
const askBg = (msg) => new Promise((r) => { try { chrome.runtime.sendMessage({ host: hostOf(), ...msg }, (x) => r(chrome.runtime.lastError ? null : x || null)); } catch (_) { r(null); } });
const getLocal = (k) => new Promise((r) => { try { chrome.storage.local.get(k, (o) => { void chrome.runtime.lastError; r((o || {})[k]); }); } catch (_) { r(undefined); } });
// "Never on this site", from the user. Works while the vault is locked too.
const quietHere = async () => ((await getLocal('quietHosts')) || []).includes(hostOf().toLowerCase());
const NEVER = { label: 'Never on this site', run: async () => { await askBg({ type: 'rekey_quiet' }); return { ok: true, doneText: "Okay. Rekey won't ask here again." }; } };
// The unlock card opens Rekey itself now. Older Chrome can't, so then it says where to click.
const openRekey = async () => { const r = await askBg({ type: 'rekey_open' }); return r && r.ok ? { ok: true, doneText: 'Unlock Rekey in the window that opened.' } : { ok: false, message: 'Click the Rekey icon in your toolbar and unlock it. This card changes by itself after that.' }; };
// What this box will take, so a new password fits it: its size limit and its own rule, if it has one.
const boxLimits = (el) => { const m = el && Number(el.maxLength), a = el && el.getAttribute && (el.getAttribute('passwordrules') || el.getAttribute('passwordRules')); return { max: m > 0 ? m : undefined, rules: a || undefined }; };
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch (_) { /* plain http page */ }
  try { const a = document.createElement('textarea'); a.value = t; a.style.cssText = 'position:fixed;opacity:0'; document.documentElement.appendChild(a); a.select(); const ok = document.execCommand('copy'); a.remove(); return ok; } catch (_) { return false; }
}
// What the pop-up, the shortcut and the right-click menu can ask this page to do. Set by setupAutofill.
let __rekeyDo = null;
let __rekeyLastRight = null;
document.addEventListener('contextmenu', (e) => { __rekeyLastRight = ((e.composedPath && e.composedPath()) || [])[0] || e.target; }, true);

function hostOf() { return (location.hostname || '').replace(/^www\./, ''); }

// A sign-in was submitted here. Lets the next page tell a real bounce (submit, then the login form
// again) from a page that merely shows a login form after "Fill only" (0.1.46).
function noteLoginSubmitted() {
  try { chrome.runtime.sendMessage({ type: 'rekey_login_submitted', host: hostOf() }, () => { void chrome.runtime.lastError; }); } catch (_) {}
}

// capture-core, kept in a module-level slot so the top-level watchers below can reach its
// pure helpers without re-importing on every click. Set as soon as the module loads.
let __rekeyCore = null;
function ccSubmitControl(el) {
  try { return !!(__rekeyCore && __rekeyCore.looksLikeSubmitControl(el)); } catch (_) { return false; }
}

// Watch the page for a login form (offer to fill the saved login) or a create/reset
// password form (offer to generate + fill a new strong one). Re-scans as the page
// changes (SPA route changes, late-rendered forms). Each kind is offered once per URL.
// Is this box rendered at all (not display:none via a class, not in a closed container)? Only judged
// where there is a real layout engine; without one (tests) assume yes, never suppress an offer.
function rendered(el) {
  try {
    if (!el || !document.body || !(document.body.offsetHeight > 0)) return true;
    return el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0);
  } catch (_) { return true; }
}

async function setupAutofill() {
  let af, prompt, cc;
  try {
    af = await import(chrome.runtime.getURL('autofill-core.js'));
    prompt = await import(chrome.runtime.getURL('capture-prompt.js'));
    cc = await import(chrome.runtime.getURL('capture-core.js'));
    __rekeyCore = __rekeyCore || cc;
    prompt.setTheme && prompt.setTheme(await getLocal('theme'));
  } catch (_) { return; }

  let offered = new Set();
  let curUrl = location.href;
  let errorFired = false; // so we report an in-place sign-in error at most once per page/route
  let claimedLoginPass = null; // the password box the login branch offered on

  // Is the vault unlocked right now? (No vault data is touched, just a yes/no.)
  const isUnlocked = () => new Promise((res) => {
    try { chrome.runtime.sendMessage({ type: 'rekey_status' }, (st) => res(!chrome.runtime.lastError && !!(st && st.unlocked))); }
    catch (_) { res(false); }
  });

  // The real "Generate & fill" prompt (only shown when the vault is unlocked).
  const showGeneratePrompt = (nu) => {
    prompt.showFillPrompt({
      title: 'Fill a new strong password?', site: hostOf(), anchor: nu.newPass,
      sub: "It follows this site's rules when we know them. On a new site it's saved once you finish signing up.",
      actionLabel: 'Generate & fill', doneText: 'Filled', link: NEVER,
      onFill: () => new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'rekey_fill_new', host: hostOf(), ...boxLimits(nu.newPass) }, (r) => {
            if (chrome.runtime.lastError) { resolve({ ok: false, message: "Rekey isn't responding, reload the page and try again." }); return; }
            if (!r || !r.ok) { resolve({ ok: false, locked: !!(r && r.locked), message: (r && r.message) || '' }); return; }
            window.__rekeyLastFillAt = Date.now(); // our own focus below must not re-open this card
            const a = af.setFieldValue(nu.newPass, r.password);
            const b = nu.confirm ? af.setFieldValue(nu.confirm, r.password) : true;
            // Existing account (reset/change, 0.1.28): saved only once the site accepts it.
            if (r.existing) watchChangeSave({ current: null, newPass: nu.newPass, confirm: nu.confirm, form: nu.newPass.form || null });
            // New site (signup): commit only after the signup form is actually submitted.
            else if (!r.saved) watchSignupSubmit(nu, r.password);
            resolve({ ok: a && b, message: (a && b) ? '' : "Couldn't fill the password field on this page." });
          });
        } catch (_) { resolve({ ok: false }); }
      }),
    });
  };

  // On a page where Rekey CAN generate a password: if unlocked, offer it directly; if locked,
  // proactively tell the user to unlock FIRST (before they try), then auto-switch to the real
  // prompt once they've unlocked in the Rekey popup. Master password never enters the page.
  // 0.1.20 (15 Nov 2026, Alex's Outlook recording): he started the change from the Rekey popup,
  // which copied a new password, but on Microsoft's form this card offered to generate a SECOND
  // one, failed, and he typed his own. The vault kept the old password and the next sign-in
  // filled it ("That password is incorrect"). When a popup-started change is waiting for this
  // page, offer that exact password, and record whatever is in the box when Save is clicked.
  const pendingManual = () => new Promise((res) => {
    try { chrome.runtime.sendMessage({ type: 'rekey_pending_manual', host: hostOf() }, (r) => res(!chrome.runtime.lastError && r && r.ok ? r : null)); }
    catch (_) { res(null); }
  });
  const offerPendingManual = (nu, pm) => {
    if (!nu.newPass.__rekeyManualWatch) {
      nu.newPass.__rekeyManualWatch = true;
      let sent = false;
      const attempt = () => {
        if (sent) return;
        const v = nu.newPass.value || '';
        if (v.length < 8 || (nu.confirm && nu.confirm.value !== v)) return;
        sent = true;
        try { chrome.runtime.sendMessage({ type: 'rekey_manual_submitted', host: hostOf(), password: v }); } catch (_) {}
      };
      const scope = nu.newPass.form || document;
      // Hold a classic (full-reload) submit until the background confirms it has the parked change.
    // gitea.com, 2 Dec 2026 12:12 AM: the site took the new password, the page reloaded, and Rekey
    // saved nothing. The park message was sent at click time but the page left before Chrome's
    // sleeping service worker woke up to take it, so the next page found nothing to settle. The
    // test lab never saw it because its service worker was always awake. The submit is replayed
    // with the same button the moment the ack lands (normally a few ms, never more than 2.5 s).
    let releasing = false;
    const onSubmit = (e) => {
      if (releasing) return;
      attempt();
      const form = e.target;
      if (!armed || done || !parkAck || !form || form.tagName !== 'FORM' || form !== cf.form) return;
      if (e.defaultPrevented) return; // the site handles it itself (fetch); the page stays
      const submitter = e.submitter || null;
      e.preventDefault(); e.stopImmediatePropagation();
      parkAck.then(() => {
        releasing = true;
        try {
          if (form.requestSubmit) form.requestSubmit(submitter && submitter.form === form ? submitter : undefined);
          else form.submit();
        } catch (_) { try { form.submit(); } catch (__) {} }
        setTimeout(() => { releasing = false; }, 0);
      });
    };
    // On the document in the capture phase, so the hold runs before any site handler on the form.
    try { document.addEventListener('submit', (e) => { if (!cf.form || e.target === cf.form) onSubmit(e); }, true); } catch (_) {}
      // 0.1.21: on Microsoft's page the Save click was not recognised (third recording, 9:22 AM:
      // filled, saved, vault unchanged, old password filled at sign-in). Stop depending on what
      // kind of element Save is. Any click that is not Cancel counts, and so does the page
      // leaving with both boxes filled, which is what a successful save does.
      let cancelled = false;
      const labelOf = (el) => { let s = ''; for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentElement, i++) s += ' ' + (n.value || '') + ' ' + (n.id || '') + ' ' + ((n.getAttribute && n.getAttribute('aria-label')) || '') + ' ' + (i === 0 ? (n.textContent || '').slice(0, 40) : ''); return s; };
      document.addEventListener('click', (e) => {
        try {
          const t = (e.composedPath && e.composedPath()[0]) || e.target;
          if (t === nu.newPass || t === nu.confirm) return;
          const lab = labelOf(t);
          if (/cancel|back|close|not now/i.test(lab)) { cancelled = true; return; }
          if (ccSubmitControl(t) || /save|change|update|submit|next|continue|done|confirm/i.test(lab)) { cancelled = false; attempt(); }
        } catch (_) {}
      }, true);
      window.addEventListener('pagehide', () => { if (!cancelled) attempt(); });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        try { const t = (e.composedPath && e.composedPath()[0]) || e.target; if (t === nu.newPass || t === nu.confirm) attempt(); } catch (_) {}
      }, true);
    }
    prompt.showFillPrompt({
      title: 'Fill the new password Rekey made?', site: pm.site, anchor: nu.newPass,
      sub: 'The one Rekey copied when you clicked Change password. It is saved to your vault when you click Save on this page.',
      actionLabel: 'Fill new password', doneText: 'Filled. Now click Save on the page.',
      onFill: () => {
        const a = af.setFieldValue(nu.newPass, pm.password);
        const b = nu.confirm ? af.setFieldValue(nu.confirm, pm.password) : true;
        return { ok: a && b, message: (a && b) ? '' : "Couldn't fill the password boxes. Paste it instead, it is on your clipboard." };
      },
    });
  };

  const offerGenerate = async (nu) => {
    if (await quietHere()) { watchSignupSubmit(nu, null); return; }
    const pm = await pendingManual();
    if (pm) { offerPendingManual(nu, pm); return; }
    // Recognising the page is enough to commit to remembering this account. Arming and watching
    // used to happen only if the user clicked "Generate & fill", so anyone who ignored the card
    // and typed their own password finished signup with nothing saved (found on monster.com).
    // Neither call can create a phantom account: arming only matters once a real credential is
    // confirmed, and the watcher commits only after the form actually goes through.
    try { chrome.runtime.sendMessage({ type: 'rekey_arm_save', host: hostOf() }); } catch (_) {}
    watchSignupSubmit(nu, null);
    if (await isUnlocked()) { showGeneratePrompt(nu); return; }
    prompt.showFillPrompt({
      title: 'Unlock Rekey to generate a password here', site: hostOf(), anchor: nu.newPass,
      sub: 'Then this card can make a password and fill it in.',
      actionLabel: 'Unlock Rekey', doneText: 'Unlock Rekey in the window that opened.', link: NEVER,
      onFill: openRekey,
    });
    const deadline = Date.now() + 120000;
    const poll = async () => {
      if (await isUnlocked()) { showGeneratePrompt(nu); return; } // replaces the nudge card
      if (Date.now() < deadline) setTimeout(poll, 2000);
    };
    setTimeout(poll, 2000);
  };

  // ---- Change-password forms --------------------------------------------------------------
  // Watch a change form for a save that actually goes through, then hand the background the
  // password that was IN THE BOX at that moment — generated by Rekey or typed by the user, it
  // makes no difference. This is the half that was missing: generate-&-fill wrote the vault
  // optimistically the instant you clicked it, and a password you typed yourself was never seen
  // at all, so changing a password twice left the vault holding one that no longer worked.
  //
  // Fail closed, like login capture: nothing is committed until classifyChangeOutcome says the
  // site took it. A visible rejection, or no verdict inside the deadline, saves nothing.
  const watchChangeSave = (cf) => {
    if (!cf || !cf.newPass || cf.newPass.__rekeyChangeWatched) return;
    cf.newPass.__rekeyChangeWatched = true;
    const scope = cf.form || document;
    // `done` ends ONE change, not the page. chess.com (Alex, 1 Dec 2026 6:44 PM): three changes on
    // the same settings page without a reload. Rekey watched the first, then stopped listening, so
    // the next change was never saved and the following sign-in filled a dead password.
    let armed = false, done = false, pending = null, expired = false, lastSent = '';
    const rearm = () => { armed = false; done = false; pending = null; };

    const send = (cred, accepted) => {
      if (done || !cred || !cred.password) return;
      done = true;
      lastSent = cred.password;
      setTimeout(rearm, 1500); // ready for the next change on this page
      try {
        chrome.runtime.sendMessage({
          type: 'rekey_password_changed', host: hostOf(),
          password: cred.password, current: cred.current, username: cred.username, accepted: !!accepted,
        }, (r) => {
          if (chrome.runtime.lastError) return;
          if (r && r.changed) showChangeSavedNotice(r);
          else if (r && r.locked) showChangeLockedNotice();
        });
      } catch (_) {}
    };
    // Park the change the moment the save is clicked, in case the page reloads before the site's
    // answer can be seen here (classic POST forms). The next page decides. Sent at click time, not
    // from pagehide: Chrome can drop a message sent while the page unloads, and on 1 of 4 test runs
    // it did (2 Oct 2026). Never writes the vault (invariant 1, Aug 13 2026).
    // Resolves once the background has the parked copy (or after 2.5 s, or on any error).
    let parkAck = null, armedAt = 0, viaFormSubmit = false, verdictNow = () => 'pending';
    // Did the page leave because a FORM was submitted (classic POST: the next page decides) or
    // because the user went somewhere else after a fetch-based save (nothing will decide)?
    try { if (window.navigation) window.navigation.addEventListener('navigate', (e) => { if (e.formData) viaFormSubmit = true; }); } catch (_) {}
    const park = (cred) => {
      if (!cred || !cred.password) return Promise.resolve(false);
      parkAck = new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 2500);
        try {
          chrome.runtime.sendMessage({
            type: 'rekey_change_tentative', host: hostOf(), t: armedAt || Date.now(),
            password: cred.password, current: cred.current, username: cred.username,
          }, (r) => { clearTimeout(t); resolve(!chrome.runtime.lastError && !!(r && r.ok)); });
        } catch (_) { clearTimeout(t); resolve(false); }
      });
      return parkAck;
    };
    // After an unconfirmed save, a late "password changed" message still upgrades it to confirmed.
    const upgradeLater = (cred, freshSuccess, stopObs) => {
      const until = Date.now() + 60000;
      const look = () => {
        let ok = false;
        try { ok = freshSuccess() || cc.classifyChangeOutcome(document, cf) === 'success'; } catch (_) {}
        if (ok) {
          stopObs();
          try { chrome.runtime.sendMessage({ type: 'rekey_password_changed', host: hostOf(), password: cred.password, current: cred.current, username: cred.username, accepted: true }, () => { void chrome.runtime.lastError; }); } catch (_) {}
          return;
        }
        if (Date.now() > until) { stopObs(); return; }
        setTimeout(look, 500);
      };
      setTimeout(look, 500);
    };
    // The page stayed and the site said no (or never answered): drop the parked copy quietly,
    // the site's own error is on screen.
    const unpark = () => {
      try { chrome.runtime.sendMessage({ type: 'rekey_change_settle', host: hostOf(), verdict: 'failure' }); } catch (_) {}
    };

    // An identifier shown on the page, if there is one. Change forms usually have none, and the
    // background matches on the current password instead, so this is only a hint.
    const pageUser = () => {
      try {
        const u = (cf.form || document).querySelector('input[type="email"], input[autocomplete~="email"], input[autocomplete~="username"]');
        return u && u.value ? String(u.value).trim() : '';
      } catch (_) { return ''; }
    };

    const readFields = () => {
      const password = cf.newPass && cf.newPass.value ? String(cf.newPass.value) : '';
      if (!password) return null;                                              // nothing typed
      if (cf.confirm && cf.confirm.value && cf.confirm.value !== password) return null; // mismatch
      return { password, current: (cf.current && cf.current.value) ? String(cf.current.value) : '', username: pageUser() };
    };

    // Save pressed again while the first save is still being judged. The site often takes the
    // first and refuses the second ("current password is incorrect": it already changed), and that
    // error used to make Rekey drop a change that went through (0.1.35 matrix, double-click).
    // 0.1.49: only a second PRESS counts. One press of a normal Save button arrives here as a click and
    // then a submit, and that was read as two saves, so a clear refusal was still saved as unconfirmed.
    let doubleSubmit = false, enterAt = 0;
    const attempt = (press) => {
      if (press && armed && !done && pending && Date.now() - armedAt < 5000) {
        const again = readFields();
        if (again && again.password === pending.password) doubleSubmit = true;
      }
      if (expired || armed || done) return;
      const cred = readFields();
      if (!cred) return;
      // Same password saved a moment ago (Save pressed twice): nothing new to watch.
      if (cred.password === lastSent) return;
      armed = true; pending = cred; doubleSubmit = false;
      // Was a "password changed" message ALREADY on screen before this save? Then on its own it
      // belongs to an earlier change and proves nothing about this one. Remember exactly which
      // elements said it, and watch them: a NEW message element, or the old one being redrawn after
      // this click, is a fresh answer (chess.com re-renders its banner on every Save).
      let before = [];
      try { before = cc.findPasswordChangeSuccessNodes(document); } catch (_) {}
      // Error-styled messages already on screen before this Save. One that APPEARS after it is the
      // site saying no, in any wording (0.1.35 matrix: "Error", "Something went wrong", French).
      let errBefore = [];
      try { errBefore = cc.findStyledErrorNodes(document); } catch (_) {}
      let okBefore = [];
      try { okBefore = cc.findGenericSuccessNodes(document); } catch (_) {}
      const freshGenericOk = () => {
        try { return cc.findGenericSuccessNodes(document).some((n) => !okBefore.includes(n)); } catch (_) { return false; }
      };
      verdictNow = () => {
        let o = 'pending';
        try { o = cc.classifyChangeOutcome(document, cf); } catch (_) {}
        if (freshStyledError() || (o === 'pending' && refusedRule())) return 'failure';
        if (o === 'pending' && (freshSuccess() || freshGenericOk())) return 'success';
        return o;
      };
      // 0.1.49: some sites say no by turning their own rule red, with no sentence at all ("At least one
      // number"). Rekey did the right thing and said nothing, at the moment you most need to know.
      let rulesBefore = [];
      try { rulesBefore = cc.passwordRuleTexts(document, cf.newPass); } catch (_) {}
      const badBefore = cf.newPass.getAttribute && cf.newPass.getAttribute('aria-invalid') === 'true';
      const refusedRule = () => { try { return cc.ruleTurnedRed(rulesBefore) || (!badBefore && cf.newPass.isConnected && cf.newPass.value === pending.password && cf.newPass.getAttribute('aria-invalid') === 'true' ? ' ' : ''); } catch (_) { return ''; } };
      const freshStyledError = () => {
        try { return cc.findStyledErrorNodes(document).some((n) => !errBefore.includes(n)); } catch (_) { return false; }
      };
      const hadSuccess = before.length > 0;
      let redrawn = false, mo = null;
      if (hadSuccess) {
        try {
          mo = new MutationObserver((recs) => {
            for (const r of recs) {
              const n = r.target && r.target.nodeType === 1 ? r.target : (r.target && r.target.parentElement);
              if (n && before.some((b) => b === n || b.contains(n) || n.contains(b))) { redrawn = true; return; }
              for (const a of (r.addedNodes || [])) {
                const el = a.nodeType === 1 ? a : a.parentElement;
                if (el && before.some((b) => b === el || b.contains(el) || el.contains(b))) { redrawn = true; return; }
              }
            }
          });
          mo.observe(document.body || document.documentElement, { subtree: true, childList: true, characterData: true });
        } catch (_) { mo = null; }
      }
      const freshSuccess = () => {
        let now = [];
        try { now = cc.findPasswordChangeSuccessNodes(document); } catch (_) {}
        if (!now.length) return false;
        if (!hadSuccess) return true;
        if (now.some((n) => !before.includes(n))) return true; // a new confirmation element
        return redrawn;                                         // the old one was redrawn by this save
      };
      const stopObs = () => { try { if (mo) mo.disconnect(); } catch (_) {} mo = null; };
      const t0 = Date.now();
      armedAt = t0;
      park(cred);
      // Sites often ask for a one-time code AFTER the save click (Ticketmaster texts one, 4 Oct
      // 2026). The 12 s limit ran out while Alex was typing the code, the watcher gave up, and the
      // new password the site then accepted was never saved. Wait up to 3 minutes; an explicit
      // error still ends it at once.
      const deadline = Date.now() + 180000;
      const tick = () => {
        if (done) return;
        let outcome = 'pending';
        try { outcome = cc.classifyChangeOutcome(document, cf); } catch (_) {}
        const rule = outcome === 'pending' ? refusedRule() : '';
        if (rule || freshStyledError()) outcome = 'failure';
        // The site SAYS it worked while leaving the boxes filled. chess.com (Alex's screen recording,
        // 1 Dec 2026 2:43 PM): "Password changed successfully." under three still-filled boxes. Rekey
        // only looked for the form vanishing or the boxes clearing, waited, and saved nothing, so the
        // next sign-in filled the old password. A fresh success message is the strongest signal there is.
        if (outcome === 'pending' && (freshSuccess() || freshGenericOk())) { stopObs(); send(pending, true); return; }
        // An old confirmation is still up and nothing changed on screen, but the site raised no
        // error either. Save it UNCONFIRMED after a few seconds: the previous password is kept as
        // the fallback, and the next sign-in offers both, so a missed answer can't strand you.
        // Saving nothing here is what locked Alex out of chess.com (1 Dec 2026).
        if (outcome === 'pending' && hadSuccess && Date.now() - t0 > 4000) {
          let err = false;
          try { err = cc.detectPasswordChangeError(document); } catch (_) {}
          const same = cf.newPass && cf.newPass.isConnected && cf.newPass.value === pending.password;
          if (!err && same) { stopObs(); send(pending, false); return; }
        }
        // 0.1.33 (Alex, 2 Dec 2026): the page stayed, the site showed NO error and no success text
        // Rekey recognises. Until now this waited 3 minutes and then saved NOTHING, while the
        // full-reload path in the same situation saves unconfirmed. Five releases taught Rekey one
        // more site's success wording each; any site worded differently still lost the new password.
        // Now: 6 s with no visible error = save it unconfirmed (previous password kept as fallback,
        // sign-in card offers "Use previous password"), then keep watching so a late success
        // message upgrades it to confirmed.
        if (outcome === 'pending' && Date.now() - t0 > 6000) {
          let err = false;
          try { err = cc.detectPasswordChangeError(document); } catch (_) {}
          if (!err) { const cred = pending; send(cred, false); upgradeLater(cred, freshSuccess, stopObs); return; }
        }
        if (outcome === 'success') {
          // The form usually disappears a moment BEFORE the site draws its confirmation.
          // Shopify (4 Oct 2026) closed its Change-password modal, then showed "Password changed",
          // so Rekey checked too early and saved the new password as "never confirmed". Give the
          // message up to 2.5 s to appear before deciding.
          const until = Date.now() + 2500;
          const confirm = () => {
            let said = false;
            try { said = cc.detectPasswordChangeSuccess(document); } catch (_) {}
            if (said || Date.now() > until) { send(pending, said); return; }
            setTimeout(confirm, 250);
          };
          confirm();
          return;
        }
        // Rejected, or no answer in time → save nothing, and disarm so a corrected retry
        // (the usual next move after "your current password is incorrect") is watched too.
        // An error after a double Save is ambiguous: the first may have gone through. Keep it
        // unconfirmed (previous password kept, and offered at sign-in) rather than lose it.
        if (outcome === 'failure' && doubleSubmit) { stopObs(); send(pending, false); return; }
        if (outcome === 'failure' || Date.now() > deadline) { stopObs(); armed = false; unpark(); if (outcome === 'failure') showChangeRejectedNotice(rule.trim()); return; }
        setTimeout(tick, 400);
      };
      setTimeout(tick, 600);
    };

    // Three ways a save gets triggered. The last two are the submit-less gap: a change form's
    // button is very often a plain <button> with no type="submit" that posts over fetch, which
    // is the same class of bug that used to lose JS/SPA logins before v0.1.2.
    // Hold a classic (full-reload) submit until the background confirms it has the parked change.
    // gitea.com, 2 Dec 2026 12:12 AM: the site took the new password, the page reloaded, and Rekey
    // saved nothing. The park message was sent at click time but the page left before Chrome's
    // sleeping service worker woke up to take it, so the next page found nothing to settle. The
    // test lab never saw it because its service worker was always awake. The submit is replayed
    // with the same button the moment the ack lands (normally a few ms, never more than 2.5 s).
    let releasing = false;
    const onSubmit = (e) => {
      if (releasing) return;
      attempt();
      const form = e.target;
      if (!armed || done || !parkAck || !form || form.tagName !== 'FORM' || form !== cf.form) return;
      if (e.defaultPrevented) return; // the site handles it itself (fetch); the page stays
      const submitter = e.submitter || null;
      e.preventDefault(); e.stopImmediatePropagation();
      parkAck.then(() => {
        releasing = true; viaFormSubmit = true;
        try {
          if (form.requestSubmit) form.requestSubmit(submitter && submitter.form === form ? submitter : undefined);
          else form.submit();
        } catch (_) { try { form.submit(); } catch (__) {} }
        setTimeout(() => { releasing = false; }, 0);
      });
    };
    // On the document in the capture phase, so the hold runs before any site handler on the form.
    try { document.addEventListener('submit', (e) => { if (!cf.form || e.target === cf.form) onSubmit(e); }, true); } catch (_) {}
    document.addEventListener('click', (e) => {
      try {
        const path = (e.composedPath && e.composedPath()) || [];
        // Rekey's own card is not the site's Save ("Fill current + new" matched the save words).
        if (path.some((n) => n && n.id === 'rekey-prompt')) return;
        const t = path[0] || e.target;
        if (cc.changeSaveControlFor(t)) attempt(!(e.detail === 0 && Date.now() - enterAt < 150)); // Enter also clicks the button
      } catch (_) { /* never break the page */ }
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      try {
        const t = (e.composedPath && e.composedPath()[0]) || e.target;
        if (t === cf.newPass || t === cf.confirm || t === cf.current) { attempt(!e.repeat); enterAt = Date.now(); }
      } catch (_) {}
    }, true);
    // A classic change form navigates away on save, so the poll above never gets a turn.
    // Belt and braces: park again on the way out (same value, so harmless if the first arrived).
    // 0.1.33: if the page stayed for 6 s+ after Save (so this is not the save's own reload) and
    // the tab is now closing or navigating away (Log Out, another site), commit it directly,
    // unconfirmed. A parked copy only gets settled by a next page on the SAME site within 2 min,
    // so closing the tab or leaving the site used to lose it.
    // 0.1.35: a fetch-based save (the page stayed) and then the user leaves within seconds: nothing
    // on the next page will ever settle a parked copy, so it was lost (matrix leave1s on "Saved!"
    // toast, silent and SPA sites). Commit it now unless the site already said no. A classic form
    // submit is still left to the page it lands on, which can see the site's answer.
    window.addEventListener('pagehide', () => {
      if (!armed || done || !pending) return;
      const v = verdictNow();
      if (v === 'failure') return;
      park(pending);
      if (viaFormSubmit && !(armedAt && Date.now() - armedAt > 6000)) return;
      send(pending, v === 'success');
    }, { once: true });
    setTimeout(() => { expired = true; }, 600000); // stop watching after 10 min
  };

  // Offer a generated password on a change form, and watch it either way.
  const offerChangePassword = async (cf) => {
    // Watch FIRST. The watcher has to run whether or not the user takes Rekey's suggestion —
    // typing your own password here is exactly the case that used to be lost silently.
    watchChangeSave(cf);
    const fillGenerated = () => new Promise((resolve) => {
      try {
        // Generate only. Unlike the reset/signup path this deliberately does NOT write the
        // vault yet: the site hasn't accepted the change, and a password stored before the
        // site takes it is how you end up locked out of your own account.
        chrome.runtime.sendMessage({ type: 'rekey_generate_password', host: hostOf(), ...boxLimits(cf.newPass) }, (r) => {
          if (chrome.runtime.lastError) { resolve({ ok: false, message: "Rekey isn't responding, reload the page and try again." }); return; }
          if (!r || !r.ok) { resolve({ ok: false, locked: !!(r && r.locked) }); return; }
          // Never the current-password box (F3): only the new one and its confirm.
          const a = af.setFieldValue(cf.newPass, r.password);
          const b = cf.confirm ? af.setFieldValue(cf.confirm, r.password) : true;
          resolve({ ok: a && b, message: (a && b) ? '' : "Couldn't fill the new-password field on this page." });
        });
      } catch (_) { resolve({ ok: false }); }
    });
    // The saved login for this site, if there is one. 1Password, Bitwarden and Proton Pass all
    // fill the CURRENT password box on a change form from the saved login; Rekey made you paste it
    // (Alex, Row 11 Rekey block, 2 Oct 2026 7:08 PM). The F3 rule is unchanged: a GENERATED password
    // never goes in the current box. Only the saved one does, and only when you click.
    const savedLogin = (accountId) => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'rekey_lookup', host: hostOf(), accountId }, (r) => {
          resolve(!chrome.runtime.lastError && r && r.found && r.secret ? r : null);
        });
      } catch (_) { resolve(null); }
    });
    const fillCurrent = (saved) => {
      if (!cf.current || !saved || !saved.secret) return false;
      // Re-find at click time: React pages can swap the box after the scan.
      const fresh = cc.findChangePasswordForm(document);
      const box = (fresh && fresh.current) || cf.current;
      return af.setFieldValue(box, saved.secret);
    };
    const showReal = async () => {
      const saved = await savedLogin();
      const many = saved && saved.others && saved.others.length > 1, whose = async (id) => (await savedLogin(id || saved.id)) || saved; // asked again at the press, see showLoginOffer
      if (!saved || !cf.current) {
        prompt.showFillPrompt({
          title: 'Use a new strong password?', site: hostOf(), anchor: cf.newPass,
          sub: 'Rekey fills the new-password boxes and saves it once the site accepts the change.',
          actionLabel: 'Generate & fill', doneText: 'Filled',
          onFill: fillGenerated,
        });
        return;
      }
      prompt.showFillPrompt({
        title: many ? 'Change the password for which login?' : 'Change your password?', site: hostOf(), anchor: cf.current,
        choices: many ? saved.others.map((o) => ({ id: o.id, label: o.username || 'No username saved', note: o.title })) : undefined,
        sub: `${saved.username ? saved.username + ': ' : ''}Rekey fills your current password from your saved login. The new one is saved once the site accepts it.`,
        actionLabel: 'Fill current + new', doneText: 'Filled. Click the site\'s change button.',
        onFill: async (id) => {
          if (!fillCurrent(await whose(id))) return { ok: false, message: "Couldn't fill the current-password box on this page." };
          return fillGenerated();
        },
        action2Label: 'Fill current only',
        onAction2: async (id) => (fillCurrent(await whose(id))
          ? { ok: true, doneText: 'Current filled. Type or paste your new password.' }
          : { ok: false, message: "Couldn't fill the current-password box on this page." }),
      });
    };
    if (await isUnlocked()) { showReal(); return; }
    // Locked: the watcher can't write the vault, so nudge before the user saves rather than
    // after, when the old password is already gone.
    prompt.showFillPrompt({
      title: 'Unlock Rekey to save this password change', site: hostOf(), anchor: cf.newPass,
      sub: 'Then this card can make a password and fill it in.',
      actionLabel: 'Unlock Rekey', doneText: 'Unlock Rekey in the window that opened.', link: NEVER,
      onFill: openRekey,
    });
    const deadline = Date.now() + 120000;
    const poll = async () => {
      if (await isUnlocked()) { showReal(); return; }
      if (Date.now() < deadline) setTimeout(poll, 2000);
    };
    setTimeout(poll, 2000);
  };

  // Everything that puts a saved login into this page. Used by the on-page card, and by Fill in the
  // pop-up, the shortcut and the right-click menu. `res` is a lookup answer.
  const fillerFor = (res, login) => {
    // Re-find fields at click time: on SPA logins the password box can be replaced
    // after the initial scan, leaving a stale ref (email fills, password doesn't).
    const fillOnce = (secret) => {
      window.__rekeyLastFillAt = Date.now();
      const fresh = af.findLoginFields(document) || login;
      if (fresh.user && res.username && !fresh.user.readOnly && fresh.user.value !== res.username) af.setFieldValue(fresh.user, res.username);
      return fresh.pass ? af.setFieldValue(fresh.pass, secret) : false;
    };
    // Canva-style sites re-render the password box when it gets focus, so Rekey's value landed in
    // a box that was already gone and the new one stayed empty ("Fill only left the password field
    // empty and the prompt open", open since 0.1.14; two-step e2e, case C). Check the box that is on
    // the page a moment later and fill it again if it is not the one we filled.
    const landed = (secret) => { const now = af.findLoginFields(document); return !!(now && now.pass && now.pass.value === secret); };
    const fillSure = (secret, arm) => new Promise((resolve) => {
      let ok = fillOnce(secret);
      let tries = 0;
      const check = () => {
        if (landed(secret)) { ok = true; done(); return; }
        if (tries++ >= 3) { ok = false; done(); return; }
        fillOnce(secret); setTimeout(check, 150);
      };
      // Arm the F1 guard: if this saved password is wrong, a sign-in error moments from now flags it
      // 'suspect' so Rekey stops re-filling a known-bad password. Only for the STORED secret.
      const done = () => {
        if (ok && arm) { try { chrome.runtime.sendMessage({ type: 'rekey_filled_saved', host: hostOf(), username: res.username || '' }); } catch (_) {} }
        resolve(ok);
      };
      setTimeout(check, 80);
    });
    // Fill, then press the site's own sign-in button. If Rekey can't find a button it is sure
    // about, it stops at filling and says so: better one more click than a wrong one.
    // Some sites ignore a click that a program makes (RBC, 3 Nov 2026: Rekey's click turned the
    // button into "Loading" and nothing else happened, until Alex clicked it himself). Rekey learns
    // those sites: after one ignored click it only fills there and leaves the button to you.
    const NO_AUTO = 'rekeyNoAutoSubmit';
    // Seen in a real capture, so no need to make the user hit it once first.
    const KNOWN_IGNORE_AUTO_CLICK = ['secure.royalbank.com'];
    const siteIgnoresAutoClick = () => new Promise((r) => {
      if (KNOWN_IGNORE_AUTO_CLICK.includes(hostOf())) { r(true); return; }
      try { chrome.storage.local.get(NO_AUTO, (o) => { void chrome.runtime.lastError; r(!!(((o && o[NO_AUTO]) || {})[hostOf()])); }); } catch (_) { r(false); }
    });
    const learnIgnoresAutoClick = () => {
      try { chrome.storage.local.get(NO_AUTO, (o) => { const m = (o && o[NO_AUTO]) || {}; m[hostOf()] = Date.now(); chrome.storage.local.set({ [NO_AUTO]: m }); }); } catch (_) {}
    };
    const IGNORED_MSG = { title: 'This site ignored Rekey\'s click', site: hostOf(),
      sub: 'Your password is filled in. Press the site\'s sign-in button yourself. Next time Rekey will only fill here.',
      actionLabel: 'OK', hideSkip: true, onAction: () => ({ ok: true, doneText: 'Got it' }) };
    // Watch the click Rekey just made. Ignored if: you click the same button yourself within 8 s
    // while still on this page, or 6 s later the page is unchanged with the password still filled
    // and no error shown.
    const watchAutoClick = (btn) => {
      const url = location.href; let left = false; let learned = false;
      const learn = (showCard) => {
        if (learned) return; learned = true; learnIgnoresAutoClick();
        if (showCard) { try { prompt.showPrompt(IGNORED_MSG); } catch (_) {} } // setupAutofill only runs where UI is allowed
      };
      const onClick = (e) => {
        try {
          if (!e.isTrusted || left) return;
          const path = (e.composedPath && e.composedPath()) || [];
          if (path.some((n) => n && n.id === 'rekey-prompt')) return; // Rekey's own card
          // RBC swaps its button for a new "Loading" one, so "the same button" is any sign-in
          // control in the same form, or one that looks like a submit control.
          const t = path[0] && path[0].nodeType === 1 ? path[0] : e.target;
          const c = t && t.closest ? t.closest('button, input[type="submit"], input[type="button"], [role="button"]') : null;
          if (!c) return;
          const form = btn.form || (c.form || null);
          if (c === btn || (btn.contains && btn.contains(c)) || (form && c.form === form) || ccSubmitControl(c)) learn(false);
        } catch (_) {}
      };
      document.addEventListener('click', onClick, true);
      window.addEventListener('pagehide', () => { left = true; }, { once: true });
      setTimeout(() => document.removeEventListener('click', onClick, true), 8000);
      setTimeout(() => {
        try {
          if (left || learned || location.href !== url) return;
          const now = af.findLoginFields(document);
          if (now && now.pass && now.pass.value && !cc.detectLoginError(document)) learn(true);
        } catch (_) {}
      }, 6000);
    };
    const fillAndSubmit = (secret) => new Promise(async (resolve) => {
      if (!(await fillSure(secret, true))) { resolve({ ok: false, message: "Couldn't fill the password field on this page." }); return; }
      setTimeout(async () => { // let the site's form code register the filled values first
        const fresh = af.findLoginFields(document) || login;
        const btn = fresh && fresh.pass ? af.findSubmitControl(fresh.pass, document) : null;
        if (btn && await siteIgnoresAutoClick()) {
          try { btn.focus(); } catch (_) {}
          resolve({ ok: true, doneText: 'Filled. This site needs you to press its sign-in button.' }); return;
        }
        if (btn) {
          try { noteLoginSubmitted(); btn.click(); watchAutoClick(btn); resolve({ ok: true, doneText: 'Signing you in' }); return; } catch (_) { /* fall through */ }
        }
        resolve({ ok: true, doneText: 'Filled. Press the site\'s sign-in button.' });
      }, 250);
    });
    return { fillSure, fillAndSubmit };
  };

  // Show the saved-login prompt for a lookup result: fill it if saved, or offer to save if not.
  const showLoginOffer = (res, login) => {
    if (res.found) {
      const mine = fillerFor(res, login);
      // 0.1.49: another login of yours for this site was picked on the card. Its password is only
      // asked for now, and the background checks again that it belongs to this address.
      // The same goes for the one shown: this card can be drawn a moment before a password you just changed
      // is saved (change it, log out at once), and Fill then put the old one in. So it asks at the press.
      const using = async (id, run) => {
        id = id || res.id;
        const other = id ? await askBg({ type: 'rekey_lookup', accountId: id }) : res;
        if (id === res.id && !(other && other.found)) return other && other.unlocked === false ? { ok: false, locked: true } : run(mine, res);
        if (!other || !other.found || (other.id !== id && id !== res.id)) return { ok: false, message: "Couldn't get that login. Open Rekey and try from there." };
        return run(fillerFor(other, login), other);
      };
      const many = res.others && res.others.length > 1;
      // We have this login saved → offer to fill it. When the stored password came from a
      // rotation the site never confirmed, say so and keep the proven one one click away.
      prompt.showFillPrompt({
        title: many ? 'Which login?' : 'Fill your saved login?', site: hostOf(),
        sub: res.pending
          ? `${res.username ? res.username + ': ' : ''}this password was changed but never confirmed here. If it's refused, use the previous one.`
          : (res.username || ''),
        choices: many ? res.others.map((o) => ({ id: o.id, label: o.username || 'No username saved', note: o.id === res.id && res.pending ? 'Password changed, not confirmed yet' : o.title })) : undefined,
        anchor: login && login.pass,
        // One click to fill AND sign in (29 Sep 2026, matching 1Password's bar). Not while a
        // rotation is pending: there the user may need the previous password, so keep that choice.
        actionLabel: res.pending ? 'Fill' : 'Fill & sign in',
        doneText: 'Filled',
        onFill: (id) => using(id, (f, o) => (o.pending ? f.fillSure(o.secret, true).then((ok) => ({ ok })) : f.fillAndSubmit(o.secret))),
        action2Label: (res.pending && res.altSecret) ? 'Use previous password' : (res.pending ? undefined : 'Fill only'),
        onAction2: (res.pending && res.altSecret)
          ? () => using(null, (f, o) => f.fillSure(o.altSecret || res.altSecret, false)).then((ok) => (ok && typeof ok === 'object' ? ok : { ok, doneText: 'Filled the previous password' }))
          : (res.pending ? undefined : (id) => using(id, (f, o) => f.fillSure(o.secret, true).then((ok) => ({ ok })))),
      });
    } else if (res.quiet) {
      // 0.1.48: archived, or set to never fill. Already saved, so there is nothing to offer.
    } else if (res.suspect) {
      // Flagged on an EARLIER visit, not just now: say so (Loganix run, 28 Sep 9:12 PM, 1:03,
      // showed "The site rejected..." on a fresh page before anything had been filled).
      showRejectedNotice(res.suspect, !res.suspect.recent);
    } else if (res.link) {
      // Cross-domain: this looks like the sign-in page for a saved account (the referrer that
      // sent us here matches that account's domain). Ask the user to confirm the link, Rekey
      // NEVER links on its own. On confirm we remember this host, then fill the saved login.
      prompt.showFillPrompt({
        title: `Fill your ${res.link.site} login here?`, site: hostOf(), anchor: login && login.pass,
        sub: `This looks like the sign-in page for ${res.link.site}${res.link.username ? ' (' + res.link.username + ')' : ''}. Link it so Rekey fills it here from now on.`,
        actionLabel: 'Fill & remember', doneText: 'Filled & linked',
        onFill: () => new Promise((resolve) => {
          try {
            // 1) remember the link, 2) re-look-up (now matches via loginHosts), 3) fill.
            chrome.runtime.sendMessage({ type: 'rekey_link_host', host: hostOf(), accountId: res.link.accountId }, () => {
              chrome.runtime.sendMessage({ type: 'rekey_lookup', host: hostOf() }, (r2) => {
                if (chrome.runtime.lastError || !r2 || !r2.found) { resolve({ ok: false, message: "Linked, but couldn't fill here, open Rekey and try again." }); return; }
                const fresh = af.findLoginFields(document) || login;
                if (fresh.user && r2.username) af.setFieldValue(fresh.user, r2.username);
                const ok = fresh.pass ? af.setFieldValue(fresh.pass, r2.secret) : false;
                if (ok) { try { chrome.runtime.sendMessage({ type: 'rekey_filled_saved', host: hostOf(), username: r2.username || '' }); } catch (_) {} }
                resolve({ ok, message: ok ? '' : "Couldn't fill the password field on this page." });
              });
            });
          } catch (_) { resolve({ ok: false }); }
        }),
      });
    } else {
      // Unlocked but this site isn't saved yet → proactively offer to save it, so users don't
      // have to remember. "Save on sign-in" arms it for the next successful login; "Save now" is
      // the manual fallback for sites whose success signal Rekey can't detect (SPA auth flows,
      // signup→verify→login redirects), it saves whatever's typed in the fields right now.
      prompt.showFillPrompt({
        title: 'Save this login to Rekey?', site: hostOf(), anchor: login && login.pass,
        sub: "Rekey saves it once you've signed in. Already typed it? Save now.",
        actionLabel: 'Save on sign-in', doneText: 'Rekey will save it after you sign in', link: NEVER,
        onFill: () => { try { chrome.runtime.sendMessage({ type: 'rekey_arm_save', host: hostOf() }); } catch (_) {} },
        action2Label: 'Save now',
        onAction2: () => new Promise((resolve) => {
          const fresh = af.findLoginFields(document) || login;
          const user = fresh && fresh.user && fresh.user.value ? String(fresh.user.value).trim() : '';
          const pass = fresh && fresh.pass && fresh.pass.value ? String(fresh.pass.value) : '';
          if (!pass) { resolve({ ok: false, message: 'Type your password in the field first, then hit Save now.' }); return; }
          try {
            chrome.runtime.sendMessage({ type: 'rekey_save_capture', host: hostOf(), username: user, password: pass }, (r) => {
              if (chrome.runtime.lastError) { resolve({ ok: false }); return; }
              resolve({ ok: !!(r && r.ok !== false), doneText: 'Saved to Rekey' });
            });
          } catch (_) { resolve({ ok: false }); }
        }),
      });
    }
  };

  // Look up this host's saved login and offer to fill/save it. If the vault is LOCKED we can't
  // read it, so proactively nudge the user to unlock first (they'd otherwise get no help on a
  // login page), then, once unlocked, re-look-up and swap in the real fill/save offer. Mirrors
  // the signup-page unlock nudge so a locked vault is never a silent dead end.
  const lookupAndOffer = (login) => {
    chrome.runtime.sendMessage({ type: 'rekey_lookup', host: hostOf(), referrer: document.referrer }, async (res) => {
      if (chrome.runtime.lastError || !res) return;
      if (res.unlocked) { showLoginOffer(res, login); return; }
      // Locked → nudge to unlock, then retry the lookup once the vault opens.
      if (await quietHere()) return;
      prompt.showFillPrompt({
        title: 'Unlock Rekey to fill your saved login', site: hostOf(), anchor: login && login.pass,
        sub: 'Then this card fills in your login, if one is saved.',
        actionLabel: 'Unlock Rekey', doneText: 'Unlock Rekey in the window that opened.', link: NEVER,
        onFill: openRekey,
      });
      const deadline = Date.now() + 120000;
      const poll = async () => {
        if (await isUnlocked()) { // vault opened → get the real answer and offer it
          try { chrome.runtime.sendMessage({ type: 'rekey_lookup', host: hostOf(), referrer: document.referrer }, (r2) => {
            if (!chrome.runtime.lastError && r2 && r2.unlocked) showLoginOffer(r2, login);
          }); } catch (_) {}
          return;
        }
        if (Date.now() < deadline) setTimeout(poll, 2000);
      };
      setTimeout(poll, 2000);
    });
  };

  // 0.1.49: the page asks for a login code and Rekey has it. Shown to copy, never typed in for you.
  const codeBox = () => af.deepQueryAll(document, 'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="totp" i], input[name*="2fa" i], input[id*="2fa" i], input[name*="mfa" i], input[name*="authenticator" i]').find((el) => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'checkbox' && el.type !== 'radio' && rendered(el) && af.isOnScreen(el)) || null;
  const spaced = (c) => (c.length === 6 ? c.slice(0, 3) + ' ' + c.slice(3) : c);
  const showCode = (r, anchor) => prompt.showPrompt({
    title: 'Your login code', site: r.site, sub: r.username, anchor, timeoutMs: 90000,
    code: { text: spaced(r.code), left: r.left, next: async () => { const n = await askBg({ type: 'rekey_code', accountId: r.id }); return n && n.ok ? { text: spaced(n.code), left: n.left } : null; } },
    actionLabel: 'Copy code',
    onAction: async () => { const now = await askBg({ type: 'rekey_code', accountId: r.id }); const ok = now && now.ok && await copyText(now.code); return ok ? { ok: true, doneText: `Copied ${spaced(now.code)}` } : { ok: false, message: "Couldn't copy it. Open Rekey and copy it there." }; },
  });

  const scan = () => {
    if (location.href !== curUrl) { curUrl = location.href; offered = new Set(); errorFired = false; } // new page → fresh offers

    if (!offered.has('code')) {
      const box = codeBox();
      if (box && !af.findLoginFields(document)) { offered.add('code'); askBg({ type: 'rekey_code' }).then((r) => { if (r && r.ok && box.isConnected) showCode(r, box); }); }
    }

    // F1: a sign-in error is now showing, including an in-place SPA error that never reloads
    // the page (e.g. RegFox's "Invalid email or password"). Tell the background: it drops any
    // buffered capture AND, if we just filled a SAVED password here, flags it 'suspect' so we
    // stop re-filling a known-bad password. Fire once per page/route so we don't spam it.
    if (!errorFired && cc.detectLoginError(document)) {
      errorFired = true;
      try { chrome.runtime.sendMessage({ type: 'rekey_forget_recent', host: hostOf() }, (r) => {
        if (!chrome.runtime.lastError && r && r.suspected) showRejectedNotice(r.suspected);
      }); } catch (_) {}
    }

    // A CHANGE-password form (current + new + confirm). Checked before the login and
    // new-password branches, because it is the one shape both of those deliberately reject,
    // which is how a password you changed yourself used to vanish without trace.
    if (!offered.has('changepw')) {
      // Full change forms first; then the one-box kind ("New Password" alone, Ticketmaster).
      let cf = cc.findChangePasswordForm(document);
      if (!cf) { try { cf = af.findSoloChangeForm(document); } catch (_) { cf = null; } }
      if (cf && cf.newPass && af.isOnScreen(cf.newPass)) {
        offered.add('changepw');
        // A one-box change form is not a signup: keep the signup watcher off it, or the same
        // password would be committed down two paths.
        if (!cf.current) offered.add('newpw');
        // Always WATCH the form. Only skip the "Use a new strong password?" suggestion when this
        // page is reporting the result of a change (Codeberg re-renders the same form under
        // "Your password has been updated"), so the suggestion doesn't sit on top of the result.
        let quiet = __rekeyChangeLanding;
        try { quiet = quiet || cc.detectPasswordChangeSuccess(document) || cc.detectPasswordChangeError(document); } catch (_) {}
        if (quiet) watchChangeSave(cf); else offerChangePassword(cf);
      }
    }

    if (!offered.has('login')) {
      const login = af.findLoginFields(document);
      // Don't offer to fill (or save) while the page is showing a sign-in error: the saved
      // password may be exactly the one that just failed, so re-filling it is pointless or
      // misleading (the F1 trap). Wait for a clean form. We DON'T mark 'login' offered here,
      // so once the error clears the prompt can still appear.
      // Two-step sign-ins (email first) often ship the password box pre-rendered but hidden by a CSS
      // class. Offering on it spent the one auto-offer on a card that was taken down at once, so
      // nothing was offered when the box appeared (two-step e2e, case A, 1 Dec 2026). Wait until rendered.
      if (login && login.pass && rendered(login.pass) && !cc.detectLoginError(document)) {
        offered.add('login'); // only AUTO-offer once per page…
        claimedLoginPass = login.pass; // this box is a sign-in box now; the signup branch keeps off it
        try { lookupAndOffer(login); } catch (_) { /* not ready */ }
        // …but let the user re-summon it: focusing the (empty) password field re-offers the
        // fill. The card auto-dismisses after a bit, so without this a dismissed/timed-out
        // prompt would be a dead end with no way to get autofill back short of reloading.
        if (!login.pass.__rekeyLoginFocusBound) {
          login.pass.__rekeyLoginFocusBound = true;
          login.pass.addEventListener('focus', () => {
            // Check a moment later, not during the focus event: Rekey's own fill focuses the box
            // BEFORE it sets the value, so an immediate check saw an empty box and re-offered the
            // card on top of the fill, wiping its "Filled" confirmation (found 3 Nov 2026, RBC).
            setTimeout(() => {
              if (Date.now() - (window.__rekeyLastFillAt || 0) < 2000) return; // Rekey's own fill (see fillOnce)
              const fresh = af.findLoginFields(document);
              if (fresh && fresh.pass && !fresh.pass.value && !cc.detectLoginError(document)) {
                try { lookupAndOffer(fresh); } catch (_) {}
              }
            }, 50);
          });
        }
        return;
      }
    }

    if (!offered.has('newpw')) {
      const nu = af.findNewPasswordFields(document);
      // 0.1.21: never on a sign-in box. After a rejected password the login branch above steps
      // aside, and this one then offered "Fill a new strong password?" on Microsoft's sign-in page.
      let signInBox = false;
      try { const lg = af.findLoginFields(document); signInBox = !!(lg && lg.pass) && !!cc.detectLoginError(document); } catch (_) {}
      // Only offer when the field is actually visible on screen, not a hidden/background
      // signup form that some sites keep pre-rendered in the DOM.
      // 0.1.41: one box, one card. If the login branch already offered on this very box, it is a
      // sign-in box, whatever a later check thinks (last.fm: the signup card replaced the Fill card).
      if (nu && !nu.confirm && nu.newPass === claimedLoginPass) signInBox = true;
      if (!signInBox && nu && nu.newPass && af.isOnScreen(nu.newPass)) {
        offered.add('newpw');
        offerGenerate(nu); // unlocked → offer directly; locked → nudge to unlock first, then auto-swap
        // Let the user re-summon it: focusing the (still-empty) new-password field re-offers,
        // so dismissing the card or accidentally clicking away isn't a dead end.
        if (!nu.newPass.__rekeyFocusBound) {
          nu.newPass.__rekeyFocusBound = true;
          // Not on Rekey's own fill: it focuses the box before typing, so the box is still empty here and
          // the card re-opened over "Filled" (chess.com reset page, 1 Dec 2026).
          nu.newPass.addEventListener('focus', () => setTimeout(() => {
            if (Date.now() - (window.__rekeyLastFillAt || 0) < 2000) return;
            if (!nu.newPass.value) offerGenerate(nu);
          }, 50));
        }
      }
    }
  };

  // ---- asked for from the pop-up, the shortcut or the right-click menu ----
  // Step one of a two-step sign-in shows only the email box.
  const userBox = () => af.deepQueryAll(document, 'input[autocomplete~="username"], input[autocomplete~="email"], input[type="email"], input[name="username" i], input[name="email" i], input[name="login" i], input[id="login_field"]').find((el) => !el.disabled && !el.readOnly && rendered(el) && af.isOnScreen(el)) || null;
  __rekeyDo = {
    page: () => { const l = af.findLoginFields(document); return { login: l && l.pass && rendered(l.pass) ? 'full' : userBox() ? 'user' : '', code: !!codeBox(), change: !!cc.findChangePasswordForm(document), fields: af.deepQueryAll(document, 'input, select').length }; },
    async fill({ accountId, submit, ask }) {
      const l = af.findLoginFields(document), box = l && l.pass ? null : userBox(); if (!(l && l.pass) && !box) return null;
      const res = await askBg({ type: 'rekey_lookup', accountId }); if (!res) return { ok: false };
      if (!res.found) return { ok: false, locked: res.unlocked === false, message: 'Nothing saved for this address.' };
      if (!accountId && ask && res.others && res.others.length > 1 && l) { showLoginOffer(res, l); return { ok: true, asked: true }; }
      window.__rekeyLastFillAt = Date.now();
      if (box) return { ok: !!res.username && af.setFieldValue(box, res.username), user: true };
      const f = fillerFor(res, l); prompt.dismissPrompt(); offered.add('login');
      return submit && !res.pending ? f.fillAndSubmit(res.secret) : f.fillSure(res.secret, true).then((ok) => ({ ok, message: ok ? '' : "Couldn't fill the password box on this page." }));
    },
    // Right-click in any box. Fills that box, and its "repeat" box when there is one.
    async make() {
      const el = __rekeyLastRight; if (!el || el.tagName !== 'INPUT') return { ok: false };
      const nu = af.findNewPasswordFields(document), pair = nu && nu.newPass === el ? nu.confirm : null;
      const r = await askBg({ type: 'rekey_generate_password', ...boxLimits(el) }); if (!r || !r.ok) return { ok: false, locked: !!(r && r.locked) };
      window.__rekeyLastFillAt = Date.now(); const ok = af.setFieldValue(el, r.password) && (!pair || af.setFieldValue(pair, r.password));
      if (nu && nu.newPass === el) watchSignupSubmit(nu, r.password);
      prompt.showPrompt({ title: ok ? 'Filled a new password' : "Couldn't fill this box", site: hostOf(), sub: ok ? "It's also in Rekey under Generator, in case this page doesn't save it." : 'Copy one from Rekey instead, under Generator.', actionLabel: 'Copy it too', hideSkip: false, onAction: async () => ((await copyText(r.password)) ? { ok: true, doneText: 'Copied' } : { ok: false }) });
      return { ok };
    },
    async code() {
      const r = await askBg({ type: 'rekey_code' });
      if (r && r.ok) showCode(r, null); else prompt.showPrompt({ title: r && r.many ? 'More than one login here has a code' : 'No login code saved for this site', site: hostOf(), sub: r && r.many ? 'Open Rekey and pick the one you need.' : 'You can add its setup code in Rekey, under Edit.', actionLabel: 'OK', hideSkip: true });
      return { ok: true };
    },
    async identity({ fields }) {
      const id = await import(chrome.runtime.getURL('identity-core.js')), plan = id.planIdentityFill(document, id.newProfile('', 'personal', fields || {}));
      // Only this page, never something embedded in it, and only boxes you can see. A page can hide extra
      // ones to collect more than it shows.
      if (window.top !== window) return null;
      const seen = (el) => { const b = el.getBoundingClientRect(), st = getComputedStyle(el); return rendered(el) && b.width > 8 && b.height > 8 && b.right > 0 && b.bottom + window.scrollY > 0 && st.visibility !== 'hidden' && Number(st.opacity) > 0.1; };
      plan.fills = plan.fills.filter((f) => seen(f.el));
      return plan.fills.length ? { ok: true, filled: id.applyIdentityFill(plan) } : null;
    },
  };

  scan();
  try {
    let t = null;
    const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(scan, 400); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  } catch (_) { /* observer unsupported */ }
  setInterval(scan, 1500); // catch SPA route changes that don't mutate the DOM much
}

// Save the account once the signup form is actually submitted AND it goes through (the form
// disappears / the page navigates). If the user never submits, e.g. a signup modal popped up and
// they ignored it, nothing is saved, so no phantom account. Grabs the username from the form at
// submit time (before navigation).
//
// `password` may be null, meaning "whatever the user ends up typing". That is the case when we
// start watching as soon as the signup is recognised, rather than only after a Generate & fill.
function watchSignupSubmit(nu, password) {
  if (!nu || !nu.newPass) return;
  // Watch each field once. A generated fill can arm this after the page-load arm already did.
  if (nu.newPass.__rekeySignupWatched && password == null) return;
  nu.newPass.__rekeySignupWatched = true;
  const form = nu.newPass.form || (nu.newPass.closest && nu.newPass.closest('form'));
  const getUser = () => {
    const scope = form || document;
    let u = scope.querySelector('input[type="email"], input[autocomplete="email"], input[autocomplete="username"]');
    if (!u || !u.value) {
      // Untagged signup: pick the real identifier, never a company/website/name/phone field.
      const cands = [...scope.querySelectorAll('input[type="text"], input:not([type])')];
      const hint = (el) => (((el.getAttribute('name') || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('autocomplete') || '')).toLowerCase());
      const isBad = (el) => /company|organi[sz]ation|\borg\b|website|\burl\b|first.?name|last.?name|\bfname\b|\blname\b|full.?name|phone|\btel\b|address|zip|postal|city|country|coupon|promo/.test(hint(el));
      const looksId = (el) => /e-?mail|user|login|account/.test(hint(el)) || (el.value && String(el.value).includes('@'));
      u = cands.find((t) => t.value && looksId(t) && !isBad(t))
        || cands.filter((t) => t.value && !isBad(t)).pop()
        || u;
    }
    return u && u.value ? String(u.value).trim() : '';
  };
  let done = false, submitted = false, capturedUser = '', capturedPass = password || '', asChange = false;
  const commit = (leaving) => {
    if (done) return; done = true;
    if (!capturedPass) return; // nothing was typed, so there is no account to remember
    // No username anywhere on the form: this is a password CHANGE on a page with no current-password
    // box (Wikipedia's Change credentials, signed in), not a signup. It was parked at submit; on a
    // reload the next page settles it (classifyChangeLanding). Never write from pagehide.
    if (asChange) {
      if (leaving) return;
      try {
        chrome.runtime.sendMessage({ type: 'rekey_password_changed', host: hostOf(), password: capturedPass, current: '', username: '' }, (r) => {
          if (!chrome.runtime.lastError && r && r.changed) showChangeSavedNotice(r);
        });
      } catch (_) {}
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'rekey_save_signup', host: hostOf(), username: capturedUser, password: capturedPass }, (r) => {
        // Saved as a change to an existing login (see saveSignup): say so, with Undo.
        if (!chrome.runtime.lastError && r && r.changed && !r.created) showChangeSavedNotice(r);
      });
    } catch (_) {}
  };
  const onSubmit = () => {
    submitted = true;
    capturedUser = getUser(); // capture now, before any navigation clears the fields
    // Read the password at submit time too, so a password the user typed themselves is saved,
    // not just one Rekey generated.
    if (!password) {
      const live = (nu.newPass && nu.newPass.value) ? String(nu.newPass.value) : '';
      if (live) capturedPass = live;
    }
    if (!capturedUser && capturedPass && !asChange) {
      asChange = true;
      try { chrome.runtime.sendMessage({ type: 'rekey_change_tentative', host: hostOf(), t: Date.now(), password: capturedPass, current: '', username: '' }); } catch (_) {}
    }
    const deadline = Date.now() + 7000;
    const tick = () => {
      if (done) return;
      const stillThere = document.body && document.body.contains(nu.newPass);
      if (!stillThere) { commit(); return; }         // signup form gone → it went through
      if (Date.now() > deadline) { // still on the form → likely failed; don't save
        done = true;
        if (asChange) { try { chrome.runtime.sendMessage({ type: 'rekey_change_settle', host: hostOf(), verdict: 'failure' }); } catch (_) {} }
        return;
      }
      setTimeout(tick, 400);
    };
    setTimeout(tick, 600);
  };
  try { (form || document).addEventListener('submit', onSubmit, true); } catch (_) {}
  // Many SPA signups submit via a button + fetch with no native 'submit' event. Treat a click on
  // the form's submit button as a submit too, so the form-gone / pagehide commit can still fire.
  // Safe against phantoms: commit() still only runs once the form actually vanishes or the page
  // navigates away, never while the form is still sitting there after a validation error.
  //
  // Binding to button[type="submit"] alone was not enough. React and friends render a plain
  // <button> with no type at all and post over fetch, so on those pages NOTHING here ever fired
  // and a freshly generated password was lost without a trace — the same submit-less gap that
  // was fixed for logins in v0.1.2 but never applied to this watcher. Found while tracing why
  // Alex's Spotify password never reached the vault. Delegated at the document, because the
  // button often does not exist yet when we start watching (and can be re-rendered at any time).
  try {
    (form || document).addEventListener('click', (e) => {
      if (submitted) return;
      try {
        const t = (e.composedPath && e.composedPath()[0]) || e.target;
        // Walk up to the button-ish ancestor: the click usually lands on a <span> inside it.
        for (let n = t; n && n.nodeType === 1; n = n.parentElement) {
          if (ccSubmitControl(n)) { onSubmit(); return; }
          if (n === form || n.tagName === 'FORM' || n.tagName === 'BODY') return;
        }
      } catch (_) { /* never break the page */ }
    }, true);
  } catch (_) {}
  // Enter in the new-password (or confirm) box submits on most of those same pages.
  try {
    [nu.newPass, nu.confirm].filter(Boolean).forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !submitted) onSubmit();
    }, true));
  } catch (_) {}
  window.addEventListener('pagehide', () => { if (submitted) commit(true); }, { once: true });
  setTimeout(() => { done = true; }, 180000); // stop watching after 3 min
}

// True while this page is reporting on a change submitted from the previous page, so the
// "Use a new strong password?" card doesn't pop up over the result on the re-rendered form.
let __rekeyChangeLanding = false;

async function settleParkedChangeHere(mod) {
  // 0.1.35: only a change submitted BEFORE this page started loading is this page's to settle.
  // The page a change is submitted FROM was still running this check (its last retry is ~3.7 s
  // after load), picked up its own fresh park, and settled it as it unloaded, before the site's
  // "Incorrect password" page could say no (matrix r_lichess, 2 Dec 2026).
  const pageStart = (performance && performance.timeOrigin) ? performance.timeOrigin : 0;
  const ask = () => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'rekey_change_waiting', host: hostOf() }, (r) => {
        if (chrome.runtime.lastError || !r || !r.waiting) { resolve(false); return; }
        if (r.t && pageStart && r.t > pageStart) { resolve(false); return; }
        resolve(true);
      });
    } catch (_) { resolve(false); }
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Race guard: the leaving page parks the change from `pagehide`, which can reach the service
  // worker after this page has already asked (same race the login path guards against).
  let waiting = await ask();
  if (!waiting) { await sleep(1200); waiting = await ask(); }
  if (!waiting) { await sleep(2500); waiting = await ask(); }
  if (!waiting) return;
  __rekeyChangeLanding = true;
  const deadline = Date.now() + 6000;
  let decided = false;
  const decide = (verdict) => {
    if (decided) return; decided = true;
    try {
      chrome.runtime.sendMessage({ type: 'rekey_change_settle', host: hostOf(), verdict }, (r) => {
        if (chrome.runtime.lastError || !r) return;
        if (r.dropped) showChangeRejectedNotice();
        else if (r.changed) showChangeSavedNotice(r);
        else if (r.locked) showChangeLockedNotice();
      });
    } catch (_) {}
  };
  const tick = () => {
    let v = 'form';
    try { v = mod.classifyChangeLanding(document); } catch (_) {}
    if (v === 'failure' || v === 'success' || v === 'away' || v === 'gone') { decide(v); return; }
    // The change form came back with no message either way. Out of time → keep it, unconfirmed,
    // exactly as 0.1.11 did, so the previous password stays one click away on the sign-in card.
    if (Date.now() > deadline) { decide('form'); return; }
    setTimeout(tick, 400);
  };
  // 0.1.33: leaving this page before the verdict used to strand the parked change (lost after
  // 2 min). Settle it on the way out instead: an error still drops it, anything else keeps it
  // unconfirmed with the previous password one click away.
  window.addEventListener('pagehide', () => {
    if (decided) return;
    let v = 'form';
    try { v = mod.classifyChangeLanding(document); } catch (_) {}
    decide(v === 'failure' ? 'failure' : v === 'success' ? 'success' : 'form');
  }, { once: true });
  setTimeout(tick, 300);
}

async function showChangeSavedNotice(r) {
  const site = (r && r.site) || hostOf();
  const username = (r && r.username) || '';
  const who = username ? username + ': ' : '';
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    const af = await import(chrome.runtime.getURL('autofill-core.js'));
    const undo = () => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'rekey_undo_heal', host: hostOf(), username }, (x) => {
          if (chrome.runtime.lastError || !x || !x.ok) { resolve({ ok: false, message: "Couldn't undo. The saved login changed again, or 10 minutes have passed." }); return; }
          resolve({ ok: true, doneText: 'Put the old password back' });
        });
      } catch (_) { resolve({ ok: false }); }
    });
    // Todoist asks you to sign in again right after the change ("Confirm your account"). This card
    // and the sign-in card share one spot, so when a sign-in box shows up, this card fills it.
    const reauthBox = () => {
      try { const l = af.findLoginFields(document); return l && l.pass && af.isOnScreen(l.pass) ? l : null; } catch (_) { return null; }
    };
    let login = reauthBox();
    for (let i = 0; !login && i < 6; i++) { await new Promise((res) => setTimeout(res, 250)); login = reauthBox(); }
    if (login && !(r && r.created)) {
      p.showPrompt({
        site, hideSkip: true, timeoutMs: 60000,
        title: 'Rekey saved your new password',
        sub: `${who}the site wants you to sign in again. Rekey fills the new password. Undo works for 10 minutes.`,
        actionLabel: 'Fill new password', doneText: "Filled. Click the site's sign-in button.",
        onAction: () => new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage({ type: 'rekey_lookup', host: hostOf() }, (x) => {
              if (chrome.runtime.lastError || !x || !x.found || !x.secret) { resolve({ ok: false, message: "Couldn't read your saved login. Unlock Rekey and try again." }); return; }
              const l = reauthBox() || login;
              if (l.user && !l.user.value && x.username) af.setFieldValue(l.user, x.username);
              resolve({ ok: af.setFieldValue(l.pass, x.secret) });
            });
          } catch (_) { resolve({ ok: false }); }
        }),
        action2Label: 'Undo', onAction2: undo,
      });
      return;
    }
    const base = { site, doneText: ' ', hideSkip: true, timeoutMs: 20000, actionLabel: 'OK', onAction: () => ({ ok: true }) };
    if (r && r.created) {
      p.showPrompt({ ...base, title: 'Rekey saved this login',
        sub: `${who}saved the new password you just set. It wasn't in Rekey before.` });
      return;
    }
    p.showPrompt({ ...base,
      title: 'Rekey saved your new password',
      sub: (r && r.accepted)
        ? `${who}the site accepted the change, and Rekey will fill the new one from now on. Undo works for 10 minutes.`
        : `${who}Rekey will fill the new one from now on and keeps your previous one in case the site didn't take it. Undo works for 10 minutes.`,
      action2Label: 'Undo', onAction2: undo,
    });
  } catch (_) { /* prompt module unavailable */ }
}

async function showChangeRejectedNotice(rule) {
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    p.showPrompt({ site: hostOf(), title: "The site didn't accept the new password",
      sub: (rule ? `It wants: ${rule}. ` : '') + 'Your saved password is unchanged. Fix what the page asks for and try again. Rekey saves the new one once the site takes it.',
      actionLabel: 'Got it', doneText: ' ', hideSkip: true, timeoutMs: 20000, onAction: () => ({ ok: true }) });
  } catch (_) {}
}

async function showChangeLockedNotice() {
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    p.showPrompt({ site: hostOf(), title: 'Rekey is locked, so it could not save your new password',
      sub: 'Unlock Rekey from the toolbar, then sign in here once with the new password and Rekey will update your saved login.',
      actionLabel: 'Got it', doneText: ' ', hideSkip: true, timeoutMs: 30000, onAction: () => ({ ok: true }) });
  } catch (_) {}
}

// On-page notices for the two moments every manager we tested stayed silent (29 Sep 2026):
// the site rejected the password Rekey filled, and Rekey then updated it to the one that worked.
let __rekeyNoticeShown = { rejected: '', healed: 0 };
async function showRejectedNotice(info, earlier) {
  // Once per page: the load check, the error watcher and the login-field lookup can all report it,
  // and clicking into the password box to type the right one must not bring it back.
  if (__rekeyNoticeShown.rejected === location.href) return;
  __rekeyNoticeShown.rejected = location.href;
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    // 0.1.28: if the rejected password came from a change the site never confirmed, the password from
    // BEFORE that change is still in the vault. Offer it, instead of leaving you at the sign-in box.
    const prev = !!(info && info.previous);
    p.showPrompt({
      title: earlier ? 'Your saved password was rejected last time' : 'The site rejected your saved password',
      site: (info && info.site) || hostOf(),
      sub: prev
        ? 'It came from a password change the site may not have taken. Try the password from before the change.'
        : (earlier
          ? "So Rekey won't fill it. Sign in with the right password and Rekey will update your saved login."
          : "Rekey won't fill it here again. Sign in with the right password and Rekey will update your saved login."),
      actionLabel: prev ? 'Use previous password' : 'Got it', doneText: ' ', hideSkip: !prev, timeoutMs: prev ? 60000 : 30000,
      onAction: prev ? () => new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'rekey_fill_previous', host: hostOf() }, async (r) => {
            if (chrome.runtime.lastError || !r || !r.ok) { resolve({ ok: false, locked: !!(r && r.locked), message: "Rekey doesn't have a previous password for this site." }); return; }
            try {
              const af2 = await import(chrome.runtime.getURL('autofill-core.js'));
              const lg = af2.findLoginFields(document);
              if (!lg || !lg.pass) { resolve({ ok: false, message: "Couldn't find the password box on this page." }); return; }
              if (lg.user && r.username && !lg.user.value) af2.setFieldValue(lg.user, r.username);
              const ok = af2.setFieldValue(lg.pass, r.secret);
              resolve({ ok, doneText: 'Filled the previous password. Sign in; Rekey keeps the one that works.' });
            } catch (_) { resolve({ ok: false }); }
          });
        } catch (_) { resolve({ ok: false }); }
      }) : () => ({ ok: true }),
    });
  } catch (_) { /* prompt module unavailable */ }
}
async function showHealedNotice(info) {
  if (Date.now() - __rekeyNoticeShown.healed < 5000) return;
  __rekeyNoticeShown.healed = Date.now();
  const site = (info && info.site) || hostOf();
  const username = (info && info.username) || '';
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    p.showPrompt({
      title: 'Rekey updated your saved password',
      site,
      sub: `${username ? username + ': ' : ''}saved the password you just signed in with, in place of the old one. Undo works for 10 minutes.`,
      actionLabel: 'OK', doneText: ' ', hideSkip: true, timeoutMs: 20000,
      onAction: () => ({ ok: true }),
      action2Label: 'Undo',
      onAction2: () => new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'rekey_undo_heal', host: hostOf(), username }, (r) => {
            if (chrome.runtime.lastError || !r || !r.ok) { resolve({ ok: false, message: "Couldn't undo. The saved login changed again, or 10 minutes have passed." }); return; }
            resolve({ ok: true, doneText: 'Put the old password back' });
          });
        } catch (_) { resolve({ ok: false }); }
      }),
    });
  } catch (_) { /* prompt module unavailable */ }
}

// Show the in-page "Save this login?" toast and wire its buttons to the background,
// which owns the vault key this session and can persist the login without the popup.
async function offerToSave(cred) {
  if (await quietHere()) return;
  try {
    const p = await import(chrome.runtime.getURL('capture-prompt.js'));
    p.showSavePrompt(cred, {
      onSave: () => { try { chrome.runtime.sendMessage({ type: 'rekey_save_capture', ...cred }); } catch (_) {} },
      onDismiss: () => { try { chrome.runtime.sendMessage({ type: 'rekey_forget_capture', host: cred.host, username: cred.username }); } catch (_) {} },
      link: { ...NEVER, run: async () => { askBg({ type: 'rekey_forget_capture', host: cred.host, username: cred.username }); return NEVER.run(); } },
    });
  } catch (_) { /* prompt module unavailable */ }
}

// Handle rotate / learn requests from the extension (used by bulk rotation).
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'rekey_rotate') {
    import(chrome.runtime.getURL('rotate-dom.js'))
      .then((m) => m.rotateInPage(msg.recipe, msg.currentSecret, msg.newSecret))
      .then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, stage: 'error', message: String((e && e.message) || e) }));
    return true; // keep the channel open for the async response
  }
  if (msg && msg.type === 'rekey_learn') {
    import(chrome.runtime.getURL('rotate-dom.js'))
      .then((m) => sendResponse(m.learnRecipe()))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  // 0.1.49. Every frame hears these. A frame with nothing to do stays quiet, and the top page
  // answers a moment later if no other frame did.
  const doing = { rekey_page: (d) => d.page(), rekey_fill_now: (d) => d.fill({ accountId: msg.accountId, submit: msg.submit !== false, ask: !msg.accountId }), rekey_make_here: (d) => d.make(), rekey_copy_code: (d) => d.code(), rekey_fill_identity: (d) => d.identity(msg) }[msg && msg.type];
  if (doing) {
    (async () => {
      let r = null; try { r = __rekeyDo ? await doing(__rekeyDo) : null; } catch (_) { r = null; }
      const useful = r && (msg.type !== 'rekey_page' || r.login || r.code || r.change);
      if (useful) sendResponse(r); else if (window.top === window) setTimeout(() => { try { sendResponse(r || { ok: false }); } catch (_) {} }, 350);
    })();
    return true;
  }
  return undefined;
});

// Lab Recorder: OFF by default. Only when the user switches it on (lab.html) is the recorder module
// loaded, and it only does anything on pages with a password box (or the page right after a submit).
// Skips password-manager vaults, same as capture. Any failure here is swallowed so it can never
// affect the page or the rest of Rekey.
try {
  chrome.storage.local.get('rekeyLabRec', (o) => {
    try {
      if (chrome.runtime.lastError || !o || !o.rekeyLabRec || !o.rekeyLabRec.on) return;
      import(chrome.runtime.getURL('capture-core.js')).then((cc) => {
        if (cc.isPasswordManagerVault && cc.isPasswordManagerVault(hostOf())) return;
        return import(chrome.runtime.getURL('lab-recorder.js')).then((m) => m.start());
      }).catch(() => {});
    } catch (_) {}
  });
} catch (_) {}
