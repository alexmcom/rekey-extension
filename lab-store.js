// lab-store.js - storage + auto-export for Lab Recorder recordings, imported by background.js.
// Recordings live in this extension's own IndexedDB ('rekey-lab'), NOT in chrome.storage.local,
// so they can never eat into the space the vault uses. Hard caps: newest 25 pages, 8 MB total.
// Nothing here talks to the network. Auto-export only writes ONE file:
//   Downloads/rekey-lab/rekey-lab-latest.json  (overwritten each time)
// and only if the user granted the optional "downloads" permission from lab.html.

export const STORE_LIMITS = { maxRecordings: 25, maxBytes: 8 * 1024 * 1024, followMs: 20000, recBytes: 1024 * 1024 };
export const FLAG_KEY = 'rekeyLabRec';
export const EXPORT_FILE = 'rekey-lab/rekey-lab-latest.json';
const ALARM_PERIODIC = 'rekey-lab-export';
const ALARM_SOON = 'rekey-lab-export-soon';
const EXPORT_EVERY_MIN = 360; // every 6 hours, only if something new was recorded
const SOON_MS = 2 * 60 * 1000; // a recording that looks like a bug is exported 2 minutes later

let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open('rekey-lab', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('recs')) d.createObjectStore('recs', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(r.error); };
  });
  return dbp;
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode); let out;
    Promise.resolve(fn((n) => t.objectStore(n))).then((v) => { out = v; }, (e) => { try { t.abort(); } catch (_) {} rej(e); });
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
// Metadata only (small): never loads the recordings themselves.
const allMeta = () => tx(['meta'], 'readonly', (s) => req(s('meta').getAll())).then((x) => x || []);

// Keep the newest records inside both caps. Pure, so it can be unit-tested.
export function planEviction(recs, limits = STORE_LIMITS) {
  const sorted = recs.slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const keep = []; const drop = []; let total = 0;
  for (const r of sorted) {
    const sz = r.size || 0;
    if (keep.length < limits.maxRecordings && total + sz <= limits.maxBytes) { keep.push(r.id); total += sz; }
    else drop.push(r.id);
  }
  return { keep, drop, total };
}

export async function saveRec(rec) {
  if (!rec || typeof rec.id !== 'string' || rec.format !== 'rekey-lab-recording/1') return { ok: false };
  const json = JSON.stringify(rec); const size = json.length;
  if (size > STORE_LIMITS.recBytes) return { ok: false, reason: 'too big' };
  const flags = Array.isArray(rec.flags) ? rec.flags.map((f) => f.k) : [];
  let isNew = false; let newlySuspect = false;
  await tx(['recs', 'meta'], 'readwrite', async (s) => {
    const old = await req(s('meta').get(rec.id));
    isNew = !old; newlySuspect = flags.length > 0 && !(old && old.flags && old.flags.length);
    s('recs').put({ id: rec.id, rec });
    s('meta').put({ id: rec.id, savedAt: old ? old.savedAt : Date.now(), updatedAt: Date.now(), size,
      host: rec.host, url: rec.url, trigger: rec.trigger, snapshots: (rec.snapshots || []).length,
      events: (rec.events || []).length, flags });
  });
  if (isNew) {
    const { drop } = planEviction(await allMeta());
    if (drop.length) await tx(['recs', 'meta'], 'readwrite', (s) => { drop.forEach((id) => { s('recs').delete(id); s('meta').delete(id); }); });
  }
  if (newlySuspect) { try { chrome.alarms.create(ALARM_SOON, { when: Date.now() + SOON_MS }); } catch (_) {} }
  return { ok: true };
}
export async function listRecs() {
  return (await allMeta()).sort((a, b) => b.savedAt - a.savedAt);
}
export async function exportRecs() {
  const recs = await tx(['recs'], 'readonly', (s) => req(s('recs').getAll()));
  const meta = new Map((await allMeta()).map((m) => [m.id, m]));
  const out = (recs || []).map((r) => r.rec).sort((a, b) => ((meta.get(a.id) || {}).savedAt || 0) - ((meta.get(b.id) || {}).savedAt || 0));
  let changeTrail = [];
  try { changeTrail = (await chrome.storage.local.get('changeTrail')).changeTrail || []; } catch (_) {}
  return { format: 'rekey-lab-export/1', exportedAt: new Date().toISOString(), count: out.length,
    suspect: out.filter((r) => r.flags && r.flags.length).map((r) => r.id), recordings: out, changeTrail };
}
export async function clearRecs() { await tx(['recs', 'meta'], 'readwrite', (s) => { s('recs').clear(); s('meta').clear(); }); return { ok: true }; }

async function getFlag() { const o = await chrome.storage.local.get(FLAG_KEY); return o[FLAG_KEY] || { on: false }; }
const hasDownloads = () => new Promise((r) => { try { chrome.permissions.contains({ permissions: ['downloads'] }, (x) => r(!!x)); } catch (_) { r(false); } });

// UTF-8 safe base64 in chunks (service workers have no URL.createObjectURL).
export function toBase64(str) {
  const bytes = new TextEncoder().encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

let exporting = false;
export async function autoExport(force = false) {
  if (exporting) return { ok: false, reason: 'busy' };
  const f = await getFlag();
  if (!f.on || !(await hasDownloads()) || !chrome.downloads) return { ok: false, reason: 'off' };
  const meta = await allMeta();
  const newest = meta.reduce((a, m) => Math.max(a, m.updatedAt || m.savedAt || 0), 0);
  if (!meta.length || (!force && newest <= (f.lastExportAt || 0))) return { ok: false, reason: 'nothing new' };
  exporting = true;
  try {
    const data = await exportRecs();
    const url = 'data:application/json;base64,' + toBase64(JSON.stringify(data));
    let uiOff = false;
    try { if (chrome.downloads.setUiOptions) { await chrome.downloads.setUiOptions({ enabled: false }); uiOff = true; } } catch (_) {}
    const id = await chrome.downloads.download({ url, filename: EXPORT_FILE, conflictAction: 'overwrite', saveAs: false });
    const done = (ok) => {
      try { if (uiOff) chrome.downloads.setUiOptions({ enabled: true }); } catch (_) {}
      if (ok) { try { chrome.downloads.erase({ id }); } catch (_) {} } // removes the history row, not the file
    };
    const onCh = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === 'complete' || d.state.current === 'interrupted') { chrome.downloads.onChanged.removeListener(onCh); done(d.state.current === 'complete'); }
    };
    chrome.downloads.onChanged.addListener(onCh);
    setTimeout(() => { try { chrome.downloads.onChanged.removeListener(onCh); } catch (_) {} done(false); }, 30000);
    await chrome.storage.local.set({ [FLAG_KEY]: Object.assign({}, f, { lastExportAt: Date.now() }) });
    return { ok: true, count: data.count };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  } finally { exporting = false; }
}

function setAlarm(on) {
  try {
    if (on) chrome.alarms.create(ALARM_PERIODIC, { periodInMinutes: EXPORT_EVERY_MIN, delayInMinutes: 5 });
    else { chrome.alarms.clear(ALARM_PERIODIC); chrome.alarms.clear(ALARM_SOON); }
  } catch (_) {}
}

export function installLabStore() {
  try {
    chrome.alarms.onAlarm.addListener((a) => {
      if (a.name === ALARM_PERIODIC || a.name === ALARM_SOON) autoExport(false).catch(() => {});
    });
  } catch (_) {}
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('rekey_lab_')) return undefined;
    // A website's content script reports the web page as sender.url; Rekey's own pages (lab.html,
    // even when open in a tab) report a chrome-extension:// URL of this extension.
    const ownPage = !!(sender && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('')));
    const fromPage = !ownPage;
    const tabId = sender && sender.tab ? sender.tab.id : null;
    const run = async () => {
      switch (msg.type) {
        case 'rekey_lab_save': return (await getFlag()).on && fromPage ? saveRec(msg.rec) : { ok: false };
        case 'rekey_lab_follow': {
          if (tabId == null || !fromPage) return { ok: false };
          const o = (await chrome.storage.session.get('rkLabFollow')).rkLabFollow || {};
          o[tabId] = { until: Date.now() + STORE_LIMITS.followMs, rekeyFilled: !!msg.rekeyFilled };
          await chrome.storage.session.set({ rkLabFollow: o }); return { ok: true };
        }
        case 'rekey_lab_follow_q': {
          if (tabId == null || !fromPage) return { follow: false };
          const o = (await chrome.storage.session.get('rkLabFollow')).rkLabFollow || {};
          const e = o[tabId]; const follow = !!(e && e.until > Date.now());
          if (e) { delete o[tabId]; await chrome.storage.session.set({ rkLabFollow: o }); }
          return { follow, rekeyFilled: follow && !!e.rekeyFilled };
        }
        // The rest are only accepted from Rekey's own pages, never from a website.
        case 'rekey_lab_list': {
          if (fromPage) return null;
          const f = await getFlag();
          return { on: !!f.on, autoExport: await hasDownloads(), lastExportAt: f.lastExportAt || 0, file: 'Downloads/' + EXPORT_FILE, recs: await listRecs() };
        }
        case 'rekey_lab_export': return fromPage ? null : exportRecs();
        case 'rekey_lab_export_now': return fromPage ? null : autoExport(true);
        case 'rekey_lab_clear': return fromPage ? null : clearRecs();
        case 'rekey_lab_toggle': {
          if (fromPage) return null;
          const f = await getFlag();
          await chrome.storage.local.set({ [FLAG_KEY]: Object.assign({}, f, { on: !!msg.on, since: Date.now() }) });
          setAlarm(!!msg.on); return { on: !!msg.on };
        }
        default: return null;
      }
    };
    run().then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  });
}
