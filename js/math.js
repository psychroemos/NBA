/* =========================================================================
   CourtEdge — math.js
   Probability, odds conversion, EV, Kelly. Pure functions, no DOM.
   ========================================================================= */
(function (g) {
  'use strict';
  const M = {};

  /* ---------- Normal distribution ---------- */
  // erf approximation (Abramowitz & Stegun 7.1.26), max error ~1.5e-7
  M.erf = function (x) {
    const s = x < 0 ? -1 : 1;
    x = Math.abs(x);
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741,
          a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
    const t = 1 / (1 + p * x);
    const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
    return s * y;
  };
  M.phi = (z) => 0.5 * (1 + M.erf(z / Math.SQRT2));
  M.normCdf = (x, mu, sd) => M.phi((x - mu) / sd);
  M.normPdf = (x, mu, sd) => Math.exp(-0.5 * Math.pow((x - mu) / sd, 2)) / (sd * Math.sqrt(2 * Math.PI));

  // Inverse standard normal (Acklam's algorithm)
  M.invPhi = function (p) {
    if (p <= 0) return -Infinity;
    if (p >= 1) return Infinity;
    const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.3577518672690, -30.66479806614716, 2.506628277459239];
    const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
    const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    const pl = 0.02425, ph = 1 - pl;
    let q, r;
    if (p < pl) {
      q = Math.sqrt(-2 * Math.log(p));
      return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    if (p <= ph) {
      q = p - 0.5; r = q * q;
      return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
    }
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  };

  /* ---------- Count distributions (rebounds, assists, 3PM) ---------- */
  // Lanczos log-gamma
  M.lgamma = function (z) {
    const gco = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
                 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - M.lgamma(1 - z);
    z -= 1;
    let x = 0.99999999999980993;
    for (let i = 0; i < 8; i++) x += gco[i] / (z + i + 1);
    const t = z + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
  };

  // pmf with mean mu and variance v. v <= mu*1.05 -> Poisson, else Negative Binomial.
  M.countPmf = function (k, mu, v) {
    if (k < 0) return 0;
    mu = Math.max(mu, 1e-6);
    if (!(v > mu * 1.05)) {
      return Math.exp(k * Math.log(mu) - mu - M.lgamma(k + 1));
    }
    const r = (mu * mu) / (v - mu);
    const p = r / (r + mu);
    return Math.exp(M.lgamma(k + r) - M.lgamma(r) - M.lgamma(k + 1) + r * Math.log(p) + k * Math.log(1 - p));
  };
  M.countCdf = function (k, mu, v) {
    if (k < 0) return 0;
    let s = 0;
    for (let i = 0; i <= k; i++) s += M.countPmf(i, mu, v);
    return Math.min(1, s);
  };

  /* ---------- Over / Under with push handling ---------- */
  M.roundHalf = (x) => Math.round(x * 2) / 2;
  const isWhole = (x) => Math.abs(x - Math.round(x)) < 1e-9;

  // Integer-valued quantity approximated by a normal (margins, totals, points)
  M.ouNormal = function (line, mu, sd) {
    if (isWhole(line)) {
      const hi = M.normCdf(line + 0.5, mu, sd);
      const lo = M.normCdf(line - 0.5, mu, sd);
      return { over: 1 - hi, under: lo, push: hi - lo };
    }
    const c = M.normCdf(line, mu, sd);
    return { over: 1 - c, under: c, push: 0 };
  };

  // Count quantity (Poisson / NegBin)
  M.ouCount = function (line, mu, v) {
    if (isWhole(line)) {
      const L = Math.round(line);
      const under = L > 0 ? M.countCdf(L - 1, mu, v) : 0;
      const push = M.countPmf(L, mu, v);
      return { over: Math.max(0, 1 - under - push), under, push };
    }
    const under = M.countCdf(Math.floor(line), mu, v);
    return { over: Math.max(0, 1 - under), under, push: 0 };
  };

  /* ---------- Odds ---------- */
  M.americanToDecimal = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);
  M.decimalToAmerican = (d) => (d >= 2 ? (d - 1) * 100 : -100 / (d - 1));

  // Accepts "1.87", "-110", "+150", "150". Returns {dec, fmt} or null.
  M.parseOdds = function (str) {
    if (str === null || str === undefined) return null;
    const s = String(str).trim().replace(/\u2212/g, '-').replace(/\s+/g, '');
    if (!s) return null;
    const n = Number(s);
    if (!isFinite(n)) return null;
    if (/^[+-]/.test(s) || Math.abs(n) >= 100) {
      if (Math.abs(n) < 100) return null; // "-5" is not valid American odds
      return { dec: M.americanToDecimal(n), fmt: 'american', raw: n };
    }
    if (n > 1.0 && n < 100) return { dec: n, fmt: 'decimal', raw: n };
    return null;
  };

  M.formatOdds = function (dec, fmt) {
    if (!dec || !isFinite(dec) || dec <= 1) return '—';
    if (fmt === 'american') {
      const a = Math.round(M.decimalToAmerican(dec));
      return (a > 0 ? '+' : '') + a;
    }
    return dec.toFixed(2);
  };

  // No-vig probabilities from a two-way market
  M.noVig = function (dec1, dec2) {
    const i1 = 1 / dec1, i2 = 1 / dec2;
    const s = i1 + i2;
    return { p1: i1 / s, p2: i2 / s, overround: s - 1 };
  };

  /* ---------- Bet evaluation ---------- */
  // probs: {win, loss, push}. dec: decimal odds.
  M.evaluate = function (probs, dec) {
    const pWin = probs.win, pLoss = probs.loss, pPush = probs.push || 0;
    const denom = pWin + pLoss;
    const pCond = denom > 0 ? pWin / denom : 0;          // probability of winning given no push
    const breakEven = 1 / dec;
    const edge = pCond - breakEven;                        // percentage-point edge
    const ev100 = 100 * (pWin * (dec - 1) - pLoss);        // expected profit per 100 staked
    const b = dec - 1;
    const kelly = b > 0 ? Math.max(0, (b * pCond - (1 - pCond)) / b) : 0;
    return {
      pWin, pLoss, pPush, pCond, breakEven, edge, ev100,
      fairDec: pCond > 0 ? 1 / pCond : Infinity,
      kelly
    };
  };

  M.VERDICTS = {
    check:  { key: 'check',  label: 'Check News',   icon: '!',  tone: 'warn' },
    strong: { key: 'strong', label: 'Strong Value', icon: '▲▲', tone: 'good' },
    lean:   { key: 'lean',   label: 'Lean',         icon: '▲',  tone: 'lean' },
    pass:   { key: 'pass',   label: 'Pass',         icon: '■',  tone: 'neutral' },
    avoid:  { key: 'avoid',  label: 'Avoid',        icon: '▼',  tone: 'bad' }
  };
  M.verdict = function (edge) {
    if (!isFinite(edge)) return M.VERDICTS.pass;
    if (edge >= 0.10) return M.VERDICTS.check;   // too good to be true: model probably missed news
    if (edge >= 0.04) return M.VERDICTS.strong;
    if (edge >= 0.015) return M.VERDICTS.lean;
    if (edge > -0.03) return M.VERDICTS.pass;
    return M.VERDICTS.avoid;
  };

  /* ---------- Small stats helpers ---------- */
  M.mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  M.variance = function (a) {
    if (a.length < 2) return 0;
    const m = M.mean(a);
    return a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1);
  };
  M.clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  g.CE = g.CE || {};
  g.CE.M = M;
})(typeof window !== 'undefined' ? window : globalThis);
