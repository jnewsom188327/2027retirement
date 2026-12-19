// Delayed Break-Even Exit State Machine (1:1 with run_master.py run_delayed_be)
// 100% of contracts ride (no half-sell at +10%, no +7% BE floor):
// - Hard stop: -50%
// - Break-even arms at +10% (stop moves to 0.0%)
// - 5% step trail arms at +15% (lock = (5 * floor(highWater% / 5) - 5)%)
// - Flatten at 15:25 ET (or max hold 120 min)
const { CONFIG } = require("./config");

function createExitState({ entryPx, entryMin = 0, qty = 1, symbol = "", side = "call", setup = "", cfg = CONFIG }) {
  if (!Number.isFinite(entryPx) || entryPx <= 0) {
    throw new Error("createExitState requires positive entryPx");
  }
  const d = cfg.DELAYED_BE;
  return {
    symbol,
    side,
    setup,
    qty,
    entryPx,
    entryMin,
    highWaterPct: 0.0,
    beArmed: false,
    trailArmed: false,
    trailFloorPct: -d.sl,
    sl: d.sl,
    beArm: d.beArm,
    trailArm: d.trailArm,
    trailStep: d.trailStep,
    closed: false,
    exitDecision: null,
    exitReason: null,
    exitPx: null,
    exitRetPct: null,
  };
}

function currentStopPct(state) {
  let stop = -state.sl;
  if (state.beArmed && !state.trailArmed) {
    stop = Math.max(stop, 0.0);
  }
  if (state.trailArmed) {
    const stepPct = state.trailStep * 100.0; // e.g., 5
    const lock = (stepPct * Math.floor((state.highWaterPct * 100.0) / stepPct) - stepPct) / 100.0;
    stop = Math.max(stop, lock);
  }
  return Number(stop.toFixed(6));
}

/**
 * Steps the exit state machine on a 1-minute option bar (or live quote where high=low=close=mark).
 * Returns { decision: "HOLD" | "EXIT_SL" | "EXIT_BE" | "EXIT_TRAIL" | "EXIT_EOD" | "EXIT_TIME", reason, stopPct, exitPx, retPct, state }
 */
function stepExit(state, bar, cfg = CONFIG) {
  if (state.closed) {
    return {
      decision: state.exitDecision,
      reason: state.exitReason,
      stopPct: state.trailFloorPct,
      exitPx: state.exitPx,
      retPct: state.exitRetPct,
      state,
    };
  }

  const high = Number(bar.high ?? bar.close);
  const low = Number(bar.low ?? bar.close);
  const close = Number(bar.close);
  const barMin = bar.min !== undefined ? bar.min : state.entryMin;
  const etHHMM = bar.etHHMM || null;

  // 1. EOD hard flatten (15:25 ET)
  const isEod =
    (etHHMM && etHHMM >= cfg.FLAT_ET) ||
    (bar.min !== undefined && bar.min >= cfg.FLAT_MIN);
  if (isEod) {
    const retPct = close / state.entryPx - 1.0;
    return finalize(state, "EXIT_EOD", `EOD flat at ${etHHMM || cfg.FLAT_ET}`, close, retPct);
  }

  // 2. Check current active stop level against bar low (matches run_delayed_be conservative ordering)
  const stopPct = currentStopPct(state);
  state.trailFloorPct = stopPct;
  const lowPct = low / state.entryPx - 1.0;
  const highPct = high / state.entryPx - 1.0;

  if (lowPct <= stopPct) {
    const stopPx = Math.max(0.01, Number((state.entryPx * (1.0 + stopPct)).toFixed(2)));
    if (state.trailArmed) {
      return finalize(
        state,
        "EXIT_TRAIL",
        `5% step trail hit at ${(stopPct * 100).toFixed(1)}% (HWM +${(state.highWaterPct * 100).toFixed(1)}%)`,
        stopPx,
        stopPct
      );
    }
    if (state.beArmed) {
      return finalize(
        state,
        "EXIT_BE",
        `Delayed BE floor hit at 0.0% (HWM +${(state.highWaterPct * 100).toFixed(1)}%)`,
        stopPx,
        stopPct
      );
    }
    return finalize(
      state,
      "EXIT_SL",
      `Hard stop hit at -${(state.sl * 100).toFixed(0)}%`,
      stopPx,
      stopPct
    );
  }

  // 3. Update high-water mark and arm BE / step trail for subsequent bars/ticks
  if (highPct > state.highWaterPct) {
    state.highWaterPct = highPct;
  }
  if (!state.beArmed && state.highWaterPct >= state.beArm) {
    state.beArmed = true;
  }
  if (!state.trailArmed && state.highWaterPct >= state.trailArm) {
    state.trailArmed = true;
  }
  state.trailFloorPct = currentStopPct(state);

  // 4. Max hold time exit (120 min)
  if (bar.min !== undefined && barMin - state.entryMin >= cfg.MAX_HOLD_MIN) {
    const retPct = close / state.entryPx - 1.0;
    return finalize(state, "EXIT_TIME", `Max hold ${cfg.MAX_HOLD_MIN}m reached`, close, retPct);
  }

  return {
    decision: "HOLD",
    reason: state.trailArmed
      ? `Trailing (floor ${(state.trailFloorPct * 100).toFixed(1)}%, HWM +${(state.highWaterPct * 100).toFixed(1)}%)`
      : state.beArmed
        ? `BE armed (floor 0.0%, HWM +${(state.highWaterPct * 100).toFixed(1)}%)`
        : `Open (stop -${(state.sl * 100).toFixed(0)}%, HWM +${(state.highWaterPct * 100).toFixed(1)}%)`,
    stopPct: state.trailFloorPct,
    exitPx: null,
    retPct: close / state.entryPx - 1.0,
    state,
  };
}

function finalize(state, decision, reason, exitPx, retPct) {
  state.closed = true;
  state.exitDecision = decision;
  state.exitReason = reason;
  state.exitPx = exitPx;
  state.exitRetPct = retPct;
  return {
    decision,
    reason,
    stopPct: state.trailFloorPct,
    exitPx,
    retPct,
    state,
  };
}

module.exports = {
  createExitState,
  currentStopPct,
  stepExit,
};
