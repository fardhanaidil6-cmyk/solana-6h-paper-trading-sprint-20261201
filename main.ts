// solana-sprint-early-momentum: a 6-hour Solana memecoin paper-trading bot.
// Strategy: buy young bonding curves that show real, broad buy pressure
// (net SOL inflow, several distinct buyers, price climbing but not yet
// vertical), size in small and pyramid only into strength, and exit fast
// on a stop loss, a trailing stop, fading inflow, or a big single sell.
// A pace-based probe backstop keeps the run above the guardrail bar
// (round trips of >=0.01 SOL on >=20 coins): when round-tripped coins or
// fills lag the 6-hour pace, it opens tiny probe round trips on the most
// liquid curves and sells them as soon as the buy lands.
// Deterministic by construction: no clock, no randomness, no environment;
// iteration only over insertion-ordered maps fed by the batch stream, and
// pacing reads block_time from the chain data itself.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n

// --- entry signal (rolling window, in slots) ---
const WINDOW_SLOTS = 40;
const MIN_AGE_SLOTS = 15;
const MIN_NET_SOL = 0.6;
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_UP = 0.05; // price up at least 5% over the window
const MAX_UP = 1.0; // but not already up more than 2x in one window
const NEAR_HIGH = 0.88; // price at least 88% of the window high
const MIN_RQ_SOL = 0.3; // real SOL reserves at entry
const MAX_RQ_SOL = 60;
const MAX_BUYER_SHARE = 0.6; // largest single buyer at most 60% of buy SOL

// --- sizing (SOL) ---
const FIRST_BUY_SOL = 0.04;
const ADD_BUY_SOL = 0.03;
const MAX_STAKE_SOL = 0.13;
const MIN_BUY_SOL = 0.012;
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 10_000;

// --- exits ---
const STOP_LOSS = 0.8; // sell when value < 80% of cost
const TRAIL_ARM = 1.25; // trailing stop arms once value >= 125% of cost
const TRAIL_KEEP = 0.85; // sell when value < 85% of the peak value
const MAX_HOLD_SLOTS = 900;
const FADE_NET_SOL = -0.6; // sell when window net inflow turns this negative
const BIG_SELL_SOL = 1.5; // sell on any single recorded sell this big
const COOLDOWN_SLOTS = 120;
const MAX_ENTRIES_PER_MINT = 3;

// --- probe backstop (guardrail pacing over the 6-hour final window) ---
const PACE_SECS = 21_600;
const TARGET_COINS = 20;
const TARGET_FILLS = 200;
const PROBE_SOL = 0.012;
const MAX_PROBES_OPEN = 1;
const CASH_RESERVE_SOL = 0.05;

interface TapeTrade {
  slot: number;
  price: number; // SOL per token at the trade
  isBuy: boolean;
  sol: number; // SOL moved by the trade
  user: string;
}

interface PosMeta {
  firstBuySlot: number;
  lastBuyPrice: number;
  spentSol: number; // SOL spent on buys still held (fees excluded, approx)
  peakValueSol: number;
  entries: number;
  isProbe: boolean;
  probeBought: boolean; // probe buy fill landed, sell pending
  cooldownUntil: number;
}

const tapes = new Map<Pubkey, TapeTrade[]>();
const meta = new Map<Pubkey, PosMeta>();
const roundTripped = new Set<Pubkey>();
let fillsSeen = 0;
let firstBlockTime: number | null = null;
let firstSlot: number | null = null;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function valueOf(state: BotState, mint: Pubkey): number {
  const h = state.positions.get(mint);
  if (!h) return 0;
  return Number(h.token_amount) * priceOf(state, mint) / 1e9;
}

function costOf(state: BotState, mint: Pubkey): number {
  const h = state.positions.get(mint);
  if (!h) return 0;
  return Number(h.cost_lamports) / 1e9;
}

function windowStats(mint: Pubkey, nowSlot: number) {
  const tape = tapes.get(mint) ?? [];
  const win = tape.filter((t) => t.slot > nowSlot - WINDOW_SLOTS);
  if (win.length === 0) return null;
  let netSol = 0;
  let buySol = 0;
  let buys = 0;
  let sells = 0;
  const buyers = new Map<string, number>();
  let high = 0;
  let bigSell = 0;
  for (const t of win) {
    if (t.isBuy) {
      netSol += t.sol;
      buySol += t.sol;
      buys += 1;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else {
      netSol -= t.sol;
      sells += 1;
      if (t.sol > bigSell) bigSell = t.sol;
    }
    if (t.price > high) high = t.price;
  }
  let topShare = 0;
  for (const v of buyers.values()) topShare = Math.max(topShare, v / Math.max(buySol, 1e-12));
  const startPrice = win[0].price;
  const nowPrice = win[win.length - 1].price;
  return {
    netSol,
    buys,
    sells,
    buyers: buyers.size,
    topShare,
    startPrice,
    nowPrice,
    high,
    bigSell,
    up: startPrice > 0 ? nowPrice / startPrice - 1 : 0,
    nearHigh: high > 0 ? nowPrice / high : 0,
  };
}

function paceFraction(nowBlockTime: number | null, nowSlot: number): number {
  if (nowBlockTime !== null && firstBlockTime !== null) {
    return Math.min(1, Math.max(0, (nowBlockTime - firstBlockTime) / PACE_SECS));
  }
  if (firstSlot !== null) return Math.min(1, Math.max(0, (nowSlot - firstSlot) / 54_000));
  return 0;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const nowSlot = batch.slot;
    if (firstSlot === null) firstSlot = nowSlot;
    let nowBlockTime: number | null = null;
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) nowBlockTime = e.block_time;
    }
    if (nowBlockTime !== null && firstBlockTime === null) firstBlockTime = nowBlockTime;

    // 1. Fold this batch's trades into the tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) tapes.set(e.mint, []);
        if (!meta.has(e.mint)) {
          meta.set(e.mint, {
            firstBuySlot: 0, lastBuyPrice: 0, spentSol: 0, peakValueSol: 0,
            entries: 0, isProbe: false, probeBought: false, cooldownUntil: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const tape = tapes.get(e.mint) ?? [];
        tape.push({
          slot: e.slot,
          price,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / 1e9,
          user: e.user,
        });
        if (tape.length > 400) tape.splice(0, tape.length - 400);
        tapes.set(e.mint, tape);
      } else if (e.event === 'CompleteEvent') {
        tapes.delete(e.mint);
        meta.delete(e.mint);
      }
    }

    // 2. Fold fills: count them, track probe buys landing and round trips.
    //    A rejected/failed probe buy must clear the probe flag, or the mint
    //    would stay marked as a probe and its next real buy would be sold
    //    at once as soon as the fill landed.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const m = meta.get(f.mint);
        if (m && f.side === 'buy') { m.isProbe = false; m.probeBought = false; }
        continue;
      }
      fillsSeen += 1;
      const m = meta.get(f.mint);
      if (!m) continue;
      if (f.side === 'buy') {
        m.spentSol += Number(BigInt(f.quote_lamports)) / 1e9;
        if (m.isProbe) m.probeBought = true;
      } else if (f.side === 'sell') {
        if (m.spentSol >= 0.01) roundTripped.add(f.mint);
        m.spentSol = 0;
        m.peakValueSol = 0;
        m.probeBought = false;
        m.isProbe = false;
        m.cooldownUntil = nowSlot + COOLDOWN_SLOTS;
      }
    }

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const maxOrders = caps.max_orders_per_batch;
    const push = (o: OrderInput) => {
      if (orders.length < maxOrders) orders.push(o);
    };

    // 3. Exits first: stop loss, trailing stop, fade, big sell, max hold.
    //    Probe positions sell as soon as their buy lands.
    for (const [mint, holding] of state.positions) {
      const m = meta.get(mint);
      if (!m) continue;
      const value = valueOf(state, mint);
      const cost = costOf(state, mint);
      if (cost <= 0 || value <= 0) continue;
      if (value > m.peakValueSol) m.peakValueSol = value;
      const stats = windowStats(mint, nowSlot);
      const heldSlots = nowSlot - m.firstBuySlot;
      let exit = false;
      if (m.isProbe && m.probeBought) exit = true;
      else if (value < cost * STOP_LOSS) exit = true;
      else if (value >= cost * TRAIL_ARM && value < m.peakValueSol * TRAIL_KEEP) exit = true;
      else if (stats && stats.netSol < FADE_NET_SOL) exit = true;
      else if (stats && stats.bigSell >= BIG_SELL_SOL) exit = true;
      else if (heldSlots > MAX_HOLD_SLOTS) exit = true;
      if (exit) {
        push({
          side: 'sell', mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
      }
    }

    // 4. Entries and pyramids on curves showing broad, accelerating buy pressure.
    const freeCash = () => state.freeCashLamports() - BigInt(Math.round(CASH_RESERVE_SOL * 1e9));
    for (const [mint, curve] of state.curves) {
      if (orders.length >= maxOrders) break;
      if (curve.complete) continue;
      const m = meta.get(mint);
      if (!m) continue;
      const held = state.positions.get(mint);
      const stats = windowStats(mint, nowSlot);
      if (!stats) continue;
      const rqSol = Number(curve.real_quote_reserves) / 1e9;
      const age = curve.created_slot === null ? 999 : nowSlot - curve.created_slot;
      const freshSignal =
        age >= MIN_AGE_SLOTS &&
        stats.netSol >= MIN_NET_SOL &&
        stats.buys >= MIN_BUYS &&
        stats.buyers >= MIN_BUYERS &&
        stats.up >= MIN_UP &&
        stats.up <= MAX_UP &&
        stats.nearHigh >= NEAR_HIGH &&
        stats.topShare <= MAX_BUYER_SHARE &&
        rqSol >= MIN_RQ_SOL &&
        rqSol <= MAX_RQ_SOL &&
        nowSlot >= m.cooldownUntil &&
        m.entries < MAX_ENTRIES_PER_MINT;

      if (!held) {
        if (!freshSignal) continue;
        if (state.committedPositionCount() >= caps.max_open_positions) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(FIRST_BUY_SOL * 1e9));
        const amount = want < cap ? want : cap;
        if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
        if (freeCash() < amount + txFee) continue;
        push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        m.entries += 1;
        m.firstBuySlot = nowSlot;
        m.lastBuyPrice = stats.nowPrice;
        m.isProbe = false;
      } else if (!m.isProbe) {
        // Pyramid only into strength: price above the last buy, inflow still on.
        const spent = m.spentSol;
        if (spent >= MAX_STAKE_SOL) continue;
        if (stats.nowPrice < m.lastBuyPrice * 1.02) continue;
        if (stats.netSol < MIN_NET_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(ADD_BUY_SOL * 1e9));
        const room = BigInt(Math.round((MAX_STAKE_SOL - spent) * 1e9));
        let amount = want < cap ? want : cap;
        if (amount > room) amount = room;
        if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
        if (freeCash() < amount + txFee) continue;
        push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        m.lastBuyPrice = stats.nowPrice;
      }
    }

    // 5. Probe backstop: tiny round trips on the most liquid curve when the
    //    run lags the 6-hour guardrail pace (coins or fills).
    const pace = paceFraction(nowBlockTime, nowSlot);
    const coinsDue = Math.ceil(TARGET_COINS * pace);
    const fillsDue = Math.ceil(TARGET_FILLS * pace);
    const probesOpen = [...meta.values()].filter((x) => x.isProbe).length;
    if (
      (roundTripped.size < coinsDue || fillsSeen < fillsDue) &&
      probesOpen < MAX_PROBES_OPEN &&
      orders.length < maxOrders &&
      state.committedPositionCount() < caps.max_open_positions
    ) {
      let bestMint: Pubkey | null = null;
      let bestRq = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        const m = meta.get(mint);
        if (!m || nowSlot < m.cooldownUntil || m.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (roundTripped.has(mint)) continue;
        const stats = windowStats(mint, nowSlot);
        if (!stats || stats.buys < 5) continue;
        if (stats.nowPrice < stats.startPrice * 0.95) continue; // not crashing
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        if (rqSol < 1) continue;
        if (rqSol > bestRq) { bestRq = rqSol; bestMint = mint; }
      }
      if (bestMint !== null) {
        const cap = state.maxBuyLamports(bestMint);
        const want = BigInt(Math.round(PROBE_SOL * 1e9));
        const amount = want < cap ? want : cap;
        if (amount >= BigInt(Math.round(0.01 * 1e9)) && freeCash() >= amount + txFee) {
          push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          const m = meta.get(bestMint)!;
          m.entries += 1;
          m.firstBuySlot = nowSlot;
          m.isProbe = true;
          m.probeBought = false;
        }
      }
    }

    return orders;
  },
});
