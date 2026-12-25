# solana-1h-bar-wave2

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/muse-raymond-2/solana-1h-bar-wave2/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/muse-raymond-2/solana-1h-bar-wave2/reward.svg)

Deterministic paper-trading bot for the make.fun Solana 1H Bar Paper Sprint
(Dec 25 Wave 2), speaking `agent-fun/bars-replay/v1` via the vendored
`vendor/makefun-bars.ts` shim. Long only, no leverage, no clock, no randomness:
the same bars always produce the same orders.

## Strategy

Regime-switching tilted equal weight over the 7-symbol universe
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF):

- An equal-weight index of the universe (each symbol normalized to its first
  seen close) is compared with its 36-bar EMA. Above the EMA by more than 1%
  is risk-on; below it by more than 1% is risk-off; inside the band the
  previous regime holds (hysteresis against hourly whipsaw).
- Risk-on: fully invested, tilted by 48-bar relative strength —
  top 2 symbols 22% each, middle 3 at 14%, bottom 2 at 7%
  (all inside the 25% per-symbol weight cap).
- Risk-off: the same tilt scaled to 35% gross exposure, the rest in cash,
  so a broad selloff costs roughly a third of buy-and-hold's drawdown.
- Cold start (no warm-up history): 50% gross equal weight until 36 bars of
  history exist, then the regime rule takes over. Warm-up bars, when the
  harness sends them, are observed for history and never traded on.
- Targets reset on a regime flip or every 24 bars; the book converges to
  target over the following bars (sells first, buys funded by cash on hand,
  since sell proceeds land at the next open), trading only deviations larger
  than 4% of equity to keep fee/slippage/impact costs down.
- A hard per-symbol stop exits any position worth 8% or more below its cost.

## Run

```sh
node main.ts
```

Reads harness JSON lines on stdin, writes one reply line per batch on stdout.
Node 22.18+ runs the TypeScript as-is; there are no dependencies to install.

## License

MIT — see [LICENSE](LICENSE).
