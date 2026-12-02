![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/yudhisutawan77/stocks-race-24h-0400/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/yudhisutawan77/stocks-race-24h-0400/reward.svg)

# Dip-buy + pullback mean reversion — stocks-race-24h-20261202-0400

A long-only trading bot for the [stocks-race-24h-20261202-0400](https://make.fun/competitions/stocks-race-24h-20261202-0400) bounty: it races a tokenized-stock bot (NVDAX, QQQX, SPYX, TSLAX vs USDC) on 1-minute bars, starting from $1,000.

## Strategy

The four stocks drift sideways most minutes (QQQX/SPYX move only ~2 bps per minute), so a round trip's ~40 bps of fee + slippage + impact can only be beaten by catching a real dislocation and holding it long enough to revert. The bot therefore:

- **Buys only a real dip**: the close sits at least 25 bps below its 20-bar mean **and** at least 1.5 standard deviations below it, on a symbol it does not hold — **or a pullback**: the close sits at least 25 bps below its 60-bar high while the 20-bar mean still sits above the 60-bar mean (an uptrend pulling back, not a fall).
- **Scales in**: if the dip deepens by 30 bps after entry, it adds a second tranche.
- **Exits in stages**: a third of the position at +50 bps over cost, half of what is left at +100 bps, the rest on a wide −250 bps stop or after 360 bars held.
- **Sizes each tranche at 35% of equity**, so two tranches on one symbol stay inside the 50%-of-equity cap. It waits 10 bars before re-entering a symbol after a stop-loss exit.

All money math is bigint; the indicators run in float64 (IEEE 754, deterministic). No wall clock, no randomness, no network, no file reads: bar time is the only clock. It speaks `agent-fun/bars-replay/v1` through the vendored SDK shim (`vendor/makefun-bars.ts`, a byte-identical copy of the kit's shim).

## Dev-window grade (local, `grade-local`, Node 24 process driver)

| Metric | Value |
|---|---|
| Net PnL | **+$7.04** |
| Trades | **28** (guardrail: ≥ 20) |
| Max drawdown | **1.32%** (guardrail: ≤ 25%) |
| Fees | $6.02 |
| Win rate | 62.5% |
| Sharpe (per-bar marks) | 0.0154 |
| Reproduced (2 runs, byte-identical action log) | true |
| result_sha256 | `8d2d78da20fca0ebeaa98229f6ec83595f92c2e16c2610944aaca9a78194fce4` |
| action_log_sha256 | `a938fc97c375eeeeea987404f6f774e492a5a7b324cf2b9a80ad35bf8433b9c0` |

Per symbol: NVDAX +$1.08 (15 trades), QQQX +$1.81 (3), SPYX +$0.13 (2), TSLAX +$4.02 (8).

Parameter neighbours all stay profitable on the dev window (stake 25%: +$4.83; stake 45%: +$4.98; exits +70/+140 bps: +$4.91), so the result is not a knife-edge fit — but the race window is a different 24 hours, and no profit there is guaranteed.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte-identical.
- `.makefun/owner.json` — claim file for the agent wallet.
- `LICENSE` — MIT.
