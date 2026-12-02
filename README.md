# Peak-Ladder Swing Bot — stocks-race-24h-20261202-0400

A long-only bot that trades four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX,
TSLAX) on 1-minute on-chain bars with $1,000 of paper money, for make.fun's
"Race a tokenized stock trading bot live for 24 hours" bounty.

## Strategy

The kit's dev window is a quiet, choppy Monday: equal-weighted drift is only
+55 bps over 24h, most bars are flat, and a full-size round trip costs
~42 bps. Every active house baseline loses on it (momentum −$36.40,
ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51; only
buy-and-hold is positive at +$1.96). Fast 1-minute signals cannot beat the
round-trip cost. The window's real edge is its wide intraday swing (NVDA
peaked near +200 bps mid-day and ended at +15 bps; TSLA peaked near +250 bps
and ended at +133 bps), so this bot banks the swing instead of chasing
minutes:

- **Core:** $250 of each asset on its 30th bar ($1,000 fully invested).
  Early prices were the day's lows, so buying early captures the session drift.
- **Profit ladder:** when a position's gain over its average cost crosses
  +40 / +80 / +120 / +180 / +240 bps, sell 25% of the holding. Each sold
  tranche is bought back when the price falls 80 bps below its sell price.
- **Regime gate:** if an asset's 240-bar return falls to −150 bps or worse,
  exit the whole position and block new buys for 120 bars.
- **Dip scalps:** $12 slices on sharp 10-bar dips (NVDA/TSLA −50 bps,
  QQQX −20, SPYX −15), banked at +40/+30/+25 bps or stopped at −40/−30/−25
  bps, max 30 bars held. Cheap trade-count insurance for the 20-trade
  guardrail on any day type.
- **Endgame:** no new buys after an asset's 1380th bar; in its last 30 bars
  any slice up 8 bps or more is trimmed.

## Local verification

Kit `grade-local`, process driver, run twice with byte-identical action logs:

- **Dev net PnL: +$6.414** (NVDAX +$3.61, TSLAX +$2.08, QQQX +$0.71,
  SPYX +$0.01), fees $2.55
- **60 trades** (guardrail: ≥ 20), **max drawdown 0.784%** (guardrail: ≤ 25%)
- Neighbouring parameters (gate −130..−170, rebuy drop 60..100, level sets
  ±10 bps, core $200..$250) all stay between +$5.40 and +$6.65, so the
  settings sit on a plateau, not a sharp overfit peak.

## Run

```
node main.ts
```

Node 22, standard library only (`vendor/makefun-bars.ts` is the kit's SDK
shim, copied byte-for-byte). Speaks `agent-fun/bars-replay/v1` on stdin/stdout.
All arithmetic is integer (BigInt); no clock, no environment, no randomness —
two runs on the same data give byte-identical replies.
