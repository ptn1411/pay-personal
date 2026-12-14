import { creditCardsRequest } from './credit-cards-db';
import { preciousRequest } from './precious';
import { parseShortcutForm } from './shortcut-form';
import { staffAdminRequest, staffRequest } from './staff-accounts';
import { allowRequest, manageData, readLock } from './data-management';
import { readPreferences, writePreferences } from './preferences';
import { enabled } from '../shared/preferences';
import { importStatement } from './statement';
import { closeoutRequest } from './closeout';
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
  async fetch(request) {
    try {
      if (!(await allowRequest(this.env.DB, new URL(request.url).hostname))) {
        return Response.json({ error: 'Tên miền chưa được phép.' }, { status: 403 });
      }
    } catch {
      return Response.json({ error: 'Chưa đọc được cấu hình tên miền.' }, { status: 503 });
    }
    return super.fetch(request);
  }

  constructor(ctx, env) {
    super(ctx, {
      ...env,
      async readShortcutForm(input) {
        const { raw, contentType } = JSON.parse(input);
        const form = await parseShortcutForm(raw, contentType);
        return JSON.stringify([form ? 200 : 400, form]);
      },
      async readUiPreferences() {
        return JSON.stringify([200, await readPreferences(env.DB)]);
      },
      async runDataManagement(input) {
        const { path, method, host, raw } = JSON.parse(input);
        try {
          const body = JSON.parse(raw);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return JSON.stringify([400, { error: 'Dữ liệu không hợp lệ.' }]);
          }
          if (path === '/api/credit-cards' || path === '/api/precious') {
            const cards = path === '/api/credit-cards';
            try {
              if (!enabled(await readPreferences(env.DB), cards ? 'creditcards' : 'precious')) {
                return JSON.stringify([403, { error: 'Tính năng chưa bật trong Cài đặt.' }]);
              }
              const result = cards
                ? await creditCardsRequest(env.DB, method, body)
                : await preciousRequest(env.DB, { method, body });
              return JSON.stringify(result);
            } catch {
              return JSON.stringify([500, { error: 'Không đọc hoặc ghi được sổ.' }]);
            }
          }
          if (path === '/api/preferences') {
            const prefs = method === 'GET' ? await readPreferences(env.DB) : await writePreferences(env.DB, body);
            return JSON.stringify(prefs ? [200, prefs] : [409, { error: 'Cấu hình đã thay đổi. Tải lại trước khi lưu.' }]);
          }
          if (path === '/api/transactions/import') {
            return JSON.stringify([200, await importStatement(env.DB, body)]);
          }
          if (method === 'GET' && path === '/api/data/domains') {
            return JSON.stringify([200, await readLock(env.DB)]);
          }
          return JSON.stringify([200, await manageData(env, host, path.slice('/api/data/'.length), body)]);
        } catch (err) {
          return JSON.stringify([400, { error: err instanceof Error ? err.message : 'Thao tác thất bại.' }]);
        }
      },
      async runStaffAdmin(input) {
        return JSON.stringify(await staffAdminRequest(env.DB, JSON.parse(input)));
      },
      async runNamedStaff(input) {
        const [status, data, cookie] = await staffRequest(env.DB, JSON.parse(input));
        return JSON.stringify([status, { data, cookie }]);
      },
      async runPasskeys(input) {
        return JSON.stringify(await passkeyRequest(env.DB, JSON.parse(input)));
      },
      async normalizeReportRules(input) {
        return JSON.stringify([200, normalizeReportExcludeRules(JSON.parse(input))]);
      },
      async runCloseout(input) {
        return JSON.stringify(await closeoutRequest(env.DB, JSON.parse(input)));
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
        if (!enabled(await readPreferences(env.DB), 'debts')) {
          return JSON.stringify([403, { error: 'Sổ vay nợ đang tắt.' }]);
        }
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
