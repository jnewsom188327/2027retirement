// PB2 Public.com 0DTE Bot (Playbook 2: Balanced All-Weather + 25% Daily Gain Lock + Fluid Profit Trail)
// Safety default: DRY-RUN / PAPER mode (PB2_LIVE=0). Real orders require explicit PB2_LIVE=1 and PB2_KILL_SWITCH!=1.
const fs = require("fs");
const path = require("path");
const { loadConfig, effectiveAllocPct } = require("./config");
const { emaSeries, evaluateReversalFilters, isOptionSweetSpot } = require("./filters");
const { computeSpyIndicators, detectPauseGoFlagAtBar } = require("./flag");
const { createExitState, stepExit, pushClosedOptionBar, armFromQuotePrice, currentStopPct, recordQuotePoll } = require("./exits");
const { fetchVixSnapshot } = require("./vix_feed");

const NYSE_HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
const NYSE_EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

function round2(n) {
  return Math.max(0.01, Math.round(n * 100) / 100);
}

/** Penny ticks under $3, nickel ticks at $3+. Returns null for non-positive / non-finite prices. */
function roundOptionTick(n) {
  const px = Number(n);
  if (!Number.isFinite(px) || px <= 0) return null;
  if (px >= 3) return Number((Math.max(0.05, Math.round(px / 0.05) * 0.05)).toFixed(2));
  return Number(Math.max(0.01, Math.round(px * 100) / 100).toFixed(2));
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

function isWeekend(weekday) {
  return weekday === "Sat" || weekday === "Sun";
}

function isNyseHoliday(day) {
  return NYSE_HOLIDAYS.has(day);
}

function sessionFlatMin(day, cfg) {
  if (NYSE_EARLY_CLOSE.has(day)) return 12 * 60 + 25 - (9 * 60 + 30); // 12:25 ET
  return cfg.FLAT_MIN;
}

function sessionFlatEt(day, cfg) {
  return NYSE_EARLY_CLOSE.has(day) ? "12:25" : cfg.FLAT_ET;
}

/** Today-only resting-bid cancel. Off on every America/New_York date except 2026-12-22. */
const BID_CANCEL_CLOSE_BELOW_MARK_3PCT_DAY = "2026-12-22";

function bidCancelCloseBelowMark3pctEnabled(day) {
  return String(day || "") === BID_CANCEL_CLOSE_BELOW_MARK_3PCT_DAY;
}

function validQuote(q) {
  if (!q) return null;
  const bid = Number(q.bid);
  const ask = Number(q.ask);
  const last = Number(q.last ?? q.close ?? q.mark);
  const bidOk = Number.isFinite(bid) && bid > 0;
  const askOk = Number.isFinite(ask) && ask > 0;
  if (bidOk && askOk && ask < bid) return null;
  if (bidOk && askOk && ask - bid > Math.max(0.50, bid * 0.50)) return null;
  const mid = bidOk && askOk ? (bid + ask) / 2 : bidOk ? bid : askOk ? ask : Number.isFinite(last) && last > 0 ? last : null;
  if (!(mid > 0)) return null;
  return { bid: bidOk ? bid : mid, ask: askOk ? ask : mid, last: Number.isFinite(last) && last > 0 ? last : mid, mid };
}

/**
 * Price used to arm BE / trail from a live option quote (intra-minute).
 * Prefers the last trade (closest to the candle high). Falls back to the mid only when no last trade
 * is present. The bid is logged but not used for arming. Returns null for an invalid/crossed/too-wide quote.
 */
function quoteArmPrice(q) {
  if (!q) return null;
  const num = (x) => {
    if (x === undefined || x === null || x === "") return null;
    const n = Number(x);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const bid = num(q.bid);
  const ask = num(q.ask);
  const last = num(q.last ?? q.lastPrice);
  if (bid != null && ask != null && ask < bid) return null;
  if (bid != null && ask != null && ask - bid > Math.max(0.5, bid * 0.5)) return null;
  // A last trade far outside the current market is treated as stale and ignored.
  const lastOk = last != null && !((ask != null && last > ask * 1.25) || (bid != null && last < bid * 0.75));
  let px = null;
  let source = null;
  if (lastOk) {
    px = last;
    source = "last";
  } else if (bid != null && ask != null) {
    px = (bid + ask) / 2;
    source = "mid";
  }
  if (!(px > 0)) return null;
  return { px, source, bid, ask, last };
}

function publicBarToOhlc(b) {
  if (!b) return null;
  const open = Number(b.open);
  const high = Number(b.high);
  const low = Number(b.low);
  const close = Number(b.close);
  if (![open, high, low, close].every(Number.isFinite) || close <= 0) return null;
  return { open, high, low, close, volume: Number(b.volume || 0), timestamp: b.timestamp };
}

/**
 * Whole-dollar strike for the configured trade mode.
 * atm: closest whole strike to spot (Math.round) for both calls and puts.
 * 1otm: call = first whole strike > spot; put = first whole strike < spot
 *       (matches spy0dte/marks.js contractFor & tlib.py pick 1otm).
 */
function strikeForMode(side, spot, strikeMode = "atm") {
  const px = Number(spot);
  if (!Number.isFinite(px)) return null;
  const mode = String(strikeMode || "atm").toLowerCase();
  if (mode === "1otm") {
    const isCall = String(side).toLowerCase() === "call";
    return isCall ? Math.floor(px) + 1 : Number.isInteger(px) ? px - 1 : Math.floor(px);
  }
  return Math.round(px);
}

function buildOsiSymbol(day, side, spot, root = "SPY", strikeMode = "atm") {
  const isCall = String(side).toLowerCase() === "call";
  const strike = strikeForMode(side, spot, strikeMode);
  const yymmdd = day.slice(2, 4) + day.slice(5, 7) + day.slice(8, 10);
  const cp = isCall ? "C" : "P";
  return `${root}${yymmdd}${cp}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

function filledQty(ord) {
  const n = Math.round(Number(ord && (ord.filledQuantity ?? ord.filled_quantity) || 0));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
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
    this.exitOrder = null;
    this.lastFlagBar = { call: -99, put: -99 };
    this.trades = [];
    this.events = [];
    this.optSeries = {};
  }

  emit(event, data = {}) {
    const row = { at: etNow().hms, day: this.day, mode: this.cfg.LIVE ? "LIVE" : "PAPER", event, ...data };
    this.events.push(row);
    this.log(event, row);
    return row;
  }

  effectiveAllocPct() {
    return effectiveAllocPct(this.cfg, this.equity);
  }

  tradeSymbol(side, spot) {
    return buildOsiSymbol(this.day, side, spot, this.cfg.SYMBOL, this.cfg.STRIKE_MODE);
  }

  calcContracts(limitPx) {
    if (!Number.isFinite(limitPx) || limitPx <= 0) return 0;
    const budget = Math.min(this.equity * this.effectiveAllocPct(), this.cfg.MAX_ORDER_USD);
    if (!(budget > 0)) return 0;
    const raw = Math.floor(budget / (limitPx * 100));
    const cap = Number.isFinite(this.cfg.MAX_CONTRACTS) ? this.cfg.MAX_CONTRACTS : Infinity;
    return Math.max(0, Math.min(raw, cap));
  }

  canOpenNewTrade(minAfterOpen) {
    if (this.cfg.KILL_SWITCH) return { ok: false, why: "kill_switch" };
    if (this.dailyLocked) return { ok: false, why: "daily_gain_lock" };
    if (this.position) return { ok: false, why: "position_open" };
    if (this.pendingBid) return { ok: false, why: "pending_bid_open" };
    if (this.exitOrder) return { ok: false, why: "exit_order_open" };
    if (minAfterOpen < this.cfg.ENTRY_START_MIN || minAfterOpen > this.cfg.ENTRY_END_MIN) {
      return { ok: false, why: "outside_entry_window" };
    }
    return { ok: true, why: null };
  }

  rememberOptionBar(symbol, bar, min) {
    if (!symbol || !bar) return;
    const row = { ...bar, min };
    if (!this.optSeries[symbol]) this.optSeries[symbol] = [];
    const series = this.optSeries[symbol];
    const last = series[series.length - 1];
    if (last && last.min === min) series[series.length - 1] = row;
    else series.push(row);
    if (series.length > 400) this.optSeries[symbol] = series.slice(-400);
    if (this.position && this.position.symbol === symbol) {
      pushClosedOptionBar(this.position, row);
    }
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
    const limitPx = roundOptionTick(markPx * (1.0 - offset));
    if (!(limitPx > 0) || limitPx >= markPx) {
      this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: "bad_limit", markPx, limitPx });
      return null;
    }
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

    if (this.cfg.LIVE && this.broker) {
      try {
        if (typeof this.broker.openOptionOrders === "function") {
          const open = await this.broker.openOptionOrders();
          if (open && open.length) {
            this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: "broker_open_orders", open: open.length });
            return null;
          }
        }
        if (typeof this.broker.openOptionPositions === "function") {
          const pos = await this.broker.openOptionPositions();
          if (pos && pos.length) {
            this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: "broker_open_position" });
            return null;
          }
        }
      } catch (err) {
        this.emit("signal_skip", { source: sig.source, side: sig.side, setup: sig.setup, why: "broker_precheck_failed", err: String(err.message || err) });
        return null;
      }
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
      filledQty: 0,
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
      allocPct: this.effectiveAllocPct(),
      strikeMode: this.cfg.STRIKE_MODE,
      equity: this.equity,
    });
    return this.pendingBid;
  }

  async cancelPendingBid(reason) {
    if (!this.pendingBid) return null;
    const b = this.pendingBid;
    let confirmed = { status: "CANCELLED", filledQuantity: String(b.filledQty || 0), averagePrice: "0" };
    if (this.cfg.LIVE && this.broker) {
      try {
        confirmed = await this.broker.cancel(b.orderId);
      } catch (err) {
        this.emit("bid_cancel_error", { orderId: b.orderId, err: String(err.message || err) });
        try {
          confirmed = await this.broker.order(b.orderId);
        } catch (err2) {
          this.emit("bid_cancel_unconfirmed", { orderId: b.orderId, err: String(err2.message || err2) });
          return null;
        }
      }
    }
    const filled = filledQty(confirmed) || b.filledQty || 0;
    const avg = Number(confirmed.averagePrice) > 0 ? Number(confirmed.averagePrice) : b.limitPx;
    if (confirmed.status === "FILLED" || filled > 0) {
      this.emit("bid_cancel_filled", { orderId: b.orderId, filled, status: confirmed.status, reason });
      this.openPositionFromFill(avg, b.placedMin, filled || b.qty);
      return this.position;
    }
    if (this.cfg.LIVE && !["CANCELLED", "REJECTED", "EXPIRED"].includes(String(confirmed.status || "").toUpperCase())) {
      this.emit("bid_cancel_unconfirmed", { orderId: b.orderId, status: confirmed.status, reason });
      return null;
    }
    this.emit("bid_cancelled", { orderId: b.orderId, symbol: b.symbol, reason, placedMin: b.placedMin });
    this.pendingBid = null;
    return null;
  }

  openPositionFromFill(fillPx, fillMin, qty = null) {
    const b = this.pendingBid;
    if (!b) return this.position;
    const px = Number(fillPx);
    if (!(px > 0)) {
      this.emit("fill_rejected", { why: "bad_fill_px", fillPx });
      return null;
    }
    this.pendingBid = null;
    const useQty = qty != null ? qty : b.qty;
    this.position = createExitState({
      entryPx: px,
      entryMin: fillMin,
      qty: useQty,
      symbol: b.symbol,
      side: b.side,
      setup: b.setup,
      cfg: this.cfg,
    });
    this.position.source = b.source;
    this.position.sweetSpot = isOptionSweetSpot(px, this.cfg);
    const prior = this.optSeries[b.symbol] || [];
    for (const bar of prior) pushClosedOptionBar(this.position, bar);
    this.emit("entry_filled", {
      orderId: b.orderId,
      symbol: b.symbol,
      side: b.side,
      source: b.source,
      setup: b.setup,
      qty: useQty,
      fillPx: px,
      fillMin,
      sweetSpot: this.position.sweetSpot,
    });
    return this.position;
  }

  async closePosition(exitResult, exitMin) {
    const pos = this.position;
    if (!pos) return null;

    let sellPx = roundOptionTick(exitResult.exitPx);
    let orderId = `PAPER-EXIT-${Date.now()}`;
    let fillPx = sellPx;

    if (this.cfg.LIVE && this.broker) {
      let vq = null;
      try {
        const q = typeof this.broker.optionBid === "function" ? await this.broker.optionBid(pos.symbol) : null;
        vq = validQuote(q);
      } catch (err) {
        this.emit("exit_quote_error", { symbol: pos.symbol, err: String(err.message || err) });
      }
      if (!vq || !(vq.bid > 0)) {
        this.emit("exit_blocked_stale_quote", { symbol: pos.symbol, decision: exitResult.decision });
        return null;
      }
      sellPx = roundOptionTick(vq.bid);
      if (!(sellPx > 0)) {
        this.emit("exit_blocked_stale_quote", { symbol: pos.symbol, decision: exitResult.decision });
        return null;
      }
      try {
        if (this.exitOrder && this.exitOrder.orderId) {
          const st = await this.broker.order(this.exitOrder.orderId);
          if (st.status === "FILLED") {
            fillPx = Number(st.averagePrice) > 0 ? Number(st.averagePrice) : this.exitOrder.limitPx;
            orderId = this.exitOrder.orderId;
          } else {
            await this.broker.cancel(this.exitOrder.orderId);
            this.exitOrder = null;
          }
        }
        if (!this.exitOrder) {
          orderId = await this.broker.place({
            symbol: pos.symbol,
            side: "SELL",
            type: "LIMIT",
            qty: pos.qty,
            limit: sellPx,
            openClose: "CLOSE",
          });
          this.exitOrder = { orderId, limitPx: sellPx, placedMin: exitMin };
        }
        const st = await this.broker.order(orderId);
        if (st.status !== "FILLED") {
          this.emit("exit_working", { orderId, status: st.status, limitPx: sellPx, decision: exitResult.decision });
          return null;
        }
        fillPx = Number(st.averagePrice) > 0 ? Number(st.averagePrice) : sellPx;
        this.exitOrder = null;
      } catch (err) {
        this.emit("exit_order_error", { symbol: pos.symbol, err: String(err.message || err) });
        return null;
      }
    }

    if (!(fillPx > 0)) fillPx = sellPx || pos.entryPx;
    const retPct = fillPx / pos.entryPx - 1.0;
    const pnlUsd = (fillPx - pos.entryPx) * 100 * pos.qty;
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
      exitPx: fillPx,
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

  snapshot() {
    return {
      day: this.day,
      mode: this.cfg.LIVE ? "LIVE" : "PAPER",
      equity: this.equity,
      dayStartEquity: this.dayStartEquity,
      dailyLocked: this.dailyLocked,
      pendingBid: this.pendingBid,
      position: this.position,
      exitOrder: this.exitOrder,
      lastFlagBar: this.lastFlagBar,
      trades: this.trades,
      tradesCount: this.trades.length,
      updatedAt: new Date().toISOString(),
    };
  }

  restore(snap) {
    if (!snap || snap.day !== this.day) return false;
    if (Number.isFinite(snap.equity)) this.equity = snap.equity;
    if (Number.isFinite(snap.dayStartEquity)) this.dayStartEquity = snap.dayStartEquity;
    this.dailyLocked = !!snap.dailyLocked;
    this.pendingBid = snap.pendingBid || null;
    this.position = snap.position || null;
    this.exitOrder = snap.exitOrder || null;
    this.lastFlagBar = snap.lastFlagBar || this.lastFlagBar;
    this.trades = Array.isArray(snap.trades) ? snap.trades : [];
    this.emit("state_restored", {
      pending: !!this.pendingBid,
      position: this.position ? this.position.symbol : null,
      trades: this.trades.length,
    });
    return true;
  }

  async reconcileBroker() {
    if (!this.cfg.LIVE || !this.broker) return { adopted: false };
    const positions = typeof this.broker.openOptionPositions === "function" ? await this.broker.openOptionPositions() : [];
    const orders = typeof this.broker.openOptionOrders === "function" ? await this.broker.openOptionOrders() : [];
    const spyPos = (positions || []).filter((p) => String(p.option_id || (p.instrument && p.instrument.symbol) || "").toUpperCase().startsWith(this.cfg.SYMBOL));
    const spyOrd = (orders || []).filter((o) => String((o.instrument && o.instrument.symbol) || o.symbol || "").toUpperCase().startsWith(this.cfg.SYMBOL));

    if (spyPos.length > 1) {
      this.emit("reconcile_multi_position", { count: spyPos.length });
    }

    if (spyPos.length >= 1) {
      const p = spyPos[0];
      const sym = p.option_id || p.instrument.symbol;
      const qty = Math.abs(Math.round(Number(p.quantity) || 0));
      const avg = Number(p.averagePrice || p.avgPrice || p.costBasis || 0);
      if (!this.position || this.position.symbol !== sym) {
        const entryPx = avg > 0 ? avg : this.position && this.position.entryPx;
        if (entryPx > 0 && qty > 0) {
          this.pendingBid = null;
          this.position = createExitState({
            entryPx,
            entryMin: this.position ? this.position.entryMin : 0,
            qty,
            symbol: sym,
            side: String(sym).includes("C") && !String(sym).slice(-9).startsWith("P") ? "call" : "put",
            setup: (this.position && this.position.setup) || "reconciled",
            cfg: this.cfg,
          });
          this.emit("reconcile_adopt_position", { symbol: sym, qty, entryPx });
        }
      } else if (qty > 0) {
        this.position.qty = qty;
      }
    } else if (this.position && this.cfg.LIVE) {
      this.emit("reconcile_local_position_missing", { symbol: this.position.symbol });
      this.position = null;
      this.exitOrder = null;
    }

    const buyOrders = spyOrd.filter((o) => String(o.orderSide || o.side || "").toUpperCase() === "BUY");
    if (!this.position && buyOrders.length) {
      const o = buyOrders[0];
      const id = o.orderId || o.id;
      if (!this.pendingBid || this.pendingBid.orderId !== id) {
        this.pendingBid = {
          orderId: id,
          symbol: o.instrument.symbol,
          side: String(o.instrument.symbol).slice(-9, -8) === "C" ? "call" : "put",
          source: "reconciled",
          setup: "reconciled",
          qty: Math.round(Number(o.quantity) || 0),
          filledQty: filledQty(o),
          markPx: Number(o.limitPrice) || 0,
          limitPx: Number(o.limitPrice) || 0,
          placedMin: 0,
          waitMin: this.cfg.REV_BID_WAIT_MIN,
        };
        this.emit("reconcile_adopt_order", { orderId: id, symbol: this.pendingBid.symbol });
      }
    } else if (this.pendingBid && !spyOrd.some((o) => (o.orderId || o.id) === this.pendingBid.orderId) && !this.position) {
      try {
        const st = await this.broker.order(this.pendingBid.orderId);
        if (st.status === "FILLED" || filledQty(st) > 0) {
          this.openPositionFromFill(Number(st.averagePrice) || this.pendingBid.limitPx, this.pendingBid.placedMin, filledQty(st) || this.pendingBid.qty);
        } else if (["CANCELLED", "REJECTED", "EXPIRED"].includes(st.status)) {
          this.pendingBid = null;
        }
      } catch (err) {
        this.emit("reconcile_order_lookup_failed", { err: String(err.message || err) });
      }
    }

    return { positions: spyPos.length, orders: spyOrd.length };
  }

  /**
   * Loop wake inside the same clock minute: use the live option quote only to raise the high-water
   * mark and arm BE / trail. Never sells, never finalizes. Skipped while an exit order is working.
   */
  onIntraMinuteQuote(rawQuote, { min = null, etHHMM = null } = {}) {
    const pos = this.position;
    if (!pos || pos.closed) return null;
    if (this.exitOrder) return null;
    const qa = quoteArmPrice(rawQuote);
    if (!qa) return null;
    const before = { hwm: pos.highWaterPct, be: pos.beArmed, trail: pos.trailArmed, stop: currentStopPct(pos) };
    const res = armFromQuotePrice(pos, qa.px, this.cfg);
    // Timing guard: remember the stop level in force during this clock minute and the lowest quote seen
    // in it, so the closed-bar stop check never fires a quote-armed stop on a low from before the arming.
    if (Number.isFinite(min) && (pos.beArmed || pos.trailArmed || pos.quoteArmLevel)) {
      recordQuotePoll(pos, min, qa.px, this.cfg.QUOTE_ARM_BAR_LAG_MIN);
      if (res.raised) res.stopRaised = currentStopPct(pos) > before.stop + 1e-9;
    }
    if (res.raised) {
      this.emit("quote_arm_hwm", {
        symbol: pos.symbol,
        min,
        etHHMM,
        entryPx: pos.entryPx,
        px: qa.px,
        source: qa.source,
        bid: qa.bid,
        ask: qa.ask,
        last: qa.last,
        quotePct: Number((res.quotePct * 100).toFixed(2)),
        highWaterPctBefore: Number((before.hwm * 100).toFixed(2)),
        highWaterPct: Number((pos.highWaterPct * 100).toFixed(2)),
        beArmed: pos.beArmed,
        trailArmed: pos.trailArmed,
        armedBE: res.armedBE,
        armedTrail: res.armedTrail,
        stopPct: currentStopPct(pos),
      });
    }
    return res;
  }

  /**
   * Process one closed 1-minute bar tick.
   */
  async onMinuteBar(ctx) {
    const { min, etHHMM, spyBars } = ctx;
    const flatEt = sessionFlatEt(this.day, this.cfg);
    const flatMin = sessionFlatMin(this.day, this.cfg);
    const isEod = (etHHMM && etHHMM >= flatEt) || min >= flatMin;

    if (ctx.getOptionBar) {
      const watch = new Set();
      if (this.pendingBid) watch.add(this.pendingBid.symbol);
      if (this.position) watch.add(this.position.symbol);
      for (const sig of ctx.rulebookSignals || []) if (sig.symbol) watch.add(sig.symbol);
      if (Array.isArray(spyBars) && spyBars.length) {
        const spot = Number(spyBars[spyBars.length - 1].close);
        if (spot > 0) {
          watch.add(this.tradeSymbol("call", spot));
          watch.add(this.tradeSymbol("put", spot));
        }
      }
      for (const sym of watch) {
        const bar = ctx.getOptionBar(sym, min);
        if (bar) this.rememberOptionBar(sym, bar, min);
      }
    }

    // 1. EOD hard flatten
    if (isEod) {
      if (this.pendingBid) {
        await this.cancelPendingBid("eod_flat");
      }
      if (this.position) {
        const bar = ctx.getOptionBar ? ctx.getOptionBar(this.position.symbol, min) : null;
        const px = bar && Number.isFinite(bar.close) && bar.close > 0 ? bar.close : this.position.entryPx;
        const res = stepExit(this.position, { high: px, low: px, close: px, min, etHHMM }, this.cfg);
        await this.closePosition(res.decision === "HOLD" ? { ...res, decision: "EXIT_EOD", exitPx: px, reason: `EOD flat at ${etHHMM || flatEt}` } : res, min);
      }
      return;
    }

    // 2. Manage resting bid (fill, partial fill, or 15-min expiry)
    if (this.pendingBid) {
      const b = this.pendingBid;
      const elapsed = min - b.placedMin;

      if (this.cfg.LIVE && this.broker) {
        try {
          const ord = await this.broker.order(b.orderId);
          const filled = filledQty(ord);
          if (filled > 0) b.filledQty = filled;
          if (ord.status === "FILLED") {
            const fillPx = Number(ord.averagePrice) > 0 ? Number(ord.averagePrice) : b.limitPx;
            this.openPositionFromFill(fillPx, min, filled || b.qty);
          } else if (ord.status === "PARTIALLY_FILLED") {
            this.emit("bid_partial", { orderId: b.orderId, filled, qty: b.qty, averagePrice: ord.averagePrice });
            if (elapsed >= b.waitMin) {
              await this.cancelPendingBid("bid_expired_15m_partial");
            }
          } else if (ord.status === "CANCELLED" || ord.status === "REJECTED") {
            if (filled > 0) {
              this.openPositionFromFill(Number(ord.averagePrice) > 0 ? Number(ord.averagePrice) : b.limitPx, min, filled);
            } else {
              this.emit("bid_closed_by_broker", { orderId: b.orderId, status: ord.status, reason: ord.rejectReason });
              this.pendingBid = null;
            }
          } else if (elapsed >= b.waitMin) {
            await this.cancelPendingBid("bid_expired_15m");
          }
        } catch (err) {
          this.emit("bid_poll_error", { orderId: b.orderId, err: String(err.message || err) });
        }
      } else {
        const optBar = ctx.getOptionBar ? ctx.getOptionBar(b.symbol, min) : null;
        if (optBar && Number.isFinite(optBar.low) && optBar.low > 0 && optBar.low <= b.limitPx) {
          this.openPositionFromFill(b.limitPx, min);
        } else if (elapsed >= b.waitMin) {
          await this.cancelPendingBid("bid_expired_15m");
        }
      }
    }

    // 2b. Today-only: after the fill check, cancel a still-pending bid if a later
    // closed 1-minute bar of that contract closed more than 3% under the placement mark.
    if (
      bidCancelCloseBelowMark3pctEnabled(this.day) &&
      this.pendingBid &&
      !this.position &&
      min > this.pendingBid.placedMin
    ) {
      const b = this.pendingBid;
      const optBar = ctx.getOptionBar ? ctx.getOptionBar(b.symbol, min) : null;
      const close = optBar ? Number(optBar.close) : NaN;
      const markPx = Number(b.markPx);
      if (close > 0 && Number.isFinite(markPx) && close < markPx * (1 - 0.03)) {
        await this.cancelPendingBid("bid_cancel_close_below_mark_3pct");
      }
    }

    // 3. Manage open position with Delayed BE + Fluid Profit Trail
    if (this.position && this.position.entryMin < min) {
      if (this.exitOrder && this.cfg.LIVE) {
        await this.closePosition({ decision: this.position.exitDecision || "EXIT_TRAIL", reason: "retry_exit", exitPx: this.position.entryPx }, min);
      } else {
        const optBar = ctx.getOptionBar ? ctx.getOptionBar(this.position.symbol, min) : null;
        if (optBar && Number.isFinite(optBar.close) && optBar.close > 0) {
          const res = stepExit(this.position, { ...optBar, min, etHHMM }, this.cfg);
          if (res.decision !== "HOLD") {
            await this.closePosition(res, min);
          }
        } else {
          this.emit("position_bar_missing", { symbol: this.position.symbol, min });
        }
      }
    }

    // 4. Evaluate new entries only if flat & allowed
    const gate = this.canOpenNewTrade(min);
    if (!gate.ok) return;
    if (!Array.isArray(spyBars) || spyBars.length === 0) return;

    const ind = computeSpyIndicators(spyBars);
    const idx = spyBars.length - 1;
    const spyClose = ind.c[idx];
    const vwap = ind.vwap[idx];

    const resolveTradeMark = (tradeSym, fallbackMark) => {
      if (typeof ctx.getOptionQuote === "function") {
        const q = validQuote(ctx.getOptionQuote(tradeSym));
        if (q && q.mid > 0) return q.mid;
      }
      const optBar = ctx.getOptionBar ? ctx.getOptionBar(tradeSym, min) : null;
      if (optBar && Number(optBar.close) > 0) return Number(optBar.close);
      if (!ctx.getOptionBar && !ctx.getOptionQuote) return fallbackMark ?? null;
      return null;
    };

    for (const sig of ctx.rulebookSignals || []) {
      // Matcher still watches pane strikes; execution uses the configured trade strike (ATM by default).
      const paneSym = sig.symbol || null;
      const sym = this.tradeSymbol(sig.side, spyClose);
      // Prefer the trade contract's live quote/bar. Fall back to the matcher mark only when
      // no live option feed is attached (mock tests) or the trade strike is the pane strike.
      const fallbackMark = !ctx.getOptionBar && !ctx.getOptionQuote ? sig.markPx : paneSym === sym ? sig.markPx : null;
      const markPx = resolveTradeMark(sym, fallbackMark);
      const optCloses = ctx.getOptionSeries ? ctx.getOptionSeries(sym) : (this.optSeries[sym] || []).map((b) => b.close);
      const optEma9 = optCloses && optCloses.length ? emaSeries(optCloses, 9)[optCloses.length - 1] : null;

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
        setup: (sig.matchedSetups || []).filter((s) => !this.cfg.DROP_SETUPS.includes(s)).join("+"),
        symbol: sym,
        markPx,
        min,
      });
      if (placed) return;
    }

    for (const side of ["call", "put"]) {
      if (idx - this.lastFlagBar[side] < this.cfg.FLAG.cooldownBars) continue;
      const hit = detectPauseGoFlagAtBar(spyBars, idx, side, ind, this.cfg);
      if (!hit) continue;
      this.lastFlagBar[side] = idx;

      const sym = this.tradeSymbol(side, spyClose);
      const markPx = resolveTradeMark(sym, null);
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
  fs.writeFileSync(statePath, JSON.stringify(engine.snapshot(), null, 2), "utf8");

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

function loadSavedState(stateDir, day) {
  const statePath = path.join(stateDir, "state.json");
  if (!fs.existsSync(statePath)) return null;
  try {
    const snap = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return snap && snap.day === day ? snap : null;
  } catch {
    return null;
  }
}

function tryRequire(rel) {
  try {
    return require(rel);
  } catch {
    return null;
  }
}

function toEngineSpyBars(publicBars) {
  return (publicBars || []).map(publicBarToOhlc).filter(Boolean);
}

async function fetchClosedBars(api, symbol, type, nowSec) {
  const marks = tryRequire("../marks");
  const raw = await api.bars(symbol, type);
  const closed = marks && marks.closedOnly ? marks.closedOnly(raw, nowSec) : raw;
  return closed || [];
}

function createSignalMatcher(day, cfg, { historyBeforeFirstBar = false } = {}) {
  const coreMod = tryRequire("../vibe/core");
  const liveMod = tryRequire("../vibe/live");
  if (!coreMod || !liveMod) return null;
  const rb = coreMod.loadRulebook(cfg.RULEBOOK_PATH);
  const core = new coreMod.VibeCore({
    rb,
    state: { balance: cfg.PAPER_START_EQUITY },
    mode: "sim",
    log: () => {},
    maxOpen: 1,
  });
  core.newDay(day);
  const pendingSignals = [];
  const live = new liveMod.LiveDay({
    day,
    core,
    root: cfg.SYMBOL,
    historyBeforeFirstBar,
    onMark: (vm, row) => {
      if (row && Array.isArray(row.matched) && row.matched.length) {
        pendingSignals.push({
          side: vm.s === "C" ? "call" : "put",
          matchedSetups: row.matched.slice(),
          symbol: vm.sym,
          markPx: vm.e,
          tod: vm.tod,
        });
      }
    },
  });
  return {
    live,
    drain(min) {
      const out = pendingSignals.filter((s) => s.tod === min);
      for (let i = pendingSignals.length - 1; i >= 0; i--) {
        if (pendingSignals[i].tod <= min) pendingSignals.splice(i, 1);
      }
      return out;
    },
  };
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
      strikeMode: cfg.STRIKE_MODE,
      allocPctExplicit: cfg.ALLOC_PCT_EXPLICIT,
      allocPct: cfg.ALLOC_PCT_EXPLICIT ? cfg.ALLOC_PCT : null,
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
  const marksMod = tryRequire("../marks");

  if (cfg.MODE === "check") {
    const vix = await fetchVixSnapshot();
    const rbExists = fs.existsSync(cfg.RULEBOOK_PATH);
    let brokerStatus = "not_configured";
    let checkEquity = cfg.PAPER_START_EQUITY;
    if (pubMod && brokerMod && cfg.PUBLIC_API_SECRET) {
      const api = new pubMod.PublicAPI(cfg.PUBLIC_API_SECRET, { accountId: cfg.ACCOUNT_ID });
      await api.auth();
      const broker = new brokerMod.PublicBroker(api);
      const acct = await broker.setup();
      const bp = await broker.optionsBuyingPower();
      if (Number.isFinite(bp) && bp > 0) checkEquity = bp;
      brokerStatus = { accountLast4: acct.account.slice(-4), optionsBuyingPower: bp };
    }
    console.log(
      JSON.stringify(
        {
          event: "pb2_check_ok",
          live: cfg.LIVE,
          strikeMode: cfg.STRIKE_MODE,
          allocPct: effectiveAllocPct(cfg, checkEquity),
          allocPctExplicit: cfg.ALLOC_PCT_EXPLICIT,
          equity: checkEquity,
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

  if (!process.env.FORCE && (isWeekend(now.weekday) || isNyseHoliday(now.day))) {
    console.log(`${isNyseHoliday(now.day) ? "NYSE holiday" : "Weekend"} — exiting.`);
    return;
  }
  const flatMin = sessionFlatMin(now.day, cfg);
  if (!process.env.FORCE && (now.minAfterOpen < -30 || now.minAfterOpen > flatMin + 15)) {
    console.log(`Outside market window (${now.hms} ET) — exiting.`);
    return;
  }

  if (!pubMod || !brokerMod) {
    throw new Error("Missing ../public.js or ../public_broker.js in this repository.");
  }

  let api = null;
  let broker = null;
  if (cfg.PUBLIC_API_SECRET) {
    api = new pubMod.PublicAPI(cfg.PUBLIC_API_SECRET, { accountId: cfg.ACCOUNT_ID });
    await api.auth();
    broker = new brokerMod.PublicBroker(api);
    await broker.setup();
  } else if (cfg.LIVE) {
    throw new Error("PB2_LIVE=1 requires PUBLIC_API_SECRET");
  }

  const startEq = cfg.LIVE && broker ? await broker.optionsBuyingPower() : cfg.PAPER_START_EQUITY;
  const engine = new PB2Engine({
    cfg,
    broker,
    day: now.day,
    startEquity: startEq,
    log: (ev, row) => console.log(`${row.at} [${row.mode}] ${ev} ${JSON.stringify(row)}`),
  });

  const saved = loadSavedState(cfg.STATE_DIR, now.day);
  if (saved) engine.restore(saved);
  if (cfg.LIVE && broker) {
    try {
      await engine.reconcileBroker();
    } catch (err) {
      engine.emit("reconcile_error", { err: String(err.message || err) });
    }
  }
  console.log(
    JSON.stringify({
      event: "pb2_boot_sizing",
      strikeMode: cfg.STRIKE_MODE,
      allocPct: engine.effectiveAllocPct(),
      allocPctExplicit: cfg.ALLOC_PCT_EXPLICIT,
      equity: engine.equity,
      maxOrderUsd: cfg.MAX_ORDER_USD,
    })
  );

  const matcher = createSignalMatcher(now.day, cfg, {
    historyBeforeFirstBar: now.minAfterOpen > cfg.ENTRY_START_MIN,
  });
  const optCache = {};
  let lastProcessedMin = -1;
  let prevClose = null;
  let dayOpen = null;

  const sleep = pubMod.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  while (true) {
    const t = etNow();
    const flatNow = sessionFlatMin(t.day, cfg);
    if (t.minAfterOpen >= flatNow) {
      for (let i = 0; i < 8 && (engine.position || engine.pendingBid || engine.exitOrder); i++) {
        try {
          await engine.onMinuteBar({ min: t.minAfterOpen, etHHMM: sessionFlatEt(t.day, cfg), spyBars: [] });
        } catch (err) {
          engine.emit("eod_error", { err: String(err.message || err) });
        }
        if (engine.position || engine.pendingBid || engine.exitOrder) await sleep(5000);
      }
      if (cfg.LIVE && (engine.position || engine.exitOrder)) {
        throw new Error("EOD flatten did not close the live position; crash-close safety should run");
      }
      break;
    }
    if (t.minAfterOpen >= 0 && t.minAfterOpen > lastProcessedMin) {
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        let spyPublic = [];
        if (api) {
          spyPublic = await fetchClosedBars(api, cfg.SYMBOL, "EQUITY", nowSec);
        }
        const spyBars = toEngineSpyBars(spyPublic);
        if (spyBars.length) {
          if (dayOpen == null) dayOpen = spyBars[0].open;
        }

        const vix = await fetchVixSnapshot();
        let spyQuote = null;
        if (api) {
          const spyQuoteMap = await api.quotes([cfg.SYMBOL], "EQUITY");
          spyQuote = spyQuoteMap && spyQuoteMap[cfg.SYMBOL];
          const pc = Number(spyQuote && (spyQuote.previousClose ?? spyQuote.prevClose ?? spyQuote.close));
          if (pc > 0) prevClose = pc;
        }
        if (!(prevClose > 0) && spyBars.length) prevClose = spyBars[0].open;

        const lastClose = spyBars.length ? spyBars[spyBars.length - 1].close : Number(spyQuote && (spyQuote.last || spyQuote.bid)) || 0;
        const pane = marksMod && lastClose > 0 ? marksMod.paneStrikes(lastClose) : null;
        const need = new Set();
        if (pane) {
          need.add(marksMod.osi(now.day, "C", pane.call, null, cfg.SYMBOL));
          need.add(marksMod.osi(now.day, "P", pane.put, null, cfg.SYMBOL));
        }
        if (lastClose > 0) {
          need.add(buildOsiSymbol(now.day, "call", lastClose, cfg.SYMBOL, cfg.STRIKE_MODE));
          need.add(buildOsiSymbol(now.day, "put", lastClose, cfg.SYMBOL, cfg.STRIKE_MODE));
        }
        if (engine.pendingBid) need.add(engine.pendingBid.symbol);
        if (engine.position) need.add(engine.position.symbol);

        const quoteCache = {};
        if (api) {
          for (const sym of need) {
            try {
              optCache[sym] = await fetchClosedBars(api, sym, "OPTION", nowSec);
            } catch (err) {
              engine.emit("opt_bars_error", { symbol: sym, err: String(err.message || err) });
            }
          }
          try {
            const qmap = await api.quotes([...need], "OPTION");
            for (const [sym, q] of Object.entries(qmap || {})) quoteCache[sym] = q;
          } catch (err) {
            engine.emit("opt_quotes_error", { err: String(err.message || err) });
          }
        }

        const getOptionBar = (sym, min) => {
          const bars = optCache[sym] || [];
          if (!bars.length) return null;
          const want = min;
          for (let i = bars.length - 1; i >= 0; i--) {
            const b = bars[i];
            const tod = marksMod ? (((marksMod.coreT(b) % 86400) + 86400) % 86400) / 60 - 570 : want;
            if (tod === want) return publicBarToOhlc(b);
          if (i === bars.length - 1 && tod <= want) return publicBarToOhlc(b);
          }
          return publicBarToOhlc(bars[bars.length - 1]);
        };
        const getOptionSeries = (sym) => (optCache[sym] || []).map((b) => Number(b.close)).filter((x) => x > 0);
        const getOptionQuote = (sym) => quoteCache[sym] || null;

        let rulebookSignals = [];
        if (matcher && spyPublic.length && marksMod) {
          const paneOpt = {};
          if (pane) {
            paneOpt[marksMod.osi(now.day, "C", pane.call, null, cfg.SYMBOL)] = optCache[marksMod.osi(now.day, "C", pane.call, null, cfg.SYMBOL)] || [];
            paneOpt[marksMod.osi(now.day, "P", pane.put, null, cfg.SYMBOL)] = optCache[marksMod.osi(now.day, "P", pane.put, null, cfg.SYMBOL)] || [];
          }
          const B = spyBars.length - 1;
          // Keep matcher on pane strikes so rulebook signals stay identical to the backtest.
          matcher.live.onBar(B, spyPublic, paneOpt, (sym) => optCache[sym] || null);
          rulebookSignals = matcher.drain(B).map((s) => {
            const bar = getOptionBar(s.symbol, B);
            return { ...s, markPx: s.markPx > 0 ? s.markPx : bar ? bar.close : null };
          });
        }

        engine.emit("heartbeat", {
          min: t.minAfterOpen,
          spy: lastClose,
          bars: spyBars.length,
          signals: rulebookSignals.length,
          vix1dChg15: vix.vix1dChg15,
        });

        await engine.onMinuteBar({
          min: spyBars.length ? spyBars.length - 1 : t.minAfterOpen,
          etHHMM: t.hhmm,
          spyBars,
          prevClose,
          open: dayOpen,
          vix1dChg15: vix.vix1dChg15,
          vixChg15: vix.vixChg15,
          rulebookSignals,
          getOptionBar,
          getOptionSeries,
          getOptionQuote,
        });
        writeDailyArtifacts(engine, cfg.STATE_DIR);
        lastProcessedMin = t.minAfterOpen;
      } catch (err) {
        engine.emit("loop_error", { err: String(err.message || err) });
      }
    } else if (
      api &&
      engine.position &&
      !engine.position.closed &&
      !engine.exitOrder &&
      t.minAfterOpen >= 0 &&
      t.minAfterOpen === lastProcessedMin
    ) {
      // Intra-minute wake: poll the open position's quote to arm BE / trail from spikes the
      // closed 1-minute bar may not carry into the high-water mark. Arming only; never sells.
      try {
        const sym = engine.position.symbol;
        const qmap = await api.quotes([sym], "OPTION");
        const before = engine.events.length;
        engine.onIntraMinuteQuote(qmap && qmap[sym], { min: t.minAfterOpen, etHHMM: t.hhmm });
        if (engine.events.length !== before && engine.events[engine.events.length - 1].event === "quote_arm_hwm") {
          writeDailyArtifacts(engine, cfg.STATE_DIR);
        }
      } catch (err) {
        engine.emit("quote_arm_error", { err: String(err.message || err) });
      }
    }
    await sleep(cfg.POLL_MS);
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
  strikeForMode,
  etNow,
  round2,
  roundOptionTick,
  validQuote,
  isNyseHoliday,
  isWeekend,
  sessionFlatMin,
  bidCancelCloseBelowMark3pctEnabled,
  quoteArmPrice,
  writeDailyArtifacts,
  loadSavedState,
};
