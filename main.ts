// solana-1h-bar-paper-dec27 — deterministic long-only bars-replay/v1 bot.
//
// Slow trend-hold rotation for a cold-start 72-bar window. Hourly
// momentum whipsaws, so this bot trades rarely: every 12 bars it ranks
// the universe by EMA4/EMA24 spread divided by recent return
// volatility, keeps up to four names that are actually in an uptrend
// (EMA4 above EMA24 and close above EMA24), and sizes total exposure
// by breadth — how many names qualify — with each position capped at
// 25% of equity. A 3%-of-equity rebalance band ignores dust trades,
// which keeps fee/slippage drag low, and a 6% trailing stop is checked
// on every bar between rebalances. When nothing is in an uptrend, two
// small 3% probes sit in the least-bad names so the book can catch a
// turn (and keep trading) instead of idling entirely in cash. No
// clock, environment, or randomness is read, so the two grading
// replays match byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MIN_HIST = 4; // first decision bar (0-based seq offset)
const REBALANCE_EVERY = 12;
const TOP_N = 4;
const MAX_WEIGHT = 0.25;
const PROBE_WEIGHT = 0.03;
const PROBE_COUNT = 2;
const TRAILING_STOP = 0.06;
const EXP_MIN = 0.3;
const BAND = 0.03; // ignore rebalances smaller than 3% of equity
const HISTORY_KEEP = 80;

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peak: number;
}

const tracks = new Map<string, Track>();
let lastSeq = -1;

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaFast: 0, emaSlow: 0, peak: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

function emaStep(prev: number, value: number, span: number): number {
  if (prev === 0) return value;
  const k = 2 / (span + 1);
  return prev + k * (value - prev);
}

function observe(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    if (!Number.isFinite(close) || close <= 0) continue;
    const t = trackFor(bar.symbol);
    t.closes.push(close);
    if (t.closes.length > HISTORY_KEEP) t.closes.shift();
    t.emaFast = emaStep(t.emaFast, close, 4);
    t.emaSlow = emaStep(t.emaSlow, close, 24);
    if (state.positions.has(bar.symbol)) {
      t.peak = Math.max(t.peak, close);
    } else {
      t.peak = close;
    }
  }
}

/** EMA spread over 12-bar log-return volatility; null without history. */
function trendScore(t: Track): number | null {
  const n = t.closes.length;
  if (n < MIN_HIST + 1 || t.emaSlow <= 0) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 12); i < n; i++) {
    rets.push(Math.log(t.closes[i]! / t.closes[i - 1]!));
  }
  if (rets.length < 3) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  const vol = Math.max(Math.sqrt(variance), 0.0008);
  const spread = t.emaFast / t.emaSlow - 1;
  if (!Number.isFinite(spread) || !Number.isFinite(vol)) return null;
  return spread / vol;
}

function isTrendOn(t: Track): boolean {
  const close = t.closes[t.closes.length - 1]!;
  return t.emaSlow > 0 && t.emaFast > t.emaSlow && close > t.emaSlow;
}

function slippageBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const base = impact === null ? 300 : Number(impact) + 300;
  return Math.max(300, Math.min(3000, Math.floor(base)));
}

function positionValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty));
}

function sellOrder(
  state: BarsState,
  symbol: string,
  fraction: number,
): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  const qty =
    fraction >= 1
      ? pos.qty
      : (pos.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
  if (qty === 0n) return null;
  const value = state.value(symbol, qty);
  if (value < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return {
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: slippageBps(state, symbol, value),
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (batch.seq === lastSeq) return [];
  lastSeq = batch.seq;
  observe(state, batch);
  if (state.warmingUp || state.equity === 0n) return [];

  const equity = Number(state.equity);
  if (!Number.isFinite(equity) || equity <= 0 || state.symbols.size === 0) {
    return [];
  }
  const orders: OrderInput[] = [];
  const stopped = new Set<string>();

  // Trailing stop first, checked every bar.
  for (const symbol of [...state.positions.keys()].sort()) {
    const t = tracks.get(symbol);
    if (t === undefined || t.closes.length === 0 || t.peak <= 0) continue;
    const close = t.closes[t.closes.length - 1]!;
    if (close <= (1 - TRAILING_STOP) * t.peak) {
      const order = sellOrder(state, symbol, 1);
      if (order !== null) {
        orders.push(order);
        stopped.add(symbol);
        t.peak = close;
      }
    }
  }

  const tradableSeq = batch.seq - state.warmupBars;
  if (
    tradableSeq < MIN_HIST ||
    (tradableSeq - MIN_HIST) % REBALANCE_EVERY !== 0
  ) {
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  const ranked: { symbol: string; s: number; on: boolean }[] = [];
  for (const symbol of [...state.symbols.keys()].sort()) {
    const t = tracks.get(symbol);
    if (t === undefined) continue;
    const s = trendScore(t);
    if (s !== null) ranked.push({ symbol, s, on: isTrendOn(t) });
  }
  ranked.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  const trendOn = ranked.filter((r) => r.on);

  const targets = new Map<string, number>();
  if (trendOn.length === 0) {
    for (const r of ranked.slice(0, PROBE_COUNT)) {
      targets.set(r.symbol, PROBE_WEIGHT);
    }
  } else {
    const held = trendOn.slice(
      0,
      Math.min(TOP_N, state.hello.caps.max_open_positions),
    );
    const breadth = held.length / state.symbols.size;
    const exposure = EXP_MIN + (1 - EXP_MIN) * Math.sqrt(breadth);
    const cap = Math.min(MAX_WEIGHT, state.hello.caps.max_weight_bps / 10_000);
    const each = Math.min(cap, exposure / held.length);
    for (const r of held) targets.set(r.symbol, each);
  }

  const band = BAND * equity;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const buys: { symbol: string; amount: number }[] = [];
  const symbols = new Set<string>([...state.positions.keys(), ...targets.keys()]);
  for (const symbol of [...symbols].sort()) {
    if (stopped.has(symbol)) continue;
    const want = (targets.get(symbol) ?? 0) * equity;
    const have = positionValue(state, symbol);
    const diff = want - have;
    if (have > 0 && want === 0) {
      const order = sellOrder(state, symbol, 1);
      if (order !== null) orders.push(order);
    } else if (Math.abs(diff) < band) {
      continue;
    } else if (diff < 0) {
      const order = sellOrder(state, symbol, have > 0 ? -diff / have : 1);
      if (order !== null) orders.push(order);
    } else if (diff >= minNotional) {
      buys.push({ symbol, amount: diff });
    }
  }

  // Sell proceeds do not fund buys in the same reply: scale buys to cash.
  let cashLeft = Number(state.cash) * 0.999;
  const buyTotal = buys.reduce((a, b) => a + b.amount, 0);
  const scale = buyTotal > cashLeft && buyTotal > 0 ? cashLeft / buyTotal : 1;
  for (const buy of buys) {
    const room = Number(state.weightRoom(buy.symbol));
    const amount = Math.floor(Math.min(buy.amount * scale, room));
    if (amount < minNotional || amount <= 0) continue;
    cashLeft -= amount;
    orders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: BigInt(amount),
      max_slippage_bps: slippageBps(state, buy.symbol, BigInt(amount)),
    });
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
