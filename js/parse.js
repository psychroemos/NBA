/* =========================================================================
   CourtEdge — parse.js
   Turns large ESPN JSON responses into small, predictable objects.
   Every accessor is defensive: missing fields become null, never crash.
   ========================================================================= */
(function (g) {
  'use strict';
  const P = {};

  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).replace(/[^0-9.+-]/g, ''));
    return isFinite(n) ? n : null;
  };
  P.num = num;

  const recSummary = (records, type) => {
    if (!Array.isArray(records)) return null;
    const r = records.find((x) => (x.type || '').toLowerCase() === type || (x.name || '').toLowerCase() === type);
    return r ? (r.summary || r.displayValue || null) : null;
  };

  function slimTeam(comp) {
    const t = comp.team || {};
    return {
      id: String(t.id || comp.id || ''),
      abbr: t.abbreviation || '',
      name: t.displayName || t.name || '',
      short: t.shortDisplayName || t.name || t.abbreviation || '',
      logo: t.logo || (Array.isArray(t.logos) && t.logos[0] ? t.logos[0].href : ''),
      color: t.color ? '#' + t.color : '#64748b',
      score: num(comp.score),
      record: recSummary(comp.records || comp.record, 'total'),
      homeRec: recSummary(comp.records || comp.record, 'home'),
      roadRec: recSummary(comp.records || comp.record, 'road'),
      linescores: Array.isArray(comp.linescores) ? comp.linescores.map((l) => num(l.value)) : []
    };
  }

  function parseStatus(st) {
    st = st || {};
    const ty = st.type || {};
    return {
      state: ty.state || 'pre',            // pre | in | post
      completed: !!ty.completed,
      detail: ty.shortDetail || ty.detail || '',
      period: num(st.period) || 0,
      clock: st.displayClock || '',
      clockSec: num(st.clock)
    };
  }

  /* ---------- Odds (DraftKings via ESPN) ---------- */
  function amer(x) {
    const n = num(x);
    if (n === null || Math.abs(n) < 100) return null;
    return n;
  }
  P.parseOdds = function (o) {
    if (!o) return null;
    const ps = o.pointSpread || {}, tot = o.total || {}, ml = o.moneyline || {};
    const pick = (obj, side, when, key) => (obj && obj[side] && obj[side][when] ? obj[side][when][key] : null);

    let spreadHome = num(pick(ps, 'home', 'close', 'line'));
    if (spreadHome === null && o.spread !== undefined) spreadHome = num(o.spread);
    let total = num(String(pick(tot, 'over', 'close', 'line') || '').replace(/^[ou]/i, ''));
    if (total === null) total = num(o.overUnder);

    const out = {
      provider: (o.provider && (o.provider.displayName || o.provider.name)) || 'Sportsbook',
      details: o.details || '',
      spread: {
        home: spreadHome,
        away: spreadHome === null ? null : -spreadHome,
        homeOdds: amer(pick(ps, 'home', 'close', 'odds')) || amer(o.homeTeamOdds && o.homeTeamOdds.spreadOdds) || -110,
        awayOdds: amer(pick(ps, 'away', 'close', 'odds')) || amer(o.awayTeamOdds && o.awayTeamOdds.spreadOdds) || -110,
        openHome: num(pick(ps, 'home', 'open', 'line'))
      },
      total: {
        line: total,
        overOdds: amer(pick(tot, 'over', 'close', 'odds')) || amer(o.overOdds) || -110,
        underOdds: amer(pick(tot, 'under', 'close', 'odds')) || amer(o.underOdds) || -110,
        open: num(String(pick(tot, 'over', 'open', 'line') || '').replace(/^[ou]/i, ''))
      },
      ml: {
        home: amer(pick(ml, 'home', 'close', 'odds')) || amer(o.homeTeamOdds && o.homeTeamOdds.moneyLine),
        away: amer(pick(ml, 'away', 'close', 'odds')) || amer(o.awayTeamOdds && o.awayTeamOdds.moneyLine),
        openHome: amer(pick(ml, 'home', 'open', 'odds')),
        openAway: amer(pick(ml, 'away', 'open', 'odds'))
      }
    };
    if (out.spread.home === null && out.total.line === null && out.ml.home === null) return null;
    return out;
  };

  /* ---------- Scoreboard ---------- */
  P.parseScoreboard = function (raw) {
    raw = raw || {};
    const games = (raw.events || []).map((e) => {
      const c = (e.competitions || [])[0] || {};
      const comps = c.competitors || [];
      const h = comps.find((x) => x.homeAway === 'home') || comps[0] || {};
      const a = comps.find((x) => x.homeAway === 'away') || comps[1] || {};
      const st = parseStatus(c.status || e.status);
      return {
        id: String(e.id),
        date: e.date,
        name: e.shortName || e.name || '',
        state: st.state, completed: st.completed, detail: st.detail,
        period: st.period, clock: st.clock, clockSec: st.clockSec,
        home: slimTeam(h),
        away: slimTeam(a),
        odds: P.parseOdds((c.odds || [])[0]),
        venue: c.venue ? c.venue.fullName : '',
        note: (c.notes && c.notes[0] && c.notes[0].headline) || '',
        broadcast: c.broadcast || ''
      };
    });
    const lg0 = (raw.leagues || [])[0] || {};
    const calendar = (lg0.calendar || []).map((c) => String(typeof c === 'string' ? c : (c && c.startDate) || '').slice(0, 10).replace(/-/g, ''))
      .filter((k) => /^\d{8}$/.test(k));
    return { day: raw.day && raw.day.date ? raw.day.date : null, games, calendar };
  };

  /* ---------- Completed results for one day (season database) ---------- */
  P.parseResults = function (raw) {
    raw = raw || {};
    const events = raw.events || [];
    let allDone = true;
    const games = [];
    events.forEach((e) => {
      const c = (e.competitions || [])[0] || {};
      const st = parseStatus(c.status || e.status);
      if (!st.completed) { allDone = false; return; }
      const type = e.season && e.season.type !== undefined ? Number(e.season.type) : 2;
      if (type !== 2) return;                         // regular season only
      const comps = c.competitors || [];
      const h = comps.find((x) => x.homeAway === 'home'), a = comps.find((x) => x.homeAway === 'away');
      if (!h || !a) return;
      const hs = num(h.score), as = num(a.score);
      if (hs === null || as === null) return;
      games.push({ id: String(e.id), date: e.date,
        homeId: String((h.team && h.team.id) || h.id), awayId: String((a.team && a.team.id) || a.id), hs, as });
    });
    return { games, complete: allDone };
  };

  /* ---------- Standings -> team ratings ---------- */
  P.parseStandings = function (raw) {
    const teams = {};
    const walk = (node) => {
      if (!node) return;
      if (node.standings && Array.isArray(node.standings.entries)) {
        node.standings.entries.forEach((en) => {
          const t = en.team || {};
          const s = {};
          (en.stats || []).forEach((x) => {
            const k = (x.name || x.type || x.abbreviation || '').toLowerCase();
            s[k] = x;
          });
          const val = (k) => (s[k] ? num(s[k].value !== undefined ? s[k].value : s[k].displayValue) : null);
          const disp = (k) => (s[k] ? s[k].displayValue || s[k].summary || null : null);
          const w = val('wins') || 0, l = val('losses') || 0;
          const l10 = disp('last ten games') || disp('lasttengames') || null;
          let l10pct = null;
          if (l10 && /^\d+-\d+$/.test(l10)) {
            const [lw, ll] = l10.split('-').map(Number);
            l10pct = lw + ll > 0 ? lw / (lw + ll) : null;
          }
          teams[String(t.id)] = {
            id: String(t.id), abbr: t.abbreviation, name: t.displayName,
            w, l, gp: w + l, pct: w + l > 0 ? w / (w + l) : 0.5,
            pf: val('avgpointsfor'), pa: val('avgpointsagainst'),
            diff: val('differential'),
            home: disp('home'), road: disp('road'),
            l10, l10pct, streak: disp('streak'),
            seed: val('playoffseed')
          };
        });
      }
      (node.children || []).forEach(walk);
    };
    walk(raw);
    const list = Object.values(teams).filter((t) => t.pf !== null);
    const lg = list.length ? list.reduce((s, t) => s + t.pf, 0) / list.length : 114;
    return { teams, lg };
  };

  /* ---------- Game summary (injuries, leaders, BPI, box score) ---------- */
  P.parseSummary = function (raw) {
    raw = raw || {};
    const hc = (raw.header && raw.header.competitions && raw.header.competitions[0]) || {};
    const status = parseStatus(hc.status);
    const comps = hc.competitors || [];
    const teamsById = {};
    comps.forEach((c) => {
      teamsById[String(c.id || (c.team && c.team.id))] = {
        id: String(c.id || (c.team && c.team.id)),
        homeAway: c.homeAway,
        abbr: c.team ? c.team.abbreviation : '',
        score: num(c.score)
      };
    });

    const injuries = {};
    (raw.injuries || []).forEach((blk) => {
      const tid = String((blk.team && blk.team.id) || '');
      injuries[tid] = (blk.injuries || []).map((i) => {
        const a = i.athlete || {};
        const det = i.details || {};
        return {
          id: String(a.id || ''),
          name: a.displayName || a.fullName || '',
          short: a.shortName || a.displayName || '',
          pos: a.position ? a.position.abbreviation : '',
          status: i.status || (i.type && i.type.description) || '',
          date: i.date || null,
          what: [det.type, det.location !== 'Other' ? det.location : null].filter(Boolean).join(' · '),
          fantasy: det.fantasyStatus ? det.fantasyStatus.abbreviation : '',
          returnDate: det.returnDate || null
        };
      });
    });

    const leaders = {};
    (raw.leaders || []).forEach((blk) => {
      const tid = String((blk.team && blk.team.id) || '');
      const out = {};
      (blk.leaders || []).forEach((cat) => {
        const top = (cat.leaders || [])[0];
        if (!top || !top.athlete) return;
        const key = /point/i.test(cat.name) ? 'pts' : /rebound/i.test(cat.name) ? 'reb' : /assist/i.test(cat.name) ? 'ast' : null;
        if (!key) return;
        out[key] = { id: String(top.athlete.id), name: top.athlete.displayName, value: num(top.displayValue) };
      });
      leaders[tid] = out;
    });

    let bpi = null;
    if (raw.predictor && raw.predictor.homeTeam) {
      const hp = num(raw.predictor.homeTeam.gameProjection);
      const ap = num(raw.predictor.awayTeam && raw.predictor.awayTeam.gameProjection);
      if (hp !== null) bpi = { home: hp / 100, away: ap !== null ? ap / 100 : 1 - hp / 100 };
    }

    const lastFive = {};
    (raw.lastFiveGames || []).forEach((blk) => {
      const tid = String((blk.team && blk.team.id) || '');
      lastFive[tid] = (blk.events || []).map((e) => ({
        id: String(e.id), date: e.gameDate, atVs: e.atVs,
        opp: e.opponent ? e.opponent.abbreviation : '',
        result: e.gameResult, score: e.score
      }));
    });

    // Box score: athleteId -> stats
    const box = {};
    const boxPlayers = (raw.boxscore && raw.boxscore.players) || [];
    boxPlayers.forEach((tb) => {
      const tid = String((tb.team && tb.team.id) || '');
      (tb.statistics || []).forEach((grp) => {
        const labels = (grp.labels || grp.names || []).map((x) => String(x).toUpperCase());
        const ix = (k) => labels.indexOf(k);
        (grp.athletes || []).forEach((ath) => {
          const a = ath.athlete || {};
          const st = ath.stats || [];
          const get = (k) => (ix(k) >= 0 ? st[ix(k)] : null);
          const tp = String(get('3PT') || '').split('-');
          const min = num(get('MIN'));
          box[String(a.id)] = {
            name: a.displayName || '', teamId: tid,
            dnp: !!ath.didNotPlay || st.length === 0,
            min: min || 0,
            pts: num(get('PTS')) || 0,
            reb: num(get('REB')) || 0,
            ast: num(get('AST')) || 0,
            tpm: num(tp[0]) || 0,
            starter: !!ath.starter
          };
        });
      });
    });

    const closing = P.parseOdds((raw.pickcenter || [])[0]);
    return { id: String(hc.id || ''), status, teams: teamsById, injuries, leaders, bpi, lastFive, box, closing };
  };

  /* ---------- Roster ---------- */
  P.parseRoster = function (raw) {
    raw = raw || {};
    let list = raw.athletes || [];
    // Some roster responses group athletes by position: [{items:[...]}]
    if (list.length && list[0] && Array.isArray(list[0].items)) list = list.flatMap((grp) => grp.items || []);
    return list.map((a) => ({
      id: String(a.id),
      name: a.displayName || a.fullName || '',
      short: a.shortName || a.displayName || '',
      jersey: a.jersey || '',
      pos: a.position ? a.position.abbreviation : '',
      injury: Array.isArray(a.injuries) && a.injuries.length ? (a.injuries[0].status || 'Injured') : null
    }));
  };

  /* ---------- Player game log ---------- */
  P.parseGamelog = function (raw) {
    raw = raw || {};
    const names = (raw.names || []).map(String);
    const labels = (raw.labels || []).map((x) => String(x).toUpperCase());
    const find = (nameRe, label) => {
      let i = names.findIndex((n) => nameRe.test(n));
      if (i < 0) i = labels.indexOf(label);
      return i;
    };
    const iMin = find(/^minutes$/i, 'MIN');
    const iPts = find(/^points$/i, 'PTS');
    const iReb = find(/^totalRebounds$/i, 'REB');
    const iAst = find(/^assists$/i, 'AST');
    const i3 = find(/^threePointFieldGoalsMade/i, '3PT');
    const evMeta = raw.events || {};
    const games = [];
    const seen = new Set();
    (raw.seasonTypes || []).forEach((stp) => {
      const nm = String(stp.displayName || '');
      if (/preseason/i.test(nm)) return;            // exclude preseason
      (stp.categories || []).forEach((cat) => {
        if (cat.type && cat.type !== 'event') return;
        (cat.events || []).forEach((ev) => {
          const id = String(ev.eventId);
          if (seen.has(id)) return;
          seen.add(id);
          const s = ev.stats || [];
          const meta = evMeta[id] || {};
          const tp = String(s[i3] || '').split('-');
          games.push({
            eventId: id,
            date: meta.gameDate || null,
            opp: meta.opponent ? meta.opponent.abbreviation : '',
            atVs: meta.atVs || '',
            result: meta.gameResult || '',
            min: num(s[iMin]) || 0,
            pts: num(s[iPts]) || 0,
            reb: num(s[iReb]) || 0,
            ast: num(s[iAst]) || 0,
            tpm: num(tp[0]) || 0
          });
        });
      });
    });
    games.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)); // newest first
    return { games: games.filter((x) => x.min > 0) };
  };

  g.CE = g.CE || {};
  g.CE.P = P;
})(typeof window !== 'undefined' ? window : globalThis);
