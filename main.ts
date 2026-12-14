// Entrypoint for the pump.fun 6h paper replay (agent-fun/replay/v2).
// The hello message carries caps, fees and capital; each batch carries the
// slot's events, marks, fills and account; we answer with orders per batch.
// All trading logic lives in strategy.ts; this file only wires the protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
