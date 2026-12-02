/* =========================================================================
   CourtEdge — model.js
   Team model (winner / spread / total) and player prop model.
   Every adjustment is recorded as a "factor" so the UI can explain WHY.
   ========================================================================= */
(function (g) {
  'use strict';
  const M = g.CE.M;
  const Model = {};

  Model.CONST = {
    HCA: 2.2,            // home-court advantage, points
    SD_MARGIN: 12.5,     // std. dev. of final margin around expectation
    SD_TOTAL: 18.5,      // std. dev. of final total around expectation
    SHRINK_K: 8,         // early-season regression: rating * gp / (gp + K)
    B2B_PTS: 1.5,        // margin penalty for second night of back-to-back
    BPI_WEIGHT: 0.4,     // weight of ESPN BPI inside the model's win probability
    RECENT_INJ_DAYS: 14, // injuries older than this are already in season ratings
    ROTATION_MIN: 12,    // minutes in recent games to count as a rotation player
    INJ_PTS_W: 0.12,     // margin points lost per point the player scores (scaled by minutes)
    INJ_MIN_W: 0.03,     // extra margin points lost per minute (defense, rebounding, depth)
    INJ_TEAM_CAP: 9      // max total injury adjustment for one team
  };
  // A single team's score: var(X+Y) = SD_TOTAL², var(X−Y) = SD_MARGIN² → var(X) = (SD_TOTAL² + SD_MARGIN²) / 4
  Model.CONST.SD_TEAM = Math.sqrt((Math.pow(Model.CONST.SD_TOTAL, 2) + Math.pow(Model.CONST.SD_MARGIN, 2)) / 4);

  const daysBetween = (a, b) => Math.abs(new Date(a) - new Date(b)) / 86400000;
  const fmtPts = (x) => (x > 0 ? '+' : '') + x.toFixed(1);

  /* ------------------------------------------------------------------
     Team context: projected score, margin, total, plus reasons.
     game: slim game, standings: {teams, lg}, summary: slim summary|null,
     b2b: Set of team ids that played the day before, modelWeight: 0..1
     ------------------------------------------------------------------ */
  Model.teamContext = function (game, standings, summary, b2b, modelWeight, recent) {
    const C = Model.CONST;
    const lg = standings && standings.lg ? standings.lg : 114;
    const factors = [];
    const side = (t) => {
      const r = (standings && standings.teams[t.id]) || null;
      const gp = r ? r.gp : 0;
      const shrink = gp / (gp + C.SHRINK_K);
      const off = r && r.pf !== null ? (r.pf - lg) * shrink : 0;
      const def = r && r.pa !== null ? (r.pa - lg) * shrink : 0; // + = allows more than average
      return { t, r, gp, off, def, shrink };
    };
    const H = side(game.home), A = side(game.away);

    let homePts = lg + H.off + A.def + C.HCA / 2;
    let awayPts = lg + A.off + H.def - C.HCA / 2;
    factors.push({ key: 'rating', label: 'Season ratings (regressed)',
      detail: `${game.home.abbr} net ${fmtPts(H.off - H.def)} · ${game.away.abbr} net ${fmtPts(A.off - A.def)} per game`,
      impact: (H.off - H.def) - (A.off - A.def) });
    factors.push({ key: 'hca', label: 'Home court', detail: `${game.home.abbr} at home`, impact: C.HCA });

    // Back-to-back
    [[H, 1], [A, -1]].forEach(([S, sign]) => {
      if (b2b && b2b.has(S.t.id)) {
        if (sign > 0) { homePts -= C.B2B_PTS * 0.55; awayPts += C.B2B_PTS * 0.45; }
        else { awayPts -= C.B2B_PTS * 0.55; homePts += C.B2B_PTS * 0.45; }
        factors.push({ key: 'b2b', label: 'Back-to-back', detail: `${S.t.abbr} played yesterday (tired legs)`, impact: -sign * C.B2B_PTS });
      }
    });

    // Recent form (last 10 vs season win %)
    [[H, 1], [A, -1]].forEach(([S, sign]) => {
      if (S.r && S.r.l10pct !== null && S.gp >= 10) {
        const adj = M.clamp((S.r.l10pct - S.r.pct) * 4, -1.5, 1.5);
        if (Math.abs(adj) >= 0.3) {
          if (sign > 0) { homePts += adj / 2; awayPts -= adj / 2; } else { awayPts += adj / 2; homePts -= adj / 2; }
          factors.push({ key: 'form', label: 'Recent form', detail: `${S.t.abbr} ${S.r.l10} in last 10 (season ${S.r.w}-${S.r.l})`, impact: sign * adj });
        }
      }
    });

    // Injuries. With recent box scores: every rotation player (12+ min in the last games) who is now
    // Out/Doubtful moves the line by his scoring and minutes. Without box scores: team leaders only.
    const injNotes = { [game.home.id]: [], [game.away.id]: [] };
    const outIds = new Set();
    const gtd = [];
    if (summary) {
      [[H, 1], [A, -1]].forEach(([S, sign]) => {
        const list = summary.injuries[S.t.id] || [];
        const lead = summary.leaders[S.t.id] || {};
        const rec = recent && recent[S.t.id];
        const raw = [];
        list.forEach((inj) => {
          const st = (inj.status || '').toLowerCase();
          const isOut = st === 'out' || st.includes('doubt');
          const recentInj = inj.date ? daysBetween(inj.date, game.date) <= C.RECENT_INJ_DAYS : true;
          const role = lead.pts && lead.pts.id === inj.id ? 'pts' : (lead.reb && lead.reb.id === inj.id) || (lead.ast && lead.ast.id === inj.id) ? 'other' : null;
          const pl = rec && rec.players[inj.id];
          let impact = 0, basis = null;
          if (isOut) outIds.add(inj.id);
          if (isOut) {
            if (pl && pl.gp >= 1 && pl.min >= C.ROTATION_MIN) {
              impact = Math.min(5, C.INJ_PTS_W * pl.pts * Math.min(1.25, pl.min / 32) + C.INJ_MIN_W * pl.min);
              basis = `${pl.pts.toFixed(1)} pts, ${pl.min.toFixed(0)} min in ${pl.gp} of last ${rec.games}`;
            } else if (!rec && recentInj && role) {
              impact = role === 'pts' ? Math.min(4, 0.15 * lead.pts.value) : 1.2;
              basis = 'team leader';
            } else if (rec && role && recentInj && !(pl && pl.gp >= 1)) {
              impact = role === 'pts' ? Math.min(3, 0.12 * lead.pts.value) : 0.8;   // missed recent games, part-priced
              basis = 'team leader, already missed recent games';
            }
            if (st.includes('doubt')) impact *= 0.75;
          }
          if (!isOut && (st.includes('day') || st.includes('quest') || inj.fantasy === 'GTD')) gtd.push(`${inj.name} (${S.t.abbr})`);
          raw.push({ inj, impact, basis, recentInj, role, pl });
        });
        // Diminishing returns: depth absorbs some of each extra absence
        raw.sort((x, y) => y.impact - x.impact);
        const W = [1, 0.8, 0.65, 0.5, 0.4];
        let teamImpact = 0;
        raw.forEach((r, k) => {
          const eff = r.impact * (W[k] !== undefined ? W[k] : 0.3);
          r.eff = eff;
          teamImpact += eff;
        });
        teamImpact = Math.min(C.INJ_TEAM_CAP, teamImpact);
        if (teamImpact > 0) {
          if (sign > 0) { homePts -= teamImpact * 0.7; awayPts += teamImpact * 0.3; } else { awayPts -= teamImpact * 0.7; homePts += teamImpact * 0.3; }
          const names = raw.filter((r) => r.eff > 0.05).map((r) => r.inj.short || r.inj.name);
          factors.push({ key: 'inj', label: `Injuries (${S.t.abbr})`,
            detail: `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` +${names.length - 4} more` : ''} out${rec ? ' · from recent box scores' : ''}`,
            impact: -sign * teamImpact });
        }
        raw.forEach((r) => injNotes[S.t.id].push(Object.assign({}, r.inj, { applied: r.eff > 0.05, recent: r.recentInj, role: r.role,
          impact: r.eff || 0, basis: r.basis, recentMin: r.pl ? r.pl.min : null, recentPts: r.pl ? r.pl.pts : null })));
      });
    }

    const ourMargin = homePts - awayPts;
    const ourTotal = homePts + awayPts;

    // Blend with ESPN BPI on the win-probability scale, then back to points
    let modelMargin = ourMargin, bpiHome = null;
    const pOurs = M.phi(ourMargin / C.SD_MARGIN);
    if (summary && summary.bpi) {
      bpiHome = M.clamp(summary.bpi.home, 0.02, 0.98);
      const pModel = (1 - C.BPI_WEIGHT) * pOurs + C.BPI_WEIGHT * bpiHome;
      modelMargin = C.SD_MARGIN * M.invPhi(pModel);
      factors.push({ key: 'bpi', label: 'ESPN BPI second opinion',
        detail: `BPI ${game.home.abbr} ${(bpiHome * 100).toFixed(0)}% · ours ${(pOurs * 100).toFixed(0)}% (blended 60/40)`,
        impact: modelMargin - ourMargin });
    }

    // Market anchor
    const o = game.odds;
    const market = { margin: null, total: null, homeProb: null };
    if (o) {
      if (o.spread.home !== null) market.margin = -o.spread.home;
      if (o.total.line !== null) market.total = o.total.line;
      if (o.ml.home && o.ml.away) market.homeProb = M.noVig(M.americanToDecimal(o.ml.home), M.americanToDecimal(o.ml.away)).p1;
    }
    const w = M.clamp(modelWeight === undefined ? 0.55 : modelWeight, 0, 1);
    const margin = market.margin !== null ? w * modelMargin + (1 - w) * market.margin : modelMargin;
    const total = market.total !== null ? w * ourTotal + (1 - w) * market.total : ourTotal;

    // Win probability: anchor to the moneyline market itself when available
    let homeProb = M.phi(margin / C.SD_MARGIN);
    if (market.homeProb !== null) homeProb = w * M.phi(modelMargin / C.SD_MARGIN) + (1 - w) * market.homeProb;

    // Projected score — never tied, winner always matches win probability
    const scoreMargin = homeProb >= 0.5 ? Math.max(margin, 0.6) : Math.min(margin, -0.6);
    let hp = Math.round((total + scoreMargin) / 2), ap = Math.round((total - scoreMargin) / 2);
    if (homeProb >= 0.5 && hp <= ap) hp = ap + 1;
    if (homeProb < 0.5 && ap <= hp) ap = hp + 1;

    return {
      lg, H, A, factors, injNotes, outIds, gtd,
      ourMargin, ourTotal, modelMargin, bpiHome,
      market, weight: w,
      final: { margin, total, homePts: hp, awayPts: ap, homeProb },
      sdMargin: C.SD_MARGIN, sdTotal: C.SD_TOTAL, sdTeam: C.SD_TEAM,
      teamPts: { home: (total + margin) / 2, away: (total - margin) / 2 },
      ourTeamPts: { home: (ourTotal + modelMargin) / 2, away: (ourTotal - modelMargin) / 2 }
    };
  };

  /* ------------------------------------------------------------------
     Team bet: {market:'winner'|'spread'|'total', side:'home'|'away'|'over'|'under', line, dec}
     ------------------------------------------------------------------ */
  Model.teamProbs = function (ctx, bet) {
    const f = ctx.final;
    if (bet.market === 'winner') {
      const p = bet.side === 'home' ? f.homeProb : 1 - f.homeProb;
      return { win: p, loss: 1 - p, push: 0 };
    }
    if (bet.market === 'spread') {
      const mu = bet.side === 'home' ? f.margin : -f.margin;  // that team's expected margin
      const r = M.ouNormal(-bet.line, mu, ctx.sdMargin);       // covers if margin > -line
      return { win: r.over, loss: r.under, push: r.push };
    }
    if (bet.market === 'teamtotal') {
      const mu = bet.team === 'away' ? ctx.teamPts.away : ctx.teamPts.home;
      const r = M.ouNormal(bet.line, mu, ctx.sdTeam);
      return bet.side === 'over' ? { win: r.over, loss: r.under, push: r.push } : { win: r.under, loss: r.over, push: r.push };
    }
    const r = M.ouNormal(bet.line, f.total, ctx.sdTotal);
    return bet.side === 'over' ? { win: r.over, loss: r.under, push: r.push } : { win: r.under, loss: r.over, push: r.push };
  };

  // Team totals the market implies from its spread and total (books rarely differ by more than ~1 point)
  Model.impliedTeamTotals = function (o) {
    if (!o || o.spread.home === null || o.total.line === null) return null;
    const m = -o.spread.home, t = o.total.line;
    const out = { home: (t + m) / 2, away: (t - m) / 2, open: null };
    if (o.spread.openHome !== null && o.total.open !== null) {
      const mo = -o.spread.openHome, to = o.total.open;
      out.open = { home: (to + mo) / 2, away: (to - mo) / 2 };
    }
    return out;
  };
  // Nearest half-point line (books post .5 lines on team totals)
  Model.halfLine = (x) => Math.floor(x) + 0.5;

  Model.evalTeam = function (ctx, bet) {
    const probs = Model.teamProbs(ctx, bet);
    const ev = M.evaluate(probs, bet.dec);
    ev.verdict = M.verdict(ev.edge);
    return ev;
  };

  // Rank every market the sportsbook offers for this game
  Model.bestBets = function (ctx, game) {
    const o = game.odds;
    if (!o) return [];
    const D = M.americanToDecimal;
    const out = [];
    const add = (label, bet) => {
      if (!bet.dec || !isFinite(bet.dec) || (bet.line === null && bet.market !== 'winner')) return;
      const ev = Model.evalTeam(ctx, bet);
      out.push(Object.assign({ label }, bet, ev));
    };
    const h = game.home.abbr, a = game.away.abbr;
    if (o.ml.home) add(`${h} to win`, { market: 'winner', side: 'home', line: null, dec: D(o.ml.home), american: o.ml.home });
    if (o.ml.away) add(`${a} to win`, { market: 'winner', side: 'away', line: null, dec: D(o.ml.away), american: o.ml.away });
    if (o.spread.home !== null) {
      add(`${h} ${Model.fmtLine(o.spread.home)}`, { market: 'spread', side: 'home', line: o.spread.home, dec: D(o.spread.homeOdds), american: o.spread.homeOdds });
      add(`${a} ${Model.fmtLine(o.spread.away)}`, { market: 'spread', side: 'away', line: o.spread.away, dec: D(o.spread.awayOdds), american: o.spread.awayOdds });
    }
    if (o.total.line !== null) {
      add(`Over ${o.total.line}`, { market: 'total', side: 'over', line: o.total.line, dec: D(o.total.overOdds), american: o.total.overOdds });
      add(`Under ${o.total.line}`, { market: 'total', side: 'under', line: o.total.line, dec: D(o.total.underOdds), american: o.total.underOdds });
    }
    return out.sort((x, y) => y.edge - x.edge);
  };

  Model.fmtLine = function (x) {
    if (x === null || x === undefined || !isFinite(x)) return '—';
    if (Math.abs(x) < 1e-9) return 'PK';
    return (x > 0 ? '+' : '\u2212') + Math.abs(x).toFixed(1).replace(/\.0$/, '');
  };

  /* ------------------------------------------------------------------
     Player props
     games: parsed game log (newest first). stat: 'pts'|'reb'|'ast'|'tpm'
     opts: {ctx, teamSide:'home'|'away', playerId, teammateOut:boolean, b2b:boolean}
     ------------------------------------------------------------------ */
  Model.STATS = {
    pts: { label: 'Points', short: 'PTS', dist: 'normal' },
    reb: { label: 'Rebounds', short: 'REB', dist: 'count' },
    ast: { label: 'Assists', short: 'AST', dist: 'count' },
    tpm: { label: '3-Pointers Made', short: '3PM', dist: 'count' }
  };

  Model.propProjection = function (games, stat, opts) {
    opts = opts || {};
    const n = games.length;
    if (!n) return null;
    const vals = games.map((x) => x[stat]);
    const mins = games.map((x) => x.min);
    const last = (k) => games.slice(0, Math.min(k, n));
    const sum = (arr, key) => arr.reduce((s, x) => s + x[key], 0);
    const factors = [];

    const seasonMin = M.mean(mins);
    const l5 = last(5), l10 = last(10);
    const l5Min = M.mean(l5.map((x) => x.min));
    const projMin = n >= 5 ? 0.6 * l5Min + 0.4 * seasonMin : seasonMin;

    const rateSeason = sum(games, stat) / Math.max(1, sum(games, 'min'));
    const rateL10 = sum(l10, stat) / Math.max(1, sum(l10, 'min'));
    const rate = n >= 10 ? 0.5 * rateSeason + 0.5 * rateL10 : rateSeason;
    let mu = rate * projMin;
    factors.push({ label: 'Base projection', detail: `${projMin.toFixed(1)} min × ${(rate * 36).toFixed(1)} per 36`, mult: 1 });
    if (Math.abs(l5Min - seasonMin) >= 2.5 && n >= 5)
      factors.push({ label: 'Minutes trend', detail: `L5 ${l5Min.toFixed(1)} min vs season ${seasonMin.toFixed(1)}`, mult: 1 });

    const ctx = opts.ctx;
    const mult = (label, detail, m) => { if (Math.abs(m - 1) >= 0.005) { mu *= m; factors.push({ label, detail, mult: m }); } };
    if (ctx) {
      const lg = ctx.lg;
      const opp = opts.teamSide === 'home' ? ctx.A : ctx.H;
      // Game environment: projected total vs league average
      const envExp = stat === 'reb' ? 0.4 : 0.7;
      mult('Game pace / total', `Projected total ${ctx.final.total.toFixed(1)} vs avg ${(2 * lg).toFixed(1)}`,
        Math.pow(ctx.final.total / (2 * lg), envExp));
      // Opponent defense
      const defExp = stat === 'pts' || stat === 'tpm' ? 0.35 : 0.15;
      const oppPA = lg + opp.def;
      mult('Opponent defense', `${opp.t.abbr} allows ${oppPA.toFixed(1)} (regressed)`, Math.pow(oppPA / lg, defExp));
      // Blowout risk for heavy-minute players
      const absM = Math.abs(ctx.final.margin);
      if (absM >= 10 && projMin >= 28)
        mult('Blowout risk', `Projected margin ${absM.toFixed(1)} — starters may sit late`, Math.max(0.94, 1 - 0.004 * (absM - 8)));
    }
    if (opts.teammateOut && (stat === 'pts' || stat === 'ast'))
      mult('Usage boost', 'A top teammate is out', stat === 'pts' ? 1.05 : 1.04);
    if (opts.b2b) mult('Back-to-back', 'Second night — slight dip', 0.97);

    // Variance: shrink sample variance toward a prior, scaled to the projection
    const sMean = M.mean(vals) || 0.01;
    const sVar = M.variance(vals);
    const scale = mu / sMean;
    const prior = stat === 'pts' ? Math.pow(0.30 * mu, 2) : stat === 'tpm' ? 1.35 * mu : 1.25 * mu;
    let v = (Math.max(n - 1, 0) * sVar * scale * scale + 6 * prior) / (Math.max(n - 1, 0) + 6);
    const dist = Model.STATS[stat].dist;
    if (dist === 'normal') v = Math.max(v, 9); else v = Math.max(v, mu * 1.0);

    const hit = (line, side, arr) => {
      const xs = arr.map((x) => x[stat]);
      const k = xs.filter((x) => (side === 'over' ? x > line : x < line)).length;
      return { k, n: xs.length };
    };

    return {
      stat, n, mu, v, sd: Math.sqrt(v), dist, projMin, seasonMin, l5Min,
      avg: { season: sMean, l5: M.mean(l5.map((x) => x[stat])), l10: M.mean(l10.map((x) => x[stat])) },
      recent: l10.slice().reverse().map((x) => ({ v: x[stat], opp: x.opp, atVs: x.atVs, date: x.date })),
      factors,
      hitRates: (line, side) => ({ l5: hit(line, side, l5), l10: hit(line, side, l10), season: hit(line, side, games) })
    };
  };

  Model.propProbs = function (proj, side, line) {
    const r = proj.dist === 'normal' ? M.ouNormal(line, proj.mu, proj.sd) : M.ouCount(line, proj.mu, proj.v);
    return side === 'over' ? { win: r.over, loss: r.under, push: r.push } : { win: r.under, loss: r.over, push: r.push };
  };

  Model.evalProp = function (proj, side, line, dec) {
    const ev = M.evaluate(Model.propProbs(proj, side, line), dec);
    ev.verdict = M.verdict(ev.edge);
    return ev;
  };

  // Our fair line = the half-point line closest to a 50/50 over/under
  Model.fairPropLine = function (proj) {
    let best = null, bestGap = 9;
    const base = Math.floor(proj.mu);
    for (let k = base - 3; k <= base + 3; k++) {
      const line = k + 0.5;
      if (line < 0.5) continue;
      const p = Model.propProbs(proj, 'over', line).win;
      const gap = Math.abs(p - 0.5);
      if (gap < bestGap) { bestGap = gap; best = line; }
    }
    return best;
  };

  g.CE.Model = Model;
})(typeof window !== 'undefined' ? window : globalThis);
