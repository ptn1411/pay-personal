import PostalMime from 'postal-mime';
import { buildStoredMailPayload } from '../shared/mail';
import type {
  AppSettings,
  InboundChannel,
  ParsedTransactionResult,
  TransactionRecord,
} from '../shared/types';
import { findBank } from '../shared/banks';
import { classifyWithWorkersAi, shouldInvokeAiFallback } from './ai-classifier';
import { sha256Hex } from './crypto';
import {
  ensureSchema,
  getSettings,
  getTransactionDetail,
  mapTransactionRow,
  reconcilePaymentLinkForTransaction,
} from './db';
import { dispatchWebhooksForTransaction } from './dispatcher';
import type { Env } from './env';
import { syncIngestedTransactionToFinance } from './finance-db';
import {
  extractForwardConfirmation,
  extractOrderId,
  htmlToCleanText,
  parseBankEmail,
  parseBankNotification,
  splitNotificationBatch,
} from './parser';
import { broadcastRealtimeTransaction } from './realtime';

async function maybeRefineWithAi(params: {
  env: Env;
  settings: AppSettings;
  sender: string;
  subject: string;
  text: string;
  parsed: ParsedTransactionResult;
}): Promise<ParsedTransactionResult> {
  const { env, settings, sender, subject, text, parsed } = params;
  if (!settings.ai_fallback_enabled || !env.AI) return parsed;
  if (!shouldInvokeAiFallback(parsed, subject, text)) return parsed;
  const { result } = await classifyWithWorkersAi({
    ai: env.AI,
    model: settings.ai_model,
    sender,
    subject,
    text,
    customPrefixes: settings.order_prefixes,
    fallback: parsed,
  });
  return result;
}

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const STORED_PAYLOAD_LIMIT = 16000;

async function saveInboundEmailSnapshot(
  db: D1Database,
  params: {
    externalEventId: string;
    status: string;
    sender: string | null;
    recipient: string | null;
    subject: string | null;
    preview: string;
    payload: string;
    errorMessage: string | null;
    nowIso: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO inbound_events (
        channel, external_event_id, status, sender, recipient, subject, preview, payload_json, error_message, received_at, processed_at
      ) VALUES ('email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel, external_event_id) DO UPDATE SET
        payload_json = CASE
          WHEN inbound_events.payload_json IS NULL OR inbound_events.payload_json = '' THEN excluded.payload_json
          ELSE inbound_events.payload_json
        END,
        preview = CASE
          WHEN inbound_events.preview IS NULL OR inbound_events.preview = '' THEN excluded.preview
          ELSE inbound_events.preview
        END`,
    )
    .bind(
      params.externalEventId,
      params.status,
      params.sender,
      params.recipient,
      params.subject,
      params.preview.slice(0, 400),
      params.payload,
      params.errorMessage,
      params.nowIso,
      params.nowIso,
    )
    .run();
}

export interface IngestOutcome {
  status: 'processed' | 'duplicate' | 'skipped' | 'forward_confirmation' | 'rejected_spoof';
  message: string;
  duplicate: boolean;
  event_id?: number;
  transaction?: TransactionRecord | null;
  parsed?: ParsedTransactionResult;
  batch_count?: number;
  processed_count?: number;
  duplicate_count?: number;
  results?: IngestOutcome[];
}

function inboundPreview(subject: string | null | undefined, detail: string): string {
  const body = detail.replace(/\s+/g, ' ').trim();
  const title = (subject || '').replace(/\s+/g, ' ').trim();
  if (!title) return body.slice(0, 400);
  if (!body) return title.slice(0, 400);
  if (body.toLowerCase().startsWith(title.toLowerCase())) return body.slice(0, 400);
  return `${title} — ${body}`.slice(0, 400);
}

function extractPureEmail(raw: string | null | undefined): string {
  if (!raw) return '';
  const m = raw.match(/<([^>]+)>/) || raw.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  return m ? (m[1] || m[0]).trim().toLowerCase() : raw.trim().toLowerCase();
}

async function commitParsedTransaction(params: {
  db: D1Database;
  env: Env;
  channel: InboundChannel;
  externalEventId: string;
  sender: string;
  recipient?: string | null;
  subject?: string | null;
  preview: string;
  rawData: string;
  parsed: ParsedTransactionResult;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<IngestOutcome> {
  const { db, env, channel, sender, recipient, subject, preview, rawData, parsed, waitUntil } = params;
  await ensureSchema(db);
  const settings = await getSettings(db, env);
  const nowIso = new Date().toISOString();

  let eventKey = params.externalEventId.trim();
  if (!eventKey) {
    const timeAnchor =
      parsed.transaction_date ||
      (parsed.balance_after !== null && parsed.balance_after !== undefined
        ? `bal:${parsed.balance_after}`
        : `min:${Math.floor(Date.now() / 60000)}`);
    const hash = await sha256Hex(
      `${channel}:${parsed.bank_code}:${parsed.account_number || ''}:${parsed.transaction_type}:${parsed.amount}:${parsed.order_id || ''}:${parsed.reference_code || ''}:${parsed.balance_after ?? ''}:${timeAnchor}`,
    );
    eventKey = `derived:${hash.slice(0, 32)}`;
  }

  // Layer 1 Idempotency check on (channel, external_event_id)
  const existingEvent = await db
    .prepare('SELECT id, status, transaction_id FROM inbound_events WHERE channel = ? AND external_event_id = ?')
    .bind(channel, eventKey)
    .first<{ id: number; status: string; transaction_id: number | null }>();

  if (existingEvent && existingEvent.status === 'processed' && existingEvent.transaction_id) {
    const existingTx = await getTransactionDetail(db, Number(existingEvent.transaction_id));
    return {
      status: 'duplicate',
      message: 'Sự kiện đã được xử lý trước đó (trùng idempotency key)',
      duplicate: true,
      event_id: Number(existingEvent.id),
      transaction: existingTx,
      parsed,
    };
  }

  let eventRowId = existingEvent?.id ? Number(existingEvent.id) : 0;
  if (!eventRowId) {
    const insEv = await db
      .prepare(
        `INSERT INTO inbound_events (
          channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at
        ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        channel,
        eventKey,
        sender || null,
        recipient || null,
        subject || null,
        preview.slice(0, 400),
        rawData.slice(0, STORED_PAYLOAD_LIMIT),
        nowIso,
      )
      .run();
    eventRowId = Number(insEv.meta.last_row_id);
  }

  if (!parsed.is_transaction || parsed.amount <= 0) {
    await db
      .prepare("UPDATE inbound_events SET status = 'skipped', error_message = ?, processed_at = ? WHERE id = ?")
      .bind('Không chứa biến động số dư hợp lệ (số tiền <= 0)', nowIso, eventRowId)
      .run();
    return {
      status: 'skipped',
      message: 'Bỏ qua: không phải biến động số dư tài chính',
      duplicate: false,
      event_id: eventRowId,
      parsed,
    };
  }

  // Layer 2 Dedupe: 10-minute window on (bank_code, transaction_type, amount, order_id) when order_id exists
  if (parsed.order_id) {
    const windowStartIso = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString();
    const dupRow = await db
      .prepare(
        'SELECT * FROM transactions WHERE bank_code = ? AND transaction_type = ? AND amount = ? AND order_id = ? AND created_at >= ? LIMIT 1',
      )
      .bind(parsed.bank_code, parsed.transaction_type, Math.round(parsed.amount), parsed.order_id, windowStartIso)
      .first<Record<string, unknown>>();

    if (dupRow) {
      const dupTx = mapTransactionRow(dupRow);
      await db
        .prepare(
          "UPDATE inbound_events SET status = 'duplicate', transaction_id = ?, error_message = ?, processed_at = ? WHERE id = ?",
        )
        .bind(dupTx.id, 'Trùng giao dịch trong cửa sổ 10 phút', nowIso, eventRowId)
        .run();
      return {
        status: 'duplicate',
        message: 'Giao dịch trùng lặp trong cửa sổ 10 phút',
        duplicate: true,
        event_id: eventRowId,
        transaction: dupTx,
        parsed,
      };
    }
  }

  const txDateIso = (() => {
    if (parsed.transaction_date) {
      const d = new Date(parsed.transaction_date);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return nowIso;
  })();

  const txInsert = await db
    .prepare(
      `INSERT INTO transactions (
        order_id, reference_code, amount, bank_code, bank_name, account_number,
        sender_name, transaction_type, transaction_date, description, balance_after,
        source, webhook_status, raw_data, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .bind(
      parsed.order_id,
      parsed.reference_code,
      Math.round(parsed.amount),
      parsed.bank_code,
      parsed.bank_name,
      parsed.account_number,
      parsed.sender_name,
      parsed.transaction_type,
      txDateIso,
      parsed.description,
      parsed.balance_after,
      channel,
      rawData.slice(0, STORED_PAYLOAD_LIMIT),
      nowIso,
    )
    .run();

  const txId = Number(txInsert.meta.last_row_id);
  await db
    .prepare("UPDATE inbound_events SET status = 'processed', transaction_id = ?, processed_at = ? WHERE id = ?")
    .bind(txId, nowIso, eventRowId)
    .run();

  const createdRow = await db.prepare('SELECT * FROM transactions WHERE id = ?').bind(txId).first<Record<string, unknown>>();
  const createdTx = createdRow ? mapTransactionRow(createdRow) : null;

  if (createdTx) {
    await reconcilePaymentLinkForTransaction(db, createdTx).catch((err) => {
      console.error('[pay-personal] Payment link reconcile error:', err);
    });
    await syncIngestedTransactionToFinance(db, env, createdTx).catch((err) => {
      console.error('[pay-personal] Pay Finance sync error:', err);
    });
    const allowLocal = env.ALLOW_LOCAL_WEBHOOKS === 'true';
    const dispatchPromise = dispatchWebhooksForTransaction(db, createdTx, settings, allowLocal);
    if (waitUntil) {
      waitUntil(dispatchPromise);
    } else {
      await dispatchPromise;
    }
  }

  const refreshedTx = await getTransactionDetail(db, txId);
  if (refreshedTx) {
    const rtPromise = broadcastRealtimeTransaction(env, refreshedTx, settings.staff_allowed_banks);
    if (waitUntil) {
      waitUntil(rtPromise);
    } else {
      await rtPromise;
    }
  }
  return {
    status: 'processed',
    message: 'Đã ghi nhận giao dịch và kích hoạt webhook',
    duplicate: false,
    event_id: eventRowId,
    transaction: refreshedTx,
    parsed,
  };
}

function extractEmailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at > 0 ? email.slice(at + 1).trim().toLowerCase() : '';
}

function domainMatches(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const c = candidate.toLowerCase().replace(/^\.+|\.+$/g, '');
  const e = expected.toLowerCase().replace(/^\.+|\.+$/g, '');
  return c === e || c.endsWith(`.${e}`);
}

function extractOutermostAuthResults(raw: string | undefined): string {
  if (!raw || !raw.trim()) return '';
  // Fetch Headers.get('authentication-results') joins multiple headers with ', '.
  // Only trust the outermost edge MTA header (first segment before any subsequent "<authserv-id>;").
  return raw.split(/,\s*(?=[a-z0-9._-]+\s*;)/i)[0].trim();
}

function isMimeSenderAligned(mimeDomain: string, envDomain: string, authHeader: string): boolean {
  if (!mimeDomain) return false;
  const auth = authHeader || '';

  // Reject explicit DMARC failure
  if (/\bdmarc=fail\b/i.test(auth)) return false;

  // 1. DMARC pass with matching header.from domain
  for (const m of auth.matchAll(/\bdmarc=pass\b[^;]*?\bheader\.from=([a-z0-9.-]+)/gi)) {
    if (domainMatches(m[1], mimeDomain)) return true;
  }

  // 2. DKIM pass with matching header.i (@domain) or header.d (domain)
  for (const m of auth.matchAll(/\bdkim=pass\b[^;]*?\bheader\.(?:i=[^;\s@]*@|i=@|d=)([a-z0-9.-]+)/gi)) {
    if (domainMatches(m[1], mimeDomain)) return true;
  }

  // 3. SPF pass when SMTP envelope domain aligns with MIME From domain
  if (/\bspf=pass\b/i.test(auth) && envDomain && domainMatches(envDomain, mimeDomain)) {
    return true;
  }

  return false;
}

export async function ingestRawMimeEmail(params: {
  db: D1Database;
  env: Env;
  rawBuffer: ArrayBuffer | Uint8Array;
  envelopeFrom?: string;
  envelopeTo?: string;
  trustedAuthResults?: string;
  isExternalSmtp?: boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<IngestOutcome> {
  const { db, env, rawBuffer, envelopeFrom, envelopeTo, trustedAuthResults, waitUntil } = params;
  await ensureSchema(db);
  const settings = await getSettings(db, env);

  const mime = await new PostalMime().parse(rawBuffer);
  const subject = mime.subject || '';
  const mimeFrom = extractPureEmail(mime.from?.address || '');
  const envFrom = extractPureEmail(envelopeFrom || '');
  const fromAddr = mimeFrom || envFrom;
  const toAddr =
    extractPureEmail(envelopeTo) ||
    (Array.isArray(mime.to) && mime.to[0]?.address ? extractPureEmail(mime.to[0].address) : '');

  const html = mime.html || '';
  const text = mime.text?.trim() ? mime.text : htmlToCleanText(html);

  const headers = mime.headers || [];
  const msgIdHeader = headers.find((h) => h.key.toLowerCase() === 'message-id')?.value || '';
  const mimeAuthHeader =
    headers.find((h) => h.key.toLowerCase() === 'authentication-results')?.value || '';
  const externalSmtp = Boolean(params.isExternalSmtp || envelopeFrom !== undefined);
  // For external SMTP deliveries via Cloudflare Email Routing (including MAIL FROM:<>),
  // ONLY trust the outermost edge-supplied Authentication-Results header — never fall back to MIME headers.
  const authHeader = externalSmtp
    ? extractOutermostAuthResults(trustedAuthResults)
    : typeof trustedAuthResults === 'string' && trustedAuthResults.trim()
      ? extractOutermostAuthResults(trustedAuthResults)
      : typeof mimeAuthHeader === 'string'
        ? extractOutermostAuthResults(mimeAuthHeader)
        : '';

  const nowIso = new Date().toISOString();
  const externalEventId =
    (typeof msgIdHeader === 'string' && msgIdHeader.trim()) ||
    `mime:${(await sha256Hex(`${fromAddr}:${subject}:${text.slice(0, 300)}`)).slice(0, 32)}`;

  // 1. Anti-spoofing & domain alignment verification
  const explicitFail =
    typeof authHeader === 'string' &&
    (/\bdmarc=fail\b/i.test(authHeader) ||
      (/dkim=fail/i.test(authHeader) && /spf=fail/i.test(authHeader)));

  const mimeDomain = extractEmailDomain(fromAddr);
  const envDomain = extractEmailDomain(envFrom);
  const unalignedExternalSmtp =
    externalSmtp &&
    (!authHeader || !fromAddr || !isMimeSenderAligned(mimeDomain, envDomain, authHeader));

  if (explicitFail || unalignedExternalSmtp) {
    const reason = explicitFail
      ? 'Xác thực email thất bại (SPF/DKIM/DMARC fail)'
      : `Tên miền người gửi (${fromAddr || 'rỗng'}) không khớp xác thực SPF/DKIM/DMARC`;
    const messageId = typeof msgIdHeader === 'string' ? msgIdHeader : null;
    await saveInboundEmailSnapshot(db, {
      externalEventId,
      status: 'rejected_spoof',
      sender: fromAddr || envFrom || null,
      recipient: toAddr || null,
      subject,
      preview: text.slice(0, 300),
      payload: buildStoredMailPayload({
        from: fromAddr || envFrom,
        to: toAddr,
        subject,
        text,
        messageId,
      }),
      errorMessage: reason,
      nowIso,
    });
    return {
      status: 'rejected_spoof',
      message: `Từ chối email giả mạo: ${reason}`,
      duplicate: false,
    };
  }

  // 2. Gmail / Email Forwarding confirmation detection
  const confirmation = extractForwardConfirmation(fromAddr, subject, text);
  if (confirmation.isConfirmation) {
    const payloadJson = buildStoredMailPayload({
      from: fromAddr,
      to: toAddr,
      subject,
      text,
      messageId: typeof msgIdHeader === 'string' ? msgIdHeader : null,
      extra: {
        confirmationCode: confirmation.confirmationCode,
        confirmationLink: confirmation.confirmationLink,
        requestedBy: confirmation.requestedBy,
        body: text.slice(0, 2000),
      },
    });
    const ins = await db
      .prepare(
        `INSERT INTO inbound_events (
          channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at, processed_at
        ) VALUES ('email', ?, 'forward_confirmation', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel, external_event_id) DO UPDATE SET payload_json = excluded.payload_json`,
      )
      .bind(
        externalEventId,
        fromAddr,
        toAddr,
        subject,
        `Mã xác nhận: ${confirmation.confirmationCode || 'Xem link trong chi tiết'}`,
        payloadJson,
        nowIso,
        nowIso,
      )
      .run();
    return {
      status: 'forward_confirmation',
      message: 'Đã lưu email xác nhận chuyển tiếp Gmail',
      duplicate: false,
      event_id: Number(ins.meta.last_row_id),
    };
  }

  // 3. Optional strict sender whitelist (rejects empty or non-whitelisted sender)
  if (
    settings.strict_email_whitelist &&
    (!fromAddr || !settings.allowed_email_senders.some((s) => s.toLowerCase() === fromAddr))
  ) {
    await saveInboundEmailSnapshot(db, {
      externalEventId,
      status: 'skipped',
      sender: fromAddr || null,
      recipient: toAddr || null,
      subject,
      preview: text.slice(0, 300),
      payload: buildStoredMailPayload({
        from: fromAddr,
        to: toAddr,
        subject,
        text,
        messageId: typeof msgIdHeader === 'string' ? msgIdHeader : null,
      }),
      errorMessage: 'Người gửi không nằm trong danh sách cho phép',
      nowIso,
    });
    return {
      status: 'skipped',
      message: `Người gửi ${fromAddr || '(rỗng)'} không nằm trong whitelist`,
      duplicate: false,
    };
  }

  // 4. Parse bank transaction (with optional Workers AI fallback for ambiguous/novel messages)
  const regexParsed = parseBankEmail({
    from: fromAddr,
    subject,
    text,
    html,
    customPrefixes: settings.order_prefixes,
  });
  const parsed = await maybeRefineWithAi({
    env,
    settings,
    sender: fromAddr,
    subject,
    text,
    parsed: regexParsed,
  });

  return commitParsedTransaction({
    db,
    env,
    channel: 'email',
    externalEventId,
    sender: fromAddr,
    recipient: toAddr,
    subject,
    preview: inboundPreview(subject, parsed.description || text.slice(0, 240)),
    rawData: buildStoredMailPayload({
      from: fromAddr,
      to: toAddr,
      subject,
      text,
      messageId: typeof msgIdHeader === 'string' ? msgIdHeader : null,
    }),
    parsed,
    waitUntil,
  });
}

export async function ingestJsonEmail(params: {
  db: D1Database;
  env: Env;
  body: {
    from?: string;
    to?: string;
    subject?: string;
    text?: string;
    html?: string;
    message_id?: string;
  };
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<IngestOutcome> {
  const { db, env, body, waitUntil } = params;
  await ensureSchema(db);
  const settings = await getSettings(db, env);
  const fromAddr = extractPureEmail(body.from || '');
  const toAddr = extractPureEmail(body.to || '');
  const subject = body.subject || '';
  const html = body.html || '';
  const text = body.text?.trim() ? body.text : htmlToCleanText(html);

  const confirmation = extractForwardConfirmation(fromAddr, subject, text);
  if (confirmation.isConfirmation) {
    const nowIso = new Date().toISOString();
    const key = body.message_id || `confirm:${(await sha256Hex(`${fromAddr}:${subject}:${text}`)).slice(0, 24)}`;
    const payloadJson = buildStoredMailPayload({
      from: fromAddr,
      to: toAddr,
      subject,
      text,
      messageId: body.message_id || null,
      extra: {
        confirmationCode: confirmation.confirmationCode,
        confirmationLink: confirmation.confirmationLink,
        requestedBy: confirmation.requestedBy,
        body: text.slice(0, 2000),
      },
    });
    const ins = await db
      .prepare(
        `INSERT INTO inbound_events (
          channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at, processed_at
        ) VALUES ('email', ?, 'forward_confirmation', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel, external_event_id) DO UPDATE SET payload_json = excluded.payload_json`,
      )
      .bind(key, fromAddr, toAddr, subject, `Mã xác nhận: ${confirmation.confirmationCode || ''}`, payloadJson, nowIso, nowIso)
      .run();
    return {
      status: 'forward_confirmation',
      message: 'Đã lưu email xác nhận chuyển tiếp',
      duplicate: false,
      event_id: Number(ins.meta.last_row_id),
    };
  }

  if (
    settings.strict_email_whitelist &&
    (!fromAddr || !settings.allowed_email_senders.some((s) => s.toLowerCase() === fromAddr))
  ) {
    const nowIso = new Date().toISOString();
    const key =
      body.message_id || `skip:${(await sha256Hex(`${fromAddr}:${subject}:${text.slice(0, 500)}`)).slice(0, 24)}`;
    await saveInboundEmailSnapshot(db, {
      externalEventId: key,
      status: 'skipped',
      sender: fromAddr || null,
      recipient: toAddr || null,
      subject,
      preview: text.slice(0, 300),
      payload: buildStoredMailPayload({
        from: fromAddr,
        to: toAddr,
        subject,
        text,
        messageId: body.message_id || null,
      }),
      errorMessage: 'Người gửi không nằm trong danh sách cho phép',
      nowIso,
    });
    return {
      status: 'skipped',
      message: `Người gửi ${fromAddr || '(rỗng)'} không nằm trong whitelist`,
      duplicate: false,
    };
  }

  const regexParsed = parseBankEmail({
    from: fromAddr,
    subject,
    text,
    html,
    customPrefixes: settings.order_prefixes,
  });
  const parsed = await maybeRefineWithAi({
    env,
    settings,
    sender: fromAddr,
    subject,
    text,
    parsed: regexParsed,
  });

  return commitParsedTransaction({
    db,
    env,
    channel: 'email',
    externalEventId: body.message_id || '',
    sender: fromAddr,
    recipient: toAddr,
    subject,
    preview: inboundPreview(subject, parsed.description || text.slice(0, 240)),
    rawData: buildStoredMailPayload({
      from: fromAddr,
      to: toAddr,
      subject,
      text,
      messageId: body.message_id || null,
    }),
    parsed,
    waitUntil,
  });
}

export function parseWebhookPayload(
  body: Record<string, unknown>,
  orderPrefixes: string[],
): {
  parsed: ParsedTransactionResult;
  eventKey: string;
  sender: string;
  recipient: string | null;
  subject: string | null;
  preview: string;
} {
  // Shape A: Nested transaction JSON format { event, transaction: {...}, email?: {...} }
  if (body.transaction && typeof body.transaction === 'object') {
    const t = body.transaction as Record<string, unknown>;
    const em = (body.email && typeof body.email === 'object' ? body.email : {}) as Record<string, unknown>;
    const rawBank = String(t.bank || 'OTHER');
    const bankInfo = findBank(rawBank);
    const rawNum = Number(t.amount || 0);
    const amount = Number.isFinite(rawNum) ? Math.abs(rawNum) : 0;
    const desc = t.description ? String(t.description) : '';
    const direction =
      String(t.direction || '').toUpperCase() === 'OUT' || rawNum < 0 ? 'debit' : 'credit';
    const orderId = extractOrderId(desc, orderPrefixes);
    const ownerAccRaw =
      direction === 'debit'
        ? t.sender_account || t.account_number || t.receiver_account
        : t.receiver_account || t.account_number;
    const rawBalance = t.balance_after !== null && t.balance_after !== undefined ? Number(t.balance_after) : null;

    const parsed: ParsedTransactionResult = {
      is_transaction: Boolean(t.is_transaction !== false && amount > 0),
      bank_code: bankInfo?.code || rawBank.toUpperCase(),
      bank_name: bankInfo?.shortName || rawBank,
      amount,
      transaction_type: direction,
      order_id: orderId,
      reference_code: t.transaction_id ? String(t.transaction_id) : null,
      account_number: ownerAccRaw ? String(ownerAccRaw).replace(/\s*[-–].*$/, '').trim() : null,
      sender_name: t.sender_name ? String(t.sender_name) : null,
      sender_account: t.sender_account ? String(t.sender_account) : null,
      sender_bank: t.sender_bank ? String(t.sender_bank) : null,
      transaction_date: t.transaction_time ? String(t.transaction_time) : null,
      balance_after: rawBalance !== null && Number.isFinite(rawBalance) ? rawBalance : null,
      description: desc || null,
      raw_fields: {},
    };

    const signChar = direction === 'debit' ? '-' : '+';
    return {
      parsed,
      eventKey: String(em.message_id || t.transaction_id || body.event_id || ''),
      sender: String(em.from || parsed.bank_name),
      recipient: em.to ? String(em.to) : null,
      subject: em.subject ? String(em.subject) : null,
      preview: desc || `${parsed.bank_code} ${signChar}${amount}`,
    };
  }

  // Shape B: SePay / Casso 12-field JSON { gateway, transferAmount, transferType: 'in' | 'out', content, code, accountNumber, referenceCode, ... }
  if (body.transferAmount !== undefined || body.gateway !== undefined) {
    const rawGateway = String(body.gateway || 'OTHER');
    const bankInfo = findBank(rawGateway);
    const rawAmt = Number(body.transferAmount || 0);
    const amount = Number.isFinite(rawAmt) ? Math.abs(rawAmt) : 0;
    const desc = String(body.content || body.description || '');
    const rawTransferType = String(body.transferType || '').toLowerCase();
    const transferType =
      rawTransferType === 'out' || rawTransferType === 'debit' || rawAmt < 0 ? 'debit' : 'credit';
    const explicitCode = body.code ? String(body.code).trim() : null;
    const orderId = explicitCode || extractOrderId(desc, orderPrefixes);
    const rawAcc = body.accumulated ? Number(body.accumulated) : null;

    const parsed: ParsedTransactionResult = {
      is_transaction: amount > 0,
      bank_code: bankInfo?.code || rawGateway.toUpperCase(),
      bank_name: bankInfo?.shortName || rawGateway,
      amount,
      transaction_type: transferType,
      order_id: orderId,
      reference_code: body.referenceCode ? String(body.referenceCode) : body.id ? String(body.id) : null,
      account_number: body.accountNumber ? String(body.accountNumber) : null,
      sender_name: null,
      sender_account: null,
      sender_bank: null,
      transaction_date: body.transactionDate ? String(body.transactionDate).replace(' ', 'T') + '+07:00' : null,
      balance_after: rawAcc !== null && Number.isFinite(rawAcc) ? rawAcc : null,
      description: desc || null,
      raw_fields: {},
    };

    const eventKey = body.id
      ? `sepay:${body.id}`
      : body.referenceCode
        ? `ref:${body.referenceCode}`
        : '';

    return {
      parsed,
      eventKey,
      sender: parsed.bank_name,
      recipient: null,
      subject: null,
      preview: desc || `${parsed.bank_code} ${transferType === 'debit' ? '-' : '+'}${amount}`,
    };
  }

  // Shape C: Direct structured JSON OR Notification/SMS/Shortcut text { sender/title/appName, message/text/body/content, amount?, bank?, ... }
  const freeText = String(
    body.message || body.text || body.body || body.content || body.description || '',
  );
  const titleHint = String(body.title || body.subject || '');
  const sender = String(
    body.sender ||
      body.appName ||
      body.app_name ||
      body.bank ||
      body.bank_code ||
      body.bank_name ||
      body.from ||
      titleHint ||
      'Webhook',
  );

  if (body.amount !== undefined && Number(body.amount) !== 0 && Number.isFinite(Number(body.amount))) {
    const bankInfo = findBank(String(body.bank_code || body.bank || body.bank_name || sender));
    const rawAmt = Number(body.amount);
    const amount = Math.abs(rawAmt);
    const rawDir = String(body.transaction_type || body.direction || body.type || '').toLowerCase();
    const txType =
      rawDir === 'debit' || rawDir === 'out' || rawAmt < 0 ? 'debit' : 'credit';
    const orderId =
      (body.order_id ? String(body.order_id).trim() : null) ||
      extractOrderId(freeText, orderPrefixes);
    const rawBal = body.balance_after !== undefined ? Number(body.balance_after) : null;

    const parsed: ParsedTransactionResult = {
      is_transaction: true,
      bank_code: bankInfo?.code || String(body.bank_code || body.bank || 'OTHER').toUpperCase(),
      bank_name: bankInfo?.shortName || String(body.bank_name || body.bank || sender),
      amount,
      transaction_type: txType,
      order_id: orderId,
      reference_code: body.reference_code
        ? String(body.reference_code)
        : body.transaction_id
          ? String(body.transaction_id)
          : null,
      account_number: body.account_number ? String(body.account_number) : null,
      sender_name: body.sender_name ? String(body.sender_name) : null,
      sender_account: null,
      sender_bank: null,
      transaction_date: body.occurred_at || body.transaction_date ? String(body.occurred_at || body.transaction_date) : null,
      balance_after: rawBal !== null && Number.isFinite(rawBal) ? rawBal : null,
      description: freeText || null,
      raw_fields: {},
    };

    return {
      parsed,
      eventKey: String(body.event_id || body.reference_code || body.transaction_id || ''),
      sender,
      recipient: null,
      subject: titleHint || null,
      preview: freeText || `${parsed.bank_code} ${txType === 'debit' ? '-' : '+'}${amount}`,
    };
  }

  const segments = splitNotificationBatch(freeText);
  const firstSegment = segments[0] ?? freeText;
  const parsed = parseBankNotification({
    sender,
    subject: titleHint,
    text: firstSegment,
    customPrefixes: orderPrefixes,
  });

  return {
    parsed,
    eventKey: String(body.event_id || ''),
    sender,
    recipient: null,
    subject: titleHint || null,
    preview: firstSegment.slice(0, 300),
  };
}

export async function ingestWebhookJson(params: {
  db: D1Database;
  env: Env;
  rawBody: string;
  body: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<IngestOutcome> {
  const { db, env, rawBody, body, waitUntil } = params;
  await ensureSchema(db);
  const settings = await getSettings(db, env);

  // Check if free-text notification payload contains multiple concatenated notifications (e.g. iPhone Notification Center batch)
  const isFreeTextNotification =
    !body.transaction &&
    body.transferAmount === undefined &&
    body.gateway === undefined &&
    body.amount === undefined;

  if (isFreeTextNotification) {
    const freeText = String(
      body.message || body.text || body.body || body.content || body.description || '',
    );
    const segments = splitNotificationBatch(freeText);
    if (segments.length > 1) {
      const titleHint = String(body.title || body.subject || '');
      const sender = String(
        body.sender ||
          body.appName ||
          body.app_name ||
          body.bank ||
          body.bank_code ||
          body.bank_name ||
          body.from ||
          titleHint ||
          'Webhook',
      );
      const baseEventId = body.event_id ? String(body.event_id).trim() : '';
      const outcomes: IngestOutcome[] = [];

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const segRegexParsed = parseBankNotification({
          sender,
          subject: titleHint,
          text: seg,
          customPrefixes: settings.order_prefixes,
        });
        const segParsed = await maybeRefineWithAi({
          env,
          settings,
          sender,
          subject: titleHint,
          text: seg,
          parsed: segRegexParsed,
        });
        const itemOutcome = await commitParsedTransaction({
          db,
          env,
          channel: 'webhook',
          externalEventId: baseEventId ? `${baseEventId}:${i}` : '',
          sender: segParsed.bank_code !== 'OTHER' ? segParsed.bank_name : sender,
          recipient: null,
          subject: titleHint || null,
          preview: seg.slice(0, 300),
          rawData: seg,
          parsed: segParsed,
          waitUntil,
        });
        outcomes.push(itemOutcome);
      }

      const processedCount = outcomes.filter((o) => o.status === 'processed').length;
      const duplicateCount = outcomes.filter((o) => o.status === 'duplicate').length;
      const primary =
        outcomes.find((o) => o.status === 'processed') ||
        outcomes.find((o) => o.status === 'duplicate') ||
        outcomes[0];

      return {
        status: processedCount > 0 ? 'processed' : duplicateCount > 0 ? 'duplicate' : 'skipped',
        message: `Đã xử lý cụm ${outcomes.length} thông báo (${processedCount} mới, ${duplicateCount} trùng lặp)`,
        duplicate: processedCount === 0 && duplicateCount > 0,
        event_id: primary?.event_id,
        transaction: primary?.transaction || null,
        parsed: primary?.parsed,
        batch_count: outcomes.length,
        processed_count: processedCount,
        duplicate_count: duplicateCount,
        results: outcomes,
      };
    }
  }

  const { parsed: initialParsed, eventKey, sender, recipient, subject, preview } = parseWebhookPayload(
    body,
    settings.order_prefixes,
  );
  const parsed = isFreeTextNotification
    ? await maybeRefineWithAi({
        env,
        settings,
        sender,
        subject: subject || '',
        text: String(body.message || body.text || body.body || body.content || body.description || ''),
        parsed: initialParsed,
      })
    : initialParsed;

  const singleOutcome = await commitParsedTransaction({
    db,
    env,
    channel: 'webhook',
    externalEventId: eventKey,
    sender,
    recipient,
    subject,
    preview,
    rawData: rawBody,
    parsed,
    waitUntil,
  });

  return {
    ...singleOutcome,
    batch_count: 1,
    processed_count: singleOutcome.status === 'processed' ? 1 : 0,
    duplicate_count: singleOutcome.status === 'duplicate' ? 1 : 0,
  };
}
