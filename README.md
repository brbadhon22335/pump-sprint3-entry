# Strength, Held Briefly — a pump.fun paper-trading bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/brbadhon22335/pump-sprint3-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/brbadhon22335/pump-sprint3-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the make.fun
[Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3):
10 SOL of paper capital, replayed pump.fun bonding-curve data, no real money
and no external account.

## Strategy

Iterating against the kit's dev window showed that chasing fresh launches
loses (the price has already jumped by the end of the first slot, and the
median coin then bleeds), and that tight take-profits/stops lose too, because
two slots of fill latency make every discretionary exit land after the
reversal. The pocket that held up was strength held briefly:

- **Core** — when a coin's real SOL reserve first crosses 38 SOL (roughly
  halfway to curve completion), buy 0.08 SOL and hold about 200 slots.
- **Filler** — when a coin first crosses 26 SOL, buy 0.011 SOL, but only
  while the round-trip pace is behind what the 20-coin guardrail needs over
  a 6-hour window. Cheap insurance, not the edge.
- **Exits** — a time stop, a stale exit for coins that stop trading, and a
  catastrophe stop only. No take-profit cap, no trailing stop.

A tier triggers only on the batch where the reserve first crosses it, never
later: buying a coin that crossed while all five position slots were full
means buying after the move. Buys refuse fills that moved more than 600 bps
during the latency window. The bot is fully deterministic.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unmodified
- `LICENSE` — MIT

Local dev grade (kit `grade-local`, process driver): about breakeven on the
24-hour dev window, guardrails met, versus the equal-weight baseline's
negative PnL with guardrails missed. Past dev performance says nothing
about the final window.
