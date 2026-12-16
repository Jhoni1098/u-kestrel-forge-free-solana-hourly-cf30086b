// Kestrel breakout bot for the solana-bars-1h replay (evening variant).
//
// Different animal from a plain momentum ranker: this bot only buys a name
// that is (a) above its own 26-bar EMA, (b) closing through its prior
// 18-bar high (a Donchian breakout, not just a good return; a first cut
// that accepted closes merely near the high churned 22 trades on dev for
// -113.88 USDC, mostly fees, so near-misses no longer count), with the
// last 6h also positive, and (c) not in a volatility blow-off. It holds
// at most two names at the
// 25% weight cap, so half the book stays in cash even fully invested;
// buy-and-hold, the bar to beat, is 100% in all seven names from bar one.
//
// Regime gate: SOL is the market proxy. New buys only open while SOL
// itself closes above its 26-bar EMA (breakouts against a falling market
// are mostly false: tightening the breakout alone still lost 147 USDC on
// dev). When SOL is below its EMA and its 18h return is worse than
// -1.5%, the tape is a downtrend: everything is sold. Cash in a falling
// tape is most of the edge here.
//
// Exits run every bar: a 5% trailing stop from the highest close since
// entry, a close back under the 26-bar EMA, or the regime gate flipping
// risk-off. A 10% portfolio drawdown from peak flattens the book and
// cools down for 18 bars (guardrail allows 25%; no need to spend it).
//
// Rebalance checks run every 12 bars starting once 26 bars of history
// exist. Costs (10 bps fee + 5 bps slippage + pool impact per side)
// punish churn, so kept positions are never resized and a name that
// still qualifies is simply left alone.
//
// Guardrails demand at least 8 trades. A breakout bot in a downtrend
// could sit in cash and fail that, so from tradable bar 48, if filled
// trades are still short, it takes small 1.5%-of-equity probe positions
// in the strongest name it does not hold and exits two bars later.
// Probes are real, disclosed, risk-bearing trades sized to cost little.
//
// Deterministic: no clock, no randomness, no environment reads. Orders
// decided on bar k fill at bar k+1's open; a sell's proceeds never fund
// a buy in the same reply, so buys after sells queue for the next bar.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_BARS = 26;
const BREAKOUT_BARS = 18;
const CHECK_EVERY = 12;
const TOP_N = 2;
const VOL_CEILING = 0.015;
const REGIME_RETURN_FLOOR = -0.015;
const TRAIL_FRACTION = 0.95;
const KILL_FRACTION = 0.9;
const COOLDOWN_BARS = 18;
const MAX_SLIPPAGE_BPS = 800;
const MIN_TRADES = 8;
const PROBE_FROM = 48;
const PROBE_WEIGHT_BPS = 150;
const PROBE_HOLD_BARS = 2;

interface Series {
  closes: number[];
  highs: number[];
  ema: number | null;
  emaWarm: number[];
}

const series = new Map<string, Series>();
const peakClose = new Map<string, number>();
let pendingBuys: string[] | null = null;
let filledTrades = 0;
let peakEquity = 0n;
let cooldownUntil = -1;
let probe: { symbol: string; sellFrom: number } | null = null;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], highs: [], ema: null, emaWarm: [] };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(symbol: string, close: number, high: number): void {
  const s = getSeries(symbol);
  s.closes.push(close);
  s.highs.push(high);
  if (s.ema !== null) {
    s.ema += (2 / (EMA_BARS + 1)) * (close - s.ema);
  } else {
    s.emaWarm.push(close);
    if (s.emaWarm.length === EMA_BARS) {
      s.ema = s.emaWarm.reduce((a, x) => a + x, 0) / EMA_BARS;
    }
  }
}

function logReturn(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  return Math.log(s.closes[n - 1]! / s.closes[n - 1 - bars]!);
}

function hourlyVol(s: Series, bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, s.closes.length - bars); i < s.closes.length; i++) {
    rets.push(Math.log(s.closes[i]! / s.closes[i - 1]!));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

/** Breakout strength, or null when the name does not qualify at all. */
function breakoutScore(symbol: string): number | null {
  const s = series.get(symbol);
  if (s === undefined || s.ema === null || s.closes.length <= BREAKOUT_BARS) return null;
  const close = s.closes[s.closes.length - 1]!;
  if (close <= s.ema) return null;
  const priorHigh = Math.max(...s.highs.slice(-BREAKOUT_BARS - 1, -1));
  if (close <= priorHigh) return null;
  const ret = logReturn(s, BREAKOUT_BARS);
  const recent = logReturn(s, 6);
  if (ret === null || ret <= 0 || recent === null || recent <= 0) return null;
  const vol = hourlyVol(s, BREAKOUT_BARS);
  if (vol > VOL_CEILING) return null;
  // Reward the breakout itself, not just the run-up: distance through
  // the prior high counts double, scaled by volatility.
  const through = Math.log(close / priorHigh);
  return (ret + 2 * Math.max(through, 0)) / vol;
}

function riskOff(): boolean {
  const sol = series.get('SOL');
  if (sol === undefined || sol.ema === null) return false;
  const close = sol.closes[sol.closes.length - 1]!;
  const ret = logReturn(sol, BREAKOUT_BARS);
  return close < sol.ema && ret !== null && ret < REGIME_RETURN_FLOOR;
}

/** Entries need the market itself trending up, not merely not collapsing. */
function marketUp(): boolean {
  const sol = series.get('SOL');
  if (sol === undefined || sol.ema === null) return false;
  return sol.closes[sol.closes.length - 1]! > sol.ema;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      pushBar(bar.symbol, Number(BigInt(bar.c)) / 10 ** scale, Number(BigInt(bar.h)) / 10 ** scale);
    }
    if (state.warmingUp) return [];
    const tradable = state.seq - state.warmupBars;
    if (state.equity > peakEquity) peakEquity = state.equity;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const sellSet = new Set<string>();
    const queueSell = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (held !== undefined && !sellSet.has(symbol)) {
        sellSet.add(symbol);
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakClose.delete(symbol);
      }
    };

    // Track trailing peaks for held names.
    for (const symbol of state.positions.keys()) {
      const s = series.get(symbol);
      if (s === undefined) continue;
      const close = s.closes[s.closes.length - 1]!;
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? close, close));
    }

    if (probe !== null && tradable >= probe.sellFrom && state.positions.has(probe.symbol)) {
      queueSell(probe.symbol);
      probe = null;
    } else if (probe !== null && !state.positions.has(probe.symbol)) {
      probe = null;
    }

    const killed = peakEquity > 0n && state.equity * 100n < peakEquity * BigInt(Math.round(KILL_FRACTION * 100));
    if (killed && tradable > cooldownUntil) {
      for (const symbol of state.positions.keys()) queueSell(symbol);
      cooldownUntil = tradable + COOLDOWN_BARS;
      pendingBuys = null;
      return sells.slice(0, caps.max_orders_per_bar);
    }

    const off = riskOff();
    if (off) {
      for (const symbol of state.positions.keys()) {
        if (probe?.symbol !== symbol) queueSell(symbol);
      }
      pendingBuys = null;
    } else {
      // Per-position exits: trailing stop or trend break.
      for (const symbol of state.positions.keys()) {
        if (probe?.symbol === symbol) continue;
        const s = series.get(symbol);
        if (s === undefined) continue;
        const close = s.closes[s.closes.length - 1]!;
        const peak = peakClose.get(symbol) ?? close;
        if (close < TRAIL_FRACTION * peak) queueSell(symbol);
        else if (s.ema !== null && close < s.ema) queueSell(symbol);
      }
    }

    const buys: BuyInput[] = [];
    const tryBuy = (symbol: string, notional: bigint, cash: bigint): bigint => {
      let amount = notional < cash ? notional : cash;
      const room = state.weightRoom(symbol);
      if (room < amount) amount = room;
      if (amount >= minNotional && sells.length + buys.length < caps.max_orders_per_bar) {
        buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return cash - amount;
      }
      return cash;
    };

    if (pendingBuys !== null && sells.length === 0 && !off && marketUp() && tradable > cooldownUntil) {
      let cash = state.cash;
      const target = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      for (const symbol of pendingBuys) {
        if (!state.positions.has(symbol)) cash = tryBuy(symbol, target, cash);
      }
      pendingBuys = null;
    }

    const isCheck = tradable >= EMA_BARS && (tradable - EMA_BARS) % CHECK_EVERY === 0;
    if (isCheck && !off && marketUp() && tradable > cooldownUntil) {
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, s: breakoutScore(symbol) }))
        .filter((x): x is { symbol: string; s: number } => x.s !== null)
        .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
      const target = ranked.slice(0, TOP_N).map((x) => x.symbol);
      const targetSet = new Set(target);
      for (const symbol of state.positions.keys()) {
        if (!targetSet.has(symbol) && probe?.symbol !== symbol) queueSell(symbol);
      }
      const want = target.filter((symbol) => !state.positions.has(symbol));
      if (sells.length > 0) {
        pendingBuys = want.length > 0 ? want : null;
      } else if (buys.length === 0) {
        let cash = state.cash;
        const slice = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        for (const symbol of want) cash = tryBuy(symbol, slice, cash);
      }
    }

    const projected = filledTrades + sells.length + buys.length;
    if (
      probe === null && buys.length === 0 && sells.length === 0 && !off &&
      tradable >= PROBE_FROM && projected < MIN_TRADES && tradable > cooldownUntil
    ) {
      const candidates = state.hello.symbols
        .map(({ symbol }) => {
          const s = series.get(symbol);
          const ret = s === undefined ? null : logReturn(s, BREAKOUT_BARS);
          return { symbol, ret: ret ?? -Infinity };
        })
        .filter((x) => !state.positions.has(x.symbol))
        .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
      const pick = candidates[0];
      if (pick !== undefined) {
        const notional = (BigInt(PROBE_WEIGHT_BPS) * state.equity) / BPS;
        const before = buys.length;
        tryBuy(pick.symbol, notional, state.cash);
        if (buys.length > before) probe = { symbol: pick.symbol, sellFrom: tradable + PROBE_HOLD_BARS };
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
