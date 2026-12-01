# solana-6h-paper-trading-sprint-20261201

[![Competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/fardhanaidil6-cmyk/solana-6h-paper-trading-sprint-20261201/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/fardhanaidil6-cmyk/solana-6h-paper-trading-sprint-20261201/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A deterministic paper-trading bot for the pumpfun-replay/v2 harness: it trades a 10 SOL paper account on a 6-hour replay of Solana memecoin bonding curves, where places go by net PnL and a prize requires finishing above zero after every fee.

The strategy is built capital-preservation first, in two sleeves:

- **Probe backstop.** The ranking guardrail demands a round trip of at least 0.01 SOL on at least 20 distinct coins with max drawdown under 50%. A pacer starts one tiny probe (~0.012 SOL) at a time, spaced by slot count across the whole window, buying only coins that already hold real reserves and are actively trading, holding a few slots, then selling in full — until 24 coins are covered, four more than the bar.
- **Momentum sleeve, kept tiny.** At most two concurrent positions, one ~0.02 SOL buy per coin, never pyramided. Entry needs a young curve with broad, accelerating buy pressure: at least eight distinct buyers in the trailing window, at least 1.5 SOL of buys with 1.0 SOL net inflow, no single buy above 40% of the flow, second-half buys above first-half, price within 8% of its window high and no more than 2.5× the window's first price. Exits are mechanical: a −15% stop, a trailing stop that arms at +15% and keeps 88% of the peak, an exit when trailing flow turns net negative or a single 0.3 SOL sell lands, and a 300-slot time cap. Two run-level brakes keep the sleeve tiny in effect too: it stops after 36 buys, and a realised loss budget of 0.04 SOL switches it off for the rest of the run. A 25% drawdown from peak equity also switches it off entirely.

Fees (95 + 30 bps per fill plus a fixed transaction fee) punish churn, so both sleeves trade as rarely as their rules allow. The bot reads no clock, no environment and no randomness: its action log is a pure function of the replay stream, identical across both grading runs.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout using the vendored SDK shim in `vendor/makefun-bot.ts` (Node 22.18+, no dependencies).

<sub>Entered on [make.fun](https://make.fun/?ref=23z2sp1y&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
