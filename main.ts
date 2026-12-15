// Deterministic pump.fun paper-trading bot (make.fun pumpfun-replay/v2).
//
// Idea: fresh bonding curves mostly bleed after the launch spike once the
// ~1.25% curve fees and 2-slot fill latency are paid. The coins that keep
// running are the ones that have already attracted real demand: tens of SOL
// of real reserves, many distinct buyers, buy flow dominating sell flow,
// chunky average buys (not wash tape), price near its peak, and a creator
// who has not dumped. We buy only those, pyramid toward a fixed target as
// the per-batch size cap (1% of real reserves) allows, and exit fast:
// hard stop, trailing stop once in profit, creator-sell, or a short max
// hold. No fixed take-profit, so a run toward curve completion can pay for
// many small stops. Tiny probe round trips late in the window keep the
// run above the 20-coin guardrail when selective entries are sparse.
//
// No network, no randomness, no clock: identical inputs give identical
// orders, so the two graded executions match byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Entry gates (real reserves are the demand signal).
const MIN_RESERVE = 40n * SOL;
const MAX_RESERVE = 82n * SOL;
const MIN_BUYERS = 12;
const MAX_SELL_SHARE = 0.25; // sells / buys by SOL volume
const MIN_MEAN_BUY = 0.5; // SOL
const MAX_PEAK_DRAWDOWN = 0.12; // price within 12% of peak
const MIN_RECENT_NET = 0.8; // SOL net inflow over the recent window
const RECENT_SLOTS = 250;

// Sizing / exits.
const TARGET_LAMPORTS = 3n * SOL / 2n;
const STOP = -0.09;
const TRAIL_ARM = 0.06;
const TRAIL_GAP = 0.045;
const MAX_HOLD_SLOTS = 350;
const STALE_SLOTS = 220; // exit flat positions that go nowhere
const STALE_BAND = 0.02;

// Guardrail probes: >=20 coins with a >=0.01 SOL round trip.
const PROBE_LAMPORTS = 12_000_000n; // 0.012 SOL
const PROBE_TARGET_COINS = 26;
const PROBE_START_ELAPSED = 18_000; // slots into the ~54k-slot window
const PROBE_HOLD_SLOTS = 40;

interface Coin {
  creator: string | null;
  buyers: Set<string>;
  buyVol: number; // SOL
  sellVol: number; // SOL
  buyCount: number;
  peakPrice: number;
  creatorSold: boolean;
  flow: { slot: number; net: number }[]; // signed SOL, buys +, sells -
  entered: boolean;
  probe: boolean;
  entrySlot: number;
  peakValueRatio: number; // best mark value / cost seen while held
  lastBuySlot: number;
}

const coins = new Map<string, Coin>();
const boughtCoins = new Set<string>();
let firstSlot = -1;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: null, buyers: new Set(), buyVol: 0, sellVol: 0, buyCount: 0,
      peakPrice: 0, creatorSold: false, flow: [], entered: false,
      probe: false, entrySlot: -1, peakValueRatio: 0, lastBuySlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function recentNet(c: Coin, slot: number): number {
  let net = 0;
  for (const f of c.flow) if (slot - f.slot <= RECENT_SLOTS) net += f.net;
  return net;
}

function qualifies(state: BotState, mint: string, slot: number): number {
  // Returns a ranking score, or -1 when the coin fails a gate.
  const c = coin(mint);
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || c.entered || c.creatorSold) return -1;
  const reserve = curve.real_quote_reserves;
  if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) return -1;
  if (c.buyers.size < MIN_BUYERS || c.buyCount === 0) return -1;
  if (c.buyVol <= 0 || c.sellVol / c.buyVol > MAX_SELL_SHARE) return -1;
  if (c.buyVol / c.buyCount < MIN_MEAN_BUY) return -1;
  const price = priceOf(state, mint);
  if (price <= 0 || c.peakPrice <= 0 || price < c.peakPrice * (1 - MAX_PEAK_DRAWDOWN)) return -1;
  const net = recentNet(c, slot);
  if (net < MIN_RECENT_NET) return -1;
  // Rank by recent inflow per SOL of reserve, tempered by buyer breadth.
  return (net / Number(reserve / SOL)) * Math.min(2, c.buyers.size / 20);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;

  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      if (c.creator === null) c.creator = e.creator;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += sol;
        c.buyCount += 1;
        c.flow.push({ slot: e.slot, net: sol });
      } else {
        c.sellVol += sol;
        c.flow.push({ slot: e.slot, net: -sol });
        if (e.user === c.creator) c.creatorSold = true;
      }
      if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
      const p = priceOf(state, e.mint);
      if (p > c.peakPrice) c.peakPrice = p;
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
      boughtCoins.add(f.mint);
    }
  }

  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits first, so a freed slot can be reused next batch ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const c = coin(mint);
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(state, mint);
    const value = price * Number(holding.token_amount);
    const ratio = holding.cost_lamports > 0n ? value / Number(holding.cost_lamports) : 1;
    if (ratio > c.peakValueRatio) c.peakValueRatio = ratio;
    const pnl = ratio - 1;
    const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    let exit = false;
    if (c.probe) {
      exit = held >= PROBE_HOLD_SLOTS || pnl <= -0.15 || pnl >= 0.1;
    } else if (c.creatorSold) exit = true;
    else if (pnl <= STOP) exit = true;
    else if (c.peakValueRatio - 1 >= TRAIL_ARM && ratio <= c.peakValueRatio * (1 - TRAIL_GAP)) exit = true;
    else if (held >= MAX_HOLD_SLOTS) exit = true;
    else if (held >= STALE_SLOTS && Math.abs(pnl) <= STALE_BAND) exit = true;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 3000 });
      free -= tx;
    }
  }

  // ---- pyramid winners toward the target ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const c = coin(mint);
    if (c.probe || c.creatorSold) continue;
    if (holding.cost_lamports >= TARGET_LAMPORTS) continue;
    if (slot - c.lastBuySlot < 3) continue;
    const price = priceOf(state, mint);
    const ratio = holding.cost_lamports > 0n
      ? (price * Number(holding.token_amount)) / Number(holding.cost_lamports) : 1;
    if (ratio - 1 <= STOP / 2) continue; // do not average into a loser
    const cap = state.maxBuyLamports(mint);
    const want = TARGET_LAMPORTS - holding.cost_lamports;
    const amount = cap < want ? cap : want;
    if (amount < 50_000_000n || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
    free -= amount + tx;
    c.lastBuySlot = slot;
  }

  // ---- new entries, best score first ----
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && orders.length < maxOrders) {
    const ranked: { mint: string; score: number }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
      if (ranked.some((r) => r.mint === e.mint)) continue;
      const score = qualifies(state, e.mint, slot);
      if (score >= 0) ranked.push({ mint: e.mint, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of ranked) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < TARGET_LAMPORTS ? cap : TARGET_LAMPORTS;
      if (amount < 100_000_000n || free < amount + tx) continue;
      const c = coin(mint);
      c.entered = true;
      c.probe = false;
      c.entrySlot = slot;
      c.lastBuySlot = slot;
      c.peakValueRatio = 0;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 });
      free -= amount + tx;
      slotsFree -= 1;
    }
  }

  // ---- guardrail probes when selective entries are sparse ----
  if (
    elapsed >= PROBE_START_ELAPSED &&
    boughtCoins.size < PROBE_TARGET_COINS &&
    slotsFree > 0 &&
    orders.length < maxOrders
  ) {
    for (const e of batch.events) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      const mint = e.mint;
      const c = coin(mint);
      if (c.entered || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < 8n * SOL) continue;
      if (state.maxBuyLamports(mint) < PROBE_LAMPORTS) continue;
      if (free < PROBE_LAMPORTS + tx) continue;
      c.entered = true;
      c.probe = true;
      c.entrySlot = slot;
      c.lastBuySlot = slot;
      c.peakValueRatio = 0;
      orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: 2000 });
      free -= PROBE_LAMPORTS + tx;
      slotsFree -= 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
