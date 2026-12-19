// Pause-and-Go Tight Flag Breakout Detector (1:1 with detect.py sig_flag + tlib.py strong)
const { CONFIG } = require("./config");
const { emaSeries, vwapSeries } = require("./filters");

function computeSpyIndicators(bars) {
  const n = bars.length;
  const o = new Array(n);
  const h = new Array(n);
  const l = new Array(n);
  const c = new Array(n);
  const v = new Array(n);
  const hod = new Array(n);
  const lod = new Array(n);

  let hi = -Infinity;
  let lo = Infinity;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    o[i] = Number(b.open);
    h[i] = Number(b.high);
    l[i] = Number(b.low);
    c[i] = Number(b.close);
    v[i] = Number(b.volume || 0);
    if (h[i] > hi) hi = h[i];
    if (l[i] < lo) lo = l[i];
    hod[i] = hi;
    lod[i] = lo;
  }

  const vwap = vwapSeries(bars.map((b, i) => ({ high: h[i], low: l[i], close: c[i], volume: v[i] })));
  const e9 = emaSeries(c, 9);
  const e20 = emaSeries(c, 20);
  return { o, h, l, c, v, vwap, e9, e20, hod, lod };
}

/**
 * Strong trend state at bar index m (matches tlib.py Day.strong):
 * call: (c - lod >= $1.50 || (c - lod)/lod >= 0.50%) && c > vwap && c > e9 && c > e20
 * put:  (hod - c >= $1.50 || (hod - c)/hod >= 0.50%) && c < vwap && c < e9 && c < e20
 */
function isStrongTrend(ind, m, side, cfg = CONFIG) {
  const f = cfg.FLAG;
  const c = ind.c[m];
  if (!Number.isFinite(c)) return false;
  if (side === "call") {
    const off = c - ind.lod[m];
    const pct = ind.lod[m] > 0 ? (off / ind.lod[m]) * 100.0 : 0;
    return (
      (off >= f.strongOffUsd || pct >= f.strongOffPct) &&
      c > ind.vwap[m] &&
      c > ind.e9[m] &&
      c > ind.e20[m]
    );
  }
  const off = ind.hod[m] - c;
  const pct = ind.hod[m] > 0 ? (off / ind.hod[m]) * 100.0 : 0;
  return (
    (off >= f.strongOffUsd || pct >= f.strongOffPct) &&
    c < ind.vwap[m] &&
    c < ind.e9[m] &&
    c < ind.e20[m]
  );
}

/**
 * Evaluates whether closed SPY bar index m completes a Pause-and-Go Tight Flag Breakout.
 * Matches detect.py sig_flag(D, side, "strong") parameter-for-parameter.
 */
function detectPauseGoFlagAtBar(bars, m, side, ind = null, cfg = CONFIG) {
  const f = cfg.FLAG;
  const I = ind || computeSpyIndicators(bars);
  if (m < f.pauseMin + f.impulseMin || m >= bars.length) return null;
  if (!isStrongTrend(I, m, side, cfg)) return null;

  for (let P = f.pauseMin; P <= f.pauseMax; P++) {
    const ps = m - P;
    const pe = m - 1;
    if (ps - f.impulseMin < 0) continue;

    let ph = -Infinity;
    let pl = Infinity;
    let pauseRangeSum = 0;
    let minE20 = Infinity;
    let maxE20 = -Infinity;

    for (let k = ps; k <= pe; k++) {
      if (I.h[k] > ph) ph = I.h[k];
      if (I.l[k] < pl) pl = I.l[k];
      pauseRangeSum += I.h[k] - I.l[k];
      if (I.e20[k] < minE20) minE20 = I.e20[k];
      if (I.e20[k] > maxE20) maxE20 = I.e20[k];
    }
    const pr = pauseRangeSum / P;

    for (let Ln = f.impulseMin; Ln <= f.impulseMax; Ln++) {
      const a = ps - Ln;
      if (a < 0) break;

      let leg = 0;
      let retr = 0;
      let brk = false;
      let hold = false;

      if (side === "call") {
        let loI = a;
        for (let k = a + 1; k <= ps; k++) {
          if (I.l[k] < I.l[loI]) loI = k;
        }
        let hiI = loI;
        for (let k = loI + 1; k <= ps; k++) {
          if (I.h[k] > I.h[hiI]) hiI = k;
        }
        leg = I.h[hiI] - I.l[loI];
        const legPct = I.l[loI] > 0 ? (leg / I.l[loI]) * 100.0 : 0;
        if (!(leg >= f.legMinUsd || legPct >= f.legMinPct)) continue;
        if (hiI < ps - 2) continue;
        retr = leg > 0 ? (I.h[hiI] - pl) / leg : 99;
        if (retr > f.retrMax || retr < f.retrMin) continue;
        brk = I.c[m] > ph && I.c[m] > I.o[m];
        hold = pl > minE20 * 0.999 && pl > I.vwap[pe] * 0.999;
      } else {
        let hiI = a;
        for (let k = a + 1; k <= ps; k++) {
          if (I.h[k] > I.h[hiI]) hiI = k;
        }
        let loI = hiI;
        for (let k = hiI + 1; k <= ps; k++) {
          if (I.l[k] < I.l[loI]) loI = k;
        }
        leg = I.h[hiI] - I.l[loI];
        const legPct = I.h[hiI] > 0 ? (leg / I.h[hiI]) * 100.0 : 0;
        if (!(leg >= f.legMinUsd || legPct >= f.legMinPct)) continue;
        if (loI < ps - 2) continue;
        retr = leg > 0 ? (ph - I.l[loI]) / leg : 99;
        if (retr > f.retrMax || retr < f.retrMin) continue;
        brk = I.c[m] < pl && I.c[m] < I.o[m];
        hold = ph < maxE20 * 1.001 && ph < I.vwap[pe] * 1.001;
      }

      let impRangeSum = 0;
      for (let k = a; k < ps; k++) impRangeSum += I.h[k] - I.l[k];
      const ir = impRangeSum / Math.max(1, ps - a);

      if (brk && hold && pr <= ir * f.maxRangeRatio) {
        return {
          side,
          setup: "pause_go_flag",
          barIdx: m,
          pauseBars: P,
          impulseBars: Ln,
          leg: Number(leg.toFixed(4)),
          retr: Number(retr.toFixed(4)),
          pauseHigh: ph,
          pauseLow: pl,
          avgPauseRange: Number(pr.toFixed(4)),
          avgImpulseRange: Number(ir.toFixed(4)),
        };
      }
    }
  }
  return null;
}

/**
 * Scans a full day's 1-minute SPY bars for Pause-and-Go Tight Flag Breakouts with 5-bar cooldown.
 */
function scanPauseGoFlags(bars, { startMin = CONFIG.ENTRY_START_MIN, endMin = CONFIG.ENTRY_END_MIN, cfg = CONFIG } = {}) {
  const ind = computeSpyIndicators(bars);
  const out = [];
  const lastSig = { call: -99, put: -99 };
  const from = Math.max(0, startMin);
  const to = Math.min(bars.length - 1, endMin);

  for (let m = from; m <= to; m++) {
    for (const side of ["call", "put"]) {
      if (m - lastSig[side] < cfg.FLAG.cooldownBars) continue;
      const hit = detectPauseGoFlagAtBar(bars, m, side, ind, cfg);
      if (hit) {
        out.push(hit);
        lastSig[side] = m;
      }
    }
  }
  return out;
}

module.exports = {
  computeSpyIndicators,
  isStrongTrend,
  detectPauseGoFlagAtBar,
  scanPauseGoFlags,
};
