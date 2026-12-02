/* =========================================================================
   CourtEdge — signals.js
   "Market Misreads": season database, schedule-adjusted ratings (SRS),
   luck (Pythagorean), schedule spots, independent signals, hold %, CLV.
   ========================================================================= */
(function (g) {
  'use strict';
  const M = g.CE.M;
  const Model = g.CE.Model;
  const Sig = {};

  Sig.CONST = {
    PYTH_EXP: 14,          // NBA Pythagorean exponent
    MIN_GP: 6,             // games before team signals are trusted
    SRS_PTS: 1.5,          // SRS vs market gap (points) to count as a signal
    LUCK_GAP: 0.10,        // win% vs scoring-expected win% gap between teams
    FATIGUE_GAP: 2,        // fatigue score gap (b2b = 2)
    MOVE_PTS: 0.5,         // spread / total line move
    MOVE_PROB: 0.02,       // moneyline no-vig move
    BPI_GAP: 0.03,         // BPI vs market win prob
    TOTAL_PTS: 2.0,        // adjusted-scoring total vs line
    TREND_PTS: 3.0,        // recent game totals vs line
    TEAM_PTS: 1.5,         // team total: adjusted scoring vs line
    TEAM_TREND: 2.5,       // team total: recent scoring vs line
    ROBUST_EDGE: 0.01,     // edge that must survive at the low model-trust check
    LOW_WEIGHT: 0.30,      // model trust used for the robustness check
    BPI_CONFLICT: 0.20,    // our pure model vs ESPN BPI win-probability gap that triggers a warning
    EST_DEC: 1.909,        // assumed price (−110) for estimated team-total lines
    MIN_AGREE: 3,          // signals needed for the Misreads board
    MIN_EDGE: 0.015,
    MAX_EDGE: 0.10
  };

  const keyToUTC = (k) => Date.UTC(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8));
  const dayDiff = (a, b) => Math.round((keyToUTC(a) - keyToUTC(b)) / 86400000);

  /* ------------------------------------------------------------------
     Season database
     results: [{key, id, homeId, awayId, hs, as}]
     ------------------------------------------------------------------ */
  Sig.buildSeason = function (results, HCA) {
    HCA = HCA === undefined ? Model.CONST.HCA : HCA;
    const teams = {};
    const T = (id) => teams[id] || (teams[id] = { id, games: [] });
    let ptsSum = 0, n = 0;
    results.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).forEach((r) => {
      T(r.homeId).games.push({ key: r.key, opp: r.awayId, home: true, pf: r.hs, pa: r.as });
      T(r.awayId).games.push({ key: r.key, opp: r.homeId, home: false, pf: r.as, pa: r.hs });
      ptsSum += r.hs + r.as; n += 2;
    });
    const lg = n ? ptsSum / n : 114;
    const ids = Object.keys(teams);

    // Opponent-adjusted offense (O) and defense (D, + = allows more): pts_i ≈ lg + O_i + D_opp ± HCA/2
    ids.forEach((id) => { teams[id].O = 0; teams[id].D = 0; });
    for (let it = 0; it < 60; it++) {
      const nO = {}, nD = {};
      ids.forEach((id) => {
        const t = teams[id];
        let so = 0, sd = 0;
        t.games.forEach((gm) => {
          const h = gm.home ? HCA / 2 : -HCA / 2;
          const o = teams[gm.opp];
          so += gm.pf - lg - o.D - h;
          sd += gm.pa - lg - o.O + h;
        });
        nO[id] = so / t.games.length;
        nD[id] = sd / t.games.length;
      });
      const mo = M.mean(Object.values(nO)), md = M.mean(Object.values(nD));
      ids.forEach((id) => { teams[id].O = 0.5 * teams[id].O + 0.5 * (nO[id] - mo); teams[id].D = 0.5 * teams[id].D + 0.5 * (nD[id] - md); });
    }

    ids.forEach((id) => {
      const t = teams[id];
      const gp = t.games.length;
      const pf = t.games.reduce((s, x) => s + x.pf, 0), pa = t.games.reduce((s, x) => s + x.pa, 0);
      const w = t.games.filter((x) => x.pf > x.pa).length;
      const close = t.games.filter((x) => Math.abs(x.pf - x.pa) <= 5);
      t.gp = gp; t.w = w; t.l = gp - w;
      t.pct = gp ? w / gp : 0.5;
      t.ppg = gp ? pf / gp : lg; t.papg = gp ? pa / gp : lg;
      t.net = t.ppg - t.papg;
      t.srs = t.O - t.D;
      const e = Sig.CONST.PYTH_EXP;
      t.pyth = pf > 0 ? Math.pow(pf, e) / (Math.pow(pf, e) + Math.pow(pa, e)) : 0.5;
      t.luck = t.pct - t.pyth;                    // + = record better than scoring
      t.closeW = close.filter((x) => x.pf > x.pa).length; t.closeL = close.length - t.closeW;
      t.shrink = gp / (gp + Model.CONST.SHRINK_K);
    });
    ids.forEach((id) => {
      const t = teams[id];
      t.sos = t.games.length ? M.mean(t.games.map((x) => teams[x.opp].srs)) : 0;
    });
    // SOS rank (1 = hardest)
    ids.slice().sort((a, b) => teams[b].sos - teams[a].sos).forEach((id, i) => { teams[id].sosRank = i + 1; });
    return { teams, lg, games: results.length, HCA };
  };

  /* ---------- Schedule spot for a team on date `key` ---------- */
  Sig.spot = function (season, teamId, key, isHome) {
    const t = season && season.teams[teamId];
    const out = { b2b: false, threeIn4: false, fourIn6: false, rest: null, roadGame: 0, fatigue: 0, notes: [] };
    if (!t) return out;
    // Completed games plus scheduled-but-unplayed games (e.g. tonight's slate when scanning tomorrow)
    const sched = (season.sched && season.sched[teamId]) || [];
    const seen = new Set(t.games.map((x) => x.key));
    const prev = t.games.concat(sched.filter((x) => !seen.has(x.key))).filter((x) => x.key < key)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (!prev.length) return out;
    const last = prev[prev.length - 1];
    out.rest = dayDiff(key, last.key) - 1;
    const within = (d) => prev.filter((x) => dayDiff(key, x.key) <= d).length;
    out.b2b = out.rest === 0;
    out.threeIn4 = within(3) >= 2;
    out.fourIn6 = within(5) >= 3;
    if (!isHome) {
      let k = 0;
      for (let i = prev.length - 1; i >= 0 && !prev[i].home; i--) k++;
      out.roadGame = k + 1;   // today is game N of the road trip
    }
    if (out.b2b) { out.fatigue += 2; out.notes.push('back-to-back'); }
    if (out.threeIn4) { out.fatigue += 1; out.notes.push('3rd game in 4 nights'); }
    if (out.fourIn6) { out.fatigue += 1; out.notes.push('4th game in 6 nights'); }
    if (out.roadGame >= 4) { out.fatigue += 1; out.notes.push(`game ${out.roadGame} of a road trip`); }
    if (out.rest !== null && out.rest >= 2 && !out.notes.length) out.notes.push(`${out.rest} days rest`);
    return out;
  };

  /* ---------- Hold % (the book's built-in margin) ---------- */
  Sig.hold = function (d1, d2) {
    if (!(d1 > 1) || !(d2 > 1)) return null;
    return 1 - 1 / (1 / d1 + 1 / d2);
  };
  Sig.holdGrade = function (h) {
    if (h === null || h === undefined || !isFinite(h)) return { label: '—', tone: 'neutral' };
    if (h < 0.04) return { label: 'Low', tone: 'good' };
    if (h <= 0.05) return { label: 'Standard', tone: 'neutral' };
    if (h <= 0.07) return { label: 'High', tone: 'lean' };
    return { label: 'Very high', tone: 'bad' };
  };
  Sig.gameHolds = function (o) {
    if (!o) return null;
    const D = M.americanToDecimal;
    const h = (a, b) => (a && b ? Sig.hold(D(a), D(b)) : null);
    return { ml: h(o.ml.home, o.ml.away), spread: o.spread.home !== null ? h(o.spread.homeOdds, o.spread.awayOdds) : null, total: o.total.line !== null ? h(o.total.overOdds, o.total.underOdds) : null };
  };

  /* ------------------------------------------------------------------
     Signals for one bet. bet: {market, side} on game g.
     Each signal: {key, label, state:'yes'|'no'|'against'|'na', detail}
     ------------------------------------------------------------------ */
  Sig.signals = function (bet, game, ctx, season, summary) {
    const C = Sig.CONST;
    const o = game.odds;
    const out = [];
    const add = (key, label, state, detail) => out.push({ key, label, state, detail });
    const key = Sig.gameKey(game);
    const H = season && season.teams[game.home.id], A = season && season.teams[game.away.id];
    const seasonOK = H && A && H.gp >= C.MIN_GP && A.gp >= C.MIN_GP;
    const fmt1 = (x) => (x >= 0 ? '+' : '\u2212') + Math.abs(x).toFixed(1);

    if (bet.market === 'teamtotal') {
      const over = bet.side === 'over', home = bet.team !== 'away';
      const X = home ? game.home : game.away, Y = home ? game.away : game.home;
      const SX = home ? H : A, SY = home ? A : H;
      const line = bet.line;
      if (seasonOK) {
        const proj = season.lg + SX.shrink * SX.O + SY.shrink * SY.D + (home ? season.HCA / 2 : -season.HCA / 2);
        const gap = (proj - line) * (over ? 1 : -1);
        add('adjScore', 'Schedule-adjusted scoring', gap >= C.TEAM_PTS ? 'yes' : gap <= -C.TEAM_PTS ? 'against' : 'no',
          `${X.abbr} offense vs ${Y.abbr} defense (opponent-adjusted) projects ${proj.toFixed(1)} vs line ${line}`);
        const last = (t, k) => t.games.filter((x) => x.key < key).slice(-5).map((x) => x[k]);
        const sc = M.mean(last(SX, 'pf')), al = M.mean(last(SY, 'pa'));
        const avg = (sc + al) / 2, g2 = (avg - line) * (over ? 1 : -1);
        add('trend', 'Recent scoring', g2 >= C.TEAM_TREND ? 'yes' : g2 <= -C.TEAM_TREND ? 'against' : 'no',
          `${X.abbr} scored ${sc.toFixed(1)} and ${Y.abbr} allowed ${al.toFixed(1)} over their last 5`);
      } else {
        add('adjScore', 'Schedule-adjusted scoring', 'na', 'Not enough games yet');
        add('trend', 'Recent scoring', 'na', 'Not enough games yet');
      }
      if (season) {
        const fx = Sig.spot(season, X.id, key, home), fy = Sig.spot(season, Y.id, key, !home);
        const tiredD = fy.fatigue - fx.fatigue;           // + = defense they face is more tired
        const st = over ? (tiredD >= C.FATIGUE_GAP ? 'yes' : tiredD <= -C.FATIGUE_GAP ? 'against' : 'no')
          : (tiredD <= -C.FATIGUE_GAP ? 'yes' : tiredD >= C.FATIGUE_GAP ? 'against' : 'no');
        add('spot', 'Schedule spot', st, `${X.abbr}: ${fx.notes.join(', ') || 'normal rest'} · ${Y.abbr}: ${fy.notes.join(', ') || 'normal rest'}`);
      } else add('spot', 'Schedule spot', 'na', 'Season data loading');
      const imp = Model.impliedTeamTotals(o);
      if (imp && imp.open) {
        const now = home ? imp.home : imp.away, op = home ? imp.open.home : imp.open.away;
        const mv = (now - op) * (over ? 1 : -1);
        add('move', 'Line movement', mv >= C.MOVE_PTS ? 'yes' : mv <= -C.MOVE_PTS ? 'against' : 'no',
          `Implied ${X.abbr} total ${op.toFixed(1)} → ${now.toFixed(1)} since open (from spread + total)`);
      } else add('move', 'Line movement', 'na', 'No opening line');
      add('bpi', 'ESPN BPI', 'na', 'BPI does not project team totals');
      return out;
    }

    if (bet.market === 'total') {
      const over = bet.side === 'over';
      const line = o && o.total.line;
      // 1. Adjusted scoring
      if (seasonOK && line !== null && line !== undefined) {
        const proj = 2 * season.lg + H.shrink * (H.O + H.D) + A.shrink * (A.O + A.D);
        const gap = (proj - line) * (over ? 1 : -1);
        add('adjScore', 'Schedule-adjusted scoring', gap >= C.TOTAL_PTS ? 'yes' : gap <= -C.TOTAL_PTS ? 'against' : 'no',
          `Opponent-adjusted offense & defense project ${proj.toFixed(1)} vs line ${line}`);
      } else add('adjScore', 'Schedule-adjusted scoring', 'na', 'Not enough games yet');
      // 2. Recent scoring trend
      if (seasonOK && line !== null && line !== undefined) {
        const last5 = (t) => t.games.filter((x) => x.key < key).slice(-5).map((x) => x.pf + x.pa);
        const all = last5(H).concat(last5(A));
        const avg = M.mean(all);
        const gap = (avg - line) * (over ? 1 : -1);
        add('trend', 'Recent game totals', gap >= C.TREND_PTS ? 'yes' : gap <= -C.TREND_PTS ? 'against' : 'no',
          `Both teams' last 5 games averaged ${avg.toFixed(1)} total points`);
      } else add('trend', 'Recent game totals', 'na', 'Not enough games yet');
      add('spot', 'Schedule spot', 'na', 'Not used for totals');
      // 4. Line movement
      if (o && o.total.open !== null && o.total.line !== null) {
        const mv = (o.total.line - o.total.open) * (over ? 1 : -1);
        add('move', 'Line movement', mv >= C.MOVE_PTS ? 'yes' : mv <= -C.MOVE_PTS ? 'against' : 'no',
          `Total ${o.total.open} → ${o.total.line} since open`);
      } else add('move', 'Line movement', 'na', 'No opening line');
      add('bpi', 'ESPN BPI', 'na', 'BPI does not project totals');
      return out;
    }

    // Side bets (winner / spread) on team X
    const isHome = bet.side === 'home';
    const X = isHome ? game.home : game.away, Y = isHome ? game.away : game.home;
    const SX = isHome ? H : A, SY = isHome ? A : H;
    const mktMarginHome = ctx && ctx.market.margin !== null ? ctx.market.margin : null;
    const mktProbHome = ctx && ctx.market.homeProb !== null ? ctx.market.homeProb
      : (mktMarginHome !== null ? M.phi(mktMarginHome / Model.CONST.SD_MARGIN) : null);

    // 1. SRS vs market
    if (seasonOK && mktMarginHome !== null) {
      const srsHome = H.shrink * H.srs - A.shrink * A.srs + season.HCA;
      const gap = (srsHome - mktMarginHome) * (isHome ? 1 : -1);
      const srsX = isHome ? srsHome : -srsHome, mktX = isHome ? mktMarginHome : -mktMarginHome;
      add('srs', 'Schedule-adjusted rating', gap >= C.SRS_PTS ? 'yes' : gap <= -C.SRS_PTS ? 'against' : 'no',
        `SRS says ${X.abbr} ${fmt1(srsX)} vs market ${X.abbr} ${fmt1(mktX)} · ${Y.abbr} schedule rank ${SY.sosRank}/30`);
    } else add('srs', 'Schedule-adjusted rating', 'na', seasonOK ? 'No market line' : 'Not enough games yet');

    // 2. Luck (record vs scoring)
    if (seasonOK) {
      const gap = SY.luck - SX.luck;
      const ex = (t) => `${t.w}-${t.l} (scoring says ${Math.round(t.pyth * t.gp)}-${t.gp - Math.round(t.pyth * t.gp)})`;
      add('luck', 'Record vs scoring', gap >= C.LUCK_GAP ? 'yes' : gap <= -C.LUCK_GAP ? 'against' : 'no',
        `${Y.abbr} ${ex(SY)} · ${X.abbr} ${ex(SX)}`);
    } else add('luck', 'Record vs scoring', 'na', 'Not enough games yet');

    // 3. Schedule spot
    if (season) {
      const fx = Sig.spot(season, X.id, key, isHome), fy = Sig.spot(season, Y.id, key, !isHome);
      const gap = fy.fatigue - fx.fatigue;
      const desc = (t, f) => `${t.abbr}: ${f.notes.length ? f.notes.join(', ') : 'normal rest'}`;
      add('spot', 'Schedule spot', gap >= C.FATIGUE_GAP ? 'yes' : gap <= -C.FATIGUE_GAP ? 'against' : 'no', `${desc(X, fx)} · ${desc(Y, fy)}`);
    } else add('spot', 'Schedule spot', 'na', 'Season data loading');

    // 4. Line movement
    let moved = false;
    if (o && bet.market === 'winner' && o.ml.home && o.ml.away && o.ml.openHome && o.ml.openAway) {
      const D = M.americanToDecimal;
      const now = M.noVig(D(o.ml.home), D(o.ml.away)).p1, open = M.noVig(D(o.ml.openHome), D(o.ml.openAway)).p1;
      const mv = (now - open) * (isHome ? 1 : -1);
      add('move', 'Line movement', mv >= C.MOVE_PROB ? 'yes' : mv <= -C.MOVE_PROB ? 'against' : 'no',
        `${X.abbr} win chance by market ${UIpct(isHome ? open : 1 - open)} → ${UIpct(isHome ? now : 1 - now)} since open`);
      moved = true;
    }
    if (!moved && o && o.spread.openHome !== null && o.spread.home !== null) {
      const mv = (o.spread.home - o.spread.openHome) * (isHome ? -1 : 1);   // + = moved toward X
      const lx = (v) => Model.fmtLine(isHome ? v : -v);
      add('move', 'Line movement', mv >= C.MOVE_PTS ? 'yes' : mv <= -C.MOVE_PTS ? 'against' : 'no',
        `${X.abbr} ${lx(o.spread.openHome)} → ${lx(o.spread.home)} since open`);
      moved = true;
    }
    if (!moved) add('move', 'Line movement', 'na', 'No opening line');

    // 5. ESPN BPI
    if (summary && summary.bpi && mktProbHome !== null) {
      const bx = isHome ? summary.bpi.home : summary.bpi.away;
      const mx = isHome ? mktProbHome : 1 - mktProbHome;
      const gap = bx - mx;
      add('bpi', 'ESPN BPI', gap >= C.BPI_GAP ? 'yes' : gap <= -C.BPI_GAP ? 'against' : 'no',
        `BPI gives ${X.abbr} ${UIpct(bx)} vs market ${UIpct(mx)}`);
    } else add('bpi', 'ESPN BPI', 'na', summary ? 'No BPI for this game' : 'Loading');
    return out;
  };

  // Large moves usually mean news (injury, rest, lineup) that the model may not know about
  Sig.bigMoves = function (game) {
    const o = game.odds, out = [];
    if (!o) return out;
    if (o.spread.openHome !== null && o.spread.home !== null && Math.abs(o.spread.home - o.spread.openHome) >= 3)
      out.push(`Spread moved ${Math.abs(o.spread.home - o.spread.openHome).toFixed(1)} pts since open (${game.home.abbr} ${Model.fmtLine(o.spread.openHome)} → ${Model.fmtLine(o.spread.home)})`);
    if (o.total.open !== null && o.total.line !== null && Math.abs(o.total.line - o.total.open) >= 4)
      out.push(`Total moved ${Math.abs(o.total.line - o.total.open).toFixed(1)} pts since open (${o.total.open} → ${o.total.line})`);
    return out;
  };

  function UIpct(x) { return (x * 100).toFixed(0) + '%'; }

  Sig.gameKey = function (game) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(game.date));
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    return get('year') + get('month') + get('day');
  };

  Sig.tally = function (signals) {
    const yes = signals.filter((s) => s.state === 'yes').length;
    const against = signals.filter((s) => s.state === 'against').length;
    const applicable = signals.filter((s) => s.state !== 'na').length;
    return { yes, against, applicable, total: signals.length };
  };

  const STORY = [
    ['luck', 'Record trap'], ['srs', 'Schedule-strength gap'], ['spot', 'Tired-legs spot'],
    ['adjScore', 'Scoring mismatch'], ['trend', 'Scoring trend'], ['bpi', 'Second model agrees'], ['move', 'Sharp money agrees']
  ];
  Sig.story = function (signals) {
    for (const [k, label] of STORY) if (signals.some((s) => s.key === k && s.state === 'yes')) return label;
    return 'Price gap';
  };

  Sig.qualifies = function (edge, t) {
    const C = Sig.CONST;
    return edge >= C.MIN_EDGE && edge < C.MAX_EDGE && t.yes >= C.MIN_AGREE && t.against <= t.yes - C.MIN_AGREE;
  };

  /* ------------------------------------------------------------------
     Misreads board for a slate
     items: [{game, ctx, summary}] (pre-game only)
     ------------------------------------------------------------------ */
  Sig.board = function (items, season) {
    const all = [];
    items.forEach(({ game, ctx, ctxLow, summary }) => {
      if (!ctx || game.state !== 'pre') return;
      const bets = Model.bestBets(ctx, game);
      const holds = Sig.gameHolds(game.odds);
      bets.forEach((b) => {
        const signals = Sig.signals(b, game, ctx, season, summary);
        const t = Sig.tally(signals);
        const hold = holds ? (b.market === 'winner' ? holds.ml : holds[b.market]) : null;
        const news = Sig.bigMoves(game);
        const newsBlock = news.length > 0;   // big move = lineup news; season ratings may be stale for this game
        const edgeLow = ctxLow ? Model.evalTeam(ctxLow, b).edge : null;
        b.edgeLow = edgeLow; b.robust = edgeLow !== null && edgeLow >= Sig.CONST.ROBUST_EDGE;
        b.bpiGap = Sig.bpiGap(ctx);
        all.push(Object.assign({}, b, { game, signals, tally: t, hold, story: Sig.story(signals), news, newsBlock,
          ok: Sig.qualifies(b.edge, t) && !newsBlock,
          dir: b.market === 'total' ? 'total-' + b.side : 'side-' + b.side }));
      });
    });
    // One pick per game direction (e.g. PHI ML vs PHI spread): keep the better edge
    const best = {};
    all.forEach((x) => {
      const k = x.game.id + ':' + x.dir;
      if (!best[k] || x.edge > best[k].edge) best[k] = x;
    });
    const uniq = Object.values(best);
    const picks = uniq.filter((x) => x.ok).sort((a, b) => b.tally.yes - a.tally.yes || b.edge - a.edge);
    const near = uniq.filter((x) => !x.ok && x.edge >= Sig.CONST.MIN_EDGE && x.edge < Sig.CONST.MAX_EDGE)
      .sort((a, b) => b.tally.yes - a.tally.yes || b.edge - a.edge).slice(0, 3);
    // Per game: its qualifying pick (if any) and its closest candidate
    const byGame = {};
    uniq.forEach((x) => {
      const e = byGame[x.game.id] || (byGame[x.game.id] = { pick: null, closest: null });
      if (x.ok && (!e.pick || x.tally.yes > e.pick.tally.yes || (x.tally.yes === e.pick.tally.yes && x.edge > e.pick.edge))) e.pick = x;
      if (!x.ok && x.edge >= Sig.CONST.MIN_EDGE && x.edge < Sig.CONST.MAX_EDGE &&
        (!e.closest || x.tally.yes > e.closest.tally.yes || (x.tally.yes === e.closest.tally.yes && x.edge > e.closest.edge))) e.closest = x;
    });
    return { picks, near, byGame, all: uniq, scanned: all.length, games: items.filter((i) => i.game.state === 'pre').length };
  };

  // Register scheduled games (not yet played) so schedule spots see them
  /* ------------------------------------------------------------------
     Team total angles. ESPN has no team-total odds, so the line is estimated
     from the spread and total (nearest .5) at an assumed −110. The user must
     confirm the real line and price at their book.
     ------------------------------------------------------------------ */
  Sig.nearHalf = (x) => Math.round(x - 0.5) + 0.5;
  Sig.teamTotalAngles = function (items, season, max) {
    const out = [];
    items.forEach(({ game, ctx, ctxLow, summary }) => {
      if (!ctx || game.state !== 'pre') return;
      const imp = Model.impliedTeamTotals(game.odds);
      if (!imp) return;
      const news = Sig.bigMoves(game);
      [['home', game.home], ['away', game.away]].forEach(([team, T]) => {
        const line = Sig.nearHalf(imp[team]);
        const cands = ['over', 'under'].map((side) => {
          const bet = { market: 'teamtotal', team, side, line, dec: Sig.CONST.EST_DEC };
          const ev = Model.evalTeam(ctx, bet);
          const signals = Sig.signals(bet, game, ctx, season, summary);
          const tally = Sig.tally(signals);
          const edgeLow = ctxLow ? Model.evalTeam(ctxLow, bet).edge : null;
          const x = Object.assign({}, bet, ev, { game, signals, tally, news, newsBlock: news.length > 0, estimated: true,
            label: `${T.abbr} ${side === 'over' ? 'Over' : 'Under'} ${line} (team total)`, implied: imp[team],
            proj: ctx.teamPts[team], edgeLow, robust: edgeLow !== null && edgeLow >= Sig.CONST.ROBUST_EDGE, bpiGap: Sig.bpiGap(ctx),
            story: Sig.story(signals), hold: null, dir: 'tt-' + team + '-' + side });
          x.tier = Sig.tier(x); x.score = Sig.score(x);
          return x;
        }).sort((a, b) => b.edge - a.edge);
        if (cands[0].tier.rank <= 1) out.push(cands[0]);
      });
    });
    return out.sort((a, b) => a.tier.rank - b.tier.rank || b.score - a.score).slice(0, max || 3);
  };

  Sig.addSchedule = function (season, games, key) {
    if (!season) return;
    season.sched = season.sched || {};
    (games || []).forEach((gm) => {
      [[gm.home.id, true, gm.away.id], [gm.away.id, false, gm.home.id]].forEach(([id, home, opp]) => {
        const list = season.sched[id] || (season.sched[id] = []);
        if (!list.some((x) => x.key === key)) list.push({ key, home, opp, scheduled: true });
      });
    });
  };

  /* ------------------------------------------------------------------
     Tiers: one shared definition used by Top Picks, Slate cards,
     Deep Dive and the Analyzer, so the app never gives two answers.
     ------------------------------------------------------------------ */
  Sig.TIERS = {
    misread: { key: 'misread', rank: 0, label: 'Misread', icon: '◎', tone: 'good', units: 1,
      size: '1 unit', note: 'Price edge and 3+ independent signals agree' },
    lean: { key: 'lean', rank: 1, label: 'Lean', icon: '▲', tone: 'lean', units: 0.5,
      size: '½ unit', note: 'Price edge with partial signal support' },
    best: { key: 'best', rank: 2, label: 'Best available', icon: '○', tone: 'neutral', units: 0.25,
      size: '¼ unit or skip', note: 'Small or no edge, weak signal support. The least-bad option left' }
  };
  Sig.tier = function (x) {
    const C = Sig.CONST, t = x.tally;
    if (x.edge < C.MAX_EDGE && !x.newsBlock && Sig.qualifies(x.edge, t)) return Sig.TIERS.misread;
    if (x.edge >= C.MIN_EDGE && x.edge < C.MAX_EDGE && !x.newsBlock && t.yes >= 2 && t.against < t.yes) return Sig.TIERS.lean;
    return Sig.TIERS.best;
  };
  // Within a tier: price edge (in %) plus net signal support
  Sig.score = function (x) { return x.edge * 100 + 0.8 * (x.tally.yes - x.tally.against) + (x.robust ? 1 : 0) - (x.bpiGap >= Sig.CONST.BPI_CONFLICT ? 1.5 : 0); };
  // How far our pure model's home win% is from ESPN BPI (BPI accounts for injuries and lineups)
  Sig.bpiGap = function (ctx) {
    if (!ctx || ctx.bpiHome === null || ctx.bpiHome === undefined) return null;
    return Math.abs(M.phi(ctx.ourMargin / Model.CONST.SD_MARGIN) - ctx.bpiHome);
  };

  /* ------------------------------------------------------------------
     Top Picks: always return at least `min` team bets (when the slate allows),
     ranked by tier then score. Order of preference:
       1. one pick per game, no big line move, not "too good to be true", edge > -3%
       2. a second pick from a game, but only a different market type (side vs total)
       3. flagged candidates (big line move / edge > 10%), clearly marked
     candidates: board.all entries (may span two dates)
     ------------------------------------------------------------------ */
  Sig.topPicks = function (candidates, min) {
    min = min || 4;
    const C = Sig.CONST;
    const enrich = candidates.map((x) => Object.assign(x, { tier: Sig.tier(x), score: Sig.score(x),
      flagged: x.newsBlock || x.edge >= C.MAX_EDGE }));
    const order = (a, b) => a.tier.rank - b.tier.rank || b.score - a.score;
    const sorted = enrich.slice().sort(order);
    const picks = [];
    const used = {};                  // gameId -> Set of market types used ('side' | 'total')
    const type = (x) => (x.market === 'total' ? 'total' : 'side');
    const take = (x) => { picks.push(x); (used[x.game.id] = used[x.game.id] || new Set()).add(type(x)); };
    const clean = (x) => !x.flagged && x.edge > -0.03;
    // Every misread and lean always makes the list (one per game direction already)
    sorted.filter((x) => clean(x) && x.tier.rank <= 1).forEach((x) => { if (!(used[x.game.id] && used[x.game.id].has(type(x)))) take(x); });
    // Fill: one per game
    for (const x of sorted) { if (picks.length >= min) break; if (clean(x) && !used[x.game.id]) take(x); }
    // Fill: second market type from a game
    for (const x of sorted) { if (picks.length >= min) break; if (clean(x) && !picks.includes(x) && !(used[x.game.id] && used[x.game.id].has(type(x)))) take(x); }
    // Last resort: flagged candidates
    for (const x of sorted) { if (picks.length >= min) break; if (!picks.includes(x) && !(used[x.game.id] && used[x.game.id].has(type(x)))) take(x); }
    picks.sort(order);
    return { picks, counts: { misread: picks.filter((p) => p.tier.key === 'misread').length, lean: picks.filter((p) => p.tier.key === 'lean').length,
      best: picks.filter((p) => p.tier.key === 'best').length }, scanned: candidates.length };
  };

  Sig.whyNot = function (x) {
    const C = Sig.CONST;
    if (x.newsBlock) return 'Line moved sharply since open (likely injury or lineup news). The model may be out of date for this game';
    if (x.tally.yes < C.MIN_AGREE) return `Edge ${(x.edge * 100).toFixed(1)}%, but only ${x.tally.yes} signal${x.tally.yes === 1 ? ' agrees' : 's agree'} (need ${C.MIN_AGREE})`;
    if (x.tally.against > x.tally.yes - C.MIN_AGREE) return `${x.tally.against} signal${x.tally.against === 1 ? '' : 's'} point the other way`;
    return '';
  };

  /* ------------------------------------------------------------------
     Closing Line Value
     bet: saved bet. close: {line, dec, otherDec}
     Returns {ev, pts, pClose, approx}
       ev  = expected return per 1 staked, using the closing market's probability
       pts = how many points better your line was (spreads / totals / props)
     ------------------------------------------------------------------ */
  Sig.clv = function (bet, close) {
    if (!close || !(close.dec > 1)) return null;
    let p = 1 / close.dec;
    if (close.otherDec > 1) p = (1 / close.dec) / (1 / close.dec + 1 / close.otherDec);
    else p = p / 1.0476;                    // assume a standard 4.55% margin when the other side is unknown
    let pBet = p, pts = null, approx = !(close.otherDec > 1) || !!close.implied;
    const Lb = bet.line, Lc = close.line;
    const sd = bet.market === 'spread' ? Model.CONST.SD_MARGIN : bet.market === 'total' ? Model.CONST.SD_TOTAL
      : bet.market === 'teamtotal' ? Model.CONST.SD_TEAM
      : Math.max(1.2, 0.3 * Math.max(Lb || 0, 1));
    if (bet.market !== 'winner' && Lb !== null && Lb !== undefined && Lc !== null && Lc !== undefined) {
      if (bet.market === 'spread') {
        pts = Lb - Lc;
        const mu = -Lc - sd * M.invPhi(1 - p);
        pBet = 1 - M.normCdf(-Lb, mu, sd);
      } else if (bet.side === 'over') {
        pts = Lc - Lb;
        const mu = Lc - sd * M.invPhi(1 - p);
        pBet = 1 - M.normCdf(Lb, mu, sd);
      } else {
        pts = Lb - Lc;
        const mu = Lc - sd * M.invPhi(p);
        pBet = M.normCdf(Lb, mu, sd);
      }
      if (bet.market === 'prop' && Math.abs(Lb - Lc) > 1e-9) approx = true;
    }
    return { ev: pBet * bet.dec - 1, pts, pClose: pBet, approx };
  };

  // Pull this bet's side out of a parsed odds object (closing line)
  Sig.closeFromOdds = function (bet, o) {
    if (!o) return null;
    const D = M.americanToDecimal;
    if (bet.market === 'winner') {
      const a = bet.side === 'home' ? o.ml.home : o.ml.away, b = bet.side === 'home' ? o.ml.away : o.ml.home;
      return a ? { line: null, dec: D(a), otherDec: b ? D(b) : null } : null;
    }
    if (bet.market === 'spread') {
      if (o.spread.home === null) return null;
      const home = bet.side === 'home';
      return { line: home ? o.spread.home : o.spread.away, dec: D(home ? o.spread.homeOdds : o.spread.awayOdds), otherDec: D(home ? o.spread.awayOdds : o.spread.homeOdds) };
    }
    if (bet.market === 'teamtotal') {
      const imp = Model.impliedTeamTotals(o);
      if (!imp) return null;
      return { line: bet.team === 'away' ? imp.away : imp.home, dec: Sig.CONST.EST_DEC, otherDec: Sig.CONST.EST_DEC, implied: true };
    }
    if (bet.market === 'total') {
      if (o.total.line === null) return null;
      const over = bet.side === 'over';
      return { line: o.total.line, dec: D(over ? o.total.overOdds : o.total.underOdds), otherDec: D(over ? o.total.underOdds : o.total.overOdds) };
    }
    return null;
  };

  Sig.clvStats = function (bets) {
    const withClv = bets.filter((b) => b.clv && isFinite(b.clv.ev));
    const settled = withClv.filter((b) => ['won', 'lost'].includes(b.status));
    const beat = withClv.filter((b) => b.clv.ev > 0).length;
    const avg = withClv.length ? M.mean(withClv.map((b) => b.clv.ev)) : null;
    const expProfit = settled.reduce((s, b) => s + b.clv.ev * b.stake, 0);
    return { n: withClv.length, beat, avg, expProfit, settledN: settled.length };
  };

  g.CE.Sig = Sig;
})(typeof window !== 'undefined' ? window : globalThis);
