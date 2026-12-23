# Rekey

**Finds your leaked passwords and helps you change each one.**

Rekey is a browser extension for Chrome, Edge and Brave (Manifest V3). Most password managers tell you a password was leaked and stop there. Rekey also opens the site's change page, fills in a strong new password and keeps the old one until you sign in with the new one.

This repository is public so you don't have to take our word for any of it. Read the code, run the tests and check the claims below.

> Status: **beta.** Use it next to your current password manager and start with accounts that don't matter much.

## What it does

- **Leak check.** Your saved passwords are checked against Have I Been Pwned. Only the first 5 characters of a SHA-1 hash leave your device, never a password.
- **Help with changing a password.** Rekey opens the site's change page and fills in the current and the new password when you click. You press the site's own save button.
- **Your old password stays** in the vault until a sign-in with the new one works.
- **Fill and save.** It fills saved logins when you click and offers to save new ones. If a site rejects a saved password, Rekey stops filling it.
- **An encrypted vault on your device.** AES-GCM, with the key made from your master password by PBKDF2 (600,000 rounds).
- **Sync, only if you turn it on.** The vault is encrypted before it leaves your device. The server stores that encrypted copy and the email address you sign in with.
- **A recovery key.** It opens the vault if you forget the master password. If you lose both, nobody can open it, and that includes us.

## What it does not do

- It does not change passwords by itself in the background, and nothing runs on its own when a site is breached.
- It does not watch for leaks all day. It checks when you open Rekey or press "Check for leaks now".
- The first time on a site, you press the save button. Rekey offers to press it for you only when you are already on the site's change form, or on a site where a change has worked before.
- It can't get past a sign-in, a login code or a human check. You do those yourself.

## Check the privacy claims yourself

- **Encryption** is in `core.js` (`encryptJSON`, `decryptJSON`, `deriveKey`). `test-core.js` and `test-browser.js` check that the stored vault never contains a readable password.
- **The leak check** is in `popup.js`. Look for `api.pwnedpasswords.com/range/`.
- **Network.** The code talks to two places: the leak check above and, if you turn on sync, the sync server (`sync.js`). There are no analytics, no `eval` and no code loaded from elsewhere.
- **No inbox access.** Rekey never asks for your email account.
- **Look-alike sites.** Saved logins are only offered on a domain that matches the saved one (`hostMatchesSite` in `recipes.js`).
- **Lab Recorder** (`lab-recorder.js`) is a bug-report tool. It is off unless you turn it on. It saves a cleaned copy of login pages on your own computer, with typed text left out, and sends nothing.

## Permissions, and why

| Permission | Why |
|---|---|
| `storage` | Keeps your encrypted vault on this computer |
| `scripting`, `activeTab` | Fills or submits a change form in the tab you chose, when you click |
| `tabs` | Shows logins for the site you're on and opens a site's change page |
| `favicon` | Shows site icons from Chrome's own cache |
| `alarms` | Syncs every few minutes if sync is on, and times the clearing of a copied password |
| `contextMenus` | The right-click menu on a box |
| `offscreen` | A hidden page that clears a password you copied, if you turn that on |
| `api.pwnedpasswords.com` | The leak check |
| Content script on all sites | A password manager has to work on any site you sign in to. No browsing data is collected or sent |
| Optional: `clipboardRead`, `clipboardWrite` | Clearing a copied password only if it's still on the clipboard. Chrome asks you first |
| Optional: `downloads`, `downloads.ui` | Saving Lab Recorder files. Chrome asks you first |

## Run it

1. Download this repository.
2. Go to `chrome://extensions` and turn on Developer mode.
3. Click "Load unpacked" and choose this folder.

## Run the tests

```
npm install
for t in core model autofill capture changepw rotate sync learn identity twofa lab-recorder vault-structure realsite-battery; do node test-$t.js; done
```

`test-browser.js` runs inside Chrome instead: load the extension and open `test.html` in it.

These need a build first:

```
python3 build.py
npm install playwright-core && node test-popup.mjs
pip install playwright && python3 -m playwright install chromium
python3 test-browser-battery.py
python3 test-e2e-change-matrix.py
```

`test-realsite-battery.js` runs against login pages from GitLab, Hacker News, Wikipedia, PayPal, Netflix and others. Three tests that replay full pages saved from chess.com are not here, because those pages belong to chess.com.

## Compare it with the Chrome Web Store version

The store package is made from these files by `build.py`, without the tests.

Version 0.1.50 was sent to Google for review on 23 December 2026. Until it's approved, the store still has 0.1.7. This is the package that was sent:

```
version: 0.1.50
sha256:  68b618ef0fa8f214dfe468d9a01aa5fe62332b878b3a3157f467af6dae21f171
```

A zip you build yourself has different file dates, so its hash will differ. Compare the files inside it instead. Google also signs every package again, so this can't prove the store copy is identical. It gives you a fixed point to compare against.

## Security

[`SECURITY-REVIEW.md`](SECURITY-REVIEW.md) is our own review from July 2026. No outside firm has audited Rekey. Found something? Email **mccomas0@gmail.com** before you publish it, please.

## Data and fonts from others

- Site password rules and change-page links: [apple/password-manager-resources](https://github.com/apple/password-manager-resources), MIT License
- Sites that offer two-step login: [2factorauth/twofactorauth](https://github.com/2factorauth/twofactorauth), MIT License
- Word list for passphrases: [EFF Large Wordlist](https://www.eff.org/dice), CC BY 3.0
- Fonts: Source Sans 3 and Instrument Serif, SIL Open Font License 1.1, in [`fonts/OFL.txt`](fonts/OFL.txt)

## License

[GNU AGPL-3.0-or-later](LICENSE). You can read, run, study and change the code. If you share or host a changed version, you have to publish its source under the same license.
