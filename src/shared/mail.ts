import type { InboundEventRecord } from './types';

export interface StoredMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  text_truncated: boolean;
  message_id: string | null;
  confirmation_code: string | null;
  confirmation_link: string | null;
  requested_by: string | null;
}

/** Keep the stored JSON under D1's practical row size and the inbound payload clip. */
export const STORED_MAIL_PAYLOAD_LIMIT = 15000;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function buildStoredMailPayload(input: {
  from?: string | null;
  to?: string | null;
  subject?: string | null;
  text?: string | null;
  messageId?: string | null;
  extra?: Record<string, unknown>;
}): string {
  const fullText = (input.text || '').replace(/\u0000/g, '');
  let text = fullText;
  const extra = input.extra || {};

  const pack = (body: string, isTruncated: boolean) =>
    JSON.stringify({
      kind: 'email',
      from: input.from || '',
      to: input.to || '',
      subject: input.subject || '',
      text: body,
      text_truncated: isTruncated,
      message_id: input.messageId || null,
      ...extra,
    });

  let payload = pack(text, false);
  let guard = 0;
  while (payload.length > STORED_MAIL_PAYLOAD_LIMIT && text.length > 0 && guard < 8) {
    const ratio = Math.min(0.75, (STORED_MAIL_PAYLOAD_LIMIT / payload.length) * 0.9);
    const nextLen = Math.max(0, Math.floor(text.length * ratio));
    text = text.slice(0, nextLen === text.length ? Math.max(0, text.length - 1) : nextLen);
    payload = pack(text, true);
    guard += 1;
  }
  if (payload.length > STORED_MAIL_PAYLOAD_LIMIT) {
    payload = pack('', true);
  }
  return payload;
}

export function parseStoredMail(payloadJson: string | null | undefined): StoredMail | null {
  if (!payloadJson?.trim()) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const from = asString(obj.from);
  const to = asString(obj.to);
  const subject = asString(obj.subject);
  const text = asString(obj.text) || asString(obj.body);
  const kind = asString(obj.kind);
  const looksLikeMail =
    kind === 'email' || from.includes('@') || to.includes('@') || Boolean(text && (subject || from));
  if (!looksLikeMail) return null;
  const messageId = asString(obj.message_id) || asString(obj.messageId);
  const confirmationCode = asString(obj.confirmationCode) || asString(obj.confirmation_code);
  const confirmationLink = asString(obj.confirmationLink) || asString(obj.confirmation_link);
  const requestedBy = asString(obj.requestedBy) || asString(obj.requested_by);
  return {
    from,
    to,
    subject,
    text,
    text_truncated: obj.text_truncated === true,
    message_id: messageId || null,
    confirmation_code: confirmationCode || null,
    confirmation_link: confirmationLink || null,
    requested_by: requestedBy || null,
  };
}

export function mailPreview(ev: Pick<InboundEventRecord, 'preview' | 'subject'>): string {
  let raw = (ev.preview || '').trim();
  const subject = (ev.subject || '').trim();
  if (subject && raw.startsWith(`[${subject}]`)) {
    raw = raw.slice(subject.length + 2).trim();
  }
  raw = raw.replace(/^\[[^\]]{0,180}\]\s*/, '').trim();
  raw = raw.replace(/<(style|script)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ')
    .replace(/<[^>]*(?:>|$)/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
  if (raw.startsWith('@media')) return subject || 'Thư có nội dung định dạng HTML';
  return raw || subject || 'Không có đoạn xem trước';
}
