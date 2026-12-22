// Comprehensive zero-network mock test suite for spy0dte/pb2
// Run: node spy0dte/pb2/test_pb2_mock.js
const assert = require("assert");
const { loadConfig, taperAllocPct, effectiveAllocPct } = require("./config");
const {
  emaSeries,
  vwapSeries,
  getDriveState,
  passesSmartFilter,
  passesVix1dPutFilter,
  passesOptionEma9ChaseFilter,
  passesPrunedRulebook,
  evaluateReversalFilters,
} = require("./filters");
const {
  computeSpyIndicators,
  isStrongTrend,
  detectPauseGoFlagAtBar,
  scanPauseGoFlags,
} = require("./flag");
const { createExitState, currentStopPct, stepExit, computeConviction, fluidGiveback } = require("./exits");
const { computeChange15m, fetchVixSnapshot } = require("./vix_feed");
const { PB2Engine, buildOsiSymbol, strikeForMode, roundOptionTick, validQuote, isNyseHoliday, bidCancelCloseBelowMark3pctEnabled, quoteArmPrice } = require("./bot");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

// Helper: build synthetic SPY 1-min bars for a clean bullish or bearish Pause-and-Go flag
function makeFlagBars(side = "call", { deepRetrace = false, widePause = false } = {}) {
  const bars = [];
  let px = 600.0;
  // Bars 0..14: calm base around 600
  for (let i = 0; i < 15; i++) {
    bars.push({ open: px, high: px + 0.08, low: px - 0.08, close: px, volume: 1000 });
  }
  if (side === "call") {
    // Bars 15..29 (15 bars impulse up): 600.00 -> 603.00 (+$3.00, avg range ~0.35)
    for (let i = 0; i < 15; i++) {
      const o = 600.0 + i * 0.20;
      const c = o + 0.20;
      bars.push({ open: o, high: c + 0.10, low: o - 0.05, close: c, volume: 1500 });
    }
    // Bars 30..35 (6 bars tight pause near 602.75..602.95)
    for (let i = 0; i < 6; i++) {
      const base = deepRetrace ? 601.40 : 602.80;
      const span = widePause ? 0.55 : 0.08;
      bars.push({
        open: base,
        high: base + span,
        low: base - span,
        close: base + 0.02,
        volume: 800,
      });
    }
    // Bar 36: green breakout bar above pause high (602.88)
    bars.push({ open: 602.85, high: 603.30, low: 602.82, close: 603.25, volume: 2000 });
  } else {
    // Bars 15..29 (15 bars impulse down): 600.00 -> 597.00 (-$3.00)
    for (let i = 0; i < 15; i++) {
      const o = 600.0 - i * 0.20;
      const c = o - 0.20;
      bars.push({ open: o, high: o + 0.05, low: c - 0.10, close: c, volume: 1500 });
    }
    // Bars 30..35 (6 bars tight pause near 597.20)
    for (let i = 0; i < 6; i++) {
      const base = deepRetrace ? 598.60 : 597.20;
      const span = widePause ? 0.55 : 0.08;
      bars.push({
        open: base,
        high: base + span,
        low: base - span,
        close: base - 0.02,
        volume: 800,
      });
    }
    // Bar 36: red breakdown bar below pause low (597.12)
    bars.push({ open: 597.15, high: 597.18, low: 596.70, close: 596.75, volume: 2000 });
  }
  return bars;
}

class MockBroker {
  constructor() {
    this.placed = [];
    this.cancelled = [];
    this.orderStatus = {};
    this.bids = {};
    this.positions = [];
    this.openOrders = [];
    this.seq = 1;
    this.autoFillSells = true;
  }
  async place(o) {
    const id = `MOCK-ORD-${this.seq++}`;
    this.placed.push({ id, ...o });
    if (this.autoFillSells && o.side === "SELL") {
      this.orderStatus[id] = { status: "FILLED", filledQuantity: String(o.qty), averagePrice: String(o.limit) };
    } else {
      this.orderStatus[id] = { status: "NEW", filledQuantity: "0", averagePrice: "0" };
    }
    return id;
  }
  async order(id) {
    return this.orderStatus[id] || { status: "NEW", filledQuantity: "0", averagePrice: "0" };
  }
  async cancel(id) {
    this.cancelled.push(id);
    const prev = this.orderStatus[id] || { status: "NEW", filledQuantity: "0", averagePrice: "0" };
    if (prev.status === "FILLED" || Number(prev.filledQuantity) > 0) return prev;
    this.orderStatus[id] = { status: "CANCELLED", filledQuantity: prev.filledQuantity || "0", averagePrice: prev.averagePrice || "0" };
    return this.orderStatus[id];
  }
  async optionBid(sym) {
    return this.bids[sym] || { bid: 2.0, ask: 2.05 };
  }
  async openOptionPositions() {
    return this.positions;
  }
  async openOptionOrders() {
    return this.openOrders;
  }
}

async function runAll() {
  console.log("Running PB2 Public Bot Mock Test Suite...");

  // 1. Config safety defaults
  await test("config defaults to DRY-RUN (LIVE=false) and kill switch overrides LIVE", () => {
    const def = loadConfig({});
    assert.strictEqual(def.LIVE, false);
    assert.strictEqual(def.DRY_RUN, true);
    assert.strictEqual(def.ALLOC_PCT_EXPLICIT, false);
    assert.strictEqual(def.ALLOC_PCT, null);
    assert.strictEqual(def.STRIKE_MODE, "atm");
    assert.strictEqual(def.MAX_ORDER_USD, 2500);
    assert.strictEqual(def.MAX_CONCURRENT, 1);
    assert.strictEqual(def.DAILY_GAIN_LOCK_PCT, 0.25);
    assert.deepStrictEqual(def.DROP_SETUPS, ["go_dot_call", "go_dot_call_bid", "call_pane_trend"]);

    const live = loadConfig({ PB2_LIVE: "1" });
    assert.strictEqual(live.LIVE, true);
    assert.strictEqual(live.DRY_RUN, false);

    const killed = loadConfig({ PB2_LIVE: "1", PB2_KILL_SWITCH: "1" });
    assert.strictEqual(killed.LIVE, false);
    assert.strictEqual(killed.KILL_SWITCH, true);
  });

  // 2. Drive state
  await test("getDriveState classifies drive_up, drive_down, and neutral", () => {
    assert.strictEqual(getDriveState(603.0, 600.0, 600.5, 601.5), "drive_up");
    assert.strictEqual(getDriveState(597.0, 600.0, 599.5, 598.5), "drive_down");
    assert.strictEqual(getDriveState(600.5, 600.0, 600.2, 600.3), "neutral");
    // Must be on right side of VWAP
    assert.strictEqual(getDriveState(603.0, 600.0, 600.5, 604.0), "neutral");
  });

  // 3. Smart Filter
  await test("passesSmartFilter blocks counter-trend drives unless within +/-$1.50 of wall", () => {
    // drive_up + put: blocked when no callWall or too far, allowed within $1.50
    assert.strictEqual(passesSmartFilter("put", "drive_up", 603.0, null, 595.0), false);
    assert.strictEqual(passesSmartFilter("put", "drive_up", 603.0, 606.0, 595.0), false);
    assert.strictEqual(passesSmartFilter("put", "drive_up", 603.0, 604.2, 595.0), true);
    assert.strictEqual(passesSmartFilter("call", "drive_up", 603.0, null, null), true);

    // drive_down + call: blocked when no putWall or too far, allowed within $1.50
    assert.strictEqual(passesSmartFilter("call", "drive_down", 597.0, 605.0, null), false);
    assert.strictEqual(passesSmartFilter("call", "drive_down", 597.0, 605.0, 594.0), false);
    assert.strictEqual(passesSmartFilter("call", "drive_down", 597.0, 605.0, 596.0), true);
    assert.strictEqual(passesSmartFilter("put", "drive_down", 597.0, null, null), true);
  });

  // 4. VIX1D Put Filter
  await test("passesVix1dPutFilter passes calls, enforces VIX1D<-0.28 and VIX<-0.33 fallback for puts", () => {
    assert.strictEqual(passesVix1dPutFilter("call", 0.50, 0.50), true);
    assert.strictEqual(passesVix1dPutFilter("call", null, null), true);
    assert.strictEqual(passesVix1dPutFilter("put", -0.35, 0.10), true);
    assert.strictEqual(passesVix1dPutFilter("put", -0.20, -0.50), false); // VIX1D present & not < -0.28
    assert.strictEqual(passesVix1dPutFilter("put", null, -0.40), true);   // fallback to VIX
    assert.strictEqual(passesVix1dPutFilter("put", null, -0.20), false);
    assert.strictEqual(passesVix1dPutFilter("put", null, null), false);
  });

  // 5. Option 9 EMA Chase Filter
  await test("passesOptionEma9ChaseFilter skips with-trend entries above option 9 EMA", () => {
    assert.strictEqual(passesOptionEma9ChaseFilter("call", "drive_up", 1.85, 1.70), false);
    assert.strictEqual(passesOptionEma9ChaseFilter("call", "drive_up", 1.65, 1.70), true);
    assert.strictEqual(passesOptionEma9ChaseFilter("put", "drive_down", 2.10, 1.95), false);
    assert.strictEqual(passesOptionEma9ChaseFilter("put", "drive_down", 1.80, 1.95), true);
    // Neutral / counter-trend unaffected
    assert.strictEqual(passesOptionEma9ChaseFilter("call", "neutral", 1.85, 1.70), true);
    assert.strictEqual(passesOptionEma9ChaseFilter("put", "drive_up", 1.85, 1.70), true);
  });

  // 6. Pruned Rulebook
  await test("passesPrunedRulebook drops the 3 drag setups unless another setup also matched", () => {
    assert.strictEqual(passesPrunedRulebook(["go_dot_call"]), false);
    assert.strictEqual(passesPrunedRulebook(["go_dot_call", "go_dot_call_bid"]), false);
    assert.strictEqual(passesPrunedRulebook(["call_pane_trend"]), false);
    assert.strictEqual(passesPrunedRulebook(["go_dot_call", "rs_pane_call"]), true);
    assert.strictEqual(passesPrunedRulebook(["dot_put_runfg"]), true);
    assert.strictEqual(passesPrunedRulebook([]), false);
  });

  // 7. Pause-and-Go Tight Flag Detector (Call & Put + negative cases)
  await test("detectPauseGoFlagAtBar detects valid call and put flags and rejects deep/wide pauses", () => {
    const callBars = makeFlagBars("call");
    const cInd = computeSpyIndicators(callBars);
    assert.strictEqual(isStrongTrend(cInd, 36, "call"), true);
    const cHit = detectPauseGoFlagAtBar(callBars, 36, "call", cInd);
    assert.ok(cHit, "Expected call flag breakout at bar 36");
    assert.strictEqual(cHit.setup, "pause_go_flag");
    assert.strictEqual(cHit.side, "call");
    assert.ok(cHit.pauseBars >= 5 && cHit.pauseBars <= 12);
    assert.ok(cHit.retr <= 0.35);

    const putBars = makeFlagBars("put");
    const pInd = computeSpyIndicators(putBars);
    assert.strictEqual(isStrongTrend(pInd, 36, "put"), true);
    const pHit = detectPauseGoFlagAtBar(putBars, 36, "put", pInd);
    assert.ok(pHit, "Expected put flag breakout at bar 36");
    assert.strictEqual(pHit.side, "put");

    // Reject deep retrace (>35%)
    const deepBars = makeFlagBars("call", { deepRetrace: true });
    assert.strictEqual(detectPauseGoFlagAtBar(deepBars, 36, "call"), null);

    // Reject expanding pause range (avgPauseRange > avgImpulseRange)
    const wideBars = makeFlagBars("call", { widePause: true });
    assert.strictEqual(detectPauseGoFlagAtBar(wideBars, 36, "call"), null);

    // Cooldown check via scanPauseGoFlags
    const scanned = scanPauseGoFlags(callBars, { startMin: 15, endMin: 36 });
    assert.strictEqual(scanned.length, 1);
    assert.strictEqual(scanned[0].barIdx, 36);
  });

  // 8. Delayed Break-Even + Fluid Profit Trail
  await test("Delayed BE + Fluid Profit Trail: -50% SL, +10% BE, +15% continuous trail, EOD 15:25", () => {
    const sA = createExitState({ entryPx: 2.00, entryMin: 20 });
    let r = stepExit(sA, { open: 2.00, high: 2.16, low: 1.90, close: 2.05, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sA.beArmed, false);
    r = stepExit(sA, { open: 1.50, high: 1.50, low: 0.98, close: 1.00, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_SL");
    assert.strictEqual(r.exitPx, 1.00);

    const sB = createExitState({ entryPx: 2.00, entryMin: 20 });
    r = stepExit(sB, { open: 2.10, high: 2.22, low: 2.02, close: 2.18, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sB.beArmed, true);
    assert.strictEqual(sB.trailArmed, false);
    assert.strictEqual(currentStopPct(sB), 0.0);
    r = stepExit(sB, { open: 2.10, high: 2.15, low: 1.99, close: 2.00, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_BE");
    assert.strictEqual(r.exitPx, 2.00);

    const sC = createExitState({ entryPx: 2.00, entryMin: 20 });
    r = stepExit(sC, { open: 2.20, high: 2.44, low: 2.10, close: 2.40, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sC.trailArmed, true);
    // Fewer than 2 closed bars → conv fallback 0.3 → gb 5% → floor = 22% - 5% = 17%
    assert.ok(Math.abs(currentStopPct(sC) - 0.17) < 1e-6, `expected 17% fluid floor, got ${currentStopPct(sC)}`);
    r = stepExit(sC, { open: 2.38, high: 2.38, low: 2.33, close: 2.34, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_TRAIL");
    assert.strictEqual(r.exitPx, 2.34);

    const sD = createExitState({ entryPx: 2.00, entryMin: 340 });
    r = stepExit(sD, { open: 2.00, high: 2.05, low: 1.95, close: 2.04, min: 355, etHHMM: "15:25" });
    assert.strictEqual(r.decision, "EXIT_EOD");
    assert.strictEqual(r.exitPx, 2.04);
  });

  // 9. VIX feed 15m change & graceful network failure fallback
  await test("vix_feed computes 15-min change accurately and fails gracefully on network error", async () => {
    const bars = [];
    for (let i = 0; i < 20; i++) {
      bars.push({ ts: 1700000000 + i * 60, close: 15.0 - i * 0.03 });
    }
    const chg = computeChange15m(bars);
    assert.strictEqual(chg, -0.45);

    const failSnap = await fetchVixSnapshot({
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.strictEqual(failSnap.vix1dChg15, null);
    assert.strictEqual(failSnap.vixChg15, null);
  });

  // 10. PB2Engine DRY-RUN safety + simulated fill/exit + +25% daily gain lock
  await test("PB2Engine DRY-RUN places 0 broker orders, simulates -8% bid, delayed BE, and +25% daily lock", async () => {
    const broker = new MockBroker();
    const cfg = loadConfig({ PB2_LIVE: "0", PB2_PAPER_EQUITY: "1500", PB2_MAX_ORDER_USD: "2500", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-18", startEquity: 1500 });

    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    const sym = buildOsiSymbol("2026-12-18", "put", 600.1);
    assert.strictEqual(sym, "SPY261218P00600000");

    // Minute 20: rulebook put signal at mark $1.80 -> -8% bid = $1.66 (qty = floor(375/166) = 2)
    await eng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars,
      prevClose: 600,
      open: 600,
      vix1dChg15: -0.40,
      rulebookSignals: [{ side: "put", matchedSetups: ["dot_put_runfg"], symbol: sym, markPx: 1.80 }],
    });
    assert.strictEqual(broker.placed.length, 0, "DRY-RUN must never call broker.place");
    assert.ok(eng.pendingBid);
    assert.strictEqual(eng.pendingBid.limitPx, 1.66);
    assert.strictEqual(eng.pendingBid.qty, 2);

    // Minute 21: option dips to 1.65 -> fills paper bid at 1.66
    await eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.75, high: 1.76, low: 1.65, close: 1.70 }),
    });
    assert.strictEqual(eng.pendingBid, null);
    assert.ok(eng.position);
    assert.strictEqual(eng.position.entryPx, 1.66);

    // Minute 22: huge pop (high 3.85) arms the Fluid Profit Trail (~5% under HWM)
    await eng.onMinuteBar({
      min: 22,
      etHHMM: "09:52",
      spyBars,
      getOptionBar: () => ({ open: 2.00, high: 3.85, low: 1.95, close: 3.80 }),
    });
    assert.strictEqual(eng.position.trailArmed, true);

    // Minute 23: pullback through the continuous trail floor exits EXIT_TRAIL and can lock +25%
    await eng.onMinuteBar({
      min: 23,
      etHHMM: "09:53",
      spyBars,
      getOptionBar: () => ({ open: 3.78, high: 3.80, low: 3.70, close: 3.72 }),
    });
    assert.strictEqual(eng.position, null);
    assert.strictEqual(eng.trades.length, 1);
    assert.strictEqual(eng.trades[0].decision, "EXIT_TRAIL");
    assert.strictEqual(eng.dailyLocked, true, "Expected +25% daily gain lock after >25% equity gain");

    // Minute 25: new signal ignored because dailyLocked
    await eng.onMinuteBar({
      min: 25,
      etHHMM: "09:55",
      spyBars,
      prevClose: 600,
      open: 600,
      vix1dChg15: -0.40,
      rulebookSignals: [{ side: "put", matchedSetups: ["dot_put_runfg"], symbol: sym, markPx: 1.80 }],
    });
    assert.strictEqual(eng.pendingBid, null);
    assert.strictEqual(broker.placed.length, 0);
  });

  // 11. PB2Engine LIVE mode mocked broker + 15-min resting bid auto-cancel + single-position lock + EOD flat
  await test("PB2Engine LIVE mode calls mocked Public broker, enforces 15m cancel, single-slot lock, and EOD flat", async () => {
    const broker = new MockBroker();
    const cfg = loadConfig({ PB2_LIVE: "1", PB2_MAX_ORDER_USD: "2500", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-18", startEquity: 2000 });
    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    const sym = buildOsiSymbol("2026-12-18", "call", 600.1);

    // Minute 30: place live resting bid (-8% of 2.00 = 1.84, qty = floor(500/184) = 2)
    await eng.onMinuteBar({
      min: 30,
      etHHMM: "10:00",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
    });
    assert.strictEqual(broker.placed.length, 1);
    assert.strictEqual(broker.placed[0].side, "BUY");
    assert.strictEqual(broker.placed[0].limit, 1.84);
    assert.strictEqual(broker.placed[0].openClose, "OPEN");

    // Minute 35: another signal arrives while pendingBid active -> ignored (single-position lock)
    await eng.onMinuteBar({
      min: 35,
      etHHMM: "10:05",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
    });
    assert.strictEqual(broker.placed.length, 1);

    // Minute 45 (15 min elapsed, still NEW) -> auto-cancels via broker.cancel
    await eng.onMinuteBar({ min: 45, etHHMM: "10:15", spyBars });
    assert.strictEqual(broker.cancelled.length, 1);
    assert.strictEqual(eng.pendingBid, null);

    // Minute 340: new signal, broker fills it, then 15:25 ET triggers EOD SELL/CLOSE
    await eng.onMinuteBar({
      min: 340,
      etHHMM: "15:10",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
    });
    const ordId = eng.pendingBid.orderId;
    broker.orderStatus[ordId] = { status: "FILLED", filledQuantity: "2", averagePrice: "1.84" };
    await eng.onMinuteBar({ min: 341, etHHMM: "15:11", spyBars });
    assert.ok(eng.position);

    broker.bids[sym] = { bid: 1.95, ask: 2.00 };
    await eng.onMinuteBar({
      min: 355,
      etHHMM: "15:25",
      spyBars,
      getOptionBar: () => ({ open: 1.95, high: 1.96, low: 1.94, close: 1.95 }),
    });
    assert.strictEqual(eng.position, null);
    assert.strictEqual(broker.placed.length, 3); // BUY + BUY + SELL
    assert.strictEqual(broker.placed[2].side, "SELL");
    assert.strictEqual(broker.placed[2].openClose, "CLOSE");
    assert.strictEqual(eng.trades[0].decision, "EXIT_EOD");
  });


  await test("Fluid Profit Trail: strong green ATR keeps ~5% giveback, fading momentum tightens, never ratchets down, BE floor 0%", () => {
    const green = [];
    for (let i = 0; i < 6; i++) {
      green.push({ open: 2.00 + i * 0.04, high: 2.08 + i * 0.04, low: 1.99 + i * 0.04, close: 2.07 + i * 0.04 });
    }
    const g = computeConviction(green);
    assert.ok(g.conv >= 0.3, `strong green conv should stay >= 0.3, got ${g.conv}`);
    assert.ok(Math.abs(fluidGiveback(g.conv) - 0.05) < 1e-9);

    const fade = [
      { open: 2.40, high: 2.42, low: 2.30, close: 2.32 },
      { open: 2.32, high: 2.33, low: 2.20, close: 2.22 },
      { open: 2.22, high: 2.23, low: 2.10, close: 2.12 },
      { open: 2.12, high: 2.13, low: 2.00, close: 2.02 },
      { open: 2.02, high: 2.03, low: 1.92, close: 1.94 },
    ];
    const f = computeConviction(fade);
    assert.ok(f.conv < 0.3, `fading conv should drop below 0.3, got ${f.conv}`);
    const gbFade = fluidGiveback(f.conv);
    assert.ok(gbFade < 0.05 && gbFade >= 0.02, `fade gb should tighten toward 3%, got ${gbFade}`);
    assert.ok(gbFade <= 0.031, `full fade should sit near 3%, got ${gbFade}`);

    const fallback = computeConviction([{ open: 2, high: 2.1, low: 1.9, close: 2.05 }]);
    assert.strictEqual(fallback.conv, 0.3);
    assert.strictEqual(fluidGiveback(0.3), 0.05);

    const s = createExitState({ entryPx: 2.00, entryMin: 20 });
    stepExit(s, { open: 2.20, high: 2.40, low: 2.18, close: 2.38, min: 21, etHHMM: "09:51" });
    assert.strictEqual(s.trailArmed, true);
    const floor1 = currentStopPct(s);
    // Another green push raises HWM and may raise the floor
    stepExit(s, { open: 2.38, high: 2.50, low: 2.36, close: 2.48, min: 22, etHHMM: "09:52" });
    const floor2 = currentStopPct(s);
    assert.ok(floor2 >= floor1, "trail must never ratchet down");
    // Fading red bars can tighten gb, but floor still cannot fall
    stepExit(s, { open: 2.47, high: 2.48, low: 2.40, close: 2.41, min: 23, etHHMM: "09:53" });
    const floor3 = currentStopPct(s);
    assert.ok(floor3 >= floor2, "trail must never ratchet down after fade");
    assert.ok(floor3 >= 0.0, "trail floor cannot go below BE 0%");
  });

  await test("tick rounding uses pennies under $3 and nickels at $3+, and stale quotes are rejected", () => {
    assert.strictEqual(roundOptionTick(1.656), 1.66);
    assert.strictEqual(roundOptionTick(3.12), 3.10);
    assert.strictEqual(roundOptionTick(3.13), 3.15);
    assert.strictEqual(roundOptionTick(0), null);
    assert.strictEqual(roundOptionTick(-1), null);
    assert.strictEqual(validQuote({ bid: 0, ask: 0 }), null);
    assert.strictEqual(validQuote({ bid: 2.10, ask: 2.00 }), null);
    assert.ok(validQuote({ bid: 1.80, ask: 1.85 }));
    assert.strictEqual(isNyseHoliday("2026-12-25"), true);
    assert.strictEqual(isNyseHoliday("2026-12-21"), false);
  });

  await test("partial fills stay working until 15m cancel, then adopt filled quantity", async () => {
    const broker = new MockBroker();
    broker.autoFillSells = true;
    const cfg = loadConfig({ PB2_LIVE: "1", PB2_MAX_ORDER_USD: "2500", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-18", startEquity: 2000 });
    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    const sym = buildOsiSymbol("2026-12-18", "call", 600.1);
    await eng.onMinuteBar({
      min: 30,
      etHHMM: "10:00",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
    });
    const id = eng.pendingBid.orderId;
    broker.orderStatus[id] = { status: "PARTIALLY_FILLED", filledQuantity: "1", averagePrice: "1.84" };
    await eng.onMinuteBar({ min: 35, etHHMM: "10:05", spyBars });
    assert.ok(eng.pendingBid, "partial fill must keep the resting bid working");
    assert.strictEqual(eng.position, null);
    await eng.onMinuteBar({ min: 45, etHHMM: "10:15", spyBars });
    assert.strictEqual(eng.pendingBid, null);
    assert.ok(eng.position);
    assert.strictEqual(eng.position.qty, 1);
    assert.strictEqual(broker.cancelled.length, 1);
  });

  await test("restart reconciliation adopts a live Public position and refuses a second entry", async () => {
    const broker = new MockBroker();
    const cfg = loadConfig({ PB2_LIVE: "1", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-18", startEquity: 2000 });
    broker.positions = [{ option_id: "SPY261218C00601000", instrument: { symbol: "SPY261218C00601000", type: "OPTION" }, quantity: 2, averagePrice: 1.90 }];
    await eng.reconcileBroker();
    assert.ok(eng.position);
    assert.strictEqual(eng.position.symbol, "SPY261218C00601000");
    assert.strictEqual(eng.position.qty, 2);
    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    await eng.onMinuteBar({
      min: 40,
      etHHMM: "10:10",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: "SPY261218C00601000", markPx: 2.00 }],
    });
    assert.strictEqual(broker.placed.length, 0, "open reconciled position must block a new bid");
  });

  await test("stale zero bid does not place a live exit or a $0.00 order", async () => {
    const broker = new MockBroker();
    const cfg = loadConfig({ PB2_LIVE: "1", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-18", startEquity: 2000 });
    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    const sym = buildOsiSymbol("2026-12-18", "call", 600.1);
    await eng.onMinuteBar({
      min: 30,
      etHHMM: "10:00",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
    });
    broker.orderStatus[eng.pendingBid.orderId] = { status: "FILLED", filledQuantity: "2", averagePrice: "1.84" };
    await eng.onMinuteBar({ min: 31, etHHMM: "10:01", spyBars });
    assert.ok(eng.position);
    broker.bids[sym] = { bid: 0, ask: 0 };
    broker.autoFillSells = false;
    await eng.onMinuteBar({
      min: 32,
      etHHMM: "10:02",
      spyBars,
      getOptionBar: () => ({ open: 1.00, high: 1.00, low: 0.90, close: 0.91 }),
    });
    assert.ok(eng.position, "stale quote must leave the position monitored");
    assert.strictEqual(broker.placed.filter((o) => o.side === "SELL" && !(o.limit > 0)).length, 0);
    assert.strictEqual(broker.placed.filter((o) => o.side === "SELL").length, 0);
  });

  await test("full simulated dry-run session places zero broker orders and flats at 15:25 ET", async () => {
    const broker = new MockBroker();
    const cfg = loadConfig({ PB2_LIVE: "0", PB2_PAPER_EQUITY: "1500", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-21", startEquity: 1500 });
    const spyBars = [];
    for (let i = 0; i < 40; i++) {
      spyBars.push({ open: 600 + i * 0.02, high: 600.1 + i * 0.02, low: 599.9 + i * 0.02, close: 600.05 + i * 0.02, volume: 1000 });
    }
    const sym = buildOsiSymbol("2026-12-21", "put", spyBars[spyBars.length - 1].close);
    for (let min = 15; min <= 50; min++) {
      const hh = 9 + Math.floor((30 + min) / 60);
      const mm = (30 + min) % 60;
      const etHHMM = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
      await eng.onMinuteBar({
        min,
        etHHMM,
        spyBars: spyBars.slice(0, Math.max(1, min - 10)),
        prevClose: 599.5,
        open: 600,
        vix1dChg15: -0.40,
        rulebookSignals: min === 20 ? [{ side: "put", matchedSetups: ["dot_put_runfg"], symbol: sym, markPx: 1.80 }] : [],
        getOptionBar: () => ({ open: 1.78, high: 1.82, low: min === 21 ? 1.60 : 1.70, close: 1.76 }),
      });
    }
    await eng.onMinuteBar({
      min: 355,
      etHHMM: "15:25",
      spyBars,
      getOptionBar: () => ({ open: 1.70, high: 1.72, low: 1.68, close: 1.70 }),
    });
    assert.strictEqual(broker.placed.length, 0, "dry-run session must place 0 broker orders");
    assert.strictEqual(eng.pendingBid, null);
    assert.strictEqual(eng.position, null);
    assert.ok(eng.trades.length >= 1);
    assert.strictEqual(eng.trades[eng.trades.length - 1].decision, "EXIT_EOD");
  });

  await test("ATM OSI uses Math.round(spot) for calls and puts, including .49/.50, vs 1otm mode", () => {
    assert.strictEqual(loadConfig({}).STRIKE_MODE, "atm");
    assert.strictEqual(loadConfig({ PB2_STRIKE_MODE: "1otm" }).STRIKE_MODE, "1otm");

    assert.strictEqual(strikeForMode("call", 600.49, "atm"), 600);
    assert.strictEqual(strikeForMode("put", 600.49, "atm"), 600);
    assert.strictEqual(strikeForMode("call", 600.50, "atm"), 601);
    assert.strictEqual(strikeForMode("put", 600.50, "atm"), 601);

    assert.strictEqual(buildOsiSymbol("2026-12-18", "call", 600.49, "SPY", "atm"), "SPY261218C00600000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "put", 600.49, "SPY", "atm"), "SPY261218P00600000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "call", 600.50, "SPY", "atm"), "SPY261218C00601000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "put", 600.50, "SPY", "atm"), "SPY261218P00601000");

    assert.strictEqual(strikeForMode("call", 600.49, "1otm"), 601);
    assert.strictEqual(strikeForMode("put", 600.49, "1otm"), 600);
    assert.strictEqual(strikeForMode("call", 600.50, "1otm"), 601);
    assert.strictEqual(strikeForMode("put", 600.50, "1otm"), 600);
    assert.strictEqual(buildOsiSymbol("2026-12-18", "call", 600.49, "SPY", "1otm"), "SPY261218C00601000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "put", 600.49, "SPY", "1otm"), "SPY261218P00600000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "call", 600.10, "SPY", "1otm"), "SPY261218C00601000");
    assert.strictEqual(buildOsiSymbol("2026-12-18", "put", 600.10, "SPY", "1otm"), "SPY261218P00600000");
  });

  await test("rulebook and Pause-and-Go entries select the ATM symbol and use the ATM mark price", async () => {
    const day = "2026-12-18";
    const paneCall = buildOsiSymbol(day, "call", 600.10, "SPY", "1otm");
    const atmCall = buildOsiSymbol(day, "call", 600.10, "SPY", "atm");
    assert.strictEqual(paneCall, "SPY261218C00601000");
    assert.strictEqual(atmCall, "SPY261218C00600000");

    const marks = {
      [paneCall]: 1.40,
      [atmCall]: 2.00,
    };
    const getOptionBar = (sym) => {
      const px = marks[sym];
      if (!(px > 0)) return null;
      return { open: px, high: px + 0.02, low: px - 0.02, close: px };
    };

    const cfg = loadConfig({ PB2_LIVE: "0", PB2_ALLOC_PCT: "0.25" });
    const eng = new PB2Engine({ cfg, day, startEquity: 2000 });
    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.10, volume: 1000 }];
    await eng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: paneCall, markPx: 1.40 }],
      getOptionBar,
      getOptionSeries: (sym) => [marks[sym] || 0].filter((x) => x > 0),
    });
    assert.ok(eng.pendingBid, "rulebook entry should rest on the ATM contract");
    assert.strictEqual(eng.pendingBid.symbol, atmCall);
    assert.strictEqual(eng.pendingBid.markPx, 2.00);
    assert.strictEqual(eng.pendingBid.limitPx, 1.84); // -8% of ATM 2.00, not pane 1.40
    const bidEv = eng.events.find((e) => e.event === "bid_placed");
    assert.ok(bidEv);
    assert.strictEqual(bidEv.strikeMode, "atm");
    assert.strictEqual(bidEv.allocPct, 0.25);

    const flagBars = makeFlagBars("call");
    const flagSpot = flagBars[flagBars.length - 1].close;
    const paneFlag = buildOsiSymbol(day, "call", flagSpot, "SPY", "1otm");
    const atmFlag = buildOsiSymbol(day, "call", flagSpot, "SPY", "atm");
    assert.notStrictEqual(paneFlag, atmFlag);
    const flagMarks = { [paneFlag]: 1.20, [atmFlag]: 1.80 };
    const flagEng = new PB2Engine({ cfg, day, startEquity: 2000 });
    await flagEng.onMinuteBar({
      min: 36,
      etHHMM: "10:06",
      spyBars: flagBars,
      prevClose: 600,
      open: 600,
      getOptionBar: (sym) => {
        const px = flagMarks[sym];
        if (!(px > 0)) return null;
        return { open: px, high: px + 0.02, low: px - 0.02, close: px };
      },
    });
    assert.ok(flagEng.pendingBid, "Pause-and-Go entry should rest on the ATM contract");
    assert.strictEqual(flagEng.pendingBid.symbol, atmFlag);
    assert.strictEqual(flagEng.pendingBid.markPx, 1.80);
    assert.strictEqual(flagEng.pendingBid.limitPx, 1.71); // -5% of ATM 1.80
    assert.strictEqual(flagEng.pendingBid.source, "pause_go_flag");

    // With-trend chase filter must read the ATM contract's 9 EMA, not the pane strike.
    const chaseEng = new PB2Engine({ cfg, day, startEquity: 2000 });
    await chaseEng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars: [{ open: 600.0, high: 603.2, low: 599.9, close: 603.10, volume: 1000 }],
      prevClose: 600,
      open: 600,
      vwap: 601,
      rulebookSignals: [{
        side: "call",
        matchedSetups: ["rs_pane_call"],
        symbol: buildOsiSymbol(day, "call", 603.10, "SPY", "1otm"),
        markPx: 1.50,
      }],
      getOptionBar: (sym) => {
        const atm = buildOsiSymbol(day, "call", 603.10, "SPY", "atm");
        const px = sym === atm ? 2.10 : 1.50;
        return { open: px, high: px, low: px, close: px };
      },
      getOptionSeries: (sym) => {
        const atm = buildOsiSymbol(day, "call", 603.10, "SPY", "atm");
        // ATM is already extended above its 9 EMA; pane series is not.
        return sym === atm ? [1.70, 1.80, 1.90, 2.00, 2.10] : [1.60, 1.55, 1.52, 1.50, 1.50];
      },
    });
    assert.strictEqual(chaseEng.pendingBid, null, "ATM chase filter should skip a with-trend call already above ATM 9 EMA");
    assert.ok(chaseEng.events.some((e) => e.event === "filter_reject" && (e.reasons || []).includes("opt_ema9_chase")));
  });

  await test("auto-taper sizes 35%/25%/15% by equity and explicit PB2_ALLOC_PCT overrides it", async () => {
    assert.strictEqual(taperAllocPct(800), 0.35);
    assert.strictEqual(taperAllocPct(2499.99), 0.35);
    assert.strictEqual(taperAllocPct(2500), 0.25);
    assert.strictEqual(taperAllocPct(3000), 0.25);
    assert.strictEqual(taperAllocPct(9999.99), 0.25);
    assert.strictEqual(taperAllocPct(10000), 0.15);
    assert.strictEqual(taperAllocPct(12000), 0.15);

    const autoCfg = loadConfig({});
    assert.strictEqual(autoCfg.ALLOC_PCT_EXPLICIT, false);
    assert.strictEqual(effectiveAllocPct(autoCfg, 800), 0.35);
    assert.strictEqual(effectiveAllocPct(autoCfg, 3000), 0.25);
    assert.strictEqual(effectiveAllocPct(autoCfg, 12000), 0.15);

    const overrideCfg = loadConfig({ PB2_ALLOC_PCT: "0.40" });
    assert.strictEqual(overrideCfg.ALLOC_PCT_EXPLICIT, true);
    assert.strictEqual(effectiveAllocPct(overrideCfg, 800), 0.40);
    assert.strictEqual(effectiveAllocPct(overrideCfg, 3000), 0.40);
    assert.strictEqual(effectiveAllocPct(overrideCfg, 12000), 0.40);

    const limitPx = 1.00; // $100 per contract, so qty == budget dollars / 100
    const cases = [
      { equity: 800, alloc: 0.35, qty: 2 },     // min(280, 2500)=280 -> 2
      { equity: 3000, alloc: 0.25, qty: 7 },    // min(750, 2500)=750 -> 7
      { equity: 12000, alloc: 0.15, qty: 18 },  // min(1800, 2500)=1800 -> 18
    ];
    for (const c of cases) {
      const eng = new PB2Engine({ cfg: autoCfg, day: "2026-12-18", startEquity: c.equity });
      assert.strictEqual(eng.effectiveAllocPct(), c.alloc);
      assert.strictEqual(eng.calcContracts(limitPx), c.qty);
    }

    const capped = new PB2Engine({ cfg: autoCfg, day: "2026-12-18", startEquity: 20000 });
    assert.strictEqual(capped.effectiveAllocPct(), 0.15);
    assert.strictEqual(capped.calcContracts(1.00), 25); // 15% of 20k = 3000, capped at MAX_ORDER_USD 2500

    const pinned = new PB2Engine({ cfg: overrideCfg, day: "2026-12-18", startEquity: 800 });
    assert.strictEqual(pinned.effectiveAllocPct(), 0.40);
    assert.strictEqual(pinned.calcContracts(1.00), 3); // 40% of 800 = 320 -> 3

    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.10, volume: 1000 }];
    const atmCall = buildOsiSymbol("2026-12-18", "call", 600.10);
    const liveEng = new PB2Engine({ cfg: autoCfg, day: "2026-12-18", startEquity: 800 });
    await liveEng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: atmCall, markPx: 1.00 }],
    });
    assert.ok(liveEng.pendingBid);
    // mark 1.00 -> -8% bid 0.92; 35% of 800 = 280; floor(280/92) = 3
    assert.strictEqual(liveEng.pendingBid.limitPx, 0.92);
    assert.strictEqual(liveEng.pendingBid.qty, 3);
    const placed = liveEng.events.find((e) => e.event === "bid_placed");
    assert.strictEqual(placed.allocPct, 0.35);
    assert.strictEqual(placed.strikeMode, "atm");
  });

  await test("today-only 3% close cancel: later weak close cancels, fill wins, other days stay off", async () => {
    assert.strictEqual(bidCancelCloseBelowMark3pctEnabled("2026-12-22"), true);
    assert.strictEqual(bidCancelCloseBelowMark3pctEnabled("2026-12-21"), false);
    assert.strictEqual(bidCancelCloseBelowMark3pctEnabled("2026-12-23"), false);

    const spyBars = [{ open: 600, high: 600.2, low: 599.8, close: 600.1, volume: 1000 }];
    const cfg = loadConfig({ PB2_LIVE: "0", PB2_ALLOC_PCT: "0.25" });

    async function placeCallBid(day) {
      const eng = new PB2Engine({ cfg, day, startEquity: 2000 });
      const sym = buildOsiSymbol(day, "call", 600.1);
      await eng.onMinuteBar({
        min: 20,
        etHHMM: "09:50",
        spyBars,
        prevClose: 600,
        open: 600,
        rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: sym, markPx: 2.00 }],
      });
      assert.ok(eng.pendingBid);
      assert.strictEqual(eng.pendingBid.markPx, 2.00);
      assert.strictEqual(eng.pendingBid.limitPx, 1.84);
      return { eng, sym };
    }

    // Placement minute must not cancel, even if that bar's close is already weak.
    const sameMin = await placeCallBid("2026-12-22");
    await sameMin.eng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars,
      getOptionBar: () => ({ open: 2.00, high: 2.00, low: 1.90, close: 1.90 }),
    });
    assert.ok(sameMin.eng.pendingBid, "cancel must wait for a minute strictly after placement");

    // Later close strictly under mark * 0.97, low still above the bid: cancel.
    const weak = await placeCallBid("2026-12-22");
    await weak.eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: (sym) => (sym === weak.sym ? { open: 1.98, high: 1.98, low: 1.90, close: 1.93 } : null),
    });
    assert.strictEqual(weak.eng.pendingBid, null);
    assert.strictEqual(weak.eng.position, null);
    const cancelEv = weak.eng.events.find((e) => e.event === "bid_cancelled");
    assert.ok(cancelEv);
    assert.strictEqual(cancelEv.reason, "bid_cancel_close_below_mark_3pct");

    // Close equal to the 3% threshold is not strictly below, so the bid stays.
    const atThreshold = await placeCallBid("2026-12-22");
    await atThreshold.eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.98, high: 1.98, low: 1.90, close: 1.94 }),
    });
    assert.ok(atThreshold.eng.pendingBid);

    // Non-positive close does not cancel.
    const zeroClose = await placeCallBid("2026-12-22");
    await zeroClose.eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.98, high: 1.98, low: 1.90, close: 0 }),
    });
    assert.ok(zeroClose.eng.pendingBid);

    // Fill check runs first: a bid that trades through on this bar stays filled.
    const filled = await placeCallBid("2026-12-22");
    await filled.eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.95, high: 1.95, low: 1.80, close: 1.90 }),
    });
    assert.strictEqual(filled.eng.pendingBid, null);
    assert.ok(filled.eng.position);
    assert.strictEqual(filled.eng.position.entryPx, 1.84);
    assert.ok(!filled.eng.events.some((e) => e.event === "bid_cancelled" && e.reason === "bid_cancel_close_below_mark_3pct"));

    // After Dec 22 the same weak close leaves the resting bid working.
    const nextDay = await placeCallBid("2026-12-23");
    await nextDay.eng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.98, high: 1.98, low: 1.90, close: 1.93 }),
    });
    assert.ok(nextDay.eng.pendingBid, "rule must be off after 2026-12-22");

    // Live mock: cancel goes through the broker after the fill poll.
    const broker = new MockBroker();
    const liveCfg = loadConfig({ PB2_LIVE: "1", PB2_ALLOC_PCT: "0.25" });
    const liveEng = new PB2Engine({ cfg: liveCfg, broker, day: "2026-12-22", startEquity: 2000 });
    const liveSym = buildOsiSymbol("2026-12-22", "call", 600.1);
    await liveEng.onMinuteBar({
      min: 20,
      etHHMM: "09:50",
      spyBars,
      prevClose: 600,
      open: 600,
      rulebookSignals: [{ side: "call", matchedSetups: ["rs_pane_call"], symbol: liveSym, markPx: 2.00 }],
    });
    assert.strictEqual(broker.placed.length, 1);
    await liveEng.onMinuteBar({
      min: 21,
      etHHMM: "09:51",
      spyBars,
      getOptionBar: () => ({ open: 1.98, high: 1.98, low: 1.90, close: 1.93 }),
    });
    assert.strictEqual(broker.cancelled.length, 1);
    assert.strictEqual(liveEng.pendingBid, null);
    assert.strictEqual(liveEng.events.find((e) => e.event === "bid_cancelled").reason, "bid_cancel_close_below_mark_3pct");
  });

  // 12. Standalone repo self-contained module resolution (zero external dependencies)
  await test("standalone repo bundles public, public_broker, safety, core/marks, and 38-setup vibe rulebook", () => {
    const pub = require("../public");
    const brk = require("../public_broker");
    const saf = require("../safety");
    const core = require("../core");
    const marks = require("../marks");
    const cvf = require("../cleanvf");
    const vCore = require("../vibe/core");
    const vLive = require("../vibe/live");
    const vRead = require("../vibe/readings");
    assert.strictEqual(typeof pub.PublicAPI, "function");
    assert.strictEqual(typeof brk.PublicBroker, "function");
    assert.strictEqual(typeof saf.main, "function");
    assert.ok(core.loadCore(), "loadCore() SHA-256 check failed");
    assert.strictEqual(typeof marks.computeMarks, "function");
    assert.ok(cvf);
    const rb = vCore.loadRulebook();
    assert.strictEqual(rb.setups.length, 38);
    assert.strictEqual(typeof vLive.LiveDay, "function");
    assert.strictEqual(typeof vRead.readingsFor, "function");
  });

  // Quote arming (Dec 22): intra-minute live quote raises HWM and arms BE / trail, never sells.
  function openMockPosition(entryPx, { live = false, broker = null } = {}) {
    const cfg = loadConfig(live ? { PB2_LIVE: "1" } : {});
    const eng = new PB2Engine({ cfg, broker, day: "2026-12-21", startEquity: 600 });
    eng.pendingBid = { orderId: "MOCK-BUY", symbol: "SPY261221P00729000", side: "put", source: "pause_go_flag", setup: "pause_go_flag", qty: 1, limitPx: entryPx, markPx: entryPx, placedMin: 27, waitMin: 15 };
    eng.openPositionFromFill(entryPx, 27, 1);
    return eng;
  }

  await test("quote spike to +19% arms the trail even if the later closed bar close is only +11%", async () => {
    const eng = openMockPosition(1.42);
    const pos = eng.position;
    const barsBefore = pos.optBars.length;
    // Intra-minute quote: last trade 1.69 = +19.0%
    const r = eng.onIntraMinuteQuote({ bid: 1.66, ask: 1.70, last: 1.69 }, { min: 33, etHHMM: "10:03" });
    assert.ok(r && r.raised);
    assert.strictEqual(pos.trailArmed, true);
    assert.strictEqual(pos.beArmed, true);
    assert.ok(Math.abs(pos.highWaterPct - (1.69 / 1.42 - 1)) < 1e-9);
    assert.strictEqual(pos.optBars.length, barsBefore, "quote must not be pushed into optBars");
    assert.strictEqual(pos.closed, false);
    const ev = eng.events.find((e) => e.event === "quote_arm_hwm");
    assert.ok(ev && ev.bid === 1.66 && ev.ask === 1.7 && ev.last === 1.69 && ev.source === "last");
    // Quote fades back; must not lower HWM or exit
    eng.onIntraMinuteQuote({ bid: 1.55, ask: 1.58, last: 1.57 }, { min: 33 });
    assert.ok(Math.abs(pos.highWaterPct - (1.69 / 1.42 - 1)) < 1e-9);
    assert.strictEqual(eng.position, pos);
    // Next closed bar: close 1.58 = +11.27% (what live logged as HWM), and its low 1.50 is under the
    // trail floor armed from the quote, so the closed-bar logic exits on the trail at about +14%.
    await eng.onMinuteBar({ min: 34, etHHMM: "10:04", spyBars: [], getOptionBar: () => ({ open: 1.5, high: 1.58, low: 1.5, close: 1.58 }) });
    assert.strictEqual(eng.position, null);
    const t = eng.trades[eng.trades.length - 1];
    assert.strictEqual(t.decision, "EXIT_TRAIL");
    assert.ok(t.retPct > 10, `ret ${t.retPct}`);
    assert.ok(Math.abs(t.highWaterPct - 19.01) < 0.01, `hwm ${t.highWaterPct}`);

    // Same spike, but the next closed bar stays above the trail floor: position stays open with trail armed.
    const hold = openMockPosition(1.42);
    hold.onIntraMinuteQuote({ bid: 1.66, ask: 1.70, last: 1.69 }, { min: 33 });
    await hold.onMinuteBar({ min: 34, etHHMM: "10:04", spyBars: [], getOptionBar: () => ({ open: 1.64, high: 1.66, low: 1.63, close: 1.65 }) });
    assert.ok(hold.position && hold.position.trailArmed && hold.position.trailFloorPct > 0.10);

    // Control: same bars without the quote spike -> live-like BE exit near 0
    const ctl = openMockPosition(1.42);
    await ctl.onMinuteBar({ min: 34, etHHMM: "10:04", spyBars: [], getOptionBar: () => ({ open: 1.5, high: 1.58, low: 1.5, close: 1.58 }) });
    assert.strictEqual(ctl.position.trailArmed, false);
    assert.strictEqual(ctl.position.beArmed, true);
  });

  await test("quote dip does not trigger an exit, and a working exit order skips quote arming", async () => {
    const broker = new MockBroker();
    const eng = openMockPosition(1.42, { live: true, broker });
    const pos = eng.position;
    for (const q of [{ bid: 0.70, ask: 0.72, last: 0.71 }, { bid: 0.60, ask: 0.62, last: 0.60 }, { bid: 1.0, ask: 1.02, last: 1.01 }]) {
      eng.onIntraMinuteQuote(q, { min: 30 });
    }
    assert.strictEqual(eng.position, pos);
    assert.strictEqual(pos.closed, false);
    assert.strictEqual(broker.placed.length, 0, "no sell order from a quote dip");
    assert.strictEqual(pos.highWaterPct, 0);
    assert.strictEqual(pos.beArmed, false);
    // +12% quote arms BE only
    eng.onIntraMinuteQuote({ bid: 1.58, ask: 1.60, last: 1.59 }, { min: 31 });
    assert.strictEqual(pos.beArmed, true);
    assert.strictEqual(pos.trailArmed, false);
    // exit order working -> ignored
    eng.exitOrder = { orderId: "X", limitPx: 1.4, placedMin: 32 };
    eng.onIntraMinuteQuote({ bid: 1.66, ask: 1.70, last: 1.69 }, { min: 32 });
    assert.strictEqual(pos.trailArmed, false);
    eng.exitOrder = null;
    // invalid / crossed quote ignored
    eng.onIntraMinuteQuote({ bid: 1.80, ask: 1.70, last: 1.75 }, { min: 32 });
    assert.strictEqual(pos.trailArmed, false);
    // last trade preferred; mid fallback when no last
    assert.strictEqual(quoteArmPrice({ bid: 1.5, ask: 1.54, last: 1.53 }).source, "last");
    assert.strictEqual(quoteArmPrice({ bid: 1.5, ask: 1.54 }).source, "mid");
    // stale last far above the market ignored
    assert.strictEqual(quoteArmPrice({ bid: 1.0, ask: 1.02, last: 1.69 }).source, "mid");
  });

  // Timing fix (Dec 22): after a quote arms BE / trail mid-minute, a low from before the arming must not
  // trigger the new stop. Replay model: clock minute c steps option bar c-2.
  await test("quote arms BE mid-minute: the same minute earlier low below breakeven does not exit", async () => {
    // #2 732C shape, fill 1.04. Polls in clock minute 77 (10:47): earlier quotes ~1.00-1.10, BE armed at :55 by 1.17.
    const eng = openMockPosition(1.04);
    const pos = eng.position;
    for (const px of [1.07, 1.08, 1.1, 1.12]) eng.onIntraMinuteQuote({ bid: px - 0.01, ask: px + 0.01, last: px }, { min: 77 });
    eng.onIntraMinuteQuote({ bid: 1.16, ask: 1.18, last: 1.17 }, { min: 77 });
    assert.strictEqual(pos.beArmed, true);
    assert.strictEqual(pos.trailArmed, false);
    // Clock 10:48 steps the 10:46 bar, whose low 0.95 (-8.7%) is from before the arming.
    await eng.onMinuteBar({ min: 76, etHHMM: "10:48", spyBars: [], getOptionBar: () => ({ open: 1.08, high: 1.02, low: 0.95, close: 1.02 }) });
    assert.ok(eng.position === pos && !pos.closed, "must not exit on the pre-arming 10:46 low");
    // Clock 10:49 steps the 10:47 bar (the minute that was forming at arming). Its low 1.00 came at ~10:47:00,
    // before the 10:47:55 arming. Post-arming polls in 10:48 stayed >= 1.16.
    for (const px of [1.19, 1.17, 1.28, 1.29]) eng.onIntraMinuteQuote({ bid: px - 0.01, ask: px + 0.01, last: px }, { min: 78 });
    await eng.onMinuteBar({ min: 77, etHHMM: "10:49", spyBars: [], getOptionBar: () => ({ open: 1.0, high: 1.22, low: 1.0, close: 1.22 }) });
    assert.ok(eng.position === pos && !pos.closed, "must not exit on the forming minute earlier low of 1.00");

    // Same setup, but a post-arming quote really trades at/below breakeven afterwards: BE exit is allowed.
    const hit = openMockPosition(1.04);
    hit.onIntraMinuteQuote({ bid: 1.16, ask: 1.18, last: 1.17 }, { min: 77 });
    hit.onIntraMinuteQuote({ bid: 1.02, ask: 1.04, last: 1.03 }, { min: 78 });
    await hit.onMinuteBar({ min: 76, etHHMM: "10:48", spyBars: [], getOptionBar: () => ({ open: 1.08, high: 1.02, low: 0.95, close: 1.02 }) });
    assert.strictEqual(hit.position, null);
    assert.strictEqual(hit.trades[hit.trades.length - 1].decision, "EXIT_BE");
  });

  await test("quote-armed guard keeps the -50% hard stop and leaves unarmed trades unchanged", async () => {
    // Never armed: bar low through -50% still exits SL.
    const sl = openMockPosition(1.42);
    sl.onIntraMinuteQuote({ bid: 1.3, ask: 1.32, last: 1.31 }, { min: 30 });
    await sl.onMinuteBar({ min: 29, etHHMM: "10:00", spyBars: [], getOptionBar: () => ({ open: 1.0, high: 1.0, low: 0.7, close: 0.7 }) });
    assert.strictEqual(sl.position, null);
    assert.strictEqual(sl.trades[sl.trades.length - 1].decision, "EXIT_SL");

    // Armed by a quote, then a crash bar low through -50%: still exits.
    const crash = openMockPosition(1.42);
    crash.onIntraMinuteQuote({ bid: 1.66, ask: 1.7, last: 1.69 }, { min: 33 });
    assert.strictEqual(crash.position.trailArmed, true);
    await crash.onMinuteBar({ min: 31, etHHMM: "10:03", spyBars: [], getOptionBar: () => ({ open: 1.0, high: 1.0, low: 0.6, close: 0.65 }) });
    assert.strictEqual(crash.position, null);

    // No intra-minute polls at all (guard never recorded): closed-bar behavior is the old one.
    const plain = openMockPosition(1.04);
    plain.position.beArmed = true;
    await plain.onMinuteBar({ min: 77, etHHMM: "10:49", spyBars: [], getOptionBar: () => ({ open: 1.0, high: 1.22, low: 1.0, close: 1.22 }) });
    assert.strictEqual(plain.position, null);
    assert.strictEqual(plain.trades[plain.trades.length - 1].decision, "EXIT_BE");
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
