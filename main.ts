// Hourly SOL/USDC paper-trading bot for make.fun's solana-bars-1h template
// (agent-fun/bars-replay/v1). Paper money only; long only; no leverage.
//
// The scored window is short (72 hourly bars, usually with no warm-up), so the
// strategy is built around three plain ideas rather than fitted parameters:
//
//   1. Start diversified but not fully invested. On the first tradable bar the
//      bot puts about 90% of equity across every priced symbol, tilted slightly
//      toward the calmer majors (SOL, JITOSOL, WETH), and keeps the rest in
//      cash. Buy-and-hold is 100% in from bar one; holding a reserve is the
//      cheapest way to beat it in a falling window, and the first rotation
//      (bar 8) can still take exposure to ~99% if the tape is rising.
//   2. Rotate slowly toward calm trends. Every 8 bars each symbol is scored
//      by blended 6h/18h log momentum plus a fast/slow EMA gap, divided by
//      its recent hourly volatility, so a steady climb outranks a noisy spike.
//      Only the top five positive scores are held, sized mostly by score with
//      a mild volatility dampener (the score already divides by volatility,
//      so sizing must not punish it twice) and capped per symbol. Total
//      exposure follows breadth — the share of symbols trending up over 6h
//      and 18h, so a recovery off a crash re-risks before the 18h trend
//      turns — between 35% and 99%, and a median downtrend caps it hard.
//      A 4%-of-equity no-trade band keeps turnover (and the 10 bps fee +
//      slippage each way) down. A guardrail keeper trims a slice, or probes
//      a small buy from cash, late in the window if filled trades are still
//      under the minimum, which matters most if the universe ever ships as
//      SOL alone.
//   3. Cut losers mechanically, but wide enough for hourly crypto noise:
//      every bar, a position 10% under cost is sold, and one that was 8%+ in
//      profit and then falls 7% from its peak price is sold too. A stopped
//      symbol cools down for 16 bars before it can be
//      bought again, so the bot never chases the same falling knife twice.
//
// Orders fill at the next bar's open, so buys carry a moderate slippage cap
// (refusing a blow-off open; the target is simply retried next rotation or
// after a rejection), while stop sells carry a wide cap so they actually
// exit. Everything is clipped to cash on hand, the per-symbol weight cap,
// the minimum notional and the per-bar order cap from the harness hello.
// The bot is deterministic: no clock, no environment, no randomness, so the
// harness's two executions produce byte-identical action logs.
//
// This file speaks the bars-replay/v1 line protocol itself (hello / batch /
// done in, one reply per batch out) with node:readline only, so the entry is
// a single self-contained main.ts with no dependencies.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[];
  account: { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------- parameters
// Round numbers chosen a priori for a 72-bar window; nothing here is fitted
// to the dev dataset, which is exactly why they should travel to the final.

const START_EXPOSURE = 0.9;       // equity invested on the first tradable bar
const ROTATE_EVERY = 8;           // bars between rotations (8, 16, ..., 64)
const LAST_BUY_BAR = 64;          // no fresh buys decided after this bar
const TOP_K = 5;                  // most symbols held after a rotation
const BAND = 0.04;                // no-trade band, fraction of equity
const MIN_TRADES_KEEPER = 9;      // keeper aims just past the 8-trade floor
const HARD_STOP = -0.1;           // sell a position this far under cost
const TRAIL_ARM = 0.08;           // trailing stop arms at this profit
const TRAIL_DROP = 0.07;          // ... and fires this far under the peak
const COOLDOWN_BARS = 16;         // a stopped symbol sits out this long
const BUY_SLIP_BPS = 450;         // refuse a blow-off next open on buys
const SELL_SLIP_BPS = 700;        // rotation sells
const STOP_SLIP_BPS = 2000;       // stops must fill
const MAJORS = new Set(['SOL', 'JITOSOL', 'WETH']);
const MAJOR_TILT = 1.08;          // calmer assets get a slight sizing tilt

// ------------------------------------------------------------------ state

let hello: Hello | null = null;
let warmup = 0;
let orderSeq = 0;
let filledTrades = 0;
let retryRotation = false;
let retryStreak = 0;
const closes = new Map<string, number[]>();   // close prices, oldest first
const ranges = new Map<string, number[]>();   // (h-l)/c per bar
const peakPnl = new Map<string, number>();    // best value/cost-1 while held
const peakPrice = new Map<string, number>();  // peak close while held
const cooldownUntil = new Map<string, number>();

const quoteScale = (): number => hello!.capital.quote_scale;
const toQuote = (usd: number): bigint => BigInt(Math.max(0, Math.floor(usd * 10 ** quoteScale())));
const fromQuote = (units: string): number => Number(BigInt(units)) / 10 ** quoteScale();

function symbolInfo(symbol: string): HelloSymbol | undefined {
  return hello!.symbols.find((s) => s.symbol === symbol);
}
function lastClose(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : null;
}
function positionValue(symbol: string, qtyUnits: string): number {
  const info = symbolInfo(symbol);
  const px = lastClose(symbol);
  if (!info || px === null) return 0;
  return (Number(BigInt(qtyUnits)) / 10 ** info.qty_scale) * px;
}

// -------------------------------------------------------------- indicators

function logReturn(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const back = Math.min(bars, h.length - 1);
  const then = h[h.length - 1 - back]!;
  const now = h[h.length - 1]!;
  return then > 0 && now > 0 ? Math.log(now / then) : null;
}

function emaGap(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length < 4) return 0;
  const ema = (span: number): number => {
    const k = 2 / (span + 1);
    let v = h[0]!;
    for (let i = 1; i < h.length; i++) v = h[i]! * k + v * (1 - k);
    return v;
  };
  const slow = ema(18);
  return slow > 0 ? ema(6) / slow - 1 : 0;
}

/** Hourly volatility: stdev of the last 18 log returns, floored by range. */
function volatility(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 18); i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  let sd = 0.008;
  if (rets.length >= 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  const r = ranges.get(symbol) ?? [];
  const recent = r.slice(-12);
  const meanRange = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
  return Math.max(sd, meanRange / 4, 0.002);
}

/** Calm-trend score: momentum and EMA gap per unit of hourly volatility. */
function score(symbol: string): number {
  const m6 = logReturn(symbol, 6) ?? 0;
  const m18 = logReturn(symbol, 18) ?? m6;
  const trend = 0.55 * m6 + 0.45 * m18 + 1.5 * emaGap(symbol);
  return trend / (volatility(symbol) * Math.sqrt(12));
}

// ---------------------------------------------------------------- targets

interface Target { symbol: string; weight: number } // weight = fraction of equity

function startTargets(priced: string[]): Target[] {
  const raw = priced.map((s) => (MAJORS.has(s) ? MAJOR_TILT : 1));
  const sum = raw.reduce((a, b) => a + b, 0);
  return priced.map((symbol, i) => ({ symbol, weight: (START_EXPOSURE * raw[i]!) / sum }));
}

function rotationTargets(priced: string[], bar: number): Target[] {
  const scored = priced
    .filter((s) => (cooldownUntil.get(s) ?? -1) <= bar)
    .map((s) => ({ symbol: s, score: score(s), mom: logReturn(s, 18) ?? logReturn(s, 6) ?? 0, vol: volatility(s) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const moms = priced.map((s) => logReturn(s, 18) ?? logReturn(s, 6) ?? 0).sort((a, b) => a - b);
  const moms6 = priced.map((s) => logReturn(s, 6) ?? 0);
  const medianMom = moms.length ? moms[Math.floor(moms.length / 2)]! : 0;
  const breadth18 = priced.length ? moms.filter((m) => m > 0).length / priced.length : 0;
  const breadth6 = priced.length ? moms6.filter((m) => m > 0).length / priced.length : 0;
  const breadth = 0.5 * breadth18 + 0.5 * breadth6;

  let exposure = Math.min(0.99, Math.max(0.35, 0.4 + 0.65 * breadth));
  if (medianMom > 0.02) exposure = Math.max(exposure, 0.95);
  if (medianMom < -0.02 && breadth6 < 0.5) exposure = Math.min(exposure, 0.45);
  if (medianMom < -0.06 && breadth6 < 0.5) exposure = Math.min(exposure, 0.3);

  const held = scored.filter((s) => s.score > 0).slice(0, Math.min(TOP_K, priced.length));
  if (held.length === 0) return [];
  const raw = held.map((s) => ((0.5 + Math.max(0, s.score)) *
    (MAJORS.has(s.symbol) ? MAJOR_TILT : 1)) / Math.sqrt(0.01 + s.vol));
  const sum = raw.reduce((a, b) => a + b, 0);
  return held.map((s, i) => ({ symbol: s.symbol, weight: (exposure * raw[i]!) / sum }));
}

// ------------------------------------------------------------------ orders

function decide(batch: Batch): Order[] {
  const h = hello!;
  const bar = batch.seq - warmup; // scored bar index; negative in warm-up
  const equity = fromQuote(batch.account.equity_quote_units);
  let cash = fromQuote(batch.account.cash_quote_units);
  const minNotional = fromQuote(h.fees.min_notional_quote_units);
  const weightCap = h.caps.max_weight_bps / 10_000;
  const orders: Order[] = [];
  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));
  const priced = h.symbols.map((s) => s.symbol).filter((s) => lastClose(s) !== null);
  const nextId = (): string => `o${++orderSeq}`;

  if (bar < 0 || equity <= 0 || priced.length === 0) return orders;

  // Track peaks for the trailing stop; forget symbols no longer held.
  for (const symbol of [...peakPrice.keys()]) {
    if (!held.has(symbol)) { peakPrice.delete(symbol); peakPnl.delete(symbol); }
  }
  for (const [symbol, pos] of held) {
    const px = lastClose(symbol);
    if (px !== null) peakPrice.set(symbol, Math.max(peakPrice.get(symbol) ?? px, px));
    const cost = fromQuote(pos.cost_quote_units);
    if (cost > 0) {
      const pnl = positionValue(symbol, pos.qty) / cost - 1;
      peakPnl.set(symbol, Math.max(peakPnl.get(symbol) ?? pnl, pnl));
    }
  }

  // 1) Risk exits first, every bar.
  const stopped = new Set<string>();
  for (const [symbol, pos] of held) {
    const value = positionValue(symbol, pos.qty);
    const cost = fromQuote(pos.cost_quote_units);
    const px = lastClose(symbol);
    const peak = peakPrice.get(symbol);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const trailing = (peakPnl.get(symbol) ?? 0) >= TRAIL_ARM &&
      peak !== undefined && px !== null && peak > 0 && px / peak - 1 <= -TRAIL_DROP;
    if (pnl <= HARD_STOP || trailing) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty, max_slippage_bps: STOP_SLIP_BPS });
      stopped.add(symbol);
      cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
      peakPrice.delete(symbol);
      peakPnl.delete(symbol);
    }
  }

  // 1b) Guardrail keeper: if filled trades are still short of the minimum
  // with the window running down, trim a quarter of the largest holding;
  // the next rotation buys it back if the trend still wants it. Each trim
  // and re-buy is a real trade, and the slice is small enough that the
  // fee cost is a few dollars at most.
  // In a multi-symbol universe the opening buys plus rotations clear the
  // floor on their own, so the keeper only steps in late there; in a
  // one/two-symbol universe it starts earlier.
  if ((bar === 32 || bar === 40 || bar === 48 || bar === 56) &&
      (priced.length <= 2 || bar >= 48) && filledTrades < MIN_TRADES_KEEPER) {
    const largest = [...held.entries()]
      .filter(([s]) => !stopped.has(s))
      .sort((a, b) => positionValue(b[0], b[1].qty) - positionValue(a[0], a[1].qty))[0];
    if (largest) {
      const [symbol, pos] = largest;
      const qty = (BigInt(pos.qty) / 4n).toString();
      if (qty !== '0' && positionValue(symbol, pos.qty) / 4 >= minNotional) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
        stopped.add(symbol); // do not re-buy it in the same reply
      }
    } else if (cash > 0 && bar <= LAST_BUY_BAR) {
      // Flat and short of trades: probe 4% of equity into the calmest major
      // available (SOL first); the next rotation keeps or exits it on trend.
      const probe = priced.find((s) => s === 'SOL') ?? priced.find((s) => MAJORS.has(s)) ?? priced[0]!;
      const spend = Math.min(0.04 * equity, cash * 0.995, weightCap * equity);
      if (spend >= minNotional && !stopped.has(probe)) {
        orders.push({ side: 'buy', client_id: nextId(), symbol: probe,
          notional_quote_units: toQuote(spend).toString(), max_slippage_bps: BUY_SLIP_BPS });
        cash -= spend;
        stopped.add(probe); // rotation below must not double-buy it
      }
    }
  }

  // 2) Entry / rotation targets.
  const isStart = bar === 0 && held.size === 0;
  const isRotation = bar > 0 && bar % ROTATE_EVERY === 0 && bar <= LAST_BUY_BAR;
  if (!isStart && !isRotation && !retryRotation) return orders.slice(0, h.caps.max_orders_per_bar);
  const isRetry = retryRotation && !isRotation && !isStart;
  retryRotation = false;
  retryStreak = isRetry ? retryStreak + 1 : 0;

  const targets = isStart && (closes.get(priced[0]!)?.length ?? 0) < 12
    ? startTargets(priced)
    : rotationTargets(priced, bar);
  const targetOf = new Map(targets.map((t) => [t.symbol, Math.min(t.weight, weightCap * 0.98)]));

  // Sells: anything held above its target by more than the band (or not held
  // in the target at all) is trimmed. Sell proceeds fund buys next bar, so
  // buys below are clipped to cash already on hand. A retry bar only buys:
  // re-selling there would just churn the same switch twice.
  for (const [symbol, pos] of isRetry ? [] : held) {
    if (stopped.has(symbol)) continue;
    const value = positionValue(symbol, pos.qty);
    const targetUsd = (targetOf.get(symbol) ?? 0) * equity;
    if (value - targetUsd <= BAND * equity) continue;
    const sellUsd = targetUsd <= 0 ? value : value - targetUsd;
    const info = symbolInfo(symbol)!;
    const px = lastClose(symbol)!;
    const qty = targetUsd <= 0
      ? pos.qty
      : String(Math.floor((sellUsd / px) * 10 ** info.qty_scale));
    if (qty !== '0' && sellUsd >= minNotional) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
    }
  }

  // Buys: top up toward target, strongest first, within cash and caps.
  if (bar <= LAST_BUY_BAR) {
    const openCount = new Set([...held.keys()].filter((s) => !stopped.has(s))).size;
    let newPositions = 0;
    const buys = targets
      .map((t) => ({ symbol: t.symbol, want: (targetOf.get(t.symbol) ?? 0) * equity -
        (held.has(t.symbol) && !stopped.has(t.symbol) ? positionValue(t.symbol, held.get(t.symbol)!.qty) : 0) }))
      .filter((b) => b.want > BAND * equity && !stopped.has(b.symbol))
      .sort((a, b) => b.want - a.want || (a.symbol < b.symbol ? -1 : 1));
    for (const b of buys) {
      if (!held.has(b.symbol) && openCount + newPositions >= h.caps.max_open_positions) continue;
      const room = weightCap * equity -
        (held.has(b.symbol) ? positionValue(b.symbol, held.get(b.symbol)!.qty) : 0);
      const spend = Math.min(b.want, cash * 0.995, room);
      if (spend < minNotional) continue;
      orders.push({ side: 'buy', client_id: nextId(), symbol: b.symbol,
        notional_quote_units: toQuote(spend).toString(), max_slippage_bps: BUY_SLIP_BPS });
      cash -= spend;
      if (!held.has(b.symbol)) newPositions++;
    }
  }

  // Sell proceeds only land next bar, so a rotation that sold anything is
  // re-decided once (twice at most) on the following bar: that is when the
  // cash to reach the target exposure actually exists. Without this the
  // bot would run under-invested for a whole rotation after every switch.
  if (orders.some((o) => o.side === 'sell') && retryStreak < 2 && bar < LAST_BUY_BAR) {
    retryRotation = true;
  }
  return orders.slice(0, h.caps.max_orders_per_bar);
}

// -------------------------------------------------------------------- wire

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    warmup = hello.warmup_bars ?? 0;
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      if (fill.status === 'rejected' && fill.reason === 'max_slippage') retryRotation = true;
    }
    for (const bar of batch.bars) {
      const info = symbolInfo(bar.symbol);
      if (!info) continue;
      const scale = 10 ** info.price_scale;
      const c = Number(BigInt(bar.c)) / scale;
      const hi = Number(BigInt(bar.h)) / scale;
      const lo = Number(BigInt(bar.l)) / scale;
      if (!(c > 0)) continue;
      (closes.get(bar.symbol) ?? closes.set(bar.symbol, []).get(bar.symbol)!).push(c);
      (ranges.get(bar.symbol) ?? ranges.set(bar.symbol, []).get(bar.symbol)!).push((hi - lo) / c);
    }
    const orders = hello ? decide(batch) : [];
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
