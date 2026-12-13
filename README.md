# Pump Replay Momentum Prober

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/X3070968507/makefun-pump-replay-1843/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/X3070968507/makefun-pump-replay-1843/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
bounty (`pumpfun-replay/v2`, 10 SOL paper money, ranked by net PnL).

## Strategy

Launch-window momentum with broad-flow probing. Chasing a move that already happened makes a
bot exit liquidity, and the curve fee grinds it down; the cheap, skewed bet is many small, fast
shots taken while a launch is still proving itself:

- **Watch** every curve from its create event. A launch only becomes a candidate in its first
  moments, while at least four buys from three distinct wallets have printed (not a bundled cluster),
  the creator has not sold, sell flow is still small, and the price is at most 35% above the
  create price.
- **Enter tiny, never add.** One 0.02 SOL buy per coin; adding would mean buying the top of the
  first move. Total exposure is capped at a small slice of capital, keeping drawdown far from
  the 50% guardrail.
- **Exit fast:** 7% hard stop, 10% trailing stop once in profit, immediate exit if the creator sells,
  sharp flow reversal, or a short time limit. Half of a strong pop is banked once, and the rest
  rides with a wider trail.
- **Guardrail pacing:** tiny probe round trips (0.015 SOL) on fresh liquid coins whenever
  distinct-coin coverage lags the elapsed-time pace, so the run clears the 20-coin / 0.01 SOL
  round-trip guardrail even in a quiet window.

The bot is deterministic: no wall clock, no randomness, no network. Time comes only from batch
slots and event block times, and ties are broken by mint address, so two runs of the same replay
produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored byte-identical from the
  competition kit.
- `LICENSE` — MIT.

Paper money only; no real funds are traded.
