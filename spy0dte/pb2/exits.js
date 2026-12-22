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

// Quote-arm timing guard (Dec 22, 2026 fix).
// quoteArmLevel[i] = the active stop level that was in force DURING minute i, i.e. the level set by quotes
// seen before minute i started. Minute keys are minutes after 9:30 ET (the live loop's t.minAfterOpen, and
// the option bar start minute). Minute i runs from second i*60 to i*60+60.
function quoteLevelAtMinute(state, minute) {
  const lv = state.quoteArmLevel;
  if (!lv || !Number.isFinite(minute)) return null;
  let best = null;
  let bestKey = -Infinity;
  for (const k of Object.keys(lv)) {
    const kk = Number(k);
    if (kk <= minute && kk > bestKey && lv[k] != null) {
      bestKey = kk;
      best = lv[k];
    }
  }
  return best;
}

/**
 * Called once per intra-minute quote poll (even when the quote did not raise anything).
 * clockMin: the live loop clock minute (minutes after 9:30) during which the poll happens.
 * barLagMin: how many minutes behind the clock the latest closed option bar is. The live loop runs a few
 *   seconds after each minute starts and Public's just-closed bar is usually not published yet, so the
 *   latest closed option bar is the one that started two minutes before the clock minute (lag 2; this
 *   reproduces all six Dec 21 live exits). Pass 1 if Public ever returns the just-closed bar reliably.
 * Records, for the NEXT minute, the stop level in force now, and keeps the lowest quote price seen in each
 * minute (after any quote arming) so the closed-bar check can test prices that came after the arming.
 */
function recordQuotePoll(state, clockMin, px, barLagMin = 2) {
  if (!state || state.closed || !Number.isFinite(clockMin)) return;
  if (!state.quoteArmLevel) state.quoteArmLevel = {};
  if (!state.quoteMinuteLow) state.quoteMinuteLow = {};
  if (Number.isFinite(barLagMin) && barLagMin >= 1) state.barLagMin = barLagMin;
  state.quoteArmLevel[String(clockMin + 1)] = currentStopPct(state);
  const keys = Object.keys(state.quoteArmLevel);
  if (keys.length > 240) {
    keys.map(Number).sort((a, b) => a - b).slice(0, keys.length - 240).forEach((k) => delete state.quoteArmLevel[String(k)]);
  }
  const price = Number(px);
  const stopNow = currentStopPct(state);
  const raisedNow = state.quoteGuardStop != null && stopNow > state.quoteGuardStop + 1e-9;
  if (raisedNow) {
    // The stop was just raised by this quote: lows earlier in this minute came before the arming. Restart
    // this minute's post-arming low from the next poll.
    delete state.quoteMinuteLow[String(clockMin)];
  }
  state.quoteGuardStop = stopNow;
  if (!raisedNow && Number.isFinite(price) && price > 0) {
    const k = String(clockMin);
    const prev = state.quoteMinuteLow[k];
    state.quoteMinuteLow[k] = prev == null ? price : Math.min(prev, price);
    const lk = Object.keys(state.quoteMinuteLow);
    if (lk.length > 240) {
      lk.map(Number).sort((a, b) => a - b).slice(0, lk.length - 240).forEach((kk) => delete state.quoteMinuteLow[String(kk)]);
    }
  }
}

/**
 * Stop check for a position whose BE / trail was armed (or whose trail was raised) by an intra-minute quote.
 * Only used when the normal whole-bar-low check would exit and the level in force during the checked bar
 * was lower than the current stop (i.e. a quote raised the stop during or after that bar).
 * Returns an exit result, or null to hold.
 */
function quoteGuardStopCheck(state, { barMin, close, stopPct }) {
  const hardStop = -state.sl;
  const lows = state.quoteMinuteLow || {};
  const pct = (p) => p / state.entryPx - 1.0;
  const exitAt = (level, why) => {
    const stopPx = Math.max(0.01, Number((state.entryPx * (1.0 + level)).toFixed(2)));
    if (state.trailArmed) {
      return finalize(state, "EXIT_TRAIL", `Fluid trail hit at ${(level * 100).toFixed(1)}% (HWM +${(state.highWaterPct * 100).toFixed(1)}%, quote-armed; ${why})`, stopPx, level);
    }
    return finalize(state, "EXIT_BE", `Delayed BE floor hit at ${(level * 100).toFixed(1)}% (HWM +${(state.highWaterPct * 100).toFixed(1)}%, quote-armed; ${why})`, stopPx, level);
  };

  // Minutes whose quotes are known to have happened after this bar closed: from the bar end up to the
  // latest minute that has a recorded quote. The processing clock is about barMin + lag.
  const seen = Object.keys(lows).map(Number);
  const lastMin = seen.length ? Math.max(...seen) : -Infinity;
  if (lastMin >= barMin + 1) {
    for (let m = barMin + 1; m <= lastMin; m++) {
      const q = lows[String(m)];
      if (q == null) continue;
      // Level in force at the END of minute m (after its polls). Recorded post-arming lows in minute m all
      // came after the latest stop raise in that minute, so this is the level they were exposed to.
      const lvlThen = state.quoteArmLevel[String(m + 1)] != null ? state.quoteArmLevel[String(m + 1)] : quoteLevelAtMinute(state, m);
      if (lvlThen == null || lvlThen <= hardStop) continue; // nothing armed by quotes yet in that minute
      if (pct(q) <= lvlThen) return exitAt(lvlThen, `post-arming quote low ${q} in minute ${m}`);
    }
    return null;
  }

  // No quotes after the bar: fall back to the bar close, and only if the bar was entirely after the arming.
  const lvlAtBarStart = quoteLevelAtMinute(state, barMin);
  if (lvlAtBarStart != null && lvlAtBarStart >= stopPct - 1e-9 && pct(close) <= stopPct) {
    return exitAt(stopPct, "bar close after arming");
  }
  return null;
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

  // The -50% hard stop keeps its old whole-bar-low behavior even after a quote arming.
  if (lowPct <= stopPct && stopPct > -state.sl && lowPct > -state.sl && state.quoteArmLevel) {
    // A quote armed BE / trail (or raised the trail). Do not trigger the new stop from a bar low that may
    // have happened before the arming: use the stop level that was in force during the checked bar, and
    // otherwise only prices seen after the bar (quotes), or the bar close if the bar is fully post-arming.
    const lvlDuringBar = quoteLevelAtMinute(state, barMin);
    const barFullyAfterArming = lvlDuringBar != null && lvlDuringBar >= stopPct - 1e-9;
    if (!barFullyAfterArming) {
      if (lvlDuringBar != null && lvlDuringBar > -state.sl && lowPct <= lvlDuringBar) {
        // The stop that was already active during this bar was hit by this bar's low (old behavior).
        const stopPx = Math.max(0.01, Number((state.entryPx * (1.0 + lvlDuringBar)).toFixed(2)));
        if (lvlDuringBar > 0) {
          return finalize(state, "EXIT_TRAIL", `Fluid trail hit at ${(lvlDuringBar * 100).toFixed(1)}% (level in force during bar; HWM +${(state.highWaterPct * 100).toFixed(1)}%)`, stopPx, lvlDuringBar);
        }
        return finalize(state, "EXIT_BE", `Delayed BE floor hit at 0.0% (level in force during bar; HWM +${(state.highWaterPct * 100).toFixed(1)}%)`, stopPx, lvlDuringBar);
      }
      const guarded = quoteGuardStopCheck(state, { barMin, close, stopPct });
      if (guarded) return guarded;
      // Hold: the low belongs (or may belong) to price before the quote arming.
    } else if (lowPct <= stopPct) {
      const stopPx = Math.max(0.01, Number((state.entryPx * (1.0 + stopPct)).toFixed(2)));
      if (state.trailArmed) {
        return finalize(state, "EXIT_TRAIL", `Fluid trail hit at ${(stopPct * 100).toFixed(1)}% (HWM +${(state.highWaterPct * 100).toFixed(1)}%, gb ${(Number(state.gb || 0) * 100).toFixed(1)}%, conv ${Number(state.conv || 0).toFixed(2)})`, stopPx, stopPct);
      }
      return finalize(state, "EXIT_BE", `Delayed BE floor hit at 0.0% (HWM +${(state.highWaterPct * 100).toFixed(1)}%)`, stopPx, stopPct);
    }
  } else if (lowPct <= stopPct) {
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

/**
 * Intra-minute quote arming (Dec 22, 2026). Raises the high-water mark and arms BE / Fluid Profit Trail
 * from a live quote price exactly as stepExit does from a bar high, for the time between closed bars.
 * Never exits, never finalizes, never checks a stop, and never adds the quote to optBars, so a quote
 * dip cannot sell and conviction is unchanged. The once-a-minute closed-bar stepExit still decides exits.
 * Returns { raised, armedBE, armedTrail, quotePct }.
 */
function armFromQuotePrice(state, px, cfg = CONFIG) {
  const out = { raised: false, armedBE: false, armedTrail: false, quotePct: null };
  if (!state || state.closed) return out;
  const price = Number(px);
  if (!Number.isFinite(price) || price <= 0 || !(state.entryPx > 0)) return out;
  const pct = price / state.entryPx - 1.0;
  out.quotePct = pct;
  if (!(pct > state.highWaterPct)) return out;
  state.highWaterPct = pct;
  out.raised = true;
  if (!state.beArmed && state.highWaterPct >= state.beArm) {
    state.beArmed = true;
    out.armedBE = true;
  }
  if (!state.trailArmed && state.highWaterPct >= state.trailArm) {
    state.trailArmed = true;
    out.armedTrail = true;
  }
  if (state.trailArmed) {
    ratchetTrail(state, cfg);
  } else {
    state.trailFloorPct = currentStopPct(state);
  }
  return out;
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
  armFromQuotePrice,
  recordQuotePoll,
  quoteLevelAtMinute,
};
