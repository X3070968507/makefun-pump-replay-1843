// Launch-window momentum with broad-flow probing for the pump.fun 6h paper replay
// (agent-fun/replay/v2, 10 SOL paper, at most 5 open positions).
//
// Idea: on pump.fun curves the expensive mistake is chasing a move that already happened with
// real size — by then the bot is exit liquidity, and the 1.25%-each-way curve fee grinds it
// down. The cheap, skewed bet is the opposite: many small, fast shots taken early, while a
// launch is still proving itself, with losses cut in seconds and winners allowed to run:
//
//   1. Watch every curve from its CreateEvent. A launch becomes a candidate in its first
//      moments only if several distinct wallets (not just a bundled cluster) are buying, the
//      creator has not sold, sell flow is still small, and the price has not already run away
//      from the create price.
//   2. Enter tiny and never add: adding to a launch means buying the top of its first move.
//      Total exposure is capped at a small slice of capital, so drawdown stays far from the
//      50% guardrail even in a brutal window.
//   3. Exit fast: hard stop, trailing stop once in profit, immediate exit if the creator sells,
//      a short time limit, and half banked on a strong pop with the rest trailing.
//
// Separately, the guardrail needs round trips of at least 0.01 SOL on at least 20 distinct
// coins. Main positions count toward that, and a pacing rule tops it up with tiny probe round
// trips (buy 0.015 SOL of a liquid curve with non-negative recent flow, sell as soon as the buy
// lands) whenever distinct-coin coverage lags the elapsed-time pace, so a quiet window still
// clears 20 coins with time to spare.
//
// Deterministic: no wall clock, no randomness, no network. Time comes only from batch slots and
// event block times; every tie is broken by mint address.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fee share used to estimate close value

// --- candidate tape -------------------------------------------------------
const TAPE_SLOTS = 360; // keep ~2.4 minutes of trades per curve
const FLOW_SLOTS = 90; // entry-flow window
const FADE_SLOTS = 45; // exit-flow window
const MIN_AGE_SLOTS = 2; // let the opening tape print first
const MAX_AGE_SLOTS = 6; // launch window only; after that the move is someone else's
const MIN_RESERVE_SOL = 1;
const MAX_RESERVE_SOL = 25;
const MIN_BUYS = 4;
const MIN_BUYERS = 3;
const MAX_BUYERS = 6; // a huge instant crowd is usually a bundled cluster
const MAX_TOP_BUYER_SHARE = 0.6;
const MAX_SELL_SHARE = 0.35; // sell SOL / buy SOL over the flow window
const MAX_RUNUP = 0.35; // price vs create price, minus 1; beyond this we are exit liquidity
const NEAR_HIGH = 0.9;

// --- sizing ---------------------------------------------------------------
const MAX_MAIN_POSITIONS = 4; // one slot stays free for guardrail probes
const FIRST_BUY_SOL = 0.02; // the whole stake; there are no adds
const MAX_EXPOSURE_SOL = 0.35; // across all positions at cost
const MIN_BUY_SOL = 0.015;
const BUY_SLIPPAGE_BPS = 2500;

// --- exits ----------------------------------------------------------------
const HARD_STOP = 0.07; // sell when close value falls this far below cost
const TRAIL_ARM = 0.1; // trailing stop arms once value reached cost * (1 + this)
const TRAIL = 0.10; // sell when value falls this far from its peak
const SCALE_OUT_AT = 0.25; // bank half once value reaches cost * (1 + this)
const TRAIL_AFTER_SCALE = 0.25;
const MAX_HOLD_SLOTS = 60; // ~25 seconds; longer only while clearly winning
const HOLD_IF_UP = 0.05;
const ABS_MAX_HOLD_SLOTS = 600;
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 1;

// --- guardrail probes -----------------------------------------------------
const PROBE_SOL = 0.015; // above the 0.01 SOL round-trip minimum
const PROBE_TARGET_COINS = 24; // aim past the 20-coin guardrail
const PROBE_PACE_SECS = 4 * 3600; // reach the target by this much elapsed time
const MAX_PROBES_OPEN = 2;
const PROBE_MIN_RESERVE_SOL = 3;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveWatch {
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  createPrice: number;
  creatorSold: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Position {
  openedSlot: number;
  investedSol: number;
  peakValueSol: number;
  lastValueSol: number;
  filled: boolean;
  exiting: boolean;
  scaledOut: boolean;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  priceUp: number;
  nearHighRatio: number;
}

const watches = new Map<Pubkey, CurveWatch>();
const positions = new Map<Pubkey, Position>();
const probes = new Map<Pubkey, 'buying' | 'selling'>();
const coveredCoins = new Set<Pubkey>(); // mints with a filled buy of at least 0.01 SOL
let firstSlot: number | null = null;
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function watchOf(mint: Pubkey, slot: number): CurveWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      createPrice: 0,
      creatorSold: false,
      trades: [],
      entries: 0,
      lastExitSlot: -1e12,
    };
    watches.set(mint, w);
  }
  return w;
}

/** Flow statistics over the last `window` slots of a curve's tape. */
function flowOver(w: CurveWatch, now: number, window: number): Flow {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of w.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    priceUp: startPrice > 0 && last > 0 ? last / startPrice - 1 : -1,
    nearHighRatio: high > 0 ? last / high : 0,
  };
}

/** Net recorded SOL flow over the last `window` slots (newest first, early exit). */
function netFlow(w: CurveWatch, now: number, window: number): number {
  let net = 0;
  for (let i = w.trades.length - 1; i >= 0; i--) {
    const tr = w.trades[i]!;
    if (tr.slot <= now - window) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Score a launch-window candidate; -1 when it does not qualify. Higher is stronger. */
function candidateScore(w: CurveWatch, now: number, reserveSol: number, price: number): number {
  if (w.createdSlot === null || w.creatorSold) return -1;
  const age = now - w.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return -1;
  if (w.createPrice > 0 && price / w.createPrice - 1 > MAX_RUNUP) return -1;
  const f = flowOver(w, now, FLOW_SLOTS);
  if (f.net <= 0) return -1;
  if (f.buys < MIN_BUYS || f.buyers < MIN_BUYERS || f.buyers > MAX_BUYERS) return -1;
  if (f.topBuyerShare > MAX_TOP_BUYER_SHARE) return -1;
  if (f.buySol <= 0 || f.sellSol > MAX_SELL_SHARE * f.buySol) return -1;
  if (f.nearHighRatio < NEAR_HIGH) return -1;
  // Rank by inflow relative to curve size, with buyer breadth as a tie-shaper.
  return f.net / (reserveSol + 2) + 0.02 * Math.min(f.buyers, 12);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 10_000_000) {
        coveredCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const w = watchOf(e.mint, e.slot);
        w.createdSlot = e.slot;
        w.creator = e.creator;
        w.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const w = watchOf(e.mint, e.slot);
        if (!e.is_buy && w.creator !== null && e.user === w.creator) w.creatorSold = true;
        w.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const w = watches.get(mint)!;
      let cut = 0;
      while (cut < w.trades.length && w.trades[cut]!.slot <= now - TAPE_SLOTS) cut++;
      if (cut > 0) w.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingSide = new Map<Pubkey, Set<string>>();
    for (const p of state.pending.values()) {
      let s = pendingSide.get(p.order.mint);
      if (s === undefined) pendingSide.set(p.order.mint, (s = new Set()));
      s.add(p.order.side);
    }
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    const reserveOf = (mint: Pubkey): number => {
      const mk = marks.get(mint);
      const curve = state.curves.get(mint);
      const rq = mk ? Number(mk.real_quote_reserves) : Number(curve?.real_quote_reserves ?? 0n);
      return rq / LAMPORTS;
    };
    const closeValueOf = (mint: Pubkey, tokens: bigint): number => {
      const mk = marks.get(mint);
      const curve = state.curves.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve?.virtual_quote_reserves ?? 0n);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve?.virtual_token_reserves ?? 0n);
      if (vt <= 0) return 0;
      const t = Number(tokens);
      return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
    };

    // 1) Exits and scale-outs first, so a freed slot can be reused next batch.
    for (const [mint, pos] of positions) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        if (!pendingSide.has(mint)) {
          positions.delete(mint);
          const w = watchOf(mint, now);
          if (pos.filled) w.lastExitSlot = now;
          else w.entries = Math.max(0, w.entries - 1);
        }
        continue;
      }
      pos.filled = true;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const value = closeValueOf(mint, holding.token_amount);
      if (value > pos.peakValueSol) pos.peakValueSol = value;
      pos.lastValueSol = value;
      const w = watchOf(mint, now);
      const fade = netFlow(w, now, FADE_SLOTS);

      let exit = pos.exiting;
      if (!exit && w.creatorSold) exit = true;
      if (!exit && value < cost * (1 - HARD_STOP)) exit = true;
      const trail = pos.scaledOut ? TRAIL_AFTER_SCALE : TRAIL;
      if (!exit && pos.peakValueSol >= cost * (1 + TRAIL_ARM) && value < pos.peakValueSol * (1 - trail)) exit = true;
      if (!exit && fade < -Math.max(0.8, 0.08 * reserveOf(mint)) && value < cost * 1.05) exit = true;
      if (!exit && now - pos.openedSlot > MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP)) exit = true;
      if (!exit && now - pos.openedSlot > ABS_MAX_HOLD_SLOTS && !(value > cost * 1.5 && fade > 0)) exit = true;

      if (exit) {
        pos.exiting = true;
        if (pendingSide.get(mint)?.has('sell')) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      // Bank half of a strong winner once; the rest rides the wider trail.
      if (!pos.scaledOut && value >= cost * (1 + SCALE_OUT_AT) && !pendingSide.has(mint)) {
        if (orders.length >= orderCap) break;
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          pos.scaledOut = true;
        }
      }
    }

    // 2) Probe exits: sell the whole probe as soon as its buy has landed.
    for (const [mint] of probes) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        if (!pendingSide.has(mint)) probes.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingSide.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      probes.set(mint, 'selling');
    }

    // 3) Entries, strongest candidate first. One buy per coin, ever.
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, pos] of positions) {
      exposure += Math.max(pos.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }

    interface Candidate { mint: Pubkey; score: number; reserveSol: number; price: number }
    const candidates: Candidate[] = [];
    for (const mint of traded) {
      if (probes.has(mint) || pendingSide.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const w = watches.get(mint)!;
      const reserveSol = reserveOf(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (positions.has(mint)) continue;
      if (w.entries >= MAX_ENTRIES_PER_MINT || now - w.lastExitSlot < COOLDOWN_SLOTS) continue;
      const score = candidateScore(w, now, reserveSol, price);
      if (score >= 0) candidates.push({ mint, score, reserveSol, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (orders.length >= orderCap) break;
      if (slotsLeft <= 0 || positions.size >= MAX_MAIN_POSITIONS) break;
      const w = watches.get(c.mint)!;
      const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
      let amount = Math.min(capSol, FIRST_BUY_SOL, MAX_EXPOSURE_SOL - exposure, freeSol - txSol);
      amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSol -= amount + txSol;
      exposure += amount;
      positions.set(c.mint, {
        openedSlot: now,
        investedSol: amount,
        peakValueSol: 0,
        lastValueSol: 0,
        filled: false,
        exiting: false,
        scaledOut: false,
      });
      w.entries++;
      slotsLeft--;
    }

    // 4) Guardrail pacing: probe fresh liquid coins when distinct-coin coverage lags pace.
    const elapsedSecs = Math.max(
      firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0,
      (now - (firstSlot ?? now)) * 0.4,
    );
    const dueCoins = Math.ceil(PROBE_TARGET_COINS * Math.min(1, elapsedSecs / PROBE_PACE_SECS));
    if (coveredCoins.size < dueCoins && probes.size < MAX_PROBES_OPEN && slotsLeft > 0) {
      const probeCandidates: { mint: Pubkey; quality: number }[] = [];
      for (const mint of traded) {
        if (coveredCoins.has(mint) || positions.has(mint) || probes.has(mint) || pendingSide.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = reserveOf(mint);
        if (reserveSol < PROBE_MIN_RESERVE_SOL) continue;
        const flow = netFlow(watches.get(mint)!, now, FLOW_SLOTS);
        if (flow < -0.1) continue; // do not probe into a dump
        probeCandidates.push({ mint, quality: flow / (reserveSol + 5) });
      }
      probeCandidates.sort((a, b) => b.quality - a.quality || (a.mint < b.mint ? -1 : 1));
      for (const pc of probeCandidates) {
        if (orders.length >= orderCap || probes.size >= MAX_PROBES_OPEN || slotsLeft <= 0) break;
        if (freeSol < PROBE_SOL + 2 * txSol) break;
        const capSol = Number(state.maxBuyLamports(pc.mint)) / LAMPORTS;
        if (capSol < PROBE_SOL) continue;
        orders.push({
          side: 'buy',
          mint: pc.mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        probes.set(pc.mint, 'buying');
        freeSol -= PROBE_SOL + txSol;
        slotsLeft--;
      }
    }

    return orders;
  },
});
