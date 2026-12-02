/* =========================================================================
   CourtEdge — store.js
   Saved bets + settings in localStorage, settlement logic, stats.
   ========================================================================= */
(function (g) {
  'use strict';
  const Store = {};
  const BETS_KEY = 'ce_bets_v1';
  const SETTINGS_KEY = 'ce_settings_v1';

  Store.DEFAULTS = {
    oddsFormat: 'decimal',   // 'decimal' | 'american'
    bankroll: 5000,
    kellyFraction: 0,        // 0 = off. Turn on only after CLV proves an edge
    maxStakePct: 0.05,
    modelWeight: 0.40,       // trust in our model vs the sportsbook line
    modelTrustUnlocked: false, // locked at LOCKED_WEIGHT until the model is backtested
    dailyLossLimit: 0,       // 0 = off
    theme: 'dark',
    autoRefresh: true,
    currency: '₱'
  };

  Store.LOCKED_WEIGHT = 0.40;
  Store.SETTINGS_VERSION = 3;

  Store.settings = function () {
    let s;
    try { s = Object.assign({}, Store.DEFAULTS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
    catch (e) { s = Object.assign({}, Store.DEFAULTS); }
    // v3 migration: Kelly off and Model Trust locked, whatever was saved before
    if (!s.v || s.v < Store.SETTINGS_VERSION) {
      s.kellyFraction = 0;
      s.modelTrustUnlocked = false;
      s.modelWeight = Store.LOCKED_WEIGHT;
      s.v = Store.SETTINGS_VERSION;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
    }
    return s;
  };

  // The weight the model actually uses
  Store.effectiveWeight = function (s) {
    s = s || Store.settings();
    return s.modelTrustUnlocked ? s.modelWeight : Store.LOCKED_WEIGHT;
  };
  /* ---------- Change notifications (used by Sync) ---------- */
  const listeners = [];
  Store.onChange = (fn) => listeners.push(fn);
  Store._silent = false;
  const notify = (what) => { if (!Store._silent) listeners.forEach((fn) => { try { fn(what); } catch (e) { console.error(e); } }); };

  // Settings that follow you across devices (theme and auto-refresh stay per device)
  Store.SYNC_SETTINGS = ['oddsFormat', 'bankroll', 'kellyFraction', 'maxStakePct', 'modelWeight', 'modelTrustUnlocked', 'dailyLossLimit', 'currency'];

  Store.saveSettings = function (patch) {
    const old = Store.settings();
    const s = Object.assign({}, old, patch);
    const changed = Store.SYNC_SETTINGS.some((k) => JSON.stringify(old[k]) !== JSON.stringify(s[k]));
    if (changed && !Store._silent) s.syncUpdatedAt = Date.now();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    if (changed) notify('settings');
    return s;
  };

  /* ---------- Deleted-bet markers, so a delete on one device sticks on the others ---------- */
  const TOMB_KEY = 'ce_tombstones_v1';
  Store.tombstones = function () {
    try { const o = JSON.parse(localStorage.getItem(TOMB_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  };
  Store.saveTombstones = function (o) { localStorage.setItem(TOMB_KEY, JSON.stringify(o)); };
  Store.betTime = (b) => b.updatedAt || b.settledAt || b.createdAt || '';

  Store.bets = function () {
    try { const a = JSON.parse(localStorage.getItem(BETS_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  };
  Store.saveBets = function (list) { localStorage.setItem(BETS_KEY, JSON.stringify(list)); notify('bets'); };
  Store.addBet = function (bet) {
    const list = Store.bets();
    bet.id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    bet.createdAt = new Date().toISOString();
    bet.updatedAt = bet.createdAt;
    bet.status = 'pending';
    list.unshift(bet);
    Store.saveBets(list);
    return bet;
  };
  Store.updateBet = function (id, patch) {
    const list = Store.bets();
    const i = list.findIndex((b) => b.id === id);
    if (i >= 0) { list[i] = Object.assign(list[i], patch, { updatedAt: new Date().toISOString() }); Store.saveBets(list); return list[i]; }
    return null;
  };
  Store.deleteBet = function (id) {
    const t = Store.tombstones(); t[id] = new Date().toISOString(); Store.saveTombstones(t);
    Store.saveBets(Store.bets().filter((b) => b.id !== id));
  };
  Store.deleteAllBets = function () {
    const t = Store.tombstones(), now = new Date().toISOString();
    Store.bets().forEach((b) => { t[b.id] = now; });
    Store.saveTombstones(t);
    Store.saveBets([]);
  };

  /* ---------- Settlement ----------
     summary: parsed summary of the bet's game. Returns {status, value, progress} */
  Store.grade = function (bet, summary) {
    if (!summary) return null;
    const teams = Object.values(summary.teams || {});
    const home = teams.find((t) => t.homeAway === 'home');
    const away = teams.find((t) => t.homeAway === 'away');
    const st = summary.status || {};
    const done = !!st.completed;
    const live = st.state === 'in';
    const out = { done, live, detail: st.detail, period: st.period, clock: st.clock, value: null, status: null };
    if (!home || !away) return out;
    const hs = home.score || 0, as = away.score || 0;
    out.homeScore = hs; out.awayScore = as;

    const decide = (x) => (x > 0 ? 'won' : x < 0 ? 'lost' : 'push');
    if (bet.market === 'winner') {
      const diff = bet.side === 'home' ? hs - as : as - hs;
      out.value = diff;
      if (done) out.status = diff > 0 ? 'won' : 'lost';
    } else if (bet.market === 'spread') {
      const diff = (bet.side === 'home' ? hs - as : as - hs) + bet.line;
      out.value = diff;
      if (done) out.status = decide(diff);
    } else if (bet.market === 'total') {
      const tot = hs + as;
      out.value = tot;
      if (live) out.pace = Store.pace(tot, st.period, st.clock);
      if (done) out.status = decide(bet.side === 'over' ? tot - bet.line : bet.line - tot);
    } else if (bet.market === 'teamtotal') {
      const pts = bet.team === 'away' ? as : hs;
      out.value = pts;
      if (live) out.pace = Store.pace(pts, st.period, st.clock);
      if (done) out.status = decide(bet.side === 'over' ? pts - bet.line : bet.line - pts);
    } else if (bet.market === 'prop') {
      const p = summary.box && summary.box[bet.player.id];
      if (p) {
        out.value = p[bet.stat];
        out.min = p.min;
        if (done) out.status = (p.dnp || p.min === 0) ? 'void' : decide(bet.side === 'over' ? out.value - bet.line : bet.line - out.value);
      } else if (done) {
        out.status = 'void';  // player did not appear in the box score
      }
    }
    return out;
  };

  // Full-game pace projection from a live total
  Store.pace = function (total, period, clock) {
    const parts = String(clock || '0:00').split(':').map(Number);
    const remSec = parts.length === 2 ? parts[0] * 60 + parts[1] : Number(parts[0]) || 0;
    const elapsed = period <= 4 ? (period - 1) * 12 + (12 - remSec / 60) : 48 + (period - 5) * 5 + (5 - remSec / 60);
    if (elapsed < 3) return null;
    const gameLength = period > 4 ? 48 + (period - 4) * 5 : 48;
    return Math.round((total / elapsed) * gameLength);
  };

  Store.profit = function (bet) {
    if (bet.status === 'won') return bet.stake * (bet.dec - 1);
    if (bet.status === 'lost') return -bet.stake;
    return 0;
  };

  Store.stats = function (list) {
    const settled = list.filter((b) => ['won', 'lost', 'push', 'void'].includes(b.status));
    const agg = (arr) => {
      const w = arr.filter((b) => b.status === 'won').length;
      const l = arr.filter((b) => b.status === 'lost').length;
      const p = arr.filter((b) => b.status === 'push' || b.status === 'void').length;
      const staked = arr.filter((b) => b.status === 'won' || b.status === 'lost').reduce((s, b) => s + b.stake, 0);
      const profit = arr.reduce((s, b) => s + Store.profit(b), 0);
      return { w, l, p, n: arr.length, staked, profit, roi: staked > 0 ? profit / staked : 0 };
    };
    const today = new Date().toDateString();
    const todayLoss = settled.filter((b) => b.settledAt && new Date(b.settledAt).toDateString() === today)
      .reduce((s, b) => s + Store.profit(b), 0);
    return {
      all: agg(settled),
      backed: agg(settled.filter((b) => !b.againstModel)),
      against: agg(settled.filter((b) => b.againstModel)),
      pending: list.filter((b) => b.status === 'pending').length,
      pendingStake: list.filter((b) => b.status === 'pending').reduce((s, b) => s + b.stake, 0),
      todayNet: todayLoss
    };
  };

  Store.exportJSON = function () {
    return JSON.stringify({ app: 'CourtEdge', version: 2, exportedAt: new Date().toISOString(), bets: Store.bets(), settings: Store.settings(), shadow: Store.shadow() }, null, 2);
  };
  Store.importJSON = function (text) {
    const d = JSON.parse(text);
    if (!d || !Array.isArray(d.bets)) throw new Error('This file is not a CourtEdge backup');
    const existing = Store.bets();
    const ids = new Set(existing.map((b) => b.id));
    const merged = existing.concat(d.bets.filter((b) => b && b.id && !ids.has(b.id)));
    Store.saveBets(merged.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    if (Array.isArray(d.shadow)) {
      const sh = Store.shadow(), keys = new Set(sh.map((e) => e.key));
      Store.saveShadow(sh.concat(d.shadow.filter((e) => e && e.key && !keys.has(e.key))));
    }
    return merged.length - existing.length;
  };

  /* ------------------------------------------------------------------
     Pick tracker (shadow log): every pick the app showed, bet or not.
     First-seen line and price are kept (that's the "entry"); later scans only
     update the "last seen" fields until the game starts.
     ------------------------------------------------------------------ */
  const SHADOW_KEY = 'ce_shadow_v1';
  Store.shadow = function () {
    try { const a = JSON.parse(localStorage.getItem(SHADOW_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  };
  Store.saveShadow = function (list) {
    try { localStorage.setItem(SHADOW_KEY, JSON.stringify(list)); }
    catch (e) { localStorage.setItem(SHADOW_KEY, JSON.stringify(list.slice(-1500))); }
    notify('shadow');
  };
  Store.shadowKey = (p) => [p.eventId, p.market, p.team || '', p.side].join('|');
  Store.logPicks = function (entries) {
    const list = Store.shadow();
    const idx = new Map(list.map((e, i) => [e.key, i]));
    const now = new Date();
    let added = 0;
    entries.forEach((p) => {
      const key = Store.shadowKey(p);
      const started = new Date(p.startTime) <= now;
      if (idx.has(key)) {
        const e = list[idx.get(key)];
        if (started || e.status !== 'pending') return;
        Object.assign(e, { last: p.snap, lastSeenAt: now.toISOString(), seen: (e.seen || 1) + 1,
          bestTier: rankOf(p.snap.tier) < rankOf(e.bestTier) ? p.snap.tier : e.bestTier });
      } else {
        if (started) return;
        list.push({ key, eventId: p.eventId, startTime: p.startTime, dayKey: p.dayKey, home: p.home, away: p.away,
          market: p.market, team: p.team || null, side: p.side, source: p.source, estimated: !!p.estimated,
          first: p.snap, last: p.snap, bestTier: p.snap.tier, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), seen: 1,
          status: 'pending' });
        idx.set(key, list.length - 1);
        added++;
      }
    });
    Store.saveShadow(list);
    return added;
  };
  const TIER_RANK = { misread: 0, lean: 1, best: 2 };
  function rankOf(t) { return TIER_RANK[t] !== undefined ? TIER_RANK[t] : 9; }
  Store.TIER_UNITS = { misread: 1, lean: 0.5, best: 0.25 };

  // Settle one shadow entry from a game summary (uses the first-seen line and price)
  Store.settleShadow = function (e, summary, closeFn, clvFn) {
    const bet = { market: e.market, team: e.team, side: e.side, line: e.first.line, dec: e.first.dec };
    const gr = Store.grade(bet, summary);
    if (!gr || !gr.status) return false;
    e.status = gr.status;
    e.settledAt = new Date().toISOString();
    e.final = { home: gr.homeScore, away: gr.awayScore, value: gr.value };
    if (closeFn) {
      const c = closeFn(bet, summary.closing);
      if (c) { e.close = c; e.clv = clvFn(bet, c); }
    }
    return true;
  };

  Store.shadowStats = function (list, filter) {
    const arr = list.filter(filter || (() => true));
    const settled = arr.filter((e) => ['won', 'lost', 'push', 'void'].includes(e.status));
    const w = settled.filter((e) => e.status === 'won').length, l = settled.filter((e) => e.status === 'lost').length;
    let units = 0, risked = 0, flat = 0;
    settled.forEach((e) => {
      const u = Store.TIER_UNITS[e.first.tier] || 0.25;
      if (e.status === 'won') { units += u * (e.first.dec - 1); flat += e.first.dec - 1; }
      if (e.status === 'lost') { units -= u; flat -= 1; }
      if (e.status === 'won' || e.status === 'lost') risked += u;
    });
    const clv = arr.filter((e) => e.clv && isFinite(e.clv.ev));
    const graded = w + l;
    return { n: arr.length, settled: settled.length, pending: arr.filter((e) => e.status === 'pending').length, w, l, p: settled.length - w - l,
      winPct: graded ? w / graded : null, units, roi: risked > 0 ? units / risked : null, flat, flatRoi: graded ? flat / graded : null,
      clv: clv.length ? clv.reduce((s, e) => s + e.clv.ev, 0) / clv.length : null, clvN: clv.length,
      beat: clv.filter((e) => e.clv.ev > 0).length };
  };

  g.CE.Store = Store;
})(typeof window !== 'undefined' ? window : globalThis);
