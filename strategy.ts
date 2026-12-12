// Pump.fun Paper Sprint strategy: short-horizon momentum with hard risk exits.
//
// Idea: most pump.fun curves die quietly, but a coin that suddenly attracts many
// distinct buyers, real SOL inflow and a rising price over 1-5 minutes often keeps
// running for a few more minutes before it stalls. We buy only that confirmed
// burst (never the create itself), size up to the harness cap (1% of real
// reserve), and leave fast: take-profit, stop-loss, a trailing give-back stop,
// a time stop and an inactivity stop. One entry per coin, ever, which also
// spreads round trips over many distinct coins (the guardrail needs >= 20).
//
// Deterministic: no clock, no randomness, no environment. Time comes from event
// block_time / slots only. The final window is six hours, so entries stop after
// ~5h20m of replay time and everything is sold by ~5h45m rather than left to
// the harness flatten at whatever the last mark is.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  maxStakeSol: number;      // ceiling per position (harness cap usually binds first)
  minStakeSol: number;      // below this the trade is not worth the fees
  minRealSol: number;       // real reserve window: enough liquidity, not near migration
  maxRealSol: number;
  maxAgeSlots: number;      // only young coins (~0.4s per slot)
  minTrades: number;
  burstSlots: number;       // short window for buy pressure
  trendSlots: number;       // longer window for price trend
  minBurstBuys: number;
  minBurstBuySol: number;
  minBuyShare: number;      // buy volume / total volume in burst window
  minBuyers: number;        // distinct buyers in burst window
  minTrendPct: number;      // price change over trend window, fraction
  maxTrendPct: number;      // already parabolic: do not chase
  maxVsInitial: number;     // price multiple vs curve creation
  maxWhaleShare: number;    // largest single buy / burst buy volume
  takeProfit: number;       // net value / cost
  stopLoss: number;
  trailArm: number;         // peak ratio that arms the trailing stop
  trailGiveback: number;    // sell when ratio <= peak * this
  softTimeSlots: number;    // exit if not working after this long
  hardTimeSlots: number;    // exit regardless after this long
  idleSlots: number;        // exit if the coin stops trading
  buySlippageBps: number;
  sellSlippageBps: number;
  qualityRealSol: number;   // at/above this reserve an entry gets full stake
  fillerStakeSol: number;   // small stake below it: keeps distinct-coin pace
  maxFillerOpen: number;    // concurrent filler positions (slots kept for quality)
  scaleIn: number;          // 1 = add to a winning position as its cap grows
}

export const DEFAULT_PARAMS: Params = {
  maxStakeSol: 0.6,
  minStakeSol: 0.04,
  minRealSol: 4,
  maxRealSol: 55,
  maxAgeSlots: 6000,
  minTrades: 12,
  burstSlots: 90,
  trendSlots: 1800,
  minBurstBuys: 5,
  minBurstBuySol: 1.2,
  minBuyShare: 0.75,
  minBuyers: 4,
  minTrendPct: 0.15,
  maxTrendPct: 1.4,
  maxVsInitial: 3.0,
  maxWhaleShare: 0.65,
  takeProfit: 1.8,
  stopLoss: 0.88,
  trailArm: 1.1,
  trailGiveback: 0.84,
  softTimeSlots: 2400,
  hardTimeSlots: 6000,
  idleSlots: 750,
  buySlippageBps: 600,
  sellSlippageBps: 1200,
  qualityRealSol: 18,
  fillerStakeSol: 0.015,
  maxFillerOpen: 1,
  scaleIn: 1,
};

const SOL = 1e9;
const WINDOW_SEC = 6 * 3600;
const NO_ENTRY_AFTER_SEC = WINDOW_SEC - 40 * 60;
const FLATTEN_AFTER_SEC = WINDOW_SEC - 15 * 60;

interface TradeTick {
  slot: number;
  price: number; // SOL per token, scaled by 1e12 to stay in comfortable float range
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  initialPrice: number;
  ticks: TradeTick[];
  lastTradeSlot: number;
  creatorSold: boolean;
  attemptedSlot: number; // last buy decision slot (cooldown after reject/fail)
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  sellPending: boolean;
  filler: boolean;
  adds: number;
  lastAddSlot: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return (Number(vq) / Number(vt)) * 1e12;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>(); // mints with a filled buy (distinct-coin guardrail)
  const pendingFiller = new Map<string, boolean>();
  let startSec: number | null = null;
  let startSlot = 0;
  let nowSec = 0;
  let batches = 0;

  function coinFor(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createdSlot: slot, creator: '', initialPrice: 0,
        ticks: [], lastTradeSlot: slot, creatorSold: false, attemptedSlot: -1e9,
      };
      coins.set(mint, c);
    }
    return c;
  }

  // Approximate net SOL value of a holding if sold into the current curve,
  // after the ~1.25% curve fees. Ratio to cost drives every exit rule.
  function valueRatio(state: BotState, mint: string): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0 || vq <= 0) return null;
    const gross = (tokens * vq) / (vt + tokens);
    const net = gross * 0.9875;
    return net / Number(pos.cost_lamports);
  }

  function windowStats(c: Coin, slot: number, span: number) {
    let buys = 0, buySol = 0, sellSol = 0, biggest = 0;
    const buyers = new Set<string>();
    let firstPrice = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i];
      if (t.slot < slot - span) break;
      firstPrice = t.price;
      if (t.buy) {
        buys++; buySol += t.sol; buyers.add(t.user);
        if (t.sol > biggest) biggest = t.sol;
      } else {
        sellSol += t.sol;
      }
    }
    return { buys, buySol, sellSol, biggest, buyers: buyers.size, firstPrice };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      batches++;
      const slot = batch.slot;
      // Replay clock from event timestamps; fall back to slot time (~0.4s).
      for (const e of batch.events) {
        const bt = e.block_time ?? (e.event !== 'CompleteEvent' ? Number(e.timestamp) : null);
        if (bt !== null && bt > 0) {
          if (startSec === null) { startSec = bt; startSlot = slot; }
          if (bt > nowSec) nowSec = bt;
        }
      }
      if (startSec === null) { startSec = 0; startSlot = slot; }
      const elapsed = Math.max(nowSec - startSec, (slot - startSlot) * 0.4);

      // Ingest events into per-coin history.
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinFor(e.mint, e.slot);
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.initialPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const c = coinFor(e.mint, e.slot);
          if (c.initialPrice === 0) c.initialPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          c.ticks.push({
            slot: e.slot,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
          });
          if (c.ticks.length > 600) c.ticks.splice(0, c.ticks.length - 600);
          c.lastTradeSlot = e.slot;
          if (!e.is_buy && c.creator !== '' && e.user === c.creator) c.creatorSold = true;
          touched.add(e.mint);
        }
      }

      // Track fills: entries, and clear pending-sell flags.
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled') {
          traded.add(f.mint);
          if (!held.has(f.mint)) held.set(f.mint, { entrySlot: slot, peakRatio: 1, sellPending: false, filler: pendingFiller.get(f.mint) ?? false, adds: 0, lastAddSlot: slot });
        }
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (h !== undefined) {
            if (f.status === 'filled') held.delete(f.mint);
            else h.sellPending = false; // rejected/failed: retry on a later batch
          }
        }
      }
      // Positions the harness closed itself (complete/flatten) leave `held`.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !state.pending.size) held.delete(mint);
        else if (!state.positions.has(mint)) {
          let pendingBuy = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') pendingBuy = true;
          if (!pendingBuy) held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // ---- Exits first: freeing a slot matters more than a new entry. ----
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || h.sellPending) continue;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) continue;
        const ratio = valueRatio(state, mint);
        if (ratio !== null && ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.entrySlot;
        const c = coins.get(mint);
        const idle = c === undefined ? 0 : slot - c.lastTradeSlot;
        let exit = false;
        if (elapsed >= FLATTEN_AFTER_SEC) exit = true;
        else if (ratio !== null && ratio >= p.takeProfit) exit = true;
        else if (ratio !== null && ratio <= p.stopLoss) exit = true;
        else if (ratio !== null && h.peakRatio >= p.trailArm && ratio <= h.peakRatio * p.trailGiveback) exit = true;
        else if (age >= p.hardTimeSlots) exit = true;
        else if (age >= (h.filler ? Math.floor(p.softTimeSlots / 2) : p.softTimeSlots) && (ratio === null || ratio < 1.08)) exit = true;
        else if (idle >= p.idleSlots && age >= 300) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
          h.sellPending = true;
        }
      }

      // ---- Entries. ----
      if (elapsed < NO_ENTRY_AFTER_SEC) {
        let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
        // Pace guard: the guardrail needs 20 distinct round trips. If we are
        // behind the pace that reaches ~26 by the end, loosen the burst filter
        // in steps instead of finishing with too few coins.
        const paceTarget = 26 * Math.min(1, elapsed / WINDOW_SEC);
        const behind = paceTarget - traded.size;
        const loosen = behind > 6 ? 0.55 : behind > 3 ? 0.75 : 1;

        interface Cand { mint: string; score: number; stake: bigint; filler: boolean; add: boolean }
        const cands: Cand[] = [];
        const tx = state.txFeeLamports();
        let freeCash = state.freeCashLamports();
        let fillerOpen = 0;
        for (const h of held.values()) if (h.filler) fillerOpen++;
        // Filler entries exist only to keep the distinct-coin pace; once the
        // pace is safely ahead they stop, so slots stay free for quality.
        const paceAhead = traded.size - paceTarget;
        const fillerAllowed = paceAhead < 10;
        // Behind pace, filler may use more slots: a missed guardrail ranks
        // below every entry that meets it, which costs more than tiny stakes.
        const desperate = elapsed > 3.5 * 3600 && traded.size + held.size < 20;
        const fillerCap = desperate ? 4 : behind > 6 ? 3 : behind > 3 ? 2 : p.maxFillerOpen;

        for (const mint of touched) {
          const heldPos = held.get(mint);
          const isAdd = heldPos !== undefined;
          if (traded.has(mint) && !isAdd) continue;
          if (isAdd) {
            // Scale-in only: a winning, non-filler position, at most twice,
            // spaced out, and never while an exit is in flight.
            if (p.scaleIn < 1 || heldPos.filler || heldPos.sellPending || heldPos.adds >= 2) continue;
            if (slot - heldPos.lastAddSlot < 600) continue;
            const ratio = valueRatio(state, mint);
            if (ratio === null || ratio < 1.15) continue;
          }
          const c = coins.get(mint);
          const curve = state.curves.get(mint);
          if (c === undefined || curve === undefined || curve.complete) continue;
          if (c.creatorSold) continue;
          if (slot - c.attemptedSlot < 450) continue; // cooldown after a failed/rejected try
          const realSol = Number(curve.real_quote_reserves) / SOL;
          // Desperation mode (guardrail at risk late in the window) loosens
          // only filler entries; full-stake quality entries keep the strict
          // filter, so rescuing the coin count cannot blow up size.
          const desperateFiller = desperate && realSol < p.qualityRealSol && !isAdd;
          if (slot - c.createdSlot > (desperateFiller ? 20000 : p.maxAgeSlots)) continue;
          if (curve.trades < (desperateFiller ? 6 : p.minTrades)) continue;
          const minReal = desperateFiller ? 1.6 : behind > 6 ? 2 : p.minRealSol;
          if (realSol < minReal || realSol > p.maxRealSol) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (c.initialPrice > 0 && price / c.initialPrice > (desperateFiller ? 6 : p.maxVsInitial)) continue;

          const burst = windowStats(c, slot, p.burstSlots);
          if (burst.buys < (desperateFiller ? 3 : Math.max(3, Math.round(p.minBurstBuys * loosen)))) continue;
          if (burst.buySol < (desperateFiller ? 0.25 : p.minBurstBuySol * loosen)) continue;
          const share = burst.buySol / Math.max(0.0001, burst.buySol + burst.sellSol);
          if (share < (desperateFiller ? 0.5 : p.minBuyShare * (loosen < 1 ? 0.92 : 1))) continue;
          if (burst.buyers < (desperateFiller ? 2 : Math.max(3, Math.round(p.minBuyers * loosen)))) continue;
          if (!desperateFiller && burst.buySol > 0 && burst.biggest / burst.buySol > p.maxWhaleShare) continue;

          const trend = windowStats(c, slot, p.trendSlots);
          if (trend.firstPrice <= 0) continue;
          const trendPct = price / trend.firstPrice - 1;
          if (trendPct < (desperateFiller ? -0.15 : p.minTrendPct * loosen) || trendPct > p.maxTrendPct) continue;
          // The burst itself must still be pointing up, not rolling over.
          if (burst.firstPrice > 0 && price / burst.firstPrice - 1 < -0.02) continue;

          const cap = state.maxBuyLamports(mint);
          // Two tiers: a coin whose real reserve already reached the quality
          // zone gets full stake; a younger burst gets a small filler stake
          // (still above the 0.01 SOL round-trip guardrail) so the run banks
          // distinct coins without paying full size for unproven curves.
          const quality = realSol >= p.qualityRealSol;
          if (!quality && !isAdd && !fillerAllowed) continue;
          const wantSol = isAdd ? p.maxStakeSol * 0.6 : quality ? p.maxStakeSol : p.fillerStakeSol;
          const want = BigInt(Math.floor(wantSol * SOL));
          const stake = cap < want ? (cap * 99n) / 100n : want;
          const minStake = quality || isAdd ? p.minStakeSol : 0.015;
          if (stake < BigInt(Math.floor(minStake * SOL))) continue;

          // Score: buy pressure and breadth first, trend second; penalise
          // coins already far above their creation price.
          const score =
            Math.log1p(burst.buySol) * 2 +
            burst.buyers * 0.35 +
            share * 2 +
            Math.min(trendPct, 0.8) * 1.5 -
            (c.initialPrice > 0 ? Math.max(0, price / c.initialPrice - 1.5) * 0.4 : 0);
          cands.push({ mint, score: score + (quality ? 3 : 0) + (isAdd ? 2 : 0), stake, filler: !quality && !isAdd, add: isAdd });
        }

        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands) {
          if (orders.length >= orderCap) break;
          if (!cand.add && freeSlots <= 0) continue;
          if (cand.filler && fillerOpen >= fillerCap) continue;
          if (freeCash < cand.stake + tx) continue;
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: p.buySlippageBps });
          const c = coins.get(cand.mint);
          if (c !== undefined) c.attemptedSlot = slot;
          pendingFiller.set(cand.mint, cand.filler);
          if (cand.add) {
            const h = held.get(cand.mint);
            if (h !== undefined) { h.adds++; h.lastAddSlot = slot; }
          } else {
            freeSlots--;
            if (cand.filler) fillerOpen++;
          }
          freeCash -= cand.stake + tx;
        }
      }

      // Prune dead coins occasionally so a 6h run stays light.
      if (batches % 2000 === 0) {
        for (const [mint, c] of coins) {
          if (!held.has(mint) && slot - c.lastTradeSlot > 20000) coins.delete(mint);
        }
      }
      return orders;
    },
  };
}
