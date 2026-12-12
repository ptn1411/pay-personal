import {
  decryptBackupPayload,
  encryptBackupPayload,
  isEncryptedBackupEnvelope,
} from '../shared/backup-crypto';
import {
  formatCreditCardReminderMessage,
  isWithinReminderWindow,
  selectDueReminderCards,
} from '../shared/credit-cards';
import { shouldRunPreciousCron } from '../shared/precious-assets';
import {
  advanceCreditCardInstallment,
  checkLoginRateLimit,
  clearLoginFailures,
  createCreditCardInstallment,
  deleteCreditCardInstallment,
  exportFullBackup,
  getSettings,
  importDebtsCsv,
  importTransactionsCsv,
  listCreditCardSummaries,
  recordLoginFailure,
  repayCreditCard,
  resetSelectedData,
  resolveRuntimeSecrets,
  restoreFullBackup,
  updateSettings,
} from './db';
import { parseTelegramChatIds, sendTelegramMessage } from './dispatcher';
import type { Env } from './env';
import {
  createCustomPreciousSource,
  createPreciousHolding,
  deletePreciousHolding,
  deletePreciousQuote,
  deletePreciousSource,
  getPreciousHoldingByTransactionId,
  importPreciousHoldingsCsv,
  listPreciousOverview,
  sendPreciousTelegramAlertIfDue,
  syncPreciousMarketPrices,
  testPreciousSource,
  updatePreciousHolding,
  updatePreciousSource,
  upsertManualPreciousQuote,
} from './precious';
import { s3GetBackupObject, s3ListBackupObjects, s3PutBackupObject } from './s3-backup';

export interface ExtraRoutesHelpers {
  json: (data: unknown, status?: number, extraHeaders?: Record<string, string>) => Response;
  readJsonBody: <T>(request: Request) => Promise<T>;
  isSameOriginMutation: (request: Request, origin: string) => boolean;
  getClientIp: (request: Request) => string;
  verifyAdminPasswordInput: (
    supplied: string,
    secrets: Awaited<ReturnType<typeof resolveRuntimeSecrets>>,
  ) => Promise<boolean>;
  generateRandomSecret: (prefix: string, bytes: number) => string;
}

export async function handleExtraAdminRoutes(
  request: Request,
  env: Env,
  url: URL,
  path: string,
  method: string,
  h: ExtraRoutesHelpers,
): Promise<Response | null> {
  const { json, readJsonBody, isSameOriginMutation, getClientIp, verifyAdminPasswordInput, generateRandomSecret } = h;

  // Precious Assets (Gold / Silver / FX)
  if (method === 'GET' && path === '/api/precious/overview') {
    return json({ data: await listPreciousOverview(env.DB, env) });
  }
  if (method === 'POST' && path === '/api/precious/telegram-test') {
    const res = await sendPreciousTelegramAlertIfDue(env.DB, env, Date.now(), true);
    if (!res.sent) {
      return json({ error: res.reason || 'Không gửi được tin nhắn Telegram' }, 400);
    }
    return json({ data: res });
  }
  if (method === 'POST' && path === '/api/precious/sync') {
    const syncRes = await syncPreciousMarketPrices(env.DB, env);
    const overview = await listPreciousOverview(env.DB, env);
    return json({ data: { ...overview, sync_result: syncRes } });
  }
  if (method === 'POST' && path === '/api/precious/quotes') {
    const body = await readJsonBody<{
      code?: string;
      asset_type: 'gold' | 'silver' | 'fx' | 'world';
      name: string;
      unit: string;
      buy_price: number;
      sell_price: number;
    }>(request);
    try {
      const saved = await upsertManualPreciousQuote(env.DB, body);
      return json({ data: saved }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi lưu giá thủ công' }, 400);
    }
  }
  if (method === 'DELETE' && path.startsWith('/api/precious/quotes/')) {
    const code = decodeURIComponent(path.slice('/api/precious/quotes/'.length));
    await deletePreciousQuote(env.DB, code);
    return json({ data: { ok: true } });
  }
  if (method === 'POST' && path === '/api/precious/holdings/import.csv') {
    const body = await readJsonBody<{ csv?: string }>(request);
    try {
      const result = await importPreciousHoldingsCsv(env.DB, String(body.csv || ''));
      return json({ data: result }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi nhập CSV Sổ Vàng & Bạc' }, 400);
    }
  }
  if (method === 'POST' && path === '/api/precious/holdings') {
    const body = await readJsonBody<{
      asset_type: 'gold' | 'silver' | 'fx';
      action?: 'buy' | 'sell';
      quote_code: string;
      brand_name: string;
      quantity: number;
      unit: string;
      unit_price: number;
      trade_date: string;
      note?: string | null;
      image_data_url?: string | null;
      is_hidden?: boolean;
    }>(request);
    try {
      const created = await createPreciousHolding(env.DB, body);
      return json({ data: created }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi lưu giao dịch tích lũy' }, 400);
    }
  }
  const holdingMatch = path.match(/^\/api\/precious\/holdings\/(\d+)$/);
  if (holdingMatch) {
    const holdingId = Number(holdingMatch[1]);
    if (method === 'PATCH') {
      const body = await readJsonBody<Record<string, unknown>>(request);
      try {
        const updated = await updatePreciousHolding(env.DB, holdingId, body);
        return json({ data: updated });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Lỗi cập nhật giao dịch' }, 400);
      }
    }
    if (method === 'DELETE') {
      await deletePreciousHolding(env.DB, holdingId);
      return json({ data: { ok: true } });
    }
  }
  if (method === 'POST' && path === '/api/precious/sources') {
    const body = await readJsonBody<{
      name: string;
      asset_type: 'gold' | 'silver' | 'fx' | 'world';
      url: string;
      config?: Record<string, unknown>;
    }>(request);
    try {
      const created = await createCustomPreciousSource(env.DB, body);
      return json({ data: created }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi thêm nguồn giá' }, 400);
    }
  }
  const sourceTestMatch = path.match(/^\/api\/precious\/sources\/(\d+)\/test$/);
  if (sourceTestMatch && method === 'POST') {
    const srcId = Number(sourceTestMatch[1]);
    try {
      const res = await testPreciousSource(env.DB, srcId);
      return json({ data: res });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Test nguồn thất bại' }, 400);
    }
  }
  const sourceMatch = path.match(/^\/api\/precious\/sources\/(\d+)$/);
  if (sourceMatch) {
    const srcId = Number(sourceMatch[1]);
    if (method === 'PATCH') {
      const body = await readJsonBody<Record<string, unknown>>(request);
      try {
        const updated = await updatePreciousSource(env.DB, srcId, body);
        return json({ data: updated });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Lỗi cập nhật nguồn' }, 400);
      }
    }
    if (method === 'DELETE') {
      try {
        await deletePreciousSource(env.DB, srcId);
        return json({ data: { ok: true } });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Không thể xóa nguồn' }, 400);
      }
    }
  }

  const txPreciousMatch = path.match(/^\/api\/transactions\/(\d+)\/precious$/);
  if (txPreciousMatch && method === 'GET') {
    const holding = await getPreciousHoldingByTransactionId(env.DB, Number(txPreciousMatch[1]));
    return json({ data: holding });
  }

  // CSV Import (Transactions & Debts)
  if (method === 'POST' && path === '/api/transactions/import.csv') {
    const body = await readJsonBody<{ csv?: string }>(request);
    try {
      const result = await importTransactionsCsv(env.DB, String(body.csv || ''));
      return json({ data: result }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi nhập CSV giao dịch' }, 400);
    }
  }
  if (method === 'POST' && path === '/api/debts/import.csv') {
    const body = await readJsonBody<{ csv?: string }>(request);
    try {
      const result = await importDebtsCsv(env.DB, String(body.csv || ''));
      return json({ data: result }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi nhập CSV sổ nợ' }, 400);
    }
  }

  // Credit Cards & Installments
  if (method === 'GET' && path === '/api/credit-cards') {
    return json({ data: await listCreditCardSummaries(env.DB) });
  }
  const ccRepayMatch = path.match(/^\/api\/credit-cards\/(\d+)\/repay$/);
  if (ccRepayMatch && method === 'POST') {
    const cardId = Number(ccRepayMatch[1]);
    const body = await readJsonBody<{
      amount?: number;
      from_account_id?: number | null;
      note?: string;
      paid_at?: string;
    }>(request);
    try {
      const out = await repayCreditCard(env.DB, {
        cardId,
        amount: Number(body.amount || 0),
        fromAccountId: body.from_account_id ? Number(body.from_account_id) : null,
        note: body.note,
        paidAt: body.paid_at,
      });
      return json({ data: out }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi thanh toán thẻ tín dụng' }, 400);
    }
  }
  const ccInstCreateMatch = path.match(/^\/api\/credit-cards\/(\d+)\/installments$/);
  if (ccInstCreateMatch && method === 'POST') {
    const cardId = Number(ccInstCreateMatch[1]);
    const body = await readJsonBody<{
      title?: string;
      total_amount?: number;
      total_months?: number;
      paid_months?: number;
      start_date?: string;
      note?: string;
    }>(request);
    try {
      const created = await createCreditCardInstallment(env.DB, {
        cardId,
        title: String(body.title || ''),
        totalAmount: Number(body.total_amount || 0),
        totalMonths: Number(body.total_months || 0),
        paidMonths: body.paid_months !== undefined ? Number(body.paid_months) : 0,
        startDate: body.start_date,
        note: body.note,
      });
      return json({ data: created }, 201);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi tạo kế hoạch trả góp' }, 400);
    }
  }
  const ccInstActionMatch = path.match(/^\/api\/credit-cards\/installments\/(\d+)(?:\/(advance))?$/);
  if (ccInstActionMatch && ccInstActionMatch[2] === 'advance' && method === 'POST') {
    const planId = Number(ccInstActionMatch[1]);
    const body = await readJsonBody<{ record_transaction?: boolean }>(request);
    try {
      const out = await advanceCreditCardInstallment(env.DB, planId, Boolean(body.record_transaction));
      return json({ data: out });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Lỗi cập nhật kỳ trả góp' }, 400);
    }
  }
  if (ccInstActionMatch && !ccInstActionMatch[2] && method === 'DELETE') {
    await deleteCreditCardInstallment(env.DB, Number(ccInstActionMatch[1]));
    return json({ ok: true });
  }

  // Full Backup / Encrypted S3 Backup / Selective Reset
  if (method === 'GET' && path === '/api/backup') {
    const includeSecrets = url.searchParams.get('include_secrets') !== '0';
    const backup = await exportFullBackup(env.DB, { includeSecrets });
    if (url.searchParams.get('download') === '1') {
      const dateStr = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
      return new Response(JSON.stringify(backup, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="pay-personal-backup-${dateStr}.json"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    return json({ data: backup });
  }
  if (method === 'GET' && path === '/api/backup/s3/list') {
    try {
      const settings = await getSettings(env.DB, env);
      const items = await s3ListBackupObjects({
        endpoint: settings.backup_s3_endpoint,
        region: settings.backup_s3_region,
        bucket: settings.backup_s3_bucket,
        prefix: settings.backup_s3_prefix,
        accessKeyId: settings.backup_s3_access_key,
        secretAccessKey: settings.backup_s3_secret_key,
      });
      return json({ data: items });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Không tải được danh sách sao lưu từ S3/R2' }, 400);
    }
  }
  if (method === 'POST' && path === '/api/backup/s3/upload') {
    if (!isSameOriginMutation(request, url.origin)) {
      return json({ error: 'Yêu cầu chéo nguồn bị từ chối' }, 403);
    }
    try {
      const body = await readJsonBody<{ include_secrets?: boolean; password?: string }>(request).catch(
        () => ({} as { include_secrets?: boolean; password?: string }),
      );
      const includeSecrets = body.include_secrets !== false;
      const password = typeof body.password === 'string' ? body.password.trim() : '';
      const settings = await getSettings(env.DB, env);
      const backup = await exportFullBackup(env.DB, { includeSecrets });
      const ts = new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const fileName = password ? `pay-personal-backup-${ts}.enc.json` : `pay-personal-backup-${ts}.json`;
      const payloadToStore = password ? await encryptBackupPayload(backup, password) : backup;
      const uploaded = await s3PutBackupObject(
        {
          endpoint: settings.backup_s3_endpoint,
          region: settings.backup_s3_region,
          bucket: settings.backup_s3_bucket,
          prefix: settings.backup_s3_prefix,
          accessKeyId: settings.backup_s3_access_key,
          secretAccessKey: settings.backup_s3_secret_key,
        },
        fileName,
        JSON.stringify(payloadToStore, null, 2),
      );
      return json({
        ok: true,
        data: {
          key: uploaded.key,
          size: uploaded.size,
          encrypted: Boolean(password),
          exported_at: backup.exported_at,
          counts: backup.counts,
        },
      });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Không thể tải bản sao lưu lên S3/R2' }, 400);
    }
  }
  if (method === 'POST' && path === '/api/backup/s3/restore') {
    if (!isSameOriginMutation(request, url.origin)) {
      return json({ error: 'Yêu cầu chéo nguồn bị từ chối' }, 403);
    }
    try {
      const body = await readJsonBody<{ key?: string; password?: string }>(request);
      const key = String(body.key || '').trim();
      const password = typeof body.password === 'string' ? body.password.trim() : '';
      if (!key) return json({ error: 'Thiếu key file sao lưu trên S3/R2' }, 400);
      const settings = await getSettings(env.DB, env);
      const rawJson = await s3GetBackupObject(
        {
          endpoint: settings.backup_s3_endpoint,
          region: settings.backup_s3_region,
          bucket: settings.backup_s3_bucket,
          prefix: settings.backup_s3_prefix,
          accessKeyId: settings.backup_s3_access_key,
          secretAccessKey: settings.backup_s3_secret_key,
        },
        key,
      );
      const parsed = JSON.parse(rawJson);
      const plainBackup = isEncryptedBackupEnvelope(parsed)
        ? await decryptBackupPayload(parsed, password)
        : parsed;
      const result = await restoreFullBackup(env.DB, plainBackup);
      return json({ ok: true, data: result });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Khôi phục dữ liệu từ S3/R2 thất bại' }, 400);
    }
  }
  if (method === 'POST' && path === '/api/restore') {
    if (!isSameOriginMutation(request, url.origin)) {
      return json({ error: 'Yêu cầu chéo nguồn bị từ chối' }, 403);
    }
    try {
      const body = await readJsonBody<{ backup?: unknown; password?: string }>(request);
      const raw = body && typeof body === 'object' && 'backup' in body ? body.backup : body;
      const password = typeof body?.password === 'string' ? body.password.trim() : '';
      const plainBackup = isEncryptedBackupEnvelope(raw)
        ? await decryptBackupPayload(raw, password)
        : raw;
      const result = await restoreFullBackup(env.DB, plainBackup);
      return json({ ok: true, data: result });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Khôi phục dữ liệu thất bại' }, 400);
    }
  }
  if (method === 'GET' && path === '/api/settings/reveal-ai-key') {
    const settings = await getSettings(env.DB, env);
    return json({
      ok: true,
      data: {
        ai_custom_api_key: settings.ai_custom_api_key || '',
        catalog_api_key: settings.catalog_api_key || '',
      },
    });
  }
  if (method === 'POST' && path === '/api/settings/reset-data') {
    const body = await readJsonBody<{
      scopes?: string[];
      reset_sequence?: boolean;
      password?: string;
    }>(request);
    const suppliedPassword = String(body?.password || '');
    if (!suppliedPassword) {
      return json({ error: 'Vui lòng nhập mật khẩu quản trị để xác nhận reset dữ liệu' }, 400);
    }
    const clientIp = getClientIp(request);
    const rateKey = `reset:${clientIp}`;
    const rateCheck = await checkLoginRateLimit(env.DB, rateKey);
    if (!rateCheck.allowed) {
      return json(
        { error: `Nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ${rateCheck.retryAfterSec} giây.` },
        429,
      );
    }
    const adminSecrets = await resolveRuntimeSecrets(env.DB, env);
    if (!(await verifyAdminPasswordInput(suppliedPassword, adminSecrets))) {
      await recordLoginFailure(env.DB, rateKey);
      return json({ error: 'Mật khẩu quản trị không chính xác' }, 403);
    }
    await clearLoginFailures(env.DB, rateKey);

    const scopes = Array.isArray(body?.scopes) ? body.scopes : [];
    try {
      const result = await resetSelectedData(env.DB, {
        scopes,
        resetSequence: body?.reset_sequence !== false,
      });
      return json({ ok: true, data: result });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Reset dữ liệu thất bại' }, 400);
    }
  }
  if (method === 'GET' && path === '/api/settings/reveal-telegram-webhook-secret') {
    const settings = await getSettings(env.DB, env);
    let secret = (settings.telegram_webhook_secret || '').trim();
    if (!secret) {
      secret = generateRandomSecret('tgwh_', 20).replace(/[^A-Za-z0-9_-]/g, '');
      await updateSettings(env.DB, { telegram_webhook_secret: secret }, env);
    }
    return json({
      ok: true,
      data: {
        telegram_webhook_secret: secret,
      },
    });
  }

  return null;
}

export async function sendCreditCardDueReminders(env: Env, now: Date): Promise<void> {
  const settings = await getSettings(env.DB, env);
  if (!settings.telegram_enabled || !settings.telegram_bot_token?.trim()) return;
  if (!isWithinReminderWindow(now, settings.credit_card_reminder_time, 5)) return;
  const chatIds = parseTelegramChatIds(settings.telegram_chat_id || '');
  if (chatIds.length === 0) return;

  const { cards } = await listCreditCardSummaries(env.DB, now);
  const candidates = selectDueReminderCards(cards);
  if (candidates.length === 0) return;

  const dueCards: typeof candidates = [];
  for (const item of candidates) {
    const tag = `${item.cycle_key}:${item.days_until_due}`;
    const row = await env.DB
      .prepare('SELECT last_due_notified_cycle FROM bank_accounts WHERE id = ?')
      .bind(item.card.id)
      .first<{ last_due_notified_cycle?: string | null }>();
    if (row?.last_due_notified_cycle !== tag) {
      dueCards.push(item);
    }
  }
  if (dueCards.length === 0) return;

  const msg = formatCreditCardReminderMessage(dueCards);
  if (!msg) return;

  try {
    await sendTelegramMessage(settings.telegram_bot_token, chatIds[0], msg);
    const stmts = dueCards.map((item) =>
      env.DB
        .prepare('UPDATE bank_accounts SET last_due_notified_cycle = ? WHERE id = ?')
        .bind(`${item.cycle_key}:${item.days_until_due}`, item.card.id),
    );
    await env.DB.batch(stmts);
  } catch (err) {
    console.warn('[pay-personal] Credit card reminder failed:', err);
  }
}

export async function runExtraScheduledTasks(env: Env, schedDate: Date): Promise<void> {
  await Promise.allSettled([
    sendCreditCardDueReminders(env, schedDate),
    (async () => {
      const s = await getSettings(env.DB, env);
      if (shouldRunPreciousCron(s.precious_cron_minutes, s.precious_last_sync_at, schedDate.getTime())) {
        await syncPreciousMarketPrices(env.DB, env);
      }
      await sendPreciousTelegramAlertIfDue(env.DB, env, schedDate.getTime(), false);
    })(),
  ]);
}
