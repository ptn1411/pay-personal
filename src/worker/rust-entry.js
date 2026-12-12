import RustWorker from '../../crates/pay-worker/build/worker/shim.mjs';
import { finishTelegramQrSessions } from './telegram-transport';
import { telegramRequest } from './telegram-api';

export { RealtimeHub } from '../../crates/pay-worker/build/worker/shim.mjs';

// Axum owns routing and admin authorization. Bind the shared command/PNG implementation
// to this request only, so scheduled, email and Durable Object entrypoints stay native.
export default class extends RustWorker {
  constructor(ctx, env) {
    super(ctx, {
      ...env,
      async runTelegram(input) {
        const request = JSON.parse(input);
        if (request.sweepQr) {
          await finishTelegramQrSessions(env.DB);
          return '[200,{}]';
        }
        return JSON.stringify(await telegramRequest(env, ctx, request));
      },
    });
  }
}
