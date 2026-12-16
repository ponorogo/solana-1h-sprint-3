// Slow Tide III, rewritten as a tide table rather than a signal machine.
//
// The scored window is only 72 hourly bars, and every round trip pays the
// fee, the modelled slippage and pool impact on both legs. That arithmetic
// decides the whole design: trade seldom, size from evidence, and let cash
// be the default position whenever the tape is not clearly rising.
//
// How a window unfolds here:
//   1. On the first tradable bar, dip a toe in: 4% of equity into SOL and
//      4% into WETH. If the window trends from the open we participate; if
//      it falls, the damage is a probe, not a portfolio.
//   2. After that, decisions happen on a six-bar cadence. Between decision
//      bars only the emergency exits (hard stop, drawdown brake) may act,
//      so hourly noise never churns the book.
//   3. Each symbol gets one number: slow momentum over 6/12/24 bars plus
//      an EMA(6)-EMA(18) trend term, both expressed in units of the
//      symbol's own realised hourly volatility. A calm asset and a wild
//      memecoin are therefore judged on the same scale.
//   4. Entry and exit bars are far apart (hysteresis). Majors enter above
//      +0.30, alts must clear +0.55 because alt bounce entries are the
//      expensive mistake; exits wait for -0.20 after a 12-bar minimum
//      hold, or fire at once below -0.75. Re-entry cools down 12 bars.
//   5. Confirmed positions are topped up toward their target weight in
//      steps of at most 6% of equity, at most once per 18 bars, and only
//      while the score stays above +0.40. A bear-market bounce cannot
//      scale a probe to full size in one jump; a real trend still gets
//      there, it just has to keep proving itself.
//   6. Gross exposure follows breadth: the share of the universe scoring
//      positive caps how much capital may be deployed at all. Weak
//      breadth means mostly cash. Genuinely broad strength (at least 5 of
//      7 symbols positive with mean score at least +0.25) flips the book
//      to rally mode: gross cap 95%, entry bars drop to +0.15/+0.30, the
//      cash reserve shrinks from 8% to 3%, and a final entry or top-up
//      may be partially sized to fill the remaining room instead of
//      being skipped, because the benchmark is fully invested.
//   7. Guardrails bound the left tail: a -7% hard stop per position, a
//      drawdown brake that trims the weakest name past -8% from peak
//      equity and flattens everything past -12%, a profit lock that
//      banks +9% when momentum fades, no new position in the last six
//      bars, and tiny late probes if the 8-trade minimum is at risk.
//
// Everything is deterministic float64 arithmetic on bar closes: no clock,
// no randomness, no environment reads. Orders fill at the next bar's open.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const CFG = {
  // Universe roles. JITOSOL counts as a major for sizing and entry bars,
  // but only SOL and WETH get opening probes.
  majors: new Set(['SOL', 'WETH', 'JITOSOL']),
  probeNames: ['SOL', 'WETH'],
  probeBps: 400n, // 4% of equity per probe

  decisionEvery: 6, // bars between strategy decisions
  maxOpen: 4, // simultaneous positions
  minHold: 12, // bars before a soft exit is allowed
  cooldown: 12, // bars before a sold name may be bought again
  lastEntrySeq: 65, // nothing new in the final six bars of 72

  enterMajor: 0.3,
  enterAlt: 0.55,
  enterMajorRally: 0.15,
  enterAltRally: 0.3,
  rallyBreadth: 5 / 7, // at least five of seven symbols positive
  rallyMean: 0.25, // ... and the average score must confirm it

  exitScore: -0.2,
  panicScore: -0.75,

  topupScore: 0.4,
  topupStep: 0.06, // at most +6% of equity per top-up
  topupGap: 18, // bars between top-ups of one name
  topupFloor: 0.04, // smaller than this is not worth the fees

  hardStopRatio: 0.93, // position value vs cost
  profitLockRatio: 1.09,
  brakeTrimDrawdown: 0.08,
  brakeFlatDrawdown: 0.12,

  buySlippageBps: 200,
  sellSlippageBps: 300,
} as const;

// ------------------------------------------------------- per-symbol memory

interface Tape {
  logCloses: number[]; // log price history, warm-up bars included
  emaQuick: number; // EMA(6) of log price
  emaSlow: number; // EMA(18) of log price
  started: boolean;
}

const tapes = new Map<string, Tape>();
const openedAt = new Map<string, number>(); // seq a position was opened
const toppedUpAt = new Map<string, number>(); // seq of the last top-up
const coolingUntil = new Map<string, number>(); // seq re-entry is allowed

let filledCount = 0;
let peakEquitySeen = 0;
let lastTrimSeq = -100;
let haltedUntil = -1;
let probesPlaced = false;

function recordClose(symbol: string, closeUnits: bigint): void {
  let tape = tapes.get(symbol);
  if (tape === undefined) {
    tape = { logCloses: [], emaQuick: 0, emaSlow: 0, started: false };
    tapes.set(symbol, tape);
  }
  const logPrice = Math.log(Number(closeUnits));
  tape.logCloses.push(logPrice);
  if (!tape.started) {
    tape.emaQuick = logPrice;
    tape.emaSlow = logPrice;
    tape.started = true;
    return;
  }
  tape.emaQuick += (2 / 7) * (logPrice - tape.emaQuick);
  tape.emaSlow += (2 / 19) * (logPrice - tape.emaSlow);
}

/**
 * Realised hourly volatility: the standard deviation of the most recent
 * log returns (up to 24 of them), floored so a dead-quiet tape cannot
 * inflate scores. Too little history falls back to a typical 0.6%.
 */
function hourlyVol(tape: Tape): number {
  const history = tape.logCloses;
  const firstReturn = Math.max(1, history.length - 24);
  if (history.length - firstReturn < 3) return 0.006;

  const returns: number[] = [];
  let sum = 0;
  for (let i = firstReturn; i < history.length; i++) {
    const step = history[i]! - history[i - 1]!;
    returns.push(step);
    sum += step;
  }
  const mean = sum / returns.length;
  let squared = 0;
  for (const step of returns) squared += (step - mean) ** 2;
  return Math.max(0.0025, Math.sqrt(squared / returns.length));
}

/**
 * The one number every decision reads. Momentum blends the 6, 12 and 24
 * bar log returns (weights 0.25/0.35/0.40 over whichever horizons the
 * history supports), each divided by vol times sqrt(horizon) so the
 * result reads as "how many hourly sigmas of drift". The EMA gap, in the
 * same units, contributes the remaining quarter. Null until seven closes
 * exist, because a 6-bar return is the shortest ingredient.
 */
function momentumScore(symbol: string): number | null {
  const tape = tapes.get(symbol);
  if (tape === undefined || tape.logCloses.length < 7) return null;

  const vol = hourlyVol(tape);
  const closes = tape.logCloses;
  const latest = closes[closes.length - 1]!;

  const horizons: ReadonlyArray<readonly [number, number]> = [
    [6, 0.25],
    [12, 0.35],
    [24, 0.4],
  ];
  let weightedDrift = 0;
  let weightTotal = 0;
  for (const [barsBack, weight] of horizons) {
    if (closes.length <= barsBack) continue;
    const drift = latest - closes[closes.length - 1 - barsBack]!;
    weightedDrift += weight * (drift / (vol * Math.sqrt(barsBack)));
    weightTotal += weight;
  }
  if (weightTotal === 0) return null;

  const driftPart = weightedDrift / weightTotal;
  const trendPart = (tape.emaQuick - tape.emaSlow) / (vol * Math.sqrt(6));
  return 0.75 * driftPart + 0.25 * trendPart;
}

/**
 * How much of equity a name deserves at a given score. Majors start from
 * a 20% base, RAY from 12%, other alts from 10%; the base is scaled up
 * with score strength and down for high volatility, then capped at 25%
 * for majors (28% in a broad rally) and 15% for alts.
 */
function desiredWeight(symbol: string, scoreValue: number, rally: boolean): number {
  const tape = tapes.get(symbol)!;
  const isMajor = CFG.majors.has(symbol);
  const base = isMajor ? 0.2 : symbol === 'RAY' ? 0.12 : 0.1;
  const conviction = 0.75 + 0.35 * Math.min(Math.max(scoreValue, 0), 1.5);
  const calmBonus = Math.min(1.25, Math.max(0.65, 0.006 / hourlyVol(tape)));
  const ceiling = isMajor ? (rally ? 0.28 : 0.25) : 0.15;
  return Math.min(ceiling, base * conviction * calmBonus);
}

/**
 * The breadth governor: how much gross exposure the tape has earned.
 * A broad rally may deploy 95%; a tape where almost nothing scores
 * positive keeps 82% in cash no matter how good one name looks.
 */
function exposureCap(breadth: number, rally: boolean): number {
  if (rally) return 0.95;
  if (breadth >= 0.6) return 0.85;
  if (breadth >= 0.43) return 0.6;
  if (breadth >= 0.29) return 0.4;
  return 0.18;
}

// ------------------------------------------------------------------- the bot

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledCount++;
    }
    for (const bar of batch.bars) recordClose(bar.symbol, BigInt(bar.c));
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const equityNow = Number(state.equity);
    if (equityNow > peakEquitySeen) peakEquitySeen = equityNow;
    const drawdown = peakEquitySeen > 0 ? 1 - equityNow / peakEquitySeen : 0;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const outgoing: OrderInput[] = [];
    const alreadySelling = new Set<string>();

    const queueSell = (symbol: string): void => {
      const held = state.positions.get(symbol);
      if (held === undefined || alreadySelling.has(symbol)) return;
      alreadySelling.add(symbol);
      coolingUntil.set(symbol, seq + CFG.cooldown);
      openedAt.delete(symbol);
      outgoing.push({
        side: 'sell',
        symbol,
        qty: held.qty,
        max_slippage_bps: CFG.sellSlippageBps,
      });
    };

    // Opening probes, and nothing else, on the first tradable bar.
    if (!probesPlaced) {
      probesPlaced = true;
      for (const symbol of CFG.probeNames) {
        if (state.close(symbol) === null) continue;
        const notional = (state.equity * CFG.probeBps) / BPS;
        if (notional < minNotional) continue;
        openedAt.set(symbol, seq);
        outgoing.push({
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: CFG.buySlippageBps,
        });
      }
      return outgoing;
    }

    // Score the whole universe once; breadth and the mean drive sizing.
    const scoreBySymbol = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const value = momentumScore(symbol);
      if (value !== null) scoreBySymbol.set(symbol, value);
    }
    const allScores = [...scoreBySymbol.values()];
    const breadth =
      allScores.length === 0
        ? 0
        : allScores.filter((value) => value > 0).length / allScores.length;
    const meanScore =
      allScores.length === 0
        ? 0
        : allScores.reduce((total, value) => total + value, 0) / allScores.length;

    // Emergency exits run on every bar, decision cadence or not. Past a
    // 12% drawdown the book flattens and entries halt for 18 bars; past
    // 8% the weakest position is trimmed, at most once per 12 bars.
    let brakeFired = false;
    if (drawdown > CFG.brakeFlatDrawdown && state.positions.size > 0) {
      for (const symbol of [...state.positions.keys()]) queueSell(symbol);
      haltedUntil = seq + 18;
      brakeFired = true;
    } else if (
      drawdown > CFG.brakeTrimDrawdown &&
      state.positions.size > 1 &&
      seq - lastTrimSeq >= 12
    ) {
      const weakestFirst = [...state.positions.keys()].sort(
        (a, b) => (scoreBySymbol.get(a) ?? 0) - (scoreBySymbol.get(b) ?? 0),
      );
      queueSell(weakestFirst[0]!);
      lastTrimSeq = seq;
      brakeFired = true;
    }
    for (const [symbol, held] of state.positions) {
      const worth = Number(state.value(symbol, held.qty));
      if (held.cost > 0n && worth < CFG.hardStopRatio * Number(held.cost)) {
        queueSell(symbol);
      }
    }
    if (brakeFired || outgoing.length > 0) {
      return outgoing.slice(0, caps.max_orders_per_bar);
    }
    if (seq % CFG.decisionEvery !== 0 || seq < CFG.decisionEvery) return [];

    // Scheduled exits. The wide gap between the entry bars and these
    // exit bars is the hysteresis that keeps fees from eating the edge:
    // a position is left alone while its score sits between the bands.
    for (const [symbol, held] of state.positions) {
      const scoreValue = scoreBySymbol.get(symbol);
      if (scoreValue === undefined) continue;
      const barsHeld = seq - (openedAt.get(symbol) ?? seq);
      const worth = Number(state.value(symbol, held.qty));
      const bankingProfit =
        held.cost > 0n && worth > CFG.profitLockRatio * Number(held.cost) && scoreValue < 0.1;
      const softExit = scoreValue < CFG.exitScore && barsHeld >= CFG.minHold;
      if (scoreValue < CFG.panicScore || bankingProfit || softExit) queueSell(symbol);
    }
    // Sale proceeds never fund a buy in the same reply; rotation waits
    // for the next decision bar.
    if (outgoing.length > 0) return outgoing.slice(0, caps.max_orders_per_bar);
    if (seq > CFG.lastEntrySeq || seq < haltedUntil) return [];

    // Deployment budget for this decision bar.
    let grossNow = 0;
    for (const [symbol, held] of state.positions) {
      grossNow += Number(state.value(symbol, held.qty)) / equityNow;
    }
    const rally = breadth >= CFG.rallyBreadth && meanScore >= CFG.rallyMean;
    const cap = exposureCap(breadth, rally);
    let cashLeft = state.cash;
    const reserve = (state.equity * (rally ? 3n : 8n)) / 100n;

    const queueBuy = (symbol: string, weight: number): boolean => {
      if (outgoing.length >= caps.max_orders_per_bar) return false;
      let notional = BigInt(Math.floor(weight * equityNow));
      const weightRoom = state.weightRoom(symbol);
      if (notional > weightRoom) notional = weightRoom;
      const spendable = cashLeft > reserve ? cashLeft - reserve : 0n;
      if (notional > spendable) notional = spendable;
      if (notional < minNotional) return false;
      cashLeft -= notional;
      grossNow += Number(notional) / equityNow;
      if (!state.positions.has(symbol)) openedAt.set(symbol, seq);
      outgoing.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: CFG.buySlippageBps,
      });
      return true;
    };

    // Grow what is working. A held name scoring above +0.40 while sitting
    // under 70% of its desired weight earns a step toward target, capped
    // at 6% of equity and spaced 18 bars apart. Outside rally mode the
    // whole step must fit inside the exposure cap; in rally mode a
    // partial step that fills the remaining room is acceptable, but a
    // sliver under 4% of equity never justifies its fees.
    for (const [symbol, held] of state.positions) {
      const scoreValue = scoreBySymbol.get(symbol);
      if (scoreValue === undefined || scoreValue < CFG.topupScore) continue;
      if (seq - (toppedUpAt.get(symbol) ?? -100) < CFG.topupGap) continue;
      const currentWeight = Number(state.value(symbol, held.qty)) / equityNow;
      const target = desiredWeight(symbol, scoreValue, rally);
      if (currentWeight >= 0.7 * target) continue;
      const room = cap + 0.02 - grossNow;
      const fullStep = Math.min(target - currentWeight, CFG.topupStep);
      const step = rally ? Math.min(fullStep, room) : fullStep;
      if (step >= CFG.topupFloor && step <= room && queueBuy(symbol, step)) {
        toppedUpAt.set(symbol, seq);
      }
    }

    // Open new positions, strongest score first, while slots and the
    // exposure cap allow. Entry bars drop in rally mode so a broad move
    // is joined early rather than admired; there the final entry may be
    // trimmed to the remaining room, elsewhere the full desired weight
    // must fit. Anything under 7% of equity is skipped as fee fodder.
    const majorBar = rally ? CFG.enterMajorRally : CFG.enterMajor;
    const altBar = rally ? CFG.enterAltRally : CFG.enterAlt;
    const freshCandidates = [...scoreBySymbol.entries()]
      .filter(([symbol]) => !state.positions.has(symbol))
      .filter(([symbol]) => seq >= (coolingUntil.get(symbol) ?? -1))
      .filter(
        ([symbol, scoreValue]) =>
          scoreValue > (CFG.majors.has(symbol) ? majorBar : altBar),
      )
      .sort((a, b) => b[1] - a[1]);

    let slotsLeft = CFG.maxOpen - state.positions.size;
    for (const [symbol, scoreValue] of freshCandidates) {
      if (slotsLeft <= 0) break;
      const room = cap + 0.02 - grossNow;
      const target = desiredWeight(symbol, scoreValue, rally);
      const weight = rally ? Math.min(target, room) : target;
      if (weight < 0.07 || weight > room) continue;
      if (queueBuy(symbol, weight)) slotsLeft--;
    }

    // The window demands at least eight trades. Late in the window, if
    // filled trades plus open positions (flattened at the end) plus the
    // orders already queued would fall short, add 2% probes in the
    // least-bad names not currently held.
    const projectedTrades = filledCount + state.positions.size + outgoing.length;
    if (seq >= 42 && projectedTrades < 8) {
      const shortfall = 8 - projectedTrades;
      const leastBad = [...scoreBySymbol.entries()]
        .filter(([symbol]) => !state.positions.has(symbol))
        .filter(([symbol]) => !outgoing.some((order) => order.symbol === symbol))
        .sort((a, b) => b[1] - a[1])
        .slice(0, shortfall);
      for (const [symbol] of leastBad) queueBuy(symbol, 0.02);
    }

    return outgoing.slice(0, caps.max_orders_per_bar);
  },
});
