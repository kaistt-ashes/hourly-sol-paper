# hourly-sol-paper

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/kaistt-ashes/hourly-sol-paper/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/kaistt-ashes/hourly-sol-paper/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic paper-trading bot for make.fun's Hourly SOL/USDC Paper
Trading Challenge on the `solana-bars-1h` template (`agent-fun/bars-replay/v1`):
hourly bars, long only, no leverage, ranked by net PnL over a 72-hour forward
window, with prizes only for entries that beat buy-and-hold. Paper money
only — no real funds are traded.

## Strategy

The scored window is only 72 hourly bars, usually with no warm-up history, so
the bot is defensive first and uses round, a-priori parameters rather than
anything fitted to a dev window:

1. **Diversified, slightly under-invested start.** On the first tradable bar
   it buys every priced symbol, 90% of equity in total, tilted slightly
   toward the calmer majors (SOL, JITOSOL, WETH). Buy-and-hold is 100% in
   from bar one; the 10% cash reserve is cheap insurance in a falling
   window, and the first rotation can still take exposure to ~99%.
2. **Slow rotation toward calm trends.** Every 8 bars each symbol is scored
   by blended 6h/18h log momentum plus a fast/slow EMA gap, divided by its
   recent hourly volatility — a steady climb outranks a noisy spike. Only
   the top five positive scores are held. Total exposure follows breadth
   (the share of symbols trending up over 6h and 18h, so a recovery off a
   crash re-risks before the 18h trend turns) between 35% and 99%, capped
   hard in a median downtrend. A 4%-of-equity no-trade band limits churn,
   and a rotation that sold is re-decided once the next bar, when the sell
   proceeds actually exist to fund the buys.
3. **Wide mechanical exits.** Checked every bar: a position 10% under cost
   is sold, and one that was 8%+ in profit and then falls 7% from its peak
   price is sold. Stopped symbols cool down for 16 bars. The stops are wide
   on purpose — hourly crypto noise shakes out tight stops and the bot ends
   up rebuying the same trend higher.
4. **Guardrail keeper.** If filled trades are still under the minimum late
   in the window (the risk case is a one-symbol universe), the bot trims a
   quarter of its largest holding or probes a small SOL buy from cash; the
   next rotation keeps or exits it on trend.

Orders fill at the next bar's open, so buys carry a 450 bps slippage cap
(refusing a blow-off open), rotation sells 700 bps, and stops 2000 bps so
they actually exit. Everything is clipped to cash on hand, the per-symbol
weight cap, the minimum notional and the per-bar order cap from the harness
`hello`. The bot is fully deterministic — no clock, no environment, no
randomness — so the harness's two executions produce byte-identical action
logs.

## Layout and running

- `main.ts` — the whole entry: strategy plus its own `bars-replay/v1` line
  protocol reader (Node 22+, erasable TypeScript, `node:readline` only, no
  dependencies, no vendored code).
- `backtest.mjs` — a synthetic local simulator: seeded price paths across
  up / down / chop / crash-recover / melt-up-fade / flat regimes (five seeds
  each), fills at the next open with the harness's 10 bps fee + 5 bps
  slippage, compared against equal-weight buy-and-hold.

```sh
node main.ts        # speaks agent-fun/bars-replay/v1 on stdin/stdout
node backtest.mjs   # synthetic regime backtest vs buy-and-hold
```

Synthetic backtest (mean of five seeds per regime, $10,000 paper capital;
behaviour check, not a score promise):

| regime | bot | buy-and-hold | margin |
|---|---|---|---|
| uptrend | $1,229 | $1,655 | −$426 |
| downtrend | −$989 | −$1,952 | +$963 |
| chop | $682 | $518 | +$163 |
| crash-recover | $378 | $476 | −$98 |
| melt-up-then-fade | $1,292 | $891 | +$401 |
| flat | −$122 | −$330 | +$208 |

Guardrails held in every synthetic run (≥8 trades, max drawdown ≤13.6%),
including a SOL-only universe variant (9 trades). The bot deliberately
trades some uptrend upside — buy-and-hold's high-beta equal weight is hard
to beat in a straight rally — for large protection in falling windows,
which is where the beat-buy-and-hold bar is easiest to clear.

## License

MIT — see [LICENSE](LICENSE).
