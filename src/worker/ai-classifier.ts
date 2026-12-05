import { findBank } from '../shared/banks';
import type { AppSettings, ParsedTransactionResult } from '../shared/types';
import { callOpenAiCompatibleChat, extractOpenAiTextAndJson } from './openai-compat';
import { extractOrderId, isExplicitNonTransactionNotice } from './parser';

export type AiClassifierProviderUsed =
  | 'openai_compatible'
  | 'workers_ai'
  | 'workers_ai_fallback'
  | 'none';

export const DEFAULT_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8';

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

  // Regex rejected, but text contains currency/payment cues -> let AI rescue novel app/wallet formats
  const hasMoneyOrPaymentCue =
    /\d[\d.,]*\s*(?:k|đ|₫|d|vnd|vnđ)(?![A-Za-z0-9_])/i.test(cleanText) ||
    /(?:nhận|nhan|chuyển|chuyen|thanh toán|thanh toan|nạp|nap|tiền|tien|số dư|so du|thu hộ|thu ho|giao dịch|giao dich|balance|credit|debit)/i.test(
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

  const numericAmt = Math.round(Number(data.amount || 0));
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

export async function classifyWithWorkersAi(params: {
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
}> {
  const selectedModel = params.model?.trim() || DEFAULT_AI_MODEL;
  const systemPrompt = [
    'You are a strict Vietnamese banking & e-wallet notification classifier.',
    'Decide whether a notification represents an ACTUAL COMPLETED balance change (money received or money spent/transferred).',
    'Return ONLY a JSON object with keys:',
    '{"is_transaction":boolean,"transaction_type":"credit"|"debit","amount":number,"bank_code":string|null,"bank_name":string|null,"account_number":string|null,"order_id":string|null,"reference_code":string|null,"sender_name":string|null,"description":string|null,"reason":string}',
    'Rules:',
    '- Mark is_transaction=false for bill-due reminders (hóa đơn đến kỳ, chưa thanh toán, chạm để thanh toán), payment requests (yêu cầu chuyển tiền), promos/cashback/card ads (tặng quà, hoàn X% tối đa ...đ/tháng, hoàn tiền lên đến, ưu đãi, xài/mở thẻ Visa Debit nhận ưu đãi, khám phá ngay), OTP, or failed/cancelled transactions.',
    '- Only mark is_transaction=true when money actually entered ("credit") or left ("debit") an account/wallet.',
    '- "amount" must be a positive integer in VND (no dots/commas).',
  ].join('\n');

  const userPrompt = [
    `Sender: ${params.sender || 'Unknown'}`,
    params.subject ? `Subject: ${params.subject}` : null,
    `Message: ${params.text.slice(0, 1400)}`,
  ]
    .filter(Boolean)
    .join('\n');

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
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        maxTokens: 300,
        temperature: 0,
        jsonMode: true,
        timeoutMs: 6500,
        allowLocal: params.allowLocal,
      });

      const data = (chatRes.parsedJson || extractOpenAiTextAndJson(chatRes.rawText).json) as AiClassifierPayload | null;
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
        };
      }
      customErrorMsg = `Model ${customModel} trả về phản hồi không đúng cấu trúc JSON phân loại`;
    } catch (err) {
      customErrorMsg = err instanceof Error ? err.message : String(err);
      console.warn('[pay-personal] OpenAI-compatible AI classifier failed:', customErrorMsg);
    }

    if (customSettings.ai_workers_fallback === false || !params.ai) {
      return {
        result: params.fallback,
        usedAi: false,
        aiError: customErrorMsg,
        providerUsed: 'none',
        modelUsed: customModel,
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
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const aiRunner = params.ai as unknown as {
      run(model: string, input: Record<string, unknown>): Promise<unknown>;
    };
    const aiPromise = aiRunner.run(selectedModel, {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Workers AI timeout')), AI_TIMEOUT_MS);
    });

    const rawOutput = await Promise.race([aiPromise, timeoutPromise]);
    const data = extractOpenAiTextAndJson(rawOutput).json as AiClassifierPayload | null;
    if (!data || typeof data.is_transaction !== 'boolean') {
      return {
        result: params.fallback,
        usedAi: false,
        aiError: customErrorMsg,
        providerUsed: 'none',
        modelUsed: selectedModel,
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
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
