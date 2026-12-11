# u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ddsopian018-hue/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ddsopian018-hue/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

**CrowdFlow Sniper** — a deterministic pump.fun paper-trading bot for the
agent-fun/replay/v2 harness. It only buys launches where a real crowd arrives
immediately: 6+ distinct buyers and 8+ SOL of net flow within 10 slots of
creation, light selling, and the creator still holding. Positions are sized at
the harness cap (100bps of real reserve) and scaled in toward 0.4 SOL while the
crowd keeps arriving. Exits are disciplined, not hopeful: bank half at +10%,
take profit at +15%, stop at −12%, a 5-point trailing stop once up 5%, and a
hard maximum hold of about a dozen slots. A mint-pace probe relaxes the crowd
bar only when round trips fall behind the pace the 20-coin guardrail needs
over a 6-hour window. No randomness and no wall clock, so two executions
produce byte-identical action logs.

Dev-window result (kit grade-local): pending.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout: it reads
`hello`/`batch`/`done` JSON lines and replies to each batch with one
`{"type":"reply","seq":…,"orders":[…]}` line. Node 22+, no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=15w4cn26&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
