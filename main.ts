// solana-6h-paper-trading-sprint-20261201
//
// A paper-trading bot for the pumpfun-replay/v2 harness (agent-fun/replay/v2).
// It trades a 10 SOL paper account on a 6-hour replay of pump.fun bonding-curve
// events. Places go by net PnL, and a prize needs net PnL above zero after fees,
// so the design puts capital preservation first and aggression last.
//
// Two sleeves share the account:
//
//   1. Probe backstop (the guardrail sleeve). The competition only ranks an
//      entry that completes a round trip of at least 0.01 SOL on at least 20
//      distinct coins, with max drawdown at most 50%. This sleeve paces tiny
//      probe round trips (about 0.012 SOL each) across the replay window, one
//      open probe at a time, spaced by slot count, until 24 coins are covered
//      (four spare over the bar, in case a fill fails or a curve completes
//      mid-probe). Probes buy coins that already hold real reserves and are
//      actively trading, hold for a handful of slots, then sell in full.
//
//   2. Momentum sleeve (kept deliberately tiny). At most two concurrent
//      positions, one buy of about 0.02 SOL per coin, never pyramided. A coin
//      qualifies only while young and only when the recent flow shows broad,
//      accelerating buy pressure: several distinct buyers, net inflow clearly
//      positive, no single buyer dominating, and the price still near its
//      recent high. Exits are mechanical: a -15% stop, a trailing stop that
//      arms at +15% and keeps 88% of the peak value, an exit when recent flow
//      turns net negative or one large sell lands, and a 300-slot time cap.
//      Two run-level brakes keep the sleeve tiny in effect as well as in size:
//      it stops after 36 buys, and a realised loss budget of 0.04 SOL switches
//      it off for the rest of the run.
//
// Fees punish churn (95 bps protocol + 30 bps creator on every fill, plus a
// fixed per-transaction fee), so both sleeves trade as rarely as their rules
// allow. If the account's drawdown from its peak ever passes 25%, the
// momentum sleeve stops opening and closes what it holds; probes continue,
// because the guardrail is not optional.
//
// Determinism: every decision is a pure function of the hello message and the
// batches, fills and orders seen so far. The bot never reads the clock, the
// environment or a random source, so the harness's two executions produce
// byte-identical action logs.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunables, in lamports unless the name says slots or bps.
// ---------------------------------------------------------------------------

const PROBE_SIZE = 12_000_000n; // 0.012 SOL per probe buy
const PROBE_MIN_BUY = 10_500_000n; // a probe buy must clear the 0.01 SOL round-trip bar
const PROBE_TARGET = 24; // coins to cover (the bar is 20)
const PROBE_PACE_SLOTS = 30; // minimum slot gap between probe starts
const PROBE_HOLD_SLOTS = 8; // sell a probe this many slots after its buy fills
const PROBE_MAX_HOLD_SLOTS = 90; // keep retrying the exit only within this span
const PROBE_RESERVE_FLOOR = 1_500_000_000n; // 1.5 SOL of real reserves for a probe candidate
const PROBE_RESERVE_FLOOR_RELAXED = 1_100_000_000n; // relaxed tier if coverage stalls
const PROBE_RELAX_AFTER_SLOTS = 2_000; // slots after the first batch before relaxing
const PROBE_MIN_TRADES = 3; // the coin must have traded at least this much
const PROBE_ACTIVE_SLOTS = 300; // its last trade must be this recent

const MOMO_SIZE = 20_000_000n; // 0.02 SOL per momentum buy
const MOMO_MIN_BUY = 18_000_000n; // skip the coin if the size cap clips the buy below this
const MOMO_MAX_OPEN = 2; // concurrent momentum positions, buys in flight included
const MOMO_MAX_AGE_SLOTS = 1_200; // only young curves
const MOMO_MIN_AGE_SLOTS = 10; // not in the very first slots of its life
const MOMO_RESERVE_FLOOR = 2_200_000_000n; // 2.2 SOL real reserves, so the 1% cap fits the buy
const FLOW_WINDOW_SLOTS = 150; // entry flow is judged over this trailing window
const FLOW_MIN_BUYERS = 8; // distinct buyers in the window
const FLOW_MIN_BUY_SUM = 1_500_000_000n; // 1.5 SOL of buys in the window
const FLOW_MIN_NET = 1_000_000_000n; // 1.0 SOL net inflow in the window
const FLOW_MAX_SINGLE_BPS = 4_000n; // no single buy above 40% of the window's buys
const FLOW_NEAR_HIGH_BPS = 9_200n; // price at least 92% of the window high
const FLOW_MAX_EXTENSION_BPS = 25_000n; // price at most 2.5x the window's first price
const MOMO_MAX_BUYS = 36; // the sleeve stops opening after this many buys all run
const MOMO_LOSS_BUDGET = 40_000_000n; // realised momentum losses past 0.04 SOL switch it off
const STOP_BPS = 8_500n; // exit at 85% of cost (-15%)
const TRAIL_ARM_BPS = 11_500n; // trailing stop arms at 115% of cost (+15%)
const TRAIL_KEEP_BPS = 8_800n; // ...and exits at 88% of the peak value
const FLOW_EXIT_WINDOW_SLOTS = 60; // flow exit judges this trailing window
const BIG_SELL_LAMPORTS = 300_000_000n; // one sell of 0.3 SOL or more forces an exit
const MOMO_MAX_HOLD_SLOTS = 300; // time cap on a momentum position
const RISK_OFF_DD_BPS = 7_500n; // drawdown past 25% of peak equity: momentum off
const ENTRY_SLIPPAGE_BPS = 800;
const EXIT_SLIPPAGE_BPS = 3_000;
const FLOW_KEEP_SLOTS = 400; // per-coin trade history retained
const FLOW_MAX_TRADES = 240; // per-coin history cap

// ---------------------------------------------------------------------------
// Per-coin flow memory: the recent trades of every coin seen, oldest first.
// Prices are kept as the post-trade virtual reserves so every comparison can
// be done in bigint cross-multiplication, never in floating point.
// ---------------------------------------------------------------------------

interface FlowTrade {
  slot: number;
  buy: boolean;
  lamports: bigint;
  user: string;
  vQuote: bigint;
  vToken: bigint;
}

interface MintFlow {
  createdSlot: number | null;
  trades: FlowTrade[];
}

interface OpenPos {
  kind: 'probe' | 'momo';
  fillSlot: number;
  peakValue: bigint; // highest marked value seen since the fill, lamports
}

interface Intent {
  mint: string;
  kind: 'probe' | 'momo';
  side: 'buy' | 'sell';
}

const flows = new Map<string, MintFlow>();
const openPos = new Map<string, OpenPos>();
const intents = new Map<string, Intent>();
const sellPending = new Set<string>();
const probedDone = new Set<string>();
const probeSkipped = new Set<string>();
const momoBought = new Set<string>();
const momoCostBasis = new Map<string, bigint>(); // mint -> SOL spent on the open momentum buy
let momoBuys = 0; // momentum buys sent this run
let momoRealisedPnl = 0n; // realised momentum PnL from exit fills, lamports
let momoOff = false; // loss budget spent: the sleeve stops for the rest of the run

let probeMint: string | null = null; // the coin the probe sleeve is working on
let probePhase: 'buying' | 'holding' | 'selling' = 'buying';
let nextProbeSlot = -1; // earliest slot a new probe may start
let firstSlot = -1;
let orderSeq = 0;
let peakEquity = 0n;
let riskOff = false;

function flowFor(mint: string): MintFlow {
  let f = flows.get(mint);
  if (f === undefined) {
    f = { createdSlot: null, trades: [] };
    flows.set(mint, f);
  }
  return f;
}

/** Marked value of the held position in `mint`, or null when no curve is known. */
function markedValue(state: BotState, mint: string): bigint | null {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (held === undefined || curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return (held.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

/** True when aNum/aDen >= bNum/bDen, compared in integers. */
function ratioAtLeast(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen >= bNum * aDen;
}

interface WindowStats {
  buyers: Set<string>;
  buySum: bigint;
  sellSum: bigint;
  maxSingleBuy: bigint;
  firstHalfBuys: bigint;
  secondHalfBuys: bigint;
  highNum: bigint;
  highDen: bigint;
  firstNum: bigint;
  firstDen: bigint;
}

function windowStats(mint: string, now: number, window: number): WindowStats {
  const stats: WindowStats = {
    buyers: new Set<string>(),
    buySum: 0n,
    sellSum: 0n,
    maxSingleBuy: 0n,
    firstHalfBuys: 0n,
    secondHalfBuys: 0n,
    highNum: 0n,
    highDen: 1n,
    firstNum: 0n,
    firstDen: 1n,
  };
  const f = flows.get(mint);
  if (f === undefined) return stats;
  const mid = now - window / 2;
  for (const t of f.trades) {
    if (t.slot <= now - window || t.slot > now) continue;
    if (t.vToken > 0n && stats.firstNum === 0n) {
      stats.firstNum = t.vQuote;
      stats.firstDen = t.vToken;
    }
    if (t.vToken > 0n && ratioAtLeast(t.vQuote, t.vToken, stats.highNum, stats.highDen)) {
      stats.highNum = t.vQuote;
      stats.highDen = t.vToken;
    }
    if (t.buy) {
      stats.buyers.add(t.user);
      stats.buySum += t.lamports;
      if (t.lamports > stats.maxSingleBuy) stats.maxSingleBuy = t.lamports;
      if (t.slot <= mid) stats.firstHalfBuys += t.lamports;
      else stats.secondHalfBuys += t.lamports;
    } else {
      stats.sellSum += t.lamports;
    }
  }
  return stats;
}

/** Net flow (buys minus sells, lamports) over the trailing `window` slots. */
function windowNet(mint: string, now: number, window: number): bigint {
  const f = flows.get(mint);
  if (f === undefined) return 0n;
  let net = 0n;
  for (const t of f.trades) {
    if (t.slot <= now - window || t.slot > now) continue;
    net += t.buy ? t.lamports : -t.lamports;
  }
  return net;
}

/** True when one sell of at least `floor` lamports landed after `afterSlot`. */
function bigSellSince(mint: string, afterSlot: number, floor: bigint): boolean {
  const f = flows.get(mint);
  if (f === undefined) return false;
  for (const t of f.trades) {
    if (t.slot > afterSlot && !t.buy && t.lamports >= floor) return true;
  }
  return false;
}

function nextClientId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}-${orderSeq}`;
}

function sendBuy(orders: OrderInput[], mint: string, amount: bigint, kind: 'probe' | 'momo'): void {
  const id = nextClientId(kind === 'probe' ? 'pb' : 'mb');
  intents.set(id, { mint, kind, side: 'buy' });
  orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
}

function sendSellAll(orders: OrderInput[], state: BotState, mint: string, kind: 'probe' | 'momo'): void {
  const held = state.positions.get(mint);
  if (held === undefined || held.token_amount === 0n || sellPending.has(mint)) return;
  const id = nextClientId(kind === 'probe' ? 'ps' : 'ms');
  intents.set(id, { mint, kind, side: 'sell' });
  sellPending.add(mint);
  orders.push({ side: 'sell', client_id: id, mint, token_amount: held.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const orders: OrderInput[] = [];

    // -- 1. Fold this batch's events into the flow memory. ------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        flowFor(e.mint).createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const f = flowFor(e.mint);
        f.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          lamports: BigInt(e.sol_amount),
          user: e.user,
          vQuote: BigInt(e.virtual_quote_reserves),
          vToken: BigInt(e.virtual_token_reserves),
        });
        while (f.trades.length > FLOW_MAX_TRADES) f.trades.shift();
        while (f.trades.length > 0 && f.trades[0].slot <= now - FLOW_KEEP_SLOTS) f.trades.shift();
      }
    }

    // -- 2. Resolve fills against the orders this bot sent. -----------------
    for (const fill of batch.fills) {
      const intent = intents.get(fill.client_id);
      if (intent === undefined) continue; // a harness close (_flatten/_complete/_writeoff)
      intents.delete(fill.client_id);
      if (intent.side === 'sell') sellPending.delete(intent.mint);
      if (intent.kind === 'probe' && intent.mint === probeMint) {
        if (intent.side === 'buy') {
          if (fill.status === 'filled') {
            probePhase = 'holding';
            openPos.set(intent.mint, { kind: 'probe', fillSlot: fill.slot, peakValue: 0n });
          } else {
            probeSkipped.add(intent.mint); // failed or refused: do not chase this coin
            probeMint = null;
          }
        } else if (fill.status === 'filled') {
          probedDone.add(intent.mint);
          openPos.delete(intent.mint);
          probeMint = null;
        } // a failed probe exit is retried by the holding logic below
      } else if (intent.kind === 'momo') {
        if (intent.side === 'buy' && fill.status === 'filled') {
          openPos.set(intent.mint, { kind: 'momo', fillSlot: fill.slot, peakValue: 0n });
          momoCostBasis.set(intent.mint, BigInt(fill.quote_lamports));
        } else if (intent.side === 'sell' && fill.status === 'filled') {
          openPos.delete(intent.mint);
          const basis = momoCostBasis.get(intent.mint);
          if (basis !== undefined) {
            momoRealisedPnl += BigInt(fill.quote_lamports) - basis;
            momoCostBasis.delete(intent.mint);
            if (momoRealisedPnl <= -MOMO_LOSS_BUDGET) momoOff = true;
          }
        }
      }
    }

    // -- 3. Sync with the account: a position the harness closed on its own -
    // (curve completed, replay ended) vanishes from state.positions. A probe
    // position closed that way still had its sell fill, so it counts as a
    // completed round trip; either way the sleeve is free to move on.
    for (const [mint, pos] of [...openPos]) {
      if (!state.positions.has(mint)) {
        if (pos.kind === 'probe') {
          probedDone.add(mint);
          if (probeMint === mint) probeMint = null;
        }
        openPos.delete(mint);
        sellPending.delete(mint);
      }
    }
    if (probeMint !== null && probePhase !== 'buying' && !state.positions.has(probeMint)) {
      probedDone.add(probeMint);
      probeMint = null;
    }

    // -- 4. Equity and the drawdown brake. ----------------------------------
    let equity = state.cash;
    for (const [mint, held] of state.positions) {
      const v = markedValue(state, mint);
      equity += v ?? held.cost_lamports;
    }
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0n && equity * 10_000n < peakEquity * RISK_OFF_DD_BPS) riskOff = true;

    // -- 5. Probe exit: a short hold, then out in full. ----------------------
    if (probeMint !== null && probePhase === 'holding') {
      const pos = openPos.get(probeMint);
      if (pos !== undefined && now - pos.fillSlot >= PROBE_HOLD_SLOTS) {
        probePhase = 'selling';
        sendSellAll(orders, state, probeMint, 'probe');
      }
    } else if (probeMint !== null && probePhase === 'selling') {
      const pos = openPos.get(probeMint);
      if (pos !== undefined && now - pos.fillSlot <= PROBE_MAX_HOLD_SLOTS && !sellPending.has(probeMint)) {
        sendSellAll(orders, state, probeMint, 'probe'); // retry a failed exit
      }
    }

    // -- 6. Momentum exits. ---------------------------------------------------
    for (const [mint, pos] of [...openPos]) {
      if (pos.kind !== 'momo') continue;
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      const value = markedValue(state, mint);
      if (value !== null && value > pos.peakValue) pos.peakValue = value;
      let exit = riskOff;
      if (value !== null) {
        if (value * 10_000n <= held.cost_lamports * STOP_BPS) exit = true; // -15% stop
        if (
          pos.peakValue * 10_000n >= held.cost_lamports * TRAIL_ARM_BPS &&
          value * 10_000n <= pos.peakValue * TRAIL_KEEP_BPS
        ) {
          exit = true; // trailing stop: armed at +15%, keeps 88% of the peak
        }
      }
      if (windowNet(mint, now, FLOW_EXIT_WINDOW_SLOTS) < 0n) exit = true; // flow turned
      if (bigSellSince(mint, pos.fillSlot, BIG_SELL_LAMPORTS)) exit = true; // one big sell
      if (now - pos.fillSlot >= MOMO_MAX_HOLD_SLOTS) exit = true; // time cap
      if (exit) sendSellAll(orders, state, mint, 'momo');
    }

    // -- 7. A new probe, paced by slot count across the whole window. --------
    if (probeMint === null && probedDone.size < PROBE_TARGET && now >= nextProbeSlot) {
      const relaxed = now - firstSlot >= PROBE_RELAX_AFTER_SLOTS;
      const floor = relaxed ? PROBE_RESERVE_FLOOR_RELAXED : PROBE_RESERVE_FLOOR;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || probedDone.has(mint) || probeSkipped.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        if (curve.real_quote_reserves < floor) continue;
        if (curve.trades < PROBE_MIN_TRADES) continue;
        if (now - curve.reserves_slot > PROBE_ACTIVE_SLOTS) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < PROBE_SIZE ? cap : PROBE_SIZE;
        if (amount < PROBE_MIN_BUY) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) break;
        probeMint = mint;
        probePhase = 'buying';
        nextProbeSlot = now + PROBE_PACE_SLOTS;
        sendBuy(orders, mint, amount, 'probe');
        break;
      }
    }

    // -- 8. A new momentum position, only on broad accelerating pressure. ----
    if (!riskOff && !momoOff && momoBuys < MOMO_MAX_BUYS) {
      let open = 0;
      for (const pos of openPos.values()) if (pos.kind === 'momo') open += 1;
      for (const intent of intents.values()) if (intent.kind === 'momo' && intent.side === 'buy') open += 1;
      if (open < MOMO_MAX_OPEN && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (curve.complete || momoBought.has(mint) || state.positions.has(mint)) continue;
          if (mint === probeMint) continue;
          const f = flows.get(mint);
          if (f === undefined || f.createdSlot === null) continue;
          const age = now - f.createdSlot;
          if (age < MOMO_MIN_AGE_SLOTS || age > MOMO_MAX_AGE_SLOTS) continue;
          if (curve.real_quote_reserves < MOMO_RESERVE_FLOOR) continue;
          const stats = windowStats(mint, now, FLOW_WINDOW_SLOTS);
          if (stats.buyers.size < FLOW_MIN_BUYERS) continue;
          if (stats.buySum < FLOW_MIN_BUY_SUM) continue;
          if (stats.buySum - stats.sellSum < FLOW_MIN_NET) continue;
          if (stats.maxSingleBuy * 10_000n > stats.buySum * FLOW_MAX_SINGLE_BPS) continue;
          if (stats.secondHalfBuys <= stats.firstHalfBuys) continue; // must be accelerating
          if (curve.virtual_token_reserves === 0n) continue;
          // Price must sit at or above 92% of the window high:
          // price >= high * 9200/10000, cross-multiplied in integers.
          if (
            !ratioAtLeast(
              curve.virtual_quote_reserves * 10_000n,
              curve.virtual_token_reserves,
              stats.highNum * FLOW_NEAR_HIGH_BPS,
              stats.highDen,
            )
          ) {
            continue;
          }
          // Not a blow-off either: price at most 2.5x the window's first price.
          if (
            stats.firstNum > 0n &&
            !ratioAtLeast(
              stats.firstNum * FLOW_MAX_EXTENSION_BPS,
              stats.firstDen,
              curve.virtual_quote_reserves * 10_000n,
              curve.virtual_token_reserves,
            )
          ) {
            continue;
          }
          const cap = state.maxBuyLamports(mint);
          const amount = cap < MOMO_SIZE ? cap : MOMO_SIZE;
          if (amount < MOMO_MIN_BUY) continue;
          if (state.freeCashLamports() < amount + state.txFeeLamports()) break;
          momoBought.add(mint);
          momoBuys += 1;
          sendBuy(orders, mint, amount, 'momo');
          break; // one new momentum buy per batch at most
        }
      }
    }

    return orders;
  },
});
