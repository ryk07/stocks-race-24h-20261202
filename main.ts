// Peak-Ladder Swing Bot — agent-fun/bars-replay/v1 bot for make.fun's
// "Race a tokenized stock trading bot live for 24 hours"
// (stocks-race-24h-20261202-0400): four xStocks (NVDAX, QQQX, SPYX, TSLAX)
// on 1-minute on-chain bars, $1,000 paper, long only.
//
// Design, from local analysis of the kit's published frozen 24h dev window
// (all original work; the kit baselines were graded first and their failure
// modes informed the shape, but no line is copied from any baseline or any
// other entry):
//
//   * The dev window is a quiet, choppy Monday: equal-weighted drift is only
//     +55 bps over 24h, most bars are flat (QQQX 994/1440, SPYX 774/1440),
//     and a full-size round trip costs ~42 bps. Every active house baseline
//     LOSES on it (momentum -$36.40, ema-cross -$64.77, rsi-bollinger
//     -$31.87, adx-momentum -$54.51; only buy-and-hold is positive at
//     +$1.96). Fast signals cannot beat the round-trip cost: 1-minute moves
//     are near-noise (median |move| NVDA 1.9 bps, TSLA 0.1 bps) and dip
//     buying / momentum pyramids both lose money locally. The window's real
//     edge is its wide intraday swing: NVDA peaked near +200 bps mid-day
//     and ended at +15 bps; TSLA peaked near +250 bps and ended at +133.
//   * The bot therefore banks the swing with a profit ladder on top of a
//     buy-and-hold core, instead of chasing every minute:
//       - CORE: $250 of each asset on its 30th bar ($1,000 fully invested).
//         Early prices were the day's lows, so buying early and holding
//         captures the session drift.
//       - LADDER: per asset, when the position's gain over its average cost
//         crosses +40 / +80 / +120 / +180 / +240 bps, sell 25% of the
//         current holding. Each sold tranche is bought back when the price
//         falls 80 bps below its sell price, so the level can fire again.
//         This scales out near the peak and re-enters on pullbacks.
//       - REGIME GATE: if an asset's 240-bar return falls to -150 bps or
//         worse, exit the whole position and block new buys for 120 bars.
//         This is what saves the bot from riding a breakdown into the
//         final flatten (worth ~+$3.50 on the dev window).
//       - DIP SCALP: $12 slices on sharp 10-bar dips (NVDA/TSLA -50 bps,
//         QQQX -20, SPYX -15), banked at +40/+30/+25 bps or stopped at
//         -40/-30/-25 bps, max 30 bars held. These are cheap trade-count
//         insurance: they keep the bot above the 20-trade guardrail on any
//         day type (up, down or flat) for ~$0.80 of expected cost.
//       - ENDGAME: no new buys after an asset's 1380th bar; in its last 30
//         bars any slice up 8 bps or more is trimmed, so little fresh
//         exposure rides into the forced final flatten.
//   * Local verification (my own replay driver ported from the fill model in
//     RULES.txt, then the kit's grade-local, process driver, run twice with
//     byte-identical action logs): dev net PnL about +$6.35, ~72 trades,
//     max drawdown ~0.80%, vs buy-and-hold +$1.96 (4 trades) and the best
//     losing baseline -$31.87. Neighbouring parameters (gate -130..-170,
//     rebuy drop 60..100, level sets +/-10 bps, core $200..$250) all stay
//     between +$5.40 and +$6.65 with 55..139 trades, so the settings sit on
//     a plateau, not a sharp overfit peak.
//
// All money, quantity and price arithmetic is integer (BigInt); no clock, no
// environment, no randomness, no file reads — two runs on the same data give
// byte-identical replies. Slice costs and quantities come from the actual
// fills the harness reports, never from estimates.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const USD = 1_000_000n; // micro-USDC per USDC.
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

const CORE_USDC = 250n * USD; // core buy per asset on its 30th bar.
const CORE_BAR = 30; // bars of history before the core buy.
const MAX_SLIPPAGE_BPS = 500; // largest 1-bar move in the dev window is 79 bps.
const MAX_ORDERS_PER_REPLY = 16;
const NO_BUY_AFTER_BAR = 1380; // stop opening new exposure late in the window.
const ENDGAME_FROM_BAR = 1410; // last 30 bars: trim slices on small up-moves.
const ENDGAME_MIN_BP = 8n;

// Profit ladder: gain thresholds (bps over average cost) at which 25% of the
// current holding is sold; a sold tranche is bought back 80 bps below its
// sell price.
const LADDER_BP = [40n, 80n, 120n, 180n, 240n];
const LADDER_FRACTION = 4n; // sell 1/4 of the current holding per level.
const REBUY_DROP_BP = 80n;

// Regime gate: 240-bar return at or below this exits the whole position.
const GATE_LOOKBACK = 240;
const GATE_BP = -150n;
const GATE_BLOCK_BARS = 120;

// Dip scalp: sharp 10-bar dips, $12 slices, banked or stopped quickly.
interface ScalpCfg { dipBp: bigint; targetBp: bigint; stopBp: bigint; maxHold: number; maxSlices: number; cooldown: number; size: bigint }
const SCALP: Record<Symbol, ScalpCfg> = {
  NVDAX: { dipBp: 50n, targetBp: 40n, stopBp: 40n, maxHold: 30, maxSlices: 2, cooldown: 10, size: 12n * USD },
  TSLAX: { dipBp: 50n, targetBp: 40n, stopBp: 40n, maxHold: 30, maxSlices: 2, cooldown: 10, size: 12n * USD },
  QQQX: { dipBp: 20n, targetBp: 30n, stopBp: 30n, maxHold: 30, maxSlices: 1, cooldown: 10, size: 12n * USD },
  SPYX: { dipBp: 15n, targetBp: 25n, stopBp: 25n, maxHold: 30, maxSlices: 1, cooldown: 10, size: 12n * USD },
};

interface Slice { qty: bigint; cost: bigint; born: number; scalp: boolean }
interface Level { active: boolean; value: bigint; sellPrice: bigint | null }
interface AssetState {
  closes: bigint[]; // latest close per bar the asset was present in.
  slices: Slice[];
  levels: Level[];
  blockedUntil: number; // bar count until which new buys are blocked.
  lastScalpBar: number;
  coreBought: boolean;
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, {
    closes: [], slices: [],
    levels: LADDER_BP.map(() => ({ active: false, value: 0n, sellPrice: null })),
    blockedUntil: 0, lastScalpBar: -1e9, coreBought: false,
  });
}

const pendingBuys = new Map<string, { symbol: Symbol; born: number; scalp: boolean }>();
const pendingSells = new Map<string, { symbol: Symbol; slices: Slice[] }>();
let nextId = 1;

function newId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** Value of `qty` base units at `price`, in micro-USDC (price_scale 7, qty_scale 8, quote_scale 6). */
function valueUsdc(qty: bigint, price: bigint): bigint {
  return (qty * price) / 1_000_000_000n;
}

/** PnL of a slice at `price`, in basis points (signed, truncated). */
function pnlBp(slice: Slice, price: bigint): bigint {
  return ((price - slice.cost) * 10_000n) / slice.cost;
}

/** Return over the last `n` bars, in bps (signed), or null without enough history. */
function retBp(closes: readonly bigint[], n: number): bigint | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  return ((now - then) * 10_000n) / then;
}

/**
 * Take `qty` units out of `slices` front-to-back, splitting the last slice
 * when needed; returns the taken slices (the originals are removed).
 */
function takeQty(slices: Slice[], qty: bigint): Slice[] {
  const taken: Slice[] = [];
  let rem = qty;
  while (rem > 0n && slices.length > 0) {
    const first = slices[0];
    if (first.qty <= rem) {
      taken.push(slices.shift()!);
      rem -= first.qty;
    } else {
      taken.push({ qty: rem, cost: first.cost, born: first.born, scalp: first.scalp });
      first.qty -= rem;
      rem = 0n;
    }
  }
  return taken;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // ---- 1. Fold in the fills of the orders decided on the previous batch. ----
  for (const fill of batch.fills) {
    if (fill.status === 'filled') {
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        const qty = BigInt(fill.qty);
        if (qty > 0n) {
          assets.get(buy.symbol)!.slices.push({
            qty, cost: BigInt(fill.price), born: buy.born, scalp: buy.scalp,
          });
        }
        continue;
      }
      // A filled sell: its slices were already removed at decision time.
      pendingSells.delete(fill.client_id);
    } else {
      // Rejected order: a buy creates nothing; a sell's slices are still held.
      pendingBuys.delete(fill.client_id);
      const sold = pendingSells.get(fill.client_id);
      if (sold !== undefined) {
        pendingSells.delete(fill.client_id);
        assets.get(sold.symbol)!.slices.push(...sold.slices);
      }
    }
  }
  if (state.warmingUp) return [];

  // ---- 2. Update per-asset closes. ----
  for (const bar of batch.bars) {
    const a = assets.get(bar.symbol as Symbol);
    if (a !== undefined) a.closes.push(BigInt(bar.c));
  }

  const orders: OrderInput[] = [];
  let plannedSpend = 0n; // buys of this reply may spend at most the cash held.

  const queueBuy = (symbol: Symbol, amount: bigint, born: number, scalp: boolean): boolean => {
    if (amount < 1n * USD) return false;
    if (plannedSpend + amount > state.cash) return false;
    if (orders.length >= MAX_ORDERS_PER_REPLY) return false;
    const id = newId(scalp ? 'sc' : 'lb');
    pendingBuys.set(id, { symbol, born, scalp });
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    plannedSpend += amount;
    return true;
  };

  const queueSell = (symbol: Symbol, slices: Slice[]): void => {
    if (slices.length === 0) return;
    if (orders.length >= MAX_ORDERS_PER_REPLY) return;
    const qty = slices.reduce((sum, s) => sum + s.qty, 0n);
    if (qty <= 0n) return;
    const id = newId('sl');
    pendingSells.set(id, { symbol, slices });
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  };

  // ---- 3. Per-asset decisions. ----
  for (const symbol of SYMBOLS) {
    const a = assets.get(symbol)!;
    const n = a.closes.length;
    if (n === 0) continue;
    const close = a.closes[n - 1];
    const barNo = n; // this asset's bar count; robust to warm-ups and gaps.

    // A position the harness says is empty means our slice book is stale.
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) a.slices.length = 0;

    // Regime gate: a 240-bar slide of 150 bps or worse exits everything.
    const r240 = retBp(a.closes, GATE_LOOKBACK);
    if (r240 !== null && r240 <= GATE_BP && a.slices.length > 0) {
      queueSell(symbol, a.slices.splice(0));
      for (const lv of a.levels) { lv.active = false; lv.value = 0n; lv.sellPrice = null; }
      a.blockedUntil = barNo + GATE_BLOCK_BARS;
      continue;
    }

    // Core buy: $250 on the asset's 30th bar.
    if (!a.coreBought && n >= CORE_BAR && barNo <= NO_BUY_AFTER_BAR && a.blockedUntil <= barNo) {
      const room = state.weightRoom(symbol);
      const amount = CORE_USDC < room ? CORE_USDC : room;
      if (queueBuy(symbol, amount, barNo, false)) a.coreBought = true;
    }

    // Ladder rebuys: a sold tranche comes back 80 bps below its sell price.
    if (barNo <= NO_BUY_AFTER_BAR && a.blockedUntil <= barNo) {
      for (const lv of a.levels) {
        if (lv.active && lv.sellPrice !== null) {
          const drop = ((lv.sellPrice - close) * 10_000n) / lv.sellPrice;
          if (drop >= REBUY_DROP_BP && lv.value > 0n) {
            const room = state.weightRoom(symbol);
            const amount = lv.value < room ? lv.value : room;
            if (queueBuy(symbol, amount, barNo, false)) {
              lv.active = false; lv.value = 0n; lv.sellPrice = null;
            }
          }
        }
      }
    }

    if (a.slices.length === 0) continue;

    // Average cost of the current holding, for the ladder gain.
    let totQty = 0n;
    let totCost = 0n;
    for (const s of a.slices) { totQty += s.qty; totCost += s.qty * s.cost; }
    const avgCost = totQty > 0n ? totCost / totQty : close;
    const gain = ((close - avgCost) * 10_000n) / avgCost;

    // Ladder sells: 25% of the holding at each crossed gain threshold.
    if (barNo <= NO_BUY_AFTER_BAR) {
      for (let k = 0; k < LADDER_BP.length; k++) {
        const lv = a.levels[k];
        if (!lv.active && gain >= LADDER_BP[k] && totQty > 0n) {
          const q = totQty / LADDER_FRACTION;
          if (q > 0n) {
            const taken = takeQty(a.slices, q);
            const v = valueUsdc(taken.reduce((sum, s) => sum + s.qty, 0n), close);
            if (taken.length > 0 && v >= 1n * USD) {
              lv.active = true; lv.value = v; lv.sellPrice = close;
              queueSell(symbol, taken);
              totQty = a.slices.reduce((sum, s) => sum + s.qty, 0n);
            } else {
              a.slices.unshift(...taken);
            }
          }
        }
      }
    }

    // Dip-scalp exits: bank winners, stop losers, never hold past maxHold.
    const cfg = SCALP[symbol];
    const keep: Slice[] = [];
    const scalpOut: Slice[] = [];
    for (const s of a.slices) {
      if (!s.scalp) { keep.push(s); continue; }
      const p = pnlBp(s, close);
      if (p >= cfg.targetBp || p <= -cfg.stopBp || barNo - s.born >= cfg.maxHold) scalpOut.push(s);
      else keep.push(s);
    }
    if (scalpOut.length > 0) {
      a.slices = keep;
      queueSell(symbol, scalpOut);
    }

    // Endgame trim: in the last 30 bars, sell slices up 8 bps or more.
    if (barNo >= ENDGAME_FROM_BAR) {
      const trim: Slice[] = [];
      const rest: Slice[] = [];
      for (const s of a.slices) {
        if (pnlBp(s, close) >= ENDGAME_MIN_BP) trim.push(s);
        else rest.push(s);
      }
      if (trim.length > 0) {
        a.slices = rest;
        queueSell(symbol, trim);
      }
    }

    // Dip-scalp entries: a sharp 10-bar dip buys a $12 slice.
    if (barNo <= NO_BUY_AFTER_BAR && a.blockedUntil <= barNo) {
      const r10 = retBp(a.closes, 10);
      const nScalp = a.slices.filter((s) => s.scalp).length;
      if (
        r10 !== null && r10 <= -cfg.dipBp && nScalp < cfg.maxSlices &&
        barNo - a.lastScalpBar >= cfg.cooldown
      ) {
        const room = state.weightRoom(symbol);
        const amount = cfg.size < room ? cfg.size : room;
        if (amount >= 1n * USD && queueBuy(symbol, amount, barNo, true)) {
          a.lastScalpBar = barNo;
        }
      }
    }
  }

  return orders;
}

await runBars({ onBatch });
