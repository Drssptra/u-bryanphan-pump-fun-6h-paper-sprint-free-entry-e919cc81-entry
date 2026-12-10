# u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Drssptra/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Drssptra/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Patient Momentum Sprint: a deterministic pump.fun paper-trading bot for the
agent-fun/replay/v2 harness (10 SOL paper, 6h window). It waits for confirmed
momentum — sustained buy-side volume from many distinct buyers and a rising
price, without chasing vertical spikes — sizes by conviction under the
harness cap, lets winners run with a wide trailing take-profit, and cuts
losers on a tight invalidation stop, momentum-death exit, or time stop.
Small probe clips on liquid coins keep the 20-coin round-trip guardrail
reachable when confirmed setups are scarce. No clock, no randomness, no
network: decisions depend only on the replay batches.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout (hello/batch/done in,
one reply per batch out), using the vendored SDK shim in
`vendor/makefun-bot.ts`. Grade it locally with the competition kit:
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=drssptra&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
