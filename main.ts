// Dip-buy + pullback mean reversion on 1-minute bars, long only.
//
// What the dev window taught (see README): the four stocks drift sideways most
// minutes (QQQX/SPYX barely move: ~2 bps/minute), so a round trip's ~40 bps of
// fee + slippage + impact can only be beaten by catching a real dislocation and
// holding it long enough to revert. This bot therefore:
//   - buys only a real dip: the close at least DIP_MIN below its 20-bar mean AND
//     at least Z_ENTRY deviations below it, on a symbol it does not hold; or a
//     pullback: the close at least PB_MIN below its 60-bar high while the 20-bar
//     mean still sits above the 60-bar mean (an uptrend pulling back, not a fall);
//   - adds a second tranche if the dip deepens by ADD_BPS after entry;
//   - exits in stages: a third at +T1 over cost, half of what is left at +T2,
//     the rest on a wide stop (-STOP_BPS), or after MAX_HOLD bars;
//   - sizes each tranche at a quarter of equity, so two tranches on one symbol
//     stay inside the 50%-of-equity cap.
//
// All money math is bigint; the indicators run in float64 (IEEE 754,
// deterministic). No wall clock, no randomness, no network, no file reads: bar
// time is the only clock.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tunable parameters (grid-searched on the dev window, see README) ---
const LOOKBACK = 20; // bars for the dip mean / dispersion
const SLOW = 60; // bars for the trend mean and the pullback high
const Z_ENTRY = -1.5; // dip entry: z-score at or below this
const DIP_MIN_BPS = 25; // dip entry: close at least this far below the mean (bps)
const NOISE_MIN_BPS = 5; // dip entry: dispersion must be at least this (bps of mean)
const PB_MIN_BPS = 25; // pullback entry: close at least this far below the 60-bar high (bps)
const ADD_BPS = 30; // scale-in: dip deepens by at least this after entry
const T1_BPS = 50; // staged exit 1: sell a third at this return over cost (bps)
const T2_BPS = 100; // staged exit 2: sell half of the rest at this return (bps)
const STOP_BPS = 250; // full exit: return at or below minus this (bps)
const MAX_HOLD = 360; // full exit: bars held at most this long
const COOLDOWN = 10; // bars to wait before re-entering a symbol after a stop exit
const STAKE_BPS = 3500; // each tranche: 35% of equity (two tranches cap at 50% weight)
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  closes: number[]; // last LOOKBACK closes, oldest first
  closesSlow: number[]; // last SLOW closes, oldest first
  entrySeq: number; // seq when the current position first appeared, -1 when flat
  entryDipBps: number; // dip (bps below LOOKBACK mean) at entry
  tranches: number; // buys so far into the current position
  stage: number; // staged-exit progress: 0, 1 or 2
  stopSeq: number; // seq of the last stop-loss exit, -1 when none
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], closesSlow: [], entrySeq: -1, entryDipBps: 0, tranches: 0, stage: 0, stopSeq: -1 };
    series.set(symbol, s);
  }
  return s;
}

function push(bar: Bar): void {
  const s = getSeries(bar.symbol);
  s.closes.push(Number(bar.c));
  if (s.closes.length > LOOKBACK) s.closes.shift();
  s.closesSlow.push(Number(bar.c));
  if (s.closesSlow.length > SLOW) s.closesSlow.shift();
}

/** Mean and population std of the values, or null when short. */
function meanStd(values: number[]): { mean: number; std: number } | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  let sq = 0;
  for (const v of values) {
    const d = v - mean;
    sq += d * d;
  }
  return { mean, std: Math.sqrt(sq / values.length) };
}

/** Return over cost in bps, truncated toward zero (bigint). */
function retBps(value: bigint, cost: bigint): bigint {
  if (cost === 0n) return 0n;
  return ((value - cost) * 10_000n) / cost;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    for (const bar of batch.bars) push(bar);
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    const entries: string[] = [];

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      const ms = meanStd(s.closes);
      if (ms === null || ms.std === 0 || s.closes.length < LOOKBACK) continue;
      const slowMs = meanStd(s.closesSlow);
      const z = (c - ms.mean) / ms.std;
      const dipBps = ((ms.mean - c) * 10_000) / ms.mean;
      const noiseBps = (ms.std * 10_000) / ms.mean;
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        if (s.entrySeq < 0) s.entrySeq = state.seq;
        const value = state.value(symbol, held.qty);
        const ret = retBps(value, held.cost);
        // Staged profit-taking: a third at +T1, half of the rest at +T2. When a
        // staged sell is placed this batch, the full exit waits for the next
        // bar: both sells would otherwise claim the same units.
        let staged = false;
        if (s.stage === 0 && ret >= BigInt(T1_BPS)) {
          const qty = held.qty / 3n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.stage = 1;
            staged = true;
          }
        } else if (s.stage === 1 && ret >= BigInt(T2_BPS)) {
          const qty = held.qty / 2n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.stage = 2;
            staged = true;
          }
        }
        // Full exit on the wide stop or the hold cap (after any staged sells).
        const restValue = state.value(symbol, held.qty);
        const restRet = retBps(restValue, held.cost);
        const tooLong = state.seq - s.entrySeq >= MAX_HOLD;
        if (!staged && (restRet <= BigInt(-STOP_BPS) || tooLong)) {
          if (restRet <= BigInt(-STOP_BPS)) s.stopSeq = state.seq;
          s.entrySeq = -1;
          s.tranches = 0;
          s.stage = 0;
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        // Scale-in: the dip deepened after entry and no profit has been taken yet.
        if (s.stage === 0 && s.tranches < 2 && dipBps >= s.entryDipBps + ADD_BPS) {
          entries.push(symbol);
        }
        continue;
      }

      // Flat: look for a dip or a pullback worth buying.
      s.entrySeq = -1;
      s.tranches = 0;
      s.stage = 0;
      if (state.seq - s.stopSeq < COOLDOWN) continue;
      const dipSignal = z <= Z_ENTRY && dipBps >= DIP_MIN_BPS && noiseBps >= NOISE_MIN_BPS;
      let pbSignal = false;
      if (slowMs !== null && s.closesSlow.length >= SLOW && ms.mean > slowMs.mean) {
        let high = 0;
        for (const v of s.closesSlow) if (v > high) high = v;
        const pbBps = ((high - c) * 10_000) / high;
        pbSignal = pbBps >= PB_MIN_BPS;
      }
      if (dipSignal || pbSignal) {
        s.entryDipBps = dipBps;
        entries.push(symbol);
      }
    }

    // Sells are already in `orders`; append the buys (entries + scale-ins), capped.
    const stake = (BigInt(STAKE_BPS) * state.equity) / BPS;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    for (const symbol of entries) {
      if (orders.length >= caps.max_orders_per_bar) break;
      // A scale-in must not push the position past the weight cap.
      const held = state.positions.get(symbol);
      const heldValue = held !== undefined ? state.value(symbol, held.qty) : 0n;
      const room = byWeight - heldValue;
      let slice = stake < room ? stake : room;
      if (cash < slice) slice = cash;
      if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      const s = getSeries(symbol);
      s.tranches += 1;
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
