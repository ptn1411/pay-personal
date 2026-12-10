import { findBank } from '../shared/banks';
import type { AiGeneratedRuleOutcome, AppSettings, ParsedTransactionResult, ParserAiStatus } from '../shared/types';
import {
  buildAiRuleGeneratorPrompt,
  parseAiGeneratedParserPayload,
  runUniversalParserEngine,
} from '../shared/universal-parser';
import { parseTelegramChatIds, sendTelegramMessage } from './dispatcher';
import { callOpenAiCompatibleChat, extractOpenAiTextAndJson } from './openai-compat';
import { extractOrderId, isExplicitNonTransactionNotice, parseNumericVnd } from './parser';

export type AiClassifierProviderUsed =
  | 'openai_compatible'
  | 'workers_ai'
  | 'workers_ai_fallback'
  | 'none';

export const DEFAULT_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8';

export const RECOMMENDED_WORKERS_AI_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fp8',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/google/gemma-3-12b-it',
] as const;

export function buildParserAiStatus(env: { AI?: unknown }, settings: AppSettings): ParserAiStatus {
  return {
    ai_bound: Boolean(env.AI),
    ai_runtime_available: isAiRuntimeAvailable(env, settings),
    ai_fallback_enabled: settings.ai_fallback_enabled,
    ai_provider: settings.ai_provider,
    ai_model: settings.ai_model,
    ai_custom_text_model: settings.ai_custom_text_model,
    ai_workers_fallback: settings.ai_workers_fallback,
  };
}

const AI_FALLBACK_ALERT_COOLDOWN_MS = 60_000;
let lastAiFallbackAlertAt = 0;

function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function notifyAiFallbackTelegram(params: {
  settings?: AppSettings;
  model: string;
  errorMsg: string;
  fellBackToWorkersAi: boolean;
  fallbackModel?: string;
  contextLabel: string;
  waitUntil?: (promise: Promise<unknown>) => void;
}): void {
  const s = params.settings;
  if (!s || !s.telegram_enabled || s.ai_fallback_telegram_notify !== true) return;
  const token = (s.telegram_bot_token || '').trim();
  const chatIds = parseTelegramChatIds(s.telegram_chat_id || '');
  if (!token || chatIds.length === 0) return;

  const now = Date.now();
  if (now - lastAiFallbackAlertAt < AI_FALLBACK_ALERT_COOLDOWN_MS) return;
  lastAiFallbackAlertAt = now;

  const safeErr = escapeTelegramHtml(
    (s.ai_custom_api_key ? params.errorMsg.split(s.ai_custom_api_key).join('[REDACTED]') : params.errorMsg).slice(0, 300),
  );
  const safeModel = escapeTelegramHtml(params.model || 'custom');
  const statusLine = params.fellBackToWorkersAi
    ? `✅ Đã tự động fallback sang <b>Workers AI</b> (<code>${escapeTelegramHtml(params.fallbackModel || s.ai_model || '@cf/meta/llama-3.2-3b-instruct')}</code>)`
    : '❌ Không thể fallback sang Workers AI (đang tắt hoặc chưa cấu hình binding AI)';

  const html = [
    `⚠️ <b>Cảnh báo AI cần fallback (${escapeTelegramHtml(params.contextLabel)})</b>`,
    `• <b>AI chính</b>: <code>${safeModel}</code>`,
    `• <b>Lỗi</b>: <code>${safeErr}</code>`,
    `• <b>Xử lý</b>: ${statusLine}`,
  ].join('\n');

  const task = sendTelegramMessage(token, chatIds[0], html).catch((err) => {
    console.warn('[pay-personal] Failed to send AI fallback Telegram alert:', err);
  });

  if (params.waitUntil) {
    params.waitUntil(task);
  }
}

const AI_TIMEOUT_MS = 4500;

const COMPLETED_TX_VERB_AMOUNT_RE =
  /(?:(?:vừa|vua|đã|da)\s+nhận(?:\s+được|\s+duoc)?|nhận\s+tiền\s+thành\s+công|nhan\s+tien\s+thanh\s+cong|thanh\s+toán\s+thành\s+công|thanh\s+toan\s+thanh\s+cong|chuyển\s+tiền\s+thành\s+công|chuyen\s+tien\s+thanh\s+cong|giao\s+dịch\s+thành\s+công|giao\s+dich\s+thanh\s+cong)\s*:?\s*[+-]?\s*[0-9]/i;

interface AiClassifierPayload {
  is_transaction?: unknown;
  transaction_type?: unknown;
  amount?: unknown;
  bank_name?: unknown;
  bank_code?: unknown;
  account_number?: unknown;
  order_id?: unknown;
  reference_code?: unknown;
  sender_name?: unknown;
  description?: unknown;
  reason?: unknown;
}

export function shouldInvokeAiFallback(
  regexResult: ParsedTransactionResult,
  subject: string,
  text: string,
): boolean {
  const cleanText = (text || '').trim();
  if (!cleanText) return false;
  if (isExplicitNonTransactionNotice(subject, cleanText)) return false;

  // High-confidence regex match requires structural anchors (balance snapshot, +/- sign, or known bank with account/ref/completed verb+amount)
  const hasStructuralAnchor =
    regexResult.balance_after !== null ||
    /[+-]\s*[0-9]/.test(cleanText) ||
    (regexResult.bank_code !== 'OTHER' &&
      (regexResult.account_number !== null ||
        regexResult.reference_code !== null ||
        COMPLETED_TX_VERB_AMOUNT_RE.test(cleanText)));

  if (regexResult.is_transaction && hasStructuralAnchor) {
    return false;
  }

  // Ambiguous positive match (unknown bank, unsigned amount, no balance snapshot) -> verify with AI
  if (regexResult.is_transaction) {
    return true;
  }

  // Regex rejected, but text contains currency/payment/bank cues -> let AI extract transaction details
  const hasMoneyOrPaymentCue =
    /\d[\d.,]*\s*(?:k|tr|triệu|trieu|đ|₫|d|vnd|vnđ)(?![A-Za-z0-9_])/i.test(cleanText) ||
    /\b(?:vnd|vnđ)\s*\d/i.test(cleanText) ||
    /[+-]\s*\d{1,3}(?:[.,]\d{3})+/.test(cleanText) ||
    /(?:nhận|nhan|chuyển|chuyen|thanh toán|thanh toan|nạp|nap|rút|rut|tiền|tien|số dư|so du|biến động|bien dong|sao kê|sao ke|thu hộ|thu ho|giao dịch|giao dich|tài khoản|tai khoan|\btk\s*\d|\bck\b|momo|zalopay|vnpay|vietcombank|vcb|techcombank|tcb|mbbank|\bmb\b|acb|bidv|vietinbank|tpbank|vpbank|sacombank|\bvib\b|hdbank|\bmsb\b|\bocb\b|seabank|cake|timo|balance|credit|debit|transfer|payment|received|credited|debited)/i.test(
      cleanText,
    );
  return hasMoneyOrPaymentCue;
}

export function isAiRuntimeAvailable(
  env: { AI?: unknown },
  settings?: Pick<AppSettings, 'ai_provider' | 'ai_custom_base_url' | 'ai_custom_text_model'>,
): boolean {
  const hasCustom =
    settings?.ai_provider === 'openai_compatible' &&
    Boolean(settings.ai_custom_base_url?.trim()) &&
    Boolean(settings.ai_custom_text_model?.trim());
  return hasCustom || Boolean(env.AI);
}

function parseAiAmount(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const shorthand = trimmed.match(/^([+-]?\d+(?:[.,]\d+)?)\s*(k|nghin|ngàn|tr|trieu|triệu)$/i);
  if (shorthand) {
    const num = Number(shorthand[1].replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0) return 0;
    const unit = shorthand[2].toLowerCase();
    const mult = unit.startsWith('tr') ? 1_000_000 : 1_000;
    return Math.round(num * mult);
  }
  return parseNumericVnd(trimmed).amount;
}

function applyClassifiedPayload(params: {
  data: AiClassifierPayload;
  sender: string;
  text: string;
  customPrefixes?: string[];
  fallback: ParsedTransactionResult;
}): { result: ParsedTransactionResult; usedAi: boolean; aiReason?: string } {
  const { data } = params;
  const aiReason = typeof data.reason === 'string' ? data.reason.slice(0, 180) : undefined;
  if (!data.is_transaction) {
    return {
      usedAi: true,
      aiReason,
      result: {
        ...params.fallback,
        is_transaction: false,
        amount: 0,
        order_id: null,
      },
    };
  }

  const numericAmt = parseAiAmount(data.amount);
  if (!Number.isFinite(numericAmt) || numericAmt <= 0) {
    return {
      usedAi: true,
      aiReason,
      result: { ...params.fallback, is_transaction: false, amount: 0 },
    };
  }

  const direction = data.transaction_type === 'debit' ? 'debit' : 'credit';
  const bankHint =
    (typeof data.bank_code === 'string' && data.bank_code.trim()) ||
    (typeof data.bank_name === 'string' && data.bank_name.trim()) ||
    params.fallback.bank_code;
  const bank = findBank(bankHint);
  const desc =
    (typeof data.description === 'string' && data.description.trim()) ||
    params.fallback.description ||
    params.text.replace(/\s+/g, ' ').trim().slice(0, 240);
  const rawOrderId = typeof data.order_id === 'string' && data.order_id.trim() ? data.order_id.trim() : null;
  const resolvedOrderId = extractOrderId(desc || params.text, params.customPrefixes, rawOrderId);

  return {
    usedAi: true,
    aiReason,
    result: {
      ...params.fallback,
      is_transaction: true,
      amount: numericAmt,
      transaction_type: direction,
      bank_code:
        bank?.code ||
        (typeof data.bank_code === 'string' && data.bank_code.trim().toUpperCase()) ||
        params.fallback.bank_code,
      bank_name:
        bank?.shortName ||
        (typeof data.bank_name === 'string' && data.bank_name.trim()) ||
        params.fallback.bank_name,
      account_number:
        (typeof data.account_number === 'string' && data.account_number.trim()) ||
        params.fallback.account_number,
      sender_name:
        (typeof data.sender_name === 'string' && data.sender_name.trim()) || params.fallback.sender_name,
      reference_code:
        (typeof data.reference_code === 'string' && data.reference_code.trim()) ||
        params.fallback.reference_code,
      order_id: resolvedOrderId,
      description: desc,
    },
  };
}

export function buildAiClassifierPrompts(params: {
  sender: string;
  subject?: string;
  text: string;
}): { system: string; user: string } {
  const system = [
    'You are a strict Vietnamese banking & e-wallet notification classifier (including iOS/iPhone Lock Screen & Shortcuts push notifications, SMS, and Email).',
    'Decide whether a notification represents an ACTUAL COMPLETED balance change (money received or money spent/transferred).',
    'Return ONLY a JSON object with keys:',
    '{"is_transaction":boolean,"transaction_type":"credit"|"debit","amount":number,"bank_code":string|null,"bank_name":string|null,"account_number":string|null,"order_id":string|null,"reference_code":string|null,"sender_name":string|null,"description":string|null,"reason":string}',
    'Rules:',
    '- Mark is_transaction=false for bill-due reminders (hóa đơn đến kỳ, chưa thanh toán, chạm để thanh toán), payment requests (yêu cầu chuyển tiền), promos/cashback/card ads (tặng quà, hoàn X% tối đa ...đ/tháng, hoàn tiền lên đến, ưu đãi, xài/mở thẻ Visa Debit nhận ưu đãi, khám phá ngay), OTP, or failed/cancelled transactions.',
    '- Only mark is_transaction=true when money actually entered ("credit") or left ("debit") an account/wallet.',
    '- Extract VietQR/Napas reference codes (e.g. FT..., SO GD, Ma tham chieu, Ref) into "reference_code" and merchant order codes (e.g. DH1024, ORD..., PAY...) into "order_id".',
    '- "amount" must be a positive integer in VND (no dots/commas).',
  ].join('\n');

  const user = [
    `Sender: ${params.sender || 'Unknown'}`,
    params.subject ? `Subject: ${params.subject}` : null,
    `Message: ${params.text.slice(0, 1400)}`,
  ]
    .filter(Boolean)
    .join('\n');

  return { system, user };
}

function formatRawAiOutput(raw: unknown, apiKey?: string, maxLen = 2000): string {
  let out: string;
  if (typeof raw === 'string') {
    out = raw;
  } else {
    try {
      out = JSON.stringify(raw, null, 2);
    } catch {
      out = String(raw ?? '');
    }
  }
  const cleanKey = (apiKey || '').trim();
  if (cleanKey.length >= 6) {
    out = out.split(cleanKey).join('***');
  }
  return out.slice(0, maxLen);
}

export async function classifyWithWorkersAi(params: {
  waitUntil?: (promise: Promise<unknown>) => void;
  ai?: Ai;
  model?: string;
  settings?: AppSettings;
  allowLocal?: boolean;
  sender: string;
  subject: string;
  text: string;
  customPrefixes?: string[];
  fallback: ParsedTransactionResult;
}): Promise<{
  result: ParsedTransactionResult;
  usedAi: boolean;
  aiReason?: string;
  aiError?: string;
  providerUsed: AiClassifierProviderUsed;
  modelUsed: string;
  endpointUsed?: string;
  promptUsed: { system: string; user: string };
  rawOutput?: string;
  latencyMs: number;
}> {
  const t0 = Date.now();
  const selectedModel = params.model?.trim() || DEFAULT_AI_MODEL;
  const promptUsed = buildAiClassifierPrompts({
    sender: params.sender,
    subject: params.subject,
    text: params.text,
  });

  let customErrorMsg: string | undefined;
  const customSettings = params.settings;
  const canUseCustomOpenAi =
    customSettings?.ai_provider === 'openai_compatible' &&
    Boolean(customSettings.ai_custom_base_url?.trim()) &&
    Boolean(customSettings.ai_custom_text_model?.trim());

  if (canUseCustomOpenAi && customSettings) {
    const customModel = customSettings.ai_custom_text_model.trim();
    try {
      const chatRes = await callOpenAiCompatibleChat({
        baseUrl: customSettings.ai_custom_base_url,
        apiKey: customSettings.ai_custom_api_key,
        model: customModel,
        messages: [
          { role: 'system', content: promptUsed.system },
          { role: 'user', content: promptUsed.user },
        ],
        maxTokens: 300,
        temperature: 0,
        jsonMode: true,
        timeoutMs: 6500,
        allowLocal: params.allowLocal,
      });

      const data = (chatRes.parsedJson || extractOpenAiTextAndJson(chatRes.rawText).json) as AiClassifierPayload | null;
      const rawOutput = formatRawAiOutput(chatRes.parsedJson || chatRes.rawText, customSettings.ai_custom_api_key);
      if (data && typeof data.is_transaction === 'boolean') {
        const applied = applyClassifiedPayload({
          data,
          sender: params.sender,
          text: params.text,
          customPrefixes: params.customPrefixes,
          fallback: params.fallback,
        });
        return {
          ...applied,
          providerUsed: 'openai_compatible',
          modelUsed: chatRes.modelUsed,
          endpointUsed: chatRes.endpointUsed,
          promptUsed,
          rawOutput,
          latencyMs: Math.max(1, Date.now() - t0),
        };
      }
      customErrorMsg = `Model ${customModel} trả về phản hồi không đúng cấu trúc JSON phân loại`;
    } catch (err) {
      customErrorMsg = err instanceof Error ? err.message : String(err);
      console.warn('[pay-personal] OpenAI-compatible AI classifier failed:', customErrorMsg);
    }

    const canFallbackWorkers = customSettings.ai_workers_fallback !== false && Boolean(params.ai);
    if (customErrorMsg) {
      notifyAiFallbackTelegram({
        settings: customSettings,
        model: customModel,
        errorMsg: customErrorMsg,
        fellBackToWorkersAi: canFallbackWorkers,
        fallbackModel: selectedModel,
        contextLabel: 'Phân loại giao dịch',
        waitUntil: params.waitUntil,
      });
    }
    if (!canFallbackWorkers) {
      return {
        result: params.fallback,
        usedAi: false,
        aiError: customErrorMsg,
        providerUsed: 'none',
        modelUsed: customModel,
        promptUsed,
        latencyMs: Math.max(1, Date.now() - t0),
      };
    }
  }

  if (!params.ai) {
    return {
      result: params.fallback,
      usedAi: false,
      aiError: customErrorMsg || 'Workers AI binding chưa khả dụng ở môi trường hiện tại',
      providerUsed: 'none',
      modelUsed: selectedModel,
      promptUsed,
      latencyMs: Math.max(1, Date.now() - t0),
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const aiRunner = params.ai as unknown as {
      run(model: string, input: Record<string, unknown>): Promise<unknown>;
    };
    const aiPromise = aiRunner.run(selectedModel, {
      messages: [
        { role: 'system', content: promptUsed.system },
        { role: 'user', content: promptUsed.user },
      ],
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Workers AI timeout')), AI_TIMEOUT_MS);
    });

    const rawOutputObj = await Promise.race([aiPromise, timeoutPromise]);
    const extracted = extractOpenAiTextAndJson(rawOutputObj);
    const rawOutput = formatRawAiOutput(extracted.json || extracted.text || rawOutputObj);
    const data = extracted.json as AiClassifierPayload | null;
    if (!data || typeof data.is_transaction !== 'boolean') {
      return {
        result: params.fallback,
        usedAi: false,
        aiError: customErrorMsg || 'Workers AI trả về JSON không đúng cấu trúc phân loại',
        providerUsed: 'none',
        modelUsed: selectedModel,
        promptUsed,
        rawOutput,
        latencyMs: Math.max(1, Date.now() - t0),
      };
    }

    const applied = applyClassifiedPayload({
      data,
      sender: params.sender,
      text: params.text,
      customPrefixes: params.customPrefixes,
      fallback: params.fallback,
    });
    return {
      ...applied,
      aiError: customErrorMsg,
      providerUsed: customErrorMsg ? 'workers_ai_fallback' : 'workers_ai',
      modelUsed: selectedModel,
      promptUsed,
      rawOutput,
      latencyMs: Math.max(1, Date.now() - t0),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[pay-personal] Workers AI fallback error:', msg);
    return {
      result: params.fallback,
      usedAi: false,
      aiError: customErrorMsg ? `${customErrorMsg} | Workers AI: ${msg}` : msg,
      providerUsed: 'none',
      modelUsed: selectedModel,
      promptUsed,
      latencyMs: Math.max(1, Date.now() - t0),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function generateRegexRuleWithWorkersAi(params: {
  waitUntil?: (promise: Promise<unknown>) => void;
  ai?: Ai;
  settings: AppSettings;
  allowLocal?: boolean;
  sampleText: string;
  source?: string;
  sender?: string;
  ownerId?: string;
}): Promise<Omit<AiGeneratedRuleOutcome, 'saved'>> {
  const t0 = Date.now();
  const sampleText = (params.sampleText || '').trim();
  const promptUsed = buildAiRuleGeneratorPrompt({
    sampleText,
    source: params.source,
    sender: params.sender,
  });
  const selectedModel = params.settings.ai_model?.trim() || DEFAULT_AI_MODEL;
  const ownerId = params.ownerId || 'default';

  if (!sampleText) {
    return {
      ok: false,
      rules: [],
      dry_run: null,
      provider_used: 'none',
      model_used: selectedModel,
      latency_ms: 0,
      prompt_used: promptUsed,
      raw_reply: '',
      error: 'Thiếu nội dung thông báo mẫu (sample_text) để AI phân tích',
    };
  }

  const ruleGenSystem =
    'Return ONLY one valid JSON block matching {"rules":[...]} with ReDoS-safe linear regex (no lookarounds, no backreferences, named group (?<amount>...)).';

  let rawReply = '';
  let providerUsed: AiClassifierProviderUsed = 'none';
  let modelUsed = selectedModel;
  let customErrorMsg: string | undefined;

  const canUseCustomOpenAi =
    params.settings.ai_provider === 'openai_compatible' &&
    Boolean(params.settings.ai_custom_base_url?.trim()) &&
    Boolean(params.settings.ai_custom_text_model?.trim());

  if (canUseCustomOpenAi) {
    const customModel = params.settings.ai_custom_text_model.trim();
    modelUsed = customModel;
    try {
      const chatRes = await callOpenAiCompatibleChat({
        baseUrl: params.settings.ai_custom_base_url,
        apiKey: params.settings.ai_custom_api_key,
        model: customModel,
        messages: [
          { role: 'system', content: ruleGenSystem },
          { role: 'user', content: promptUsed },
        ],
        maxTokens: 900,
        temperature: 0.1,
        jsonMode: false,
        timeoutMs: 9000,
        allowLocal: params.allowLocal,
      });
      rawReply = formatRawAiOutput(
        chatRes.rawText || (chatRes.parsedJson ? JSON.stringify(chatRes.parsedJson, null, 2) : ''),
        params.settings.ai_custom_api_key,
        4000,
      );
      providerUsed = 'openai_compatible';
      modelUsed = chatRes.modelUsed;
    } catch (err) {
      customErrorMsg = err instanceof Error ? err.message : String(err);
      const canFallbackWorkers = params.settings.ai_workers_fallback !== false && Boolean(params.ai);
      notifyAiFallbackTelegram({
        settings: params.settings,
        model: customModel,
        errorMsg: customErrorMsg,
        fellBackToWorkersAi: canFallbackWorkers,
        fallbackModel: selectedModel,
        contextLabel: 'Sinh Regex AI',
        waitUntil: params.waitUntil,
      });
      if (!canFallbackWorkers) {
        return {
          ok: false,
          rules: [],
          dry_run: null,
          provider_used: 'none',
          model_used: customModel,
          latency_ms: Math.max(1, Date.now() - t0),
          prompt_used: promptUsed,
          raw_reply: '',
          error: customErrorMsg,
        };
      }
    }
  }

  if (!rawReply) {
    if (!params.ai) {
      return {
        ok: false,
        rules: [],
        dry_run: null,
        provider_used: 'none',
        model_used: selectedModel,
        latency_ms: Math.max(1, Date.now() - t0),
        prompt_used: promptUsed,
        raw_reply: '',
        error: customErrorMsg || 'Workers AI binding chưa khả dụng ở môi trường hiện tại',
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const aiRunner = params.ai as unknown as {
        run(model: string, input: Record<string, unknown>): Promise<unknown>;
      };
      const aiPromise = aiRunner.run(selectedModel, {
        messages: [
          { role: 'system', content: ruleGenSystem },
          { role: 'user', content: promptUsed },
        ],
        temperature: 0.1,
        max_tokens: 900,
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Workers AI timeout')), 9000);
      });
      const rawOut = await Promise.race([aiPromise, timeoutPromise]);
      const extracted = extractOpenAiTextAndJson(rawOut);
      rawReply = extracted.text || (extracted.json ? JSON.stringify(extracted.json, null, 2) : formatRawAiOutput(rawOut));
      providerUsed = customErrorMsg ? 'workers_ai_fallback' : 'workers_ai';
      modelUsed = selectedModel;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        rules: [],
        dry_run: null,
        provider_used: 'none',
        model_used: selectedModel,
        latency_ms: Math.max(1, Date.now() - t0),
        prompt_used: promptUsed,
        raw_reply: '',
        error: customErrorMsg ? `${customErrorMsg} | Workers AI: ${msg}` : msg,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const parsed = parseAiGeneratedParserPayload(rawReply, ownerId);
  if (!parsed.ok || parsed.rules.length === 0) {
    return {
      ok: false,
      rules: [],
      dry_run: null,
      provider_used: providerUsed,
      model_used: modelUsed,
      latency_ms: Math.max(1, Date.now() - t0),
      prompt_used: promptUsed,
      raw_reply: rawReply.slice(0, 4000),
      error: parsed.error || 'AI không trả về quy tắc Regex hợp lệ',
    };
  }

  const dryRun = runUniversalParserEngine({
    payload: sampleText,
    source: params.source,
    sender: params.sender,
    ownerId,
    config: {
      schema_version: 1,
      builtin_fallback_enabled: false,
      rules: parsed.rules.map((r) => ({ ...r, enabled: true })),
      saved_samples: [],
    },
  });

  return {
    ok: true,
    rules: parsed.rules,
    dry_run: dryRun,
    provider_used: providerUsed,
    model_used: modelUsed,
    latency_ms: Math.max(1, Date.now() - t0),
    prompt_used: promptUsed,
    raw_reply: rawReply.slice(0, 4000),
  };
}
