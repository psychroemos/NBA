/* =========================================================================
   CourtEdge — app.js
   Views: Slate · Analyzer · Game Deep Dive · My Bets · Settings
   ========================================================================= */
(function () {
  'use strict';
  const { M, Model, API, Store, UI, Sig } = window.CE;
  const esc = UI.esc;
  const fmtLine = Model.fmtLine;

  /* ------------------------------------------------------------------
     State
     ------------------------------------------------------------------ */
  const S = {
    settings: Store.settings(),
    todayKey: null, dateKey: null,
    slate: null, slateErr: null, loadingSlate: false,
    standings: null, standingsErr: null,
    b2bByDate: {},
    games: {}, summaries: {}, sumErr: {}, sumLoading: {},
    rosters: {}, rosterErr: {}, rosterLoading: {},
    logs: {}, logLoading: {},
    an: freshAnalyzer(null),
    betsFilter: 'all', betLive: {}, betsUpdatedAt: null, updating: false,
    season: null, seasonLoading: false, seasonProgress: { d: 0, t: 0 }, seasonErr: null, calendar: null,
    scan: { loading: false, err: null, at: null, result: null, step: '' },
    recent: {}, recentLoading: {}, shadowAt: null, settlingShadow: false
  };

  function freshAnalyzer(gameId) {
    return { gameId, market: 'winner', side: 'home', teamSide: 'home', playerId: null, stat: 'pts',
      line: null, odds: '', other: '', stake: '', lineTouched: false, oddsTouched: false, tab: 'why' };
  }

  /* ------------------------------------------------------------------
     Icons
     ------------------------------------------------------------------ */
  const I = (p) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`;
  const ICON = {
    winner: I('<path d="M7 4h10v3a5 5 0 0 1-10 0V4Z"/><path d="M7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4M12 12v4M8 20h8M9.5 16h5"/>'),
    spread: I('<path d="M12 4v9M7.5 8.5h9M7 18.5h10"/>'),
    total: I('<path d="M17 5H7l5.5 7L7 19h10"/>'),
    prop: I('<circle cx="12" cy="7.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>'),
    teamtotal: I('<path d="M4 19V9M9.5 19V5M15 19v-7M20.5 19V8"/><path d="M3 19h18"/>'),
    refresh: I('<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>'),
    left: I('<path d="M15 5l-7 7 7 7"/>'),
    right: I('<path d="M9 5l7 7-7 7"/>'),
    save: I('<path d="M6 4h10l3 3v13H6z"/><path d="M9 4v5h6V4M9 20v-6h6v6"/>'),
    warn: I('<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M12 17.5v.5"/>'),
    trash: I('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
    live: I('<circle cx="12" cy="12" r="3"/><path d="M6.3 6.3a8 8 0 0 0 0 11.4M17.7 6.3a8 8 0 0 1 0 11.4"/>')
  };

  /* ------------------------------------------------------------------
     Routing
     ------------------------------------------------------------------ */
  function route() {
    const parts = (location.hash || '#/slate').replace(/^#\/?/, '').split('/');
    return { name: parts[0] || 'slate', id: parts[1] || null };
  }
  function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }

  let renderTimer = null;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      // Avoid clobbering a focused text input on the Analyzer; refresh the result panel instead
      const ae = document.activeElement;
      const typing = ae && ae.matches && ae.matches('input[type=text],input:not([type])');
      if (typing && route().name === 'analyze') updateAnalyzerLive();
      else if (typing) scheduleRender();   // wait until the user leaves the field
      else render();
    }, 120);
  }

  function render() {
    const r = route();
    document.querySelectorAll('[data-route]').forEach((a) => a.classList.toggle('active', a.dataset.route === r.name));
    const v = document.getElementById('view');
    let html;
    try {
      if (r.name === 'analyze') html = viewAnalyzer(r.id);
      else if (r.name === 'game') html = viewGame(r.id);
      else if (r.name === 'bets') html = viewBets();
      else if (r.name === 'settings') html = viewSettings();
      else html = viewSlate();
    } catch (err) {
      console.error(err);
      html = `<section class="page">${UI.banner('bad', `Something went wrong while drawing this page: ${esc(err.message)}`, '<button class="btn" data-act="retry">Try again</button>')}</section>`;
    }
    v.innerHTML = html;
    UI.countUp(v);
  }

  /* ------------------------------------------------------------------
     Data loading
     ------------------------------------------------------------------ */
  const hasLive = () => !!(S.slate && S.slate.games.some((g) => g.state === 'in'));
  const gameDateKey = (g) => API.etDateKey(new Date(g.date));

  async function loadSlate(dateKey, force) {
    S.loadingSlate = true;
    if (route().name === 'slate') render();
    try {
      S.slateKey = 'sb:' + (dateKey || 'today');
      const sb = await API.scoreboard(dateKey, { force, live: hasLive() });
      if (!dateKey) {
        S.todayKey = sb.day ? sb.day.replace(/-/g, '') : API.etDateKey();
        dateKey = S.todayKey;
      }
      S.dateKey = dateKey;
      S.slate = sb;
      S.slateErr = null;
      sb.games.forEach((g) => { S.games[g.id] = g; });
      if (sb.calendar && sb.calendar.length) S.calendar = sb.calendar;
    } catch (e) {
      S.slateErr = e.message;
      if (!S.dateKey) S.dateKey = dateKey || API.etDateKey();
    }
    await ensureStandings();
    await ensureB2B(S.dateKey);
    S.loadingSlate = false;
    scheduleRender();
    if (S.slate) loadSummaries(S.slate.games, force);
    ensureSeason().then(() => { if (!S.scan.result || force) runScan(force); });
  }

  /* ------------------------------------------------------------------
     Top Picks scan: the next games to tip off, team markets only.
     Scans the current US day; if it has fewer than 4 picks (or every game
     already started), also scans the next day.
     ------------------------------------------------------------------ */
  const MIN_PICKS = 4;
  async function runScan(force) {
    if (S.scan.loading || !S.todayKey) return;
    S.scan.loading = true; S.scan.err = null;
    const step = (t) => { S.scan.step = t; if (route().name === 'slate') scheduleRender(); };
    try {
      step('Loading team ratings…');
      await ensureStandings(force);
      await ensureSeason();
      if (!S.standings) throw new Error(S.standingsErr || 'Team ratings unavailable');
      if (!S.season) throw new Error(S.seasonErr || 'Season data unavailable');
      const keys = [S.todayKey, API.shiftKey(S.todayKey, 1)];
      let candidates = [], days = [], prevGames = null, prevKey = null;
      const angles = [];
      for (let d = 0; d < keys.length; d++) {
        const k = keys[d];
        if (d > 0) {
          const soFar = Sig.topPicks(candidates.slice(), MIN_PICKS).picks.length;
          if (soFar >= MIN_PICKS && candidates.length) break;
        }
        step(`Scanning ${API.keyToLabel(k)} games…`);
        const sb = await API.scoreboard(k, { force });
        sb.games.forEach((g) => { S.games[g.id] = g; });
        if (prevGames) Sig.addSchedule(S.season, prevGames, prevKey);
        prevGames = sb.games; prevKey = k;
        const pre = sb.games.filter((g) => g.state === 'pre' && g.odds);
        await ensureB2B(k);
        step(`Reading injury reports for ${pre.length} game${pre.length === 1 ? '' : 's'}…`);
        await API.pool(pre, 3, (g) => loadSummary(g.id, force));
        step('Checking who has been playing (recent box scores)…');
        await API.pool(pre, 2, (g) => ensureRecentFor(g));
        const items = pre.map((g) => ({ game: g, ctx: ctxFor(g.id), ctxLow: ctxFor(g.id, Sig.CONST.LOW_WEIGHT), summary: S.summaries[g.id] || null }));
        const bd = Sig.board(items, S.season);
        bd.all.forEach((x) => { x.dayKey = k; });
        candidates = candidates.concat(bd.all);
        Sig.teamTotalAngles(items, S.season, 6).forEach((x) => { x.dayKey = k; angles.push(x); });
        days.push({ key: k, games: sb.games.length, pre: pre.length, noOdds: sb.games.filter((g) => g.state === 'pre' && !g.odds).length });
      }
      const tp = Sig.topPicks(candidates, MIN_PICKS);
      const tt = angles.sort((x, y) => x.tier.rank - y.tier.rank || y.score - x.score).slice(0, 3);
      S.scan.result = Object.assign(tp, { days, angles: tt });
      S.scan.at = Date.now();
      S.scan.logged = logScan(tp.picks, tt);
    } catch (e) { S.scan.err = e.message; }
    S.scan.loading = false; S.scan.step = '';
    scheduleRender();
  }

  function ensureSeason() {
    if (S.season || !S.calendar || !S.todayKey) return Promise.resolve();
    if (!S.seasonPromise) S.seasonPromise = buildSeasonNow().finally(() => { if (!S.season) S.seasonPromise = null; });
    return S.seasonPromise;
  }
  async function buildSeasonNow() {
    S.seasonLoading = true; S.seasonErr = null;
    let lastPaint = 0;
    try {
      const res = await API.seasonResults(S.calendar, API.shiftKey(S.todayKey, 1), (d, t) => {
        S.seasonProgress = { d, t };
        if (Date.now() - lastPaint > 700 && route().name === 'slate') { lastPaint = Date.now(); scheduleRender(); }
      });
      if (!res.games.length) throw new Error(res.failed ? 'Could not download past results' : 'No completed games yet');
      S.season = Sig.buildSeason(res.games);
      S.seasonFailed = res.failed;
    } catch (e) { S.seasonErr = e.message; }
    S.seasonLoading = false;
    scheduleRender();
  }

  async function ensureStandings(force) {
    if (S.standings && !force) return;
    try { S.standings = await API.standings({ force }); S.standingsErr = null; }
    catch (e) { S.standingsErr = e.message; }
  }

  async function ensureB2B(dateKey) {
    if (!dateKey || S.b2bByDate[dateKey]) return;
    try {
      const y = await API.scoreboard(API.shiftKey(dateKey, -1));
      S.b2bByDate[dateKey] = new Set(y.games.flatMap((g) => [g.home.id, g.away.id]));
    } catch (e) { /* rest data optional */ }
  }

  function loadSummary(id, force) {
    S.sumPromise = S.sumPromise || {};
    if (S.sumLoading[id] && S.sumPromise[id]) return S.sumPromise[id];
    S.sumLoading[id] = true;
    S.sumPromise[id] = (async () => {
      try {
        const g = S.games[id];
        S.summaries[id] = await API.summary(id, { force, live: g && g.state === 'in' });
        delete S.sumErr[id];
      } catch (e) { S.sumErr[id] = e.message; }
      S.sumLoading[id] = false;
      scheduleRender();
    })();
    return S.sumPromise[id];
  }
  function loadSummaries(games, force) {
    API.pool(games, 3, (g) => loadSummary(g.id, force));
  }

  async function ensureRoster(teamId) {
    if (S.rosters[teamId] || S.rosterLoading[teamId] || S.rosterErr[teamId]) return;
    S.rosterLoading[teamId] = true;
    try { S.rosters[teamId] = await API.roster(teamId); }
    catch (e) { S.rosterErr[teamId] = e.message; }
    S.rosterLoading[teamId] = false;
    scheduleRender();
  }

  async function ensureLog(pid, teamId, gameId) {
    if (S.logs[pid] || S.logLoading[pid]) return;
    S.logLoading[pid] = true;
    try {
      const lg = await API.gamelog(pid);
      S.logs[pid] = { games: lg.games, limited: false };
    } catch (e) {
      // Fallback: rebuild the player's recent games from the team's last-5 box scores
      try {
        const sum = S.summaries[gameId];
        const evs = (sum && sum.lastFive[teamId]) || [];
        const res = await API.pool(evs, 2, (ev) => API.summary(ev.id));
        const games = res.map((s, i) => {
          const b = s && s.box[pid];
          if (!b || b.dnp || !b.min) return null;
          return { eventId: evs[i].id, date: evs[i].date, opp: evs[i].opp, atVs: evs[i].atVs, min: b.min, pts: b.pts, reb: b.reb, ast: b.ast, tpm: b.tpm };
        }).filter(Boolean).sort((a, b) => new Date(b.date) - new Date(a.date));
        S.logs[pid] = games.length ? { games, limited: true } : { games: [], error: e.message };
      } catch (e2) { S.logs[pid] = { games: [], error: e.message }; }
    }
    S.logLoading[pid] = false;
    scheduleRender();
  }

  function ctxFor(id, weight) {
    const g = S.games[id];
    if (!g || !S.standings) return null;
    return Model.teamContext(g, S.standings, S.summaries[id] || null, S.b2bByDate[gameDateKey(g)] || new Set(),
      weight === undefined ? Store.effectiveWeight(S.settings) : weight, S.recent);
  }

  /* ---------- Recent box scores: who has actually been playing ---------- */
  const RECENT_N = 5;
  async function ensureRecent(teamId, summary) {
    if (S.recent[teamId] || S.recentLoading[teamId]) return S.recentLoading[teamId] || null;
    const evs = ((summary && summary.lastFive[teamId]) || []).slice().sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, RECENT_N);
    if (!evs.length) return null;
    S.recentLoading[teamId] = (async () => {
      const sums = await API.pool(evs, 2, (ev) => API.summary(ev.id));
      const players = {};
      let games = 0;
      sums.forEach((sm) => {
        if (!sm || !sm.box) return;
        const inTeam = Object.entries(sm.box).filter(([, b]) => b.teamId === String(teamId));
        if (!inTeam.length) return;
        games++;
        inTeam.forEach(([id, b]) => {
          const pl = players[id] || (players[id] = { name: b.name, gp: 0, min: 0, pts: 0 });
          if (!b.dnp && b.min > 0) { pl.gp++; pl.min += b.min; pl.pts += b.pts; }
        });
      });
      Object.values(players).forEach((pl) => { if (pl.gp) { pl.min /= pl.gp; pl.pts /= pl.gp; } });
      if (games) S.recent[teamId] = { games, players };
      delete S.recentLoading[teamId];
      scheduleRender();
    })();
    return S.recentLoading[teamId];
  }
  function ensureRecentFor(g) {
    const sum = S.summaries[g.id];
    if (!sum) return Promise.resolve();
    return Promise.all([ensureRecent(g.home.id, sum), ensureRecent(g.away.id, sum)]);
  }

  /* ------------------------------------------------------------------
     Shared bits
     ------------------------------------------------------------------ */
  const oddsTxt = (dec) => M.formatOdds(dec, S.settings.oddsFormat);
  const amTxt = (am) => (am ? oddsTxt(M.americanToDecimal(am)) : '—');
  const cur = () => S.settings.currency || '₱';

  function statusTag(g) {
    if (g.state === 'in') return `<span class="tag live"><i class="dot"></i>LIVE · ${esc(g.detail || ('Q' + g.period + ' ' + g.clock))}</span>`;
    if (g.state === 'post') return `<span class="tag final">${esc(g.detail || 'Final')}</span>`;
    return `<span class="tag pre">${UI.dayLocal(g.date)} · ${UI.timeLocal(g.date)}</span>`;
  }

  function teamBlock(t, side, g) {
    const showScore = g.state !== 'pre';
    return `<div class="team ${side}">
      ${UI.logo(t, 44)}
      <div class="tn"><b>${esc(t.abbr)}</b><small>${esc(t.short)} · ${esc(t.record || '')}</small></div>
      ${showScore ? `<span class="score ${g.state === 'post' && t.score > (side === 'home' ? g.away.score : g.home.score) ? 'win' : ''}">${t.score === null ? '–' : t.score}</span>` : ''}
    </div>`;
  }

  function dataAge(key) {
    const m = API.meta[key];
    if (!m || !m.fetchedAt) return '';
    return `<span class="age" data-ago="${m.fetchedAt}">${UI.ago(m.fetchedAt)}</span>`;
  }

  /* ==================================================================
     VIEW: Today's Slate
     ================================================================== */
  function viewSlate() {
    const games = S.slate ? S.slate.games : [];
    const key = S.dateKey;
    const isToday = key && key === S.todayKey;
    const meta = API.meta[S.slateKey] || {};
    const board = computeBoard();
    let valueCount = 0;
    const cards = games.map((g) => {
      const c = slateCard(g, board);
      if (c.value) valueCount++;
      return c.html;
    }).join('');

    let banners = '';
    if (S.slateErr && !S.slate) banners += UI.banner('bad', `Couldn't load games: ${esc(S.slateErr)}`, '<button class="btn" data-act="refresh-slate">Try again</button>');
    if (meta.stale) banners += UI.banner('warn', `Offline — showing saved data from ${UI.ago(meta.fetchedAt)}. Lines may have moved.`, '<button class="btn" data-act="refresh-slate">Retry</button>');
    if (S.standingsErr && !S.standings) banners += UI.banner('warn', `Team ratings unavailable (${esc(S.standingsErr)}). Analysis is paused until they load.`, '<button class="btn" data-act="refresh-slate">Retry</button>');

    return `<section class="page">
      <div class="page-head">
        <div>
          <h1>Today's Slate</h1>
          <p class="sub">Lines from DraftKings via ESPN · Times shown in your local time</p>
        </div>
        <div class="date-nav">
          <button class="btn icon" data-act="date-prev" aria-label="Previous day">${ICON.left}</button>
          <div class="date-pill"><b>${key ? API.keyToLabel(key) : '—'}</b><small>${isToday ? 'Today (US)' : 'US date'}</small></div>
          <button class="btn icon" data-act="date-next" aria-label="Next day">${ICON.right}</button>
          ${!isToday ? '<button class="btn ghost" data-act="date-today">Today</button>' : ''}
          <button class="btn" data-act="refresh-slate" ${S.loadingSlate ? 'disabled' : ''}>${ICON.refresh}<span>${S.loadingSlate ? 'Loading…' : 'Refresh'}</span></button>
        </div>
      </div>
      ${banners}
      <div class="status-line">
        ${games.length ? `<span><b>${games.length}</b> games</span><span class="sep"></span><span><b class="c-good">${valueCount}</b> with a pick</span><span class="sep"></span>` : ''}
        <span>Updated ${meta.fetchedAt ? `<span data-ago="${meta.fetchedAt}">${UI.ago(meta.fetchedAt)}</span>` : '—'}</span>
        ${hasLive() ? '<span class="sep"></span><span class="c-live">Auto-refreshing live scores</span>' : ''}
      </div>
      ${topPicksHTML()}
      ${S.loadingSlate && !S.slate ? slateSkeleton() : ''}
      ${!S.loadingSlate && S.slate && !games.length ? `<div class="empty"><h3>No NBA games on this date</h3><p>Try the next day.</p><button class="btn" data-act="date-next">Next day ${ICON.right}</button></div>` : ''}
      <div class="grid-games">${cards}</div>
      <p class="fine">How to read a card: <b>Market</b> is the sportsbook line. <b>Ours</b> is the model's fair line. A card shows the game's Top Pick (with its rank and tier), or "No pick" with the closest candidate's signals. Your book's prices may differ, so enter your own odds in the Analyzer.</p>
    </section>`;
  }

  /* ------------------------------------------------------------------
     Market Misreads (signals board)
     ------------------------------------------------------------------ */
  const SIG_ICON = { yes: '✓', against: '✗', no: '○', na: '–' };
  function sigDots(signals) {
    const t = Sig.tally(signals);
    return `<span class="sdots" title="${t.yes} agree · ${t.against} against · ${t.applicable} applicable">${signals.map((x) => `<i class="sd-${x.state}"></i>`).join('')}<b>${t.yes}/${t.applicable}</b></span>`;
  }
  function sigList(signals) {
    return `<ul class="sigs">${signals.map((x) => `<li class="sg-${x.state}"><span class="si">${SIG_ICON[x.state]}</span><span><b>${esc(x.label)}</b><small>${esc(x.detail)}</small></span></li>`).join('')}</ul>`;
  }
  function misreadBadge() { return '<span class="badge tone-good sm"><i aria-hidden="true">◎</i>Misread</span>'; }
  function holdChip(h, label) {
    const gr = Sig.holdGrade(h);
    return `<span class="hold c-${gr.tone}" title="${esc(gr.label)} margin">${label ? esc(label) + ' ' : ''}${h === null || h === undefined ? '—' : (h * 100).toFixed(1) + '%'}</span>`;
  }

  // One board per render: the Slate cards and the Misreads panel read the same result
  function computeBoard() {
    if (!S.slate || !S.season || !S.standings) return null;
    const pre = S.slate.games.filter((g) => g.state === 'pre');
    if (!pre.length) return null;
    return Sig.board(pre.map((g) => ({ game: g, ctx: ctxFor(g.id), summary: S.summaries[g.id] || null })), S.season);
  }

  /* ------------------------------------------------------------------
     Pick tracker: log every Top Pick and team-total angle, settle later
     ------------------------------------------------------------------ */
  function snapOf(x, rank) {
    const ctx = ctxFor(x.game.id);
    const sig = {};
    x.signals.forEach((z) => { sig[z.key] = z.state; });
    return {
      label: x.label, line: x.line === undefined ? null : x.line, dec: x.dec, tier: x.tier.key, rank: rank || null,
      edge: x.edge, edgeLow: x.edgeLow === undefined ? null : x.edgeLow, robust: !!x.robust, pCond: x.pCond, breakEven: x.breakEven,
      yes: x.tally.yes, against: x.tally.against, applicable: x.tally.applicable, sig, story: x.story,
      hold: x.hold === undefined ? null : x.hold, news: !!x.newsBlock, bpiGap: x.bpiGap === undefined || x.bpiGap === null ? null : +x.bpiGap.toFixed(3), implied: x.implied === undefined ? null : x.implied,
      model: ctx ? { margin: +ctx.final.margin.toFixed(2), total: +ctx.final.total.toFixed(2), home: +ctx.teamPts.home.toFixed(2), away: +ctx.teamPts.away.toFixed(2), homeProb: +ctx.final.homeProb.toFixed(4) } : null,
      market: ctx ? { margin: ctx.market.margin, total: ctx.market.total, homeProb: ctx.market.homeProb } : null,
      injAdj: ctx ? ctx.factors.filter((f) => f.key === 'inj').map((f) => ({ team: f.label, impact: +f.impact.toFixed(2) })) : [],
      at: new Date().toISOString()
    };
  }
  function logScan(picks, angles) {
    const entry = (x, source, rank) => ({ eventId: x.game.id, startTime: x.game.date, dayKey: x.dayKey,
      home: { id: x.game.home.id, abbr: x.game.home.abbr }, away: { id: x.game.away.id, abbr: x.game.away.abbr },
      market: x.market, team: x.team || null, side: x.side, source, estimated: !!x.estimated, snap: snapOf(x, rank) });
    try {
      return Store.logPicks(picks.map((x, i) => entry(x, 'top', i + 1)).concat(angles.map((x) => entry(x, 'angle', null))));
    } catch (e) { console.error(e); return 0; }
  }

  async function settleShadow(force) {
    if (S.settlingShadow) return 0;
    const list = Store.shadow();
    const cutoff = Date.now() - 2.5 * 3600000;
    const due = list.filter((e) => e.status === 'pending' && new Date(e.startTime).getTime() < cutoff);
    if (!due.length) return 0;
    S.settlingShadow = true;
    const ids = [...new Set(due.map((e) => e.eventId))];
    let n = 0;
    await API.pool(ids, 3, async (id) => {
      try {
        const sum = await API.summary(id, { force: true });
        S.summaries[id] = sum;
        due.filter((e) => e.eventId === id).forEach((e) => { if (Store.settleShadow(e, sum, Sig.closeFromOdds, Sig.clv)) n++; });
      } catch (err) { /* try again later */ }
    });
    Store.saveShadow(list);
    S.settlingShadow = false;
    S.shadowAt = Date.now();
    if (n && route().name === 'bets') scheduleRender();
    return n;
  }

  /* ---------- Exports for review ---------- */
  const phTime = (iso) => { try { return new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); } catch (e) { return iso; } };
  function reviewSummary(sh) {
    const st = (f) => Store.shadowStats(sh, f);
    return {
      all: st(), top: st((e) => e.source === 'top'), angles: st((e) => e.source === 'angle'),
      byTier: { misread: st((e) => e.source === 'top' && e.first.tier === 'misread'), lean: st((e) => e.source === 'top' && e.first.tier === 'lean'), best: st((e) => e.source === 'top' && e.first.tier === 'best') },
      byMarket: { winner: st((e) => e.market === 'winner'), spread: st((e) => e.market === 'spread'), total: st((e) => e.market === 'total'), teamtotal: st((e) => e.market === 'teamtotal') },
      robust: st((e) => e.source === 'top' && e.first.robust), fragile: st((e) => e.source === 'top' && !e.first.robust)
    };
  }
  function reviewJSON() {
    const sh = Store.shadow();
    const s = S.settings;
    return JSON.stringify({
      app: 'CourtEdge', kind: 'review', version: 4, exportedAt: new Date().toISOString(),
      period: sh.length ? { from: sh.reduce((m, e) => (e.firstSeenAt < m ? e.firstSeenAt : m), sh[0].firstSeenAt), to: new Date().toISOString() } : null,
      settings: { bankroll: s.bankroll, oddsFormat: s.oddsFormat, modelTrust: Store.effectiveWeight(s), kelly: s.kellyFraction, maxStakePct: s.maxStakePct },
      thresholds: Sig.CONST, model: Model.CONST,
      summary: reviewSummary(sh), shadow: sh, bets: Store.bets()
    }, null, 2);
  }
  function reviewCSV() {
    const cols = ['tip_off_ph', 'first_seen_ph', 'game', 'source', 'market', 'pick', 'estimated_line', 'tier_first', 'rank_first', 'line_first', 'odds_first',
      'edge_first', 'edge_at_30pct_trust', 'robust', 'model_prob', 'break_even', 'signals_for', 'signals_against', 'signals_applicable', 'story', 'hold', 'model_vs_bpi_gap',
      'line_last', 'odds_last', 'tier_last', 'times_seen', 'status', 'final_score', 'result_value', 'close_line', 'close_odds', 'clv', 'units_result'];
    const q = (v) => { if (v === null || v === undefined) return ''; const t = String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const pct = (x) => (x === null || x === undefined || !isFinite(x) ? '' : (x * 100).toFixed(2));
    const rows = Store.shadow().map((e) => {
      const f = e.first, l = e.last || f, u = Store.TIER_UNITS[f.tier] || 0.25;
      const ures = e.status === 'won' ? u * (f.dec - 1) : e.status === 'lost' ? -u : e.status === 'pending' ? '' : 0;
      return [phTime(e.startTime), phTime(e.firstSeenAt), `${e.home.abbr} vs ${e.away.abbr}`, e.source, e.market, f.label, e.estimated ? 'yes' : 'no',
        f.tier, f.rank, f.line, f.dec && f.dec.toFixed(3), pct(f.edge), pct(f.edgeLow), f.robust ? 'yes' : 'no', pct(f.pCond), pct(f.breakEven),
        f.yes, f.against, f.applicable, f.story, pct(f.hold), pct(f.bpiGap), l.line, l.dec && l.dec.toFixed(3), l.tier, e.seen, e.status,
        e.final ? `${e.home.abbr} ${e.final.home} - ${e.final.away} ${e.away.abbr}` : '', e.final ? e.final.value : '',
        e.close ? (e.close.line === null || e.close.line === undefined ? '' : (+e.close.line).toFixed(1)) : '', e.close ? e.close.dec.toFixed(3) : '',
        e.clv ? pct(e.clv.ev) : '', ures === '' ? '' : (+ures).toFixed(3)].map(q).join(',');
    });
    return '\ufeff' + cols.join(',') + '\n' + rows.join('\n') + '\n';
  }
  async function saveFile(name, text, mime) {
    if (window.showSaveFilePicker) {
      try {
        const h = await window.showSaveFilePicker({ suggestedName: name, id: 'courtedge-export', startIn: 'documents',
          types: [{ description: mime === 'text/csv' ? 'CSV file' : 'JSON file', accept: { [mime]: [mime === 'text/csv' ? '.csv' : '.json'] } }] });
        const w = await h.createWritable(); await w.write(text); await w.close();
        UI.toast(`Saved ${esc(name)}`, 'good');
        return;
      } catch (e) { if (e && e.name === 'AbortError') return; /* fall back to a normal download */ }
    }
    const blob = new Blob([text], { type: mime + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    UI.toast(`Downloaded ${esc(name)}. Move it to Coding\\NBA\\exports`, 'good');
  }

  /* ------------------------------------------------------------------
     Top Picks panel (team markets only)
     ------------------------------------------------------------------ */
  function bpiWarn(g, gap) {
    return `<div class="warn">${ICON.warn}<span>Our model and ESPN BPI disagree by ${Math.round(gap * 100)} points on ${esc(g.home.abbr)}'s win chance. BPI accounts for injuries and lineups, so the model may be missing something here. Check the injury news before betting.</span></div>`;
  }
  function robustChip(x) {
    if (x.edgeLow === null || x.edgeLow === undefined) return '';
    return x.robust
      ? `<div class="robust ok" title="Edge recomputed with the model trusted only ${Math.round(Sig.CONST.LOW_WEIGHT * 100)}%">✓ Holds at ${Math.round(Sig.CONST.LOW_WEIGHT * 100)}% model trust (${UI.signedPct(x.edgeLow)})</div>`
      : `<div class="robust" title="Edge recomputed with the model trusted only ${Math.round(Sig.CONST.LOW_WEIGHT * 100)}%">Fragile: ${UI.signedPct(x.edgeLow)} at ${Math.round(Sig.CONST.LOW_WEIGHT * 100)}% model trust</div>`;
  }
  function tierBadge(t, sm) { return `<span class="badge tone-${t.tone}${sm === false ? '' : ' sm'}"><i aria-hidden="true">${t.icon}</i>${esc(t.label)}</span>`; }
  const unitAmt = () => Math.max(10, Math.round((S.settings.bankroll * 0.01) / 10) * 10);

  function topPicksHTML() {
    const sc = S.scan;
    const head = (right) => `<div class="mr-head"><div><h2><span class="mr-ic">◎</span>Top Picks</h2>
      <small>The ${MIN_PICKS} best team bets (winner, spread, total) on the next games to tip off, ranked. Player props are left out on purpose.</small></div>${right || ''}</div>`;
    if (!sc.result) {
      if (sc.err && !sc.loading) return `<section class="panel misreads">${head()}${UI.banner('warn', `Scan failed: ${esc(sc.err)}`, '<button class="btn" data-act="scan">Try again</button>')}</section>`;
      if (!S.season && !S.seasonErr) {
        const pr = S.seasonProgress, pct = pr.t ? (pr.d / pr.t) * 100 : 3;
        return `<section class="panel misreads">${head()}<div class="mr-load"><span>Building the season database… ${pr.d}/${pr.t || '?'} days</span>
          <div class="pbar"><i style="width:${pct.toFixed(0)}%"></i></div><small>First time only (about 20–40 seconds). After this, past days are cached.</small></div></section>`;
      }
      if (S.seasonErr) return `<section class="panel misreads">${head()}${UI.banner('warn', `Season data unavailable: ${esc(S.seasonErr)}`, '<button class="btn" data-act="season-retry">Retry</button>')}</section>`;
      return `<section class="panel misreads">${head()}<div class="mr-load">${UI.spinner(sc.step || 'Scanning games…')}</div></section>`;
    }
    const r = sc.result, c = r.counts;
    const right = `<div class="tp-meta">
      <div class="tp-counts">${c.misread ? `<span class="c-good">◎ ${c.misread} Misread</span>` : ''}${c.lean ? `<span class="c-lean">▲ ${c.lean} Lean</span>` : ''}${c.best ? `<span class="c-neutral">○ ${c.best} Best available</span>` : ''}</div>
      <small>${r.scanned} bets scanned · ${r.days.map((d) => `${API.keyToLabel(d.key)} (${d.pre} game${d.pre === 1 ? '' : 's'})`).join(' + ')} · <span data-ago="${sc.at}">${UI.ago(sc.at)}</span></small>
      <button class="btn sm" data-act="scan" ${sc.loading ? 'disabled' : ''}>${ICON.refresh}<span>${sc.loading ? esc(sc.step || 'Scanning…') : 'Scan again'}</span></button></div>`;
    if (!r.picks.length) {
      const noOdds = r.days.reduce((n, d) => n + d.noOdds, 0);
      return `<section class="panel misreads">${head(right)}<div class="mr-empty">${UI.badge(M.VERDICTS.pass)}<div><b>Nothing to scan yet.</b><small>${noOdds ? `${noOdds} upcoming game${noOdds > 1 ? 's have' : ' has'} no sportsbook line yet. Lines usually post the day before.` : 'No upcoming games with lines.'}</small></div></div></section>`;
    }
    const u = unitAmt();
    const card = (x, i) => {
      const g = x.game, t = x.tier;
      const other = x.dayKey !== S.todayKey;
      const units = t.units, amt = Math.round((u * units) / 10) * 10;
      let flag = x.newsBlock ? `<div class="warn">${ICON.warn}<span>${esc(x.news.join(' · '))}. Check the news first.</span></div>`
        : x.edge >= Sig.CONST.MAX_EDGE ? `<div class="warn">${ICON.warn}<span>Edge above 10% is rare. The model has probably missed news. Verify first.</span></div>` : '';
      if (x.bpiGap >= Sig.CONST.BPI_CONFLICT) flag += bpiWarn(x.game, x.bpiGap);
      return `<article class="mr-card tp-${t.key}">
        <div class="mr-top"><span class="tp-rank">#${i + 1}</span>${tierBadge(t)}<span class="mr-story">${esc(x.story)}</span><span class="edge c-${x.edge >= 0 ? (t.key === 'best' ? 'neutral' : t.tone) : 'bad'}">${UI.signedPct(x.edge)}</span></div>
        <h3>${esc(x.label)} <small>@ ${oddsTxt(x.dec)}</small></h3>
        <div class="mr-match">${UI.logo(g.home, 20)}<b>${esc(g.home.abbr)}</b><span class="vs">vs</span><b>${esc(g.away.abbr)}</b>${UI.logo(g.away, 20)}<span class="c-muted">· ${other ? UI.dayLocal(g.date) + ' ' : ''}${UI.timeLocal(g.date)}</span></div>
        <div class="mr-row">${sigDots(x.signals)}<span class="c-muted">Model ${UI.pct(x.pCond)} vs need ${UI.pct(x.breakEven)}</span>${holdChip(x.hold, 'Hold')}</div>
        ${robustChip(x)}
        <div class="tp-size tp-size-${t.key}"><span>Stake guide</span><b>${t.key === 'best' ? `${UI.money(amt, cur())} max, or skip` : `${esc(t.size)} · ${UI.money(amt, cur())}`}</b><small>${esc(t.note)}</small></div>
        ${flag}
        <details class="tp-sig"><summary>Why this pick</summary>${sigList(x.signals)}</details>
        <footer><button class="btn ghost sm" data-act="go-game" data-id="${g.id}">Deep Dive</button>
        <button class="btn primary sm" data-act="analyze-pick" data-id="${g.id}" data-market="${x.market}" data-side="${x.side}" data-line="${x.line === null ? '' : x.line}">Analyze</button></footer>
      </article>`;
    };
    const note = c.best ? `<div class="tp-note">${ICON.warn}<span><b>${c.best} of these ${c.best === 1 ? 'is' : 'are'} "Best available"</b>, which means a small or no edge without signal support. ${c.misread + c.lean ? '' : 'The slate has nothing strong today. '}They are here because you asked for at least ${MIN_PICKS}. Keep them small, or skip them. My Bets tracks each tier separately so you can see if they're worth it.</span></div>` : '';
    const angleRow = (x) => {
      const g = x.game, T = x.team === 'away' ? g.away : g.home;
      return `<li>${tierBadge(x.tier)}
        <span class="nr-l">${UI.logo(T, 18)}<b>${esc(x.label.replace(' (team total)', ''))}</b><small>${esc(g.home.abbr)} vs ${esc(g.away.abbr)} · ${x.dayKey !== S.todayKey ? UI.dayLocal(g.date) + ' ' : ''}${UI.timeLocal(g.date)}</small></span>
        <span class="tt-num"><small>Model</small><b>${x.proj.toFixed(1)}</b></span><span class="tt-num"><small>Implied</small><b>${x.implied.toFixed(1)}</b></span>
        ${sigDots(x.signals)}<span class="edge c-${x.tier.tone}">${UI.signedPct(x.edge)}<small> at 1.91</small></span>
        <button class="btn sm" data-act="analyze-tt" data-id="${g.id}" data-team="${x.team}" data-side="${x.side}" data-line="${x.line}">Analyze</button></li>`;
    };
    const anglesHTML = r.angles && r.angles.length ? `<div class="tt-angles"><h4>Team total angles <small>estimated lines · confirm the line and price at your book</small></h4>
      <ul class="near tt">${r.angles.map(angleRow).join('')}</ul>
      <p class="fine">ESPN doesn't carry team-total odds, so these lines are worked out from the spread and total (nearest .5) at an assumed 1.91. If your book's line is better for you, the edge is bigger; if worse, re-check it in the Analyzer before betting.</p></div>`
      : `<div class="tt-angles"><h4>Team total angles</h4><p class="c-muted">None today: no team total has a price edge with signal support. You can still check any team in Deep Dive → Fair lines.</p></div>`;
    const logged = Store.shadow().length;
    return `<section class="panel misreads tp">${head(right)}${note}<div class="mr-grid">${r.picks.map(card).join('')}</div>${anglesHTML}
      <p class="fine tp-log">${ICON.save}<span>Every pick on this panel is logged to the <a href="#/bets">Pick tracker</a> (${logged} so far), bet or not, and graded after the game. Export it from My Bets in a week for review.</span></p>
      <p class="fine">Tiers: <b class="c-good">◎ Misread</b> price edge + ${Sig.CONST.MIN_AGREE}+ signals agree · <b class="c-lean">▲ Lean</b> price edge ≥ ${(Sig.CONST.MIN_EDGE * 100).toFixed(1)}% with more signals for than against · <b>○ Best available</b> the least-bad remaining bet. 1 unit = 1% of your bankroll (${UI.money(u, cur())}). At most one side and one total per game.</p></section>`;
  }

  function slateSkeleton() {
    return `<div class="grid-games">${Array.from({ length: 6 }, () => `<article class="game-card sk">${UI.skeleton('40%', '14px')}<div style="height:14px"></div>${UI.skeleton('100%', '44px')}<div style="height:14px"></div>${UI.skeleton('100%', '54px')}</article>`).join('')}</div>`;
  }

  function slateCard(g, board) {
    const ctx = S.standings ? ctxFor(g.id) : null;
    const o = g.odds;
    const summaryReady = !!S.summaries[g.id] || !!S.sumErr[g.id];
    // Same tiers as Top Picks: show this game's Top Pick, or its best tiered candidate
    const tops = S.scan.result ? S.scan.result.picks.filter((x) => x.game.id === g.id) : [];
    let pick = tops[0] || null, closest = null;
    if (!pick && board) {
      const mine = board.all.filter((x) => x.game.id === g.id)
        .map((x) => Object.assign(x, { tier: Sig.tier(x), score: Sig.score(x) }))
        .sort((a, b) => a.tier.rank - b.tier.rank || b.score - a.score);
      if (mine[0] && mine[0].tier.rank <= 1) pick = mine[0]; else closest = mine[0] || null;
    }
    const value = !!pick;
    const rank = pick && S.scan.result ? S.scan.result.picks.indexOf(pick) : -1;

    // One answer per game: a Misread, or nothing. No separate price-only verdict.
    let bestHTML;
    if (g.state !== 'pre') bestHTML = `<div class="best muted">${g.state === 'in' ? 'Game in progress. Pre-game analysis is locked.' : 'Final'}</div>`;
    else if (!o) bestHTML = '<div class="best muted">No sportsbook line yet. Check Fair Lines in Deep Dive.</div>';
    else if (!S.season && S.seasonErr) bestHTML = '<div class="best muted">Signals unavailable (season data didn\'t load)</div>';
    else if (!ctx || !summaryReady || !S.season) bestHTML = `<div class="best">${UI.skeleton('55%', '22px')}</div>`;
    else if (pick) bestHTML = `<div class="best">${rank >= 0 ? `<span class="tp-rank sm">#${rank + 1}</span>` : ''}${tierBadge(pick.tier)}<span><b>${esc(pick.label)}</b> @ ${oddsTxt(pick.dec)}${tops.length > 1 ? ` <small>+${tops.length - 1} more</small>` : ''}</span>${sigDots(pick.signals)}<span class="edge c-${pick.edge >= 0 && pick.tier.key !== 'best' ? pick.tier.tone : 'neutral'}">${UI.signedPct(pick.edge)}</span></div>`;
    else if (closest) bestHTML = `<div class="best muted"><span class="nomr">No pick</span><span>Closest: <b class="c-text">${esc(closest.label)}</b></span>${sigDots(closest.signals)}</div>`;
    else bestHTML = '<div class="best muted"><span class="nomr">No pick</span><span>No price value at DraftKings</span></div>';

    const ourSpread = ctx ? `${esc(ctx.final.margin >= 0 ? g.home.abbr : g.away.abbr)} ${fmtLine(-Math.abs(M.roundHalf(ctx.final.margin)))}` : '…';
    const html = `<article class="game-card ${value ? 'has-value' : ''}" style="--home:${esc(g.home.color)};--away:${esc(g.away.color)}">
      <header>${statusTag(g)}${g.note ? `<span class="note">${esc(g.note)}</span>` : ''}</header>
      <div class="matchup">
        ${teamBlock(g.home, 'home', g)}
        <span class="vs">vs</span>
        ${teamBlock(g.away, 'away', g)}
      </div>
      <div class="lines">
        <div><label>Spread</label><b>${o && o.spread.home !== null ? `${esc(g.home.abbr)} ${fmtLine(o.spread.home)}` : '—'}</b><small>Ours ${ourSpread}</small></div>
        <div><label>Total</label><b>${o && o.total.line !== null ? o.total.line : '—'}</b><small>Ours ${ctx ? M.roundHalf(ctx.final.total) : '…'}</small></div>
        <div><label>Win %</label><b>${ctx ? `${UI.pct(ctx.final.homeProb, 0)}` : '…'}</b><small>${esc(g.home.abbr)} by model</small></div>
      </div>
      ${o ? (() => { const hd = Sig.gameHolds(o); return `<div class="holds"><span title="The sportsbook's built-in margin on each market. Lower is better for you.">Book's cut</span>${holdChip(hd.ml, 'ML')}${holdChip(hd.spread, 'Spread')}${holdChip(hd.total, 'Total')}</div>`; })() : ''}
      ${bestHTML}
      <footer>
        <button class="btn ghost" data-act="go-game" data-id="${g.id}">Deep Dive</button>
        <button class="btn primary" data-act="go-analyze" data-id="${g.id}">Analyze Bet</button>
      </footer>
    </article>`;
    return { html, value };
  }

  /* ==================================================================
     VIEW: Bet Analyzer
     ================================================================== */
  function applyDefaults() {
    const a = S.an, g = S.games[a.gameId];
    if (!g) return;
    const o = g.odds;
    const fo = (am) => (am ? M.formatOdds(M.americanToDecimal(am), S.settings.oddsFormat) : '');
    if (a.market === 'winner' || a.market === 'spread') { if (a.side !== 'home' && a.side !== 'away') a.side = 'home'; }
    else if (a.side !== 'over' && a.side !== 'under') a.side = 'over';

    if (a.market === 'winner') {
      a.line = null;
      if (!a.oddsTouched) a.odds = o ? fo(a.side === 'home' ? o.ml.home : o.ml.away) : '';
    } else if (a.market === 'spread') {
      if (!a.lineTouched) a.line = o && o.spread.home !== null ? (a.side === 'home' ? o.spread.home : o.spread.away) : null;
      if (!a.oddsTouched) a.odds = o ? fo(a.side === 'home' ? o.spread.homeOdds : o.spread.awayOdds) : '';
    } else if (a.market === 'total') {
      if (!a.lineTouched) a.line = o && o.total.line !== null ? o.total.line : null;
      if (!a.oddsTouched) a.odds = o ? fo(a.side === 'over' ? o.total.overOdds : o.total.underOdds) : '';
    } else if (a.market === 'teamtotal') {
      if (a.teamSide !== 'home' && a.teamSide !== 'away') a.teamSide = 'home';
      const imp = Model.impliedTeamTotals(o);
      if (!a.lineTouched) a.line = imp ? Sig.nearHalf(imp[a.teamSide]) : null;
      if (!a.oddsTouched) a.odds = '';
    } else {
      if (!a.oddsTouched) a.odds = '';
      if (!a.lineTouched) a.line = null;
    }
  }

  function parseLine(s) {
    const t = String(s || '').trim().replace(/\u2212/g, '-').toUpperCase();
    if (t === 'PK' || t === 'PICK') return 0;
    const n = Number(t);
    return t !== '' && isFinite(n) ? n : null;
  }

  function propState() {
    const a = S.an, g = S.games[a.gameId];
    const team = a.teamSide === 'home' ? g.home : g.away;
    const out = { team, roster: S.rosters[team.id] || null, rosterErr: S.rosterErr[team.id] };
    if (!out.roster) ensureRoster(team.id);
    if (!a.playerId) return out;
    const log = S.logs[a.playerId];
    if (!log) { ensureLog(a.playerId, team.id, g.id); out.loadingLog = true; return out; }
    out.log = log;
    if (!log.games.length) return out;
    const ctx = ctxFor(g.id);
    const notes = ctx ? (ctx.injNotes[team.id] || []) : [];
    out.teammateOut = notes.some((i) => i.applied && i.id !== a.playerId);
    out.b2b = (S.b2bByDate[gameDateKey(g)] || new Set()).has(team.id);
    out.proj = Model.propProjection(log.games, a.stat, { ctx, teamSide: a.teamSide, teammateOut: out.teammateOut, b2b: out.b2b });
    if (out.proj && a.line === null) a.line = Model.fairPropLine(out.proj);
    return out;
  }

  // Core computation used by the result panel and by Save Bet
  function analysis() {
    const a = S.an, g = S.games[a.gameId];
    if (!g) return { state: 'nogame' };
    const ctx = ctxFor(g.id);
    if (!ctx) return { state: 'loading', g };
    const odds = M.parseOdds(a.odds);
    const A = { state: 'ok', g, ctx, odds, warnings: [] };

    if (a.market === 'prop') {
      A.prop = propState();
      if (!a.playerId) return Object.assign(A, { state: 'need-player' });
      if (A.prop.loadingLog) return Object.assign(A, { state: 'loading-log' });
      if (!A.prop.proj) return Object.assign(A, { state: 'no-log' });
      if (a.line === null) return Object.assign(A, { state: 'need-line' });
      A.probs = Model.propProbs(A.prop.proj, a.side, a.line);
      A.hit = A.prop.proj.hitRates(a.line, a.side);
      if (A.prop.log.limited) A.warnings.push('Season game log unavailable — using only the last 5 team games. Treat with caution.');
      if (A.prop.proj.n < 6) A.warnings.push(`Small sample: only ${A.prop.proj.n} games this season.`);
      const other = M.parseOdds(a.other);
      if (other && odds) {
        const nv = M.noVig(odds.dec, other.dec);
        A.propMarket = { hold: Sig.hold(odds.dec, other.dec), fair: nv.p1 };
      }
      const inj = playerInjury(g, A.prop.team.id, a.playerId);
      if (inj) A.warnings.push(`${inj.name} is listed ${inj.status}. Props are usually voided if he doesn't play, but minutes may be limited if he does.`);
    } else {
      if (a.market !== 'winner' && a.line === null) return Object.assign(A, { state: 'need-line' });
      const tb = { market: a.market, side: a.side, line: a.line, team: a.market === 'teamtotal' ? a.teamSide : undefined };
      A.probs = Model.teamProbs(ctx, tb);
      if (ctx.market.margin === null) A.warnings.push('No sportsbook line to anchor to — this verdict uses the model only and is less reliable.');
      A.signals = Sig.signals(tb, g, ctx, S.season, S.summaries[g.id] || null);
      const hd = Sig.gameHolds(g.odds);
      A.hold = hd && a.market !== 'teamtotal' ? (a.market === 'winner' ? hd.ml : hd[a.market]) : null;
      const bg = Sig.bpiGap(ctx);
      if (bg >= Sig.CONST.BPI_CONFLICT) A.warnings.unshift(`Our model and ESPN BPI disagree by ${Math.round(bg * 100)} points on ${g.home.abbr}'s win chance. BPI accounts for injuries and lineups, so the model may be missing something. Check the news.`);
      if (a.market === 'teamtotal') A.warnings.push("ESPN has no team-total odds. The line starts at the spread + total estimate. Enter your book's line and price.");
      const ctxLow = ctxFor(g.id, Sig.CONST.LOW_WEIGHT);
      A.probsLow = ctxLow ? Model.teamProbs(ctxLow, tb) : null;
      Sig.bigMoves(g).forEach((t) => A.warnings.push(t + '. Big moves usually mean injury or lineup news the model may not have.'));
      if (ctx.gtd.length) A.warnings.push(`Game-time decisions: ${ctx.gtd.join(', ')}. Re-check close to tip-off.`);
    }
    const denom = A.probs.win + A.probs.loss;
    A.pCond = denom > 0 ? A.probs.win / denom : 0;
    if (odds) {
      A.ev = M.evaluate(A.probs, odds.dec);
      A.verdict = M.verdict(A.ev.edge);
      if (A.verdict.key === 'check') A.warnings.unshift('Edge above 10% is rare against an efficient market. The model has likely missed news (injury, rest, lineup). Verify before betting.');
      const s = S.settings;
      const k = A.ev.kelly * (s.kellyFraction || 0);
      A.suggest = s.kellyFraction > 0 ? Math.round(Math.min(k, s.maxStakePct) * s.bankroll / 10) * 10 : 0;
      if (A.probsLow) { A.edgeLow = M.evaluate(A.probsLow, odds.dec).edge; A.robust = A.edgeLow >= Sig.CONST.ROBUST_EDGE; }
    }
    if (g.state !== 'pre') A.warnings.unshift(g.state === 'in' ? 'This game is live. The model is pre-game only and does not handle in-game betting.' : 'This game has finished.');
    return A;
  }

  function playerInjury(g, teamId, pid) {
    const sum = S.summaries[g.id];
    const list = sum && sum.injuries[teamId];
    return list ? list.find((i) => i.id === pid) || null : null;
  }

  function viewAnalyzer(id) {
    const games = S.slate ? S.slate.games : [];
    if (id && S.an.gameId !== id) { S.an = freshAnalyzer(id); applyDefaults(); }
    if (!S.an.gameId) {
      const first = games.find((g) => g.state === 'pre') || games[0];
      if (first) { S.an = freshAnalyzer(first.id); applyDefaults(); }
    }
    const a = S.an, g = S.games[a.gameId];
    if (!g) {
      return `<section class="page"><div class="page-head"><div><h1>Bet Analyzer</h1></div></div>
        ${S.loadingSlate || !S.slate ? UI.spinner('Loading games…') : '<div class="empty"><h3>No games loaded</h3><p>Open the Slate and pick a date with games.</p><a class="btn" href="#/slate">Go to Slate</a></div>'}</section>`;
    }
    if (!S.summaries[g.id] && !S.sumErr[g.id]) loadSummary(g.id);

    const options = games.slice();
    if (!options.find((x) => x.id === g.id)) options.unshift(g);
    const gameOpts = options.map((x) => `<option value="${x.id}" ${x.id === g.id ? 'selected' : ''}>${esc(x.home.abbr)} vs ${esc(x.away.abbr)} · ${x.state === 'pre' ? UI.timeLocal(x.date) : x.state === 'in' ? 'LIVE' : 'Final'}</option>`).join('');

    const tile = (k, icon, label, sub) => `<button class="tile ${a.market === k ? 'on' : ''}" data-act="an-market" data-v="${k}" aria-pressed="${a.market === k}">${icon}<b>${label}</b><small>${sub}</small></button>`;

    const stats = loseStreakBanner();
    return `<section class="page analyzer">
      <div class="page-head">
        <div><h1>Bet Analyzer</h1><p class="sub">Pick the game, tap your bet, then type the line and odds you see at your sportsbook.</p></div>
      </div>
      ${stats}
      <div class="an-grid">
        <div class="panel an-input">
          <div class="step"><span class="step-n">1</span><div class="step-b"><label for="an-game">Game</label>
            <select id="an-game" data-in="an-game">${gameOpts}</select>
            <div class="mini-match">${UI.logo(g.home, 26)}<b>${esc(g.home.abbr)}</b><span class="vs">vs</span><b>${esc(g.away.abbr)}</b>${UI.logo(g.away, 26)}${statusTag(g)}</div>
          </div></div>
          <div class="step"><span class="step-n">2</span><div class="step-b"><label>Bet type</label>
            <div class="tiles">
              ${tile('winner', ICON.winner, 'Winner', 'Moneyline')}
              ${tile('spread', ICON.spread, 'Spread', 'Handicap')}
              ${tile('total', ICON.total, 'Total', 'Over / Under')}
              ${tile('teamtotal', ICON.teamtotal, 'Team Total', 'One team')}
              ${tile('prop', ICON.prop, 'Player', 'Higher risk')}
            </div>
          </div></div>
          <div class="step"><span class="step-n">3</span><div class="step-b"><label>Your pick</label>${pickControls(g)}</div></div>
          <div class="step"><span class="step-n">4</span><div class="step-b">${lineOddsControls(g)}</div></div>
          <div class="step"><span class="step-n">5</span><div class="step-b"><label for="an-stake">Stake (${esc(cur())})</label>
            <div class="row">
              <input id="an-stake" type="text" inputmode="decimal" data-in="an-stake" value="${esc(a.stake)}" placeholder="0" autocomplete="off">
              <span id="an-suggest">${suggestHTML()}</span>
            </div>
          </div></div>
          <div id="an-save">${saveButtonHTML()}</div>
        </div>
        <div class="panel an-result" id="an-result" aria-live="polite">${resultHTML()}</div>
      </div>
    </section>`;
  }

  function pickControls(g) {
    const a = S.an, o = g.odds;
    const teamBtn = (side) => {
      const t = side === 'home' ? g.home : g.away;
      let extra = '';
      if (a.market === 'spread' && o && o.spread.home !== null) extra = `<em>${fmtLine(side === 'home' ? o.spread.home : o.spread.away)}</em>`;
      if (a.market === 'winner' && o) extra = `<em>${amTxt(side === 'home' ? o.ml.home : o.ml.away)}</em>`;
      return `<button class="pick ${a.side === side ? 'on' : ''}" data-act="an-side" data-v="${side}" aria-pressed="${a.side === side}">${UI.logo(t, 30)}<span><b>${esc(t.abbr)}</b><small>${side === 'home' ? 'Home' : 'Away'}</small></span>${extra}</button>`;
    };
    const ouBtn = (side) => `<button class="pick ou ${a.side === side ? 'on' : ''}" data-act="an-side" data-v="${side}" aria-pressed="${a.side === side}"><b>${side === 'over' ? 'Over' : 'Under'}</b></button>`;

    if (a.market === 'winner' || a.market === 'spread') return `<div class="picks">${teamBtn('home')}<span class="vs">vs</span>${teamBtn('away')}</div>`;
    if (a.market === 'total') return `<div class="picks">${ouBtn('over')}${ouBtn('under')}</div>`;
    if (a.market === 'teamtotal') {
      const seg2 = ['home', 'away'].map((sd) => { const t = sd === 'home' ? g.home : g.away;
        return `<button class="seg-b ${a.teamSide === sd ? 'on' : ''}" data-act="an-team" data-v="${sd}">${UI.logo(t, 20)} ${esc(t.abbr)}</button>`; }).join('');
      return `<div class="seg">${seg2}</div><div class="picks">${ouBtn('over')}${ouBtn('under')}</div>`;
    }

    // Player prop
    const ps = propState();
    const teamSeg = ['home', 'away'].map((s) => {
      const t = s === 'home' ? g.home : g.away;
      return `<button class="seg-b ${a.teamSide === s ? 'on' : ''}" data-act="an-team" data-v="${s}">${UI.logo(t, 20)} ${esc(t.abbr)}</button>`;
    }).join('');
    let players;
    if (ps.roster) {
      const sum = S.summaries[g.id];
      const lead = (sum && sum.leaders[ps.team.id]) || {};
      const leadIds = new Set(Object.values(lead).map((x) => x.id));
      const injList = (sum && sum.injuries[ps.team.id]) || [];
      const injOf = (p) => { const i = injList.find((x) => x.id === p.id); return i ? i.status : p.injury; };
      const sorted = ps.roster.slice().sort((x, y) => {
        const ox = /out/i.test(injOf(x) || '') ? 2 : leadIds.has(x.id) ? 0 : 1;
        const oy = /out/i.test(injOf(y) || '') ? 2 : leadIds.has(y.id) ? 0 : 1;
        return ox - oy || x.name.localeCompare(y.name);
      });
      players = `<div class="chips players">${sorted.map((p) => {
        const inj = injOf(p);
        const out = inj && /out/i.test(inj);
        return `<button class="chip ${a.playerId === p.id ? 'on' : ''} ${out ? 'out' : inj ? 'gtd' : ''}" data-act="an-player" data-id="${p.id}" title="${esc(inj || '')}">${leadIds.has(p.id) ? '<i class="star">★</i>' : ''}${esc(p.short)}<small>${esc(p.pos)}${inj ? ' · ' + esc(inj) : ''}</small></button>`;
      }).join('')}</div>`;
    } else if (ps.rosterErr) players = UI.banner('bad', `Couldn't load roster: ${esc(ps.rosterErr)}`);
    else players = UI.spinner('Loading roster…');

    const statChips = Object.entries(Model.STATS).map(([k, s]) => `<button class="chip stat ${a.stat === k ? 'on' : ''}" data-act="an-stat" data-v="${k}">${s.short}</button>`).join('');
    return `<div class="seg">${teamSeg}</div>${players}
      <div class="row gap"><div class="chips">${statChips}</div><div class="picks sm">${ouBtn('over')}${ouBtn('under')}</div></div>`;
  }

  function lineOddsControls(g) {
    const a = S.an;
    const lineVal = a.line === null ? '' : (a.market === 'spread' && a.line > 0 ? '+' + a.line : String(a.line));
    const ttTeam = a.teamSide === 'away' ? g.away : g.home;
    const imp = a.market === 'teamtotal' ? Model.impliedTeamTotals(g.odds) : null;
    const lineLabel = a.market === 'spread' ? 'Spread line (for your team)' : a.market === 'total' ? 'Total line'
      : a.market === 'teamtotal' ? `${esc(ttTeam.abbr)} team total line` : 'Player line';
    const lineCtl = a.market === 'winner' ? '' : `<div class="field"><label for="an-line">${lineLabel}</label>
      <div class="stepper">
        <button class="btn icon" data-act="an-step" data-v="-0.5" aria-label="Lower line">−</button>
        <input id="an-line" type="text" inputmode="decimal" data-in="an-line" value="${esc(lineVal)}" placeholder="${a.market === 'prop' ? 'e.g. 24.5' : ''}" autocomplete="off">
        <button class="btn icon" data-act="an-step" data-v="0.5" aria-label="Raise line">+</button>
      </div>${imp ? `<small class="hint">Implied by the spread + total: <b>${imp[a.teamSide].toFixed(1)}</b>. Enter your book's line.</small>` : ''}</div>`;
    return `<div class="lo">${lineCtl}
      <div class="field"><label for="an-odds">Odds (price you'll get paid)</label>
        <input id="an-odds" type="text" inputmode="decimal" data-in="an-odds" value="${esc(a.odds)}" placeholder="e.g. 1.87 or -115" autocomplete="off">
        <small class="hint" id="odds-hint">${oddsHint()}</small>
        ${a.market === 'teamtotal' && !a.odds ? '<button class="btn ghost sm" data-act="an-std-odds">Use standard 1.91 (−110)</button>' : ''}
      </div>
      ${a.market === 'prop' ? `<div class="field span-all"><label for="an-other">Other side odds <span class="c-muted">(optional)</span></label>
        <input id="an-other" type="text" inputmode="decimal" data-in="an-other" value="${esc(a.other)}" placeholder="${a.side === 'over' ? 'Under' : 'Over'} price, e.g. 1.95" autocomplete="off">
        <small class="hint">Reveals the book's hidden cut (hold) and what the market really thinks.</small></div>` : ''}
      </div>`;
  }

  function oddsHint() {
    const a = S.an;
    if (!a.odds) return a.market === 'prop' || a.market === 'teamtotal' ? 'Type the price from your sportsbook.' : 'Prefilled from DraftKings when available.';
    const p = M.parseOdds(a.odds);
    if (!p) return '<span class="c-bad">Not valid odds. Use decimal (1.87) or American (−115 / +150).</span>';
    const other = p.fmt === 'decimal' ? `American ${M.formatOdds(p.dec, 'american')}` : `Decimal ${p.dec.toFixed(3)}`;
    return `Read as ${p.fmt} · ${other} · break-even ${UI.pct(1 / p.dec)}${a.oddsTouched ? '' : ' · <span class="c-muted">DraftKings price</span>'}`;
  }

  function suggestHTML() {
    const A = analysis();
    if (!A.ev) return '<small class="c-muted">Enter odds to get a stake suggestion</small>';
    if (!S.settings.kellyFraction) return '<small class="c-muted">Stake sizing off (Settings)</small>';
    if (A.suggest <= 0) return '<small class="c-muted">Suggested: ₱0 (no edge)</small>';
    return `<button class="btn ghost sm" data-act="an-suggest" data-v="${A.suggest}">Use suggested ${UI.money(A.suggest, cur())}</button>`;
  }

  function saveButtonHTML() {
    const A = analysis();
    const against = A.ev && A.ev.edge < 0.015;
    return `<button class="btn primary big" data-act="save-bet">${ICON.save}<span>${against ? 'Save Bet (against model)' : 'Save Bet'}</span></button>`;
  }

  function loseStreakBanner() {
    const s = S.settings;
    const st = Store.stats(Store.bets());
    let out = '';
    if (s.dailyLossLimit > 0 && st.todayNet <= -s.dailyLossLimit)
      out += UI.banner('warn', `You've reached your daily loss limit (${UI.money(s.dailyLossLimit, cur())}). Good bettors stop here. The games will still be there tomorrow.`);
    const settled = Store.bets().filter((b) => b.status === 'won' || b.status === 'lost').sort((x, y) => new Date(y.settledAt || 0) - new Date(x.settledAt || 0));
    let streak = 0;
    for (const b of settled) { if (b.status === 'lost') streak++; else break; }
    if (streak >= 3) out += UI.banner('warn', `${streak} losses in a row. Variance is normal, but this is a good moment to pause and review My Bets before the next one.`);
    return out;
  }

  function sideLabel(g, a) {
    if (a.market === 'winner') return `${(a.side === 'home' ? g.home : g.away).abbr} to win`;
    if (a.market === 'spread') return `${(a.side === 'home' ? g.home : g.away).abbr} ${fmtLine(a.line)}`;
    if (a.market === 'total') return `${a.side === 'over' ? 'Over' : 'Under'} ${a.line}`;
    if (a.market === 'teamtotal') return `${(a.teamSide === 'away' ? g.away : g.home).abbr} ${a.side === 'over' ? 'Over' : 'Under'} ${a.line} (team total)`;
    return '';
  }

  function resultHTML() {
    const A = analysis();
    const a = S.an;
    if (A.state === 'nogame') return '';
    if (A.state === 'loading') return S.standingsErr ? UI.banner('bad', `Team ratings didn't load: ${esc(S.standingsErr)}`, '<button class="btn" data-act="refresh-slate">Retry</button>') : UI.spinner('Crunching the matchup…');
    if (A.state === 'need-player') return emptyResult('Pick a player', 'Choose a player from the list. ★ marks team leaders.');
    if (A.state === 'loading-log') return UI.spinner('Loading game log…');
    if (A.state === 'no-log') return UI.banner('bad', `No game data for this player this season${A.prop.log && A.prop.log.error ? ` (${esc(A.prop.log.error)})` : ''}.`);
    if (A.state === 'need-line') return emptyResult('Enter the line', 'Type the line from your sportsbook, or use the − / + buttons.');

    const { g, ctx } = A;
    const v = A.verdict;
    const isProp = a.market === 'prop';
    const pickName = isProp
      ? `${esc(playerName(a.playerId))} ${a.side === 'over' ? 'Over' : 'Under'} ${a.line} ${Model.STATS[a.stat].short}`
      : esc(sideLabel(g, a));

    let sentence = `Model gives <b>${pickName}</b> a <b>${UI.pct(A.pCond)}</b> chance${A.probs.push > 0.005 ? ' (excluding push)' : ''}.`;
    if (A.ev) sentence += ` At ${oddsTxt(A.odds.dec)} you need <b>${UI.pct(A.ev.breakEven)}</b> to break even.`;
    else sentence += ' Enter your odds to get a verdict.';

    // Team markets: the headline badge is the shared tier, so the Analyzer says the same as Top Picks
    let headBadge = v ? UI.badge(v) : '<span class="badge tone-neutral"><i>?</i>Awaiting odds</span>';
    let tierNow = null, topIdx = -1;
    if (!isProp && A.signals && A.ev && v && v.key !== 'check') {
      tierNow = Sig.tier({ edge: A.ev.edge, tally: Sig.tally(A.signals), newsBlock: Sig.bigMoves(g).length > 0 });
      topIdx = S.scan.result ? S.scan.result.picks.findIndex((x) => x.game.id === g.id && x.market === a.market && x.side === a.side && (a.market !== 'teamtotal' || x.team === a.teamSide) && (a.market === 'winner' || x.line === a.line)) : -1;
      if (tierNow.rank <= 1) headBadge = tierBadge(tierNow, false);
      else if (topIdx >= 0) headBadge = tierBadge(Sig.TIERS.best, false);
      if (topIdx >= 0) headBadge = `<span class="tp-rank">#${topIdx + 1}</span>` + headBadge;
    }
    const hero = `<div class="hero">
      ${UI.gauge(A.ev ? A.ev.edge : null, tierNow && tierNow.rank <= 1 ? { tone: tierNow.tone } : v)}
      <div class="hero-t">
        <div class="hero-badges">${headBadge}</div>
        <p>${sentence}</p>
      </div>
    </div>`;

    const metric = (label, val, sub, tone) => `<div class="metric ${tone ? 'c-' + tone : ''}"><label>${label}</label><b>${val}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
    const fair = A.pCond > 0 ? 1 / A.pCond : null;
    const metrics = `<div class="metrics">
      ${metric('Model probability', UI.pct(A.pCond), A.probs.push > 0.005 ? `Push ${UI.pct(A.probs.push)}` : '')}
      ${metric('Break-even', A.ev ? UI.pct(A.ev.breakEven) : '—', A.ev ? `at ${oddsTxt(A.odds.dec)}` : '')}
      ${metric('Fair odds', fair ? oddsTxt(fair) : '—', 'no-margin price')}
      ${metric(`EV per ${cur()}100`, A.ev ? UI.money(A.ev.ev100, cur(), true) : '—', 'long-run average', A.ev ? (A.ev.ev100 >= 0 ? 'good' : 'bad') : '')}
    </div>`;

    // ---- One-line reason
    const sgn = (x) => (x >= 0 ? '+' : '\u2212') + Math.abs(x).toFixed(1);
    let reason = '';
    if (!isProp) {
      if (a.market === 'total') {
        const d = ctx.final.total - a.line;
        reason = `Model total <b>${ctx.final.total.toFixed(1)}</b> vs your line ${a.line} (${sgn(d)}, leans ${d >= 0 ? 'Over' : 'Under'}).`;
      } else if (a.market === 'teamtotal') {
        const T = a.teamSide === 'away' ? g.away : g.home, mu = ctx.teamPts[a.teamSide], d = mu - a.line;
        const imp = Model.impliedTeamTotals(g.odds);
        reason = `Model projects <b>${esc(T.abbr)} to score ${mu.toFixed(1)}</b> vs your line ${a.line} (${sgn(d)}, leans ${d >= 0 ? 'Over' : 'Under'})${imp ? `. The market's spread + total imply ${imp[a.teamSide].toFixed(1)}` : ''}.`;
      } else {
        const t = a.side === 'home' ? g.home : g.away, sign = a.side === 'home' ? 1 : -1;
        const m = ctx.final.margin * sign;
        const top = ctx.factors.slice().sort((x, y) => Math.abs(y.impact) - Math.abs(x.impact))[0];
        const by = `<b>${esc(t.abbr)} to ${m >= 0 ? 'win' : 'lose'} by ${Math.abs(m).toFixed(1)}</b>`;
        const cover = a.market === 'spread' ? (m + a.line > 0 ? `, which covers ${esc(t.abbr)} ${fmtLine(a.line)}` : `, which does not cover ${esc(t.abbr)} ${fmtLine(a.line)}`) : '';
        reason = `Model projects ${by}${cover}.` +
          (top ? ` Biggest factor: ${esc(top.label)} (${sgn(top.impact * sign)} for ${esc(t.abbr)}).` : '');
      }
    } else {
      const P = A.prop.proj;
      reason = `Projection <b>${P.mu.toFixed(1)} ${Model.STATS[a.stat].short}</b> vs line ${a.line} · ${P.projMin.toFixed(1)} min expected · L10 hit ${A.hit.l10.k}/${A.hit.l10.n}.`;
    }

    // ---- Price edge vs confirmed misread (same rule as the Slate)
    let confirm = '';
    if (!isProp && A.signals && A.ev) {
      const t = Sig.tally(A.signals);
      const tr = Sig.tier({ edge: A.ev.edge, tally: t, newsBlock: Sig.bigMoves(g).length > 0 });
      const u = unitAmt();
      if (tr.key === 'misread') confirm = `<div class="confirm ok">${sigDots(A.signals)}<span>${t.yes}/${t.applicable} signals agree with the price edge. Stake guide: ${tr.size} (${UI.money(u, cur())}).</span></div>`;
      else if (tr.key === 'lean') confirm = `<div class="confirm lean">${sigDots(A.signals)}<span>Price edge with ${t.yes} signal${t.yes > 1 ? 's' : ''} for and ${t.against} against. Stake guide: ${tr.size} (${UI.money(Math.round(u / 20) * 10, cur())}).</span></div>`;
      else if (A.ev.edge >= Sig.CONST.MIN_EDGE) confirm = `<div class="confirm">${sigDots(A.signals)}<span>Price edge only. Signals don't back it (${t.yes} for, ${t.against} against), so it ranks as "Best available" at most.</span></div>`;
      else if (topIdx >= 0) confirm = `<div class="confirm">${sigDots(A.signals)}<span>Top Pick #${topIdx + 1} only because you asked for at least ${MIN_PICKS}. Small or no edge: ${UI.money(Math.round(u / 40) * 10, cur())} max, or skip.</span></div>`;
    }
    if (!isProp && A.edgeLow !== undefined && A.edgeLow !== null && A.ev && A.ev.edge >= Sig.CONST.MIN_EDGE) confirm += robustChip({ edgeLow: A.edgeLow, robust: A.robust });
    if (isProp) {
      const ps = marketRecord('prop');
      confirm += `<div class="confirm risk">${ICON.warn}<span><b>Higher-risk market.</b> Books usually charge more on props, and props are left out of Top Picks.${ps.w + ps.l ? ` Your settled props: ${ps.w}-${ps.l}, ${UI.money(ps.profit, cur(), true)} (ROI ${UI.signedPct(ps.roi)}).` : ''}</span></div>`;
    }

    // ---- Tabs
    const tab = a.tab || 'why';
    let why = metrics, market = '', charts = '';
    if (!isProp) {
      const sideMu = a.market === 'total' ? ctx.final.total : (a.side === 'home' ? ctx.final.margin : -ctx.final.margin);
      const t = a.market === 'teamtotal' ? (a.teamSide === 'away' ? g.away : g.home) : a.side === 'away' ? g.away : g.home;
      const chart = a.market === 'teamtotal'
        ? UI.distChart({ mu: ctx.teamPts[a.teamSide], sd: ctx.sdTeam, cut: a.line, winAbove: a.side === 'over', cutLabel: `Line ${a.line}`, muLabel: `${t.abbr} ${ctx.teamPts[a.teamSide].toFixed(1)}` })
        : a.market === 'total'
        ? UI.distChart({ mu: ctx.final.total, sd: ctx.sdTotal, cut: a.line, winAbove: a.side === 'over', cutLabel: `Line ${a.line}`, muLabel: `Model ${ctx.final.total.toFixed(1)}` })
        : UI.distChart({ mu: sideMu, sd: ctx.sdMargin, cut: a.market === 'winner' ? 0 : -a.line, winAbove: true,
            cutLabel: a.market === 'winner' ? 'Win' : `Cover ${fmtLine(a.line)}`, muLabel: `${t.abbr} ${sideMu >= 0 ? '+' : '−'}${Math.abs(sideMu).toFixed(1)}` });
      charts = `<div class="block flush">
        <h4>Projected score</h4>
        <div class="proj">${UI.logo(g.home, 30)}<b>${esc(g.home.abbr)}</b><span class="ps">${ctx.final.homePts}</span><em>–</em><span class="ps">${ctx.final.awayPts}</span><b>${esc(g.away.abbr)}</b>${UI.logo(g.away, 30)}</div>
        <div class="chart">${chart}<small class="cap">${a.market === 'total' ? 'Distribution of the final combined score' : a.market === 'teamtotal' ? `Distribution of ${esc(t.abbr)}'s points` : `Distribution of ${esc(t.abbr)}'s final margin`}. Shaded area = your bet wins.</small></div>
      </div>`;
      why += factorsHTML(ctx, g) + linesCompareHTML(ctx, g);
      if (A.signals) {
        const t2 = Sig.tally(A.signals);
        market = `<div class="block flush"><h4>Independent signals <small>need ${Sig.CONST.MIN_AGREE} for a Misread</small></h4>
          <div class="mc-head">${sigDots(A.signals)}<span>${t2.yes} agree · ${t2.against} against</span><span class="grow"></span>${A.hold !== null && A.hold !== undefined ? `<span class="c-muted">DraftKings hold</span>${holdChip(A.hold)}<small>${Sig.holdGrade(A.hold).label}</small>` : ''}</div>
          ${sigList(A.signals)}</div>`;
      }
    } else {
      const P = A.prop.proj;
      const hr = A.hit;
      const hrChip = (lbl, h) => `<span class="hr ${h.n && h.k / h.n >= 0.5 ? 'c-good' : ''}"><small>${lbl}</small><b>${h.k}/${h.n}</b></span>`;
      why += `<div class="block">
        <h4>Projection</h4>
        <div class="prop-proj">
          <div><label>Projected</label><b>${P.mu.toFixed(1)}</b><small>${Model.STATS[a.stat].short}</small></div>
          <div><label>Minutes</label><b>${P.projMin.toFixed(1)}</b><small>L5 ${P.l5Min.toFixed(1)} · Szn ${P.seasonMin.toFixed(1)}</small></div>
          <div><label>Our line</label><b>${Model.fairPropLine(P)}</b><small>50/50 point</small></div>
          <div><label>Averages</label><b>${P.avg.l5.toFixed(1)}</b><small>L5 · L10 ${P.avg.l10.toFixed(1)} · Szn ${P.avg.season.toFixed(1)}</small></div>
        </div>
        <div class="hrs"><span class="hr-l">Hit rate vs ${a.line} (${a.side})</span>${hrChip('L5', hr.l5)}${hrChip('L10', hr.l10)}${hrChip('Season', hr.season)}</div>
        <small class="cap">Hit rates are context, not the verdict: small samples are already priced in by books.</small>
      </div>
      <div class="block"><h4>Adjustments</h4><ul class="factors">${P.factors.map((f) => `<li><span>${esc(f.label)}<small>${esc(f.detail)}</small></span><b class="${f.mult > 1.004 ? 'pos' : f.mult < 0.996 ? 'neg' : ''}">${f.mult === 1 ? '' : (f.mult > 1 ? '+' : '−') + Math.abs((f.mult - 1) * 100).toFixed(1) + '%'}</b></li>`).join('')}</ul></div>`;
      charts = `<div class="block flush"><h4>Last ${P.recent.length} games vs ${a.line}</h4>
        <div class="chart">${UI.recentBars(P.recent, a.line, a.side)}<small class="cap">Oldest to newest.</small></div></div>
        <div class="block"><h4>Outcome model</h4><div class="chart">${P.dist === 'normal'
          ? UI.distChart({ mu: P.mu, sd: P.sd, cut: a.line, winAbove: a.side === 'over', cutLabel: `Line ${a.line}`, muLabel: `Proj ${P.mu.toFixed(1)}` })
          : UI.pmfChart(P.mu, P.v, a.line, a.side)}<small class="cap">${P.dist === 'normal' ? 'Normal model of points' : 'Negative-binomial model (counts like rebounds, assists, threes)'}. Green = your bet wins.</small></div></div>`;
      if (A.propMarket) {
        const pm = A.propMarket, gr = Sig.holdGrade(pm.hold);
        market = `<div class="block flush"><h4>Market view</h4><div class="metrics m3">
          <div class="metric c-${gr.tone === 'bad' ? 'bad' : ''}"><label>Book's hold</label><b>${UI.pct(pm.hold)}</b><small>${gr.label}${pm.hold > 0.05 ? ' · you pay extra here' : ''}</small></div>
          <div class="metric"><label>Market fair %</label><b>${UI.pct(pm.fair)}</b><small>no-vig, your side</small></div>
          <div class="metric ${A.pCond - pm.fair >= 0 ? 'c-good' : 'c-bad'}"><label>Model vs market</label><b>${UI.signedPct(A.pCond - pm.fair)}</b><small>${Math.abs(A.pCond - pm.fair) > 0.08 ? 'big gap, double-check news' : 'disagreement'}</small></div>
        </div></div>`;
      } else market = '<div class="empty sm"><p>Enter the <b>other side odds</b> (step 4) to see the book\'s hold and what the market really thinks.</p></div>';
    }
    const tabBtn = (k, label) => `<button class="tab ${tab === k ? 'on' : ''}" role="tab" aria-selected="${tab === k}" data-act="an-tab" data-v="${k}">${label}</button>`;
    const tabs = `<div class="tabs" role="tablist">${tabBtn('why', 'Why')}${tabBtn('market', 'Market check')}${tabBtn('charts', 'Charts')}</div>
      <div class="tab-body" role="tabpanel">${tab === 'market' ? market : tab === 'charts' ? charts : why}</div>`;

    const stake = A.ev && A.suggest > 0
      ? `<div class="stake-line">${Math.round(S.settings.kellyFraction * 100)}% Kelly suggests <b class="c-text">${UI.money(A.suggest, cur())}</b> (cap ${Math.round(S.settings.maxStakePct * 100)}% of ${UI.money(S.settings.bankroll, cur())}).</div>` : '';

    let warns = '';
    if (A.warnings.length) {
      const w = (x) => `<div class="warn">${ICON.warn}<span>${esc(x)}</span></div>`;
      warns = `<div class="warns">${w(A.warnings[0])}${A.warnings.length > 1 ? `<details class="more-warns"><summary>${A.warnings.length - 1} more note${A.warnings.length > 2 ? 's' : ''}</summary>${A.warnings.slice(1).map(w).join('')}</details>` : ''}</div>`;
    }
    return hero + `<p class="reason">${reason}</p>` + confirm + warns + tabs + stake;
  }

  function emptyResult(title, text) {
    return `<div class="empty sm">${UI.gauge(null, null)}<h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;
  }

  function playerName(pid) {
    for (const k in S.rosters) { const p = S.rosters[k].find((x) => x.id === pid); if (p) return p.name; }
    for (const k in S.summaries) {
      const sm = S.summaries[k];
      for (const t in sm.leaders) for (const c in sm.leaders[t]) if (sm.leaders[t][c].id === pid) return sm.leaders[t][c].name;
      if (sm.box[pid]) return sm.box[pid].name;
    }
    return 'Player';
  }

  function factorsHTML(ctx, g) {
    return `<div class="block"><h4>Why <small>impact on ${esc(g.home.abbr)} margin, points</small></h4>
      <ul class="factors">${ctx.factors.map((f) => `<li><span>${esc(f.label)}<small>${esc(f.detail)}</small></span><b class="${f.impact > 0.05 ? 'pos' : f.impact < -0.05 ? 'neg' : ''}">${f.impact >= 0 ? '+' : '−'}${Math.abs(f.impact).toFixed(1)}</b></li>`).join('')}</ul></div>`;
  }

  function linesCompareHTML(ctx, g) {
    const h = g.home.abbr;
    const row = (l, model, mkt, fin) => `<tr><th>${l}</th><td>${model}</td><td>${mkt}</td><td><b>${fin}</b></td></tr>`;
    return `<div class="block"><h4>Model vs market</h4>
      <table class="tbl"><thead><tr><th></th><th>Pure model</th><th>DraftKings</th><th>Final (${Math.round(ctx.weight * 100)}% model)</th></tr></thead><tbody>
      ${row('Spread', `${esc(h)} ${fmtLine(-ctx.modelMargin)}`, ctx.market.margin !== null ? `${esc(h)} ${fmtLine(-ctx.market.margin)}` : '—', `${esc(h)} ${fmtLine(-ctx.final.margin)}`)}
      ${row('Total', ctx.ourTotal.toFixed(1), ctx.market.total !== null ? ctx.market.total : '—', ctx.final.total.toFixed(1))}
      ${row(`${esc(h)} win`, UI.pct(M.phi(ctx.modelMargin / ctx.sdMargin)), ctx.market.homeProb !== null ? UI.pct(ctx.market.homeProb) : '—', UI.pct(ctx.final.homeProb))}
      </tbody></table>
      <small class="cap">The market is sharp, so the final number leans on it. Model trust is locked at ${Math.round(ctx.weight * 100)}% until the model is backtested (Settings → Advanced).</small></div>`;
  }

  // Partial refresh while typing (keeps focus in inputs)
  function updateAnalyzerLive() {
    const res = document.getElementById('an-result');
    if (!res) return;
    res.innerHTML = resultHTML();
    const h = document.getElementById('odds-hint'); if (h) h.innerHTML = oddsHint();
    const sg = document.getElementById('an-suggest'); if (sg) sg.innerHTML = suggestHTML();
    const sv = document.getElementById('an-save'); if (sv) sv.innerHTML = saveButtonHTML();
  }

  function saveBet() {
    const a = S.an;
    const A = analysis();
    if (A.state !== 'ok') { UI.toast('Finish the bet details first.', 'warn'); return; }
    if (!A.odds) { UI.toast('Enter valid odds first.', 'warn'); document.getElementById('an-odds') && document.getElementById('an-odds').focus(); return; }
    const stake = Number(String(a.stake).replace(/[^0-9.]/g, ''));
    if (!(stake > 0)) { UI.toast('Enter your stake.', 'warn'); document.getElementById('an-stake') && document.getElementById('an-stake').focus(); return; }
    const cap = S.settings.maxStakePct * S.settings.bankroll;
    if (cap > 0 && stake > cap && !confirm(`${UI.money(stake, cur())} is more than your max stake of ${UI.money(cap, cur())} (${Math.round(S.settings.maxStakePct * 100)}% of bankroll). Save anyway?`)) return;
    const g = A.g;
    const bet = {
      eventId: g.id, startTime: g.date,
      home: { id: g.home.id, abbr: g.home.abbr, logo: g.home.logo, color: g.home.color },
      away: { id: g.away.id, abbr: g.away.abbr, logo: g.away.logo, color: g.away.color },
      market: a.market, side: a.side, line: a.market === 'winner' ? null : a.line,
      dec: A.odds.dec, oddsInput: a.odds, stake,
      model: { pCond: A.pCond, edge: A.ev.edge, verdict: A.verdict.key, fairDec: 1 / A.pCond },
      againstModel: A.ev.edge < 0.015
    };
    if (a.market === 'teamtotal') bet.team = a.teamSide;
    if (a.market !== 'prop' && A.signals) {
      bet.model.robust = !!A.robust;
      const tr = Sig.tier({ edge: A.ev.edge, tally: Sig.tally(A.signals), newsBlock: Sig.bigMoves(g).length > 0 });
      const tp = S.scan.result ? S.scan.result.picks.findIndex((x) => x.game.id === g.id && x.market === a.market && x.side === a.side && (a.market !== 'teamtotal' || x.team === a.teamSide)) : -1;
      if (tp >= 0) bet.model.topRank = tp + 1;
      bet.model.tier = tr.rank <= 1 ? tr.key : tp >= 0 ? 'best' : 'none';
    } else if (a.market === 'prop') bet.model.tier = 'prop';
    if (a.market === 'prop') {
      const t = A.prop.team;
      bet.player = { id: a.playerId, name: playerName(a.playerId), teamId: t.id, teamAbbr: t.abbr };
      bet.stat = a.stat;
      bet.label = `${bet.player.name} ${a.side === 'over' ? 'Over' : 'Under'} ${a.line} ${Model.STATS[a.stat].short}`;
    } else bet.label = sideLabel(g, a);
    Store.addBet(bet);
    UI.toast(`Saved: <b>${esc(bet.label)}</b> · <a href="#/bets">View My Bets</a>`, 'good');
    a.stake = '';
    render();
  }

  /* ==================================================================
     VIEW: Game Deep Dive
     ================================================================== */
  function viewGame(id) {
    if (!id) id = S.lastGameId || (S.slate && S.slate.games[0] ? S.slate.games[0].id : null);
    if (id) S.lastGameId = id;
    const g = S.games[id];
    if (!g) {
      return `<section class="page">${S.loadingSlate ? UI.spinner('Loading…') : '<div class="empty"><h3>Game not found in the loaded slate</h3><a class="btn" href="#/slate">Back to Slate</a></div>'}</section>`;
    }
    if (!S.summaries[id] && !S.sumErr[id]) loadSummary(id);
    const sum = S.summaries[id];
    if (sum && (!S.recent[g.home.id] || !S.recent[g.away.id])) ensureRecentFor(g);
    const ctx = ctxFor(id);
    const o = g.odds;

    const head = `<div class="dd-head" style="--home:${esc(g.home.color)};--away:${esc(g.away.color)}">
      <div class="dd-team home">${UI.logo(g.home, 64)}<div><h2>${esc(g.home.name)}</h2><small>${esc(g.home.record || '')} · Home ${esc(g.home.homeRec || '—')}</small></div>${g.state !== 'pre' ? `<span class="score">${g.home.score}</span>` : ''}</div>
      <div class="dd-mid"><span class="vs">vs</span>${statusTag(g)}<small>${esc(g.venue)}</small></div>
      <div class="dd-team away">${g.state !== 'pre' ? `<span class="score">${g.away.score}</span>` : ''}<div><h2>${esc(g.away.name)}</h2><small>${esc(g.away.record || '')} · Road ${esc(g.away.roadRec || '—')}</small></div>${UI.logo(g.away, 64)}</div>
    </div>`;

    if (!ctx) return `<section class="page"><a class="back" href="#/slate">${ICON.left} Slate</a>${head}${UI.spinner('Crunching the matchup…')}</section>`;

    // Best bets
    const bets = Model.bestBets(ctx, g);
    let bestHTML;
    if (!o) bestHTML = '<p class="c-muted">No sportsbook odds yet. Use the Fair Lines below and compare with your book.</p>';
    else {
      const news = Sig.bigMoves(g), big = news.length > 0;
      const rows = bets.map((b) => {
        const sg = Sig.signals(b, g, ctx, S.season, sum);
        const x = Object.assign({}, b, { signals: sg, tally: Sig.tally(sg), newsBlock: big });
        return { b, sg, t: Sig.tier(x) };
      }).sort((p1, p2) => p1.t.rank - p2.t.rank || (p2.b.edge * 100 + 0.8 * (Sig.tally(p2.sg).yes - Sig.tally(p2.sg).against)) - (p1.b.edge * 100 + 0.8 * (Sig.tally(p1.sg).yes - Sig.tally(p1.sg).against)));
      const anyTier = rows.some((r) => r.t.rank <= 1);
      const li = ({ b, sg, t }) => `<li class="${t.rank === 0 ? 'top' : ''}">
          ${t.rank <= 1 ? tierBadge(t) : UI.badge(b.verdict, true)}
          <span class="bb-l"><b>${esc(b.label)}</b><small>@ ${oddsTxt(b.dec)} · model ${UI.pct(b.pCond)} vs need ${UI.pct(b.breakEven)}</small></span>
          <details class="bb-sig"><summary>${sigDots(sg)}</summary>${sigList(sg)}</details>
          <span class="edge c-${t.rank <= 1 ? t.tone : b.verdict.tone}">${UI.signedPct(b.edge)}</span>
          <button class="btn sm" data-act="analyze-pick" data-id="${g.id}" data-market="${b.market}" data-side="${b.side}" data-line="${b.line === null ? '' : b.line}" data-am="${b.american}">Analyze</button>
        </li>`;
      let note = '';
      if (big) note = `<div class="warn">${ICON.warn}<span>${esc(news.join(' · '))}. Picks in this game are held back until you check the news.</span></div>`;
      else if (!anyTier) note = `<div class="pass-note">${UI.badge(M.VERDICTS.pass)}<span>No Misread or Lean in this game. Passing is a winning decision too. Compare our Fair Lines with your book.</span></div>`;
      const top = rows.slice(0, 2), rest = rows.slice(2);
      bestHTML = note + `<ul class="bb">${top.map(li).join('')}</ul>` +
        (rest.length ? `<details class="bb-more"><summary>Show all ${rows.length} markets</summary><ul class="bb">${rest.map(li).join('')}</ul></details>` : '');
    }
    const gameStarted = g.state !== 'pre';

    // Fair lines + movement
    const move = (open, now, homeAbbr, awayAbbr) => {
      if (open === null || now === null || open === undefined) return '<span class="c-muted">—</span>';
      const d = now - open;
      if (Math.abs(d) < 0.01) return `<span class="c-muted">No move (${fmtLine(open)})</span>`;
      return `${fmtLine(open)} → ${fmtLine(now)} <span class="mv">${d > 0 ? '▲' : '▼'} toward ${esc(d > 0 ? awayAbbr : homeAbbr)}</span>`;
    };
    const totMove = o && o.total.open !== null && o.total.line !== null
      ? (Math.abs(o.total.line - o.total.open) < 0.01 ? `<span class="c-muted">No move</span>` : `${o.total.open} → ${o.total.line} <span class="mv">${o.total.line > o.total.open ? '▲ Over money' : '▼ Under money'}</span>`) : '<span class="c-muted">—</span>';
    const fairML = (p) => oddsTxt(1 / p);
    const hd = Sig.gameHolds(o);
    const fairHTML = `<table class="tbl"><thead><tr><th></th><th>Our line</th><th>DraftKings</th><th>Opened → Now</th><th>Hold</th></tr></thead><tbody>
      <tr><th>Spread</th><td><b>${esc(g.home.abbr)} ${fmtLine(-M.roundHalf(ctx.final.margin))}</b></td><td>${o && o.spread.home !== null ? `${esc(g.home.abbr)} ${fmtLine(o.spread.home)}` : '—'}</td><td>${o ? move(o.spread.openHome, o.spread.home, g.home.abbr, g.away.abbr) : '—'}</td><td>${hd ? holdChip(hd.spread) : '—'}</td></tr>
      <tr><th>Total</th><td><b>${M.roundHalf(ctx.final.total)}</b></td><td>${o && o.total.line !== null ? o.total.line : '—'}</td><td>${totMove}</td><td>${hd ? holdChip(hd.total) : '—'}</td></tr>
      <tr><th>Moneyline</th><td><b>${esc(g.home.abbr)} ${fairML(ctx.final.homeProb)} / ${esc(g.away.abbr)} ${fairML(1 - ctx.final.homeProb)}</b></td><td>${o ? `${amTxt(o.ml.home)} / ${amTxt(o.ml.away)}` : '—'}</td><td>${o && o.ml.openHome ? `${amTxt(o.ml.openHome)} → ${amTxt(o.ml.home)}` : '<span class="c-muted">—</span>'}</td><td>${hd ? holdChip(hd.ml) : '—'}</td></tr>
      ${(() => { const imp = Model.impliedTeamTotals(o); return ['home', 'away'].map((sd) => { const T = sd === 'home' ? g.home : g.away; const mu = ctx.teamPts[sd];
        const mv = imp && imp.open ? imp[sd] - imp.open[sd] : null;
        return `<tr><th>${esc(T.abbr)} team total</th><td><b>${mu.toFixed(1)}</b></td><td>${imp ? `${imp[sd].toFixed(1)} <small class="c-muted">implied</small>` : '—'}</td>
          <td>${imp && imp.open ? (Math.abs(mv) < 0.05 ? '<span class="c-muted">No move</span>' : `${imp.open[sd].toFixed(1)} → ${imp[sd].toFixed(1)} <span class="mv">${mv > 0 ? '▲' : '▼'}</span>`) : '<span class="c-muted">—</span>'}</td>
          <td>${imp ? `<button class="btn ghost sm" data-act="analyze-tt" data-id="${g.id}" data-team="${sd}" data-side="${mu >= imp[sd] ? 'over' : 'under'}" data-line="${Sig.nearHalf(imp[sd])}">Analyze</button>` : '—'}</td></tr>`; }).join(''); })()}
      </tbody></table>
      <small class="cap">Line movement shows where the money went. Hold is the book's built-in cut: about 4.5% is standard, and above 5% means you're paying extra for this bet.</small>
      ${Sig.bigMoves(g).map((t) => `<div class="warn">${ICON.warn}<span>${esc(t)}. Big moves usually mean injury or lineup news.</span></div>`).join('')}`;

    // Props (team leaders)
    const propsHTML = propsTableHTML(g, ctx, sum);

    // Team comparison
    const st = S.standings.teams;
    const H = st[g.home.id] || {}, A = st[g.away.id] || {};
    const b2b = S.b2bByDate[gameDateKey(g)];
    const cmp = `<div class="cmp-head"><span>${UI.logo(g.home, 22)} ${esc(g.home.abbr)}</span><span>${esc(g.away.abbr)} ${UI.logo(g.away, 22)}</span></div>
      ${UI.compare('Points per game', H.pf, A.pf)}
      ${UI.compare('Opp. points per game', H.pa, A.pa, { lowerBetter: true })}
      ${UI.compare('Net rating (per game)', H.diff, A.diff, { base: Math.min(H.diff || 0, A.diff || 0, 0) - 1, fmt: (x) => (x > 0 ? '+' : '') + x.toFixed(1) })}
      ${UI.compare('Win %', H.pct, A.pct, { fmt: (x) => (x * 100).toFixed(0) + '%' })}
      ${UI.compare('Last 10 win %', H.l10pct, A.l10pct, { fmt: (x) => (x * 100).toFixed(0) + '%' })}
      <div class="cmp"><span class="cmp-v">${esc(H.home || '—')}</span><span class="cmp-l">Home / Road record</span><span class="cmp-v r">${esc(A.road || '—')}</span></div>
      <div class="cmp"><span class="cmp-v">${esc(H.streak || '—')}</span><span class="cmp-l">Streak</span><span class="cmp-v r">${esc(A.streak || '—')}</span></div>
      <div class="cmp"><span class="cmp-v ${b2b && b2b.has(g.home.id) ? 'c-bad' : ''}">${b2b ? (b2b.has(g.home.id) ? 'Back-to-back' : 'Rested') : '—'}</span><span class="cmp-l">Rest</span><span class="cmp-v r ${b2b && b2b.has(g.away.id) ? 'c-bad' : ''}">${b2b ? (b2b.has(g.away.id) ? 'Back-to-back' : 'Rested') : '—'}</span></div>`;

    // Injuries
    const injTeam = (t) => {
      const list = ctx.injNotes[t.id] || [];
      if (!sum) return S.sumErr[g.id] ? `<p class="c-bad">Injury report unavailable</p>` : UI.skeleton('80%', '14px');
      if (!list.length) return '<p class="c-muted">No injuries reported</p>';
      return `<ul class="inj">${list.map((i) => `<li><span class="st st-${/out/i.test(i.status) ? 'out' : 'gtd'}">${esc(i.status)}</span><b>${esc(i.name)}</b><small>${esc(i.pos)}${i.what ? ' · ' + esc(i.what) : ''}${i.applied ? ` · <em>moves the line ${i.impact.toFixed(1)} pts</em>${i.basis ? ` (${esc(i.basis)})` : ''}` : /out/i.test(i.status) ? (i.recentMin === null || i.recentMin === undefined ? (i.recent ? ' · missed recent games' : ' · long-term (already in ratings)') : ' · not in the rotation lately') : ''}</small></li>`).join('')}</ul>`;
    };
    const last5 = (t) => {
      const l = sum && sum.lastFive[t.id];
      if (!l) return sum ? '<p class="c-muted">—</p>' : UI.skeleton('70%', '14px');
      return `<div class="l5">${l.map((e) => `<span class="r-${e.result === 'W' ? 'w' : 'l'}" title="${esc(e.atVs)} ${esc(e.opp)} ${esc(e.score)}"><b>${esc(e.result)}</b><small>${e.atVs === '@' ? '@' : ''}${esc(e.opp)}</small></span>`).join('')}</div>`;
    };

    const distHTML = UI.distChart({ mu: ctx.final.margin, sd: ctx.sdMargin, cut: ctx.market.margin !== null ? ctx.market.margin : null, winAbove: true,
      cutLabel: ctx.market.margin !== null ? `Market ${g.home.abbr} ${fmtLine(-ctx.market.margin)}` : '', muLabel: `${g.home.abbr} ${ctx.final.margin >= 0 ? '+' : '−'}${Math.abs(ctx.final.margin).toFixed(1)}` });

    return `<section class="page">
      <a class="back" href="#/slate">${ICON.left} Slate</a>
      ${head}
      ${gameStarted ? UI.banner('info', g.state === 'in' ? 'This game is live. Analysis below is pre-game and for reference only.' : 'This game is final. Analysis below shows what the model thought pre-game.') : ''}
      <div class="dd-grid">
        <div class="panel span2 best-panel">
          <div class="p-head"><h3>Best bets for this game</h3><small>Ranked by edge at DraftKings prices ${dataAge(S.slateKey)}</small></div>
          ${bestHTML}
        </div>
        <div class="panel">
          <div class="p-head"><h3>Projected score</h3></div>
          <div class="proj big">${UI.logo(g.home, 36)}<b>${esc(g.home.abbr)}</b><span class="ps">${ctx.final.homePts}</span><em>–</em><span class="ps">${ctx.final.awayPts}</span><b>${esc(g.away.abbr)}</b>${UI.logo(g.away, 36)}</div>
          <div class="win-split"><i style="width:${(ctx.final.homeProb * 100).toFixed(1)}%;background:var(--home)"></i><i style="width:${(100 - ctx.final.homeProb * 100).toFixed(1)}%;background:var(--away)"></i></div>
          <div class="win-lbl"><span>${esc(g.home.abbr)} ${UI.pct(ctx.final.homeProb, 0)}</span><span>${UI.pct(1 - ctx.final.homeProb, 0)} ${esc(g.away.abbr)}</span></div>
          <div class="chart">${distHTML}<small class="cap">Range of ${esc(g.home.abbr)}'s final margin. Shaded = ${esc(g.home.abbr)} covers the market spread.</small></div>
        </div>
        <div class="panel">
          <div class="p-head"><h3>Fair lines vs market</h3></div>
          ${fairHTML}
        </div>
        <details class="panel span2 props-panel">
          <summary class="p-head"><h3>Player prop lines <span class="tag risk">Higher risk</span></h3><small>Team leaders · our 50/50 lines · tap a number to analyze</small></summary>
          <p class="fine">Props usually carry a bigger book cut (often 6–10% vs about 4.5% on team markets) and are left out of Top Picks.</p>
          ${propsHTML}
        </details>
        <div class="panel">
          <div class="p-head"><h3>Team comparison</h3></div>
          ${cmp}
        </div>
        <div class="panel">
          <div class="p-head"><h3>Record vs reality</h3><small>What the standings hide</small></div>
          ${realityHTML(g)}
        </div>
        <div class="panel">
          <div class="p-head"><h3>Injury report</h3></div>
          <h5>${UI.logo(g.home, 18)} ${esc(g.home.abbr)}</h5>${injTeam(g.home)}
          <h5>${UI.logo(g.away, 18)} ${esc(g.away.abbr)}</h5>${injTeam(g.away)}
          <h5>Last 5 games</h5>
          <div class="l5row"><span>${esc(g.home.abbr)}</span>${last5(g.home)}</div>
          <div class="l5row"><span>${esc(g.away.abbr)}</span>${last5(g.away)}</div>
        </div>
        <div class="panel">${factorsHTML(ctx, g).replace('class="block"', 'class="block flush"')}${linesCompareHTML(ctx, g).replace('class="block"', 'class="block flush"')}</div>
      </div>
    </section>`;
  }

  function realityHTML(g) {
    if (!S.season) return S.seasonErr ? `<p class="c-muted">Season data unavailable (${esc(S.seasonErr)})</p>` : UI.spinner(`Building season database… ${S.seasonProgress.d}/${S.seasonProgress.t || '?'}`);
    const H = S.season.teams[g.home.id], A = S.season.teams[g.away.id];
    if (!H || !A) return '<p class="c-muted">Not enough games yet.</p>';
    const key = Sig.gameKey(g);
    const sh = Sig.spot(S.season, g.home.id, key, true), sa = Sig.spot(S.season, g.away.id, key, false);
    const exp = (t) => { const w = Math.round(t.pyth * t.gp); return `${w}-${t.gp - w}`; };
    const luck = (t) => { const x = (t.pct - t.pyth) * t.gp; return `<span class="${x >= 1.5 ? 'c-warn' : x <= -1.5 ? 'c-good' : ''}">${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}</span>`; };
    const fmt = (x) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);
    const row = (l, h, a, tip) => `<tr><td>${h}</td><th title="${esc(tip || '')}">${l}</th><td>${a}</td></tr>`;
    return `<table class="tbl reality"><thead><tr><th>${UI.logo(g.home, 18)} ${esc(g.home.abbr)}</th><th></th><th>${esc(g.away.abbr)} ${UI.logo(g.away, 18)}</th></tr></thead><tbody>
      ${row('Record', `${H.w}-${H.l}`, `${A.w}-${A.l}`)}
      ${row('Scoring says', exp(H), exp(A), 'Pythagorean record from points scored and allowed')}
      ${row('Luck (wins)', luck(H), luck(A), 'Wins above what their scoring deserves. Big positive = likely overrated by the public')}
      ${row('Close games (≤5)', `${H.closeW}-${H.closeL}`, `${A.closeW}-${A.closeL}`, 'Close-game records tend to even out')}
      ${row('Net per game', fmt(H.net), fmt(A.net))}
      ${row('Schedule-adjusted (SRS)', `<b>${fmt(H.srs)}</b>`, `<b>${fmt(A.srs)}</b>`, 'Net rating adjusted for opponent strength and home court')}
      ${row('Schedule strength', `#${H.sosRank}`, `#${A.sosRank}`, '1 = hardest schedule so far')}
      ${row('Tonight', esc(sh.notes.join(', ') || 'normal rest'), esc(sa.notes.join(', ') || 'normal rest'))}
      </tbody></table>
      <small class="cap">Orange luck = record flatters them (public may overrate). Green = unlucky (public may underrate).</small>`;
  }

  function propsTableHTML(g, ctx, sum) {
    if (!sum) return S.sumErr[g.id] ? `<p class="c-bad">Couldn't load team leaders (${esc(S.sumErr[g.id])})</p>` : UI.spinner('Loading leaders…');
    const rows = [];
    [['home', g.home], ['away', g.away]].forEach(([side, t]) => {
      const lead = sum.leaders[t.id] || {};
      const seen = new Set();
      ['pts', 'reb', 'ast'].forEach((k) => {
        const p = lead[k];
        if (!p || seen.has(p.id)) return;
        seen.add(p.id);
        rows.push({ side, t, p });
      });
    });
    if (!rows.length) return '<p class="c-muted">No leader data yet.</p>';
    const b2b = S.b2bByDate[gameDateKey(g)] || new Set();
    const body = rows.map(({ side, t, p }) => {
      const log = S.logs[p.id];
      if (!log) ensureLog(p.id, t.id, g.id);
      const inj = playerInjury(g, t.id, p.id);
      const teammateOut = (ctx.injNotes[t.id] || []).some((i) => i.applied && i.id !== p.id);
      const cells = Object.keys(Model.STATS).map((k) => {
        if (!log) return `<td>${UI.skeleton('36px', '14px')}</td>`;
        if (!log.games.length) return '<td class="c-muted">—</td>';
        const pr = Model.propProjection(log.games, k, { ctx, teamSide: side, teammateOut, b2b: b2b.has(t.id) });
        const fl = Model.fairPropLine(pr);
        return `<td><button class="cell-btn" data-act="analyze-prop" data-id="${g.id}" data-pid="${p.id}" data-stat="${k}" data-team="${side}" data-line="${fl}"><b>${fl}</b><small>avg ${pr.avg.l10.toFixed(1)}</small></button></td>`;
      }).join('');
      return `<tr><th>${UI.logo(t, 20)}<span><b>${esc(p.name)}</b>${inj ? `<small class="${/out/i.test(inj.status) ? 'c-bad' : 'c-warn'}">${esc(inj.status)}</small>` : ''}${log && log.limited ? '<small class="c-muted">last 5 only</small>' : ''}</span></th>${cells}</tr>`;
    }).join('');
    return `<div class="tbl-wrap"><table class="tbl props"><thead><tr><th>Player</th>${Object.values(Model.STATS).map((s) => `<th>${s.short}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>
      <small class="cap">If your book's line is lower than ours, the Over leans value; if higher, the Under. Small "avg" = last-10 average.</small>`;
  }

  /* ==================================================================
     VIEW: My Bets
     ================================================================== */
  /* ---------- Record by market / tier ---------- */
  function aggBets(arr) {
    const settled = arr.filter((b) => ['won', 'lost', 'push', 'void'].includes(b.status));
    const w = settled.filter((b) => b.status === 'won').length, l = settled.filter((b) => b.status === 'lost').length;
    const staked = settled.filter((b) => b.status === 'won' || b.status === 'lost').reduce((x, b) => x + b.stake, 0);
    const profit = settled.reduce((x, b) => x + Store.profit(b), 0);
    const clv = arr.filter((b) => b.clv && isFinite(b.clv.ev));
    return { n: arr.length, settled: settled.length, w, l, p: settled.length - w - l, staked, profit, roi: staked > 0 ? profit / staked : 0,
      clv: clv.length ? M.mean(clv.map((b) => b.clv.ev)) : null, clvN: clv.length };
  }
  function marketRecord(market) { return aggBets(Store.bets().filter((b) => b.market === market)); }
  function breakdownHTML(all) {
    if (!all.some((b) => b.status !== 'pending')) return '';
    const row = (label, x, cls) => x.n ? `<tr class="${cls || ''}"><th>${label}</th><td>${x.w}-${x.l}${x.p ? '-' + x.p : ''}</td>
      <td class="${x.profit > 0 ? 'c-good' : x.profit < 0 ? 'c-bad' : ''}">${UI.money(x.profit, cur(), true)}</td>
      <td class="${x.roi > 0 ? 'c-good' : x.roi < 0 ? 'c-bad' : ''}">${x.settled ? UI.signedPct(x.roi) : '—'}</td>
      <td>${x.clv !== null ? UI.signedPct(x.clv) : '—'}</td><td class="c-muted">${x.settled}/${x.n}</td></tr>` : '';
    const by = (fn) => aggBets(all.filter(fn));
    const team = by((b) => b.market !== 'prop'), props = by((b) => b.market === 'prop');
    let verdict = '';
    if (props.settled >= 5 && team.settled >= 5) {
      const gap = team.roi - props.roi;
      verdict = `<p class="fine">${Math.abs(gap) < 0.05 ? 'Props and team bets are performing about the same so far.' : gap > 0
        ? `Team bets are beating props by ${Math.round(gap * 100)} points of ROI.` : `Props are beating team bets by ${Math.round(-gap * 100)} points of ROI.`}
        ${props.settled + team.settled < 60 ? ` With ${props.settled + team.settled} settled bets this can still be luck. CLV is the faster tell.` : ''}</p>`;
    }
    const head = '<thead><tr><th></th><th>Record</th><th>Profit</th><th>ROI</th><th>Avg CLV</th><th>Settled</th></tr></thead>';
    return `<div class="panel brk"><div class="brk-grid">
      <div><h4>By market</h4><table class="tbl brk-t">${head}<tbody>
        ${row('Winner', by((b) => b.market === 'winner'))}${row('Spread', by((b) => b.market === 'spread'))}${row('Total', by((b) => b.market === 'total'))}${row('Team total', by((b) => b.market === 'teamtotal'))}
        ${row('Team markets', team, 'sum')}${row('Player props', props, 'risk')}</tbody></table>${verdict}</div>
      <div><h4>By tier <small>at the time you saved</small></h4><table class="tbl brk-t">${head}<tbody>
        ${row('◎ Misread', by((b) => b.model && b.model.tier === 'misread'))}${row('▲ Lean', by((b) => b.model && b.model.tier === 'lean'))}
        ${row('○ Best available', by((b) => b.model && b.model.tier === 'best'))}${row('From Top Picks', by((b) => b.model && b.model.topRank), 'sum')}
        ${row('No tier', by((b) => b.market !== 'prop' && (!(b.model && b.model.tier) || b.model.tier === 'none')))}</tbody></table>
        <p class="fine">If "Best available" keeps losing while Misreads hold up, that's the data telling you to stop at the top tiers.</p></div>
    </div></div>`;
  }

  function trackerHTML() {
    const sh = Store.shadow();
    const head = `<div class="p-head"><div><h3>Pick tracker</h3><small>Every Top Pick and team-total angle the app showed, bet or not, graded at the price first seen.</small></div>
      <div class="row gap"><button class="btn sm" data-act="export-review">Export for review (JSON)</button><button class="btn ghost sm" data-act="export-csv">Export CSV</button></div></div>`;
    if (!sh.length) return `<div class="panel tracker">${head}<p class="c-muted">Nothing logged yet. Picks are logged automatically each time the Slate scans.</p></div>`;
    const rs = reviewSummary(sh);
    const first = sh.reduce((m, e) => (e.firstSeenAt < m ? e.firstSeenAt : m), sh[0].firstSeenAt);
    const days = Math.max(0, Math.floor((Date.now() - new Date(first).getTime()) / 86400000));
    const rec = (x) => `${x.w}-${x.l}${x.p ? '-' + x.p : ''}`;
    const row = (label, x, cls) => x.n ? `<tr class="${cls || ''}"><th>${label}</th><td>${x.n}</td><td>${rec(x)}</td><td>${x.winPct === null ? '—' : UI.pct(x.winPct, 0)}</td>
      <td class="${x.units > 0 ? 'c-good' : x.units < 0 ? 'c-bad' : ''}">${x.settled ? (x.units >= 0 ? '+' : '−') + Math.abs(x.units).toFixed(2) + 'u' : '—'}</td>
      <td class="${x.roi > 0 ? 'c-good' : x.roi < 0 ? 'c-bad' : ''}">${x.roi === null ? '—' : UI.signedPct(x.roi)}</td>
      <td>${x.clv === null ? '—' : UI.signedPct(x.clv)}</td><td class="c-muted">${x.clvN ? `${x.beat}/${x.clvN}` : '—'}</td></tr>` : '';
    const recentRows = sh.slice().sort((a, b) => (b.startTime > a.startTime ? 1 : -1)).slice(0, 12).map((e) => {
      const f = e.first, t = Sig.TIERS[f.tier];
      return `<tr><td class="c-muted">${UI.dayLocal(e.startTime)}</td><td>${t ? `<span class="tag tier-${f.tier}">${t.icon}${f.rank ? ' #' + f.rank : ''}</span>` : '<span class="tag">TT</span>'}</td>
        <td><b>${esc(f.label)}</b> <small class="c-muted">@ ${oddsTxt(f.dec)}${e.estimated ? ' est.' : ''}</small></td>
        <td>${UI.signedPct(f.edge)}</td><td><span class="tag res-${e.status}">${e.status.toUpperCase()}</span></td>
        <td>${e.clv ? `<span class="${e.clv.ev > 0 ? 'c-good' : 'c-bad'}">${UI.signedPct(e.clv.ev)}</span>` : '—'}</td></tr>`;
    }).join('');
    return `<div class="panel tracker">${head}
      <div class="tr-meta"><span><b>${sh.length}</b> picks logged since ${UI.dayLocal(first)}</span><span class="sep"></span><span><b>${rs.all.settled}</b> graded · ${rs.all.pending} pending</span>
        <span class="sep"></span><span>${days >= 7 ? '<b class="c-good">A week of data: ready to export for review</b>' : `Day ${days + 1} of 7`}</span></div>
      <div class="tbl-wrap"><table class="tbl brk-t"><thead><tr><th></th><th>Picks</th><th>Record</th><th>Win %</th><th>Units</th><th>ROI</th><th>Avg CLV</th><th>Beat close</th></tr></thead><tbody>
        ${row('◎ Misread', rs.byTier.misread)}${row('▲ Lean', rs.byTier.lean)}${row('○ Best available', rs.byTier.best)}${row('All Top Picks', rs.top, 'sum')}
        ${row('Robust (holds at 30%)', rs.robust)}${row('Fragile', rs.fragile)}${row('Team total angles (est.)', rs.angles, 'risk')}
      </tbody></table></div>
      <details class="tr-recent"><summary>Latest picks</summary><div class="tbl-wrap"><table class="tbl brk-t recent"><tbody>${recentRows}</tbody></table></div></details>
      <p class="fine">Units use the tier stake guide (Misread 1u, Lean ½u, Best available ¼u). Results settle about 2–3 hours after tip-off when you open the app. Save exports to <b>Coding\\NBA\\exports</b> so I can read them.</p>
    </div>`;
  }

  function viewBets() {
    const all = Store.bets();
    const st = Store.stats(all);
    const f = S.betsFilter;
    const isLive = (b) => b.status === 'pending' && S.betLive[b.id] && S.betLive[b.id].live;
    const list = all.filter((b) => f === 'all' ? true : f === 'pending' ? b.status === 'pending' && !isLive(b) : f === 'live' ? isLive(b) : b.status !== 'pending');
    const card = (label, val, sub, tone) => `<div class="stat ${tone ? 'c-' + tone : ''}"><label>${label}</label><b>${val}</b><small>${sub || ''}</small></div>`;
    const rec = (x) => `${x.w}-${x.l}${x.p ? '-' + x.p : ''}`;
    const chip = (k, l, n) => `<button class="chip ${f === k ? 'on' : ''}" data-act="bets-filter" data-v="${k}">${l}${n !== undefined ? ` <small>${n}</small>` : ''}</button>`;
    const liveN = all.filter(isLive).length;
    const cs = Sig.clvStats(all);
    let luckHTML = '';
    if (cs.settledN >= 5) {
      const same = all.filter((b) => b.clv && ['won', 'lost'].includes(b.status));
      const actual = same.reduce((x, b) => x + Store.profit(b), 0);
      const diff = actual - cs.expProfit;
      luckHTML = `<div class="luck panel"><div><h4>Skill vs luck</h4><p>Measured against closing lines, your ${cs.settledN} settled bets were worth about <b>${UI.money(cs.expProfit, cur(), true)}</b>. You actually made <b class="${actual >= 0 ? 'c-good' : 'c-bad'}">${UI.money(actual, cur(), true)}</b>. The ${UI.money(Math.abs(diff), cur())} gap is ${diff >= 0 ? 'good luck, which will not last' : 'bad luck, which tends to even out'}.</p></div></div>`;
    }

    return `<section class="page">
      <div class="page-head">
        <div><h1>My Bets</h1><p class="sub">Your bet journal. Results settle automatically from final box scores.</p></div>
        <div class="row gap">
          <button class="btn primary" data-act="update-results" ${S.updating ? 'disabled' : ''}>${ICON.refresh}<span>${S.updating ? 'Updating…' : 'Update Results'}</span></button>
          <button class="btn ${S.settings.autoRefresh ? 'on' : 'ghost'}" data-act="toggle-auto" aria-pressed="${S.settings.autoRefresh}">${ICON.live}<span>Live auto-refresh: ${S.settings.autoRefresh ? 'On' : 'Off'}</span></button>
        </div>
      </div>
      <div class="status-line"><span>Last update ${S.betsUpdatedAt ? `<span data-ago="${S.betsUpdatedAt}">${UI.ago(S.betsUpdatedAt)}</span>` : '—'}</span>${S.settings.autoRefresh ? '<span class="sep"></span><span>Auto-refresh runs every ~45s while a bet is live and this tab is open</span>' : ''}</div>
      <div class="stats">
        ${card('Record', rec(st.all), 'W-L-Push/Void')}
        ${card('Profit', UI.money(st.all.profit, cur(), true), `on ${UI.money(st.all.staked, cur())} staked`, st.all.profit > 0 ? 'good' : st.all.profit < 0 ? 'bad' : '')}
        ${card('ROI', UI.signedPct(st.all.roi), 'profit ÷ staked', st.all.roi > 0 ? 'good' : st.all.roi < 0 ? 'bad' : '')}
        ${card('Pending', String(st.pending), `${UI.money(st.pendingStake, cur())} at risk`)}
        ${card('Model-backed', rec(st.backed), `${UI.money(st.backed.profit, cur(), true)} · ROI ${UI.signedPct(st.backed.roi)}`)}
        ${card('Against model', rec(st.against), `${UI.money(st.against.profit, cur(), true)} · ROI ${UI.signedPct(st.against.roi)}`)}
        ${card('Avg CLV', cs.n ? UI.signedPct(cs.avg) : '—', cs.n ? `across ${cs.n} bet${cs.n > 1 ? 's' : ''} with a closing line` : 'recorded when games finish', cs.n ? (cs.avg > 0 ? 'good' : 'bad') : '')}
        ${card('Beat the close', cs.n ? `${cs.beat}/${cs.n}` : '—', cs.n ? `${Math.round((cs.beat / cs.n) * 100)}% of bets got a better price than closing` : 'the truest skill test')}
      </div>
      ${luckHTML}
      ${breakdownHTML(all)}
      ${trackerHTML()}
      ${st.all.n >= 10 ? `<p class="fine">Model-backed vs against-model: after enough bets, this tells you whether your gut or the model is the better judge. 50+ settled bets before drawing conclusions.</p>` : ''}
      <div class="row gap wrap">
        <div class="chips">${chip('all', 'All', all.length)}${chip('pending', 'Pending')}${chip('live', 'Live', liveN)}${chip('settled', 'Settled')}</div>
        <span class="grow"></span>
        <button class="btn ghost sm" data-act="export">Export backup</button>
        <label class="btn ghost sm file">Import backup<input type="file" accept="application/json,.json" data-in="import-file" hidden></label>
      </div>
      <div class="bets">${list.length ? list.map(betCard).join('') : `<div class="empty"><h3>No bets here yet</h3><p>Analyze a bet and press Save Bet to start your journal.</p><a class="btn primary" href="#/analyze">Open Analyzer</a></div>`}</div>
    </section>`;
  }

  function betCard(b) {
    const live = S.betLive[b.id];
    const prof = Store.profit(b);
    const v = M.VERDICTS[b.model && b.model.verdict] || M.VERDICTS.pass;
    const statusPill = b.status === 'pending'
      ? (live && live.live ? `<span class="tag live"><i class="dot"></i>LIVE · ${esc(live.detail || '')}</span>` : `<span class="tag pre">Pending · ${UI.dayLocal(b.startTime)} ${UI.timeLocal(b.startTime)}</span>`)
      : `<span class="tag res-${b.status}">${b.status.toUpperCase()}</span>`;
    let progress = '';
    const g = live && (live.live || live.done) ? live : (b.final ? { homeScore: b.final.home, awayScore: b.final.away, value: b.final.value } : null);
    if (g && (g.homeScore !== undefined)) {
      const score = `<span class="bscore">${esc(b.home.abbr)} <b>${g.homeScore}</b> – <b>${g.awayScore}</b> ${esc(b.away.abbr)}</span>`;
      let bar = '';
      if (b.market === 'total' && g.value !== null) {
        const pctv = Math.min(100, (g.value / b.line) * 100);
        bar = `<div class="pbar"><i style="width:${pctv.toFixed(0)}%"></i></div><small>Total ${g.value} / ${b.line}${g.pace ? ` · pace ${g.pace}` : ''}</small>`;
      } else if (b.market === 'prop' && g.value !== null && g.value !== undefined) {
        const pctv = Math.min(100, (g.value / Math.max(b.line, 0.5)) * 100);
        bar = `<div class="pbar ${g.value > b.line ? (b.side === 'over' ? 'ok' : 'no') : ''}"><i style="width:${pctv.toFixed(0)}%"></i></div><small>${esc(b.player.name)}: ${g.value} ${Model.STATS[b.stat].short} / ${b.line}${g.min !== undefined ? ` · ${g.min} min` : ''}</small>`;
      } else if (b.market === 'teamtotal' && g.value !== null && g.value !== undefined) {
        const T = b.team === 'away' ? b.away.abbr : b.home.abbr;
        const pctv = Math.min(100, (g.value / b.line) * 100);
        bar = `<div class="pbar"><i style="width:${pctv.toFixed(0)}%"></i></div><small>${esc(T)} ${g.value} / ${b.line}${g.pace ? ` · pace ${g.pace}` : ''}</small>`;
      } else if ((b.market === 'spread' || b.market === 'winner') && g.value !== null) {
        const t = b.side === 'home' ? b.home.abbr : b.away.abbr;
        const raw = b.market === 'spread' ? g.value - b.line : g.value;
        bar = `<small>${esc(t)} ${raw > 0 ? 'leads by ' + raw : raw < 0 ? 'trails by ' + -raw : 'tied'}${b.market === 'spread' ? ` · ${g.value > 0 ? 'covering' : g.value < 0 ? 'not covering' : 'on the number'}` : ''}</small>`;
      }
      progress = `<div class="bprog">${score}${bar}</div>`;
    }
    let clvHTML = '';
    if (b.clv && b.close) {
      const c = b.close;
      const team = b.market === 'spread' ? (b.side === 'home' ? b.home.abbr : b.away.abbr) + ' ' : '';
      const ln = b.market === 'winner' ? '' : b.market === 'spread' ? team + fmtLine(c.line) + ' '
        : b.market === 'teamtotal' ? `${b.team === 'away' ? b.away.abbr : b.home.abbr} ${b.side === 'over' ? 'O' : 'U'} ${(+c.line).toFixed(1)} (implied) `
        : (b.market === 'total' ? (b.side === 'over' ? 'O ' : 'U ') : '') + c.line + ' ';
      const pts = b.clv.pts;
      clvHTML = `<div class="clv ${b.clv.ev > 0 ? 'pos' : 'neg'}"><span>Closed ${esc(ln)}@ ${oddsTxt(c.dec)}${c.src === 'manual' ? ' (manual)' : ''}</span>
        ${pts !== null && Math.abs(pts) > 1e-9 ? `<span>${pts > 0 ? 'Beat' : 'Missed'} the close by ${Math.abs(pts).toFixed(1).replace(/\.0$/, '')} pt${Math.abs(pts) === 1 ? '' : 's'}</span>` : ''}
        <b title="Expected return of your bet measured against the closing market">CLV ${UI.signedPct(b.clv.ev)}</b>${b.clv.approx ? '<small>approx.</small>' : ''}</div>`;
    } else if (b.status !== 'pending' && b.closeChecked) clvHTML = '<div class="clv"><small>No closing line available for CLV.</small></div>';
    else if (b.market === 'prop' && b.status !== 'pending') clvHTML = '<div class="clv"><small>Add the closing price under Edit to track CLV for this prop.</small></div>';
    const closeForm = `<div class="close-form"><small>Closing line (for CLV)</small><div class="row">
      ${b.market === 'winner' ? '' : `<input type="text" inputmode="decimal" data-cl-line="${b.id}" placeholder="Line" value="${b.close && b.close.line !== null && b.close.line !== undefined ? b.close.line : (b.line !== null && b.line !== undefined ? b.line : '')}">`}
      <input type="text" inputmode="decimal" data-cl-odds="${b.id}" placeholder="Odds" value="${b.close ? M.formatOdds(b.close.dec, S.settings.oddsFormat) : ''}">
      <button class="btn sm" data-act="bet-close" data-id="${b.id}">Save</button></div></div>`;
    const overrides = ['won', 'lost', 'push', 'void', 'pending'].filter((s) => s !== b.status)
      .map((s) => `<button class="btn ghost sm" data-act="bet-set" data-id="${b.id}" data-v="${s}">${s === 'pending' ? 'Reset to pending' : 'Mark ' + s}</button>`).join('');
    return `<article class="bet res-${b.status}">
      <div class="bet-top">
        <div class="bet-m">${UI.logo(b.home, 24)}<span>${esc(b.home.abbr)} vs ${esc(b.away.abbr)}</span>${UI.logo(b.away, 24)}</div>
        ${statusPill}
      </div>
      <div class="bet-main">
        <div><h4>${esc(b.label)}</h4><small>@ ${oddsTxt(b.dec)} · stake ${UI.money(b.stake, cur())} · to win ${UI.money(b.stake * (b.dec - 1), cur())}</small></div>
        <div class="bet-r">${b.status === 'pending' ? '' : `<b class="${prof > 0 ? 'c-good' : prof < 0 ? 'c-bad' : 'c-muted'}">${UI.money(prof, cur(), true)}</b>`}</div>
      </div>
      ${progress}
      ${clvHTML}
      <div class="bet-foot">
        ${UI.badge(v, true)}<small>edge at save ${UI.signedPct(b.model ? b.model.edge : null)}</small>
        ${b.model && b.model.tier && Sig.TIERS[b.model.tier] ? `<span class="tag tier-${b.model.tier}">${Sig.TIERS[b.model.tier].icon} ${esc(Sig.TIERS[b.model.tier].label)}${b.model.topRank ? ` #${b.model.topRank}` : ''}</span>` : ''}
        ${b.againstModel ? '<span class="tag am">Against model</span>' : ''}
        ${b.manual ? '<span class="tag am">Manual</span>' : ''}
        <span class="grow"></span>
        <details class="more"><summary>Edit</summary><div class="more-m">${closeForm}${overrides}<button class="btn ghost sm c-bad" data-act="bet-del" data-id="${b.id}">${ICON.trash} Delete</button></div></details>
      </div>
    </article>`;
  }

  async function updateResults(silent) {
    if (S.updating) return;
    settleShadow().then((n) => { if (n && !silent) UI.toast(`${n} tracked pick${n > 1 ? 's' : ''} graded.`, 'good'); });
    const all0 = Store.bets();
    const pend = all0.filter((b) => b.status === 'pending');
    const needClose = all0.filter((b) => b.status !== 'pending' && !b.close && !b.closeChecked && b.market !== 'prop');
    if (!pend.length && !needClose.length) { if (!silent) UI.toast('No pending bets to update.'); return; }
    S.updating = true;
    if (route().name === 'bets') scheduleRender();
    const work = pend.concat(needClose);
    const ids = [...new Set(work.map((b) => b.eventId))];
    let settled = 0, errors = 0, clvAdded = 0;
    await API.pool(ids, 3, async (id) => {
      try {
        const sum = await API.summary(id, { force: true });
        S.summaries[id] = sum;
        work.filter((b) => b.eventId === id).forEach((b) => {
          const patch = {};
          if (b.status === 'pending') {
            const gr = Store.grade(b, sum);
            if (gr) {
              S.betLive[b.id] = gr;
              if (gr.status) {
                Object.assign(patch, { status: gr.status, settledAt: new Date().toISOString(), final: { home: gr.homeScore, away: gr.awayScore, value: gr.value } });
                settled++;
              }
            }
          }
          // Closing line: taken from the final game report (DraftKings close)
          if (sum.status && sum.status.completed && !b.close && b.market !== 'prop') {
            const c = Sig.closeFromOdds(b, sum.closing);
            if (c) { patch.close = Object.assign({ src: 'DraftKings' }, c); patch.clv = Sig.clv(b, c); clvAdded++; }
            patch.closeChecked = true;
          }
          if (Object.keys(patch).length) Store.updateBet(b.id, patch);
        });
      } catch (e) { errors++; }
    });
    S.updating = false;
    S.betsUpdatedAt = Date.now();
    if (settled) UI.toast(`${settled} bet${settled > 1 ? 's' : ''} settled${clvAdded ? ` · ${clvAdded} closing line${clvAdded > 1 ? 's' : ''} recorded` : ''}.`, 'good');
    else if (!silent) UI.toast(errors ? `Couldn't reach the score service for ${errors} game${errors > 1 ? 's' : ''}. Try again.` : 'Up to date. No games finished yet.', errors ? 'warn' : 'info');
    if (route().name === 'bets') scheduleRender();
  }

  /* ==================================================================
     VIEW: Settings
     ================================================================== */
  /* ------------------------------------------------------------------
     Sync (GitHub Gist)
     ------------------------------------------------------------------ */
  const Sync = window.CE.Sync;
  function syncBadge() {
    const st = Sync ? Sync.state : 'off';
    const c = Sync ? Sync.cfg() : {};
    const label = st === 'off' ? 'Not synced' : st === 'syncing' ? 'Syncing…' : st === 'error' ? 'Sync error' : st === 'offline' ? 'Offline'
      : c.lastSyncAt ? 'Synced ' + UI.ago(c.lastSyncAt) : 'Synced';
    return `<span class="sync-dot s-${st}"></span><span class="sync-l">${esc(label)}</span>`;
  }
  function paintSyncBadge() {
    const el = document.getElementById('sync-ind');
    if (el) { el.innerHTML = syncBadge(); el.title = Sync && Sync.message ? Sync.message : 'Sync settings'; }
    const p2 = document.getElementById('sync-panel');
    if (p2 && route().name === 'settings') p2.innerHTML = syncPanelBody();
  }
  function syncPanelBody() {
    if (!Sync) return '';
    const c = Sync.cfg();
    const on = Sync.configured();
    if (!on) {
      return `<p class="c-muted">Your bets, pick tracker and settings are saved in this browser only. Connect a GitHub token to keep your laptop and phone in sync through one secret gist in your own GitHub account.</p>
        <ol class="steps">
          <li>On GitHub: <b>Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token (classic)</b>.</li>
          <li>Note: <code>CourtEdge sync</code>. Expiration: your choice (1 year is fine). Tick <b>only</b> the <code>gist</code> box. Generate, then copy the token.</li>
          <li>Paste it below and press Connect. Do the same on your other device with the <b>same token</b>.</li>
        </ol>
        <div class="row gap sync-connect"><input id="sync-token" type="password" autocomplete="off" spellcheck="false" placeholder="ghp_…" aria-label="GitHub token">
          <button class="btn primary" data-act="sync-connect" ${Sync.state === 'syncing' ? 'disabled' : ''}>${Sync.state === 'syncing' ? 'Connecting…' : 'Connect'}</button></div>
        ${Sync.state === 'error' && Sync.message ? `<p class="c-bad sync-err">${esc(Sync.message)}</p>` : ''}
        <p class="fine">The token stays on this device and is only sent to GitHub. It can only read and write your gists, and you can revoke it on GitHub at any time. A secret gist doesn't show up in search, but anyone with its exact link can open it.</p>`;
    }
    const sh = Store.shadow().length, bets = Store.bets().length;
    return `<div class="sync-status s-${Sync.state}">${syncBadge()}
        ${c.lastSyncAt ? `<small>Last sync ${new Date(c.lastSyncAt).toLocaleString()}${c.lastRemoteDevice && c.lastRemoteDevice !== c.device ? ` · last upload from ${esc(c.lastRemoteDevice)}` : ''}</small>` : ''}</div>
      ${Sync.state === 'error' || Sync.state === 'offline' ? `<p class="${Sync.state === 'error' ? 'c-bad' : 'c-muted'} sync-err">${esc(Sync.message)}</p>` : ''}
      <div class="frow"><div><b>This device</b><small>Shown on the other device as the last uploader.</small></div>
        <input type="text" data-in="sync-device" value="${esc(c.device)}" class="w-md" aria-label="Device name"></div>
      <div class="frow"><div><b>Synced data</b><small>${bets} bet${bets === 1 ? '' : 's'} · ${sh} tracked pick${sh === 1 ? '' : 's'} · settings (not theme)</small></div>
        <div class="row gap"><button class="btn" data-act="sync-now" ${Sync.state === 'syncing' ? 'disabled' : ''}>${ICON.refresh}<span>Sync now</span></button>
        ${c.gistUrl ? `<a class="btn ghost" href="${esc(c.gistUrl)}" target="_blank" rel="noopener">Open gist</a>` : ''}</div></div>
      <div class="frow"><div><b>Disconnect this device</b><small>Removes the token from this device. Your data stays here and in the gist.</small></div>
        <button class="btn c-bad" data-act="sync-disconnect">Disconnect</button></div>
      <p class="fine">Syncs when you open the app, when you come back to the tab, a few seconds after every change, and every 5 minutes. Bets merge instead of overwriting, so a bet made offline on your phone joins the laptop's list on the next sync.</p>`;
  }

  function viewSettings() {
    const s = S.settings;
    const cs = Sig.clvStats(Store.bets());
    const clvNote = cs.n ? `You have ${cs.n} bet${cs.n > 1 ? 's' : ''} with CLV, average ${UI.signedPct(cs.avg)}.` : 'No CLV recorded yet.';
    const seg = (act, cur2, opts) => `<div class="seg">${opts.map(([v, l]) => `<button class="seg-b ${String(cur2) === String(v) ? 'on' : ''}" data-act="${act}" data-v="${v}">${l}</button>`).join('')}</div>`;
    return `<section class="page narrow">
      <div class="page-head"><div><h1>Settings</h1><p class="sub">${Sync && Sync.configured() ? 'Synced across your devices (theme and auto-refresh stay per device).' : 'Saved on this device only.'}</p></div></div>
      <div class="panel form sync-panel"><h3>Sync between devices</h3><div id="sync-panel">${syncPanelBody()}</div></div>
      <div class="panel form">
        <div class="frow"><div><b>Odds format</b><small>How prices are shown. You can type either format anywhere.</small></div>${seg('set-odds', s.oddsFormat, [['decimal', 'Decimal 1.91'], ['american', 'American −110']])}</div>
        <div class="frow"><div><b>Bankroll (${esc(cur())})</b><small>Money set aside only for betting.</small></div><input type="text" inputmode="decimal" data-in="set-bankroll" value="${s.bankroll}"></div>
        <div class="frow"><div><b>Stake sizing</b><small>Fractional Kelly. Off by default: Kelly assumes the model's probabilities are right, so it oversizes bets when they aren't. Turn on after about 50 bets with positive average CLV. ${clvNote}</small></div>${seg('set-kelly', s.kellyFraction, [[0, 'Off'], [0.25, '¼ Kelly'], [0.5, '½ Kelly']])}</div>
        <div class="frow"><div><b>Max stake per bet</b><small>Percent of bankroll. Saving a bigger stake asks you to confirm.</small></div><div class="row"><input type="text" inputmode="decimal" data-in="set-maxpct" value="${Math.round(s.maxStakePct * 100)}" class="w-sm"><span>%</span></div></div>
        <div class="frow"><div><b>Daily loss limit (${esc(cur())})</b><small>Shows a stop warning when reached. 0 = off.</small></div><input type="text" inputmode="decimal" data-in="set-loss" value="${s.dailyLossLimit}"></div>
        <div class="frow"><div><b>Live auto-refresh</b><small>Refresh scores every ~45s while bets are live.</small></div>${seg('set-auto', s.autoRefresh ? 1 : 0, [[1, 'On'], [0, 'Off']])}</div>
        <div class="frow"><div><b>Theme</b></div>${seg('set-theme', s.theme, [['dark', 'Dark'], ['light', 'Light']])}</div>
      </div>
      <details class="panel form advanced" ${s.modelTrustUnlocked ? 'open' : ''}>
        <summary><b>Advanced</b><small>Settings that change how big the edges look. Leave these alone until the model is backtested.</small></summary>
        <div class="frow"><div><b>Model trust: ${Math.round(Store.effectiveWeight(s) * 100)}%${s.modelTrustUnlocked ? '' : ' <span class="tag am">Locked</span>'}</b><small>How much the final number trusts our model vs the sportsbook line. Raising it makes more bets look like value without the games changing, so it stays locked at ${Math.round(Store.LOCKED_WEIGHT * 100)}% until a backtest shows the model deserves more.</small></div>
          <div class="adv-ctl">${seg('set-unlock', s.modelTrustUnlocked ? 1 : 0, [[0, 'Locked'], [1, 'Unlock']])}
          <input type="range" min="20" max="80" step="5" value="${Math.round(Store.effectiveWeight(s) * 100)}" data-in="set-weight" ${s.modelTrustUnlocked ? '' : 'disabled'} aria-label="Model trust"></div></div>
      </details>
      <div class="panel form">
        <div class="frow"><div><b>Backup</b><small>Export your bets to a file, or restore from one.</small></div><div class="row gap"><button class="btn" data-act="export">Export</button><label class="btn file">Import<input type="file" accept="application/json,.json" data-in="import-file" hidden></label></div></div>
        <div class="frow"><div><b>Clear cached data</b><small>Forces fresh downloads. Bets are kept.</small></div><button class="btn" data-act="clear-cache">Clear cache</button></div>
        <div class="frow"><div><b>Delete all bets</b><small>Cannot be undone. Export first.</small></div><button class="btn c-bad" data-act="delete-all">Delete all</button></div>
      </div>
      <div class="panel about">
        <h3>How CourtEdge decides</h3>
        <p>A bet is good when the chance of winning is higher than the price implies. The model builds a projection from season scoring (regressed early in the season), home court, rest, recent form, injuries and ESPN's BPI. It then blends that with the sportsbook line, because the market is usually right. <b>Edge = model probability − break-even probability (1 ÷ odds).</b></p>
        <p><b>Market Misreads</b> only lists a bet when it has value at the book's price <i>and</i> at least 3 independent signals agree: schedule-adjusted rating (SRS), record vs scoring (luck), schedule spot (rest, back-to-backs, road trips), line movement since open, and ESPN BPI. Totals use adjusted scoring, recent game totals and line movement. One strong number is not enough, because when you scan dozens of bets some always look good by chance.</p>
        <p><b>Hold</b> is the book's built-in margin. About 4.5% (−110 / −110) is standard. <b>CLV (closing line value)</b> compares your price with the final price before tip-off. Beating the close consistently is the clearest sign of real skill, even before results catch up.</p>
        <p>Verdicts: <b>Strong Value</b> ≥ 4% · <b>Lean</b> 1.5–4% · <b>Pass</b> −3% to 1.5% · <b>Avoid</b> below −3% · <b>Check News</b> above 10% (usually something the model missed).</p>
        <p class="c-muted">Data: ESPN public endpoints (unofficial, may change or lag). Lines: DraftKings via ESPN. This tool is for analysis and education. No model guarantees results. Only bet what you can afford to lose, and take breaks.</p>
      </div>
    </section>`;
  }

  function setSetting(patch, quiet) {
    S.settings = Store.saveSettings(patch);
    applyTheme();
    if (!quiet) UI.toast('Saved', 'good');
  }
  function applyTheme() { document.documentElement.dataset.theme = S.settings.theme === 'light' ? 'light' : 'dark'; }

  function download(name, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ------------------------------------------------------------------
     Events
     ------------------------------------------------------------------ */
  const actions = {
    'scan': () => runScan(true),
    'season-retry': () => { S.seasonErr = null; ensureSeason(); render(); },
    'retry': () => { if (!S.slate) loadSlate(S.dateKey, true); else render(); },
    'date-prev': () => { loadSlate(API.shiftKey(S.dateKey || API.etDateKey(), -1)); },
    'date-next': () => { loadSlate(API.shiftKey(S.dateKey || API.etDateKey(), 1)); },
    'date-today': () => { loadSlate(S.todayKey); },
    'refresh-slate': () => { ensureStandings(true); loadSlate(S.dateKey === S.todayKey ? null : S.dateKey, true); },
    'go-game': (el) => go('#/game/' + el.dataset.id),
    'go-analyze': (el) => { S.an = freshAnalyzer(el.dataset.id); applyDefaults(); go('#/analyze/' + el.dataset.id); },
    'analyze-pick': (el) => {
      const d = el.dataset;
      S.an = freshAnalyzer(d.id);
      S.an.market = d.market; S.an.side = d.side;
      applyDefaults();
      go('#/analyze/' + d.id);
    },
    'analyze-prop': (el) => {
      const d = el.dataset;
      S.an = freshAnalyzer(d.id);
      Object.assign(S.an, { market: 'prop', side: 'over', teamSide: d.team, playerId: d.pid, stat: d.stat, line: Number(d.line) });
      go('#/analyze/' + d.id);
    },
    'an-market': (el) => {
      const a = S.an;
      if (a.market === el.dataset.v) return;
      a.market = el.dataset.v; a.lineTouched = false; a.oddsTouched = false; a.line = null;
      applyDefaults(); render();
    },
    'an-side': (el) => {
      const a = S.an, v = el.dataset.v;
      if (a.side === v) return;
      if (a.market === 'spread' && a.lineTouched && a.line !== null) a.line = -a.line;
      if (a.market === 'prop' && a.other) { const t = a.odds; a.odds = a.other; a.other = t; }
      a.side = v; if (a.market !== 'prop') a.oddsTouched = false;
      applyDefaults(); render();
    },
    'an-team': (el) => { const a = S.an; if (a.teamSide === el.dataset.v) return; a.teamSide = el.dataset.v; a.playerId = null; a.line = null; a.lineTouched = false; if (a.market === 'teamtotal') applyDefaults(); render(); },
    'an-std-odds': () => { S.an.odds = M.formatOdds(1.909, S.settings.oddsFormat); S.an.oddsTouched = true; render(); },
    'analyze-tt': (el) => {
      const d = el.dataset;
      S.an = freshAnalyzer(d.id);
      Object.assign(S.an, { market: 'teamtotal', teamSide: d.team, side: d.side, line: Number(d.line), lineTouched: true, odds: '', oddsTouched: false });
      go('#/analyze/' + d.id);
    },
    'an-player': (el) => { const a = S.an; a.playerId = el.dataset.id; a.line = null; a.lineTouched = false; render(); },
    'an-stat': (el) => { const a = S.an; a.stat = el.dataset.v; a.line = null; a.lineTouched = false; render(); },
    'an-step': (el) => {
      const a = S.an;
      const base = a.line === null ? 0 : a.line;
      a.line = M.roundHalf(base + Number(el.dataset.v));
      if (a.market === 'prop' || a.market === 'total' || a.market === 'teamtotal') a.line = Math.max(0.5, a.line);
      a.lineTouched = true; render();
    },
    'an-suggest': (el) => { S.an.stake = el.dataset.v; const i = document.getElementById('an-stake'); if (i) i.value = el.dataset.v; updateAnalyzerLive(); },
    'save-bet': saveBet,
    'an-tab': (el) => { S.an.tab = el.dataset.v; updateAnalyzerLive(); },
    'update-results': () => updateResults(false),
    'toggle-auto': () => { setSetting({ autoRefresh: !S.settings.autoRefresh }, true); render(); },
    'bets-filter': (el) => { S.betsFilter = el.dataset.v; render(); },
    'bet-set': (el) => {
      const v = el.dataset.v;
      Store.updateBet(el.dataset.id, v === 'pending' ? { status: 'pending', settledAt: null, manual: false } : { status: v, settledAt: new Date().toISOString(), manual: true });
      render();
    },
    'bet-close': (el) => {
      const id = el.dataset.id;
      const b = Store.bets().find((x) => x.id === id);
      if (!b) return;
      const oi = document.querySelector(`[data-cl-odds="${id}"]`), li = document.querySelector(`[data-cl-line="${id}"]`);
      const od = M.parseOdds(oi ? oi.value : '');
      if (!od) { UI.toast('Enter valid closing odds (e.g. 1.91 or -110).', 'warn'); return; }
      const line = b.market === 'winner' ? null : parseLine(li ? li.value : b.line);
      if (b.market !== 'winner' && line === null) { UI.toast('Enter the closing line.', 'warn'); return; }
      const close = { line, dec: od.dec, otherDec: null, src: 'manual' };
      Store.updateBet(id, { close, clv: Sig.clv(b, close), closeChecked: true });
      UI.toast('Closing line saved', 'good');
      render();
    },
    'bet-del': (el) => { if (confirm('Delete this bet?')) { Store.deleteBet(el.dataset.id); render(); } },
    'export-review': async () => { await settleShadow(); saveFile(`courtedge-review-${API.etDateKey()}.json`, reviewJSON(), 'application/json'); },
    'export-csv': async () => { await settleShadow(); saveFile(`courtedge-picks-${API.etDateKey()}.csv`, reviewCSV(), 'text/csv'); },
    'export': () => download(`courtedge-backup-${API.etDateKey()}.json`, Store.exportJSON()),
    'clear-cache': () => { API.clearCache(); UI.toast('Cache cleared', 'good'); },
    'delete-all': () => { if (confirm(`Delete ALL saved bets?${Sync && Sync.configured() ? ' This also deletes them on your other synced devices.' : ''} This cannot be undone.`)) { Store.deleteAllBets(); UI.toast('All bets deleted'); render(); } },
    'sync-connect': async () => {
      const el = document.getElementById('sync-token');
      const tok = el ? el.value : '';
      try {
        const r = await Sync.connect(tok);
        UI.toast(r.created ? 'Connected. Created your sync gist and uploaded this device.' : `Connected. Merged with your sync gist (${r.bets} bets, ${r.picks} tracked picks).`, 'good');
      } catch (e) { UI.toast(esc(e.message), 'bad'); }
      S.settings = Store.settings(); render();
    },
    'sync-now': async () => { const r = await Sync.syncNow(); if (r && r.error) UI.toast(esc(r.error), 'bad'); else UI.toast(r && r.pulled ? 'Synced. Pulled changes from your other device.' : 'Synced. Everything is up to date.', 'good'); render(); },
    'sync-disconnect': () => { if (confirm('Disconnect this device from sync? Your data stays on this device and in the gist.')) { Sync.disconnect(); UI.toast('Disconnected'); render(); } },
    'set-odds': (el) => { setSetting({ oddsFormat: el.dataset.v }); S.an.oddsTouched = false; applyDefaults(); render(); },
    'set-kelly': (el) => { setSetting({ kellyFraction: Number(el.dataset.v) }); render(); },
    'set-unlock': (el) => {
      const on = el.dataset.v === '1';
      if (on && !confirm('Unlocking Model Trust lets you make edges look bigger. Without a backtest, that usually means more losing bets. Unlock anyway?')) return;
      setSetting(on ? { modelTrustUnlocked: true } : { modelTrustUnlocked: false, modelWeight: Store.LOCKED_WEIGHT }, true);
      S.scan.result = null; runScan();
      render();
    },
    'set-auto': (el) => { setSetting({ autoRefresh: el.dataset.v === '1' }); render(); },
    'set-theme': (el) => { setSetting({ theme: el.dataset.v }, true); render(); },
    'theme-toggle': () => { setSetting({ theme: S.settings.theme === 'light' ? 'dark' : 'light' }, true); }
  };

  const inputs = {
    'an-line': (el) => { S.an.line = parseLine(el.value); S.an.lineTouched = true; updateAnalyzerLive(); },
    'an-odds': (el) => { S.an.odds = el.value; S.an.oddsTouched = true; updateAnalyzerLive(); },
    'an-other': (el) => { S.an.other = el.value; updateAnalyzerLive(); },
    'an-stake': (el) => { S.an.stake = el.value; }
  };

  const changes = {
    'an-game': (el) => { S.an = freshAnalyzer(el.value); applyDefaults(); go('#/analyze/' + el.value); },
    'sync-device': (el) => { const v = String(el.value || '').trim().slice(0, 30); if (v) { localStorage.setItem('ce_sync_v1', JSON.stringify(Object.assign(Sync.cfg(), { device: v }))); UI.toast('Saved', 'good'); } },
    'set-bankroll': (el) => { const n = Number(String(el.value).replace(/[^0-9.]/g, '')); if (n > 0) setSetting({ bankroll: n }); },
    'set-maxpct': (el) => { const n = Number(el.value); if (n > 0 && n <= 25) setSetting({ maxStakePct: n / 100 }); },
    'set-weight': (el) => { if (!S.settings.modelTrustUnlocked) return; setSetting({ modelWeight: Number(el.value) / 100 }, true); S.scan.result = null; runScan(); render(); },
    'set-loss': (el) => { const n = Number(String(el.value).replace(/[^0-9.]/g, '')); if (n >= 0) setSetting({ dailyLossLimit: n }); },
    'import-file': (el) => {
      const f = el.files && el.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => { try { const n = Store.importJSON(r.result); UI.toast(`Imported ${n} new bet${n === 1 ? '' : 's'}`, 'good'); render(); } catch (e) { UI.toast(esc(e.message), 'bad'); } };
      r.readAsText(f);
    }
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = actions[el.dataset.act];
    if (fn) { e.preventDefault(); fn(el, e); }
  });
  document.addEventListener('input', (e) => {
    const el = e.target.closest('[data-in]');
    if (el && inputs[el.dataset.in]) inputs[el.dataset.in](el, e);
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-in]');
    if (el && changes[el.dataset.in]) changes[el.dataset.in](el, e);
  });
  window.addEventListener('hashchange', render);

  /* ------------------------------------------------------------------
     Background refresh loop
     ------------------------------------------------------------------ */
  let lastBetsRefresh = 0, lastSlateRefresh = 0;
  async function refreshSlateQuiet() {
    try {
      const k = S.slateKey === 'sb:today' ? null : S.dateKey;
      const sb = await API.scoreboard(k, { force: true, live: true });
      S.slate = sb;
      sb.games.forEach((g) => { S.games[g.id] = g; });
      if (route().name === 'slate') render();
    } catch (e) { /* keep showing last data */ }
  }
  setInterval(() => {
    document.querySelectorAll('[data-ago]').forEach((el) => { el.textContent = UI.ago(Number(el.dataset.ago)); });
    if (Sync && Sync.state === 'ok') { const el = document.getElementById('sync-ind'); if (el) el.innerHTML = syncBadge(); }
    if (document.hidden || !S.settings.autoRefresh) return;
    const now = Date.now();
    const started = Store.bets().some((b) => b.status === 'pending' && new Date(b.startTime).getTime() < now);
    if (started && now - lastBetsRefresh > 45000) { lastBetsRefresh = now; updateResults(true); }
    if (route().name === 'slate' && hasLive() && now - lastSlateRefresh > 60000) { lastSlateRefresh = now; refreshSlateQuiet(); }
    if (now - (S.shadowAt || 0) > 10 * 60000) { S.shadowAt = now; settleShadow(); }
  }, 5000);

  /* ------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------ */
  applyTheme();
  render();
  if (Sync) {
    Sync.onState(() => paintSyncBadge());
    Sync.onApplied(() => { S.settings = Store.settings(); applyTheme(); scheduleRender(); });
    Sync.init();
    paintSyncBadge();
  }
  loadSlate(null).then(() => {
    const started = Store.bets().some((b) => b.status === 'pending' && new Date(b.startTime).getTime() < Date.now());
    if (started) { lastBetsRefresh = Date.now(); updateResults(true); }
    S.shadowAt = Date.now(); settleShadow();
  });
})();
