// Vibe trader decision core: setup matching, entry timing, exits, day rules and sizing.
// Pure and deterministic. The parity test (test_vibe_parity.js) and the live bot (vibebot.js) both run THIS code.
// It reproduces build/rulebook_check.js (the reference backtest) exactly when fed the same marks and readings.
//
// Time: everything is in "tod" minutes after 9:30 ET. A mark at tod T has a contract path of 1-minute bars that starts
// with the first bar AFTER the mark (index 0); bar i counts as minute T + i, the same clock the reference uses.
// Prices on the path are permille vs the mark price e (h/l/c arrays), like marks.json.
//
// Modes:
//   sim  - entries and exits are judged on the bars, exactly like the reference (parity test, and DRY RUN live)
//   live - the runner places real orders: the core says when, the runner reports fills back (confirmEntry / exitFilled)
const fs = require("fs");
const path = require("path");

const RULEBOOK = path.join(__dirname, "rulebook.json");
function loadRulebook(file = RULEBOOK) { return JSON.parse(fs.readFileSync(file, "utf8")); }

const hm2tod = (hm) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m - 570; };
const KIND = { D: "white dot", A: "arrow", P: "pane arrow", S: "swing break" }; // S: Dec 16, Swing Break (marks.js opts.swing)

// trigger: mark kind, side and (pane arrows) chart
function triggerOk(m, t) {
  return KIND[m.k] === t.mark && (m.s === "C" ? "call" : "put") === t.side && (!t.chart || m.src === t.chart);
}
const yes = (m, a) => !!(m.readings && (m.readings[a] === 1 || m.readings[a] === true || m.readings[a] === "1"));

// ---- entries (reference: E{} in rulebook_check.js), judged only on the bars available so far ----
// returns { i, p } (entry bar and price in permille vs the mark), "wait" (could still fire) or null (window over, no entry)
// from = the first bar index a trigger may use (a watch whose readings were still pending skips earlier triggers)
const ENTRY = {
  at_mark: (P, from = 0) => (from > 0 ? null : P.n >= 1 || P.eLive ? { i: 0, p: 0 } : "wait"),
  bid_under: (P, from = 0) => { for (let i = from; i <= 5; i++) { if (i >= P.n) return P.done ? null : "wait"; if (P.l[i] <= -50) return { i, p: -50 }; } return null; },
  first_green_close: (P, from = 0) => { for (let i = Math.max(1, from); i <= 10; i++) { if (i >= P.n) return P.done ? null : "wait"; if (P.c[i] > P.c[i - 1]) return { i, p: P.c[i] }; } return null; },
  dip_then_green: (P, from = 0) => { let dip = false; for (let i = 0; i <= 15; i++) { if (i >= P.n) return P.done ? null : "wait"; if (P.l[i] <= -50) dip = true; if (dip && i > 0 && i >= from && P.c[i] > P.c[i - 1]) return { i, p: P.c[i] }; } return null; },
};

class VibeCore {
  /**
   * @param o.rb        rulebook object
   * @param o.state     { balance } persisted; the core keeps day fields on it
   * @param o.mode      "sim" | "live"
   * @param o.log       (event, data) => void
   * @param o.disabled  { setup_id: why } setups switched off (e.g. no leans reading live)
   * @param o.maxContracts cap per trade (Infinity in the parity test)
   * @param o.exact     true = book P&L with the reference's formula (parity); false = real fills
   * @param o.maxOpen   trades open at once (1 = the reference's one-at-a-time; 2 = a second setup may trade while one is open)
   */
  constructor({ rb, state, mode = "sim", log = () => {}, disabled = {}, maxContracts = Infinity, exact = true, maxOpen = 1 }) {
    this.rb = rb; this.st = state; this.mode = mode; this.log = log; this.disabled = disabled; this.maxContracts = maxContracts; this.exact = exact;
    this.maxOpen = Math.max(1, Math.floor(maxOpen) || 1);
    // open trades. this.pos points at the one being handled (walkPos / exit / booked); between calls it is the first open trade (or null)
    this.open = []; this.closedBusy = [];
    this.prio = (id) => rb.priority.indexOf(id);
    this.setupById = Object.fromEntries(rb.setups.map((s) => [s.id, s]));
    this.watches = []; this.pos = null; this.marks = [];
  }

  // resume = a restart later the same day: keep the day's losses, sit-outs, gain lock and start balance (only the stop reason clears)
  newDay(day, { resume = false } = {}) {
    const st = this.st;
    this.open = []; this.closedBusy = [];
    if (resume && st.day === day) { st.busy = -1; st.halt = null; st.lost = st.lost || []; st.losses = st.losses || 0; this.watches = []; this.pos = null; this.marks = []; return; }
    st.day = day; st.dayStart = st.balance; st.dayPeak = 0; st.losses = 0; st.lost = []; st.locked = false; st.busy = -1; st.halt = null;
    this.watches = []; this.pos = null; this.marks = [];
  }

  dayStopReason(setupId) {
    const st = this.st, dr = this.rb.day_rules;
    if (st.halt) return "day stopped: " + st.halt;
    if (st.locked) return "day stopped: gave back a third of the day's gain";
    if (st.losses >= dr.stop_after_losses) return `day stopped: ${st.losses} losses`;
    if (dr.stop_setup_after_its_first_loss && st.lost.includes(setupId)) return `${setupId} lost once today`;
    return null;
  }

  // A new mark. m = { id, d, t, tod, k, s, src, e, P:{h,l,c,n,done}, readings, sym }
  // Returns the log row: matched setups (watches) or why nothing matched.
  addMark(m) {
    this.marks.push(m);
    const row = { matched: [], skip: null, why: {} };
    for (const s of this.rb.setups) {
      if (!triggerOk(m, s.trigger)) continue;
      if (this.disabled[s.id]) { row.why[s.id] = "disabled: " + this.disabled[s.id]; continue; }
      const miss = s.require.filter((a) => !yes(m, a));
      // a reading that can still turn true (pane_with: a pane arrow up to 3 min after the mark) keeps the watch open until its deadline
      const pend = miss.filter((a) => m.pending && m.pending[a] != null);
      if (miss.length > pend.length) { row.why[s.id] = "missing " + miss.join("+"); continue; }
      const veto = s.veto.filter((a) => yes(m, a));
      if (veto.length) { row.why[s.id] = "veto " + veto.join("+"); continue; }
      const w = { m, s, id: m.id + "|" + s.id, pr: this.prio(s.id), en: undefined, state: "watching", need: pend, from: 0 };
      this.watches.push(w); row.matched.push(s.id);
    }
    if (!row.matched.length) row.skip = Object.keys(row.why).length ? "no setup (" + Object.entries(row.why).map(([k, v]) => `${k}: ${v}`).join("; ") + ")" : "no setup";
    return row;
  }

  // Advance to minute T (tod). Every bar with minute <= T on every path is final.
  // Returns actions for the runner: { type: "enter", w, q, px, i } | { type: "exit", why, j, px } | { type: "skip", w, why }
  step(T) {
    const out = [];
    // 1) the open trade: walk its bars up to T (an exit at minute X makes the account free from X+1)
    for (const p of this.open.slice()) { this.pos = p; this.walkPos(T, out); }
    this.sync();
    // 2) entries: resolve every watch whose entry bar is <= T, then take them in (minute, priority) order
    const ready = [];
    for (const w of this.watches) {
      if (w.state !== "watching") continue;
      if (w.need.length) {
        w.need = w.need.filter((a) => !yes(w.m, a));
        const late = w.need.filter((a) => T >= w.m.pending[a]);
        if (late.length) { w.state = "done"; out.push({ type: "skip", w, why: "missing " + late.join("+") }); continue; }
      }
      const P = view(w.m.P, T - w.m.tod);
      if (this.mode === "live" && w.s.entry.type === "bid_under") { // a resting limit works it (vibebot.js); it only expires here
        if (P.n > 6 || (P.done && P.n <= 6 && !w.restId)) { w.state = "done"; out.push({ type: "skip", w, why: "not filled in 5 minutes" }); }
        continue;
      }
      const en = ENTRY[w.s.entry.type](P, w.from);
      if (en === "wait") continue;
      if (en === null) { w.state = "done"; out.push({ type: "skip", w, why: w.from ? "entry came before the readings were in; no later entry" : "not filled (entry never came)" }); continue; }
      const start = w.m.tod + en.i;
      if (start > T && !(P.eLive && w.s.entry.type === "at_mark")) continue; // live at-the-mark buys as soon as the mark is seen
      if (w.need.length) { w.from = en.i + 1; continue; } // readings not in yet: wait for the next trigger
      w.en = en; w.start = start; w.state = "ready"; ready.push(w);
    }
    ready.sort((a, b) => a.start - b.start || a.pr - b.pr);
    for (const w of ready) {
      w.state = "done";
      const why = this.entrySkip(w);
      if (why) { out.push({ type: "skip", w, why }); continue; }
      const px = w.m.e * (1 + w.en.p / 1000) + 0.01;
      const size = w.s.size.base === "full" ? 1 : 0.5;
      let q = Math.floor((this.st.balance * this.rb.account.size_pct_of_account * size) / (px * 100));
      if (q > this.maxContracts) q = this.maxContracts;
      if (w.s.size && w.s.size.max_contracts && q > w.s.size.max_contracts) q = w.s.size.max_contracts; // Dec 15: new setups trade 1 contract until proven
      const free = this.st.balance - this.open.reduce((a, o) => a + o.q * 100 * o.px, 0); // cash not already in an open trade
      if (q * px * 100 > free) q = Math.floor(free / (px * 100));
      if (q < 1) { out.push({ type: "skip", w, why: `too small (balance $${Math.round(this.st.balance)}, contract $${(px * 100).toFixed(0)})` }); continue; }
      const p = { w, m: w.m, s: w.s, i: w.en.i, start: w.start, q, px, fillPx: px, pending: this.mode === "live" };
      this.open.push(p); this.pos = p;
      out.push({ type: "enter", w, q, px, i: w.en.i, p });
      if (this.mode === "sim") this.walkPos(T, out); // bars after the entry bar that are already in
      this.sync(); // with maxOpen trades open, the other ready watches at this minute are blocked (entrySkip)
    }
    return out;
  }

  // live resting bid: may one be placed for this watch now (minute T)?
  restSkip(w, T) { return this.entrySkip({ ...w, start: Math.max(T, w.m.tod) }); }
  activeRests() { return this.watches.filter((w) => w.state === "watching" && w.s.entry.type === "bid_under" && !w.need.length); }
  // live: a resting bid filled at bar index i of its mark's path
  takeLive(w, fillPx, qty, i) {
    w.state = "done";
    // TWINS (Dec 11): one signal often prints on two charts in the same minute (SPY pane + call pane, same contract), which makes
    // two watches for a setup with no chart filter. The sim takes one ("same contract already open"); live, the twin's resting bid
    // went in again after the first trade closed (SPY Public 11:47 -> re-bid at 11:54). Close the twins when one fills.
    w.twins = this.watches.filter((o) => o !== w && o.state === "watching" && o.s.id === w.s.id && o.m.sym === w.m.sym && o.m.tod === w.m.tod);
    for (const o of w.twins) o.state = "done";
    this.markTraded(w.m);
    const p = { w, m: w.m, s: w.s, i, start: w.m.tod + i, q: qty, px: fillPx, fillPx, pending: false };
    this.open.push(p); this.sync();
    return p;
  }
  markTraded(m) { (this.traded || (this.traded = new Set())).add(m.sym + "|" + m.tod); }
  sync() { this.pos = this.open[0] || null; }
  slotsFull() { return this.open.length >= this.maxOpen; }

  entrySkip(w) {
    const st = this.st, t0 = w.start;
    if (t0 < hm2tod(w.s.window[0]) || t0 >= hm2tod(w.s.window[1]) || t0 < 15) return "outside the entry window";
    // a trade counts as open from its entry minute through its exit minute (an exit at minute X frees the slot from X+1)
    if (this.open.length + this.closedBusy.filter((b) => t0 < b).length >= this.maxOpen) return this.maxOpen === 1 ? "trade open (one at a time)" : `${this.maxOpen} trades open`;
    if (this.open.some((o) => o.m.sym === w.m.sym)) return "same contract already open";
    // ONE TRADE PER SIGNAL (Dec 15, user: "Fix it"): live, once a signal's contract was bought, no other setup buys it again off that
    // same signal. Dec 15 11:16 SPY: dot_put_runfg won on the 11:12 dot's 695P at $1.64, then dot_put_shrink_day bought it again off
    // the same dot at $1.92 (+17% higher) and stopped for -$100. Dec 1-15 repeats: 4, three small wins (+$48) and that -$100.
    // Live only: the sim / parity test keep the reference backtest's behavior.
    if (this.mode === "live" && this.traded && this.traded.has(w.m.sym + "|" + w.m.tod)) return "this signal's contract was already traded";
    return this.dayStopReason(w.s.id);
  }

  // live: the runner reports the real fill (or that the entry failed)
  // (p: which trade; default the pending one / the first open one, as with one trade at a time)
  // fillI (Dec 3 fix): bar index of the minute the order really filled. A mark seen late (11:30 SPY arrow reached the bot 15 min
  // late) fills well after the rule's entry bar; the bar stop must only look at bars after the real fill, not the bars before it
  // (on Dec 3 it sold 6 s after the fill on an 11:33 bar low, at +7.1% instead of the +10% sell). The 60-bar limit counts from the fill too.
  confirmEntry(fillPx, qty, p = this.open.find((o) => o.pending) || this.pos, fillI = null) {
    if (!p) return; p.fillPx = fillPx; p.px = fillPx; p.q = qty; p.pending = false; this.markTraded(p.m);
    if (fillI != null && fillI > p.i) { p.iFill = fillI; p.j = Math.max(p.j ?? p.i, fillI); }
  }
  entryFailed(why, p = this.open.find((o) => o.pending) || this.pos) { if (!p) return; this.open = this.open.filter((o) => o !== p); this.sync(); this.log("entry_failed", { setup: p.s.id, mark: p.m.t, why }); }

  // exits, exactly like ex() in the reference: from the bar after the entry, stop first, then the +10% take-profit; 60 bars max
  walkPos(T, out) {
    const p = this.pos; if (!p || p.pending || p.exiting) return;
    const x = p.s.exit, sl = x.stop_pct / 100, tp = x.trim.at_pct / 100, m = p.m, base = this.exact ? p.px : p.fillPx;
    const hold = x.hold_min || 60; // minutes a trade may stay open (Dec 11: the SPY Public bot's ratchet holds up to 120)
    const P = view(m.P, T - m.tod), end = Math.min(P.done ? P.n : Infinity, (p.iFill ?? p.i) + hold + 1);
    const L = (j) => (m.e * (1 + P.l[j] / 1000)) / base - 1, H = (j) => (m.e * (1 + P.h[j] / 1000)) / base - 1, C = (j) => (m.e * (1 + P.c[j] / 1000)) / base - 1;
    for (let j = (p.j == null ? p.i : p.j) + 1; j < Math.min(end, P.n); j++) {
      p.j = j;
      if (x.ratchet && this.mode === "sim" && (!x.ratchet.runner_only || p.q >= 2)) { // RATCHET (Dec 11): -stop until +arm, then lock arm-5 and step 5 behind each new 5% high
        // be_pct (Dec 16 close): break-even floor once the trade has been +be_pct, before the ratchet arms
        const R = x.ratchet, lock = p.rArmed ? (R.step_pct * Math.floor((p.rBest * 100) / R.step_pct) - R.step_pct) / 100 : p.rBe ? 0 : -sl;
        if (L(j) <= lock) return this.exit(out, j, p.rArmed ? lock : p.rBe ? -0.01 / base : -sl - 0.01 / base, p.rArmed ? `ratchet +${Math.round(lock * 100)}%` : p.rBe ? "floor 0%" : `stop -${x.stop_pct}%`);
        if (R.take_all_pct && !R.fast_min && !(R.split_at_q && p.q >= R.split_at_q) && H(j) >= R.take_all_pct / 100) return this.exit(out, j, R.take_all_pct / 100, `+${R.take_all_pct}%`); // resting take-profit
        if (p.rTake && H(j) >= R.take_all_pct / 100) return this.exit(out, j, R.take_all_pct / 100, `+${R.take_all_pct}% (slow)`);
        p.rBest = Math.max(p.rBest || 0, H(j));
        if (R.be_pct && !p.rBe && p.rBest * 100 >= R.be_pct) { p.rBe = true; // speed rule: +be_pct after fast_min minutes = sell all at +take_all_pct
          if (R.fast_min && R.take_all_pct && j - (p.iFill ?? p.i) > R.fast_min) { p.rTake = true; if (H(j) >= R.take_all_pct / 100) return this.exit(out, j, R.take_all_pct / 100, `+${R.take_all_pct}% (slow)`); } }
        if (!p.rArmed && p.rBest * 100 >= R.arm_pct) p.rArmed = true;
        if (!p.rArmed && !p.rBe && R.cut_min && j - (p.iFill ?? p.i) >= R.cut_min) return this.exit(out, j, C(j), `${R.cut_min} min, never +${R.be_pct || R.arm_pct}%`);
        if (j === end - 1) return this.exit(out, j, C(j), `${hold} min`);
        continue;
      }
      if (L(j) <= -sl) return this.exit(out, j, -sl - 0.01 / base, `stop -${x.stop_pct}%`);
      if (H(j) >= tp) {
        if (this.mode === "live") { p.tpSeen = j; continue; } // the resting sell fills it (the runner reports it)
        return this.exit(out, j, tp, `+${x.trim.at_pct}%`);
      }
      if (j === end - 1) return this.exit(out, j, C(j), `${hold} min`);
    }
    // the path ended at or before the entry bar (reference: the loop never runs, out at that close)
    if (P.done && this.pos === p && p.i >= end - 1) return this.exit(out, end - 1, C(end - 1), "end of the price path");
  }

  exit(out, j, v, why) {
    const p = this.pos;
    // SPLIT + RATCHET (Dec 15): with 2+ contracts half (rounded up) sold at +10% when the ratchet armed (the bar high reached it);
    // the rest rode the ratchet to v. Booked as the blend of the two.
    const x = p.s.exit;
    if (this.mode === "sim" && x.ratchet && !x.ratchet.no_split && p.q >= 2 && p.rArmed) { const h = Math.ceil(p.q / 2), tp = x.trim.at_pct / 100; v = (h * tp + (p.q - h) * v) / p.q; why = `+${x.trim.at_pct}% half, runner ${why}`; }
    p.exitJ = j; p.v = v; p.why = why; p.exiting = this.mode === "live";
    out.push({ type: "exit", why, j, v, px: +(p.fillPx * (1 + v)).toFixed(2), p });
    if (this.mode === "sim") this.booked(v);
  }

  // book a closed trade (sim: the reference's formula; live: the runner passes the real exit)
  booked(v, realPnl) {
    const p = this.pos, st = this.st, dr = this.rb.day_rules;
    const pnl = realPnl != null ? realPnl : p.q * 100 * p.px * v;
    st.balance += pnl;
    const busy = p.m.tod + (p.exitJ != null ? p.exitJ : p.j || p.i) + 1;
    st.busy = Math.max(st.busy == null ? -1 : st.busy, busy); this.closedBusy.push(busy);
    const t = { id: p.m.id, day: st.day, t: p.m.t, setup: p.s.id, sym: p.m.sym, q: p.q, px: +p.px.toFixed(2), fill: +p.fillPx.toFixed(2), v, ret: +(v * 100).toFixed(1), pnl: +pnl.toFixed(2), eq: +st.balance.toFixed(2), why: p.why, mins: (p.exitJ != null ? p.exitJ : p.i) - p.i, start: p.start, stop: st.busy - 1 };
    this.open = this.open.filter((o) => o !== p); this.sync();
    if (v < 0) { st.losses++; st.lost.push(p.s.id); }
    const g = st.balance / st.dayStart - 1; st.dayPeak = Math.max(st.dayPeak, g);
    const lg = dr.lock_gains;
    if (lg && st.dayPeak >= lg.after_day_gain_pct / 100 && g <= st.dayPeak * (1 - lg.stop_if_gives_back_share)) st.locked = true;
    this.log("trade", t);
    return t;
  }

  // live: the runner says the position is closed at a real price
  exitFilled(exitPx, why, j, p = this.pos) {
    if (!p) return null; this.pos = p;
    if (j != null) p.exitJ = Math.max(j, p.i); p.why = why;
    const v = exitPx / p.fillPx - 1;
    return this.booked(v, p.q * 100 * (exitPx - p.fillPx));
  }
}

// The bars of a path that count by minute T: indexes 0..k (k = T - mark tod), and whether the path is complete there
function view(P, k) {
  // P.cap (replay only): how many of the path's bars have closed in real time by then
  const n = Math.max(0, Math.min(P.h.length, k + 1, P.cap == null ? Infinity : P.cap));
  return { h: P.h, l: P.l, c: P.c, n, done: !!P.final && n === P.h.length, eLive: !!P.eLive };
}

// One setup on one mark, on its own (no account, no other trades, no day rules): the same entry and exits as the core.
// m.P must be the whole path (final). Returns null if the setup never entered, else { i, start, v, j, why }.
function standalone(m, s) {
  const P = view(m.P, 1e9), en = ENTRY[s.entry.type](P, 0);
  if (!en || en === "wait") return null;
  const start = m.tod + en.i;
  if (start < hm2tod(s.window[0]) || start >= hm2tod(s.window[1]) || start < 15) return null;
  const px = m.e * (1 + en.p / 1000) + 0.01, sl = s.exit.stop_pct / 100, tp = s.exit.trim.at_pct / 100;
  const end = Math.min(P.n, en.i + 61), R = (a, j) => (m.e * (1 + a[j] / 1000)) / px - 1;
  for (let j = en.i + 1; j < end; j++) {
    if (R(P.l, j) <= -sl) return { i: en.i, start, v: -sl - 0.01 / px, j, why: "stop", px };
    if (R(P.h, j) >= tp) return { i: en.i, start, v: tp, j, why: "+10%", px };
  }
  const j = end - 1;
  return { i: en.i, start, v: R(P.c, j), j, why: "60 min", px };
}

module.exports = { VibeCore, loadRulebook, ENTRY, triggerOk, hm2tod, view, standalone, yes };
