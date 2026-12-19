// One trading day, minute by minute: live marks -> readings -> contract paths -> the decision core.
// vibebot.js runs this on Public's live bars; test_vibe_parity.js runs the SAME code on the saved bars (results/bars_*.json).
//
// Clock: after SPY bar B (minutes after 9:30) closes, every mark with tod <= B is known, and every contract bar up to B is in.
// A mark's path bar i is the contract's i-th traded bar after the mark, and counts as minute tod + i (the reference's clock),
// so after bar B the core can be stepped to minute B - 1 (see core.js).
const { computeMarks, coreT, osi } = require("../marks");
const CVF = require("../cleanvf");
const { loadCore } = require("../core");
const { spyArrays, readingsFor } = require("./readings");

const L = loadCore();
const keyOf = (m) => [m.ts, m.k, m.src || "", m.s].join("|");

class LiveDay {
  /**
   * @param o.day   "YYYY-MM-DD"
   * @param o.core  VibeCore (newDay already called)
   * @param o.onMark(vm, row)  called for every new mark with the core's match/skip row (for the mark log)
   * @param o.onAction(a)      called for every core action (enter / exit / skip)
   */
  // markPrice(vm): live only - the contract's quote when the mark is seen (the price to work orders from); null = first bar's open
  // historyBeforeFirstBar: the bot started (or restarted) mid-day: marks from before its first bar are read for the readings
  // (two_charts, pane_with, first_dots...) but never traded. Dec 1: a 11:32 restart caught up the morning and bought an old setup.
  // pickSym(m) (Dec 11, SPY Public bot): the contract to trade for a mark (e.g. near the money, or the deepest strike the account can
  // afford); null/undefined = the mark's own 1-OTM contract. Paths, entries and stops all follow the picked contract.
  constructor({ day, core, onMark = () => {}, onAction = () => {}, markPrice = null, historyBeforeFirstBar = false, root = "SPY", pickSym = null }) {
    this.pickSym = pickSym; this.root = root; this.day = day; this.core = core; this.onMark = onMark; this.onAction = onAction; this.markPrice = markPrice;
    this.historyBeforeFirstBar = historyBeforeFirstBar; this.tradeFrom = null;
    this.seen = new Map(); this.dayMarks = []; this.lastT = -2; this.A = null;
    // SWING BREAK (Dec 16): on only when the rulebook has a setup on that mark that isn't switched off. Its strike comes from the
    // setup ("i1" = 1 in the money, "atm" = near the money, "o1" = the usual 1 OTM); the bot's own strike pick never moves it.
    const sw = (core.rb.setups || []).filter((s) => s.trigger && s.trigger.mark === "swing break" && !(core.disabled || {})[s.id]);
    const STEP = { o1: 0, atm: 1, i1: 2, i2: 3 };
    this.swing = sw.length ? { steps: STEP[sw[0].strike] == null ? 2 : STEP[sw[0].strike] } : null;
  }

  // the contracts whose bars the next minute needs: the pane strikes (from the last close) + every watched / held contract
  needSyms() {
    const out = new Set();
    for (const w of this.core.watches) if (w.state === "watching") out.add(w.m.sym);
    for (const p of this.core.open || (this.core.pos ? [this.core.pos] : [])) out.add(p.m.sym);
    return [...out];
  }

  /**
   * After SPY bar B closed.
   * @param spyBars  today's closed SPY 1-min bars (Public shape)
   * @param paneOpt  { OSI: closed Public bars } for the pane strikes of the last close (call floor+1, put ceil-1)
   * @param optBars  (sym) => closed Public bars of that contract (today), or null if not fetched
   */
  onBar(B, spyBars, paneOpt, optBars) {
    const A = (this.A = spyArrays(spyBars, coreT));
    if (this.tradeFrom == null) this.tradeFrom = this.historyBeforeFirstBar ? B : -Infinity;
    const { marks, stalls, kills } = computeMarks(this.day, spyBars, paneOpt, this.root, { swing: this.swing });
    this.kills = kills || []; // x prints so far (the degen dry run's "out on x")
    const fresh = [];
    for (const m of marks) {
      const k = keyOf(m);
      if (this.seen.has(k)) continue;
      const vm = {
        id: `${this.day}|${m.t}|${m.k}|${m.src || ""}|${m.s}`, d: this.day, t: m.t, ts: m.ts, tod: m.tod, k: m.k, s: m.s, src: m.src || "",
        tw: m.tw, ag: m.ag, kill: m.kill, busy: m.busy, px: m.px, sym: (m.k !== "S" && this.pickSym && this.pickSym(m)) || m.contract.sym, seenAt: B,
        run15: m.run15,
        P: { h: [], l: [], c: [], final: false }, e: null,
      };
      vm.otw = this.optTrend(optBars(vm.sym) || paneOpt[vm.sym], m.ts);
      const q = this.markPrice ? this.markPrice(vm) : null;
      if (q > 0) { vm.e = +q.toFixed(2); vm.P.eLive = true; }
      this.seen.set(k, vm); this.dayMarks.push(vm); fresh.push(vm);
    }
    // readings for the new marks (all of this minute's marks are in the day list first, so same-minute marks see each other)
    for (const vm of fresh) { const r = readingsFor(vm, A, this.dayMarks, stalls); vm.readings = r.readings; vm.pending = r.pending; vm.raw = r.raw; }
    // swing_run (Dec 16): the Swing Break rule's flush size, SPY ran $1.00-3.50 against the trade in the 15 min before the mark
    for (const vm of fresh) if (vm.k === "S") { vm.readings.swing_run = vm.run15 >= 1 && vm.run15 < 3.5 ? 1 : 0; vm.pending = {}; }
    // Dec 15: cvf_ok live (no chart - SPY, the 1-OTM call, the 1-OTM put - has Clean VF running against), as review.js scores it
    if (this.needCvf == null) this.needCvf = this.core.rb.setups.some((s) => (s.require || []).includes("cvf_ok"));
    if (this.needCvf) for (const vm of fresh) vm.readings.cvf_ok = this.cvfOk(vm, spyBars, paneOpt, optBars);
    // pane_with on earlier dots/arrows can still turn true from a new pane arrow (within 3 min)
    if (fresh.some((x) => x.k === "P"))
      for (const vm of this.dayMarks) if (vm.k !== "P" && vm.pending && vm.pending.pane_with != null && !vm.readings.pane_with)
        vm.readings.pane_with = this.dayMarks.some((o) => o.k === "P" && o.s === vm.s && Math.abs(vm.tod - o.tod) <= 3) ? 1 : 0;
    // paths of the new marks and of every contract the core still needs
    const need = new Set(this.needSyms());
    for (const vm of fresh) this.path(vm, optBars(vm.sym) || paneOpt[vm.sym]);
    for (const vm of this.dayMarks) if (!fresh.includes(vm) && need.has(vm.sym) && this.live(vm)) this.path(vm, optBars(vm.sym));
    for (const vm of fresh.sort((a, b) => a.ts - b.ts)) {
      if (vm.tod < this.tradeFrom) { this.core.marks.push(vm); this.onMark(vm, { matched: [], skip: "before the bot started (history only, not traded)", why: {} }); continue; }
      this.onMark(vm, this.core.addMark(vm));
    }
    // step the core through every minute up to B-1
    const acts = [];
    for (let T = Math.max(this.lastT + 1, -1); T <= B - 1; T++) for (const a of this.core.step(T)) { acts.push(a); this.onAction(a, T); }
    this.lastT = Math.max(this.lastT, B - 1);
    return { fresh, acts };
  }

  cvfOk(vm, spyBars, paneOpt, optBars) {
    try {
      const tod = (b) => (((coreT(b) % 86400) + 86400) % 86400) / 60 - 570;
      const rth = spyBars.filter((b) => tod(b) >= 0);
      const O = rth.map((b) => +b.open), H = rth.map((b) => +b.high), Lo = rth.map((b) => +b.low), C = rth.map((b) => +b.close);
      const px = C[vm.tod]; if (px == null) return 0;
      const Lg = vm.s === "C", n = C.length;
      const of = (sym) => { const b = optBars(sym) || paneOpt[sym]; if (!b) return null; const rows = b.filter((x) => +x.volume > 0).map((x) => [tod(x), +x.open, +x.high, +x.low, +x.close]); const d = rows.length ? CVF.dense(rows, n) : null; return d ? CVF.cvf(d.O, d.H, d.L, d.C) : null; };
      const s = CVF.view(CVF.cvf(O, H, Lo, C), vm.tod, Lg); if (!s) return 0;
      const my = CVF.view(of(osi(this.day, Lg ? "C" : "P", Lg ? Math.floor(px) + 1 : Math.ceil(px) - 1, null, this.root)), vm.tod, true);
      const ot = CVF.view(of(osi(this.day, Lg ? "P" : "C", Lg ? Math.ceil(px) - 1 : Math.floor(px) + 1, null, this.root)), vm.tod, false);
      return s.against || (my && my.against) || (ot && ot.against) ? 0 : 1;
    } catch { return 0; }
  }

  live(vm) { return this.core.watches.some((w) => w.m === vm && w.state === "watching") || (this.core.open || (this.core.pos ? [this.core.pos] : [])).some((p) => p.m === vm); }

  // the contract's bars after the mark (traded minutes only, like build_day.js), in permille vs the first one's open
  path(vm, bars) {
    if (!bars) return;
    const after = bars.filter((b) => +b.volume > 0 && coreT(b) > vm.ts).sort((a, b) => coreT(a) - coreT(b));
    if (!after.length) { vm.P.t = []; return; }
    if (vm.e == null) vm.e = +(+after[0].open).toFixed(2);
    vm.eBar = +(+after[0].open).toFixed(2);
    const e = vm.P.eLive ? vm.e : +after[0].open, q = (x) => Math.round((x / e - 1) * 1000);
    vm.P.h = after.map((b) => q(+b.high)); vm.P.l = after.map((b) => q(+b.low)); vm.P.c = after.map((b) => q(+b.close));
    vm.P.t = after.map(coreT);
  }

  // the option chart's trend color at the mark (build_day.js optCol): 1 if your way
  optTrend(bars, ts) {
    if (!bars || !bars.length) return null;
    const p = L.parseBars(JSON.stringify({ regularMarket: { bars: bars.filter((b) => +b.volume > 0).map((b) => ({ ...b, volume: "1", open: String(b.open), high: String(b.high), low: String(b.low), close: String(b.close) })) } }));
    const rows = L.compute(L.cleanPrints((p || []).filter((x) => !x.live && !x.fill)));
    const r = rows.find((x) => x.t === ts);
    return r ? (r.col > 0 ? 1 : 0) : 0;
  }
}

module.exports = { LiveDay, keyOf };
