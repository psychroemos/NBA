/* =========================================================================
   CourtEdge — sync.js
   Keeps bets, the pick tracker and settings in sync across devices through
   one secret GitHub Gist. No server. Every device keeps a full local copy,
   so sync is a merge (union), never an overwrite.

   Merge rules
   - Bets: by id, newest updatedAt wins. A delete leaves a marker (tombstone)
     so the bet does not come back from another device.
   - Pick tracker: by pick key. A graded entry beats a pending one. The
     earliest "first seen" line and price are kept (that's what gets graded).
   - Settings: the device that changed a synced setting last wins.
   The token is stored on this device only and is only ever sent to
   api.github.com. It is never put in exports or in the code.
   ========================================================================= */
(function (g) {
  'use strict';
  const Store = g.CE.Store;
  const Sync = {};

  const CFG_KEY = 'ce_sync_v1';
  const FILE = 'courtedge-data.json';
  const DESC = 'CourtEdge sync data (private, managed by the app, do not edit)';
  const GH = 'https://api.github.com';
  const TIMEOUT_MS = 20000;
  const DEBOUNCE_MS = 4000;
  const INTERVAL_MS = 5 * 60000;

  Sync.state = 'off';        // off | idle | syncing | ok | error | offline
  Sync.message = '';
  const stateFns = [], appliedFns = [];
  Sync.onState = (fn) => stateFns.push(fn);
  Sync.onApplied = (fn) => appliedFns.push(fn);
  const setState = (st, msg) => { Sync.state = st; Sync.message = msg || ''; stateFns.forEach((fn) => { try { fn(st, msg); } catch (e) { /* ignore */ } }); };

  /* ---------- Config (this device only) ---------- */
  Sync.cfg = function () {
    try { return Object.assign({ token: '', gistId: '', gistUrl: '', lastSyncAt: 0, lastError: '', device: defaultDevice() }, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch (e) { return { token: '', gistId: '', gistUrl: '', lastSyncAt: 0, lastError: '', device: defaultDevice() }; }
  };
  const saveCfg = (patch) => { const c = Object.assign(Sync.cfg(), patch); localStorage.setItem(CFG_KEY, JSON.stringify(c)); return c; };
  function defaultDevice() {
    const ua = (g.navigator && g.navigator.userAgent) || '';
    return /iPhone|Android.*Mobile|Mobi/i.test(ua) ? 'Phone' : /iPad|Tablet|Android/i.test(ua) ? 'Tablet' : 'Laptop';
  }
  Sync.configured = () => { const c = Sync.cfg(); return !!(c.token && c.gistId); };

  /* ---------- GitHub API ---------- */
  async function gh(path, opts) {
    const c = Sync.cfg();
    opts = opts || {};
    const token = opts.token || c.token;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { if (ctl) ctl.abort(); rej(Object.assign(new Error('GitHub did not answer in 20 seconds'), { offline: true })); }, TIMEOUT_MS); });
    try {
      const init = {
        method: opts.method || 'GET',
        headers: { 'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + token, 'X-GitHub-Api-Version': '2022-11-28' },
        cache: 'no-store'
      };
      if (opts.body) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
      if (ctl) init.signal = ctl.signal;
      let r;
      try { r = await Promise.race([fetch(GH + path, init), timeout]); }
      catch (e) { if (e && e.offline) throw e; throw Object.assign(new Error('No connection to GitHub'), { offline: true }); }
      if (!r.ok) {
        let msg = '';
        try { msg = (await r.json()).message || ''; } catch (e) { /* ignore */ }
        const err = new Error(
          r.status === 401 ? 'GitHub rejected the token (wrong, expired or revoked). Make a new one and connect again.'
          : r.status === 403 && /rate limit/i.test(msg) ? 'GitHub rate limit reached. Sync will retry later.'
          : r.status === 403 || r.status === 404 && opts.scopeCheck ? 'This token cannot use Gists. Create a classic token with only the "gist" box ticked.'
          : r.status === 404 ? 'The sync gist was not found (it may have been deleted).'
          : `GitHub error ${r.status}${msg ? ': ' + msg : ''}`);
        err.status = r.status;
        throw err;
      }
      return r.status === 204 ? null : await r.json();
    } finally { clearTimeout(timer); }
  }

  async function findGist(token) {
    for (let page = 1; page <= 5; page++) {
      const list = await gh(`/gists?per_page=100&page=${page}`, { token, scopeCheck: true });
      if (!Array.isArray(list) || !list.length) return null;
      const hit = list.find((x) => x.files && x.files[FILE]);
      if (hit) return hit;
      if (list.length < 100) return null;
    }
    return null;
  }

  async function readRemote(id) {
    const gist = await gh('/gists/' + id);
    const f = gist.files && gist.files[FILE];
    if (!f) throw Object.assign(new Error('The sync gist has no CourtEdge data file.'), { status: 404 });
    let text = f.content;
    if (f.truncated && f.raw_url) {
      const r = await fetch(f.raw_url, { cache: 'no-store' });
      if (!r.ok) throw new Error('Could not read the full sync file from GitHub');
      text = await r.text();
    }
    let data = null;
    try { data = JSON.parse(text || 'null'); } catch (e) { throw new Error('The sync file on GitHub is damaged. Disconnect and connect again to rebuild it.'); }
    if (!data || data.app !== 'CourtEdge' || data.kind !== 'sync') data = null;
    return { gist, data };
  }

  /* ---------- Snapshot, merge, canonical form ---------- */
  const compactPick = (e) => {
    const c = Object.assign({}, e);
    if (c.last && JSON.stringify(c.last) === JSON.stringify(c.first)) delete c.last;
    return c;
  };
  const expandPick = (e) => (e.last ? e : Object.assign({}, e, { last: e.first }));
  const pickSettings = (s) => { const o = {}; Store.SYNC_SETTINGS.forEach((k) => { if (s[k] !== undefined) o[k] = s[k]; }); return o; };

  Sync.localSnapshot = function () {
    const s = Store.settings();
    return { bets: Store.bets(), tombstones: Store.tombstones(), shadow: Store.shadow(),
      settings: { values: pickSettings(s), updatedAt: s.syncUpdatedAt || 0 } };
  };
  function normalize(d) {
    d = d || {};
    return { bets: Array.isArray(d.bets) ? d.bets : [], tombstones: d.tombstones && typeof d.tombstones === 'object' ? d.tombstones : {},
      shadow: (Array.isArray(d.shadow) ? d.shadow : []).filter((e) => e && e.key && e.first).map(expandPick),
      settings: d.settings && d.settings.values ? d.settings : { values: {}, updatedAt: 0 } };
  }

  const TR = { misread: 0, lean: 1, best: 2 };
  const tr = (t) => (TR[t] !== undefined ? TR[t] : 9);
  function mergePick(a, b) {
    const sa = a.status !== 'pending', sb = b.status !== 'pending';
    let base;
    if (sa && !sb) base = a; else if (sb && !sa) base = b;
    else if (sa && sb) base = (a.settledAt || '') >= (b.settledAt || '') ? a : b;
    else base = (a.lastSeenAt || '') >= (b.lastSeenAt || '') ? a : b;
    const out = Object.assign({}, base);
    const early = (a.firstSeenAt || '') <= (b.firstSeenAt || '') ? a : b;
    const late = (a.lastSeenAt || '') >= (b.lastSeenAt || '') ? a : b;
    out.first = early.first; out.firstSeenAt = early.firstSeenAt;
    out.last = late.last || late.first; out.lastSeenAt = late.lastSeenAt;
    out.seen = Math.max(a.seen || 1, b.seen || 1);
    out.bestTier = tr(a.bestTier) <= tr(b.bestTier) ? a.bestTier : b.bestTier;
    // If the graded copy used a different entry price than the earliest one, grade it again
    if (out.status !== 'pending' && base.first && (base.first.line !== out.first.line || base.first.dec !== out.first.dec)) {
      out.status = 'pending'; delete out.final; delete out.close; delete out.clv; delete out.settledAt;
    }
    return out;
  }

  Sync.merge = function (local, remote) {
    const L = normalize(local), R = normalize(remote);
    // Tombstones: union, latest delete time
    const tomb = Object.assign({}, L.tombstones);
    Object.entries(R.tombstones).forEach(([id, t]) => { if (!tomb[id] || t > tomb[id]) tomb[id] = t; });
    // Bets: newest version of each id, minus deleted ones
    const byId = new Map();
    L.bets.concat(R.bets).forEach((b) => {
      if (!b || !b.id) return;
      const cur = byId.get(b.id);
      if (!cur) { byId.set(b.id, b); return; }
      const tb = Store.betTime(b), tc = Store.betTime(cur);
      if (tb > tc || (tb === tc && cur.status === 'pending' && b.status !== 'pending')) byId.set(b.id, b);
    });
    const bets = [...byId.values()].filter((b) => !(tomb[b.id] && tomb[b.id] >= Store.betTime(b)))
      .sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0));
    // Pick tracker
    const byKey = new Map();
    L.shadow.concat(R.shadow).forEach((e) => { const cur = byKey.get(e.key); byKey.set(e.key, cur ? mergePick(cur, e) : e); });
    const shadow = [...byKey.values()].sort((x, y) => (x.firstSeenAt < y.firstSeenAt ? -1 : x.firstSeenAt > y.firstSeenAt ? 1 : 0));
    // Settings
    const settings = (R.settings.updatedAt || 0) > (L.settings.updatedAt || 0) ? R.settings : L.settings;
    return { bets, tombstones: tomb, shadow, settings };
  };

  const sortedObj = (o) => Object.keys(o).sort().reduce((m, k) => { m[k] = o[k]; return m; }, {});
  const canon = (d) => JSON.stringify({ b: d.bets.slice().sort((x, y) => (x.id < y.id ? -1 : 1)), t: sortedObj(d.tombstones),
    s: d.shadow.map(compactPick).sort((x, y) => (x.key < y.key ? -1 : 1)), st: { v: sortedObj(d.settings.values || {}), u: d.settings.updatedAt || 0 } });

  function applyLocal(merged) {
    const before = canon(normalize(Sync.localSnapshot()));
    if (before === canon(merged)) return false;
    Store._silent = true;
    try {
      Store.saveBets(merged.bets);
      Store.saveTombstones(merged.tombstones);
      Store.saveShadow(merged.shadow);
      const s = Store.settings();
      if ((merged.settings.updatedAt || 0) > (s.syncUpdatedAt || 0)) {
        Store.saveSettings(Object.assign({}, merged.settings.values, { syncUpdatedAt: merged.settings.updatedAt }));
      }
    } finally { Store._silent = false; }
    return true;
  }

  const payload = (merged) => JSON.stringify({ app: 'CourtEdge', kind: 'sync', version: 1, updatedAt: new Date().toISOString(),
    device: Sync.cfg().device, bets: merged.bets, tombstones: merged.tombstones, shadow: merged.shadow.map(compactPick), settings: merged.settings });

  /* ---------- Sync now ---------- */
  let running = null, again = false;
  Sync.syncNow = function () {
    if (!Sync.configured()) { setState('off'); return Promise.resolve({ skipped: true }); }
    if (running) { again = true; return running; }
    running = (async () => {
      setState('syncing', 'Syncing…');
      try {
        const c = Sync.cfg();
        const { gist, data } = await readRemote(c.gistId);
        const remote = normalize(data);
        const merged = Sync.merge(Sync.localSnapshot(), remote);
        const changedLocal = applyLocal(merged);
        let pushed = false;
        if (canon(merged) !== canon(remote)) {
          await gh('/gists/' + c.gistId, { method: 'PATCH', body: { files: { [FILE]: { content: payload(merged) } } } });
          pushed = true;
        }
        saveCfg({ lastSyncAt: Date.now(), lastError: '', gistUrl: gist.html_url || c.gistUrl, lastRemoteDevice: data && data.device ? data.device : '' });
        setState('ok', 'Synced');
        if (changedLocal) appliedFns.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });
        return { pulled: changedLocal, pushed, bets: merged.bets.length, picks: merged.shadow.length };
      } catch (e) {
        saveCfg({ lastError: e.message });
        setState(e.offline ? 'offline' : 'error', e.message);
        return { error: e.message };
      } finally {
        running = null;
        if (again) { again = false; setTimeout(() => Sync.syncNow(), 500); }
      }
    })();
    return running;
  };

  /* ---------- Connect / disconnect ---------- */
  Sync.connect = async function (token) {
    token = String(token || '').trim();
    if (!/^(ghp_|github_pat_|gho_)[A-Za-z0-9_]{20,}$/.test(token)) throw new Error('That does not look like a GitHub token. It should start with ghp_ or github_pat_.');
    setState('syncing', 'Connecting…');
    try {
      let gist = await findGist(token);
      let created = false;
      if (!gist) {
        const merged = Sync.merge(Sync.localSnapshot(), null);
        gist = await gh('/gists', { method: 'POST', token, scopeCheck: true,
          body: { description: DESC, public: false, files: { [FILE]: { content: payload(merged) } } } });
        created = true;
      }
      saveCfg({ token, gistId: gist.id, gistUrl: gist.html_url || '', lastError: '' });
      const res = await Sync.syncNow();
      if (res && res.error) throw new Error(res.error);
      return Object.assign({ created }, res);
    } catch (e) {
      if (!Sync.configured()) setState('error', e.message);
      throw e;
    }
  };

  Sync.disconnect = function () {
    const c = Sync.cfg();
    localStorage.setItem(CFG_KEY, JSON.stringify({ device: c.device }));
    setState('off');
  };

  /* ---------- Automatic triggers ---------- */
  let debounce = null;
  Sync.schedule = function () {
    if (!Sync.configured()) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => Sync.syncNow(), DEBOUNCE_MS);
  };
  Sync.init = function () {
    Store.onChange(() => Sync.schedule());
    if (g.document && g.document.addEventListener) {
      g.document.addEventListener('visibilitychange', () => { if (!g.document.hidden) Sync.syncNow(); });
    }
    if (g.addEventListener) g.addEventListener('online', () => Sync.syncNow());
    setInterval(() => { if (!(g.document && g.document.hidden)) Sync.syncNow(); }, INTERVAL_MS);
    if (Sync.configured()) { setState('idle'); Sync.syncNow(); } else setState('off');
  };

  g.CE.Sync = Sync;
})(typeof window !== 'undefined' ? window : globalThis);
