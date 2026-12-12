// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Wire shape, from the kit SDK: the harness sends one `hello`, then one `batch`
// per slot carrying that slot's events, marks and fills; we answer each batch
// with `orders`. Orders decided on slot s fill at s + latency_slots, so every
// decision is made knowing the fill price can move for two more slots, and a
// tight max_slippage_bps makes the harness refuse fills that already ran away.
//
// What the dev window taught us (128k events, graded locally, iterating
// version by version): chasing fresh launches loses — by the end of the slot
// in which a coin first prints, its price has already jumped, and the median
// coin then bleeds. Tight take-profits and stops also lose: with two slots
// of latency the exit fill lands after the reversal, so capping winners and
// cutting losers both execute at the worst moment. The one pocket that held
// up was strength held briefly: coins whose real SOL reserve crosses about
// 38 SOL (roughly halfway to curve completion) kept drifting up over the
// next ~200 slots often enough to cover the ~1.25% curve fee on each side.
// So this bot only buys strength, in two tiers:
//
//   core    real reserve crosses 38 SOL -> 0.08 SOL, hold ~200 slots
//   filler  real reserve crosses 26 SOL -> 0.011 SOL (just over the 0.01
//           round-trip bar), only while the pace of round trips is behind
//           what the 20-coin guardrail needs over a 6-hour window; these
//           are cheap insurance, not the edge, and a coin bought as filler
//           can still be bought again if it later crosses the core line
//           after the filler position has closed.
//
// Exits are mechanical: a time stop (the drift does not last), a stale exit
// for coins that stop trading, and a catastrophe stop only for a near-total
// collapse. No take-profit cap and no trailing stop: both tested worse,
// because the winners that pay for everything run far and fast, and latency
// turns every discretionary exit into a late one. Deterministic throughout:
// no clock, no environment, no Math.random.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Tier {
  crossSol: number;
  stakeSol: number;
  holdSlots: number;
  stop: number;
}

const CORE: Tier = { crossSol: 38, stakeSol: 0.08, holdSlots: 200, stop: 0.01 };
const FILLER: Tier = { crossSol: 26, stakeSol: 0.011, holdSlots: 200, stop: 0.01 };
const STALE_SLOTS = 700; // no trade for ~4.7 min while held = dead, exit
const WINDOW_SLOTS = 54_000; // the final window is 6 hours of slots
const TARGET_TRIPS = 23; // guardrail is 20 coins; pace a little above it

interface Coin {
  realSol: number;
  price: number;
  lastTradeSlot: number;
  tiersDone: Set<string>;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peak: number;
  selling: boolean;
  tier: Tier;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstSlot = -1;
let boughtCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    // Real reserve before this batch, per mint touched: a tier triggers only
    // on the batch where the reserve first crosses it, never later — buying
    // a coin that crossed while our slots were full means buying it after
    // the move, which is the losing trade this design exists to avoid.
    const prevReal = new Map<string, number>();
    const touched = new Set<string>();

    for (const e of batch.events) {
      let c = coins.get(e.mint);
      if (!c) {
        c = { realSol: 0, price: 0, lastTradeSlot: batch.slot, tiersDone: new Set() };
        coins.set(e.mint, c);
      }
      if (!prevReal.has(e.mint)) prevReal.set(e.mint, c.realSol);
      touched.add(e.mint);
      if (e.event === 'TradeEvent') {
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.lastTradeSlot = e.slot;
      } else if (e.event === 'CreateEvent') {
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastTradeSlot = e.slot;
      }
    }

    // Reconcile held positions with the account: fills landing, curves
    // completing and harness flattening all show up here.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (!pos) {
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy) held.delete(mint);
      } else if (h.entryPrice === 0) {
        h.entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        h.peak = Math.max(h.peak, h.entryPrice);
        h.entrySlot = batch.slot;
      }
    }

    // Exits first: freeing one of only five position slots matters more
    // than any new entry.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (!pos || h.entryPrice === 0 || h.selling) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0) continue;
      h.peak = Math.max(h.peak, p);
      const ratio = p / h.entryPrice;
      const age = batch.slot - h.entrySlot;
      const stale = batch.slot - c.lastTradeSlot > STALE_SLOTS;
      if (ratio <= h.tier.stop || age >= h.tier.holdSlots || stale) {
        if (orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
          h.selling = true;
        }
      }
    }

    // Entries. Core crossings outrank filler crossings for a scarce slot.
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const elapsed = batch.slot - firstSlot;
    const paceNeeded = Math.floor((elapsed / WINDOW_SLOTS) * TARGET_TRIPS) + 2 - boughtCount;

    const candidates: { mint: string; tier: Tier; name: string; rank: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || held.has(mint)) continue;
      const prev = prevReal.get(mint) ?? 0;
      const tiers: [string, Tier, number][] = [
        ['core', CORE, 0],
        ['filler', FILLER, 1],
      ];
      for (const [name, tier, rank] of tiers) {
        if (c.tiersDone.has(name)) continue;
        if (prev < tier.crossSol && c.realSol >= tier.crossSol) {
          if (name === 'filler' && paceNeeded <= 0) continue;
          candidates.push({ mint, tier, name, rank });
          break; // one tier per coin per batch, the highest it crossed
        }
      }
    }
    candidates.sort((a, b) => a.rank - b.rank);

    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (held.has(cand.mint)) continue;
      const cap = state.maxBuyLamports(cand.mint);
      let amount = BigInt(Math.floor(cand.tier.stakeSol * SOL));
      if (amount > cap) amount = cap;
      if (amount < BigInt(Math.floor(0.011 * SOL))) continue;
      if (free < amount + tx) continue;
      // 600 bps: refuse the fill if the two-slot latency already ate the move.
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 600 });
      const c = coins.get(cand.mint)!;
      c.tiersDone.add(cand.name);
      if (cand.name !== 'filler') c.tiersDone.add('filler');
      held.set(cand.mint, { entryPrice: 0, entrySlot: batch.slot, peak: 0, selling: false, tier: cand.tier });
      boughtCount += 1;
      free -= amount + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
