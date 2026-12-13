// Paper Sprint sprinter: six hours, ten paper SOL, five position slots, and a field of
// fresh pump.fun curves of which most bleed back to their birth price. This bot is built
// around what the dev window actually rewarded, which was not cleverness per trade.
//
// First lesson: churn is death. Fees take over one percent on each side, the fixed
// transaction fee punishes small orders, and selling into a thin curve moves the price
// against the seller. A bot that cycles positions every few minutes pays those three
// tolls dozens of times and finishes reliably negative. The same entries held patiently
// finish near breakeven, because a curve's price has a floor at its birth price and the
// occasional runner pays for a long line of quiet losers.
//
// Second lesson: size has to be earned by the coin, not declared up front. The order cap
// (one percent of real reserve per reply) keeps a first buy small; adding blindly as the
// price rises buys other people's tops. Adding only while the position is already in
// profit and buy flow still dominates concentrates the book in the few coins that are
// genuinely running, which is where a sprint is won: the prize needs a net profit, so a
// near-zero-mean book with real upside variance beats a tidy book that loses slowly.
//
// Third lesson: the guardrail (twenty round trips of at least 0.01 SOL) is a separate
// job from making money. One slot runs tiny, fast, deliberately boring trips until the
// count is safely met, at an expected cost of a few hundredths of a SOL. The other four
// slots never churn for compliance.
//
// Everything is decided from the hello, the batch in hand, its slot and its orders: no
// clock, no randomness, no network, so two executions of a window match byte for byte.

import { runBot, type Bot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

export interface SprintParams {
  stakeSol: number; // alpha target spend, reached only by pyramiding into a winner
  maxAgeSec: number; // oldest a coin may be for an alpha entry
  minReserveSol: number; // real reserve where the cap allows a meaningful first buy
  maxReserveSol: number; // beyond this the entry multiple is usually already spent
  maxPriceMult: number; // price versus birth price ceiling for alpha entry
  flowWindowSec: number; // lookback for buy/sell flow
  minBuyFlowSol: number; // buy volume inside the flow window
  minBuyShare: number; // buy share of all flow in the window
  minBuyers: number; // distinct buyers inside the flow window
  addPriceMult: number; // pyramid only once price is this far above first entry
  takeProfitMult: number; // bank an alpha position at this multiple of cost
  trailArmMult: number; // peak multiple that arms the alpha trailing stop
  trailDrop: number; // sell when price falls this fraction below the peak
  stopLossFrac: number; // sell alpha when marked value falls to this fraction of cost
  guardTripsWanted: number; // round trips the compliance slot aims to finish
}

export const DEFAULT_PARAMS: SprintParams = {
  stakeSol: 1.6,
  maxAgeSec: 600,
  minReserveSol: 3,
  maxReserveSol: 30,
  maxPriceMult: 2.6,
  flowWindowSec: 60,
  minBuyFlowSol: 1.5,
  minBuyShare: 0.6,
  minBuyers: 6,
  addPriceMult: 1.1,
  takeProfitMult: 2.0,
  trailArmMult: 3.0,
  trailDrop: 0.4,
  stopLossFrac: 0.35,
  guardTripsWanted: 24,
};

const LAMPORTS = 1_000_000_000;
const MIN_ORDER_SOL = 0.02; // below this the fixed tx fee eats too much of the trade
const GUARD_STAKE_SOL = 0.021; // just over the 0.01 round-trip bar, never more
const SELL_SLIPPAGE_BPS = 6_000; // an exit that bounces off a slippage check is not an exit
const BUY_SLIPPAGE_BPS = 900; // two slots of latency can move a young curve a long way
const WINDOW_SEC = 6 * 3600; // the sprint itself; pacing is judged against this clock
const NO_NEW_AFTER_SEC = WINDOW_SEC - 1200; // late entries pay two fees for no runway
const FLATTEN_AFTER_SEC = WINDOW_SEC - 240; // close our own book before the replay does
const ALPHA_SLOTS = 4; // the fifth slot belongs to guardrail trips until they are done

interface FlowTick {
  ts: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Watch {
  bornTs: number;
  birthPrice: number;
  lastTradeTs: number;
  flow: FlowTick[];
  traded: boolean; // alpha already took its one shot at this coin
  guardTraded: boolean; // the compliance slot already used this coin
}

interface Holding {
  firstEntryPrice: number;
  peakPrice: number;
  openedTs: number;
  spentSol: number; // buys sent so far, filled or not, toward the stake target
  exitSent: boolean;
  exitSentTs: number; // when the exit was sent, so a failed exit can be retried
  guard: boolean; // a compliance trip, not an alpha position
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c === undefined ? 0 : Number(c.real_quote_reserves) / LAMPORTS;
}

export function createSprinter(params: SprintParams = DEFAULT_PARAMS): Bot {
  const watch = new Map<string, Watch>();
  const holdings = new Map<string, Holding>();
  const finishedTrips = new Set<string>();
  let firstTs = 0;
  let nowTs = 0;

  function flowStats(w: Watch, windowSec: number): { buy: number; sell: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (const t of w.flow) {
      if (nowTs - t.ts > windowSec) continue;
      if (t.isBuy) {
        buy += t.sol;
        buyers.add(t.user);
      } else {
        sell += t.sol;
      }
    }
    return { buy, sell, buyers: buyers.size };
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > nowTs) nowTs = ts;
      if (firstTs === 0 && ts > 0) firstTs = ts;
      if (e.event === 'CreateEvent') {
        if (!watch.has(e.mint)) {
          watch.set(e.mint, {
            bornTs: ts,
            birthPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            lastTradeTs: ts,
            flow: [],
            traded: false,
            guardTraded: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let w = watch.get(e.mint);
        if (w === undefined) {
          // First seen mid-flight: its create predates the window, so its age and birth
          // price are unknown and it never qualifies for either lane.
          w = {
            bornTs: ts - params.maxAgeSec - 1,
            birthPrice: 0,
            lastTradeTs: ts,
            flow: [],
            traded: true,
            guardTraded: true,
          };
          watch.set(e.mint, w);
        }
        w.lastTradeTs = ts;
        w.flow.push({ ts, sol: Number(e.quote_amount) / LAMPORTS, isBuy: e.is_buy, user: e.user });
        while (w.flow.length > 0 && ts - w.flow[0]!.ts > 300) w.flow.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled') {
        const h = holdings.get(f.mint);
        if (h !== undefined && h.spentSol >= 0.01) finishedTrips.add(f.mint);
      }
    }
  }

  function exitOrders(state: BotState, orders: OrderInput[]): void {
    const elapsed = nowTs - firstTs;
    for (const [mint, pos] of state.positions) {
      const h = holdings.get(mint);
      if (h === undefined) continue;
      if (h.exitSent) {
        // A sell can fail (the seeded failed-transaction draw) or bounce off its
        // slippage check. If the position is still here well after the exit was sent
        // and no sell is in flight, the exit never landed: send it again rather than
        // letting one dead order squat on a slot for the rest of the sprint. This
        // mattered most for the guardrail slot, where one stuck trip silently
        // stopped the round-trip count far below the bar.
        const sellPending = [...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint);
        if (sellPending || nowTs - h.exitSentTs < 45) continue;
        h.exitSent = false;
      }
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const valueSol = (Number(pos.token_amount) * price) / LAMPORTS;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const heldSec = nowTs - h.openedTs;
      const peakMult = h.firstEntryPrice > 0 ? h.peakPrice / h.firstEntryPrice : 1;
      let out = elapsed >= FLATTEN_AFTER_SEC;
      if (!out && h.guard) {
        // Compliance trips leave quickly either way; their job is the count, not PnL.
        out =
          (costSol > 0 && valueSol >= costSol * 1.4) ||
          (costSol > 0 && valueSol <= costSol * 0.75) ||
          heldSec >= 600;
      } else if (!out) {
        // Alpha exits are deliberately lazy: bank a double, trail a genuine runner,
        // and otherwise let the birth-price floor bound the damage.
        out =
          (costSol > 0 && valueSol >= costSol * params.takeProfitMult) ||
          (peakMult >= params.trailArmMult && price <= h.peakPrice * (1 - params.trailDrop)) ||
          (costSol > 0 && valueSol <= costSol * params.stopLossFrac);
      }
      if (out && orders.length < state.hello.caps.max_orders_per_batch) {
        h.exitSent = true;
        h.exitSentTs = nowTs;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
        if (!pendingBuy) holdings.delete(mint);
      }
    }
  }

  function entryOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const elapsed = nowTs - firstTs;
    if (elapsed >= NO_NEW_AFTER_SEC) return;
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let committed = state.committedPositionCount();
    const guardDone = finishedTrips.size >= params.guardTripsWanted;
    const guardOpen = [...holdings.values()].some((h) => h.guard && !h.exitSent);
    const alphaOpen = [...holdings.values()].filter((h) => !h.guard).length;
    let alphaSlots = (guardDone ? caps.max_open_positions : ALPHA_SLOTS) - alphaOpen;

    const seen = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = e.mint;
      if (seen.has(mint)) continue;
      seen.add(mint);
      const w = watch.get(mint);
      if (w === undefined || w.birthPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      if (capSol < MIN_ORDER_SOL) continue;
      const rq = reserveSol(state, mint);
      const age = nowTs - w.bornTs;
      const mult = price / w.birthPrice;
      const f = flowStats(w, params.flowWindowSec);
      const share = f.buy + f.sell > 0 ? f.buy / (f.buy + f.sell) : 0;

      const held = holdings.get(mint);
      if (held !== undefined) {
        // Pyramiding: add only to a winner whose flow is still one-sided. A position
        // that is merely alive gets no more money; that was the expensive habit.
        if (held.guard || held.exitSent || held.spentSol >= params.stakeSol) continue;
        if (price < held.firstEntryPrice * params.addPriceMult) continue;
        if (share < 0.55 || rq > 85) continue;
        const amount = Math.min(capSol, params.stakeSol - held.spentSol);
        if (amount < MIN_ORDER_SOL || freeSol < amount + txSol + 0.2) continue;
        held.spentSol += amount;
        freeSol -= amount + txSol;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS });
        continue;
      }

      if (committed >= caps.max_open_positions) continue;
      const alpha =
        !w.traded &&
        alphaSlots > 0 &&
        age <= params.maxAgeSec &&
        rq >= params.minReserveSol &&
        rq <= params.maxReserveSol &&
        mult <= params.maxPriceMult &&
        f.buy >= params.minBuyFlowSol &&
        share >= params.minBuyShare &&
        f.buyers >= params.minBuyers;
      if (alpha) {
        const amount = Math.min(capSol, params.stakeSol);
        if (amount < MIN_ORDER_SOL || freeSol < amount + txSol + 0.2) continue;
        w.traded = true;
        holdings.set(mint, { firstEntryPrice: price, peakPrice: price, openedTs: nowTs, spentSol: amount, exitSent: false, exitSentTs: 0, guard: false });
        freeSol -= amount + txSol;
        committed += 1;
        alphaSlots -= 1;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS });
        continue;
      }

      // The compliance lane: young, cheap, small, and out again within ten minutes.
      // It runs only while the trip count is short and only in its one reserved slot.
      const guard =
        !guardDone &&
        !guardOpen &&
        !w.guardTraded &&
        age <= 240 &&
        rq >= 2 &&
        rq <= 20 &&
        mult <= 2 &&
        f.buyers >= 3;
      if (!guard) continue;
      const amount = Math.min(capSol, GUARD_STAKE_SOL);
      if (amount < 0.011 || freeSol < amount + txSol) continue;
      w.guardTraded = true;
      holdings.set(mint, { firstEntryPrice: price, peakPrice: price, openedTs: nowTs, spentSol: amount, exitSent: false, exitSentTs: 0, guard: true });
      freeSol -= amount + txSol;
      committed += 1;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      break; // one guard trip at a time; alpha candidates in later batches still count
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      exitOrders(state, orders);
      entryOrders(state, batch, orders);
      if (batch.seq % 2000 === 1999) {
        for (const [mint, w] of watch) {
          if (!holdings.has(mint) && nowTs - w.lastTradeTs > 3600) watch.delete(mint);
        }
      }
      return orders;
    },
  };
}

// Run only when this file is the program the grader launched, not when a local
// backtest imports createSprinter to drive the same strategy through a simulator.
const launchedAs = process.argv[1] ?? '';
if (launchedAs.endsWith('main.ts') || launchedAs.endsWith('main.js')) {
  await runBot(createSprinter());
}
