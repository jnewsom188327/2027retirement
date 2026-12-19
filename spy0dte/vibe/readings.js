// Live readings at a mark, line for line from build/readings_reference.py.txt (how marks_itm.csv was built)
// and the Edge Stress Test's build/itm.js (mv30, eg and the reversal readings rv = mv15, ne5, st, vk), same rounding.
//
// SPY arrays are the day's regular-hours 1-minute bars indexed by minute after 9:30 (itm.js indexes B.spy by tod).
// Marks carry tw, ag, otw, kill, busy from the live mark code (marks.js, the same CORE as build_day.js).
//
// Readings that need the future are never used to trade:
//   pane_with      - a pane arrow up to 3 min AFTER the dot/arrow counts in the reference. Live it stays "pending" until
//                    the marks of minute tod+3 are in (the core waits for the next entry trigger once it turns true).
//   x_printed      - an x within 10 min after the dot: logged when known, never traded.
//   big_move_day   - uses SPY at 10:59: logged only.
//   not_stretched, pegged, ttm_*, other_curling - from the chart pages' "leans" text: not computed live (null).
//
// first_dots (the Clean VF Calls & Puts page's leans(), confirmed by the user Dec 1, 2026): this white dot is the 1st, 2nd or 3rd
// white-dot ("stall") signal on its side today, i.e. fewer than 3 earlier same-side stall signals before the dot's time.
// Blank (= false) before 9:50 (the page needs 20 one-minute SPY bars before the dot's own; the 9:49 dot on Nov 11 reads false there). Only white dots get it (arrows / pane arrows: null).

const r3 = (x) => +x.toFixed(3);
const r1 = (x) => +x.toFixed(1);

// SPY bars (Public shape, 9:30 on) -> arrays by minute index; a missing minute repeats the last bar's close
function spyArrays(spyBars, coreT) {
  const t0 = (b) => { const t = coreT(b); return (((t % 86400) + 86400) % 86400) / 60 - 570; };
  const O = [], H = [], L = [], C = [];
  let last = null;
  for (const b of spyBars) {
    const i = t0(b);
    if (i < 0 || i > 389) continue;
    while (C.length < i && last != null) { O.push(last); H.push(last); L.push(last); C.push(last); }
    if (C.length !== i) continue;
    O.push(+b.open); H.push(+b.high); L.push(+b.low); C.push(+b.close); last = +b.close;
  }
  return { O, H, L, C };
}

// itm.js: mv30 / eg (null before 10:01) and rv (null before 10:01)
function spyReadings(A, tod, d) {
  const { O, H, L: Lo, C } = A;
  let mv30 = null, eg = null, rv = null;
  if (tod >= 31 && tod < C.length) {
    let a = C[0], b = C[0];
    for (let k = 0; k <= tod; k++) { a += (C[k] - a) * (2 / 14); b += (C[k] - b) * (2 / 35); }
    mv30 = r3(d * (C[tod] - C[tod - 30])); eg = r3(d * (a - b));
    const i = tod;
    const ne5 = d === 1 ? Math.min(...Lo.slice(i - 4, i + 1)) <= Math.min(...Lo.slice(0, i - 4)) : Math.max(...H.slice(i - 4, i + 1)) >= Math.max(...H.slice(0, i - 4));
    const bod = (s, z) => { let t = 0; for (let j = s; j < z; j++) t += Math.abs(C[j] - O[j]); return t / (z - s); };
    rv = { mv15: r3(d * (C[i] - C[i - 15])), ne5: ne5 ? 1 : 0, st: r3(bod(i - 2, i + 1) / Math.max(0.001, bod(i - 12, i - 2))) };
    const sideAt = (j) => {
      const w = d === 1
        ? (k) => { const hc = Math.max(...C.slice(Math.max(0, k - 21), k + 1)); return ((hc - Lo[k]) / hc) * 100; }
        : (k) => { const lc = Math.min(...C.slice(Math.max(0, k - 21), k + 1)); return ((H[k] - lc) / lc) * 100; };
      let mx = 0;
      for (let k = Math.max(0, j - 49); k <= j; k++) mx = Math.max(mx, w(k));
      return (w(j) / (mx || 1e-9)) * 100;
    };
    let pk = 0;
    for (let j = i - 9; j <= i; j++) pk = Math.max(pk, sideAt(j));
    rv.vk = r1(pk);
  }
  return { mv30, eg, rv };
}

/**
 * readingsFor(m, A, dayMarks, stalls) -> { readings, pending, raw }   stalls: computeMarks().stalls (white-dot signals so far)
 *  m: { k, s, src, tod, tw, ag, otw, kill, busy, e }   dayMarks: every mark of the day seen so far (m included or not)
 */
function readingsFor(m, A, dayMarks, stalls = null) {
  const d = m.s === "C" ? 1 : -1, i = m.tod;
  const { mv30, eg, rv } = spyReadings(A, i, d);
  const C = A.C, O = A.O, H = A.H, L = A.L;
  const same = dayMarks.filter((o) => o !== m && o.s === m.s && o.k === "P");
  const prior = dayMarks.filter((o) => o !== m && o.s === m.s && o.k === m.k && (o.src || "") === (m.src || "") && o.tod < i);
  const near = dayMarks.filter((o) => o !== m && o.s === m.s && "AD".includes(o.k) && 0 <= i - o.tod && i - o.tod <= 5);
  const rev = m.tw !== 1 && !!rv && rv.mv15 <= -1.5 && rv.ne5 === 0 && rv.st < 0.8;
  const ex = i < C.length ? (d === 1 ? C[i] - Math.min(...L.slice(0, i + 1)) : Math.max(...H.slice(0, i + 1)) - C[i]) : null;
  const b = (x) => (x ? 1 : 0);
  const readings = {
    trend_your_way: b(m.tw === 1), shade_ok: b((m.ag == null ? -1 : m.ag) !== -1), shade_your_way: b(m.ag === 1),
    option_trend_your_way: b(m.otw === 1), busy: b(m.busy === 1), x_printed: b(m.kill === 1),
    strong_trend: b(mv30 != null && mv30 >= 0.3 && (eg || 0) >= 0.1), spy_30m_your_way: b((mv30 || 0) > 0),
    ran_hard: b(!!rv && rv.mv15 <= -1.5), stalled: b(!!rv && rv.ne5 === 0), shrinking: b(!!rv && rv.st < 0.8),
    fg80: b(((rv && rv.vk) || 0) >= 80), reversal: b(rev), vixfix_reversal: b(rev && ((rv && rv.vk) || 0) >= 80),
    under_3: m.e != null ? b(m.e < 3) : null, // the reference reads the 1-ITM price here; live logs the bought contract's
    first_of_kind: b(!prior.length),
    two_charts: b(m.k === "P" && same.some((o) => o.src !== m.src && 0 <= i - o.tod && i - o.tod <= 3)),
    pane_with: b(m.k !== "P" && same.some((o) => Math.abs(i - o.tod) <= 3)),
    dot_before: b(near.length > 0),
    near_extreme: ex == null ? null : b(ex <= 0.5), day_your_way: i < C.length ? b(d * (C[i] - O[0]) > 0) : null,
    big_move_day: C.length > 89 ? b(Math.abs(((C[89] - O[0]) / O[0]) * 100) >= 0.9) : null,
    first_dots: m.k !== "D" || !stalls ? null : i < 20 ? 0 : b(stalls.filter((x) => x.side === (m.s === "C" ? "long" : "short") && x.ts < m.ts).length < 3),
    not_stretched: null, pegged: null, ttm_deep_curl: null, ttm_fast: null, other_curling: null,
  };
  // pane_with can still turn true until the marks of minute tod+3 are in (core time tod+2, see core.js)
  const pending = m.k !== "P" && !readings.pane_with ? { pane_with: i + 2 } : {};
  return { readings, pending, raw: { mv30, eg, rv } };
}

module.exports = { spyArrays, spyReadings, readingsFor };
