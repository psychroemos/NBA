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
  Store.saveSettings = function (patch) {
    const s = Object.assign(Store.settings(), patch);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    return s;
  };

  Store.bets = function () {
    try { const a = JSON.parse(localStorage.getItem(BETS_KEY) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  };
  Store.saveBets = function (list) { localStorage.setItem(BETS_KEY, JSON.stringify(list)); };
  Store.addBet = function (bet) {
    const list = Store.bets();
    bet.id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    bet.createdAt = new Date().toISOString();
    bet.status = 'pending';
    list.unshift(bet);
    Store.saveBets(list);
    return bet;
  };
  Store.updateBet = function (id, patch) {
    const list = Store.bets();
    const i = list.findIndex((b) => b.id === id);
    if (i >= 0) { list[i] = Object.assign(list[i], patch); Store.saveBets(list); return list[i]; }
    return null;
  };
  Store.deleteBet = function (id) { Store.saveBets(Store.bets().filter((b) => b.id !== id)); };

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
    return JSON.stringify({ app: 'CourtEdge', version: 1, exportedAt: new Date().toISOString(), bets: Store.bets(), settings: Store.settings() }, null, 2);
  };
  Store.importJSON = function (text) {
    const d = JSON.parse(text);
    if (!d || !Array.isArray(d.bets)) throw new Error('This file is not a CourtEdge backup');
    const existing = Store.bets();
    const ids = new Set(existing.map((b) => b.id));
    const merged = existing.concat(d.bets.filter((b) => b && b.id && !ids.has(b.id)));
    Store.saveBets(merged.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    return merged.length - existing.length;
  };

  g.CE.Store = Store;
})(typeof window !== 'undefined' ? window : globalThis);
