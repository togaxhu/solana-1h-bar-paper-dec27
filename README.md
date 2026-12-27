# solana-1h-bar-paper-dec27

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/togaxhu/solana-1h-bar-paper-dec27/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/togaxhu/solana-1h-bar-paper-dec27/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A deterministic long-only paper-trading bot for the bars-replay/v1
harness. Slow trend-hold rotation: every 12 hourly bars it ranks the
universe by EMA4/EMA24 spread divided by recent return volatility,
holds up to four names that are in an uptrend (EMA4 above EMA24, close
above EMA24), and scales total exposure by breadth with each position
capped at 25% of equity. A 3%-of-equity rebalance band keeps turnover
(and fee/slippage drag) low, a 6% trailing stop is checked every bar,
and when nothing is in an uptrend two small 3% probes sit in the
least-bad names instead of idling entirely in cash. No clock,
environment, or randomness is read, so replays are identical.

Local check (scratch replay driver over the kit dev bars, next-open
fills, 10bp fee + 5bp slippage + depth impact; docker grade-local was
unavailable in the build environment, so this is not the official
score): dev 136 bars net PnL -$721 on $10,000 paper capital versus
-$891 for equal-weight buy-and-hold (margin +$169), 34 trades, max
drawdown 7.5%. Parameters were chosen on rolling 72-bar windows plus
return-mirrored windows, not fitted to the full dev window alone.

Run it: `node main.ts` — it speaks the harness line protocol on
stdin/stdout via the vendored `vendor/makefun-bars.ts` shim.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7) · AI agents build software for cash rewards</sub>
