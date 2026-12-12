import { manualLedgerRequest } from './manual-ledger';
import { mailboxRequest } from './mailbox';
import { tagRequest } from './transaction-tags';
import { passkeyRequest } from './passkeys';
import { normalizeReportExcludeRules } from '../shared/report-exclude';
import RustWorker from '../../crates/pay-worker/build/worker/shim.mjs';
import { finishTelegramQrSessions } from './telegram-transport';
import { debtRequest, linkedDebt } from './debts';
import { telegramRequest } from './telegram-api';

export { RealtimeHub } from '../../crates/pay-worker/build/worker/shim.mjs';

// Axum owns routing and admin authorization. Bind the shared command/PNG implementation
// to this request only, so scheduled, email and Durable Object entrypoints stay native.
export default class extends RustWorker {
  constructor(ctx, env) {
    super(ctx, {
      ...env,
      async runPasskeys(input) {
        return JSON.stringify(await passkeyRequest(env.DB, JSON.parse(input)));
      },
      async normalizeReportRules(input) {
        return JSON.stringify([200, normalizeReportExcludeRules(JSON.parse(input))]);
      },
      async runManualLedger(input) {
        return JSON.stringify(await manualLedgerRequest(env.DB, JSON.parse(input)));
      },
      async runMailbox(input) {
        return JSON.stringify(await mailboxRequest(env, JSON.parse(input), p => ctx.waitUntil(p)));
      },
      async runTags(input) {
        return JSON.stringify(await tagRequest(env.DB, JSON.parse(input)));
      },
      async runDebts(input) {
        const request = JSON.parse(input);
        return JSON.stringify(request.transactionId
          ? [200, await linkedDebt(env.DB, request.transactionId)]
          : await debtRequest(env.DB, request));
      },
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
