import type {
  BugReportCategory,
  ClientErrorLogEntry,
  SystemDiagnosticsSnapshot,
} from './types';
import { APP_VERSION, normalizeUpstreamRepo } from './version';

export interface RedactOptions {
  maskAmountsAndOrders?: boolean;
}

export const MAX_GITHUB_ISSUE_URL_CHARS = 5600;

const CATEGORY_META: Record<
  BugReportCategory,
  { prefix: string; labels: string; labelVi: string }
> = {
  parser_mismatch: { prefix: '[Parser]', labels: 'bug,parser', labelVi: 'Lỗi tách tin ngân hàng' },
  ui_crash: { prefix: '[UI Crash]', labels: 'bug,ui', labelVi: 'Lỗi / Crash giao diện' },
  api_webhook: { prefix: '[API/Webhook]', labels: 'bug,backend', labelVi: 'Lỗi Webhook / API' },
  feedback: { prefix: '[Góp ý]', labels: 'enhancement', labelVi: 'Góp ý / Khác' },
};

const UNCONDITIONAL_STOP_WORDS = new Set([
  'CHUYEN',
  'CK',
  'MUA',
  'NAP',
  'RUT',
  'GD',
  'ND',
  'SD',
  'SDC',
  'TK',
  'STK',
  'VND',
  'USD',
  'TOI',
  'SDT',
  'TEL',
  'DT',
  'IBFT',
  'FT',
  'MA',
  'REF',
  'CT',
  'TT',
  'KL',
  'QR',
]);

function isNameBoundaryToken(tokens: string[], idx: number): boolean {
  const tok = tokens[idx];
  if (UNCONDITIONAL_STOP_WORDS.has(tok)) return true;
  const next = tokens[idx + 1];
  if (tok === 'THANH' && next === 'TOAN') return true;
  if (tok === 'DON' && next === 'HANG') return true;
  if (
    tok === 'SO' &&
    (next === 'DU' || next === 'GD' || next === 'TK' || next === 'TIEN' || next === 'HD' || next === 'LUONG')
  ) {
    return true;
  }
  if ((tok === 'NHAN' || tok === 'NOP' || tok === 'TRU' || tok === 'CONG') && next === 'TIEN') return true;
  if (tok === 'TIEN' && (next === 'MAT' || next === 'VAO' || next === 'RA' || next === 'CHUYEN')) return true;
  return false;
}

/** Replaces digits while preserving `.`, `,` grouping, spaces, and 1-2 digit decimal tails. */
function syntheticFormattedNumber(numStr: string, patternDigits = '1234500000000000'): string {
  const decMatch = numStr.match(/([.,])(\d{1,2})$/);
  const mainEnd = decMatch && decMatch.index !== undefined ? decMatch.index : numStr.length;
  let digitIdx = 0;
  let out = '';
  for (let i = 0; i < numStr.length; i += 1) {
    const ch = numStr[i];
    if (ch >= '0' && ch <= '9') {
      if (i >= mainEnd) {
        out += '0';
      } else {
        out += patternDigits[digitIdx % patternDigits.length];
        digitIdx += 1;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/** Masks an account string keeping mask chars (`x`/`*`) and exact digit length. */
function maskAccountDigits(rawAcc: string): string {
  let totalDigits = 0;
  for (let i = 0; i < rawAcc.length; i += 1) {
    if (rawAcc[i] >= '0' && rawAcc[i] <= '9') totalDigits += 1;
  }
  if (totalDigits < 4) return rawAcc;
  let digitIdx = 0;
  let out = '';
  for (let i = 0; i < rawAcc.length; i += 1) {
    const ch = rawAcc[i];
    if (ch >= '0' && ch <= '9') {
      if (digitIdx === 0) out += '1';
      else if (digitIdx >= totalDigits - 2) out += '9';
      else out += '0';
      digitIdx += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Redacts secrets hard and masks personal financial PII (accounts, balances, phones, names)
 * while preserving punctuation, grouping separators, and digit counts so bank regexes keep matching.
 */
export function redactSensitiveText(raw: string, opts?: RedactOptions): string {
  if (!raw) return '';
  let text = String(raw);

  // Stage A: Hard strip credentials, tokens, session cookies, and emails
  text = text.replace(
    /((?:X-Api-Key|api_key|secret_key|password|current_password|new_password|session_secret|ingest_secret|turnstile_token|cf-turnstile-response|credential)\s*["']?\s*[:=]\s*["']?)[^"'\s,&}\r\n]+/gi,
    '$1[REDACTED_SECRET]',
  );
  text = text.replace(
    /((?:Authorization\s*[:=]\s*(?:Bearer\s+)?)|(?:\bBearer\s+))[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1[REDACTED_TOKEN]',
  );
  text = text.replace(/(pp_session=)[^;\s"']+/gi, '$1[REDACTED_SESSION]');
  text = text.replace(
    /\b(?:pp_live_|pp_|mcp_sec_|mcp_cli_|mcp_code_|mcp_|dcr_|dcs_|sk-)[A-Za-z0-9_-]{6,}\b/g,
    '[REDACTED_SECRET]',
  );
  text = text.replace(/(\/staff\/)[A-Za-z0-9_-]{8,128}/g, '$1[REDACTED_STAFF_TOKEN]');
  text = text.replace(/\b\d{6,20}:[A-Za-z0-9_-]{20,100}\b/g, '[REDACTED_TG_TOKEN]');
  text = text.replace(
    /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    '$1***@$2',
  );

  // Stage B: Structure-preserving financial PII redaction
  // 1. Balances (Số dư / SD / SDC — also match compact push format like "20.000VNDSD: 83.049" or "SDC:18,450,000VND")
  text = text.replace(
    /((?:^|[^A-Za-z]|(?<=VND))(?:S[oố]\s+d[uư](?:\s+cu[oố]i|\s+m[oớ]i|\s+hi[eệ]n\s+t[aạ]i|\s+kh[aả]\s+d[uụ]ng)?|So\s+du(?:\s+cuoi|\s+moi|\s+hien\s+tai|\s+kha\s+dung)?|SD(?:C|\s+KHA\s+DUNG|\s+KH[AẢ]\s+D[UỤ]NG)?)\s*(?:l[aà]\s*)?:?\s*)([+-]?\s*(?:[0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,15}(?:[.,][0-9]{1,2})?))/giu,
    (_m, prefix: string, num: string) => `${prefix}${syntheticFormattedNumber(num, '1234500000000000')}`,
  );

  // 2. Vietnamese mobile phone numbers (+84 / 03|05|07|08|09 + 8 digits)
  text = text.replace(/(?<!\d)(\+?84|0)((?:3|5|7|8|9)\d{8})(?!\d)/g, (_m, cc: string, rest: string) => {
    return `${cc}${rest[0]}00000088`;
  });

  // 3. Labelled bank account numbers (never swallow trailing " -amount" signs across whitespace)
  text = text.replace(
    /((?:^|[^A-Za-z])(?:S?TK|T[aà]i\s+kho[aả]n|Tai\s+khoan|Account|accountNumber|account_number|receiver_account|sender_account)\s*["']?\s*[:=]?\s*["']?)([xX*0-9]{4,24}(?:-[xX*0-9]{2,6}(?![.,]\d))*)/giu,
    (_m, prefix: string, acc: string) => `${prefix}${maskAccountDigits(acc)}`,
  );
  text = text.replace(
    /(\b(?:CT\s+tu|toi)\s+)([xX*0-9]{6,20})\b/gi,
    (_m, pfx: string, acc: string) => `${pfx}${maskAccountDigits(acc)}`,
  );

  // 4. Unlabelled standalone 9-20 digit numbers (routing/bank card spans, skip formatted amounts & tokens)
  text = text.replace(/(?<![A-Za-z\d.,+-])(\d{9,20})(?![A-Za-z\d.,])/g, (digits: string) => {
    return `1${'0'.repeat(digits.length - 3)}77`;
  });

  // 5. Vietnamese uppercase full names (e.g. NGUYEN VAN A, PHAM THANH NAM) stopping cleanly at bank keywords/phrases
  text = text.replace(
    /\b(?:NGUYEN|TRAN|LE|PHAM|HOANG|HUYNH|PHAN|VU|VO|DANG|BUI|DO|HO|NGO|DUONG|LY|TRINH|DINH|TRUONG|LUONG|DOAN)(?:\s+[A-Z]{1,10}){1,5}\b/g,
    (span: string) => {
      const tokens = span.split(/\s+/);
      const nameTokens: string[] = [];
      for (let i = 0; i < tokens.length; i += 1) {
        if (i > 0 && isNameBoundaryToken(tokens, i)) break;
        nameTokens.push(tokens[i]);
      }
      if (nameTokens.length < 2) return span;
      const tailTokens = tokens.slice(nameTokens.length);
      return tailTokens.length > 0 ? `NGUYEN VAN X ${tailTokens.join(' ')}` : 'NGUYEN VAN X';
    },
  );

  // Optional: also mask transaction amounts and order codes when owner wants maximum privacy
  if (opts?.maskAmountsAndOrders) {
    text = text.replace(
      /([+-]\s*)([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,15}(?:[.,][0-9]{1,2})?)/g,
      (_m, sign: string, num: string) => `${sign}${syntheticFormattedNumber(num, '1000000000000000')}`,
    );
    text = text.replace(
      /([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?)(\s*(?:VND|VNĐ|đ|Đ|₫|USD)(?![A-Za-z0-9_]))/giu,
      (_m, num: string, unit: string) => `${syntheticFormattedNumber(num, '1000000000000000')}${unit}`,
    );
    text = text.replace(/\b(DH|ORD|PAY|AUTO|HD|BILL|INV)([A-Z0-9_-]*\d[A-Z0-9_-]{1,15})\b/gi, (_m, pfx: string, code: string) => {
      return `${pfx}${code.replace(/[A-Za-z0-9]/g, '0')}`;
    });
  }

  return text;
}

export function buildBugReportMarkdown(params: {
  category: BugReportCategory;
  title: string;
  description: string;
  includeSample: boolean;
  maskAmountsAndOrders: boolean;
  sampleText?: string;
  sourceChannel?: string;
  sender?: string;
  parsedSummary?: string;
  errorStack?: string;
  includeDiagnostics: boolean;
  activeTab?: string;
  userAgent?: string;
  online?: boolean;
  realtimeStatus?: string;
  diagnostics?: SystemDiagnosticsSnapshot | null;
  recentErrors?: ClientErrorLogEntry[];
}): string {
  const meta = CATEGORY_META[params.category];
  const opts: RedactOptions = { maskAmountsAndOrders: params.maskAmountsAndOrders };
  const cleanTitle = redactSensitiveText(params.title.trim() || meta.labelVi, opts);
  const cleanDesc = redactSensitiveText(params.description.trim() || '(Người dùng chưa nhập mô tả bổ sung)', opts);

  const lines: string[] = [
    `# ${meta.prefix} ${cleanTitle}`,
    '',
    `- **Phân loại:** ${meta.labelVi} (\`${params.category}\`)`,
    `- **Phiên bản:** \`v${params.diagnostics?.app_version || APP_VERSION}\``,
  ];
  if (params.activeTab) {
    lines.push(`- **Màn hình đang mở:** \`${params.activeTab}\``);
  }
  lines.push('', '## Mô tả sự cố', cleanDesc);

  if (params.includeSample) {
    if (params.sampleText?.trim()) {
      const redactedSample = redactSensitiveText(params.sampleText.trim(), opts).slice(0, 2500);
      lines.push('', '## Mẫu thông báo / Dữ liệu đầu vào (Đã tự động ẩn thông tin nhạy cảm)');
      if (params.sourceChannel || params.sender) {
        lines.push(
          `- Nguồn: \`${params.sourceChannel || 'unknown'}\` · Người gửi: \`${redactSensitiveText(params.sender || '—', opts)}\``,
        );
      }
      lines.push('```text', redactedSample, '```');
    }
    if (params.parsedSummary?.trim()) {
      lines.push(
        '',
        '## Kết quả tách hiện tại',
        '```json',
        redactSensitiveText(params.parsedSummary.trim(), opts).slice(0, 1200),
        '```',
      );
    }
    if (params.errorStack?.trim()) {
      lines.push(
        '',
        '## Chi tiết lỗi / Stack trace',
        '```text',
        redactSensitiveText(params.errorStack.trim(), opts).slice(0, 1800),
        '```',
      );
    }
  }

  if (params.includeDiagnostics) {
    lines.push('', '## Chẩn đoán hệ thống');
    const envFacts: string[] = [
      `Trình duyệt online: \`${params.online !== false ? 'true' : 'false'}\``,
      params.realtimeStatus ? `Realtime WS: \`${params.realtimeStatus}\`` : '',
    ].filter(Boolean);
    if (params.userAgent) {
      envFacts.push(`User-Agent: \`${redactSensitiveText(params.userAgent.slice(0, 140))}\``);
    }
    lines.push(`- ${envFacts.join(' · ')}`);

    if (params.diagnostics) {
      const d = params.diagnostics;
      lines.push(
        `- D1 FTS5: \`${d.fts5_active}\` · Tài khoản NH: \`${d.bank_accounts_count}\` · Webhook bật: \`${d.active_webhooks_count}\` · Lỗi gửi 24h: \`${d.failed_deliveries_24h}\``,
        `- Whitelist Email chặt: \`${d.strict_email_whitelist}\` (${d.allowed_senders_count} địa chỉ) · Bỏ qua 24h: \`${d.skipped_inbound_24h}\``,
        `- Universal Parser fallback cũ: \`${d.universal_builtin_fallback}\` · Rule đang bật: \`${d.universal_active_rules_count}/${d.universal_total_rules_count}\``,
        `- AI: \`${d.ai_provider}\` (fallback=\`${d.ai_fallback_enabled}\`, ai_bound=\`${d.edge_capabilities.ai_bound}\`) · DO Realtime: \`${d.edge_capabilities.realtime_bound}\``,
      );
    } else {
      lines.push('- Worker diagnostics: *(Không lấy được do ngoại tuyến hoặc lỗi kết nối Worker)*');
    }

    const errs = (params.recentErrors || []).slice(0, 5);
    if (errs.length > 0) {
      lines.push('', '### Nhật ký lỗi JS / API gần nhất (tối đa 5 mục gần nhất)');
      for (const e of errs) {
        const prefix = e.status ? `[${e.kind}:${e.status}]` : `[${e.kind}]`;
        const src = e.source ? ` (${redactSensitiveText(e.source)})` : '';
        lines.push(`- \`${e.timestamp}\` ${prefix}${src}: ${redactSensitiveText(e.message)}`);
      }
    }
  }

  return lines.filter((l) => l !== undefined).join('\n');
}

export function buildGitHubIssueSubmission(params: {
  upstreamRepo?: string | null;
  category: BugReportCategory;
  title: string;
  markdownBody: string;
}): { url: string; truncatedForUrl: boolean; fullMarkdown: string; repo: string } {
  const repo = normalizeUpstreamRepo(params.upstreamRepo);
  const meta = CATEGORY_META[params.category];
  const cleanTitle = (params.title || meta.labelVi).trim().slice(0, 140);
  const fullTitle = cleanTitle.startsWith(meta.prefix) ? cleanTitle : `${meta.prefix} ${cleanTitle}`;
  const fullMarkdown = params.markdownBody.trim();

  const buildUrl = (bodyText: string) => {
    const qs = new URLSearchParams({
      title: fullTitle,
      labels: meta.labels,
      body: bodyText,
    });
    return `https://github.com/${repo}/issues/new?${qs.toString()}`;
  };

  const fullUrl = buildUrl(fullMarkdown);
  if (fullUrl.length <= MAX_GITHUB_ISSUE_URL_CHARS) {
    return { url: fullUrl, truncatedForUrl: false, fullMarkdown, repo };
  }

  let cutLen = 1800;
  let shortUrl = '';
  const suffix =
    '\n\n---\n> ⚠️ Nội dung chẩn đoán đầy đủ vượt giới hạn URL và đã được sao chép sẵn vào Clipboard. Vui lòng nhấn **Ctrl+V** (hoặc **Cmd+V**) dán bổ sung vào đây.';
  while (cutLen >= 400) {
    shortUrl = buildUrl(`${fullMarkdown.slice(0, cutLen)}${suffix}`);
    if (shortUrl.length <= MAX_GITHUB_ISSUE_URL_CHARS) break;
    cutLen -= 300;
  }
  return { url: shortUrl, truncatedForUrl: true, fullMarkdown, repo };
}
