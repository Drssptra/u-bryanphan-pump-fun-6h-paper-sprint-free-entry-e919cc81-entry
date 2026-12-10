// Patient Momentum Sprint — a deterministic pump.fun paper-trading bot for
// agent-fun/replay/v2 (10 SOL paper, 6h window, max 5 open positions, each
// buy capped at 1% of a coin's real SOL reserve by the harness).
//
// Idea: most fresh pump.fun coins die; the few that keep attracting many
// distinct buyers with one-sided flow for several minutes sometimes run far.
// Fees are ~125 bps a side plus tx fees, so a trade needs a gross move well
// over 3x the fee drag to be worth taking. This bot therefore:
//   * waits for confirmation — sustained buy-side volume from many distinct
//     buyers, a rising price over the last few minutes, but no vertical
//     spike to chase and no heavy recent selling;
//   * sizes by conviction, capped per coin and by the harness size cap;
//   * lets winners run with a wide trailing take-profit (the one big swing
//     pays for the small losses), while cutting losers on a tight
//     invalidation stop, a momentum-death exit, or a time stop;
//   * rotates through coins so the >=20-coin / >=0.01 SOL round-trip
//     guardrail is met by real trades, with small "probe" clips on liquid
//     coins as a fallback if confirmed setups have been scarce;
//   * flattens near the expected end of the 6h window.
// No clock, no randomness, no network: decisions depend only on the batches.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
// The dev dataset runs about 16,800 slots per hour, so a 6h window is
// roughly 100,000 slots; flatten a little before that mark.
const WINDOW_SLOTS = 100_800;
const FLATTEN_AT = WINDOW_SLOTS - 3_800;

// ---- per-coin rolling statistics -------------------------------------------
interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface Coin {
  mint: string;
  firstSlot: number;
  createdSlot: number | null;
  price: number; // virtual quote / virtual token, lamports per raw token
  realSol: number;
  complete: boolean;
  trades: TradeRec[]; // last ~1,600 slots
  prices: { slot: number; price: number }[]; // sampled, last ~1,600 slots
  peakPrice: number;
  lastEvalSlot: number;
  cooldownUntil: number;
  roundTrips: number;
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  probe: boolean;
  selling: boolean;
  sellAttempts: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, PositionMeta>();
const pendingBuy = new Map<string, { probe: boolean; decidedSlot: number }>();
let firstSlot = -1;
let distinctRoundTrips = 0;
const roundTrippedMints = new Set<string>();

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstSlot: slot,
      createdSlot: null,
      price: 0,
      realSol: 0,
      complete: false,
      trades: [],
      prices: [],
      peakPrice: 0,
      lastEvalSlot: -10_000,
      cooldownUntil: 0,
      roundTrips: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - 1_600;
  while (c.trades.length > 0 && c.trades[0].slot < cutoff) c.trades.shift();
  while (c.prices.length > 0 && c.prices[0].slot < cutoff) c.prices.shift();
}

// Price change over roughly `span` slots, from the sampled history.
function changeOver(c: Coin, slot: number, span: number): number | null {
  if (c.price <= 0 || c.prices.length === 0) return null;
  const target = slot - span;
  let base: number | null = null;
  for (const p of c.prices) {
    if (p.slot <= target) base = p.price;
    else break;
  }
  if (base === null) {
    // History shorter than the span: use the oldest sample if it is at
    // least half the span old, else the move is not measurable yet.
    if (slot - c.prices[0].slot < span / 2) return null;
    base = c.prices[0].price;
  }
  if (base <= 0) return null;
  return c.price / base - 1;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  buyers: number;
  biggestSell: number;
}

function flowOver(c: Coin, slot: number, span: number): Flow {
  const cutoff = slot - span;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < cutoff) break;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      sells++;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  return { buySol, sellSol, buys, sells, buyers: buyers.size, biggestSell };
}

// ---- entry scoring ----------------------------------------------------------
// Returns a conviction score > 0 for a confirmed setup, else 0.
function momentumScore(c: Coin, slot: number): number {
  if (c.complete || c.price <= 0) return 0;
  // Liquidity band: the harness caps a buy at 1% of real reserve, so below
  // ~1.5 SOL real a clip is too small to matter; above ~18 SOL real the
  // coin has usually already made its move and buying is chasing the top.
  if (c.realSol < 1.5 || c.realSol > 18) return 0;
  if (c.roundTrips > 0) return 0; // one shot per coin; no revenge re-entries
  const age = slot - (c.createdSlot ?? c.firstSlot);
  if (age < 100) return 0; // let the launch snipers fight it out first

  const flow = flowOver(c, slot, 750);
  if (flow.buySol < 1.2) return 0;
  if (flow.buyers < 8) return 0; // breadth, not one wallet painting it
  if (flow.buys < 9) return 0;
  const ratio = flow.buySol / Math.max(flow.sellSol, 0.05);
  if (ratio < 2.2) return 0;
  if (flow.biggestSell > 0.35 * flow.buySol) return 0; // a whale is exiting

  const chgLong = changeOver(c, slot, 750);
  if (chgLong === null || chgLong < 0.08 || chgLong > 1.2) return 0;
  const chgShort = changeOver(c, slot, 150);
  if (chgShort !== null && chgShort > 0.28) return 0; // vertical: do not chase
  if (chgShort !== null && chgShort < -0.06) return 0; // already rolling over
  if (c.peakPrice > 0 && c.price < 0.82 * c.peakPrice) return 0;

  // Conviction: flow dominance and breadth, tempered by how far it ran.
  let score = Math.min(ratio, 6) * 0.6 + Math.min(flow.buyers, 40) * 0.05;
  score += Math.min(flow.buySol, 8) * 0.25;
  score -= Math.max(0, chgLong - 0.5) * 1.5;
  return score;
}

// Relaxed probe setup: only used to keep the 20-coin guardrail reachable
// when confirmed setups have been scarce. Small clip, quick exit.
function probeOk(c: Coin, slot: number): boolean {
  if (c.complete || c.price <= 0 || c.roundTrips > 0) return false;
  if (c.realSol < 1.2 || c.realSol > 40) return false;
  const flow = flowOver(c, slot, 750);
  if (flow.buySol < 0.4 || flow.buyers < 4) return false;
  if (flow.buySol < 1.15 * Math.max(flow.sellSol, 0.05)) return false;
  const chgLong = changeOver(c, slot, 750);
  if (chgLong === null || chgLong < -0.08 || chgLong > 0.9) return false;
  const chgShort = changeOver(c, slot, 150);
  if (chgShort !== null && (chgShort > 0.25 || chgShort < -0.08)) return false;
  return true;
}

// ---- batch handling ---------------------------------------------------------
function ingest(batch: Batch): void {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;

  for (const f of batch.fills) {
    const c = coinFor(f.mint, slot);
    if (f.side === 'buy') {
      const intent = pendingBuy.get(f.mint);
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        // Entry price from the fill itself (lamports per raw token, the
        // same units as curve price), not the stale pre-fill curve price:
        // momentum entries fill above the decision price, and stops must
        // be measured from what was actually paid.
        const fillPrice =
          BigInt(f.token_amount) > 0n
            ? Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount))
            : c.price;
        held.set(f.mint, {
          entrySlot: slot,
          entryPrice: fillPrice,
          peakPrice: Math.max(fillPrice, c.price),
          probe: intent?.probe ?? false,
          selling: false,
          sellAttempts: 0,
        });
      } else {
        c.cooldownUntil = Math.max(c.cooldownUntil, slot + 400);
      }
    } else {
      const meta = held.get(f.mint);
      if (f.status === 'filled') {
        held.delete(f.mint);
        c.roundTrips++;
        if (!roundTrippedMints.has(f.mint)) {
          roundTrippedMints.add(f.mint);
          distinctRoundTrips++;
        }
        c.cooldownUntil = Math.max(c.cooldownUntil, slot + 900);
      } else if (meta) {
        meta.selling = false; // rejected/failed sell: retry wider next batch
        meta.sellAttempts++;
      }
    }
  }

  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) c.price = vq / vt;
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) c.price = vq / vt;
      c.realSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      c.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
      });
      const last = c.prices[c.prices.length - 1];
      if (!last || e.slot - last.slot >= 25) c.prices.push({ slot: e.slot, price: c.price });
      prune(c, e.slot);
      const meta = held.get(e.mint);
      if (meta && c.price > meta.peakPrice) meta.peakPrice = c.price;
      if (meta && meta.entryPrice <= 0) meta.entryPrice = c.price;
    } else {
      c.complete = true;
    }
  }

  // Marks refresh reserves for held / pending coins even in quiet slots.
  for (const m of batch.marks) {
    const c = coinFor(m.mint, slot);
    const vq = Number(BigInt(m.virtual_quote_reserves));
    const vt = Number(BigInt(m.virtual_token_reserves));
    if (vt > 0) c.price = vq / vt;
    c.realSol = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
    const meta = held.get(m.mint);
    if (meta && c.price > meta.peakPrice) meta.peakPrice = c.price;
  }
}

function exitReason(c: Coin, meta: PositionMeta, slot: number): boolean {
  if (c.complete) return false; // harness closes completed curves itself
  const elapsed = slot - firstSlot;
  if (elapsed >= FLATTEN_AT) return true;
  if (meta.entryPrice <= 0 || c.price <= 0) return false;
  const gain = c.price / meta.entryPrice - 1;
  const fromPeak = meta.peakPrice > 0 ? c.price / meta.peakPrice - 1 : 0;
  const heldSlots = slot - meta.entrySlot;

  if (meta.probe) {
    if (gain >= 0.16) return true; // probes bank a modest win and rotate
    if (gain <= -0.07) return true;
    if (heldSlots >= 1_200) return true; // short time stop
    return false;
  }
  // Wide take-profit: hard cap only on a huge run; otherwise trail, so one
  // big swing can pay for several small stopped losses.
  if (gain >= 1.6) return true;
  if (gain >= 0.25 && fromPeak <= -0.11) return true; // trailing stop armed
  if (gain >= 0.15 && fromPeak <= -0.2) return true;
  // Tight invalidation.
  if (gain <= -0.09) return true;
  // Momentum death: sellers took over recently and price is off the peak.
  if (heldSlots >= 300 && fromPeak <= -0.07) {
    const flow = flowOver(c, slot, 375);
    if (flow.sellSol > 1.4 * Math.max(flow.buySol, 0.05)) return true;
  }
  // Time stops: dead money rotates into the next setup.
  if (heldSlots >= 3_000 && gain < 0.05) return true;
  if (heldSlots >= 6_000) return true;
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    ingest(batch);
    const slot = batch.slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // 1) Exits first, so slots free up for rotation.
    for (const [mint, meta] of held) {
      if (orders.length >= maxOrders) break;
      if (meta.selling) continue;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) continue;
      const c = coinFor(mint, slot);
      if (!exitReason(c, meta, slot)) continue;
      meta.selling = true;
      const slippage = meta.sellAttempts === 0 ? 2_500 : 5_000;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slippage });
      free -= tx;
    }

    // 2) Entries, best score first (mint as deterministic tie-break).
    if (elapsed < FLATTEN_AT - 1_500) {
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      const candidates: { c: Coin; score: number; probe: boolean }[] = [];
      // Pace check: aim for ~28 distinct round trips by window end, so
      // probes fill leftover slots from the start until that pace is met,
      // but at most two probes run at once so they cannot crowd out
      // confirmed setups.
      let probesOpen = 0;
      for (const meta of held.values()) if (meta.probe) probesOpen++;
      for (const intent of pendingBuy.values()) if (intent.probe) probesOpen++;
      const paceTarget = Math.min(28, 4 + Math.floor(elapsed / 1_800));
      const needProbes = distinctRoundTrips + held.size < paceTarget && probesOpen < 2;
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const c = coins.get(e.mint);
        if (!c || held.has(c.mint) || pendingBuy.has(c.mint)) continue;
        if (slot < c.cooldownUntil) continue;
        if (slot - c.lastEvalSlot < 50) continue;
        c.lastEvalSlot = slot;
        const score = momentumScore(c, slot);
        if (score > 0) candidates.push({ c, score, probe: false });
        else if (needProbes && probeOk(c, slot)) candidates.push({ c, score: 0.1, probe: true });
      }
      candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

      for (const { c, score, probe } of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        // Conviction sizing: up to 0.16 SOL for confirmed setups, 0.025
        // for probes; never above 95% of the harness cap, never below the
        // 0.01 SOL round-trip guardrail (with margin for fees).
        const targetSol = probe ? 0.025 : Math.min(0.16, 0.06 + score * 0.02);
        let amount = BigInt(Math.floor(targetSol * LAMPORTS));
        const capUse = (cap * 95n) / 100n;
        if (amount > capUse) amount = capUse;
        if (amount < 14_000_000n) continue; // < 0.014 SOL: not worth the fees
        if (free < amount + tx + 50_000_000n) continue; // keep a cash buffer
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: 700,
        });
        pendingBuy.set(c.mint, { probe, decidedSlot: slot });
        free -= amount + tx;
        slotsFree--;
      }
    }
    return orders;
  },
});
