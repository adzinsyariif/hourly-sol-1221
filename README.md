# hourly-sol-1221

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/adzinsyariif/hourly-sol-1221/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/adzinsyariif/hourly-sol-1221/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic paper-trading bot for the make.fun **Hourly SOL/USDC Paper
Trading Challenge (Dec 21)** — 72 hours of forward hourly bars across
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, ranked by net PnL,
with a prize only for beating the equal-weight buy-and-hold baseline.

## How it trades

- **Start near the baseline.** The opening book is equal slices of all
  seven assets at 84% gross exposure, keeping a cash buffer.
- **Rotate on momentum.** Every 12 bars each asset is scored on
  volatility-normalised momentum (6/12/24h returns divided by hourly
  volatility). Only the strongest 3 names with a clearly positive score
  are held; in a broad uptrend (5+ assets trending up) that widens to 4
  names at 97% gross.
- **Breadth scales exposure.** Total invested weight rises with how many
  assets are trending up at all, so a falling tape parks most of the book
  in cash — where buy-and-hold cannot follow.
- **Risk brakes.** Per-asset targets cap at 24% (harness cap 25%), a 4%
  no-trade band limits fee churn, exposure halves if equity drawdown
  passes 12%, and a late-window guard forces a small rotation if the
  8-trade minimum is somehow still unmet.
- **Two-step rebalances.** Sells go out one bar, buys the next, because
  sell proceeds cannot fund buys inside the same reply.

## Running it

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol directly on
stdin/stdout and runs as-is on Node 22.18+ with nothing to install:

```sh
node main.ts
```

It reads no clock, environment, network or randomness: identical bars in,
identical orders out, byte for byte.

## License

MIT — see [LICENSE](LICENSE).
