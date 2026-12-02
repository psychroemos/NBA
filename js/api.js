/* =========================================================================
   CourtEdge — api.js
   ESPN public endpoints (unofficial) with 15s timeout, memory + localStorage
   cache, and stale-data fallback when the network fails.
   ========================================================================= */
(function (g) {
  'use strict';
  const P = g.CE.P;
  const API = {};

  const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
  const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings';
  const GAMELOG = (id) => `https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/${id}/gamelog`;
  const TIMEOUT_MS = 15000;
  const LS_PREFIX = 'ce_cache:';

  API.meta = {};          // key -> {fetchedAt, stale, error}
  const mem = new Map();  // key -> {t, v}
  const inflight = new Map();

  async function fetchJSON(url) {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => { if (ctl) ctl.abort(); rej(new Error('Request timed out after 15 seconds')); }, TIMEOUT_MS);
    });
    try {
      const r = await Promise.race([fetch(url, ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' }), timeout]);
      if (!r.ok) throw new Error(`Server responded ${r.status}`);
      return await r.json();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Request timed out after 15 seconds');
      if (e instanceof TypeError) throw new Error('Network error — check your internet connection');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function readLS(key) {
    try { const s = localStorage.getItem(LS_PREFIX + key); return s ? JSON.parse(s) : null; } catch (e) { return null; }
  }
  function writeLS(key, entry) {
    try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(entry)); }
    catch (e) { API.pruneCache(); try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(entry)); } catch (e2) { /* quota: skip */ } }
  }
  API.pruneCache = function () {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(LS_PREFIX)) keys.push(k); }
      keys.map((k) => { let t = 0; try { t = JSON.parse(localStorage.getItem(k)).t; } catch (e) {} return { k, t }; })
        .sort((a, b) => a.t - b.t).slice(0, Math.ceil(keys.length / 2)).forEach((x) => localStorage.removeItem(x.k));
    } catch (e) { /* ignore */ }
  };
  API.clearCache = function () {
    mem.clear();
    const del = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(LS_PREFIX)) del.push(k); }
    del.forEach((k) => localStorage.removeItem(k));
  };

  // Generic cached loader. ttl in ms. force bypasses fresh cache.
  async function cached(key, ttl, loader, opts) {
    opts = opts || {};
    const now = Date.now();
    if (!opts.force) {
      const fresh = (e) => now - e.t < (typeof ttl === 'function' ? ttl(e.v) : ttl);
      const m = mem.get(key);
      if (m && fresh(m)) { API.meta[key] = { fetchedAt: m.t, stale: false }; return m.v; }
      if (opts.persist !== false) {
        const l = readLS(key);
        if (l && fresh(l)) { mem.set(key, l); API.meta[key] = { fetchedAt: l.t, stale: false }; return l.v; }
      }
    }
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      try {
        const v = await loader();
        const entry = { t: Date.now(), v };
        mem.set(key, entry);
        if (opts.persist !== false) writeLS(key, entry);
        API.meta[key] = { fetchedAt: entry.t, stale: false };
        return v;
      } catch (err) {
        const fallback = mem.get(key) || (opts.persist !== false ? readLS(key) : null);
        if (fallback) {
          API.meta[key] = { fetchedAt: fallback.t, stale: true, error: err.message };
          return fallback.v;
        }
        API.meta[key] = { error: err.message };
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, p);
    return p;
  }

  /* ---------- Public loaders (all return slim parsed objects) ---------- */
  API.scoreboard = (dateKey, opts) =>
    cached('sb:' + (dateKey || 'today'), (opts && opts.live) ? 25000 : 90000,
      async () => P.parseScoreboard(await fetchJSON(SITE + '/scoreboard' + (dateKey ? '?dates=' + dateKey : ''))), opts);

  API.standings = (opts) =>
    cached('standings', 30 * 60000, async () => P.parseStandings(await fetchJSON(STANDINGS)), opts);

  // Finished games never change: keep their report for 30 days
  API.summary = (eventId, opts) =>
    cached('sum:' + eventId, (v) => (v && v.status && v.status.completed ? 30 * 86400000 : (opts && opts.live) ? 20000 : 3 * 60000),
      async () => P.parseSummary(await fetchJSON(SITE + '/summary?event=' + eventId)), opts);

  API.roster = (teamId, opts) =>
    cached('roster:' + teamId, 6 * 3600000, async () => P.parseRoster(await fetchJSON(SITE + '/teams/' + teamId + '/roster')), opts);

  API.gamelog = (athleteId, opts) =>
    cached('log:' + athleteId, 3 * 3600000, async () => P.parseGamelog(await fetchJSON(GAMELOG(athleteId))), opts);

  // Completed results for one day. Finished days are cached for a year (results never change).
  API.dayResults = (dateKey, opts) =>
    cached('res:' + dateKey, (v) => (v && v.complete ? 365 * 86400000 : 10 * 60000),
      async () => P.parseResults(await fetchJSON(SITE + '/scoreboard?dates=' + dateKey)), opts);

  // Every completed regular-season game before `beforeKey`. onProgress(done, total)
  API.seasonResults = async function (calendar, beforeKey, onProgress) {
    const keys = (calendar || []).filter((k) => k < beforeKey);
    let done = 0, failed = 0;
    const days = await API.pool(keys, 4, async (k) => {
      try { return await API.dayResults(k); }
      catch (e) { failed++; return null; }
      finally { done++; if (onProgress) onProgress(done, keys.length); }
    });
    const games = [];
    days.forEach((d, i) => { if (d) d.games.forEach((g) => games.push(Object.assign({ key: keys[i] }, g))); });
    return { games, days: keys.length, failed };
  };

  /* ---------- Dates (ESPN uses US Eastern calendar days) ---------- */
  API.etDateKey = function (d) {
    d = d || new Date();
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const get = (t) => (parts.find((p) => p.type === t) || {}).value;
      const k = get('year') + get('month') + get('day');
      if (/^\d{8}$/.test(k)) return k;
    } catch (e) { /* fall through */ }
    const et = new Date(d.getTime() - 5 * 3600000); // approximate US Eastern
    return et.getUTCFullYear() + String(et.getUTCMonth() + 1).padStart(2, '0') + String(et.getUTCDate()).padStart(2, '0');
  };
  API.shiftKey = function (key, days) {
    const y = +key.slice(0, 4), m = +key.slice(4, 6) - 1, d = +key.slice(6, 8);
    const dt = new Date(Date.UTC(y, m, d + days));
    return dt.getUTCFullYear() + String(dt.getUTCMonth() + 1).padStart(2, '0') + String(dt.getUTCDate()).padStart(2, '0');
  };
  API.keyToLabel = function (key) {
    const dt = new Date(Date.UTC(+key.slice(0, 4), +key.slice(4, 6) - 1, +key.slice(6, 8), 12));
    return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  };

  // Run async jobs with limited concurrency
  API.pool = async function (items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } }
    });
    await Promise.all(workers);
    return out;
  };

  g.CE.API = API;
})(typeof window !== 'undefined' ? window : globalThis);
