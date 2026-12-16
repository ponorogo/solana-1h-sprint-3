// Slow Tide III — a cash-disciplined hourly-bars bot for a 72-hour forward window.
//
// Fees are the enemy: every round trip pays ~30bps (10bps fee + 5bps slippage
// each way, plus impact), so this bot trades rarely and only on slow signals.
//
//   - Probe first: 4% of equity into each major (SOL, WETH) on the first bar,
//     so a window that trends from the open is never watched from all cash,
//     while a falling window costs only a small probe.
//   - Decide every 6 bars, never in between (hard stops excepted). The score
//     is volatility-adjusted slow momentum: log returns over 6/12/24 bars,
//     each divided by realised hourly vol x sqrt(horizon), blended with an
//     EMA(6)/EMA(18) trend term in the same vol units.
//   - Wide hysteresis: enter above +0.30 (majors) / +0.55 (alts — bounce
//     entries in alts/memecoins are the expensive mistake, so they must
//     prove more; majors are the beta backbone), exit below -0.20 after a
//     12-bar minimum hold, or immediately below -0.75. Between the bands a
//     position is simply left alone. Re-entry cools down 12 bars. Confirmed
//     positions top up toward target at score > +0.40 when held below 70%
//     of target, at most once per 18 bars and at most +6% of equity per
//     top-up, so a bear-market bounce cannot scale a probe to full size
//     in one step; a real trend still reaches full size over the window
//     through repeated top-ups, it just has to keep proving itself.
//   - Cash discipline with upside participation: gross exposure is capped
//     by breadth (the share of the universe with a positive score). Weak
//     breadth keeps most capital in cash. But strong breadth (>= 5 of 7
//     symbols positive AND mean score >= +0.25, so a thin bear-market
//     bounce does not qualify) is a broad rally, and the prize is beating a
//     fully-invested buy-and-hold, so then the gross cap rises to 95%,
//     entry bars drop to +0.15 (majors) / +0.30 (alts) and the cash
//     reserve shrinks to 3%. Positions are sized by score and inverse
//     volatility, capped at 25% majors (28% in strong breadth) / 15%
//     alts; in strong breadth only, a final entry/top-up may be partially
//     sized to fill the remaining gross room instead of being skipped.
//   - Guardrails: a -7% hard stop per position, a drawdown brake (sell the
//     weakest past -8% from peak equity, exit all past -12%), a profit lock
//     (+9% with fading momentum exits), no new position in the last 6 bars
//     of the 72-bar window, and small guardrail probes late in the window
//     if filled trades plus open positions would miss the 8-trade minimum.
//
// Deterministic: float64 arithmetic on bar closes only; no clock, no random,
// no environment. Orders fill at the next bar's open per the harness.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAJORS = new Set(['SOL', 'WETH', 'JITOSOL']);
const PROBE_SYMBOLS = ['SOL', 'WETH'];
const PROBE_BPS = 400n; // 4% of equity each
const EVAL_EVERY = 6;
const MAX_POSITIONS = 4;
const MIN_HOLD_BARS = 12;
const COOLDOWN_BARS = 12;
const LAST_ENTRY_SEQ = 65; // no new position in the last 6 bars of 72
const ENTER_MAJOR = 0.3;
const ENTER_ALT = 0.55;
const ENTER_MAJOR_STRONG = 0.15;
const ENTER_ALT_STRONG = 0.3;
const STRONG_BREADTH = 5 / 7; // >= 5 of 7 symbols with a positive score
const EXIT_SCORE = -0.2;
const PANIC_SCORE = -0.75;
const TOPUP_SCORE = 0.4;
const TOPUP_STEP = 0.06; // max +6% of equity per top-up
const HARD_STOP = 0.93; // value vs cost
const PROFIT_LOCK = 1.09;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;

interface Series {
  closes: number[]; // log-price, for return maths
  emaFast: number;
  emaSlow: number;
  seeded: boolean;
}

const series = new Map<string, Series>();
const entrySeq = new Map<string, number>();
const lastTopupSeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0;
let lastBrakeSeq = -100;
let haltUntil = -1;
let probed = false;

function pushClose(symbol: string, close: bigint): void {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, seeded: false };
    series.set(symbol, s);
  }
  const logPrice = Math.log(Number(close));
  s.closes.push(logPrice);
  if (!s.seeded) {
    s.emaFast = logPrice;
    s.emaSlow = logPrice;
    s.seeded = true;
  } else {
    s.emaFast += (2 / 7) * (logPrice - s.emaFast);
    s.emaSlow += (2 / 19) * (logPrice - s.emaSlow);
  }
}

/** Realised hourly volatility from the last up-to-24 log returns, floored. */
function vol(s: Series): number {
  const n = s.closes.length;
  const from = Math.max(1, n - 24);
  if (n - from < 3) return 0.006;
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = s.closes[i]! - s.closes[i - 1]!;
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.max(0.0025, Math.sqrt(varSum / rets.length));
}

/** Volatility-adjusted slow-momentum score, in hourly-vol units. */
function score(symbol: string): number | null {
  const s = series.get(symbol);
  if (s === undefined || s.closes.length < 7) return null;
  const v = vol(s);
  const last = s.closes[s.closes.length - 1]!;
  let weighted = 0;
  let weights = 0;
  const horizons: [number, number][] = [
    [6, 0.25],
    [12, 0.35],
    [24, 0.4],
  ];
  for (const [h, w] of horizons) {
    if (s.closes.length > h) {
      weighted += w * ((last - s.closes[s.closes.length - 1 - h]!) / (v * Math.sqrt(h)));
      weights += w;
    }
  }
  if (weights === 0) return null;
  const momentum = weighted / weights;
  const trend = (s.emaFast - s.emaSlow) / (v * Math.sqrt(6));
  return 0.75 * momentum + 0.25 * trend;
}

function targetWeight(symbol: string, sc: number, strong = false): number {
  const s = series.get(symbol)!;
  const base = MAJORS.has(symbol) ? 0.2 : symbol === 'RAY' ? 0.12 : 0.1;
  const scoreScale = 0.75 + 0.35 * Math.min(Math.max(sc, 0), 1.5);
  const volScale = Math.min(1.25, Math.max(0.65, 0.006 / vol(s)));
  const cap = MAJORS.has(symbol) ? (strong ? 0.28 : 0.25) : 0.15;
  return Math.min(cap, base * scoreScale * volScale);
}

function grossCap(breadth: number, strong = false): number {
  if (strong) return 0.95;
  if (breadth >= 0.6) return 0.85;
  if (breadth >= 0.43) return 0.6;
  if (breadth >= 0.29) return 0.4;
  return 0.18;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) pushClose(bar.symbol, BigInt(bar.c));
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const selling = new Set<string>();

    const sell = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (held === undefined || selling.has(symbol)) return;
      selling.add(symbol);
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      entrySeq.delete(symbol);
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    };

    // First tradable bar: small probes in the majors, nothing else.
    if (!probed) {
      probed = true;
      for (const symbol of PROBE_SYMBOLS) {
        if (state.close(symbol) === null) continue;
        const notional = (state.equity * PROBE_BPS) / BPS;
        if (notional >= minNotional) {
          entrySeq.set(symbol, seq);
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // Scores for the whole universe.
    const scores = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const sc = score(symbol);
      if (sc !== null) scores.set(symbol, sc);
    }
    const breadth = scores.size === 0 ? 0 : [...scores.values()].filter((x) => x > 0).length / scores.size;
    const meanScore = scores.size === 0 ? 0 : [...scores.values()].reduce((a, b) => a + b, 0) / scores.size;

    // Hard stops and the drawdown brake run every bar; everything else waits
    // for a 6-bar evaluation so noise cannot churn the book.
    let brake = false;
    if (drawdown > 0.12 && state.positions.size > 0) {
      for (const symbol of [...state.positions.keys()]) sell(symbol);
      haltUntil = seq + 18;
      brake = true;
    } else if (drawdown > 0.08 && state.positions.size > 1 && seq - lastBrakeSeq >= 12) {
      const weakest = [...state.positions.keys()].sort((a, b) => (scores.get(a) ?? 0) - (scores.get(b) ?? 0))[0]!;
      sell(weakest);
      lastBrakeSeq = seq;
      brake = true;
    }
    for (const [symbol, held] of state.positions) {
      const value = Number(state.value(symbol, held.qty));
      if (held.cost > 0n && value < HARD_STOP * Number(held.cost)) sell(symbol);
    }
    if (brake || orders.length > 0) return orders.slice(0, caps.max_orders_per_bar);
    if (seq % EVAL_EVERY !== 0 || seq < EVAL_EVERY) return [];

    // Exits: hysteresis band, minimum hold, profit lock.
    for (const [symbol, held] of state.positions) {
      const sc = scores.get(symbol);
      if (sc === undefined) continue;
      const heldBars = seq - (entrySeq.get(symbol) ?? seq);
      const value = Number(state.value(symbol, held.qty));
      const profitLock = held.cost > 0n && value > PROFIT_LOCK * Number(held.cost) && sc < 0.1;
      if (sc < PANIC_SCORE || profitLock || (sc < EXIT_SCORE && heldBars >= MIN_HOLD_BARS)) sell(symbol);
    }
    // A sell's proceeds never fund a same-reply buy; rotate next evaluation.
    if (orders.length > 0) return orders.slice(0, caps.max_orders_per_bar);
    if (seq > LAST_ENTRY_SEQ || seq < haltUntil) return [];

    // Current gross exposure as a fraction of equity.
    let gross = 0;
    for (const [symbol, held] of state.positions) gross += Number(state.value(symbol, held.qty)) / equity;
    const strong = breadth >= STRONG_BREADTH && meanScore >= 0.25;
    const cap = grossCap(breadth, strong);
    let cash = state.cash;
    // Strong breadth: deploy nearly everything (3% reserve) to keep up with
    // a fully-invested benchmark; otherwise keep the 8% cash discipline.
    const cashReserve = (state.equity * (strong ? 3n : 8n)) / 100n;

    const buy = (symbol: string, weight: number): boolean => {
      if (orders.length >= caps.max_orders_per_bar) return false;
      let notional = BigInt(Math.floor(weight * equity));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const spendable = cash > cashReserve ? cash - cashReserve : 0n;
      if (notional > spendable) notional = spendable;
      if (notional < minNotional) return false;
      cash -= notional;
      gross += Number(notional) / equity;
      if (!state.positions.has(symbol)) entrySeq.set(symbol, seq);
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      return true;
    };

    // Top up a confirmed probe/position toward target, at most every
    // 18 bars; a partial top-up that fills the gross room is fine, a
    // sliver under 4% of equity is not worth the fees.
    for (const [symbol, held] of state.positions) {
      const sc = scores.get(symbol);
      if (sc === undefined || sc < TOPUP_SCORE) continue;
      if (seq - (lastTopupSeq.get(symbol) ?? -100) < 18) continue;
      const current = Number(state.value(symbol, held.qty)) / equity;
      const target = targetWeight(symbol, sc, strong);
      if (current < 0.7 * target) {
        const room = cap + 0.02 - gross;
        // Partial top-ups only in strong breadth; otherwise the full
        // top-up must fit inside the cap, as before.
        const step = Math.min(target - current, TOPUP_STEP);
        const size = strong ? Math.min(step, room) : step;
        if (size >= 0.04 && size <= room && buy(symbol, size)) lastTopupSeq.set(symbol, seq);
      }
    }

    // New entries, best score first, inside the breadth gross cap. Entry
    // bars drop in strong breadth so a broad rally is joined early; the
    // last entry may be partially sized (>= 7% of equity) to use the
    // remaining gross room rather than sitting in cash.
    const enterMajor = strong ? ENTER_MAJOR_STRONG : ENTER_MAJOR;
    const enterAlt = strong ? ENTER_ALT_STRONG : ENTER_ALT;
    const candidates = [...scores.entries()]
      .filter(([symbol, sc]) => !state.positions.has(symbol) && seq >= (cooldownUntil.get(symbol) ?? -1))
      .filter(([symbol, sc]) => sc > (MAJORS.has(symbol) ? enterMajor : enterAlt))
      .sort((a, b) => b[1] - a[1]);
    let slots = MAX_POSITIONS - state.positions.size;
    for (const [symbol, sc] of candidates) {
      if (slots <= 0) break;
      const room = cap + 0.02 - gross;
      const target = targetWeight(symbol, sc, strong);
      // Partial final entry only in strong breadth; otherwise the full
      // target weight must fit inside the cap, as before.
      const weight = strong ? Math.min(target, room) : target;
      if (weight < 0.07 || weight > room) continue;
      if (buy(symbol, weight)) slots--;
    }

    // Guardrail probes: the window needs at least 8 trades. If filled trades
    // plus open positions (flattened at the end) would fall short late in
    // the window, add tiny 2% probes in the least-bad names not held.
    const projected = filledTrades + state.positions.size + orders.length;
    if (seq >= 42 && projected < 8) {
      const need = 8 - projected;
      const leastBad = [...scores.entries()]
        .filter(([symbol]) => !state.positions.has(symbol) && !orders.some((o) => o.symbol === symbol))
        .sort((a, b) => b[1] - a[1])
        .slice(0, need);
      for (const [symbol] of leastBad) buy(symbol, 0.02);
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
