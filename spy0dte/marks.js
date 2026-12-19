// Live marks: the same mark loop as build_day.js, run on the closed 1-minute bars seen so far today.
// Input bars are Public's own bar objects ({timestamp, open, high, low, close, volume}).
const { loadCore } = require("./core");

const MAX_TOD = 330; // build_day.js: marks before 9:40 (tod<10) or after 3:00 (tod>330) are dropped

// Public option bars -> the same shape build_day.js feeds CORE: minutes with no trades dropped, volume "1"
function optToCoreBars(bars) {
  return bars
    .filter((b) => +b.volume > 0)
    .map((b) => ({ timestamp: b.timestamp, open: String(b.open), high: String(b.high), low: String(b.low), close: String(b.close), volume: "1" }));
}
function spyToCoreBars(bars) {
  return bars.map((b) => ({ timestamp: b.timestamp, open: String(b.open), high: String(b.high), low: String(b.low), close: String(b.close), volume: String(b.volume) }));
}
const barStart = (b) => Math.floor(Date.parse(b.timestamp) / 1000);
// CORE keeps times as ET clock seconds (epoch + UTC offset); this gives a bar's time in that form
const coreT = (b) => {
  const m = String(b.timestamp).match(/([+-])(\d\d):(\d\d)$/);
  const off = m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 3600 + +m[3] * 60) : -18000;
  return Math.floor(Date.parse(b.timestamp) / 60000) * 60 + off;
};

// Keep only bars that have finished (bar start + 60s <= nowSec)
function closedOnly(bars, nowSec) {
  return bars.filter((b) => barStart(b) + 60 <= nowSec);
}

function contractFor(day, side, px, root = "SPY") {
  // build_day.js strike: call = first strike above; put = first strike below (or 1 under if price sits on a strike)
  const Lg = side === "long";
  const K = Lg ? Math.floor(px) + 1 : Number.isInteger(px) ? px - 1 : Math.floor(px);
  const yymmdd = day.slice(2, 4) + day.slice(5, 7) + day.slice(8, 10);
  return { K, cp: Lg ? "C" : "P", sym: root + yymmdd + (Lg ? "C" : "P") + String(K * 1000).padStart(8, "0") };
}
// The same contract moved `steps` strikes toward the money (calls: lower strike, puts: higher strike).
// steps 2 = "1 in the money" from the Edge Stress Test strike study, steps 4 = "3 in the money".
function shiftContract(c, steps) {
  if (!steps) return c;
  const K = c.cp === "C" ? c.K - steps : c.K + steps;
  return { K, cp: c.cp, sym: c.sym.slice(0, -8) + String(K * 1000).padStart(8, "0") };
}
// Trend strength at the mark, on SPY's regular-hours 1-minute closes (9:30 on):
//   mv30   = how far SPY moved your way over the last 30 minutes ($)
//   emaGap = EMA13 minus EMA34 your way ($), both EMAs seeded with the 9:30 close
// Fewer than 31 bars since 9:30 (marks before 10:01) = no reading (treated as a weak trend).
function trendStrength(spyBars, ts, d) {
  const rth = spyBars.filter((b) => { const t = coreT(b); return (((t % 86400) + 86400) % 86400) / 60 - 570 >= 0; });
  const i = rth.findIndex((b) => coreT(b) === ts);
  if (i < 31) return { mv30: null, emaGap: null };
  const c = rth.map((b) => +b.close);
  let e13 = c[0], e34 = c[0];
  for (let k = 0; k <= i; k++) { e13 += (c[k] - e13) * (2 / 14); e34 += (c[k] - e34) * (2 / 35); }
  return { mv30: Math.round(d * (c[i] - c[i - 30]) * 1000) / 1000, emaGap: Math.round(d * (e13 - e34) * 1000) / 1000 };
}
// The 0DTE option charts the pane arrows are read from, for a SPY close
function paneStrikes(close) {
  return { call: Math.floor(close) + 1, put: Math.ceil(close) - 1 };
}
function osi(day, cp, K, expiry, root = "SPY") {
  const d = expiry || day;
  return root + d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10) + cp + String(Math.round(K * 1000)).padStart(8, "0");
}

/**
 * computeMarks(day, spyBars, optBars) -> { marks, kills, rows, stalls }
 *  spyBars: Public SPY 1m bars (closed only), optBars: { OSI: Public bars } for the 0DTE pane strikes.
 *  marks: [{ ts, t, k:"A"|"D"|"P", src, side, s:"C"|"P", grade, px, tod, busy, tw, ag, kill, contract }]
 */
// opts.swing (Dec 16, SPY Robinhood): { steps } also returns SWING BREAK marks (k "S", src "swing") on the contract `steps` strikes
// toward the money from the 1-OTM one (2 = 1 in the money). Off by default, so every other caller gets exactly the marks it always did.
function computeMarks(day, spyBars, optBars, root = "SPY", opts = {}) { // root: the underlying ("SPY", or "QQQ" for the Public QQQ bot)
  const L = loadCore();
  const S = L.S;
  const toRes = (bars) => JSON.stringify({ regularMarket: { bars } });
  const parsed = L.parseBars(toRes(spyToCoreBars(spyBars)));
  if (!parsed) return { marks: [], kills: [], rows: [] };
  const R = L.compute(L.cleanPrints(parsed.filter((x) => !x.live && !x.fill)));
  S.spy = R;
  // build_day.js runs signals on R.slice(0,-1) because its last bar is the live one on the chart pages;
  // here every bar passed in is already closed, so the newest closed bar is included.
  S.sigs = L.signals(R);
  const byT = new Map(R.map((r) => [r.t, r]));
  const idx = new Map(R.map((r, i) => [r.t, i]));
  const atrPct = (t) => {
    const i = idx.get(t);
    if (i == null || i < 14) return 0;
    let s = 0;
    for (let k = i - 13; k <= i; k++) s += Math.max(R[k].h - R[k].l, Math.abs(R[k].h - R[k - 1].c), Math.abs(R[k].l - R[k - 1].c));
    return (100 * (s / 14)) / R[i].c;
  };
  const OB = {};
  for (const [sym, bars] of Object.entries(optBars || {})) {
    const p = L.parseBars(toRes(optToCoreBars(bars)));
    OB[sym] = (p || []).filter((x) => !x.live && !x.fill).sort((x, y) => x.t - y.t);
  }
  const marks = [];
  for (const s of S.sigs) {
    if (s.kind === "add") marks.push(["A", s, null]);
    if (s.kind === "stall") {
      const d = L.dotTrade(s);
      if (d) {
        let kill = 0;
        for (const a of S.sigs) if (a.kind === "kill" && a.side === s.side && a.t > s.t && a.t - s.t <= 600) kill = 1;
        marks.push(["D", d, null, kill]);
      }
    }
  }
  const a = L.vixArrows(R);
  for (const t of a.g) marks.push(["P", { t, side: "long" }, "SPY"]);
  for (const t of a.f) marks.push(["P", { t, side: "short" }, "SPY"]);
  for (const sym of Object.keys(OB)) {
    const cp = sym[sym.length - 9], K = +sym.slice(-8) / 1000;
    const rows = L.compute(L.cleanPrints(OB[sym]));
    for (const t of L.vixArrows(rows).g) {
      const r = byT.get(t);
      if (!r) continue;
      if ((cp === "C" ? Math.floor(r.c) + 1 : Math.ceil(r.c) - 1) !== K) continue;
      marks.push(["P", { t, side: cp === "C" ? "long" : "short" }, cp === "C" ? "call" : "put"]);
    }
  }
  const out = [];
  for (const [k, m0, src, kill] of marks) {
    const s = m0.px ? m0 : L.dotTrade(m0);
    if (!s) continue;
    const tod = L.etMin(s.t) - 570;
    if (tod > MAX_TOD || tod < 10) continue;
    const Lg = s.side === "long";
    const r0 = byT.get(s.t) || {};
    const d = Lg ? 1 : -1;
    out.push({
      ts: s.t, t: L.hmLabel(s.t), k, src, side: s.side, s: Lg ? "C" : "P", grade: s.grade || null, px: s.px, tod,
      busy: atrPct(s.t) >= 0.048 ? 1 : 0, tw: d * (r0.col || 0) > 0 ? 1 : 0, ag: d * (r0.ag || 0), kill: kill || 0,
      contract: contractFor(day, s.side, s.px, root),
      ...trendStrength(spyBars, s.t, d),
    });
  }
  // SWING BREAK (the Edge Stress Test's build/swing.js and vibe/swing.js, unchanged): one flush = SPY's fear (calls) or greed (puts)
  // at 95+ while the other side is at 25 or under; the mark is the first minute after that where the pinned side falls AND the
  // collapsed side rises in the same bar. Then it waits for a fresh flush. run15 = SPY's move against the trade over the 15 min before.
  if (opts.swing) {
    const steps = opts.swing.steps == null ? 2 : opts.swing.steps;
    for (const side of ["C", "P"]) {
      const Lg = side === "C", d = Lg ? 1 : -1;
      let armed = false;
      for (let i = 31; i < R.length && i < 330; i++) {
        const hi = Lg ? R[i].F : R[i].G, lo = Lg ? R[i].G : R[i].F, hp = Lg ? R[i - 1].F : R[i - 1].G, lp = Lg ? R[i - 1].G : R[i - 1].F;
        if (hi >= 95 && lo <= 25) armed = true;
        if (!armed || !(hi < hp && lo > lp)) continue;
        armed = false;
        const t = R[i].t, tod = L.etMin(t) - 570;
        if (tod > MAX_TOD || tod < 10) continue;
        const px = R[i].c, sd = Lg ? "long" : "short";
        out.push({
          ts: t, t: L.hmLabel(t), k: "S", src: "swing", side: sd, s: side, grade: null, px, tod,
          busy: atrPct(t) >= 0.048 ? 1 : 0, tw: d * (R[i].col || 0) > 0 ? 1 : 0, ag: d * (R[i].ag || 0), kill: 0,
          contract: shiftContract(contractFor(day, sd, px, root), steps),
          run15: +(d * (R[Math.max(0, i - 15)].c - px)).toFixed(3), spyMy: +(+hi).toFixed(1), spyOther: +(+lo).toFixed(1),
          ...trendStrength(spyBars, t, d),
        });
      }
    }
  }
  out.sort((x, y) => x.ts - y.ts); // stable, same order as build_day.js
  const kills = S.sigs.filter((x) => x.kind === "kill").map((x) => ({ ts: x.t, side: x.side }));
  // every white-dot ("stall") signal so far, for the chart pages' "first dots" reading (vibe trader)
  const stalls = S.sigs.filter((x) => x.kind === "stall").map((x) => ({ ts: x.t, side: x.side }));
  return { marks: out, kills, rows: R, stalls };
}

module.exports = { computeMarks, closedOnly, contractFor, shiftContract, trendStrength, paneStrikes, osi, barStart, coreT };
