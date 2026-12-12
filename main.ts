// Pump.fun Paper Sprint entrypoint. The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts and the wire shim is vendored beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
