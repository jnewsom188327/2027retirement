# 2027retirement

Standalone, zero-dependency Node.js (22+) GitHub Actions trading bot for **Playbook 2 (Balanced All-Weather + 25% Daily Gain Lock)** on Public.com. This repository (`jnewsom188327/2027retirement`) ships the SPY 0DTE PB2 bot and its mock test suite.

> **Dry-run / paper mode (`PB2_LIVE=0`) is ALWAYS the default.** No real orders are ever placed until you explicitly enable live mode (`PB2_LIVE=1`, manual `live: true`, or repo variable `PB2_PUBLIC_LIVE=1`).

## Quick Start (Local)

```bash
# Run the full zero-network mock test suite
npm test

# Verify Public.com auth, VIX1D feed, and 38-setup rulebook (0 orders placed)
PUBLIC_API_SECRET=... npm run check

# Run in paper / dry-run mode (default)
PUBLIC_API_SECRET=... npm start
```

## Strategy Summary (1:1 with the Nov 3–Dec 18 Master Matrix)

- **Pruned Rulebook Reversals:** Uses the bundled 38-setup `spy0dte/vibe/rulebook.json`, dropping only the 3 consistent drags (`go_dot_call`, `go_dot_call_bid`, `call_pane_trend`).
- **Smart Filter (Drive Guard):** Blocks counter-trend entries during SPY drives (`>= +0.40%` vs prior close or `>= +0.35%` vs open, beyond VWAP) unless within `±$1.50` of the call/put wall (skips when walls are missing).
- **VIX1D Put Filter:** Calls always pass; puts require 15-min VIX1D change `< -0.28` (fallback: VIX `< -0.33`).
- **Option 9 EMA Chase Filter:** Skips with-trend entries when the option is already above its 9 EMA.
- **Pause-and-Go Tight Flag Breakout:** Strong trend (`>= $1.50` or `>= 0.50%` off HOD/LOD, beyond VWAP/9 EMA/20 EMA), 5–12 min tight pause after a 10–25 min impulse leg (`>= $1.50` or `>= 0.40%`, `<= 35%` retrace, shrinking bar ranges), breakout bar close beyond pause high/low, 5-bar cooldown.
- **Resting Limit Bids:** Reversals rest at **−8% under mark** (15-min auto-cancel); Pause-and-Go breakouts rest at **−5% under mark** (15-min auto-cancel).
- **Delayed Break-Even + Fluid Profit Trail:** 100% riding (no half-sell at +10%, no +7% BE floor). Hard stop `-50%`, BE armed at `+10%`, continuous Fluid Profit Trail armed at `+15%` (5% under the high-water mark when green option ATR + fractal conviction is strong, tightening smoothly toward ~3% as momentum fades; never ratchets down; floor stays at or above 0%), EOD flat at `15:25 ET` (or 120-min max hold).
- **ATM execution, pane-strike signals:** Rulebook matching still watches the normal pane strikes so signals fire identically to the backtest. By default (`PB2_STRIKE_MODE=atm`) entries trade the closest whole SPY strike (`Math.round(spot)`). Set `PB2_STRIKE_MODE=1otm` to restore 1-strike OTM execution.
- **Risk Controls:** Auto size taper when `PB2_ALLOC_PCT` is unset (`35%` below `$2,500`, `25%` from `$2,500` to under `$10,000`, `15%` at `$10,000+`), capped by `PB2_MAX_ORDER_USD` (default `$2,500`). An explicit `PB2_ALLOC_PCT` overrides the taper. 1 position at a time, **+25% daily equity gain lock**, and `PB2_KILL_SWITCH`.

## GitHub Actions Setup (New Repository)

1. Push this repo to a **private** GitHub repository.
2. Add **Repository Secrets** (*Settings → Secrets and variables → Actions → Secrets*):
   - `PUBLIC_API_SECRET` — Your Public.com API secret.
3. Add **Repository Variables** (*Settings → Secrets and variables → Actions → Variables*):
   - `PUBLIC_ACCOUNT_ID` — Target Public brokerage account ID (recommended).
   - `PB2_PUBLIC_LIVE` — Leave unset or `0` for paper/dry-run. Set to `1` only when ready for scheduled live trading.
   - `PB2_KILL_SWITCH` — Optional emergency halt (`1` stops all new entries).
   - `PB2_MAX_ORDER_USD` — Optional hard cap per order (default `2500`).
   - `PB2_ALLOC_PCT` — Optional fixed equity allocation per trade. Leave unset to auto-taper `0.35` / `0.25` / `0.15` by account equity.
   - `PB2_STRIKE_MODE` — Optional trade strike mode (default `atm`; also `1otm`).
   - `PB2_DAILY_GAIN_LOCK_PCT` — Optional daily gain lock (default `0.25`).
4. Go to **Actions → SPY 0DTE PB2 Bot (Public.com) → Run workflow**:
   - First run `mode: check`, `live: false` to confirm auth + VIX feed + rulebook.
   - Then forward paper-test with `mode: run`, `live: false`.

## Monday Live Checklist

Leave `PB2_PUBLIC_LIVE` unset until every item is true:

1. `npm test` is green, including Fluid Profit Trail, partial-fill, stale-quote, restart, and dry-run session cases.
2. `PUBLIC_API_SECRET` and `PUBLIC_ACCOUNT_ID` are set; no secrets are committed.
3. First Actions run is `mode: check`, `live: false`.
4. Confirm the bot is the only live SPY options bot on that Public margin account.
5. Confirm `PB2_MAX_ORDER_USD=2500`, `PB2_KILL_SWITCH` is off only if you intend to trade, and dry-run remains the default until you explicitly set live.
6. Watch the first live session through the `15:25 ET` flatten and the crash-close safety step.

## Margin Account Warning

Public.com provides only **one margin account** (cash accounts do not recycle intraday options proceeds). Do not run this bot live on the same `PUBLIC_ACCOUNT_ID` at the same time as another live Public SPY bot.

See `spy0dte/pb2/README.md` for full module details.
