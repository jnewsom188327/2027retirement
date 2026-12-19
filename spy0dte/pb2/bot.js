// PB2 Public.com 0DTE Bot (Playbook 2: Balanced All-Weather + 25% Daily Gain Lock)
// Drop-in module for jnewsom188327/stoch-bot (reuses spy0dte/public.js, public_broker.js, vibe/core.js, vibe/live.js).
// Safety default: DRY-RUN / PAPER mode (PB2_LIVE=0). Real orders require explicit PB2_LIVE=1 and PB2_KILL_SWITCH!=1.
const fs = require("fs");
const path = require("path");
const { loadConfig } = require("./config");
const { emaSeries, evaluateReversalFilters, isOptionSweetSpot } = require("./filters");
const { computeSpyIndicators, detectPauseGoFlagAtBar } = require("./flag");
const { createExitState, stepExit } = require("./exits");
const { fetchVixSnapshot } = require("./vix_feed");

function round2(n) {
  return Math.max(0.01, Math.round(n * 100) / 100);
}

function etNow(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    weekday: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const h = Number(parts.hour === "24" ? 0 : parts.hour);
  const m = Number(parts.minute);
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hhmm: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
    hms: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${parts.second}`,
    minAfterOpen: h * 60 + m - (9 * 60 + 30),
  };
}

/**
 * 1-strike OTM 0DTE OSI symbol (matches spy0dte/marks.js contractFor & tlib.py pick 1otm).
 * Call: first whole strike > spot; Put: first whole strike < spot.
 */
function buildOsiSymbol(day, side, spot, root = "SPY") {
  const isCall = String(side).toLowerCase() === "call";
  const strike = isCall
    ? Math.floor(spot) + 1
    : Number.isInteger(spot)
      ? spot - 1
      : Math.floor(spot);
  const yymmdd = day.slice(2, 4) + day.slice(5, 7) + day.slice(8, 10);
  const cp = isCall ? "C" : "P";
  return `${root}${yymmdd}${cp}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

class PB2Engine {
  constructor({ cfg = loadConfig(), broker = null, log = () => {}, day = etNow().day, startEquity = null } = {}) {
    this.cfg = cfg;
    this.broker = broker;
    this.log = log;
    this.day = day;
    this.dayStartEquity = startEquity ?? cfg.PAPER_START_EQUITY;
    this.equity = this.dayStartEquity;
    this.dailyLocked = false;
    this.pendingBid = null;
    this.position = null;
    this.lastFlagBar = { call: -99, put: -99 };
    this.trades = [];
    this.events = [];
  }

  emit(event, data = {}) {
    const row = { at: etNow().hms, day: this.day, mode: this.cfg.LIVE ? "LIVE" : "PAPER", event, ...data };
    this.events.push(row);
    this.log(event, row);
    return row;
  }

  calcContracts(limitPx) {
    if (!Number.isFinite(limitPx) || limitPx <= 0) return 0;
    const budget = Math.min(this.equity * this.cfg.ALLOC_PCT, this.cfg.MAX_ORDER_USD);
    const raw = Math.floor(budget / (limitPx * 100));
    const cap = Number.isFinite(this.cfg.MAX_CONTRACTS) ? this.cfg.MAX_CONTRACTS : Infinity;
    return Math.max(0, Math.min(raw, cap));
  }

  canOpenNewTrade(minAfterOpen) {
    if (this.cfg.KILL_SWITCH) return { ok: false, why: "kill_switch" };
    if (this.dailyLocked) return { ok: false, why: "daily_gain_lock" };
    if (this.position) return { ok: false, why: "position_open" };
    if (this.pendingBid) return { ok: false, why: "pending_bid_open" };
    if (minAfterOpen < this.cfg.ENTRY_START_MIN || minAfterOpen > this.cfg.ENTRY_END_MIN) {
      return { ok: false, why: "outside_entry_window" };
    }
    return { ok: true, why: null };
  }

  async placeRestingBid(sig) {
    const gate = this.canOpenNewTrade(sig.min);
    if (!gate.ok) {
      this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: gate.why });
      return null;
    }

    const markPx = Number(sig.markPx);
    if (!Number.isFinite(markPx) || markPx < this.cfg.MIN_OPT_PX) {
      this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: "min_opt_px", markPx });
      return null;
    }

    const offset = sig.source === "pause_go_flag" ? this.cfg.FLAG_BID_OFFSET : this.cfg.REV_BID_OFFSET;
    const waitMin = sig.source === "pause_go_flag" ? this.cfg.FLAG_BID_WAIT_MIN : this.cfg.REV_BID_WAIT_MIN;
    const limitPx = round2(markPx * (1.0 - offset));
    const qty = this.calcContracts(limitPx);

    if (qty < 1) {
      this.emit("signal_skip", {
        source: sig.source,
        side: sig.side,
        setup: sig.setup,
        why: "size_lt_1",
        equity: this.equity,
        limitPx,
      });
      return null;
    }

    let orderId = `PAPER-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    if (this.cfg.LIVE) {
      if (!this.broker) throw new Error("PB2_LIVE=1 requires a broker instance");
      orderId = await this.broker.place({
        symbol: sig.symbol,
        side: "BUY",
        type: "LIMIT",
        qty,
        limit: limitPx,
        openClose: "OPEN",
      });
    }

    this.pendingBid = {
      orderId,
      symbol: sig.symbol,
      side: sig.side,
      source: sig.source,
      setup: sig.setup,
      qty,
      markPx,
      limitPx,
      placedMin: sig.min,
      waitMin,
      sweetSpot: isOptionSweetSpot(limitPx, this.cfg),
    };

    this.emit("bid_placed", {
      orderId,
      symbol: sig.symbol,
      side: sig.side,
      source: sig.source,
      setup: sig.setup,
      qty,
      markPx,
      limitPx,
      offsetPct: -(offset * 100),
      waitMin,
      sweetSpot: this.pendingBid.sweetSpot,
    });
    return this.pendingBid;
  }

  async cancelPendingBid(reason) {
    if (!this.pendingBid) return;
    const b = this.pendingBid;
    if (this.cfg.LIVE && this.broker) {
      try {
        await this.broker.cancel(b.orderId);
      } catch (err) {
        this.emit("bid_cancel_error", { orderId: b.orderId, err: String(err.message || err) });
      }
    }
    this.emit("bid_cancelled", { orderId: b.orderId, symbol: b.symbol, reason, placedMin: b.placedMin });
    this.pendingBid = null;
  }

  openPositionFromFill(fillPx, fillMin) {
    const b = this.pendingBid;
    this.pendingBid = null;
    this.position = createExitState({
      entryPx: fillPx,
      entryMin: fillMin,
      qty: b.qty,
      symbol: b.symbol,
      side: b.side,
      setup: b.setup,
      cfg: this.cfg,
    });
    this.position.source = b.source;
    this.position.sweetSpot = isOptionSweetSpot(fillPx, this.cfg);
    this.emit("entry_filled", {
      orderId: b.orderId,
      symbol: b.symbol,
      side: b.side,
      source: b.source,
      setup: b.setup,
      qty: b.qty,
      fillPx,
      fillMin,
      sweetSpot: this.position.sweetSpot,
    });
    return this.position;
  }

  async closePosition(exitResult, exitMin) {
    const pos = this.position;
    if (!pos) return null;

    let sellPx = round2(exitResult.exitPx);
    let orderId = `PAPER-EXIT-${Date.now()}`;

    if (this.cfg.LIVE && this.broker) {
      try {
        const q = await this.broker.optionBid(pos.symbol);
        if (q && q.bid > 0) sellPx = round2(q.bid);
      } catch {}
      orderId = await this.broker.place({
        symbol: pos.symbol,
        side: "SELL",
        type: "LIMIT",
        qty: pos.qty,
        limit: sellPx,
        openClose: "CLOSE",
      });
    }

    const retPct = sellPx / pos.entryPx - 1.0;
    const pnlUsd = (sellPx - pos.entryPx) * 100 * pos.qty;
    this.equity = Number((this.equity + pnlUsd).toFixed(2));

    const trade = {
      day: this.day,
      symbol: pos.symbol,
      side: pos.side,
      source: pos.source,
      setup: pos.setup,
      qty: pos.qty,
      entryMin: pos.entryMin,
      exitMin,
      entryPx: pos.entryPx,
      exitPx: sellPx,
      retPct: Number((retPct * 100).toFixed(2)),
      pnlUsd: Number(pnlUsd.toFixed(2)),
      decision: exitResult.decision,
      reason: exitResult.reason,
      highWaterPct: Number((pos.highWaterPct * 100).toFixed(2)),
      equityAfter: this.equity,
      orderId,
    };
    this.trades.push(trade);
    this.position = null;
    this.emit("position_closed", trade);

    const dayGainPct = this.dayStartEquity > 0 ? this.equity / this.dayStartEquity - 1.0 : 0;
    if (!this.dailyLocked && dayGainPct >= this.cfg.DAILY_GAIN_LOCK_PCT) {
      this.dailyLocked = true;
      this.emit("daily_gain_lock", {
        dayGainPct: Number((dayGainPct * 100).toFixed(2)),
        equity: this.equity,
        dayStartEquity: this.dayStartEquity,
      });
    }
    return trade;
  }

  /**
   * Process one closed 1-minute bar tick.
   * ctx = {
   *   min, etHHMM, spyBars, prevClose, open, callWall, putWall,
   *   vix1dChg15, vixChg15,
   *   rulebookSignals?: [{ side, matchedSetups, symbol?, markPx?, optBars? }],
   *   getOptionBar?: (symbol, min) => { open, high, low, close } | null,
   *   getOptionSeries?: (symbol) => number[] | null,
   * }
   */
  async onMinuteBar(ctx) {
    const { min, etHHMM, spyBars } = ctx;
    const isEod = (etHHMM && etHHMM >= this.cfg.FLAT_ET) || min >= this.cfg.FLAT_MIN;

    // 1. EOD hard flatten (15:25 ET)
    if (isEod) {
      if (this.pendingBid) {
        await this.cancelPendingBid("eod_flat");
      }
      if (this.position) {
        const bar = ctx.getOptionBar ? ctx.getOptionBar(this.position.symbol, min) : null;
        const px = bar && Number.isFinite(bar.close) ? bar.close : this.position.entryPx;
        const res = stepExit(this.position, { high: px, low: px, close: px, min, etHHMM }, this.cfg);
        await this.closePosition(res, min);
      }
      return;
    }

    // 2. Manage resting bid (check fill or 15-min expiry)
    if (this.pendingBid) {
      const b = this.pendingBid;
      const elapsed = min - b.placedMin;

      if (this.cfg.LIVE && this.broker) {
        const ord = await this.broker.order(b.orderId);
        if (ord.status === "FILLED") {
          const fillPx = Number(ord.averagePrice) > 0 ? Number(ord.averagePrice) : b.limitPx;
          this.openPositionFromFill(fillPx, min);
        } else if (ord.status === "CANCELLED" || ord.status === "REJECTED") {
          this.emit("bid_closed_by_broker", { orderId: b.orderId, status: ord.status, reason: ord.rejectReason });
          this.pendingBid = null;
        } else if (elapsed >= b.waitMin) {
          await this.cancelPendingBid("bid_expired_15m");
        }
      } else {
        // Paper / dry-run fill check on 1-min bar low
        const optBar = ctx.getOptionBar ? ctx.getOptionBar(b.symbol, min) : null;
        if (optBar && Number.isFinite(optBar.low) && optBar.low <= b.limitPx) {
          this.openPositionFromFill(b.limitPx, min);
        } else if (elapsed >= b.waitMin) {
          await this.cancelPendingBid("bid_expired_15m");
        }
      }
    }

    // 3. Manage open position with Delayed Break-Even Exit
    if (this.position && this.position.entryMin < min) {
      const optBar = ctx.getOptionBar ? ctx.getOptionBar(this.position.symbol, min) : null;
      if (optBar && Number.isFinite(optBar.close)) {
        const res = stepExit(this.position, { ...optBar, min, etHHMM }, this.cfg);
        if (res.decision !== "HOLD") {
          await this.closePosition(res, min);
        }
      }
    }

    // 4. Evaluate new entries only if flat & allowed
    const gate = this.canOpenNewTrade(min);
    if (!gate.ok) return;

    const ind = computeSpyIndicators(spyBars);
    const idx = spyBars.length - 1;
    const spyClose = ind.c[idx];
    const vwap = ind.vwap[idx];

    // 4a. Pruned Rulebook Reversal Signals (bid -8%, 15m wait)
    for (const sig of ctx.rulebookSignals || []) {
      const sym = sig.symbol || buildOsiSymbol(this.day, sig.side, spyClose, this.cfg.SYMBOL);
      const optBar = ctx.getOptionBar ? ctx.getOptionBar(sym, min) : null;
      const markPx = sig.markPx ?? (optBar ? optBar.close : null);
      const optCloses = ctx.getOptionSeries ? ctx.getOptionSeries(sym) : null;
      const optEma9 = optCloses && optCloses.length ? emaSeries(optCloses, 9)[optCloses.length - 1] : sig.optEma9 ?? null;

      const check = evaluateReversalFilters(
        {
          side: sig.side,
          matchedSetups: sig.matchedSetups,
          spyClose,
          prevClose: ctx.prevClose,
          open: ctx.open,
          vwap,
          callWall: ctx.callWall,
          putWall: ctx.putWall,
          vix1dChg15: ctx.vix1dChg15,
          vixChg15: ctx.vixChg15,
          optClose: markPx,
          optEma9,
        },
        this.cfg
      );

      if (!check.pass) {
        this.emit("filter_reject", {
          source: "rulebook",
          side: sig.side,
          matchedSetups: sig.matchedSetups,
          reasons: check.reasons,
          driveState: check.driveState,
        });
        continue;
      }

      const placed = await this.placeRestingBid({
        source: "rulebook",
        side: sig.side,
        setup: sig.matchedSetups.filter((s) => !this.cfg.DROP_SETUPS.includes(s)).join("+"),
        symbol: sym,
        markPx,
        min,
      });
      if (placed) return; // single-position lock
    }

    // 4b. Pause-and-Go Tight Flag Breakout (bid -5%, 15m wait)
    for (const side of ["call", "put"]) {
      if (idx - this.lastFlagBar[side] < this.cfg.FLAG.cooldownBars) continue;
      const hit = detectPauseGoFlagAtBar(spyBars, idx, side, ind, this.cfg);
      if (!hit) continue;
      this.lastFlagBar[side] = idx;

      const sym = buildOsiSymbol(this.day, side, spyClose, this.cfg.SYMBOL);
      const optBar = ctx.getOptionBar ? ctx.getOptionBar(sym, min) : null;
      const markPx = optBar ? optBar.close : null;
      const placed = await this.placeRestingBid({
        source: "pause_go_flag",
        side,
        setup: "pause_go_flag",
        symbol: sym,
        markPx,
        min,
      });
      if (placed) return;
    }
  }
}

function writeDailyArtifacts(engine, stateDir) {
  fs.mkdirSync(path.join(stateDir, "logs"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "summaries"), { recursive: true });

  const logPath = path.join(stateDir, "logs", `${engine.day}.jsonl`);
  const jsonl = engine.events.map((e) => JSON.stringify(e)).join("\n") + (engine.events.length ? "\n" : "");
  fs.writeFileSync(logPath, jsonl, "utf8");

  const statePath = path.join(stateDir, "state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        day: engine.day,
        mode: engine.cfg.LIVE ? "LIVE" : "PAPER",
        equity: engine.equity,
        dayStartEquity: engine.dayStartEquity,
        dailyLocked: engine.dailyLocked,
        tradesCount: engine.trades.length,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    "utf8"
  );

  const dayPct = engine.dayStartEquity > 0 ? ((engine.equity / engine.dayStartEquity - 1) * 100).toFixed(2) : "0.00";
  const wins = engine.trades.filter((t) => t.pnlUsd > 0).length;
  const title = `${engine.cfg.LIVE ? "LIVE" : "PAPER"} · ${engine.trades.length} trades · ${wins}W · ${dayPct}%`;
  const lines = [
    `# PB2 Public Bot Summary (${engine.day})`,
    `- **Mode:** ${engine.cfg.LIVE ? "LIVE" : "PAPER (DRY-RUN)"}`,
    `- **Equity:** $${engine.dayStartEquity.toFixed(2)} -> $${engine.equity.toFixed(2)} (${dayPct}%)`,
    `- **Daily +25% Lock Triggered:** ${engine.dailyLocked ? "YES" : "No"}`,
    `- **Trades:** ${engine.trades.length} (${wins} wins)`,
    "",
    "| Entry | Exit | Sym | Setup | Qty | Fill | Out | Ret% | P&L | Reason |",
    "|---:|---:|---|---|---:|---:|---:|---:|---:|---|",
    ...engine.trades.map(
      (t) =>
        `| +${t.entryMin}m | +${t.exitMin}m | ${t.symbol} | ${t.setup} | ${t.qty} | $${t.entryPx.toFixed(2)} | $${t.exitPx.toFixed(2)} | ${t.retPct}% | $${t.pnlUsd.toFixed(2)} | ${t.decision} |`
    ),
  ];
  fs.writeFileSync(path.join(stateDir, "summaries", `${engine.day}.title`), title, "utf8");
  fs.writeFileSync(path.join(stateDir, "summaries", `${engine.day}.md`), lines.join("\n") + "\n", "utf8");
}

function tryRequire(rel) {
  try {
    return require(rel);
  } catch {
    return null;
  }
}

async function runCli() {
  const cfg = loadConfig(process.env);
  const now = etNow();

  console.log(
    JSON.stringify({
      event: "pb2_boot",
      day: now.day,
      et: now.hms,
      mode: cfg.MODE,
      live: cfg.LIVE,
      dryRun: cfg.DRY_RUN,
      killSwitch: cfg.KILL_SWITCH,
      allocPct: cfg.ALLOC_PCT,
      maxOrderUsd: cfg.MAX_ORDER_USD,
      dailyGainLockPct: cfg.DAILY_GAIN_LOCK_PCT,
    })
  );

  if (cfg.KILL_SWITCH) {
    console.log("PB2_KILL_SWITCH is active — exiting without trading.");
    return;
  }

  const pubMod = tryRequire("../public");
  const brokerMod = tryRequire("../public_broker");
  const vibeCoreMod = tryRequire("../vibe/core");

  if (cfg.MODE === "check") {
    const vix = await fetchVixSnapshot();
    const rbExists = fs.existsSync(cfg.RULEBOOK_PATH);
    let brokerStatus = "not_configured";
    if (pubMod && brokerMod && cfg.PUBLIC_API_SECRET) {
      const api = new pubMod.PublicAPI(cfg.PUBLIC_API_SECRET, { accountId: cfg.ACCOUNT_ID });
      await api.auth();
      const broker = new brokerMod.PublicBroker(api);
      const acct = await broker.setup();
      const bp = await broker.optionsBuyingPower();
      brokerStatus = { accountLast4: acct.account.slice(-4), optionsBuyingPower: bp };
    }
    console.log(
      JSON.stringify(
        {
          event: "pb2_check_ok",
          live: cfg.LIVE,
          rulebookFound: rbExists,
          vibeCoreLoaded: !!vibeCoreMod,
          vix,
          broker: brokerStatus,
        },
        null,
        2
      )
    );
    return;
  }

  if (!process.env.FORCE && (now.weekday === "Sat" || now.weekday === "Sun")) {
    console.log("Weekend — exiting.");
    return;
  }
  if (!process.env.FORCE && (now.minAfterOpen < -30 || now.minAfterOpen > cfg.FLAT_MIN + 15)) {
    console.log(`Outside market window (${now.hms} ET) — exiting.`);
    return;
  }

  if (!pubMod || !brokerMod) {
    throw new Error("Missing ../public.js or ../public_broker.js — drop spy0dte/pb2 into the stoch-bot repo.");
  }

  const api = new pubMod.PublicAPI(cfg.PUBLIC_API_SECRET, { accountId: cfg.ACCOUNT_ID });
  await api.auth();
  const broker = new brokerMod.PublicBroker(api);
  await broker.setup();
  const startEq = cfg.LIVE ? await broker.optionsBuyingPower() : cfg.PAPER_START_EQUITY;

  const engine = new PB2Engine({
    cfg,
    broker,
    day: now.day,
    startEquity: startEq,
    log: (ev, row) => console.log(`${row.at} [${row.mode}] ${ev} ${JSON.stringify(row)}`),
  });

  // Main live/paper polling loop (runs until 15:25 ET flat)
  let lastProcessedMin = -1;
  while (true) {
    const t = etNow();
    if (t.minAfterOpen >= cfg.FLAT_MIN) {
      await engine.onMinuteBar({ min: t.minAfterOpen, etHHMM: t.hhmm, spyBars: [] });
      break;
    }
    if (t.minAfterOpen >= 0 && t.minAfterOpen > lastProcessedMin) {
      try {
        const [vix, spyQuoteMap] = await Promise.all([
          fetchVixSnapshot(),
          api.quotes([cfg.SYMBOL], "EQUITY"),
        ]);
        const q = spyQuoteMap && spyQuoteMap[cfg.SYMBOL];
        const last = q ? Number(q.last || q.ask || q.bid || 0) : 0;
        engine.emit("heartbeat", { min: t.minAfterOpen, spy: last, vix1dChg15: vix.vix1dChg15 });
        lastProcessedMin = t.minAfterOpen;
      } catch (err) {
        engine.emit("loop_error", { err: String(err.message || err) });
      }
    }
    await pubMod.sleep(cfg.POLL_MS);
  }

  writeDailyArtifacts(engine, cfg.STATE_DIR);
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error("PB2 fatal:", err);
    process.exit(1);
  });
}

module.exports = {
  PB2Engine,
  buildOsiSymbol,
  etNow,
  round2,
  writeDailyArtifacts,
};
