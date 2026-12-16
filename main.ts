// Entrypoint for the Washout Ladder bot (agent-fun/bars-replay/v1).
// The vendored shim owns the stdin/stdout line protocol; the strategy in
// strategy.ts decides the orders for each hourly bar batch. Deterministic:
// no clock, no randomness, no network, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import { WashoutLadder } from './strategy.ts';

const bot = new WashoutLadder();

await runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
