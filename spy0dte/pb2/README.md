# PB2 Public.com Bot (`spy0dte/pb2`)

Clean, drop-in **Playbook 2 (Balanced All-Weather + 25% Daily Gain Lock)** bot for `jnewsom188327/2027retirement`, built for Public.com on Node 22 with zero extra npm dependencies.

> **Safety first:** Paper / dry-run mode (`PB2_LIVE=0`) is ALWAYS the default. No real orders are ever placed until you explicitly flip `PB2_LIVE=1` (or set `live: true` on a manual run / repo variable `PB2_PUBLIC_LIVE=1`).

## Strategy Rules (1:1 with the Nov 3–Dec 18 Master Matrix)

1. **Pruned Rulebook Reversals:** Uses your existing 38-setup `rulebook.json`, dropping only the 3 consistent drags (`go_dot_call`, `go_dot_call_bid`, `call_pane_trend`).
2. **Smart Filter (Drive Guard):** On a drive-up (SPY > VWAP and ≥ +0.40% vs prior close or ≥ +0.35% vs open), counter-trend puts require SPY within ±$1.50 of the call wall (ceiling); mirror for drive-down calls near the put wall (floor). Missing walls skip counter-trend during drives.
3. **VIX1D Put Filter:** Calls always pass; puts require 15-min VIX1D change < −0.28 (fallback: VIX < −0.33).
4. **Option 9 EMA Chase Filter:** Skips with-trend entries when the option is already trading above its 9 EMA.
5. **Resting Bids:** Reversal entries rest at **−8% under mark** (15-min auto-cancel); Pause-and-Go flag breakouts rest at **−5% under mark** (15-min auto-cancel).
6. **Pause-and-Go Tight Flag Breakout:** Strong trend (≥ $1.50 or ≥ 0.50% off HOD/LOD, beyond VWAP, 9 EMA, and 20 EMA), 5–12 min tight pause after a 10–25 min impulse leg (≥ $1.50 or ≥ 0.40%, ≤ 35% retracement, shrinking bar ranges), breakout bar close beyond pause high/low, 5-bar cooldown per side.
7. **Delayed Break-Even + Fluid Profit Trail:** 100% of contracts ride (no half-sell at +10%, no +7% BE floor). Hard stop −50%, break-even armed at +10%, continuous Fluid Profit Trail armed at +15% (5% under peak when green ATR + fractal conviction is strong, tightening toward ~3% as momentum fades; never ratchets down), hard flatten at 15:25 ET (or 120-min max hold).
8. **ATM execution, pane-strike signals:** `matcher.live.onBar(...)` still watches pane strikes so rulebook signals match the backtest. Default `PB2_STRIKE_MODE=atm` trades `Math.round(spot)` for calls and puts, using that contract's live mark and 9 EMA. `PB2_STRIKE_MODE=1otm` restores 1-strike OTM execution.
9. **Risk Controls:** If `PB2_ALLOC_PCT` is unset, size from current equity: `35%` below `$2,500`, `25%` from `$2,500` to under `$10,000`, `15%` at `$10,000+`. An explicit `PB2_ALLOC_PCT` overrides the taper. Orders stay capped by `PB2_MAX_ORDER_USD` (default `$2,500`), 1 position at a time, **+25% daily equity gain lock**, and `PB2_KILL_SWITCH`.

## Drop-In Installation

Place these files at the root of `jnewsom188327/2027retirement`:
- `spy0dte/pb2/*`
- `.github/workflows/pb2_public.yml`

Run the zero-network mock test suite locally to verify:
```bash
node spy0dte/pb2/test_pb2_mock.js
```

## GitHub Secrets & Variables

| Name | Type | Required | Default | Purpose |
|---|---|---|---|---|
| `PUBLIC_API_SECRET` | Secret | Yes (live/check) | — | Public.com API secret (same name as `spy_vibe_public.yml`) |
| `PUBLIC_ACCOUNT_ID` | Variable | Recommended | Auto-pick | Target Public brokerage account ID |
| `PB2_PUBLIC_LIVE` | Variable | No | `0` (paper) | Set to `1` ONLY when ready for scheduled live trading |
| `PB2_KILL_SWITCH` | Variable | No | `0` | Set to `1` to immediately halt all new entries |
| `PB2_MAX_ORDER_USD` | Variable | No | `2500` | Hard dollar cap per order |
| `PB2_ALLOC_PCT` | Variable | No | auto taper | Fixed fraction of equity per trade; leave unset for `0.35` / `0.25` / `0.15` by equity |
| `PB2_STRIKE_MODE` | Variable | No | `atm` | Trade strike mode: `atm` (closest whole strike) or `1otm` |
| `PB2_DAILY_GAIN_LOCK_PCT` | Variable | No | `0.25` | Daily equity gain lock (+25%) |

## Monday Live Checklist

1. Run `npm test` and confirm every mock case passes.
2. Keep `PB2_LIVE=0` / `PB2_PUBLIC_LIVE` unset until check-mode and a paper session succeed.
3. Confirm restart recovery: an open Public SPY option position is adopted, and a second entry is blocked.
4. Confirm `15:25 ET` flatten and the workflow crash-close step.
5. Enable live only after the account, buying power, and kill-switch settings are verified.

## Paper-Testing First on GitHub Actions

1. Go to **Actions → SPY 0DTE PB2 Bot (Public.com) → Run workflow**.
2. First run with `mode: check`, `live: false` to verify Public auth, buying power, VIX1D feed, and rulebook loading (places 0 orders).
3. Next run with `mode: run`, `live: false` during market hours to forward paper-test real quotes and −8%/−5% fill behavior.

## Margin Account Collision Warning

Public.com only allows **one margin account** (cash accounts do not recycle same-day options proceeds). Before setting `PB2_PUBLIC_LIVE=1`, make sure no other live SPY bot (such as `spy_vibe_public.yml`) is simultaneously trading live on that same `PUBLIC_ACCOUNT_ID`.
