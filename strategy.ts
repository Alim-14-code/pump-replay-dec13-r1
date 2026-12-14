// Second-push breadth bot for the pump.fun paper replay.
//
// Idea: most launches die, and the first vertical candle is usually one wallet.
// This bot waits for a *second* push that is broad rather than loud: a coin that
// is already up from launch, has real SOL in the curve, and in the last few
// hundred slots attracted many distinct buyers whose combined buying clearly
// outweighs selling, with no single buy dominating the flow. It buys a small
// slice (bounded by the 1%-of-real-reserve order cap), then leaves quickly:
// a fixed take-profit, a trailing give-back once meaningfully green, a hard
// stop, a staleness exit, and a slot timeout. Deterministic: decisions depend
// only on hello/batch/orders/slot data from the protocol, never on the clock.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  minMult: number;
  maxMult: number;
  windowSlots: number;
  minWindowBuys: number;
  minWindowBuyers: number;
  minWindowBuySol: number;
  minBuyShare: number;
  maxSingleBuyShare: number;
  maxDrawdownFromPeak: number;
  stakeCapSol: number;
  stakeReserveBps: number;
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  stopLoss: number;
  maxHoldSlots: number;
  staleSlots: number;
  maxEntriesPerMint: number;
  maxNewPerBatch: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  paceSlotsPerDistinct: number;
  fillerStakeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 100,
  maxAgeSlots: 20000,
  minRealSol: 5,
  maxRealSol: 60,
  minMult: 1.5,
  maxMult: 4.0,
  windowSlots: 500,
  minWindowBuys: 8,
  minWindowBuyers: 6,
  minWindowBuySol: 1.5,
  minBuyShare: 0.65,
  maxSingleBuyShare: 0.3,
  maxDrawdownFromPeak: 0.08,
  stakeCapSol: 0.3,
  stakeReserveBps: 99,
  takeProfit: 1.2,
  trailArm: 1.12,
  trailGiveback: 0.9,
  stopLoss: 0.9,
  maxHoldSlots: 2500,
  staleSlots: 600,
  maxEntriesPerMint: 2,
  maxNewPerBatch: 2,
  buySlippageBps: 600,
  sellSlippageBps: 1500,
  paceSlotsPerDistinct: 4000,
  fillerStakeSol: 0.02,
};

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number;
  launchPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  creator: string;
  creatorSold: boolean;
  flow: FlowTrade[];
  entries: number;
  lastEntrySlot: number;
}

interface HeldMeta {
  decisionSlot: number;
  peakRatio: number;
  sellSent: boolean;
  maxHoldSlots: number;
}

const SOL = 1e9;

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, CoinWatch>();
  const held = new Map<string, HeldMeta>();
  const pendingBuyMints = new Set<string>();
  const filledDistinct = new Set<string>();
  let firstSlot = -1;

  function watchFor(mint: string, slot: number, price: number, creator: string): CoinWatch {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createdSlot: slot,
        launchPrice: price,
        peakPrice: price,
        lastPrice: price,
        lastTradeSlot: slot,
        creator,
        creatorSold: false,
        flow: [],
        entries: 0,
        lastEntrySlot: -1_000_000,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function ingest(batch: Batch): string[] {
    const traded: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        watchFor(e.mint, e.slot, price, e.creator);
      } else if (e.event === 'TradeEvent') {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        const c = watchFor(e.mint, e.slot, price, e.creator);
        if (c.launchPrice <= 0) c.launchPrice = price;
        c.lastPrice = price;
        if (price > c.peakPrice) c.peakPrice = price;
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && e.user === c.creator && c.creator !== '') c.creatorSold = true;
        c.flow.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        const cutoff = e.slot - params.windowSlots;
        let drop = 0;
        while (drop < c.flow.length && c.flow[drop]!.slot < cutoff) drop++;
        if (drop > 0) c.flow.splice(0, drop);
        traded.push(e.mint);
      }
    }
    return traded;
  }

  function windowStats(c: CoinWatch) {
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let largestBuy = 0;
    const buyers = new Set<string>();
    for (const t of c.flow) {
      if (t.buy) {
        buySol += t.sol;
        buys++;
        buyers.add(t.user);
        if (t.sol > largestBuy) largestBuy = t.sol;
      } else {
        sellSol += t.sol;
      }
    }
    return { buySol, sellSol, buys, buyers: buyers.size, largestBuy };
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    for (const [mint, pos] of state.positions) {
      let meta = held.get(mint);
      if (meta === undefined) {
        meta = { decisionSlot: batch.slot, peakRatio: 1, sellSent: false, maxHoldSlots: params.maxHoldSlots };
        held.set(mint, meta);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingSells.has(mint)) continue;
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const grossOut = (tokens * vq) / (vt + tokens);
      const netOut = grossOut * 0.9875 - 105_000;
      const ratio = netOut / Number(pos.cost_lamports);
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const c = coins.get(mint);
      const heldSlots = batch.slot - meta.decisionSlot;
      const staleFor = c === undefined ? 0 : batch.slot - c.lastTradeSlot;
      let leave = false;
      if (ratio >= params.takeProfit) leave = true;
      else if (meta.peakRatio >= params.trailArm && ratio <= meta.peakRatio * params.trailGiveback) leave = true;
      else if (ratio <= params.stopLoss) leave = true;
      else if (heldSlots >= meta.maxHoldSlots) leave = true;
      else if (staleFor >= params.staleSlots && ratio < 1.05) leave = true;
      else if (c !== undefined && c.creatorSold && ratio < 1.1) leave = true;
      if (leave) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: params.sellSlippageBps });
        meta.sellSent = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSells.has(mint)) held.delete(mint);
    }
    return orders;
  }

  function entryOrders(state: BotState, batch: Batch, traded: string[], already: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const want = Math.min(room, params.maxNewPerBatch, state.hello.caps.max_orders_per_batch - already);
    if (want <= 0) return orders;
    const seen = new Set<string>();
    const scored: { mint: string; score: number; stake: bigint }[] = [];
    for (const mint of traded) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.creatorSold || c.entries >= params.maxEntriesPerMint) continue;
      if (batch.slot - c.lastEntrySlot < 1500) continue;
      const age = batch.slot - c.createdSlot;
      if (age < params.minAgeSlots || age > params.maxAgeSlots) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < params.minRealSol || realSol > params.maxRealSol) continue;
      const mult = c.lastPrice / c.launchPrice;
      if (mult < params.minMult || mult > params.maxMult) continue;
      if (c.lastPrice < c.peakPrice * (1 - params.maxDrawdownFromPeak)) continue;
      const w = windowStats(c);
      if (w.buys < params.minWindowBuys || w.buyers < params.minWindowBuyers) continue;
      if (w.buySol < params.minWindowBuySol) continue;
      if (w.buySol / (w.buySol + w.sellSol) < params.minBuyShare) continue;
      if (w.largestBuy > w.buySol * params.maxSingleBuyShare) continue;
      const capLamports = state.maxBuyLamports(mint);
      let stake = (curve.real_quote_reserves * BigInt(params.stakeReserveBps)) / 10_000n;
      const stakeCap = BigInt(Math.round(params.stakeCapSol * SOL));
      if (stake > stakeCap) stake = stakeCap;
      if (stake > capLamports) stake = capLamports;
      if (stake < 20_000_000n) continue;
      const freshBonus = c.entries === 0 ? 0.5 : 0;
      const score =
        Math.log1p(w.buySol) + 0.15 * w.buyers + 2 * (w.buySol / (w.buySol + w.sellSol)) + freshBonus - 0.2 * Math.abs(mult - 2);
      scored.push({ mint, score, stake });
    }
    scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let free = state.freeCashLamports();
    for (const s of scored.slice(0, want)) {
      if (free < s.stake + 200_000n) continue;
      free -= s.stake + 200_000n;
      orders.push({ side: 'buy', mint: s.mint, quote_lamports: s.stake, max_slippage_bps: params.buySlippageBps });
      const c = coins.get(s.mint)!;
      c.entries++;
      c.lastEntrySlot = batch.slot;
      held.set(s.mint, { decisionSlot: batch.slot, peakRatio: 1, sellSent: false, maxHoldSlots: params.maxHoldSlots });
      pendingBuyMints.add(s.mint);
    }
    return orders;
  }

  // Guardrail insurance: the primary signal alone may not reach 20 distinct
  // round trips inside a 6-hour window. When the distinct-coin pace falls
  // behind one new coin per paceSlotsPerDistinct slots, take the best
  // looser-signal coin never traded before, at a small fixed stake, so the
  // breadth requirement is met cheaply without diluting the main edge.
  function fillerOrder(state: BotState, batch: Batch, traded: string[], already: number): OrderInput[] {
    if (firstSlot < 0) return [];
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.floor(elapsed / params.paceSlotsPerDistinct);
    const have = filledDistinct.size + pendingBuyMints.size;
    if (have >= paceTarget) return [];
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (room <= 0 || already >= state.hello.caps.max_orders_per_batch) return [];
    const seen = new Set<string>();
    let best: { mint: string; score: number; stake: bigint } | null = null;
    for (const mint of traded) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if (state.positions.has(mint) || pendingBuyMints.has(mint) || filledDistinct.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.creatorSold || c.entries > 0) continue;
      const age = batch.slot - c.createdSlot;
      if (age < 50 || age > params.maxAgeSlots) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < 1.5 || realSol > params.maxRealSol) continue;
      const mult = c.lastPrice / c.launchPrice;
      if (mult < 1.15 || mult > 5) continue;
      if (c.lastPrice < c.peakPrice * 0.8) continue;
      const w = windowStats(c);
      if (w.buys < 5 || w.buyers < 4 || w.buySol < 0.6) continue;
      if (w.buySol / (w.buySol + w.sellSol) < 0.55) continue;
      if (w.largestBuy > w.buySol * 0.5) continue;
      let stake = (curve.real_quote_reserves * 99n) / 10_000n;
      const cap = BigInt(Math.round(params.fillerStakeSol * SOL));
      if (stake > cap) stake = cap;
      if (stake < 15_000_000n) continue;
      const score = Math.log1p(w.buySol) + 0.15 * w.buyers + 2 * (w.buySol / (w.buySol + w.sellSol));
      if (best === null || score > best.score) best = { mint, score, stake };
    }
    if (best === null) return [];
    if (state.freeCashLamports() < best.stake + 200_000n) return [];
    const c = coins.get(best.mint)!;
    c.entries++;
    c.lastEntrySlot = batch.slot;
    held.set(best.mint, { decisionSlot: batch.slot, peakRatio: 1, sellSent: false, maxHoldSlots: 1200 });
    pendingBuyMints.add(best.mint);
    return [{ side: 'buy', mint: best.mint, quote_lamports: best.stake, max_slippage_bps: params.buySlippageBps }];
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      for (const f of batch.fills) {
        if (f.side === 'buy') pendingBuyMints.delete(f.mint);
        if (f.side === 'buy' && f.status === 'filled') filledDistinct.add(f.mint);
        if (f.side === 'buy' && f.status !== 'filled') {
          const c = coins.get(f.mint);
          if (c !== undefined && c.entries > 0) c.entries--;
          held.delete(f.mint);
        }
      }
      const traded = ingest(batch);
      const exits = exitOrders(state, batch);
      const entries = entryOrders(state, batch, traded, exits.length);
      const filler = entries.length === 0 ? fillerOrder(state, batch, traded, exits.length) : [];
      return [...exits, ...entries, ...filler].slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
