// lab.js - controls for the Lab Recorder (lab.html). Talks only to Rekey's background.
const ask = (m) => new Promise((res) => chrome.runtime.sendMessage(m, (r) => { void chrome.runtime.lastError; res(r); }));
const $ = (id) => document.getElementById(id);
let on = false;
const kb = (n) => (n / 1024).toFixed(0) + ' KB';
async function refresh() {
  const r = (await ask({ type: 'rekey_lab_list' })) || { on: false, recs: [] };
  on = r.on;
  $('state').textContent = on ? 'ON' : 'OFF'; $('state').className = 'state ' + (on ? 'on' : 'off');
  $('toggle').textContent = on ? 'Turn off' : 'Turn on';
  $('auto').textContent = !on ? '' : r.autoExport
    ? 'Auto-save: ON. Last saved ' + (r.lastExportAt ? new Date(r.lastExportAt).toLocaleString() : 'not yet') + ' to ' + r.file + '.'
    : 'Auto-save: OFF (Chrome downloads permission not granted). Turn the recorder off and on again to allow it, or use Save now.';
  $('count').textContent = r.recs.length + (r.recs.length === 1 ? ' recording' : ' recordings') +
    (r.recs.length ? ' (' + kb(r.recs.reduce((a, x) => a + x.size, 0)) + ')' : '');
  $('export').disabled = $('clear').disabled = !r.recs.length;
  const tb = $('list'); tb.textContent = '';
  for (const x of r.recs) {
    const tr = document.createElement('tr');
    [new Date(x.savedAt).toLocaleString(), x.host, x.trigger, String(x.snapshots), (x.flags || []).join(', ') || '-', kb(x.size)].forEach((v) => {
      const td = document.createElement('td'); td.textContent = v; tr.appendChild(td);
    });
    tb.appendChild(tr);
  }
}
$('toggle').addEventListener('click', async () => {
  // Turning on also asks Chrome for the optional downloads permission (needed for auto-save).
  if (!on) await new Promise((r) => { try { chrome.permissions.request({ permissions: ['downloads', 'downloads.ui'] }, () => { void chrome.runtime.lastError; r(); }); } catch (_) { r(); } });
  await ask({ type: 'rekey_lab_toggle', on: !on }); refresh();
});
$('clear').addEventListener('click', async () => { await ask({ type: 'rekey_lab_clear' }); refresh(); });
$('export').addEventListener('click', async () => {
  const r = await ask({ type: 'rekey_lab_export_now' });
  if (r && r.ok) { refresh(); return; }
  // No downloads permission: fall back to a normal browser download.
  const data = await ask({ type: 'rekey_lab_export' });
  if (!data) return;
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'rekey-lab-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
refresh();
setInterval(refresh, 5000);
