// Comprehensive zero-network mock test suite for spy0dte/pb2
// Run: node spy0dte/pb2/test_pb2_mock.js
const assert = require("assert");
const { loadConfig } = require("./config");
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
const { createExitState, currentStopPct, stepExit } = require("./exits");
const { computeChange15m, fetchVixSnapshot } = require("./vix_feed");
const { PB2Engine, buildOsiSymbol } = require("./bot");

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
    this.seq = 1;
  }
  async place(o) {
    const id = `MOCK-ORD-${this.seq++}`;
    this.placed.push({ id, ...o });
    this.orderStatus[id] = { status: "NEW", filledQuantity: "0", averagePrice: "0" };
    return id;
  }
  async order(id) {
    return this.orderStatus[id] || { status: "NEW", filledQuantity: "0", averagePrice: "0" };
  }
  async cancel(id) {
    this.cancelled.push(id);
    this.orderStatus[id] = { status: "CANCELLED", filledQuantity: "0", averagePrice: "0" };
    return this.orderStatus[id];
  }
  async optionBid(sym) {
    return this.bids[sym] || { bid: 2.0, ask: 2.05 };
  }
}

async function runAll() {
  console.log("Running PB2 Public Bot Mock Test Suite...");

  // 1. Config safety defaults
  await test("config defaults to DRY-RUN (LIVE=false) and kill switch overrides LIVE", () => {
    const def = loadConfig({});
    assert.strictEqual(def.LIVE, false);
    assert.strictEqual(def.DRY_RUN, true);
    assert.strictEqual(def.ALLOC_PCT, 0.25);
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

  // 8. Delayed Break-Even Exit State Machine
  await test("Delayed BE: hard stop -50%, BE arms at +10% (not +7%), 5% step trail arms at +15%, EOD 15:25", () => {
    // Case A: +8% does NOT arm BE (no +7% BE floor), then -50% SL triggers
    const sA = createExitState({ entryPx: 2.00, entryMin: 20 });
    let r = stepExit(sA, { high: 2.16, low: 1.90, close: 2.05, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sA.beArmed, false);
    r = stepExit(sA, { high: 1.50, low: 0.98, close: 1.00, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_SL");
    assert.strictEqual(r.exitPx, 1.00);

    // Case B: +11% arms BE, drop to 2.00 exits EXIT_BE
    const sB = createExitState({ entryPx: 2.00, entryMin: 20 });
    r = stepExit(sB, { high: 2.22, low: 2.02, close: 2.18, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sB.beArmed, true);
    assert.strictEqual(sB.trailArmed, false);
    assert.strictEqual(currentStopPct(sB), 0.0);
    r = stepExit(sB, { high: 2.15, low: 1.99, close: 2.00, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_BE");
    assert.strictEqual(r.exitPx, 2.00);

    // Case C: +22% arms 5% step trail -> lock = (5*floor(22/5)-5)% = +15% -> drop below +15% exits EXIT_TRAIL
    const sC = createExitState({ entryPx: 2.00, entryMin: 20 });
    r = stepExit(sC, { high: 2.44, low: 2.10, close: 2.40, min: 21, etHHMM: "09:51" });
    assert.strictEqual(r.decision, "HOLD");
    assert.strictEqual(sC.trailArmed, true);
    assert.strictEqual(currentStopPct(sC), 0.15);
    r = stepExit(sC, { high: 2.38, low: 2.29, close: 2.30, min: 22, etHHMM: "09:52" });
    assert.strictEqual(r.decision, "EXIT_TRAIL");
    assert.strictEqual(r.exitPx, 2.30);

    // Case D: EOD flatten at 15:25 ET
    const sD = createExitState({ entryPx: 2.00, entryMin: 340 });
    r = stepExit(sD, { high: 2.05, low: 1.95, close: 2.04, min: 355, etHHMM: "15:25" });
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
    const cfg = loadConfig({ PB2_LIVE: "0", PB2_PAPER_EQUITY: "1500", PB2_MAX_ORDER_USD: "2500" });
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

    // Minute 22: huge +130% pop (high 3.85) -> arms trail at +125% lock (+125% of 332 = +415 > +25% of 1500 = +375!)
    await eng.onMinuteBar({
      min: 22,
      etHHMM: "09:52",
      spyBars,
      getOptionBar: () => ({ open: 2.00, high: 3.85, low: 1.95, close: 3.80 }),
    });
    assert.strictEqual(eng.position.trailArmed, true);

    // Minute 23: pulls back below +125% lock (3.735) -> exits EXIT_TRAIL, triggers +25% daily gain lock!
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
    const cfg = loadConfig({ PB2_LIVE: "1", PB2_MAX_ORDER_USD: "2500" });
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

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
