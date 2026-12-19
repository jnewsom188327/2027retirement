// PB2 Public.com Bot Configuration (Playbook 2: Balanced All-Weather + 25% Daily Gain Lock)
// Dry-run / paper mode is ALWAYS the default. Real orders require PB2_LIVE=1 (and kill switch off).
const path = require("path");

function envIsSet(env, key) {
  const raw = env[key];
  return !(raw === undefined || raw === null || String(raw).trim() === "");
}

function numEnv(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseStrikeMode(raw) {
  const s = String(raw == null || raw === "" ? "atm" : raw).trim().toLowerCase();
  return s === "1otm" ? "1otm" : "atm";
}

/** Equity taper used when PB2_ALLOC_PCT is not explicitly set. */
function taperAllocPct(equity) {
  const eq = Number(equity);
  if (!Number.isFinite(eq) || eq < 2500) return 0.35;
  if (eq < 10000) return 0.25;
  return 0.15;
}

function effectiveAllocPct(cfg, equity) {
  if (cfg && cfg.ALLOC_PCT_EXPLICIT && Number.isFinite(cfg.ALLOC_PCT)) return cfg.ALLOC_PCT;
  return taperAllocPct(equity);
}

function boolEnv(env, key, fallback = false) {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const s = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function hhmmToMinAfterOpen(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m - (9 * 60 + 30);
}

function loadConfig(env = process.env) {
  const killSwitch = boolEnv(env, "PB2_KILL_SWITCH", false);
  const requestedLive = boolEnv(env, "PB2_LIVE", false);
  const live = requestedLive && !killSwitch;

  const entryStartET = env.PB2_ENTRY_START_ET || "09:45";
  const entryEndET = env.PB2_ENTRY_END_ET || "15:15";
  const flatET = env.PB2_FLAT_ET || "15:25";

  return {
    // Safety & execution mode
    LIVE: live,
    DRY_RUN: !live,
    KILL_SWITCH: killSwitch,
    MODE: String(env.MODE || "run").toLowerCase(), // "run" | "check"
    SYMBOL: String(env.PB2_SYMBOL || "SPY").toUpperCase(),

    // Session windows (America/New_York)
    ENTRY_START_ET: entryStartET,
    ENTRY_END_ET: entryEndET,
    FLAT_ET: flatET,
    ENTRY_START_MIN: hhmmToMinAfterOpen(entryStartET), // 15 (09:45 ET)
    ENTRY_END_MIN: hhmmToMinAfterOpen(entryEndET),     // 345 (15:15 ET)
    FLAT_MIN: hhmmToMinAfterOpen(flatET),              // 355 (15:25 ET)
    MAX_HOLD_MIN: numEnv(env, "PB2_MAX_HOLD_MIN", 120),

    // Position sizing & daily risk caps
    // Explicit PB2_ALLOC_PCT wins; otherwise size from current equity (35% / 25% / 15%).
    ALLOC_PCT_EXPLICIT: envIsSet(env, "PB2_ALLOC_PCT") && Number.isFinite(Number(env.PB2_ALLOC_PCT)),
    ALLOC_PCT: envIsSet(env, "PB2_ALLOC_PCT") ? numEnv(env, "PB2_ALLOC_PCT", 0.25) : null,
    STRIKE_MODE: parseStrikeMode(env.PB2_STRIKE_MODE),
    MAX_ORDER_USD: numEnv(env, "PB2_MAX_ORDER_USD", 2500),
    MAX_CONTRACTS: numEnv(env, "PB2_MAX_CONTRACTS", Infinity),
    MAX_CONCURRENT: 1,
    DAILY_GAIN_LOCK_PCT: numEnv(env, "PB2_DAILY_GAIN_LOCK_PCT", 0.25),
    PAPER_START_EQUITY: numEnv(env, "PB2_PAPER_EQUITY", 1500),

    // Pruned rulebook (drop the 3 consistent drags from the 38-setup Master Matrix)
    DROP_SETUPS: ["go_dot_call", "go_dot_call_bid", "call_pane_trend"],

    // Resting limit bid offsets & waits
    REV_BID_OFFSET: numEnv(env, "PB2_REV_BID_OFFSET", 0.08),   // -8% under mark
    REV_BID_WAIT_MIN: numEnv(env, "PB2_REV_BID_WAIT_MIN", 15), // 15-min wait
    FLAG_BID_OFFSET: numEnv(env, "PB2_FLAG_BID_OFFSET", 0.05), // -5% under mark
    FLAG_BID_WAIT_MIN: numEnv(env, "PB2_FLAG_BID_WAIT_MIN", 15),

    // Delayed Break-Even + Fluid Profit Trail (100% riding, no half-sell at +10%, no +7% BE floor)
    DELAYED_BE: {
      sl: numEnv(env, "PB2_SL_PCT", 0.50),
      beArm: numEnv(env, "PB2_BE_ARM_PCT", 0.10),
      trailArm: numEnv(env, "PB2_TRAIL_ARM_PCT", 0.15),
      trailGb: numEnv(env, "PB2_TRAIL_GB", 0.05),
      trailTighten: numEnv(env, "PB2_TRAIL_TIGHTEN", 0.02),
      trailGbMin: numEnv(env, "PB2_TRAIL_GB_MIN", 0.02),
      convFallback: numEnv(env, "PB2_TRAIL_CONV_FALLBACK", 0.3),
      atrFallback: numEnv(env, "PB2_TRAIL_ATR_FALLBACK", 0.05),
    },

    // VIX1D / VIX put filter (15-min change)
    VIX1D_PUT_DROP: numEnv(env, "PB2_VIX1D_PUT_DROP", -0.28),
    VIX_PUT_DROP: numEnv(env, "PB2_VIX_PUT_DROP", -0.33),

    // Smart Filter (Drive Guard + GEX wall proximity)
    DRIVE_PCT_PREV: numEnv(env, "PB2_DRIVE_PCT_PREV", 0.40),
    DRIVE_PCT_OPEN: numEnv(env, "PB2_DRIVE_PCT_OPEN", 0.35),
    WALL_PROX_USD: numEnv(env, "PB2_WALL_PROX_USD", 1.50),

    // Pause-and-Go Tight Flag Breakout parameters (1:1 with detect.py / tlib.py)
    FLAG: {
      strongOffUsd: 1.50,
      strongOffPct: 0.50,
      pauseMin: 5,
      pauseMax: 12,
      impulseMin: 10,
      impulseMax: 25,
      legMinUsd: 1.50,
      legMinPct: 0.40,
      retrMin: -0.05,
      retrMax: 0.35,
      maxRangeRatio: 1.0,
      cooldownBars: 5,
    },

    // Contract pricing & sweet-spot telemetry
    MIN_OPT_PX: numEnv(env, "PB2_MIN_OPT_PX", 0.30),
    SWEET_SPOT_MIN: 1.50,
    SWEET_SPOT_MAX: 2.25,

    // Broker & paths (matches stoch-bot env var names; never hardcode secrets)
    ACCOUNT_ID: env.PUBLIC_ACCOUNT_ID || "",
    PUBLIC_API_SECRET: env.PUBLIC_API_SECRET || "",
    RULEBOOK_PATH: env.PB2_RULEBOOK || path.join(__dirname, "..", "vibe", "rulebook.json"),
    STATE_DIR: env.PB2_STATE_DIR || path.join(__dirname, "state"),
    POLL_MS: numEnv(env, "PB2_POLL_MS", 5000),
  };
}

const CONFIG = loadConfig();

module.exports = {
  CONFIG,
  loadConfig,
  hhmmToMinAfterOpen,
  envIsSet,
  parseStrikeMode,
  taperAllocPct,
  effectiveAllocPct,
};
