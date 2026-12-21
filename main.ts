// hourly-sol-1221 — deterministic paper-trading bot for the make.fun
// "Hourly SOL/USDC Paper Trading Challenge (Dec 21)" bounty.
//
// Protocol: agent-fun/bars-replay/v1, spoken directly on stdin/stdout
// (one JSON line in, one reply line out per batch). No clock, no env,
// no randomness, no network: the same bars always produce the same
// orders, byte for byte.
//
// Strategy, in one paragraph: the prize gate is beating an equal-weight
// buy-and-hold of the whole 7-asset universe over an unseen 72h window,
// so the bot starts close to that baseline (equal slices, a cash buffer
// kept back) and then earns its margin by rotation, not by heroics.
// Every 12 bars it scores each asset on volatility-normalised momentum
// over 6/12/24h, keeps only the strongest few names whose score is
// clearly positive, and scales total exposure by market breadth (how
// many assets are trending up at all): broad uptrend -> nearly fully
// invested across four names; narrow or falling tape -> mostly cash,
// which is exactly where buy-and-hold bleeds. Rebalances are two-step
// (sells one bar, buys the next) because sell proceeds cannot fund buys
// in the same reply, and a no-trade band keeps fee churn down.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- tuning
const START_GROSS = 0.84; // initial equal-weight exposure (rest = cash buffer)
const REBAL_EVERY = 12; // bars between rotation decisions
const FIRST_REBAL = 12; // bars of history before the first rotation
const HORIZONS: Array<[number, number]> = [
  [6, 0.5],
  [12, 0.3],
  [24, 0.2],
]; // [lookback hours, weight] for the momentum score
const SCORE_FLOOR = 0.1; // a pick must clear this vol-normalised score
const TOP_NARROW = 3; // picks in a narrow tape
const TOP_BROAD = 4; // picks when breadth is strong (fills the weight cap)
const BROAD_BREADTH = 5; // of 7 assets trending up = broad
const GROSS_MIN = 0.15; // exposure floor when breadth is zero
const GROSS_SPAN = 0.75; // extra exposure as breadth goes 0 -> 1
const GROSS_BROAD = 0.97; // exposure in a broad uptrend
const WEIGHT_CAP = 0.24; // per-asset target cap (harness cap is 0.25)
const SOFTMAX_TEMP = 0.7; // how hard sizing tilts toward the top score
const BAND = 0.04; // ignore target-vs-current gaps smaller than this
const SLIPPAGE_BPS = 1000; // bound vs latest close; model cost is ~15bps
const DD_BRAKE = 0.12; // equity drawdown that halves exposure (guardrail is 25%)

// ---------------------------------------------------------------- wire types
interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- state
let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrders = 16;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
const heldQty = new Map<string, bigint>();
const closes = new Map<string, number[]>(); // close history, plain numbers (ratios only)
let seq = -1;
let orderSeq = 0;
let filledTrades = 0;
let peakEquity = 0n;
let started = false;
let pendingBuys: Map<string, number> | null = null; // target weights awaiting the buy step

function nextId(): string {
  orderSeq += 1;
  return `hs${orderSeq}`;
}

function symbolInfo(symbol: string): HelloSymbol | undefined {
  return symbols.find((s) => s.symbol === symbol);
}

/** Latest close as a float; only ratios of closes are ever used. */
function lastClose(symbol: string): number | null {
  const h = closes.get(symbol);
  return h !== undefined && h.length > 0 ? h[h.length - 1]! : null;
}

/** Current weight of a position, from held qty valued at the latest close. */
function currentWeight(symbol: string): number {
  const qty = heldQty.get(symbol) ?? 0n;
  const info = symbolInfo(symbol);
  const h = closes.get(symbol);
  if (qty === 0n || info === undefined || h === undefined || h.length === 0 || equity === 0n) return 0;
  // value_quote = qty * close_raw * 10^quoteScale / 10^(qtyScale+priceScale);
  // close_raw is kept as a float, so fold the scales into one factor.
  const closeRaw = h[h.length - 1]!;
  const factor = 10 ** (quoteScale - info.qty_scale - info.price_scale);
  const value = Number(qty) * closeRaw * factor;
  return value / Number(equity);
}

/** Volatility-normalised momentum score; null until enough history exists. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 7) return null;
  const now = h[h.length - 1]!;
  let mom = 0;
  for (const [lookback, weight] of HORIZONS) {
    const idx = Math.max(0, h.length - 1 - lookback);
    const then = h[idx]!;
    if (then > 0) mom += weight * (now / then - 1);
  }
  // RMS hourly log-return over the last day as the volatility yardstick.
  let sq = 0;
  let n = 0;
  for (let i = Math.max(1, h.length - 24); i < h.length; i += 1) {
    const r = Math.log(h[i]! / h[i - 1]!);
    if (Number.isFinite(r)) {
      sq += r * r;
      n += 1;
    }
  }
  const vol = n > 0 ? Math.sqrt(sq / n) : 0;
  if (vol <= 0) return 0;
  return mom / (vol * Math.sqrt(12));
}

/** Target weights for this rotation, by breadth-scaled top-N momentum. */
function targetWeights(): Map<string, number> {
  const scored: Array<{ symbol: string; s: number }> = [];
  for (const { symbol } of symbols) {
    const s = score(symbol);
    if (s !== null && lastClose(symbol) !== null) scored.push({ symbol, s });
  }
  const targets = new Map<string, number>();
  for (const { symbol } of symbols) targets.set(symbol, 0);
  if (scored.length === 0) return targets;

  const breadth = scored.filter((x) => x.s > 0).length;
  const broad = breadth >= BROAD_BREADTH;
  const topN = broad ? TOP_BROAD : TOP_NARROW;
  let gross = broad ? GROSS_BROAD : GROSS_MIN + GROSS_SPAN * (breadth / scored.length);
  // Drawdown brake: deep in a hole, halve exposure rather than riding
  // momentum picks toward the 25% max-drawdown guardrail.
  if (peakEquity > 0n && equity < peakEquity) {
    const dd = 1 - Number(equity) / Number(peakEquity);
    if (dd > DD_BRAKE) gross *= 0.5;
  }

  const picks = [...scored]
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, topN)
    .filter((x) => x.s > SCORE_FLOOR);
  if (picks.length === 0) return targets; // nothing trending: sit in cash

  const weights = picks.map((x) => Math.exp(SOFTMAX_TEMP * x.s));
  const total = weights.reduce((a, b) => a + b, 0);
  picks.forEach((x, i) => {
    targets.set(x.symbol, Math.min(WEIGHT_CAP, (gross * weights[i]!) / total));
  });
  // Hand cap overflow to picks still under the cap, once.
  const placed = [...targets.values()].reduce((a, b) => a + b, 0);
  const overflow = gross - placed;
  if (overflow > 0.01) {
    const room = picks.filter((x) => targets.get(x.symbol)! < WEIGHT_CAP - 0.001);
    for (const x of room) {
      targets.set(x.symbol, Math.min(WEIGHT_CAP, targets.get(x.symbol)! + overflow / room.length));
    }
  }
  return targets;
}

/** Sell orders bringing every overweight position down to its target. */
function sellStep(targets: Map<string, number>): Order[] {
  const orders: Order[] = [];
  for (const { symbol } of symbols) {
    const qty = heldQty.get(symbol) ?? 0n;
    if (qty === 0n) continue;
    const cur = currentWeight(symbol);
    const tgt = targets.get(symbol) ?? 0;
    if (cur - tgt <= BAND) continue;
    // Sell the overweight fraction of the held quantity.
    const frac = Math.min(1, (cur - tgt) / cur);
    const sellQty = frac >= 0.999 ? qty : (qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
    if (sellQty > 0n) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Buy orders bringing every underweight pick up to its target, cash permitting. */
function buyStep(targets: Map<string, number>): Order[] {
  const orders: Order[] = [];
  let budget = (cash * 995n) / 1000n; // keep a sliver back for fees/rounding
  const wanted: Array<{ symbol: string; gap: number }> = [];
  for (const { symbol } of symbols) {
    const gap = (targets.get(symbol) ?? 0) - currentWeight(symbol);
    if (gap > BAND && lastClose(symbol) !== null) wanted.push({ symbol, gap });
  }
  wanted.sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, gap } of wanted) {
    if (budget <= 0n || orders.length >= maxOrders) break;
    let spend = BigInt(Math.floor(gap * Number(equity)));
    if (spend > budget) spend = budget;
    if (spend < minNotional) continue;
    orders.push({
      side: 'buy',
      client_id: nextId(),
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    budget -= spend;
  }
  return orders;
}

function decide(): Order[] {
  const tradingSeq = seq - warmupBars;
  if (tradingSeq < 0) return []; // warm-up: orders would be rejected

  // Opening book: equal slices of everything priced, cash buffer kept.
  if (!started) {
    const priced = symbols.filter((s) => lastClose(s.symbol) !== null);
    if (priced.length === 0) return [];
    started = true;
    const targets = new Map<string, number>();
    for (const { symbol } of symbols) targets.set(symbol, 0);
    for (const s of priced) targets.set(s.symbol, START_GROSS / priced.length);
    return buyStep(targets);
  }

  // Second half of a rotation: yesterday's sells have settled into cash.
  if (pendingBuys !== null) {
    const targets = pendingBuys;
    pendingBuys = null;
    return buyStep(targets);
  }

  // Guardrail insurance: at least 8 filled trades are required to rank
  // with the qualifying entries. Rotations normally clear that many
  // times over, but in a dead-flat tape the band could suppress every
  // order — so late in the window, force one small honest rotation
  // (trim the largest holding, top up the strongest scorer) if short.
  if (tradingSeq >= 54 && filledTrades < 8 && pendingBuys === null) {
    const held = symbols
      .map((s) => ({ symbol: s.symbol, w: currentWeight(s.symbol), qty: heldQty.get(s.symbol) ?? 0n }))
      .filter((x) => x.qty > 0n && x.w > 0.02)
      .sort((a, b) => b.w - a.w || (a.symbol < b.symbol ? -1 : 1));
    const strongest = symbols
      .map((s) => ({ symbol: s.symbol, s: score(s.symbol) ?? -Infinity }))
      .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1))[0];
    if (held.length > 0 && strongest !== undefined) {
      const trim = held[0]!;
      const targets = new Map<string, number>();
      for (const { symbol } of symbols) targets.set(symbol, currentWeight(symbol));
      targets.set(trim.symbol, Math.max(0, trim.w - 0.03));
      targets.set(strongest.symbol, Math.min(WEIGHT_CAP, (targets.get(strongest.symbol) ?? 0) + 0.03));
      pendingBuys = targets;
      const sells = sellStep(targets);
      if (sells.length > 0) return sells;
      pendingBuys = null;
    }
  }

  // Rotation decision: sells now, buys next bar.
  if (tradingSeq >= FIRST_REBAL && tradingSeq % REBAL_EVERY === 0) {
    const targets = targetWeights();
    const sells = sellStep(targets);
    pendingBuys = targets;
    if (sells.length > 0) return sells;
    // Nothing to sell: buys can go out on this very bar.
    pendingBuys = null;
    return buyStep(targets);
  }
  return [];
}

// ---------------------------------------------------------------- line loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    const capital = msg.capital as { quote_scale: number };
    quoteScale = capital.quote_scale;
    const fees = msg.fees as { min_notional_quote_units: string };
    minNotional = BigInt(fees.min_notional_quote_units);
    const caps = msg.caps as { max_orders_per_bar: number };
    maxOrders = caps.max_orders_per_bar;
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    seq = msg.seq as number;
    for (const bar of msg.bars as Bar[]) {
      const h = closes.get(bar.symbol);
      if (h !== undefined) h.push(Number(BigInt(bar.c)));
    }
    for (const fill of msg.fills as Fill[]) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    const account = msg.account as Account;
    cash = BigInt(account.cash_quote_units);
    equity = BigInt(account.equity_quote_units);
    if (equity > peakEquity) peakEquity = equity;
    heldQty.clear();
    for (const p of account.positions) heldQty.set(p.symbol, BigInt(p.qty));
    const orders = decide().slice(0, maxOrders);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
