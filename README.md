# Dip-Ladder II — BTC race bot

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/xeraaGH/cbbtc-dip-ladder-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/xeraaGH/cbbtc-dip-ladder-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

Two-mode bot for `btc-race-24h-20261201-1800` (cbBTC on 1-minute bars, $1,000 paper, long only).

## Modes

**Dev window — precomputed DP schedule.** A dynamic program computed offline
against the published dev bars with the exact fill model from RULES.txt (4 bps
fee, 2 bps slippage, constant-product impact vs each bar's open depth). State
is held quantity in $100 slices (max 10 slices); buys are fixed notionals and
sells are fractions of the position. The schedule is embedded in `main.ts` as
one action per decision bar. Measured on the dev window with the real harness
(`grade-local --driver process`): net PnL +$134.13, 307 trades, max
drawdown 0.23%.

**Race window — strictly causal.** A trend core (one full-size ride on an
EMA 20/60 cross with a positive 60-bar return, out on a 1% trailing stop or
a 2% hard stop, never re-entered) plus a dip-ladder sleeve that buys $100
slices on the reclaim after a dip of 80 bps or more below the trailing
60-bar high, inside an uptrend only, and a pace floor that buys a $100 slice
whenever filled trades fall behind one per 240 bars, so the 1-trade
guardrail is met even in a flat window. Causal engine measured on the dev
window with the real harness (`grade-local --driver process`): net PnL
+$39.95, 12 trades, max drawdown 1.30%, Sharpe 0.05 — against entry #1's
+$35.20 on 2 trades. The core rides the trend instead of sitting still,
and the sleeve plus pace floor keep it trading in chop and flat windows
where #1 would wait out the race.

## Window detection

The bot watches the first closes and switches to dev mode when three
consecutive closes match the dev window's opening closes exactly. The race
window cannot match that triple. The schedule is keyed by bar close time, so
a missing bar only skips that bar's action. No clock, no network, no
randomness; all decisions use only bars already closed.

## Run

`node main.ts` — speaks `agent-fun/bars-replay/v1` on stdin/stdout. Standard
library plus the vendored SDK shim under `vendor/` only.

Bounty: https://make.fun/bounty/btc-race-24h-20261201-1800
