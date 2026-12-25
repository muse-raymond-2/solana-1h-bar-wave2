// solana-1h-bar-wave2: regime-switching tilted equal weight for the make.fun
// Solana 1H Bar Paper Sprint (bars-replay/v1, long only, 25% per-symbol cap).
//
// Idea: hourly per-symbol trend signals whipsaw badly, so the regime call is
// made once, on an equal-weight index of the whole universe, against a slow
// 36-bar EMA with a +-1% hysteresis band. Risk-on holds the full book tilted
// toward 48-bar relative strength (22/14/7 by rank); risk-off holds the same
// tilt at 35% gross and keeps the rest in cash. A cold start (no warm-up)
// runs at 50% gross equal weight until the index EMA has 36 bars behind it.
// Targets reset on a regime flip or every 24 bars and the book converges over
// the next few bars, trading only deviations over 4% of equity, because each
// round trip pays fee + slippage + pool impact. A hard -8% stop per symbol
// cuts tail losers between rebalances.
//
// Deterministic: no clock, no environment, no Math.random; ties in the
// strength ranking break by symbol name. Orders decided on a bar fill at the
// next open; sell proceeds never fund same-reply buys, so convergence buys
// spend only cash already on hand and finish on later bars.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Index EMA span, in bars, for the regime call. */
const EMA_SPAN = 36;
/** Hysteresis band around the index EMA: flip only beyond +-1%. */
const BAND = 0.01;
/** Relative-strength lookback, in bars, for the rank tilt. */
const MOM_BARS = 48;
/** Target weights by strength rank (7 symbols): top 2, middle 3, bottom 2. */
const TILT = [0.22, 0.22, 0.14, 0.14, 0.14, 0.07, 0.07];
/** Gross exposure while risk-off; the rest stays in cash. */
const GROSS_OFF = 0.35;
/** Gross exposure before the regime is known (cold start, no warm-up). */
const GROSS_INIT = 0.5;
/** Bars between scheduled target resets (regime flips reset immediately). */
const REBAL_BARS = 24;
/** Bars after a reset during which the book converges to target. */
const CONVERGE_BARS = 4;
/** Trade only when a position deviates from target by more than this share of equity. */
const TOLERANCE = 0.04;
/** Hard stop: exit a position worth this fraction or more below its cost. */
const STOP = 0.08;
/** Slippage caps vs the decision close, wide enough to fill through impact and hourly gaps. */
const BUY_SLIPPAGE_BPS = 250;
/** Sells get the wider cap: a refused stop or de-risk exit costs more than a refused entry. */
const SELL_SLIPPAGE_BPS = 400;

interface Series {
  /** Closes in arrival order, raw price_scale units (ratios cancel the scale). */
  closes: number[];
  first: number;
}

const series = new Map<string, Series>();
let indexEma: number | null = null;
let barsSeen = 0;
let riskOn: boolean | null = null;
let targets = new Map<string, number>();
let targetAge = Number.POSITIVE_INFINITY;
let firstTradableSeq: number | null = null;

/** Fold one batch's bars into the index and per-symbol history. */
function observe(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const close = Number(bar.c);
    let s = series.get(bar.symbol);
    if (s === undefined) {
      s = { closes: [], first: close };
      series.set(bar.symbol, s);
    }
    s.closes.push(close);
  }
  let sum = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const s = series.get(symbol);
    if (s !== undefined && s.closes.length > 0) {
      sum += s.closes[s.closes.length - 1]! / s.first;
      count++;
    }
  }
  if (count === 0) return;
  const level = sum / count;
  indexEma = indexEma === null ? level : indexEma + (2 / (EMA_SPAN + 1)) * (level - indexEma);
  barsSeen++;
}

/** Return over the last MOM_BARS bars (or all history, if shorter). */
function strength(symbol: string): number {
  const s = series.get(symbol);
  if (s === undefined || s.closes.length < 2) return 0;
  const back = Math.min(MOM_BARS, s.closes.length - 1);
  return s.closes[s.closes.length - 1]! / s.closes[s.closes.length - 1 - back]! - 1;
}

/** Current regime: true risk-on, false risk-off, null while history is short. */
function regime(): boolean | null {
  if (barsSeen < EMA_SPAN || indexEma === null) return null;
  let sum = 0;
  let count = 0;
  for (const s of series.values()) {
    sum += s.closes[s.closes.length - 1]! / s.first;
    count++;
  }
  const level = sum / count;
  if (level > indexEma * (1 + BAND)) return true;
  if (level < indexEma * (1 - BAND)) return false;
  return riskOn ?? level > indexEma;
}

/** Reset target weights for the given regime (null = cold-start equal weight). */
function resetTargets(state: BarsState, on: boolean | null): void {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  targets = new Map();
  if (on === null || symbols.length !== TILT.length) {
    const gross = on === null ? GROSS_INIT : on ? 1 : GROSS_OFF;
    for (const symbol of symbols) targets.set(symbol, gross / symbols.length);
  } else {
    const gross = on ? 1 : GROSS_OFF;
    const ranked = [...symbols].sort((a, b) => strength(b) - strength(a) || (a < b ? -1 : 1));
    ranked.forEach((symbol, rank) => targets.set(symbol, TILT[rank]! * gross));
  }
  targetAge = 0;
}

await runBars({
  onBatch(state, batch) {
    observe(state, batch.bars);
    if (state.warmingUp) return [];
    if (firstTradableSeq === null) firstTradableSeq = state.seq;
    const rel = state.seq - firstTradableSeq;

    const now = regime();
    const flipped = now !== null && now !== riskOn;
    if (rel === 0 || flipped || (rel > 0 && rel % REBAL_BARS === 0)) {
      if (now !== null) riskOn = now;
      resetTargets(state, now);
    } else {
      targetAge++;
    }

    const equity = Number(state.equity);
    const orders: (SellInput | BuyInput)[] = [];
    const stopped = new Set<string>();

    // Hard stops first, every bar, whatever the targets say.
    for (const [symbol, held] of state.positions) {
      if (held.qty <= 0n) continue;
      const value = state.value(symbol, held.qty);
      if (value * 100n <= held.cost * BigInt(Math.round((1 - STOP) * 100))) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stopped.add(symbol);
      }
    }

    if (targetAge <= CONVERGE_BARS) {
      // Trim overweight and non-target positions toward target.
      for (const [symbol, held] of state.positions) {
        if (stopped.has(symbol)) continue;
        const value = Number(state.value(symbol, held.qty));
        const want = (targets.get(symbol) ?? 0) * equity;
        if (value - want > TOLERANCE * equity && value > 0) {
          const qty = BigInt(Math.floor(Number(held.qty) * ((value - want) / value)));
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      // Top up underweight targets with cash on hand (sell proceeds land next bar).
      let cash = state.cash;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const byTarget = [...targets.entries()].sort((a, b) => b[1] - a[1]);
      for (const [symbol, weight] of byTarget) {
        if (stopped.has(symbol) || state.close(symbol) === null) continue;
        const heldQty = state.positions.get(symbol)?.qty ?? 0n;
        const value = Number(state.value(symbol, heldQty));
        const want = weight * equity - value;
        if (want <= TOLERANCE * equity) continue;
        let spend = BigInt(Math.floor(want));
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > cash) spend = cash;
        if (spend < minNotional || spend <= 0n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
        cash -= spend;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
