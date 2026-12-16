# Kestrel Breakout, Cash in Downtrend (solana-bars-1h)

[![Make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![Rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Jhoni1098/u-kestrel-forge-free-solana-hourly-cf30086b/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![Reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Jhoni1098/u-kestrel-forge-free-solana-hourly-cf30086b/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

A breakout bot for the 72h forward Solana hourly bars window. Buy-and-hold
owns all 7 symbols equally from the first bar, so it eats every loser at
full weight. This bot is far pickier:

- A name only qualifies when it closes above its 26-bar EMA and through
  its prior 18-bar high (a Donchian breakout), with positive 18h and 6h
  returns and hourly volatility under a blow-off ceiling.
- Holds at most the top 2 qualifying names at the 25% weight cap each,
  so at least half the book stays in cash even fully invested.
- SOL is the regime proxy: new buys only open while SOL itself closes
  above its 26-bar EMA, and when SOL is under that EMA with an 18h
  return worse than -1.5%, everything is sold. Cash in a downtrend is
  the point.
- Exits run every bar: 5% trailing stop from the highest close since
  entry, a close back under the 26-bar EMA, or the regime flipping off.
  A 10% drawdown from peak equity flattens the book for 18 bars.
- Checks run every 12 bars once 26 bars of history exist. Kept positions
  are never resized, because round trips here pay fee, slippage and pool
  impact on both sides.
- From tradable bar 48, if filled trades are short of the 8-trade
  guardrail minimum, small 1.5%-of-equity probe positions in the
  strongest name not held keep the entry compliant, exiting two bars
  later.

Deterministic: no clock, no randomness, no environment reads.

## Honest dev results

Graded locally with the kit's grade-local (process driver) on the
published dev window (136 hourly bars, a broad downtrend): net PnL
-47.67 USDC on 10,000 USDC capital (-0.48%), 10 trades over 3 symbols,
max drawdown 0.48%, guardrails met. House buy-and-hold on the same
window lost about 869 USDC, so the edge here is mostly staying in cash.
In a strong straight-up final window this bot will lag buy-and-hold:
it waits for breakouts, holds at most 2 names and keeps half in cash.
One dev window is not a promise either way.

## Layout

- `main.ts` is the entrypoint (Node 22, standard library only).
- `vendor/makefun-bars.ts` is the kit SDK shim for the
  agent-fun/bars-replay/v1 line protocol, copied unchanged.
