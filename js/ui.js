/* =========================================================================
   CourtEdge — ui.js
   Formatting helpers and small SVG components (gauge, charts, bars).
   ========================================================================= */
(function (g) {
  'use strict';
  const M = g.CE.M;
  const UI = {};

  UI.esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  UI.pct = (x, d) => (x === null || x === undefined || !isFinite(x) ? '—' : (x * 100).toFixed(d === undefined ? 1 : d) + '%');
  UI.signedPct = (x, d) => (x === null || !isFinite(x) ? '—' : (x >= 0 ? '+' : '\u2212') + Math.abs(x * 100).toFixed(d === undefined ? 1 : d) + '%');
  UI.money = function (x, cur, signed) {
    if (x === null || x === undefined || !isFinite(x)) return '—';
    const s = Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    const sign = signed ? (x > 0 ? '+' : x < 0 ? '\u2212' : '') : (x < 0 ? '\u2212' : '');
    return sign + (cur || '₱') + s;
  };
  UI.num = (x, d) => (x === null || x === undefined || !isFinite(x) ? '—' : Number(x).toFixed(d === undefined ? 1 : d));

  UI.timeLocal = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  UI.dayLocal = (iso) => new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  UI.ago = function (ts) {
    if (!ts) return 'never';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  };

  UI.logo = function (team, size) {
    size = size || 40;
    const t = team || {};
    return `<span class="logo" style="--c:${UI.esc(t.color || '#64748b')};width:${size}px;height:${size}px">` +
      (t.logo ? `<img src="${UI.esc(t.logo)}" alt="" width="${size}" height="${size}" loading="lazy" onerror="this.parentNode.classList.add('nologo');this.remove()">` : '') +
      `<b>${UI.esc(t.abbr || '?')}</b></span>`;
  };

  UI.badge = function (v, small) {
    if (!v) return '';
    return `<span class="badge tone-${v.tone}${small ? ' sm' : ''}"><i aria-hidden="true">${v.icon}</i>${UI.esc(v.label)}</span>`;
  };

  UI.skeleton = (w, h) => `<span class="skel" style="width:${w || '100%'};height:${h || '14px'}"></span>`;

  UI.spinner = (text) => `<div class="loading"><span class="spin"></span>${UI.esc(text || 'Loading…')}</div>`;

  UI.banner = function (tone, html, action) {
    return `<div class="banner b-${tone}"><div>${html}</div>${action || ''}</div>`;
  };

  /* ---------- Edge gauge (semi-circle, -10% .. +10%) ---------- */
  UI.gauge = function (edge, verdict) {
    const cx = 110, cy = 104, r = 84;
    const th = (e) => Math.PI * (1 - (M.clamp(e, -0.1, 0.1) + 0.1) / 0.2);
    const pt = (a, rr) => [cx + rr * Math.cos(a), cy - rr * Math.sin(a)];
    const arc = (e1, e2, cls) => {
      const [x1, y1] = pt(th(e1), r), [x2, y2] = pt(th(e2), r);
      return `<path class="${cls}" d="M${x1.toFixed(1)} ${y1.toFixed(1)} A${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}"/>`;
    };
    const has = edge !== null && isFinite(edge);
    const a = th(has ? edge : 0);
    const [nx, ny] = pt(a, r - 16);
    const ticks = [-0.1, -0.05, 0, 0.05, 0.1].map((e) => {
      const [x1, y1] = pt(th(e), r + 9), [x2, y2] = pt(th(e), r + 15);
      const [lx, ly] = pt(th(e), r + 26);
      return `<line class="g-tick" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/><text class="g-tl" x="${lx}" y="${ly + 3}">${e === 0 ? '0' : (e > 0 ? '+' : '\u2212') + Math.abs(e * 100)}</text>`;
    }).join('');
    return `<svg class="gauge tone-${verdict ? verdict.tone : 'neutral'}" viewBox="0 0 220 128" role="img" aria-label="Edge ${has ? UI.signedPct(edge) : 'not available'}">
      ${arc(-0.1, -0.03, 'g-bad')}${arc(-0.03, 0.015, 'g-neu')}${arc(0.015, 0.04, 'g-lean')}${arc(0.04, 0.1, 'g-good')}
      ${ticks}
      ${has ? `<line class="g-needle" x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}"/>` : ''}
      <circle class="g-hub" cx="${cx}" cy="${cy}" r="6"/>
      <text class="g-val" x="${cx}" y="${cy - 26}">${has ? UI.signedPct(edge) : '—'}</text>
      <text class="g-cap" x="${cx}" y="${cy - 10}">EDGE</text>
    </svg>`;
  };

  /* ---------- Normal distribution chart ---------- */
  // o: {mu, sd, cut, winAbove, cutLabel, muLabel, unit}
  UI.distChart = function (o) {
    const W = 560, H = 170, pad = { l: 12, r: 12, t: 22, b: 30 };
    let lo = o.mu - 3.2 * o.sd, hi = o.mu + 3.2 * o.sd;
    if (o.cut !== null && o.cut !== undefined) { lo = Math.min(lo, o.cut - o.sd * 0.6); hi = Math.max(hi, o.cut + o.sd * 0.6); }
    const N = 90;
    const xs = Array.from({ length: N + 1 }, (_, i) => lo + (hi - lo) * i / N);
    const ys = xs.map((x) => M.normPdf(x, o.mu, o.sd));
    const ymax = Math.max(...ys);
    const X = (x) => pad.l + (x - lo) / (hi - lo) * (W - pad.l - pad.r);
    const Y = (y) => H - pad.b - (y / ymax) * (H - pad.t - pad.b);
    const line = xs.map((x, i) => `${i ? 'L' : 'M'}${X(x).toFixed(1)} ${Y(ys[i]).toFixed(1)}`).join('');
    let win = '';
    if (o.cut !== null && o.cut !== undefined) {
      const sel = xs.map((x, i) => [x, ys[i]]).filter(([x]) => (o.winAbove ? x >= o.cut : x <= o.cut));
      if (sel.length) {
        const pts = [[o.cut, M.normPdf(o.cut, o.mu, o.sd)]].concat(sel);
        pts.sort((a, b) => a[0] - b[0]);
        win = `<path class="d-win" d="M${X(pts[0][0]).toFixed(1)} ${Y(0)} ` + pts.map((p) => `L${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join(' ') + ` L${X(pts[pts.length - 1][0]).toFixed(1)} ${Y(0)} Z"/>`;
      }
    }
    const axis = [lo, (lo + o.mu) / 2, o.mu, (hi + o.mu) / 2, hi].map((x) =>
      `<text class="d-ax" x="${X(x).toFixed(1)}" y="${H - 10}">${Math.round(x)}</text>`).join('');
    return `<svg class="dist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Outcome distribution">
      <line class="d-base" x1="${pad.l}" x2="${W - pad.r}" y1="${Y(0)}" y2="${Y(0)}"/>
      ${win}<path class="d-curve" d="${line}"/>
      <line class="d-mu" x1="${X(o.mu)}" x2="${X(o.mu)}" y1="${pad.t - 4}" y2="${Y(0)}"/>
      <text class="d-lbl d-lbl-mu" x="${X(o.mu)}" y="${pad.t - 8}">${UI.esc(o.muLabel || 'Model')}</text>
      ${o.cut !== null && o.cut !== undefined ? `<line class="d-cut" x1="${X(o.cut)}" x2="${X(o.cut)}" y1="${pad.t + 8}" y2="${Y(0)}"/>
      <text class="d-lbl d-lbl-cut" x="${X(o.cut)}" y="${pad.t + 4}">${UI.esc(o.cutLabel || 'Line')}</text>` : ''}
      ${axis}
    </svg>`;
  };

  /* ---------- Count pmf chart (REB/AST/3PM) ---------- */
  UI.pmfChart = function (mu, v, line, side) {
    const maxK = Math.max(4, Math.ceil(mu + 3.5 * Math.sqrt(v)));
    const ps = Array.from({ length: maxK + 1 }, (_, k) => M.countPmf(k, mu, v));
    const pm = Math.max(...ps);
    const W = 560, H = 160, b = 28, t = 12;
    const bw = (W - 20) / (maxK + 1);
    const bars = ps.map((p, k) => {
      const h = (p / pm) * (H - b - t);
      const isWin = side === 'over' ? k > line : k < line;
      const isPush = Math.abs(k - line) < 1e-9;
      return `<rect class="${isPush ? 'pm-push' : isWin ? 'pm-win' : 'pm-lose'}" x="${(10 + k * bw + 2).toFixed(1)}" y="${(H - b - h).toFixed(1)}" width="${(bw - 4).toFixed(1)}" height="${h.toFixed(1)}" rx="3"/>
        <text class="d-ax" x="${(10 + k * bw + bw / 2).toFixed(1)}" y="${H - 10}">${k}</text>`;
    }).join('');
    return `<svg class="dist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Probability of each outcome">${bars}</svg>`;
  };

  /* ---------- Last-N game bars vs line ---------- */
  UI.recentBars = function (recent, line, side) {
    if (!recent || !recent.length) return '';
    const W = 560, H = 150, b = 34, t = 16;
    const maxV = Math.max(line || 0, ...recent.map((r) => r.v)) * 1.12 || 1;
    const bw = (W - 20) / recent.length;
    const Y = (v) => H - b - (v / maxV) * (H - b - t);
    const bars = recent.map((r, i) => {
      const hit = side === 'under' ? r.v < line : r.v > line;
      const x = 10 + i * bw;
      return `<rect class="${hit ? 'rb-hit' : 'rb-miss'}" x="${(x + 3).toFixed(1)}" y="${Y(r.v).toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${(H - b - Y(r.v)).toFixed(1)}" rx="3"/>
        <text class="rb-v" x="${(x + bw / 2).toFixed(1)}" y="${(Y(r.v) - 4).toFixed(1)}">${r.v}</text>
        <text class="d-ax" x="${(x + bw / 2).toFixed(1)}" y="${H - 18}">${UI.esc(r.atVs === '@' ? '@' : '')}${UI.esc(r.opp)}</text>`;
    }).join('');
    const ly = Y(line);
    return `<svg class="dist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Last games versus the line">
      ${bars}
      <line class="rb-line" x1="6" x2="${W - 6}" y1="${ly.toFixed(1)}" y2="${ly.toFixed(1)}"/>
      <text class="rb-lt" x="${W - 8}" y="${(ly - 5).toFixed(1)}">Line ${line}</text>
    </svg>`;
  };

  /* ---------- Team comparison bar ---------- */
  UI.compare = function (label, hv, av, opts) {
    opts = opts || {};
    const fmt = opts.fmt || ((x) => UI.num(x, 1));
    if (hv === null || av === null || hv === undefined || av === undefined) {
      return `<div class="cmp"><span class="cmp-v">${hv === null || hv === undefined ? '—' : UI.esc(fmt(hv))}</span><span class="cmp-l">${UI.esc(label)}</span><span class="cmp-v r">${av === null || av === undefined ? '—' : UI.esc(fmt(av))}</span></div>`;
    }
    const base = opts.base !== undefined ? opts.base : 0;
    const a = Math.abs(hv - base), b = Math.abs(av - base);
    const tot = a + b || 1;
    let hw = (a / tot) * 100;
    const better = opts.lowerBetter ? (hv < av ? 'h' : hv > av ? 'a' : '') : (hv > av ? 'h' : hv < av ? 'a' : '');
    if (opts.lowerBetter) hw = 100 - hw;
    return `<div class="cmp">
      <span class="cmp-v ${better === 'h' ? 'win' : ''}">${UI.esc(fmt(hv))}</span>
      <span class="cmp-l">${UI.esc(label)}<span class="cmp-bar"><i class="h" style="width:${hw.toFixed(0)}%"></i><i class="a" style="width:${(100 - hw).toFixed(0)}%"></i></span></span>
      <span class="cmp-v r ${better === 'a' ? 'win' : ''}">${UI.esc(fmt(av))}</span>
    </div>`;
  };

  /* ---------- Toast ---------- */
  UI.toast = function (msg, tone) {
    let host = document.getElementById('toasts');
    if (!host) { host = document.createElement('div'); host.id = 'toasts'; document.body.appendChild(host); }
    const el = document.createElement('div');
    el.className = 'toast t-' + (tone || 'info');
    el.setAttribute('role', 'status');
    el.innerHTML = msg;
    host.appendChild(el);
    setTimeout(() => el.classList.add('show'), 10);
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, 3200);
  };

  /* ---------- Animated count-up for key numbers ---------- */
  UI.countUp = function (root) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    (root || document).querySelectorAll('[data-count]').forEach((el) => {
      const target = Number(el.dataset.count);
      const dec = Number(el.dataset.dec || 1);
      const suffix = el.dataset.suffix || '';
      const prefix = el.dataset.prefix || '';
      if (!isFinite(target)) return;
      const t0 = performance.now(), dur = 450;
      const step = (now) => {
        const k = Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - k, 3);
        el.textContent = prefix + (target * e).toFixed(dec) + suffix;
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  };

  g.CE.UI = UI;
})(typeof window !== 'undefined' ? window : globalThis);
