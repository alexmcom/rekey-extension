// clip.js: runs in a hidden page for a moment. Clears the clipboard if it still holds what you copied.
chrome.runtime.onMessage.addListener((m, _s, done) => {
  if (!m || m.type !== 'rekey_clip_clear') return undefined;
  (async () => {
    const t = document.getElementById('t'); t.value = ''; t.focus(); document.execCommand('paste');
    const now = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t.value)), hex = [...new Uint8Array(now)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const mine = !!t.value && hex === m.hash; if (mine) { t.value = ' '; t.select(); document.execCommand('copy'); } t.value = ''; done({ cleared: mine });
  })();
  return true;
});
