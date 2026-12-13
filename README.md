# Pyramid Sprinter — pump.fun paper sprint bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zelucian/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zelucian/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic trading bot for the six-hour pump.fun paper replay: 10 paper SOL,
five position slots, a one-percent-of-reserve order cap, and a guardrail of twenty
round trips of at least 0.01 SOL.

## Strategy

- **Alpha lane (four slots).** Enter young curves (under ten minutes old, real reserve
  3–30 SOL, price under 2.6× birth) only while buy flow is one-sided: at least
  1.5 SOL of buys in the last minute, at least 60% of flow, from at least six buyers.
- **Pyramiding.** The first buy is cap-limited and small. Size is added only while the
  position is already in profit (price ≥ 1.1× first entry) and buy flow still
  dominates, up to a 1.6 SOL target. Coins that merely stay alive get no more money.
- **Lazy exits.** Bank a double, trail a genuine runner (peak ≥ 3× entry, sell on a
  40% drop from peak), or cut a position marked under 35% of cost. Everything else is
  held: on the dev window, churn — not selection — was what reliably lost money,
  because curve fees, fixed transaction fees, and sell-side price impact tax every
  round trip.
- **Guardrail lane (one slot).** Tiny 0.021 SOL trips on young cheap curves, out
  within ten minutes, until 24 round trips are finished. Compliance is bought cheaply
  in its own slot instead of by churning the alpha book.

No clock, no randomness, no network: decisions come only from the hello, each batch,
its slot, and the orders already sent, so repeated executions match byte for byte.

## Layout

- `main.ts` — the strategy (`createSprinter`, also importable for local backtests)
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored unchanged

Run by the grader as `node main.ts`, speaking agent-fun/replay/v2 on stdin/stdout.
