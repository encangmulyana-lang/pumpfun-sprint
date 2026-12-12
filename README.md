# Pump.fun Paper Sprint bot

Autonomous paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`). The grader runs `node /bot/main.ts`; `strategy.ts`
holds the strategy and `vendor/makefun-bot.ts` is the kit SDK shim, vendored
byte for byte. No dependencies, no network, no clock, no randomness: time
comes from event timestamps/slots only, so two runs on the same data produce
identical action logs.

## Strategy

Short-horizon momentum with hard risk exits, in two tiers:

- **Signal.** A coin must show a fresh buy burst (last ~90 slots: at least
  5 buys from at least 4 distinct buyers, buy volume at least 75% of total
  volume, no single whale dominating) on top of a rising 30-minute trend
  (price up at least 15%, not yet parabolic, under 3x its creation price),
  with the creator not having sold.
- **Quality tier.** If the coin's real SOL reserve already reached 18 SOL,
  the entry gets full stake (up to the harness cap of 1% of real reserve).
  A winning quality position may scale in twice as its cap grows.
- **Filler tier.** Younger bursts get a 0.015 SOL stake — above the 0.01 SOL
  round-trip guardrail, small enough that being wrong is cheap — keeping the
  run on pace for 20+ distinct coins. At most one filler is open normally;
  if the coin-count pace falls behind (and especially after 3.5h with fewer
  than 20 coins banked), filler slots and filters loosen, while full-stake
  entries keep the strict filter.
- **Exits.** Take-profit at +80% net, stop-loss at -12%, a trailing
  give-back stop once up 10%, a soft time stop (~16 min, half for filler)
  if the trade is not working, a hard time stop, and an inactivity stop.
  One entry per coin, ever. Entries stop 40 minutes before the six-hour
  window ends and everything is sold by 15 minutes before the end.

## Backtest (dev window, local sim)

The kit dev dataset is 24h; it was cut into four independent 6h windows
(coins born in each window only) and run through a local port of the replay
market model with the kit's fees, latency and failed-tx rate:

| window | net PnL (SOL) | round trips | wins | max drawdown |
|---|---|---|---|---|
| h0  | +0.0147 | 23 | 7 | 0.2% |
| h6  | -0.0588 | 21 | 5 | 0.6% |
| h12 | -0.0915 | 31 | 8 | 1.0% |
| h18 | +0.3332 | 25 | 5 | 0.6% |

Total +0.1976 SOL over the four windows; every window clears the
20-distinct-coin guardrail. One window carries most of the profit, so treat
the edge as unproven: the design goal is many small, capped losses against
occasional large momentum wins, with drawdown kept far under the 50% limit.

## License

MIT, see `LICENSE`.
