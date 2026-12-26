// Synthetic local backtest for main.ts: spawns the bot, speaks
// bars-replay/v1 to it, fills orders at the next bar's open with the
// harness's 10 bps fee + 5 bps slippage, and compares against an equal-weight
// buy-and-hold of the same universe. Price paths are seeded and synthetic
// (no kit data), across up / down / chop / crash-recover regimes, so the
// numbers check behaviour and guardrails rather than promise a score.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SYMBOLS = [
  { symbol: 'FARTCOIN', price_scale: 10, qty_scale: 6, start: 0.9, beta: 1.7, vol: 0.020 },
  { symbol: 'JITOSOL', price_scale: 7, qty_scale: 9, start: 210, beta: 1.0, vol: 0.008 },
  { symbol: 'POPCAT', price_scale: 11, qty_scale: 9, start: 0.35, beta: 1.6, vol: 0.019 },
  { symbol: 'RAY', price_scale: 9, qty_scale: 6, start: 2.4, beta: 1.3, vol: 0.014 },
  { symbol: 'SOL', price_scale: 7, qty_scale: 9, start: 190, beta: 1.0, vol: 0.009 },
  { symbol: 'WETH', price_scale: 6, qty_scale: 8, start: 3400, beta: 0.8, vol: 0.007 },
  { symbol: 'WIF', price_scale: 10, qty_scale: 6, start: 1.1, beta: 1.6, vol: 0.019 },
];
const CAPITAL = 10_000;
const FEE = 0.001, SLIP = 0.0005, WEIGHT_CAP = 0.25, MIN_NOTIONAL = 1;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
function gauss(rand) {
  let u = 0, v = 0;
  while (!u) u = rand();
  while (!v) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// drift: per-bar market drift as a function of bar index
function makeBars(symbols, bars, drift, seed) {
  const rand = rng(seed);
  const price = new Map(symbols.map((s) => [s.symbol, s.start]));
  const path = [];
  for (let i = 0; i < bars; i++) {
    const market = drift(i) + gauss(rand) * 0.006;
    const row = {};
    for (const s of symbols) {
      const open = price.get(s.symbol);
      const ret = s.beta * market + gauss(rand) * s.vol;
      const close = open * Math.exp(ret);
      row[s.symbol] = { o: open, c: close, h: Math.max(open, close) * 1.004, l: Math.min(open, close) * 0.996 };
      price.set(s.symbol, close);
    }
    path.push(row);
  }
  return path;
}

async function runBot(symbols, path) {
  const child = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
  const rl = createInterface({ input: child.stdout });
  const replies = [];
  rl.on('line', (line) => replies.push(JSON.parse(line)));
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitReply = async (seq) => {
    for (let i = 0; i < 200 && !replies.some((r) => r.seq === seq); i++)
      await new Promise((r) => setTimeout(r, 5));
    const reply = replies.find((r) => r.seq === seq);
    if (!reply) throw new Error(`no reply for seq ${seq}`);
    return reply;
  };

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
    symbols: symbols.map((s) => ({ symbol: s.symbol, mint: 'x', price_scale: s.price_scale, qty_scale: s.qty_scale })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: String(CAPITAL * 1e6) },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: String(MIN_NOTIONAL * 1e6) },
    latency_bars: 1,
  });

  let cash = CAPITAL;
  const pos = new Map(); // symbol -> {qty, cost}
  let pending = [];
  let trades = 0, peak = CAPITAL, maxDD = 0;
  const equityAt = (row) => cash + [...pos].reduce((a, [s, p]) => a + p.qty * row[s].c, 0);

  for (let seq = 0; seq < path.length; seq++) {
    const row = path[seq];
    const fills = [];
    // Orders decided on the previous bar fill at this bar's open.
    for (const order of pending) {
      const info = symbols.find((s) => s.symbol === order.symbol);
      const open = row[order.symbol].o;
      let fill = { client_id: order.client_id, symbol: order.symbol, side: order.side, status: 'rejected', reason: 'max_slippage' };
      const prevClose = path[seq - 1][order.symbol].c;
      if (Math.abs(open / prevClose - 1) * 10_000 <= order.max_slippage_bps) {
        if (order.side === 'buy') {
          const spend = Number(BigInt(order.notional_quote_units)) / 1e6;
          const equity = equityAt(path[seq - 1]);
          const heldValue = (pos.get(order.symbol)?.qty ?? 0) * prevClose;
          if (spend <= cash && spend >= MIN_NOTIONAL && heldValue + spend <= WEIGHT_CAP * equity * 1.02) {
            const qty = (spend * (1 - FEE)) / (open * (1 + SLIP));
            const p = pos.get(order.symbol) ?? { qty: 0, cost: 0 };
            p.qty += qty; p.cost += spend; pos.set(order.symbol, p);
            cash -= spend; trades++;
            fill = { ...fill, status: 'filled', reason: null };
          } else fill.reason = spend > cash ? 'insufficient_cash' : 'max_weight';
        } else {
          const qty = Math.min(Number(BigInt(order.qty)) / 10 ** info.qty_scale, pos.get(order.symbol)?.qty ?? 0);
          if (qty > 0) {
            const p = pos.get(order.symbol);
            const proceeds = qty * open * (1 - SLIP) * (1 - FEE);
            p.cost *= 1 - qty / p.qty; p.qty -= qty;
            if (p.qty * 10 ** info.qty_scale < 1) pos.delete(order.symbol); // dust
            cash += proceeds; trades++;
            fill = { ...fill, status: 'filled', reason: null };
          } else fill.reason = 'insufficient_position';
        }
      }
      fills.push(fill);
    }
    pending = [];
    const equity = equityAt(row);
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, 1 - equity / peak);
    send({
      type: 'batch', seq, t: seq * 3_600_000,
      bars: symbols.map((s) => ({
        symbol: s.symbol, t: seq * 3_600_000,
        o: String(Math.round(row[s.symbol].o * 10 ** s.price_scale)),
        h: String(Math.round(row[s.symbol].h * 10 ** s.price_scale)),
        l: String(Math.round(row[s.symbol].l * 10 ** s.price_scale)),
        c: String(Math.round(row[s.symbol].c * 10 ** s.price_scale)),
        v: null, o_depth: ['1000000000000'], c_depth: ['1000000000000'],
      })),
      fills,
      account: {
        cash_quote_units: String(Math.round(cash * 1e6)),
        positions: [...pos].map(([symbol, p]) => ({
          symbol,
          qty: String(Math.round(p.qty * 10 ** symbols.find((s) => s.symbol === symbol).qty_scale)),
          cost_quote_units: String(Math.round(p.cost * 1e6)),
        })),
        equity_quote_units: String(Math.round(equity * 1e6)),
      },
    });
    const reply = await waitReply(seq);
    if (process.env.DEBUG_ORDERS && reply.orders.length)
      console.log(`  bar ${seq}:`, reply.orders.map((o) => `${o.side} ${o.symbol}`).join(', '));
    if (seq < path.length - 1) pending = reply.orders;
  }
  // Flatten at the last close, fee + slippage, like the harness.
  const last = path[path.length - 1];
  let finalEquity = cash;
  for (const [s, p] of pos) finalEquity += p.qty * last[s].c * (1 - SLIP) * (1 - FEE);
  send({ type: 'done', seq: path.length, reason: 'end_of_data',
    account: { cash_quote_units: String(Math.round(finalEquity * 1e6)), positions: [], equity_quote_units: String(Math.round(finalEquity * 1e6)) } });
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  return { pnl: finalEquity - CAPITAL, trades, maxDD };
}

function buyAndHold(symbols, path) {
  const slice = Math.min(CAPITAL / symbols.length, WEIGHT_CAP * CAPITAL);
  let cash = CAPITAL - slice * symbols.length;
  let value = cash;
  for (const s of symbols) {
    const qty = (slice * (1 - FEE)) / (path[1][s.symbol].o * (1 + SLIP));
    value += qty * path[path.length - 1][s.symbol].c * (1 - SLIP) * (1 - FEE);
  }
  return value - CAPITAL;
}

const SCENARIOS = [
  ['uptrend', () => 0.0022, 11],
  ['downtrend', () => -0.0022, 22],
  ['chop', (i) => 0.0018 * Math.sin(i / 7), 33],
  ['crash-recover', (i) => (i < 20 ? -0.006 : i < 48 ? 0.0035 : 0.0005), 44],
  ['melt-up-then-fade', (i) => (i < 36 ? 0.004 : -0.003), 55],
  ['flat', () => 0, 66],
];

let failures = 0;
for (const [name, drift, seed] of SCENARIOS) {
  // Five seeds per regime: one path is noise, the mean is behaviour.
  const runs = [];
  for (let k = 0; k < 5; k++) {
    const path = makeBars(SYMBOLS, 72, drift, seed + k * 1000);
    const bot = await runBot(SYMBOLS, path);
    runs.push({ ...bot, bh: buyAndHold(SYMBOLS, path) });
  }
  const mean = (f) => runs.reduce((a, r) => a + f(r), 0) / runs.length;
  const ok = runs.every((r) => r.trades >= 8 && r.maxDD <= 0.25);
  if (!ok) failures++;
  console.log(`${name.padEnd(18)} bot $${mean((r) => r.pnl).toFixed(2).padStart(9)}  buy&hold $${mean((r) => r.bh).toFixed(2).padStart(9)}  margin $${mean((r) => r.pnl - r.bh).toFixed(2).padStart(9)}  trades ${mean((r) => r.trades).toFixed(0)}  maxDD ${(Math.max(...runs.map((r) => r.maxDD)) * 100).toFixed(1)}%  ${ok ? 'guardrails ok' : 'GUARDRAIL FAIL'}`);
}
// Single-symbol universe (in case the template ever ships SOL alone).
{
  const sol = SYMBOLS.filter((s) => s.symbol === 'SOL');
  const path = makeBars(sol, 72, () => 0.0015, 77);
  const bot = await runBot(sol, path);
  const bh = buyAndHold(sol, path);
  console.log(`${'SOL-only up'.padEnd(18)} bot $${bot.pnl.toFixed(2).padStart(9)}  buy&hold $${bh.toFixed(2).padStart(9)}  margin $${(bot.pnl - bh).toFixed(2).padStart(9)}  trades ${bot.trades}  maxDD ${(bot.maxDD * 100).toFixed(1)}%`);
}
process.exit(failures ? 1 : 0);
