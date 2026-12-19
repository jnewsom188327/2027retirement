// Delayed Break-Even + Fluid Profit Trail (100% of contracts ride).
// - Hard stop: -50%
// - Break-even arms at +10% (stop moves to 0.0%)
// - Fluid Profit Trail arms at +15%: continuous giveback under the high-water mark
//   (5% when green ATR + fractal conviction is strong, tightening smoothly toward ~3% as momentum fades)
// - Flatten at 15:25 ET (or max hold 120 min)
const { CONFIG } = require("./config");

function clip(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function normalizeBar(bar) {
  if (!bar) return null;
  const open = num(bar.open ?? bar.close);
  const high = num(bar.high ?? bar.close);
  const low = num(bar.low ?? bar.close);
  const close = num(bar.close);
  if (open == null || high == null || low == null || close == null) return null;
  if (high < low) return null;
  return { open, high, low, close, min: bar.min };
}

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
    trailStop: null,
    conv: d.convFallback,
    gb: d.trailGb,
    optBars: [],
    sl: d.sl,
    beArm: d.beArm,
    trailArm: d.trailArm,
    trailGb: d.trailGb,
    trailTighten: d.trailTighten,
    trailGbMin: d.trailGbMin,
    closed: false,
    exitDecision: null,
    exitReason: null,
    exitPx: null,
    exitRetPct: null,
  };
}

/**
 * Live conviction in [-1, +1] from closed option 1-minute OHLC bars.
 * Fewer than 2 closed bars → conv = 0.3 so the trail stays at the 5% base giveback.
 */
function computeConviction(bars, cfg = CONFIG) {
  const d = cfg.DELAYED_BE || CONFIG.DELAYED_BE;
  const clean = (bars || []).map(normalizeBar).filter(Boolean);
  if (clean.length < 2) {
    return { conv: d.convFallback, atr5: 0, frac: 0, fallback: true };
  }

  const last5 = clean.slice(-5);
  let gSum = 0;
  let rSum = 0;
  for (const b of last5) {
    const s = Math.abs(b.close - b.open) + 0.5 * (b.high - b.low);
    if (b.close >= b.open) gSum += s;
    else rSum += s;
  }
  const gs = gSum / 5;
  const rs = rSum / 5;
  const atr5 = gs + rs > 0 ? (gs - rs) / (gs + rs) : 0;

  const n = clean.length;
  const w = Math.min(3, Math.floor(n / 2));
  let frac = 0;
  if (w >= 1) {
    const now = clean.slice(-w);
    const prev = clean.slice(-2 * w, -w);
    const loNow = Math.min(...now.map((b) => b.low));
    const loPrev = Math.min(...prev.map((b) => b.low));
    const hiNow = Math.max(...now.map((b) => b.high));
    const hiPrev = Math.max(...prev.map((b) => b.high));
    const atrWin = clean.slice(-Math.min(5, n));
    let atr = atrWin.reduce((a, b) => a + (b.high - b.low), 0) / atrWin.length;
    if (!(atr > 0)) atr = d.atrFallback;
    frac = clip(((loNow - loPrev) + (hiNow - hiPrev)) / (2 * atr) / 1.5, -1, 1);
  }

  const conv = clip((1.0 * atr5 + 0.5 * frac) / 1.5, -1, 1);
  return { conv, atr5, frac, fallback: false };
}

function fluidGiveback(conv, cfg = CONFIG) {
  const d = cfg.DELAYED_BE || CONFIG.DELAYED_BE;
  let gb = d.trailGb;
  if (conv < 0.3) {
    gb -= d.trailTighten * Math.min(1.0, (0.3 - conv) / 1.3);
  }
  return Math.max(d.trailGbMin, gb);
}

function ratchetTrail(state, cfg = CONFIG) {
  const { conv } = computeConviction(state.optBars, cfg);
  const gb = fluidGiveback(conv, cfg);
  const lvl = Math.max(0.0, state.highWaterPct - gb);
  state.conv = conv;
  state.gb = gb;
  state.trailStop = state.trailStop == null ? lvl : Math.max(state.trailStop, lvl);
  state.trailFloorPct = Math.max(0.0, state.trailStop);
  return state.trailStop;
}

function currentStopPct(state) {
  let stop = -state.sl;
  if (state.beArmed && !state.trailArmed) {
    stop = Math.max(stop, 0.0);
  }
  if (state.trailArmed) {
    const trail = state.trailStop == null ? Math.max(0.0, state.highWaterPct - (state.gb || state.trailGb || 0.05)) : state.trailStop;
    stop = Math.max(0.0, trail);
  }
  return Number(stop.toFixed(6));
}

function pushClosedOptionBar(state, bar) {
  const nb = normalizeBar(bar);
  if (!nb) return state.optBars;
  const last = state.optBars[state.optBars.length - 1];
  if (last && last.min !== undefined && nb.min !== undefined && last.min === nb.min) {
    state.optBars[state.optBars.length - 1] = nb;
  } else {
    state.optBars.push(nb);
  }
  if (state.optBars.length > 120) state.optBars = state.optBars.slice(-120);
  return state.optBars;
}

/**
 * Steps the exit state machine on a 1-minute option bar (or live quote where high=low=close=mark).
 * Stop is checked against this bar first; high-water, BE/trail arming, and Fluid Profit Trail
 * ratchet apply for subsequent bars. Closed option OHLC is appended after a HOLD so conviction
 * uses finished bars only.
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

  if (![high, low, close].every(Number.isFinite) || close <= 0 || state.entryPx <= 0) {
    return {
      decision: "HOLD",
      reason: "stale_or_invalid_option_bar",
      stopPct: currentStopPct(state),
      exitPx: null,
      retPct: null,
      state,
    };
  }

  // 1. EOD hard flatten (15:25 ET)
  const isEod =
    (etHHMM && etHHMM >= cfg.FLAT_ET) ||
    (bar.min !== undefined && bar.min >= cfg.FLAT_MIN);
  if (isEod) {
    const retPct = close / state.entryPx - 1.0;
    return finalize(state, "EXIT_EOD", `EOD flat at ${etHHMM || cfg.FLAT_ET}`, close, retPct);
  }

  // 2. Check current active stop level against bar low (conservative: this bar's high cannot raise the stop first)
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
        `Fluid trail hit at ${(stopPct * 100).toFixed(1)}% (HWM +${(state.highWaterPct * 100).toFixed(1)}%, gb ${(Number(state.gb || 0) * 100).toFixed(1)}%, conv ${Number(state.conv || 0).toFixed(2)})`,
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

  // 3. Update high-water mark and arm BE / Fluid Profit Trail for subsequent bars
  if (highPct > state.highWaterPct) {
    state.highWaterPct = highPct;
  }
  if (!state.beArmed && state.highWaterPct >= state.beArm) {
    state.beArmed = true;
  }
  if (!state.trailArmed && state.highWaterPct >= state.trailArm) {
    state.trailArmed = true;
  }

  pushClosedOptionBar(state, { ...bar, high, low, close, open: bar.open ?? close });
  if (state.trailArmed) {
    ratchetTrail(state, cfg);
  } else {
    state.trailFloorPct = currentStopPct(state);
  }

  // 4. Max hold time exit (120 min)
  if (bar.min !== undefined && barMin - state.entryMin >= cfg.MAX_HOLD_MIN) {
    const retPct = close / state.entryPx - 1.0;
    return finalize(state, "EXIT_TIME", `Max hold ${cfg.MAX_HOLD_MIN}m reached`, close, retPct);
  }

  return {
    decision: "HOLD",
    reason: state.trailArmed
      ? `Fluid trail (floor ${(state.trailFloorPct * 100).toFixed(1)}%, HWM +${(state.highWaterPct * 100).toFixed(1)}%, gb ${(state.gb * 100).toFixed(1)}%, conv ${state.conv.toFixed(2)})`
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
  computeConviction,
  fluidGiveback,
  ratchetTrail,
  pushClosedOptionBar,
};
