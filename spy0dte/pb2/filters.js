// Pure, unit-tested PB2 signal & context filters (1:1 with run_master.py / tlib.py)
const { CONFIG } = require("./config");

function emaSeries(values, period) {
  const alpha = 2.0 / (period + 1.0);
  const out = [];
  let e = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      out.push(e);
      continue;
    }
    e = e === null ? v : alpha * v + (1.0 - alpha) * e;
    out.push(e);
  }
  return out;
}

function vwapSeries(bars) {
  let cpv = 0.0;
  let cv = 0.0;
  const out = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const vol = b.volume && b.volume > 0 ? b.volume : 1.0;
    const tp = (b.high + b.low + b.close) / 3.0;
    cpv += tp * vol;
    cv += vol;
    out.push(cpv / cv);
  }
  return out;
}

/**
 * Causal SPY drive state at bar close.
 * drive_up:   close > vwap && (pctFromPrev >= +0.40% || pctFromOpen >= +0.35%)
 * drive_down: close < vwap && (pctFromPrev <= -0.40% || pctFromOpen <= -0.35%)
 */
function getDriveState(spyClose, prevClose, open, vwap, cfg = CONFIG) {
  if (![spyClose, prevClose, open, vwap].every(Number.isFinite) || prevClose <= 0 || open <= 0) {
    return "neutral";
  }
  const fp = (spyClose / prevClose - 1.0) * 100.0;
  const fo = (spyClose / open - 1.0) * 100.0;
  if (spyClose > vwap && (fp >= cfg.DRIVE_PCT_PREV || fo >= cfg.DRIVE_PCT_OPEN)) {
    return "drive_up";
  }
  if (spyClose < vwap && (fp <= -cfg.DRIVE_PCT_PREV || fo <= -cfg.DRIVE_PCT_OPEN)) {
    return "drive_down";
  }
  return "neutral";
}

/**
 * Smart Filter (Drive Guard):
 * On drive_up, block counter-trend puts unless within +/- WALL_PROX_USD ($1.50) of callWall.
 * On drive_down, block counter-trend calls unless within +/- WALL_PROX_USD ($1.50) of putWall.
 * If the relevant GEX wall is missing/null during a drive, counter-trend is skipped.
 */
function passesSmartFilter(side, driveState, spyClose, callWall, putWall, cfg = CONFIG) {
  const s = String(side || "").toLowerCase();
  const prox = cfg.WALL_PROX_USD;
  if (driveState === "drive_up" && s === "put") {
    if (callWall === null || callWall === undefined || !Number.isFinite(callWall)) return false;
    return Math.abs(spyClose - callWall) <= prox;
  }
  if (driveState === "drive_down" && s === "call") {
    if (putWall === null || putWall === undefined || !Number.isFinite(putWall)) return false;
    return Math.abs(spyClose - putWall) <= prox;
  }
  return true;
}

/**
 * VIX1D Put Filter:
 * Calls always pass.
 * Puts require 15-min VIX1D change < -0.28 (or fallback 15-min VIX change < -0.33 if VIX1D unavailable).
 */
function passesVix1dPutFilter(side, vix1dChg15, vixChg15 = null, cfg = CONFIG) {
  const s = String(side || "").toLowerCase();
  if (s === "call") return true;
  if (vix1dChg15 !== null && vix1dChg15 !== undefined && Number.isFinite(vix1dChg15)) {
    return vix1dChg15 < cfg.VIX1D_PUT_DROP;
  }
  if (vixChg15 !== null && vixChg15 !== undefined && Number.isFinite(vixChg15)) {
    return vixChg15 < cfg.VIX_PUT_DROP;
  }
  return false;
}

/**
 * Option 9 EMA Chase Filter:
 * Skip with-trend entries when the option contract is already above its 9 EMA.
 */
function passesOptionEma9ChaseFilter(side, driveState, optClose, optEma9) {
  const s = String(side || "").toLowerCase();
  const isWithTrend =
    (driveState === "drive_up" && s === "call") ||
    (driveState === "drive_down" && s === "put");
  if (!isWithTrend) return true;
  if (optClose === null || optClose === undefined || optEma9 === null || optEma9 === undefined) {
    return true;
  }
  if (!Number.isFinite(optClose) || !Number.isFinite(optEma9)) return true;
  return !(optClose > optEma9);
}

/**
 * Pruned Rulebook Filter:
 * Signal must have at least one matched setup that is NOT in DROP_SETUPS.
 */
function passesPrunedRulebook(matchedSetups, cfg = CONFIG) {
  if (!Array.isArray(matchedSetups) || matchedSetups.length === 0) return false;
  const drop = new Set(cfg.DROP_SETUPS || []);
  return matchedSetups.some((s) => !drop.has(s));
}

function isOptionSweetSpot(price, cfg = CONFIG) {
  return Number.isFinite(price) && price >= cfg.SWEET_SPOT_MIN && price <= cfg.SWEET_SPOT_MAX;
}

function evaluateReversalFilters(ctx, cfg = CONFIG) {
  const driveState =
    ctx.driveState ||
    getDriveState(ctx.spyClose, ctx.prevClose, ctx.open, ctx.vwap, cfg);

  const reasons = [];
  if (!passesPrunedRulebook(ctx.matchedSetups, cfg)) reasons.push("pruned_rulebook");
  if (!passesSmartFilter(ctx.side, driveState, ctx.spyClose, ctx.callWall, ctx.putWall, cfg)) {
    reasons.push("smart_filter");
  }
  if (!passesVix1dPutFilter(ctx.side, ctx.vix1dChg15, ctx.vixChg15, cfg)) {
    reasons.push("vix1d_put_filter");
  }
  if (!passesOptionEma9ChaseFilter(ctx.side, driveState, ctx.optClose, ctx.optEma9)) {
    reasons.push("opt_ema9_chase");
  }
  if (Number.isFinite(ctx.optClose) && ctx.optClose < cfg.MIN_OPT_PX) {
    reasons.push("min_opt_px");
  }

  return {
    pass: reasons.length === 0,
    reasons,
    driveState,
    sweetSpot: isOptionSweetSpot(ctx.optClose, cfg),
  };
}

module.exports = {
  emaSeries,
  vwapSeries,
  getDriveState,
  passesSmartFilter,
  passesVix1dPutFilter,
  passesOptionEma9ChaseFilter,
  passesPrunedRulebook,
  isOptionSweetSpot,
  evaluateReversalFilters,
};
