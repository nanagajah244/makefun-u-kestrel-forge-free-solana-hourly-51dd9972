# Washout Ladder — Solana Hourly Dip Buyer

[![Competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![Rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/nanagajah244/makefun-u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![Reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/nanagajah244/makefun-u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
on [make.fun](https://make.fun/r/71apvwr5): net PnL over 72 unseen forward
hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, starting
from 10,000 USDC of paper capital.

## Strategy

Cash is the default position. The bot only spends it on measured washouts:

- **Dip entries** — a close far below its 18-hour mean (z-score), after a
  sharp 6-hour drop below the slow EMA, or after a full-day washout (down at
  least 5% over 24 hours), provided the last hour is already turning up
  (bounce confirmation, so the bot does not catch falling knives) and basket
  breadth is not in a broad crash. Tranches are roughly 13–18% of equity,
  staged, capped per symbol and in total (at most ~60% deployed), with a long
  cooldown after every exit so the same symbol is not churned.
- **Calm core** — when breadth is genuinely positive and SOL's 12-hour trend
  agrees, a modest SOL/WETH position keeps a rising window from being
  watched entirely from cash, as long as it is not stretched.
- **Exits** — hard stop, half banked into a strong bounce, trailing exit when
  a bounce rolls over, mean-reversion exit back at the slow EMA, a slow-bleed
  cut, and a time stop that returns dead money to cash.
- **Guardrail insurance** — if the window passes with too few trades, small
  probes in the least-stretched symbol keep the trade count above the
  minimum; they obey the same stops.

Momentum rotation is deliberately avoided: on hourly meme-heavy symbols it
pays fees, slippage and pool impact to chase strength, then eats the
reversal. Deterministic by construction — no clock, no randomness, no
network — so two runs produce byte-identical orders.

## Layout

- `main.ts` — entrypoint speaking `agent-fun/bars-replay/v1`
- `strategy.ts` — the Washout Ladder strategy
- `vendor/makefun-bars.ts` — the competition SDK shim

Run with Node 22: `node main.ts` (reads bar batches on stdin, writes order
replies on stdout).

## License

MIT — see [LICENSE](LICENSE).
