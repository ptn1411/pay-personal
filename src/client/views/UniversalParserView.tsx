import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  Code2,
  Download,
  ExternalLink,
  FileJson,
  FlaskConical,
  History,
  Layers,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
  Bug,
} from 'lucide-react';
import type {
  AiTestMode,
  BuilderFieldExtractor,
  InboundEventRecord,
  NotificationPipelineStages,
  ParsedTransactionResult,
  ParserAiStatus,
  UniversalDirectionMode,
  UniversalFieldName,
  UniversalParsedTransaction,
  UniversalParserConfig,
  UniversalParserEngineResult,
  UniversalParserRule,
  UniversalRuleMode,
} from '../../shared/types';
import {
  buildAiRuleGeneratorPrompt,
  compileBuilderPreviewRegex,
  compileTemplateToRegex,
  DEFAULT_UNIVERSAL_PARSER_CONFIG,
  parseAiGeneratedParserPayload,
  runUniversalParserEngine,
  sanitizeUniversalParserRuleInput,
  UNIVERSAL_PARSER_PRESETS,
  validateSafeRegex,
} from '../../shared/universal-parser';
import { formatVND } from '../../shared/vietqr';
import { api } from '../api';
import { CopyButton, CopyChip, useToast } from '../components/Toast';
import { openBugReport } from '../error-tracker';

type ParserSubTab = 'rules' | 'ai' | 'test' | 'logs';

interface UniversalParserViewProps {
  refreshTrigger: number;
  onTransactionCreated: () => void;
}

const KNOWN_SOURCES: Array<{ id: string; label: string }> = [
  { id: '*', label: 'Tất cả nguồn' },
  { id: 'ios_shortcut', label: 'iPhone / iOS' },
  { id: 'android_notification', label: 'Android' },
  { id: 'sms', label: 'SMS' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'email', label: 'Email' },
  { id: 'webhook', label: 'Webhook / API' },
];

const MODE_OPTIONS: Array<{ value: UniversalRuleMode; title: string; badge: string; desc: string }> = [
  {
    value: 'template',
    title: 'Template dễ dùng',
    badge: 'Khuyên dùng',
    desc: 'Dùng biến {amount}, {account}, {description} không cần viết Regex',
  },
  {
    value: 'builder',
    title: 'Rule Builder',
    badge: 'Theo nhãn',
    desc: 'Cắt từng trường theo tiền tố / hậu tố trên thông báo nhiều dòng',
  },
  {
    value: 'regex',
    title: 'Regex nâng cao',
    badge: 'Chuyên sâu',
    desc: 'Dùng Named Capture Groups (?<amount>...) tuyến tính an toàn',
  },
];

const FIELD_OPTIONS: Array<{ value: UniversalFieldName; label: string }> = [
  { value: 'amount', label: 'amount (Số tiền)' },
  { value: 'currency', label: 'currency (Tiền tệ)' },
  { value: 'direction', label: 'direction (IN/OUT)' },
  { value: 'transactionId', label: 'transactionId (Mã GD)' },
  { value: 'account', label: 'account (Số TK)' },
  { value: 'description', label: 'description (Nội dung)' },
  { value: 'balance', label: 'balance (Số dư)' },
  { value: 'occurredAt', label: 'occurredAt (Thời gian)' },
  { value: 'senderName', label: 'senderName (Người gửi)' },
  { value: 'orderId', label: 'orderId (Mã đơn)' },
];

const TEMPLATE_TOKENS = [
  '{amount}',
  '{currency}',
  '{direction}',
  '{transactionId}',
  '{account}',
  '{balance}',
  '{occurredAt}',
  '{description}',
  '{senderName}',
  '{orderId}',
  '{*}',
];

const REGEX_SNIPPETS: Array<{ label: string; snippet: string }> = [
  { label: '+amount', snippet: '(?<amount>[+-]?[\\d.,]+)' },
  { label: '+currency', snippet: '(?<currency>VND|USD)' },
  { label: '+account', snippet: '(?<account>\\d+)' },
  { label: '+transactionId', snippet: '(?<transactionId>[A-Za-z0-9_-]+)' },
  { label: '+balance', snippet: '(?<balance>[\\d.,]+)' },
  { label: '+occurredAt', snippet: '(?<occurredAt>[^\\n]+)' },
  { label: '+description', snippet: '(?<description>.+)' },
];

const BUILTIN_QUICK_SAMPLES: Array<{ label: string; source: string; sender: string; text: string }> = [
  {
    label: 'iPhone Phím tắt TPBank',
    source: 'ios_shortcut',
    sender: 'TPBank',
    text: '(TPBank)\u200b: 10/12/26;14:00TK: xxxx4567890PS:\u202f+150.000VNDSD: 2.150.000VNDND: DH1024 NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011',
  },
  {
    label: 'iPhone Ví lạ (Test Workers AI)',
    source: 'ios_shortcut',
    sender: 'ShopPay',
    text: 'Thông báo từ iPhone\u200b: Ví ShopPay vừa cộng 185.000đ từ khách LE THI B cho đơn DH8899 (Mã tham chiếu SP2026121099)',
  },
  {
    label: 'iPhone Quảng cáo (Test AI lọc rác)',
    source: 'ios_shortcut',
    sender: 'VPBank',
    text: 'Hoàn tiền lên đến 500.000đ/tháng khi mở thẻ Visa Debit và chi tiêu từ 2.000.000đ. Khám phá ngay!',
  },
  {
    label: 'ACB CK Doanh nghiệp (Mẫu test)',
    source: 'android_notification',
    sender: 'ACB ONE',
    text: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C',
  },
  {
    label: 'ACB GD Nhanh IBT (Mẫu test)',
    source: 'sms',
    sender: 'ACB',
    text: 'ACB: TK 10203040(VND) + 250,000 luc 18:30 02/12/2026. So du 15,000,000. GD: AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45',
  },
  {
    label: 'Telegram Bot Pay',
    source: 'telegram',
    sender: 'PayBot',
    text: 'TG PAY +250,000 VND TK 0123456789 ID:TG998811 ND:DH1024 thanh toan don hang Luc 14:30 06/12/2026 So du 5,250,000 VND',
  },
  {
    label: 'MacroDroid Multi-line',
    source: 'android_notification',
    sender: 'VCB Digibank',
    text: 'APP: VCB Digibank\nTITLE: Biến động số dư\nBIG: TK: 001100998877\nSố tiền: +500,000 VND\nSố dư: 12,500,000 VND\nMã GD: FT26330011\nNội dung: DH2048 Chuyen khoan\nTEXT: [not_text]',
  },
];

interface RuleDraftState {
  id?: string;
  name: string;
  mode: UniversalRuleMode;
  regex_pattern: string;
  template_pattern: string;
  builder_fields: BuilderFieldExtractor[];
  field_mappings: Record<string, UniversalFieldName>;
  sources: string[];
  custom_source: string;
  sender_filter: string;
  include_keywords: string;
  exclude_keywords: string;
  direction_mode: UniversalDirectionMode;
  currency: string;
  bank_code: string;
  bank_name: string;
  priority: number;
  case_insensitive: boolean;
  required_fields: UniversalFieldName[];
  enabled: boolean;
}

function emptyDraft(): RuleDraftState {
  return {
    name: '',
    mode: 'template',
    regex_pattern:
      'TK\\s*(?<account>\\d+)[^+-]*(?<amount>[+-]\\s*[\\d.,]+)\\s*(?<currency>VND|USD)?.*?(?:So du|SD)[:\\s]*(?<balance>[\\d.,]+).*?(?:ND|GD)[:\\s]*(?<description>.+)$',
    template_pattern:
      'ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}',
    builder_fields: [
      { field: 'account', prefix: 'TK:', suffix: '\n', kind: 'token', required: false },
      { field: 'amount', prefix: 'Số tiền:', suffix: 'VND', kind: 'amount', required: true },
      { field: 'balance', prefix: 'Số dư:', suffix: 'VND', kind: 'amount', required: false },
      { field: 'transactionId', prefix: 'Mã GD:', suffix: '\n', kind: 'token', required: false },
      { field: 'description', prefix: 'Nội dung:', suffix: '', kind: 'line', required: false },
    ],
    field_mappings: {},
    sources: ['*'],
    custom_source: '',
    sender_filter: '',
    include_keywords: '',
    exclude_keywords: '',
    direction_mode: 'auto',
    currency: 'VND',
    bank_code: '',
    bank_name: '',
    priority: 100,
    case_insensitive: true,
    required_fields: ['amount'],
    enabled: true,
  };
}

function ruleToDraft(r: Partial<UniversalParserRule>): RuleDraftState {
  const knownIds = new Set(KNOWN_SOURCES.map((s) => s.id));
  const rawSources = r.sources && r.sources.length > 0 ? r.sources : ['*'];
  const standardSources = rawSources.filter((s) => knownIds.has(s));
  const customSources = rawSources.filter((s) => !knownIds.has(s));
  return {
    id: r.id,
    name: r.name || '',
    mode: r.mode || 'regex',
    regex_pattern: r.regex_pattern || '',
    template_pattern: r.template_pattern || '',
    builder_fields:
      r.builder_fields && r.builder_fields.length > 0
        ? r.builder_fields
        : emptyDraft().builder_fields,
    field_mappings: { ...(r.field_mappings || {}) },
    sources: standardSources.length > 0 ? standardSources : customSources.length > 0 ? [] : ['*'],
    custom_source: customSources.join(', '),
    sender_filter: r.sender_filter || '',
    include_keywords: (r.include_keywords || []).join(', '),
    exclude_keywords: (r.exclude_keywords || []).join(', '),
    direction_mode: r.direction_mode || 'auto',
    currency: r.currency || 'VND',
    bank_code: r.bank_code || '',
    bank_name: r.bank_name || '',
    priority: r.priority ?? 100,
    case_insensitive: r.case_insensitive ?? true,
    required_fields:
      r.required_fields && r.required_fields.length > 0 ? r.required_fields : ['amount'],
    enabled: r.enabled ?? true,
  };
}

function draftToApiPayload(d: RuleDraftState): Record<string, unknown> {
  const custom = d.custom_source
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const sources = Array.from(new Set([...d.sources, ...custom]));
  return {
    ...(d.id ? { id: d.id } : {}),
    name: d.name.trim(),
    enabled: d.enabled,
    mode: d.mode,
    regex_pattern: d.regex_pattern,
    template_pattern: d.template_pattern,
    builder_fields: d.builder_fields,
    field_mappings: d.field_mappings,
    sources: sources.length > 0 ? sources : ['*'],
    sender_filter: d.sender_filter.trim(),
    include_keywords: d.include_keywords
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    exclude_keywords: d.exclude_keywords
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    direction_mode: d.direction_mode,
    currency: d.currency.trim().toUpperCase() || 'VND',
    bank_code: d.bank_code.trim().toUpperCase(),
    bank_name: d.bank_name.trim(),
    priority: Number(d.priority) || 0,
    case_insensitive: d.case_insensitive,
    required_fields: d.required_fields,
  };
}

function previewOrderHint(desc: string | null): string | null {
  if (!desc) return null;
  const m = desc.match(/\b((?:TT|ORDER|BILL|INV|HD|DH|ORD|PAY|AUTO)[-_]?[0-9A-Za-z_-]{2,36})\b/i);
  return m && /\d/.test(m[1]) ? m[1].toUpperCase() : null;
}

function formatMoney(amount: number | null, currency: string | null): string {
  if (amount === null || !Number.isFinite(amount)) return '—';
  const cur = (currency || 'VND').toUpperCase();
  if (cur === 'VND') return formatVND(amount);
  return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(amount)} ${cur}`;
}

function ExtractedSummaryGrid({
  normalized,
  orderId,
}: {
  normalized: UniversalParsedTransaction;
  orderId: string | null;
}) {
  const isOut = normalized.direction === 'OUT';
  const isIn = normalized.direction === 'IN';
  const dirBadgeClass = isIn ? 'badge badge-success' : isOut ? 'badge badge-danger' : 'badge badge-neutral';
  const dirLabel = isIn ? 'Tiền vào (IN)' : isOut ? 'Tiền ra (OUT)' : 'Chưa rõ (UNKNOWN)';

  return (
    <div className="up-kv-grid">
      <div className="up-kv-cell">
        <div className="up-kv-label">Số tiền giao dịch</div>
        <div className={`up-kv-val ${isOut ? 'amount-debit' : isIn ? 'amount-credit' : 'mono'}`}>
          {normalized.amount !== null
            ? `${isOut ? '-' : isIn ? '+' : ''}${formatMoney(normalized.amount, normalized.currency)}`
            : 'Chưa tách được'}
        </div>
      </div>

      <div className="up-kv-cell">
        <div className="up-kv-label">Loại giao dịch &amp; Nguồn</div>
        <div className="up-inline-row" style={{ gap: 6 }}>
          <span className={dirBadgeClass}>{dirLabel}</span>
          <span className="badge badge-neutral">{normalized.source}</span>
        </div>
      </div>

      <div className="up-kv-cell">
        <div className="up-kv-label">Số tài khoản</div>
        <div className={`up-kv-val mono${!normalized.account ? ' up-kv-empty' : ''}`}>
          {normalized.account || '—'}
        </div>
      </div>

      <div className="up-kv-cell">
        <div className="up-kv-label">Mã đơn hàng nhận diện</div>
        <div className={`up-kv-val mono${!orderId ? ' up-kv-empty' : ''}`}>
          {orderId || '—'}
        </div>
      </div>

      <div className="up-kv-cell">
        <div className="up-kv-label">Mã giao dịch (Ref ID)</div>
        <div className={`up-kv-val mono${!normalized.transactionId ? ' up-kv-empty' : ''}`}>
          {normalized.transactionId || '—'}
        </div>
      </div>

      <div className="up-kv-cell">
        <div className="up-kv-label">Số dư sau GD</div>
        <div className={`up-kv-val mono${normalized.balance === null ? ' up-kv-empty' : ''}`}>
          {normalized.balance !== null ? formatMoney(normalized.balance, normalized.currency) : '—'}
        </div>
      </div>

      <div className="up-kv-cell is-full">
        <div className="up-kv-label">Thời gian giao dịch</div>
        <div className={`up-kv-val mono${!normalized.occurredAt ? ' up-kv-empty' : ''}`}>
          {normalized.occurredAt || '—'}
        </div>
      </div>

      <div className="up-kv-cell is-full">
        <div className="up-kv-label">Nội dung chuyển khoản</div>
        <div className={`up-kv-val${!normalized.description ? ' up-kv-empty' : ''}`}>
          {normalized.description || '—'}
        </div>
      </div>
    </div>
  );
}

function RuleSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="up-switch"
      onClick={onToggle}
    >
      <span className="up-switch-thumb" aria-hidden="true" />
    </button>
  );
}

export const UniversalParserView: React.FC<UniversalParserViewProps> = ({
  refreshTrigger,
  onTransactionCreated,
}) => {
  const { notify } = useToast();
  const [subTab, setSubTab] = useState<ParserSubTab>('rules');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<UniversalParserConfig>(DEFAULT_UNIVERSAL_PARSER_CONFIG);
  const [ownerId, setOwnerId] = useState('default');
  const [presets, setPresets] = useState<Array<Partial<UniversalParserRule>>>(UNIVERSAL_PARSER_PRESETS);

  // Rule Editor State + Inline Live Sample
  const [editingOpen, setEditingOpen] = useState(false);
  const [draft, setDraft] = useState<RuleDraftState>(emptyDraft);
  const [editorSampleText, setEditorSampleText] = useState(BUILTIN_QUICK_SAMPLES[0].text);
  const [editorSampleSource, setEditorSampleSource] = useState(BUILTIN_QUICK_SAMPLES[0].source);
  const [editorSampleSender, setEditorSampleSender] = useState(BUILTIN_QUICK_SAMPLES[0].sender);
  const [newMapKey, setNewMapKey] = useState('1');
  const [newMapField, setNewMapField] = useState<UniversalFieldName>('amount');
  const [openVersionsRuleId, setOpenVersionsRuleId] = useState<string | null>(null);

  // JSON Import Panel State
  const [importOpen, setImportOpen] = useState(false);
  const [importJsonText, setImportJsonText] = useState('');

  // On-Page AI Prompt & Apply Wizard State
  const [aiSampleText, setAiSampleText] = useState(BUILTIN_QUICK_SAMPLES[0].text);
  const [aiSource, setAiSource] = useState(BUILTIN_QUICK_SAMPLES[0].source);
  const [aiSender, setAiSender] = useState(BUILTIN_QUICK_SAMPLES[0].sender);
  const [aiReplyText, setAiReplyText] = useState('');
  const [applyingAi, setApplyingAi] = useState(false);
  const [aiStatus, setAiStatus] = useState<ParserAiStatus | null>(null);
  const [generatingAiRule, setGeneratingAiRule] = useState(false);
  const [aiGenMeta, setAiGenMeta] = useState<{
    model: string;
    provider: string;
    latencyMs: number;
    promptUsed: string;
    error?: string;
  } | null>(null);

  // Live Tester Lab State
  const [testRawMessage, setTestRawMessage] = useState(BUILTIN_QUICK_SAMPLES[0].text);
  const [testSource, setTestSource] = useState<string>(BUILTIN_QUICK_SAMPLES[0].source);
  const [testSender, setTestSender] = useState<string>(BUILTIN_QUICK_SAMPLES[0].sender);
  const [testMode, setTestMode] = useState<'all' | 'draft'>('all');
  const [testAiMode, setTestAiMode] = useState<AiTestMode>('force');
  const didInitAiModeRef = useRef(false);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('pay_parser_handoff');
      if (!raw) return;
      sessionStorage.removeItem('pay_parser_handoff');
      const sample = JSON.parse(raw);
      if (typeof sample?.text !== 'string') return;
      setTestRawMessage(sample.text);
      setTestSender(typeof sample.sender === 'string' ? sample.sender : '');
      setTestSource(sample.source === 'email' ? 'email' : 'webhook');
      setSubTab('test');
    } catch {
      // Storage can be disabled. Keep the built-in example in that case.
    }
  }, []);
  const [sampleNameInput, setSampleNameInput] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    status: string;
    message?: string;
    duplicate?: boolean;
    engine: UniversalParserEngineResult;
    normalized?: UniversalParsedTransaction;
    legacy_parsed: ParsedTransactionResult;
    stages?: NotificationPipelineStages;
    ai_prompts?: {
      classifier_system: string;
      classifier_user: string;
      rule_generator: string;
    };
  } | null>(null);

  // Saved Samples Batch Check & Logs
  const [batchResults, setBatchResults] = useState<
    Record<string, { matched: boolean; amount: number | null; valid: boolean; rule?: string }>
  >({});
  const [runningBatch, setRunningBatch] = useState(false);
  const [logs, setLogs] = useState<InboundEventRecord[]>([]);
  const [logsStatusFilter, setLogsStatusFilter] = useState<string>('all');
  const [loadingLogs, setLoadingLogs] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getParserConfig();
      setConfig(res.data);
      setOwnerId(res.owner_id || 'default');
      if (res.presets && res.presets.length > 0) setPresets(res.presets);
      if (res.ai_status) {
        setAiStatus(res.ai_status);
        if (!didInitAiModeRef.current) {
          didInitAiModeRef.current = true;
          setTestAiMode(res.ai_status.ai_fallback_enabled ? 'force' : 'auto');
        }
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được cấu hình Parser', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const loadLogs = useCallback(async () => {
    setLoadingLogs(true);
    try {
      const res = await api.getParserLogs({
        status: logsStatusFilter === 'all' ? undefined : logsStatusFilter,
        limit: 50,
      });
      setLogs(res.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được nhật ký Parser', 'error');
    } finally {
      setLoadingLogs(false);
    }
  }, [logsStatusFilter, notify]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, refreshTrigger]);

  useEffect(() => {
    if (subTab === 'logs') void loadLogs();
  }, [subTab, loadLogs]);

  const sortedRules = useMemo(
    () => [...config.rules].sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name)),
    [config.rules],
  );

  const enabledRulesCount = useMemo(
    () => config.rules.filter((r) => r.enabled).length,
    [config.rules],
  );

  const regexSafetyPreview = useMemo(() => {
    if (draft.mode === 'regex') {
      return validateSafeRegex(draft.regex_pattern);
    }
    if (draft.mode === 'template') {
      const compiled = compileTemplateToRegex(draft.template_pattern);
      if (!compiled.ok) {
        return { safe: false, normalizedPattern: '', error: compiled.error };
      }
      return { safe: true, normalizedPattern: compiled.pattern };
    }
    const previewPat = compileBuilderPreviewRegex(draft.builder_fields);
    if (!previewPat) {
      return {
        safe: false,
        normalizedPattern: '',
        error: 'Hãy thêm ít nhất một trường dữ liệu cho Rule Builder',
      };
    }
    return { safe: true, normalizedPattern: previewPat };
  }, [draft.mode, draft.regex_pattern, draft.template_pattern, draft.builder_fields]);

  const draftLivePreview = useMemo(() => {
    if (!editingOpen || !editorSampleText.trim()) return null;
    const sanitized = sanitizeUniversalParserRuleInput(
      { ...draftToApiPayload(draft), name: draft.name.trim() || 'Bản nháp đang soạn' },
      null,
      ownerId,
    );
    if (sanitized.error || !sanitized.rule) {
      return { error: sanitized.error || 'Quy tắc chưa hợp lệ', result: null };
    }
    const result = runUniversalParserEngine({
      payload: editorSampleText,
      source: editorSampleSource,
      sender: editorSampleSender,
      ownerId,
      config,
      draftRule: sanitized.rule,
      extractOrderFn: previewOrderHint,
    });
    return { error: null, result };
  }, [editingOpen, editorSampleText, editorSampleSource, editorSampleSender, draft, ownerId, config]);

  const aiPromptText = useMemo(
    () =>
      buildAiRuleGeneratorPrompt({
        sampleText: aiSampleText,
        source: aiSource,
        sender: aiSender,
      }),
    [aiSampleText, aiSource, aiSender],
  );

  const aiParsedPreview = useMemo(() => {
    if (!aiReplyText.trim()) return null;
    return parseAiGeneratedParserPayload(aiReplyText, ownerId);
  }, [aiReplyText, ownerId]);

  const aiInstantDryRun = useMemo(() => {
    if (!aiParsedPreview?.ok || aiParsedPreview.rules.length === 0 || !aiSampleText.trim()) {
      return null;
    }
    return runUniversalParserEngine({
      payload: aiSampleText,
      source: aiSource,
      sender: aiSender,
      ownerId,
      config: {
        ...config,
        builtin_fallback_enabled: false,
        rules: aiParsedPreview.rules.map((r) => ({ ...r, enabled: true })),
      },
      extractOrderFn: previewOrderHint,
    });
  }, [aiParsedPreview, aiSampleText, aiSource, aiSender, ownerId, config]);

  const handleLoadAiRuleIntoEditor = () => {
    if (!aiParsedPreview?.ok || aiParsedPreview.rules.length === 0) return;
    setDraft({ ...ruleToDraft(aiParsedPreview.rules[0]), id: undefined });
    setEditorSampleText(aiSampleText);
    setEditorSampleSource(aiSource);
    setEditorSampleSender(aiSender);
    setEditingOpen(true);
    setSubTab('rules');
    notify('Đã nạp cấu hình từ AI vào trình tạo quy tắc');
  };

  const handleTestAiOnServer = async () => {
    if (!aiParsedPreview?.ok || aiParsedPreview.rules.length === 0) return;
    const firstRule = aiParsedPreview.rules[0];
    const nextDraft = { ...ruleToDraft(firstRule), id: undefined };
    setDraft(nextDraft);
    setTestRawMessage(aiSampleText);
    setTestSource(aiSource);
    setTestSender(aiSender);
    setTestMode('draft');
    setSubTab('test');
    if (!aiSampleText.trim()) return;
    setTesting(true);
    try {
      const res = await api.testParser({
        raw_message: aiSampleText,
        source: aiSource,
        sender: aiSender,
        ai_mode: aiStatus?.ai_fallback_enabled ? 'force' : 'auto',
        draft_rule: draftToApiPayload(nextDraft),
        commit: false,
      });
      setTestResult(res.data);
      notify(
        res.data.engine.matched
          ? 'Đã đối chiếu server: quy tắc AI khớp mẫu kiểm thử!'
          : 'Server chưa khớp mẫu — hãy kiểm tra lại Regex hoặc nhờ AI chỉnh lại',
        res.data.engine.matched ? 'ok' : 'info',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi chạy thử quy tắc từ AI', 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleGenerateRuleWithWorkersAi = async (overrideSample?: {
    text: string;
    source: string;
    sender: string;
  }) => {
    const sampleText = (overrideSample?.text ?? aiSampleText).trim();
    const sampleSource = overrideSample?.source ?? aiSource;
    const sampleSender = overrideSample?.sender ?? aiSender;
    if (!sampleText) {
      notify('Vui lòng nhập hoặc chọn thông báo mẫu trước khi chạy AI', 'error');
      return;
    }
    if (overrideSample) {
      setAiSampleText(overrideSample.text);
      setAiSource(overrideSample.source);
      setAiSender(overrideSample.sender);
      setSubTab('ai');
    }
    setGeneratingAiRule(true);
    setAiGenMeta(null);
    try {
      const res = await api.generateParserRuleWithAi({
        sample_text: sampleText,
        source: sampleSource,
        sender: sampleSender,
        save: false,
      });
      setAiGenMeta({
        model: res.data.model_used,
        provider: res.data.provider_used,
        latencyMs: res.data.latency_ms,
        promptUsed: res.data.prompt_used,
        error: res.data.error,
      });
      if (res.data.raw_reply || res.data.rules.length > 0) {
        setAiReplyText(res.data.raw_reply || JSON.stringify({ rules: res.data.rules }, null, 2));
      }
      if (res.data.ok) {
        notify(`Cloudflare Workers AI (${res.data.model_used}) đã tạo ${res.data.rules.length} quy tắc an toàn ReDoS!`);
      } else {
        notify(res.data.error || 'Workers AI chưa tạo được quy tắc hợp lệ', 'error');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi gọi Workers AI tạo quy tắc', 'error');
    } finally {
      setGeneratingAiRule(false);
    }
  };

  const handleToggleWorkersAiFallback = async () => {
    if (!aiStatus) return;
    const nextVal = !aiStatus.ai_fallback_enabled;
    setSaving(true);
    try {
      await api.updateSettings({ ai_fallback_enabled: nextVal });
      setAiStatus((prev) => (prev ? { ...prev, ai_fallback_enabled: nextVal } : prev));
      setTestAiMode(nextVal ? 'force' : 'off');
      notify(
        nextVal
          ? 'Đã bật Cloudflare Workers AI Fallback (Phòng Kiểm thử tự động đi qua Workers AI)'
          : 'Đã tắt Cloudflare Workers AI Fallback (chỉ dùng Regex Engine)',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật trạng thái Workers AI thất bại', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleApplyAiRulesNow = async () => {
    if (!aiParsedPreview?.ok || aiParsedPreview.rules.length === 0) return;
    setApplyingAi(true);
    try {
      for (const r of aiParsedPreview.rules) {
        const payload = draftToApiPayload({ ...ruleToDraft(r), id: undefined });
        await api.createParserRule(payload);
      }
      await loadConfig();
      setAiReplyText('');
      setSubTab('rules');
      notify(`Đã áp dụng & lưu ${aiParsedPreview.rules.length} quy tắc từ AI!`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Áp dụng quy tắc từ AI thất bại', 'error');
    } finally {
      setApplyingAi(false);
    }
  };

  const handleToggleBuiltinFallback = async () => {
    setSaving(true);
    try {
      const res = await api.saveParserConfig({
        builtin_fallback_enabled: !config.builtin_fallback_enabled,
      });
      setConfig(res.data);
      notify(
        res.data.builtin_fallback_enabled
          ? 'Đã bật Fallback về bộ tách ngân hàng VN mặc định'
          : 'Đã tắt Fallback mặc định (chỉ chạy bộ quy tắc tự tạo)',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật cấu hình thất bại', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      notify('Vui lòng nhập tên quy tắc', 'error');
      return;
    }
    if (!regexSafetyPreview.safe) {
      notify(regexSafetyPreview.error || 'Biểu thức quy tắc không hợp lệ', 'error');
      return;
    }
    setSaving(true);
    try {
      const payload = draftToApiPayload(draft);
      if (draft.id) {
        await api.updateParserRule(draft.id, payload);
        notify(`Đã lưu "${draft.name}" (tạo phiên bản mới)`);
      } else {
        await api.createParserRule(payload);
        notify(`Đã tạo quy tắc "${draft.name}"`);
      }
      setEditingOpen(false);
      await loadConfig();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu quy tắc thất bại', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleRule = async (rule: UniversalParserRule) => {
    try {
      const res = await api.toggleParserRule(rule.id, !rule.enabled);
      setConfig((prev) => ({
        ...prev,
        rules: prev.rules.map((r) => (r.id === rule.id ? res.data : r)),
      }));
      notify(res.data.enabled ? `Đã bật "${rule.name}"` : `Đã tắt "${rule.name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không đổi được trạng thái quy tắc', 'error');
    }
  };

  const handleRestoreVersion = async (ruleId: string, version: number) => {
    try {
      const res = await api.restoreParserRuleVersion(ruleId, version);
      setConfig((prev) => ({
        ...prev,
        rules: prev.rules.map((r) => (r.id === ruleId ? res.data : r)),
      }));
      notify(`Đã khôi phục v${version} (tạo bản mới v${res.data.version})`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Khôi phục phiên bản thất bại', 'error');
    }
  };

  const handleDeleteRule = async (rule: UniversalParserRule) => {
    if (!window.confirm(`Xóa quy tắc "${rule.name}"?`)) return;
    try {
      await api.deleteParserRule(rule.id);
      setConfig((prev) => ({ ...prev, rules: prev.rules.filter((r) => r.id !== rule.id) }));
      notify(`Đã xóa quy tắc "${rule.name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xóa quy tắc thất bại', 'error');
    }
  };

  const handleExportConfigJson = () => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `universal-parser-${ownerId}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify('Đã xuất file JSON cấu hình Parser');
  };

  const handleImportConfigJson = async () => {
    try {
      const parsed = JSON.parse(importJsonText) as Partial<UniversalParserConfig>;
      setSaving(true);
      const res = await api.saveParserConfig({
        builtin_fallback_enabled: parsed.builtin_fallback_enabled,
        rules: Array.isArray(parsed.rules) ? parsed.rules : undefined,
        saved_samples: Array.isArray(parsed.saved_samples) ? parsed.saved_samples : undefined,
      });
      setConfig(res.data);
      setImportOpen(false);
      setImportJsonText('');
      notify(`Đã nhập ${res.data.rules.length} quy tắc và ${res.data.saved_samples.length} mẫu`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'File JSON cấu hình không hợp lệ', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleRunTest = async (commit = false) => {
    if (!testRawMessage.trim()) {
      notify('Vui lòng nhập hoặc dán nội dung thông báo mẫu', 'error');
      return;
    }
    setTesting(true);
    try {
      let draftPayload: Record<string, unknown> | null = null;
      if (testMode === 'draft') {
        const nextName = draft.name.trim() || 'Draft Rule Preview';
        draftPayload = draftToApiPayload({ ...draft, name: nextName });
      }
      const res = await api.testParser({
        raw_message: testRawMessage,
        source: testSource,
        sender: testSender,
        ai_mode: testAiMode,
        draft_rule: draftPayload,
        commit,
      });
      setTestResult(res.data);
      const validFinal = res.data.stages?.validation_and_dedupe.valid ?? res.data.engine.matched;
      if (commit) {
        if (res.data.status === 'processed') {
          notify('Đã ghi nhận giao dịch vào sổ thành công!');
          onTransactionCreated();
        } else if (res.data.status === 'duplicate') {
          notify('Giao dịch trùng lặp (đã phát hiện dedupe)', 'info');
        } else {
          notify(res.data.message || 'Không tạo giao dịch vì dữ liệu không hợp lệ', 'error');
        }
      } else {
        notify(
          validFinal
            ? res.data.stages?.workers_ai.used_ai
              ? `Đã test thực tế qua Regex + Workers AI (${res.data.stages.workers_ai.model})`
              : 'Đã kiểm thử: khớp cấu trúc giao dịch hợp lệ'
            : res.data.stages?.workers_ai.used_ai
              ? 'Workers AI xác định không phải biến động số dư (quảng cáo/rác)'
              : 'Chưa khớp quy tắc nào — kiểm tra lại mẫu/Regex hoặc bật Workers AI',
          validFinal ? 'ok' : 'info',
        );
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi kiểm thử Parser', 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleSaveSample = async () => {
    if (!testRawMessage.trim()) {
      notify('Nhập thông báo trước khi lưu mẫu', 'error');
      return;
    }
    try {
      const name =
        sampleNameInput.trim() ||
        `${testSource.toUpperCase()} ${testSender || 'Sample'} (${new Date().toLocaleTimeString('vi-VN')})`;
      const res = await api.createParserSample({
        name,
        source: testSource,
        sender: testSender,
        rawMessage: testRawMessage,
        expectedAmount: testResult?.engine.normalized.amount ?? null,
      });
      setConfig((prev) => ({
        ...prev,
        saved_samples: [res.data, ...prev.saved_samples],
      }));
      setSampleNameInput('');
      notify(`Đã lưu mẫu "${res.data.name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu mẫu thất bại', 'error');
    }
  };

  const handleRunAllSamples = async () => {
    if (config.saved_samples.length === 0) return;
    setRunningBatch(true);
    const next: Record<string, { matched: boolean; amount: number | null; valid: boolean; rule?: string }> = {};
    try {
      for (const s of config.saved_samples) {
        const res = await api.testParser({
          raw_message: s.rawMessage,
          source: s.source,
          sender: s.sender,
          ai_mode: aiStatus?.ai_fallback_enabled ? 'auto' : 'off',
          commit: false,
        });
        next[s.id] = {
          matched: res.data.engine.matched,
          amount: res.data.normalized?.amount ?? res.data.engine.normalized.amount,
          valid: res.data.stages?.validation_and_dedupe.valid ?? res.data.engine.validation.valid,
          rule:
            res.data.engine.matched_rule?.name ||
            (res.data.stages?.workers_ai.used_ai
              ? `Workers AI (${res.data.stages.workers_ai.model})`
              : res.data.engine.used_builtin_fallback
                ? 'Fallback mặc định'
                : undefined),
        };
      }
      setBatchResults(next);
      notify(`Đã chạy kiểm thử hàng loạt ${config.saved_samples.length} mẫu`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi chạy thử hàng loạt', 'error');
    } finally {
      setRunningBatch(false);
    }
  };

  const handleDeleteSample = async (id: string) => {
    try {
      await api.deleteParserSample(id);
      setConfig((prev) => ({
        ...prev,
        saved_samples: prev.saved_samples.filter((s) => s.id !== id),
      }));
      notify('Đã xóa mẫu kiểm thử');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xóa mẫu thất bại', 'error');
    }
  };

  const addMappingPair = () => {
    const k = newMapKey.trim();
    if (!k) return;
    setDraft((prev) => ({
      ...prev,
      field_mappings: { ...prev.field_mappings, [k]: newMapField },
    }));
  };

  const updateBuilderRow = (idx: number, patch: Partial<BuilderFieldExtractor>) => {
    setDraft((prev) => ({
      ...prev,
      builder_fields: prev.builder_fields.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    }));
  };

  const toggleSource = (srcId: string) => {
    setDraft((prev) => {
      if (srcId === '*') return { ...prev, sources: ['*'] };
      const withoutWild = prev.sources.filter((s) => s !== '*');
      const exists = withoutWild.includes(srcId);
      const next = exists ? withoutWild.filter((s) => s !== srcId) : [...withoutWild, srcId];
      return { ...prev, sources: next.length > 0 ? next : ['*'] };
    });
  };

  const toggleRequiredField = (field: UniversalFieldName) => {
    setDraft((prev) => {
      const exists = prev.required_fields.includes(field);
      return {
        ...prev,
        required_fields: exists
          ? prev.required_fields.filter((f) => f !== field)
          : [...prev.required_fields, field],
      };
    });
  };

  const openPresetDraft = (p: Partial<UniversalParserRule>) => {
    setDraft(ruleToDraft(p));
    if (p.mode === 'builder') {
      setEditorSampleText(BUILTIN_QUICK_SAMPLES[3].text);
      setEditorSampleSource('android_notification');
      setEditorSampleSender('VCB Digibank');
    } else if (p.sources?.includes('telegram')) {
      setEditorSampleText(BUILTIN_QUICK_SAMPLES[2].text);
      setEditorSampleSource('telegram');
      setEditorSampleSender('PayBot');
    } else {
      setEditorSampleText(BUILTIN_QUICK_SAMPLES[0].text);
      setEditorSampleSource('android_notification');
      setEditorSampleSender('ACB ONE');
    }
    setEditingOpen(true);
    setSubTab('rules');
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const universalEndpointUrl = `${origin}/api/ingest/universal`;
  const universalIngestCurl = `curl -X POST "${universalEndpointUrl}?source=telegram" \\\n  -H "Content-Type: application/json" \\\n  -H "X-Api-Key: <INGEST_API_KEY>" \\\n  -d '{"sender":"PayBot","message":"TG PAY +250,000 VND ID:TG998811 ND:DH1024 thanh toan"}'`;

  return (
    <div>
      {/* Page Header & 4-Mode Navigation */}
      <header className="page-header">
        <div>
          <h1>Quy tắc tách tin ngân hàng</h1>
          <p>
            Chọn mẫu có sẵn hoặc tạo quy tắc để nhận biết số tiền, tài khoản và mã đơn trong thông báo ngân hàng.
          </p>
        </div>
        <div className="segmented up-tab-nav" role="tablist" aria-label="Chế độ Universal Parser">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'rules'}
            className={subTab === 'rules' ? 'is-active' : ''}
            onClick={() => setSubTab('rules')}
          >
            <Layers size={14} aria-hidden="true" />
            <span>Quy tắc ({config.rules.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'ai'}
            className={subTab === 'ai' ? 'is-active' : ''}
            onClick={() => setSubTab('ai')}
          >
            <Wand2 size={14} aria-hidden="true" />
            <span>Trợ lý AI tạo nhanh</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'test'}
            className={subTab === 'test' ? 'is-active' : ''}
            onClick={() => setSubTab('test')}
          >
            <FlaskConical size={14} aria-hidden="true" />
            <span>Phòng Kiểm thử</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'logs'}
            className={subTab === 'logs' ? 'is-active' : ''}
            onClick={() => setSubTab('logs')}
          >
            <History size={14} aria-hidden="true" />
            <span>Mẫu lưu &amp; Nhật ký</span>
          </button>
        </div>
      </header>

      {/* Top 3-Cell Status & Actions Strip */}
      <section className="pipeline-strip up-toolbar-strip" aria-label="Trạng thái bộ tách tin đa nguồn">
        <div className="pipeline-step">
          <div className="pipeline-step-head">
            <span>
              <strong className="tabular">{enabledRulesCount}</strong> / {config.rules.length} quy tắc đang bật
            </span>
            <span className="badge badge-info">
              <ShieldCheck size={12} aria-hidden="true" />
              Giới hạn xử lý 25 ms
            </span>
          </div>
          <div className="up-action-cluster">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setDraft(emptyDraft());
                setEditingOpen(true);
                setSubTab('rules');
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>Tạo quy tắc</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setSubTab('ai')}
            >
              <Wand2 size={14} aria-hidden="true" />
              <span>Phân tích bằng AI</span>
            </button>
          </div>
        </div>

        <div className="pipeline-step">
          <div className="pipeline-step-head">
            <span>Fallback Ngân hàng VN</span>
            <RuleSwitch
              checked={config.builtin_fallback_enabled}
              disabled={saving}
              label="Bật hoặc tắt Fallback ngân hàng VN mặc định"
              onToggle={() => void handleToggleBuiltinFallback()}
            />
          </div>
          <div className="pipeline-step-meta" style={{ gap: 6, flexWrap: 'wrap' }}>
            <span>
              {config.builtin_fallback_enabled
                ? 'Tự thử ACB, VCB, TCB, MB... khi quy tắc riêng không khớp'
                : 'Chỉ chạy danh sách quy tắc tùy chỉnh của bạn'}
            </span>
            <span className="badge badge-neutral">Bộ quy tắc: {ownerId === 'default' ? 'Mặc định' : ownerId}</span>
          </div>
          {aiStatus && (
            <div
              className="up-inline-row"
              style={{
                justifyContent: 'space-between',
                marginTop: 4,
                paddingTop: 6,
                borderTop: '1px dashed var(--border-subtle)',
              }}
            >
              <span style={{ fontSize: 12.5, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Bot size={13} aria-hidden="true" />
                <span>Cloudflare Workers AI</span>
                <span className={`badge ${aiStatus.ai_runtime_available ? 'badge-success' : 'badge-warning'}`}>
                  {aiStatus.ai_runtime_available ? 'AI sẵn sàng' : 'Chưa kết nối AI'}
                </span>
              </span>
              <RuleSwitch
                checked={aiStatus.ai_fallback_enabled}
                disabled={saving}
                label="Bật hoặc tắt Cloudflare Workers AI Fallback"
                onToggle={() => void handleToggleWorkersAiFallback()}
              />
            </div>
          )}
        </div>

        <div className="pipeline-step">
          <div className="pipeline-step-head">
            <span>Cổng nhận đa nguồn</span>
            <CopyChip value={universalEndpointUrl} displayValue="/api/ingest/universal" label="URL cổng nhận" />
          </div>
          <div className="up-action-cluster">
            <button type="button" className="btn btn-sm" onClick={handleExportConfigJson}>
              <Download size={13} aria-hidden="true" />
              <span>Xuất JSON</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setImportJsonText(JSON.stringify(config, null, 2));
                setImportOpen((v) => !v);
              }}
            >
              <Upload size={13} aria-hidden="true" />
              <span>Nhập JSON</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              title="Làm mới cấu hình"
              aria-label="Làm mới cấu hình"
              onClick={() => void loadConfig()}
              disabled={loading}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* JSON Import Drawer Panel */}
      {importOpen && (
        <section className="panel up-toolbar-strip">
          <div className="panel-header">
            <div>
              <h2>Nhập / Khôi phục cấu hình từ JSON</h2>
              <p className="panel-sub">Dán nội dung file backup `universal-parser-*.json` để khôi phục đồng bộ quy tắc và mẫu test.</p>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => setImportOpen(false)}>
              <X size={14} aria-hidden="true" />
              <span>Đóng</span>
            </button>
          </div>
          <div className="panel-body up-stack-sm">
            <label className="field">
              <span className="field-label">Dữ liệu JSON cấu hình</span>
              <textarea
                rows={8}
                className="textarea mono"
                value={importJsonText}
                onChange={(e) => setImportJsonText(e.target.value)}
              />
            </label>
            <div className="up-action-cluster">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving}
                onClick={() => void handleImportConfigJson()}
              >
                <FileJson size={14} aria-hidden="true" />
                <span>Áp dụng cấu hình JSON</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* TAB 1: RULES & SIDE-BY-SIDE BUILDER WORKBENCH */}
      {subTab === 'rules' && (
        <div className="up-stack">
          {/* Quick Presets Strip */}
          <div className="up-preset-strip">
            <div className="up-inline-row">
              <span className="field-label">Mẫu quy tắc nhanh:</span>
              <div className="chip-group">
                {presets.map((p, idx) => (
                  <button
                    key={`${p.name || 'preset'}-${idx}`}
                    type="button"
                    className="filter-chip"
                    onClick={() => openPresetDraft(p)}
                  >
                    <Sparkles size={12} aria-hidden="true" />
                    <span>{p.name}</span>
                  </button>
                ))}
              </div>
            </div>
            {!editingOpen && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setDraft(emptyDraft());
                  setEditingOpen(true);
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>Mở trình tạo quy tắc</span>
              </button>
            )}
          </div>

          {/* Rule Editor + Live Side-by-Side Preview */}
          {editingOpen && (
            <div className="up-workbench">
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h2>{draft.id ? `Chỉnh sửa: ${draft.name}` : 'Tạo quy tắc Parser mới'}</h2>
                    <p className="panel-sub">
                      Gõ bên trái, kết quả tách dữ liệu cập nhật tức thì ở cột bên phải.
                    </p>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => setEditingOpen(false)}>
                    <X size={14} aria-hidden="true" />
                    <span>Đóng</span>
                  </button>
                </div>

                <form className="panel-body up-stack" onSubmit={(e) => void handleSaveRule(e)}>
                  <div className="form-grid">
                    <label className="field">
                      <span className="field-label">Tên quy tắc *</span>
                      <input
                        type="text"
                        required
                        className="input"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        placeholder="VD: ACB App Push Biến động"
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Loại giao dịch (Chiều tiền)</span>
                      <select
                        className="select"
                        value={draft.direction_mode}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            direction_mode: e.target.value as UniversalDirectionMode,
                          })
                        }
                      >
                        <option value="auto">Tự động nhận diện (+/-, nhận/chi)</option>
                        <option value="in">Tiền vào (IN)</option>
                        <option value="out">Tiền ra (OUT)</option>
                      </select>
                    </label>
                  </div>

                  {/* Sources Selection */}
                  <div className="field">
                    <span className="field-label">Nguồn thông báo áp dụng</span>
                    <div className="chip-group">
                      {KNOWN_SOURCES.map((src) => {
                        const active = draft.sources.includes(src.id);
                        return (
                          <button
                            key={src.id}
                            type="button"
                            className={`filter-chip${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            onClick={() => toggleSource(src.id)}
                          >
                            {src.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 3 Parser Mode Cards */}
                  <div className="field">
                    <span className="field-label">Cách trích xuất dữ liệu</span>
                    <div className="up-mode-grid" role="radiogroup" aria-label="Chế độ trích xuất">
                      {MODE_OPTIONS.map((opt) => {
                        const active = draft.mode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`up-mode-card${active ? ' is-active' : ''}`}
                            onClick={() => setDraft({ ...draft, mode: opt.value })}
                          >
                            <div className="up-mode-card-head">
                              <span>{opt.title}</span>
                              <span className={`badge ${active ? 'badge-brand' : 'badge-neutral'}`}>{opt.badge}</span>
                            </div>
                            <div className="up-mode-card-desc">{opt.desc}</div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Mode: Template */}
                  {draft.mode === 'template' && (
                    <div className="up-stack-sm">
                      <label className="field">
                        <span className="field-label">Mẫu thông báo (chèn biến vào đúng vị trí dữ liệu thay đổi)</span>
                        <textarea
                          rows={3}
                          className="textarea mono"
                          value={draft.template_pattern}
                          onChange={(e) => setDraft({ ...draft, template_pattern: e.target.value })}
                          placeholder="VD: ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}"
                        />
                      </label>
                      <div className="up-token-bar">
                        <span className="field-hint">Chèn nhanh biến:</span>
                        {TEMPLATE_TOKENS.map((tok) => (
                          <button
                            key={tok}
                            type="button"
                            className="up-token-btn"
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                template_pattern: `${prev.template_pattern}${tok}`,
                              }))
                            }
                          >
                            {tok}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Mode: Rule Builder */}
                  {draft.mode === 'builder' && (
                    <div className="up-stack-sm">
                      <div className="up-inline-row" style={{ justifyContent: 'space-between' }}>
                        <span className="field-label">Danh sách trường cắt theo nhãn tiền tố / hậu tố</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              builder_fields: [
                                ...prev.builder_fields,
                                { field: 'description', prefix: 'ND:', suffix: '\n', kind: 'line', required: false },
                              ],
                            }))
                          }
                        >
                          <Plus size={13} aria-hidden="true" />
                          <span>Thêm dòng</span>
                        </button>
                      </div>
                      {draft.builder_fields.map((row, idx) => (
                        <div key={idx} className="up-builder-row">
                          <select
                            className="select"
                            aria-label="Trường dữ liệu"
                            value={row.field}
                            onChange={(e) =>
                              updateBuilderRow(idx, { field: e.target.value as UniversalFieldName })
                            }
                          >
                            {FIELD_OPTIONS.map((f) => (
                              <option key={f.value} value={f.value}>
                                {f.label}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            className="input"
                            aria-label="Tiền tố"
                            value={row.prefix}
                            onChange={(e) => updateBuilderRow(idx, { prefix: e.target.value })}
                            placeholder="Tiền tố (Số tiền:)"
                          />
                          <input
                            type="text"
                            className="input"
                            aria-label="Hậu tố"
                            value={row.suffix}
                            onChange={(e) => updateBuilderRow(idx, { suffix: e.target.value })}
                            placeholder="Hậu tố (VND)"
                          />
                          <select
                            className="select"
                            aria-label="Kiểu giá trị"
                            value={row.kind}
                            onChange={(e) =>
                              updateBuilderRow(idx, {
                                kind: e.target.value as BuilderFieldExtractor['kind'],
                              })
                            }
                          >
                            <option value="amount">Số tiền</option>
                            <option value="digits">Chỉ chữ số</option>
                            <option value="token">Mã / Số</option>
                            <option value="datetime">Ngày giờ</option>
                            <option value="line">Hết dòng</option>
                          </select>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                builder_fields: prev.builder_fields.filter((_, i) => i !== idx),
                              }))
                            }
                            aria-label="Xóa dòng trích xuất"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Mode: Regex */}
                  {draft.mode === 'regex' && (
                    <div className="up-stack-sm">
                      <label className="field">
                        <span className="field-label">Biểu thức Regex (dùng Named Capture Groups `(?&lt;amount&gt;...)`)</span>
                        <textarea
                          rows={3}
                          className="textarea mono"
                          value={draft.regex_pattern}
                          onChange={(e) => setDraft({ ...draft, regex_pattern: e.target.value })}
                          placeholder="VD: PAY\s+(?<amount>[+-]?[\d.,]+)\s+(?<currency>VND|USD)\s+ID:(?<transactionId>[A-Z0-9]+)"
                        />
                      </label>
                      <div className="up-token-bar">
                        <span className="field-hint">Chèn nhóm chuẩn:</span>
                        {REGEX_SNIPPETS.map((item) => (
                          <button
                            key={item.label}
                            type="button"
                            className="up-token-btn"
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                regex_pattern: prev.regex_pattern
                                  ? `${prev.regex_pattern}${item.snippet}`
                                  : item.snippet,
                              }))
                            }
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>

                      <details className="up-details">
                        <summary>Ánh xạ nhóm thủ công (`1`, `2` hoặc tên nhóm riêng sang trường chuẩn)</summary>
                        <div className="up-details-body">
                          <div className="up-inline-row">
                            <input
                              type="text"
                              className="input"
                              value={newMapKey}
                              onChange={(e) => setNewMapKey(e.target.value)}
                              placeholder="Số/tên nhóm (VD: 1)"
                              style={{ width: 150 }}
                            />
                            <select
                              className="select"
                              value={newMapField}
                              onChange={(e) => setNewMapField(e.target.value as UniversalFieldName)}
                              style={{ flex: 1, minWidth: 180 }}
                            >
                              {FIELD_OPTIONS.map((f) => (
                                <option key={f.value} value={f.value}>
                                  {f.label}
                                </option>
                              ))}
                            </select>
                            <button type="button" className="btn btn-sm" onClick={addMappingPair}>
                              <Plus size={13} aria-hidden="true" />
                              <span>Thêm ánh xạ</span>
                            </button>
                          </div>
                          {Object.keys(draft.field_mappings).length > 0 && (
                            <div className="chip-group">
                              {Object.entries(draft.field_mappings).map(([k, v]) => (
                                <span key={k} className="badge badge-neutral">
                                  <code>{k}</code> → <strong>{v}</strong>
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    style={{ border: 0, cursor: 'pointer', padding: '0 2px', display: 'inline-flex' }}
                                    onClick={() =>
                                      setDraft((prev) => {
                                        const copy = { ...prev.field_mappings };
                                        delete copy[k];
                                        return { ...prev, field_mappings: copy };
                                      })
                                    }
                                    aria-label={`Xóa ánh xạ ${k}`}
                                  >
                                    <X size={12} aria-hidden="true" />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </details>
                    </div>
                  )}

                  {/* ReDoS & Rust Engine Validation Bar */}
                  <div
                    className={`notice ${regexSafetyPreview.safe ? 'notice-success' : 'notice-danger'}`}
                    style={{ marginBottom: 0, flexDirection: 'column', gap: 6 }}
                  >
                    <div className="up-inline-row" style={{ gap: 6, fontWeight: 600, fontSize: 13 }}>
                      {regexSafetyPreview.safe ? (
                        <>
                          <CheckCircle2 size={15} aria-hidden="true" />
                          <span>Biểu thức an toàn ReDoS &amp; tương thích JavaScript + Rust WASM</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={15} aria-hidden="true" />
                          <span>{regexSafetyPreview.error}</span>
                        </>
                      )}
                    </div>
                    {regexSafetyPreview.normalizedPattern && (
                      <code style={{ fontSize: 11.5, wordBreak: 'break-all', opacity: 0.9 }}>
                        {regexSafetyPreview.normalizedPattern}
                      </code>
                    )}
                  </div>

                  {/* Advanced Filters & Required Fields Accordion */}
                  <details className="up-details">
                    <summary>
                      <span>Tùy chọn lọc từ khóa, độ ưu tiên &amp; trường bắt buộc</span>
                      <span className="badge badge-neutral">Ưu tiên #{draft.priority} · {draft.currency}</span>
                    </summary>
                    <div className="up-details-body">
                      <div className="form-grid-3">
                        <label className="field">
                          <span className="field-label">Độ ưu tiên (lớn chạy trước)</span>
                          <input
                            type="number"
                            className="input"
                            min={-1000}
                            max={10000}
                            value={draft.priority}
                            onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Tiền tệ mặc định</span>
                          <input
                            type="text"
                            className="input"
                            maxLength={8}
                            value={draft.currency}
                            onChange={(e) => setDraft({ ...draft, currency: e.target.value })}
                            placeholder="VND"
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Lọc người gửi (Sender contains)</span>
                          <input
                            type="text"
                            className="input"
                            maxLength={80}
                            value={draft.sender_filter}
                            onChange={(e) => setDraft({ ...draft, sender_filter: e.target.value })}
                            placeholder="VD: ACB hoặc PayBot"
                          />
                        </label>
                      </div>

                      <div className="form-grid-3">
                        <label className="field">
                          <span className="field-label">Mã ngân hàng (tuỳ chọn)</span>
                          <input
                            type="text"
                            className="input"
                            maxLength={16}
                            value={draft.bank_code}
                            onChange={(e) => setDraft({ ...draft, bank_code: e.target.value })}
                            placeholder="ACB / VCB / MOMO..."
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Tên hiển thị ngân hàng / kênh</span>
                          <input
                            type="text"
                            className="input"
                            maxLength={60}
                            value={draft.bank_name}
                            onChange={(e) => setDraft({ ...draft, bank_name: e.target.value })}
                            placeholder="ACB / Telegram Bot..."
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Nguồn mở rộng khác</span>
                          <input
                            type="text"
                            className="input"
                            value={draft.custom_source}
                            onChange={(e) => setDraft({ ...draft, custom_source: e.target.value })}
                            placeholder="zalo_oa, slack..."
                          />
                        </label>
                      </div>

                      <div className="form-grid">
                        <label className="field">
                          <span className="field-label">Từ khóa bắt buộc phải chứa (dấu phẩy)</span>
                          <input
                            type="text"
                            className="input"
                            value={draft.include_keywords}
                            onChange={(e) => setDraft({ ...draft, include_keywords: e.target.value })}
                            placeholder="VD: TK, So du"
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Từ khóa loại trừ / bỏ qua (dấu phẩy)</span>
                          <input
                            type="text"
                            className="input"
                            value={draft.exclude_keywords}
                            onChange={(e) => setDraft({ ...draft, exclude_keywords: e.target.value })}
                            placeholder="VD: OTP, khuyen mai"
                          />
                        </label>
                      </div>

                      <div className="up-inline-row" style={{ justifyContent: 'space-between' }}>
                        <div className="chip-group">
                          <span className="field-label">Trường bắt buộc:</span>
                          {(['amount', 'transactionId', 'account', 'description', 'balance'] as UniversalFieldName[]).map(
                            (f) => {
                              const active = draft.required_fields.includes(f);
                              return (
                                <button
                                  key={f}
                                  type="button"
                                  className={`filter-chip${active ? ' is-active' : ''}`}
                                  aria-pressed={active}
                                  onClick={() => toggleRequiredField(f)}
                                >
                                  {f}
                                </button>
                              );
                            },
                          )}
                        </div>
                        <label className="up-switch-row" style={{ fontSize: 13 }}>
                          <input
                            type="checkbox"
                            checked={draft.case_insensitive}
                            onChange={(e) => setDraft({ ...draft, case_insensitive: e.target.checked })}
                          />
                          <span>Không phân biệt hoa/thường (`i`)</span>
                        </label>
                      </div>
                    </div>
                  </details>

                  <div className="up-action-cluster">
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={saving || !regexSafetyPreview.safe}
                    >
                      <Save size={15} aria-hidden="true" />
                      <span>{draft.id ? 'Lưu phiên bản mới' : 'Tạo quy tắc'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setTestRawMessage(editorSampleText);
                        setTestSource(editorSampleSource);
                        setTestSender(editorSampleSender);
                        setTestMode('draft');
                        setSubTab('test');
                      }}
                    >
                      <FlaskConical size={15} aria-hidden="true" />
                      <span>Mở trong Phòng Kiểm thử</span>
                    </button>
                  </div>
                </form>
              </section>

              {/* Sticky Right Column: Instant Live Preview while typing */}
              <section className="panel studio-preview-sticky">
                <div className="panel-header">
                  <div>
                    <h2>Xem trước bóc tách tức thì</h2>
                    <p className="panel-sub">Thử trực tiếp bản nháp trên tin nhắn mẫu ngay khi bạn chỉnh sửa.</p>
                  </div>
                  {draftLivePreview?.result && (
                    <span
                      className={`badge ${
                        draftLivePreview.result.matched && draftLivePreview.result.validation.valid
                          ? 'badge-success'
                          : 'badge-danger'
                      }`}
                    >
                      {draftLivePreview.result.matched && draftLivePreview.result.validation.valid
                        ? 'Khớp & Hợp lệ'
                        : 'Chưa khớp mẫu'}
                    </span>
                  )}
                </div>

                <div className="panel-body up-stack-sm">
                  <div className="chip-group">
                    {BUILTIN_QUICK_SAMPLES.map((s) => (
                      <button
                        key={`prev-${s.label}`}
                        type="button"
                        className={`filter-chip${editorSampleText === s.text ? ' is-active' : ''}`}
                        onClick={() => {
                          setEditorSampleText(s.text);
                          setEditorSampleSource(s.source);
                          setEditorSampleSender(s.sender);
                        }}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>

                  <label className="field">
                    <span className="field-label">Thông báo dùng để thử nhanh ({editorSampleSource})</span>
                    <textarea
                      rows={3}
                      className="textarea mono"
                      value={editorSampleText}
                      onChange={(e) => setEditorSampleText(e.target.value)}
                      placeholder="Dán tin nhắn thực tế để xem từng trường tách ra..."
                    />
                  </label>

                  {draftLivePreview?.error ? (
                    <div className="notice notice-danger" style={{ marginBottom: 0 }}>
                      <span>{draftLivePreview.error}</span>
                    </div>
                  ) : draftLivePreview?.result ? (
                    <>
                      <ExtractedSummaryGrid
                        normalized={draftLivePreview.result.normalized}
                        orderId={draftLivePreview.result.order_id}
                      />
                      {!draftLivePreview.result.validation.valid && (
                        <div className="notice notice-warning" style={{ marginBottom: 0 }}>
                          <span>
                            Thiếu / chưa hợp lệ:{' '}
                            <code>
                              {[
                                ...draftLivePreview.result.validation.missing_fields,
                                ...draftLivePreview.result.validation.invalid_fields,
                              ].join(', ') || 'Không khớp biểu thức'}
                            </code>
                          </span>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="field-hint">Nhập thông báo mẫu phía trên để xem kết quả tách dữ liệu.</p>
                  )}
                </div>
              </section>
            </div>
          )}

          {/* Rules List Table */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Danh sách quy tắc đang quản lý ({sortedRules.length})</h2>
                <p className="panel-sub">
                  Chạy theo thứ tự ưu tiên từ cao xuống thấp; tự động chuyển sang quy tắc kế tiếp nếu không khớp hoặc thiếu trường.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setSubTab('ai')}
              >
                <Wand2 size={13} aria-hidden="true" />
                <span>Tạo thêm bằng AI</span>
              </button>
            </div>

            {loading ? (
              <div className="panel-body up-stack-sm">
                <span role="status">Đang tải quy tắc…</span>
                <div className="skeleton" style={{ height: 42 }} />
                <div className="skeleton" style={{ height: 42 }} />
              </div>
            ) : sortedRules.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon">
                  <Layers size={20} aria-hidden="true" />
                </div>
                <h3>Chưa có quy tắc tùy chỉnh nào</h3>
                <p>
                  Hệ thống vẫn đang dùng bộ tách ngân hàng Việt Nam mặc định (nếu bật Fallback). Bạn có thể tạo quy tắc riêng cho Telegram, SMS, Email hoặc dán mẫu để AI tạo giúp.
                </p>
                <div className="up-action-cluster" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      setDraft(emptyDraft());
                      setEditingOpen(true);
                    }}
                  >
                    <Plus size={15} aria-hidden="true" />
                    <span>Tạo quy tắc đầu tiên</span>
                  </button>
                  <button type="button" className="btn" onClick={() => setSubTab('ai')}>
                    <Wand2 size={15} aria-hidden="true" />
                    <span>Dùng Trợ lý AI</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Ưu tiên</th>
                      <th>Tên quy tắc &amp; Nguồn</th>
                      <th>Chế độ &amp; Mẫu bóc tách</th>
                      <th>Trạng thái</th>
                      <th className="align-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedRules.map((r) => (
                      <React.Fragment key={r.id}>
                        <tr className={!r.enabled ? 'up-rule-row-disabled' : ''}>
                          <td className="mono tabular">
                            <span className="badge badge-neutral">#{r.priority}</span>
                          </td>
                          <td>
                            <div style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>{r.name}</div>
                            <div className="chip-group" style={{ marginTop: 4 }}>
                              <span className="badge badge-brand">v{r.version}</span>
                              <span className="badge badge-neutral">
                                {r.direction_mode.toUpperCase()} · {r.currency}
                              </span>
                              {r.sources.map((s) => (
                                <span key={s} className="badge badge-neutral">
                                  {s}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td>
                            <span className="badge badge-info" style={{ marginBottom: 4 }}>
                              {r.mode.toUpperCase()}
                            </span>
                            <div className="up-sample-msg">
                              {r.mode === 'regex' && r.regex_pattern}
                              {r.mode === 'template' && r.template_pattern}
                              {r.mode === 'builder' &&
                                r.builder_fields.map((bf) => `${bf.prefix}[${bf.field}]`).join(' · ')}
                            </div>
                          </td>
                          <td>
                            <div className="up-inline-row" style={{ gap: 8 }}>
                              <RuleSwitch
                                checked={r.enabled}
                                label={`Bật hoặc tắt quy tắc ${r.name}`}
                                onToggle={() => void handleToggleRule(r)}
                              />
                              <span className={`badge ${r.enabled ? 'badge-success' : 'badge-neutral'}`}>
                                {r.enabled ? 'Đang bật' : 'Đã tắt'}
                              </span>
                            </div>
                          </td>
                          <td className="align-right">
                            <div className="up-action-cluster" style={{ justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  setDraft(ruleToDraft(r));
                                  setTestMode('draft');
                                  setSubTab('test');
                                }}
                              >
                                <Play size={13} aria-hidden="true" />
                                <span>Thử</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  setDraft(ruleToDraft(r));
                                  setEditingOpen(true);
                                }}
                              >
                                <Code2 size={13} aria-hidden="true" />
                                <span>Sửa</span>
                              </button>
                              {r.previous_versions.length > 0 && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() =>
                                    setOpenVersionsRuleId((cur) => (cur === r.id ? null : r.id))
                                  }
                                >
                                  <RotateCcw size={13} aria-hidden="true" />
                                  <span>v ({r.previous_versions.length})</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                aria-label={`Xóa quy tắc ${r.name}`}
                                onClick={() => void handleDeleteRule(r)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                        {openVersionsRuleId === r.id && r.previous_versions.length > 0 && (
                          <tr>
                            <td colSpan={5} style={{ background: 'var(--bg-subtle)' }}>
                              <div className="field-label" style={{ marginBottom: 6 }}>
                                Lịch sử phiên bản của "{r.name}"
                              </div>
                              <div className="up-version-list">
                                {r.previous_versions.map((ver) => (
                                  <div key={ver.version} className="up-version-item">
                                    <span>
                                      <strong>v{ver.version}</strong> · {ver.name} · <code>{ver.mode}</code> (ưu tiên {ver.priority})
                                    </span>
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() => void handleRestoreVersion(r.id, ver.version)}
                                    >
                                      <RotateCcw size={12} aria-hidden="true" />
                                      <span>Khôi phục v{ver.version}</span>
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: AI ASSISTANT WIZARD */}
      {subTab === 'ai' && (
        <div className="up-workbench-even">
          {/* Step 1: Sample & Copy AI Prompt */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Bước 1: Dán mẫu tin nhắn &amp; Chép câu lệnh gửi AI</h2>
                <p className="panel-sub">
                  Chọn mẫu thử có sẵn hoặc dán thông báo thật, sau đó gửi câu lệnh đã đóng gói sẵn quy chuẩn ReDoS cho ChatGPT / Claude / Gemini.
                </p>
              </div>
            </div>
            <div className="panel-body up-stack">
              <div className="chip-group">
                {BUILTIN_QUICK_SAMPLES.map((s) => (
                  <button
                    key={`ai-${s.label}`}
                    type="button"
                    className={`filter-chip${aiSampleText === s.text ? ' is-active' : ''}`}
                    onClick={() => {
                      setAiSampleText(s.text);
                      setAiSource(s.source);
                      setAiSender(s.sender);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Nguồn thông báo</span>
                  <select className="select" value={aiSource} onChange={(e) => setAiSource(e.target.value)}>
                    <option value="ios_shortcut">ios_shortcut (iPhone / iOS)</option>
                    <option value="android_notification">android_notification</option>
                    <option value="sms">sms</option>
                    <option value="telegram">telegram</option>
                    <option value="email">email</option>
                    <option value="webhook">webhook</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Người gửi / App / Bot</span>
                  <input
                    type="text"
                    className="input"
                    value={aiSender}
                    onChange={(e) => setAiSender(e.target.value)}
                    placeholder="ACB ONE / PayBot..."
                  />
                </label>
              </div>

              <label className="field">
                <span className="field-label">Thông báo mẫu cần AI phân tích</span>
                <textarea
                  rows={4}
                  className="textarea mono"
                  value={aiSampleText}
                  onChange={(e) => setAiSampleText(e.target.value)}
                  placeholder="Dán 1–3 tin nhắn hoặc thông báo giao dịch mẫu..."
                />
              </label>

              <div className="up-action-cluster" style={{ justifyContent: 'space-between' }}>
                <div className="up-action-cluster">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={generatingAiRule}
                    onClick={() => void handleGenerateRuleWithWorkersAi()}
                  >
                    <Bot size={14} aria-hidden="true" />
                    <span>{generatingAiRule ? 'Đang gọi Workers AI...' : 'Tự sinh Regex bằng Workers AI'}</span>
                  </button>
                  <CopyButton
                    value={aiPromptText}
                    label="câu lệnh phân tích cho AI"
                    text="Sao chép câu lệnh gửi AI"
                    size="sm"
                  />
                </div>
                <div className="up-action-cluster">
                  <a
                    href="https://chatgpt.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <span>ChatGPT</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <a
                    href="https://claude.ai/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <span>Claude</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <a
                    href="https://gemini.google.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <span>Gemini</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                </div>
              </div>

              {aiGenMeta && (
                <div
                  className={`notice ${aiGenMeta.error ? 'notice-warning' : 'notice-success'}`}
                  style={{ marginBottom: 0, flexDirection: 'column', gap: 4 }}
                >
                  <div className="up-inline-row" style={{ gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                    <Bot size={14} aria-hidden="true" />
                    <span>
                      {aiGenMeta.error
                        ? `Workers AI (${aiGenMeta.model}): ${aiGenMeta.error}`
                        : `Workers AI đã sinh Regex qua ${aiGenMeta.provider} (${aiGenMeta.model} · ${aiGenMeta.latencyMs}ms)`}
                    </span>
                  </div>
                </div>
              )}

              <details className="up-details">
                <summary>
                  <span>Xem toàn văn câu lệnh sẽ gửi cho AI (Câu lệnh AI cho AI)</span>
                  <ChevronDown size={15} aria-hidden="true" />
                </summary>
                <div className="up-details-body">
                  <pre className="up-code-block">{aiGenMeta?.promptUsed || aiPromptText}</pre>
                </div>
              </details>
            </div>
          </section>

          {/* Step 2: Paste AI Output & Live Verification + One-Click Save */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Bước 2: Dán kết quả AI &amp; Áp dụng 1 chạm</h2>
                <p className="panel-sub">
                  Dán nguyên đoạn trả lời từ AI (JSON, Markdown code block hoặc Regex). Hệ thống tự kiểm tra ReDoS và chạy thử ngay với mẫu ở Bước 1.
                </p>
              </div>
            </div>
            <div className="panel-body up-stack">
              <label className="field">
                <span className="field-label">Phản hồi từ ChatGPT / Claude / Gemini</span>
                <textarea
                  rows={6}
                  className="textarea mono"
                  value={aiReplyText}
                  onChange={(e) => setAiReplyText(e.target.value)}
                  placeholder={'Dán ```json { "rules": [...] } ``` hoặc Regex chứa (?<amount>...) tại đây...'}
                />
              </label>

              {aiParsedPreview && (
                <div
                  className={`notice ${aiParsedPreview.ok ? 'notice-success' : 'notice-danger'}`}
                  style={{ marginBottom: 0, flexDirection: 'column', gap: 6 }}
                >
                  {aiParsedPreview.ok ? (
                    <>
                      <div className="up-inline-row" style={{ gap: 6, fontWeight: 700, fontSize: 13 }}>
                        <CheckCircle2 size={15} aria-hidden="true" />
                        <span>Nhận diện {aiParsedPreview.rules.length} quy tắc hợp lệ &amp; an toàn ReDoS:</span>
                      </div>
                      {aiParsedPreview.rules.map((r, i) => (
                        <div key={`${r.name}-${i}`} style={{ fontSize: 12.5 }}>
                          <strong>{r.name}</strong> · <code>{r.mode}</code> · ưu tiên #{r.priority} · nguồn:{' '}
                          {r.sources.join(', ')}
                        </div>
                      ))}
                    </>
                  ) : (
                    <div className="up-inline-row" style={{ gap: 6, fontWeight: 600, fontSize: 13 }}>
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>{aiParsedPreview.error}</span>
                    </div>
                  )}
                </div>
              )}

              {aiInstantDryRun && (
                <div className="up-stack-sm">
                  <div className="up-inline-row" style={{ justifyContent: 'space-between' }}>
                    <span className="field-label">Kết quả tách thử tự động trên mẫu Bước 1:</span>
                    <span
                      className={`badge ${
                        aiInstantDryRun.matched && aiInstantDryRun.validation.valid
                          ? 'badge-success'
                          : 'badge-warning'
                      }`}
                    >
                      {aiInstantDryRun.matched && aiInstantDryRun.validation.valid
                        ? 'Khớp & Đầy đủ dữ liệu'
                        : 'Chưa khớp mẫu Bước 1'}
                    </span>
                  </div>
                  <ExtractedSummaryGrid
                    normalized={aiInstantDryRun.normalized}
                    orderId={aiInstantDryRun.order_id}
                  />
                </div>
              )}

              <div className="up-action-cluster">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!aiParsedPreview?.ok || applyingAi}
                  onClick={() => void handleApplyAiRulesNow()}
                >
                  <Save size={15} aria-hidden="true" />
                  <span>Áp dụng &amp; Lưu ngay</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!aiParsedPreview?.ok}
                  onClick={handleLoadAiRuleIntoEditor}
                >
                  <Code2 size={15} aria-hidden="true" />
                  <span>Chỉnh sửa chi tiết</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!aiParsedPreview?.ok || testing}
                  onClick={() => void handleTestAiOnServer()}
                >
                  <FlaskConical size={15} aria-hidden="true" />
                  <span>Mở Phòng Kiểm thử</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: LIVE PARSER TESTING LAB */}
      {subTab === 'test' && (
        <div className="up-workbench-even">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Dữ liệu đầu vào kiểm thử</h2>
                <p className="panel-sub">
                  Dán tin nhắn ngân hàng, Telegram hoặc JSON bất kỳ để chạy thử toàn bộ Engine mà chưa lưu vào sổ.
                </p>
              </div>
            </div>
            <div className="panel-body up-stack">
              <div className="chip-group">
                {BUILTIN_QUICK_SAMPLES.map((s) => (
                  <button
                    key={s.label}
                    type="button"
                    className={`filter-chip${testRawMessage === s.text ? ' is-active' : ''}`}
                    onClick={() => {
                      setTestRawMessage(s.text);
                      setTestSource(s.source);
                      setTestSender(s.sender);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Nguồn (Source)</span>
                  <select className="select" value={testSource} onChange={(e) => setTestSource(e.target.value)}>
                    <option value="ios_shortcut">ios_shortcut (iPhone / iOS)</option>
                    <option value="android_notification">android_notification</option>
                    <option value="sms">sms</option>
                    <option value="telegram">telegram</option>
                    <option value="email">email</option>
                    <option value="webhook">webhook</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Người gửi / App / Bot</span>
                  <input
                    type="text"
                    className="input"
                    value={testSender}
                    onChange={(e) => setTestSender(e.target.value)}
                    placeholder="ACB ONE / PayBot..."
                  />
                </label>
              </div>

              <label className="field">
                <span className="field-label">Nội dung thông báo mẫu *</span>
                <textarea
                  rows={5}
                  className="textarea mono"
                  value={testRawMessage}
                  onChange={(e) => setTestRawMessage(e.target.value)}
                  placeholder="Dán SMS, Email, Telegram text hoặc chuỗi MacroDroid..."
                />
              </label>

              <div className="segmented" role="radiogroup" aria-label="Phạm vi chạy kiểm thử">
                <button
                  type="button"
                  role="radio"
                  aria-checked={testMode === 'all'}
                  className={testMode === 'all' ? 'is-active' : ''}
                  onClick={() => setTestMode('all')}
                >
                  Chạy toàn bộ quy tắc đã lưu + Fallback
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={testMode === 'draft'}
                  className={testMode === 'draft' ? 'is-active' : ''}
                  onClick={() => setTestMode('draft')}
                >
                  Thử riêng bản nháp trong Editor
                </button>
              </div>

              <div className="field">
                <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Bot size={13} aria-hidden="true" />
                  <span>Luồng Cloudflare Workers AI khi kiểm thử</span>
                  {aiStatus && (
                    <span className={`badge ${aiStatus.ai_fallback_enabled ? 'badge-success' : 'badge-neutral'}`}>
                      {aiStatus.ai_fallback_enabled ? 'Đang bật' : 'Đang tắt'}
                    </span>
                  )}
                </span>
                <div className="segmented" role="radiogroup" aria-label="Chế độ Cloudflare Workers AI">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={testAiMode === 'force'}
                    className={testAiMode === 'force' ? 'is-active' : ''}
                    onClick={() => setTestAiMode('force')}
                  >
                    Đi qua Workers AI (Test thực tế)
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={testAiMode === 'auto'}
                    className={testAiMode === 'auto' ? 'is-active' : ''}
                    onClick={() => setTestAiMode('auto')}
                  >
                    Tự động Fallback
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={testAiMode === 'off'}
                    className={testAiMode === 'off' ? 'is-active' : ''}
                    onClick={() => setTestAiMode('off')}
                  >
                    Chỉ Regex
                  </button>
                </div>
              </div>

              <div className="up-action-cluster">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={testing}
                  onClick={() => void handleRunTest(false)}
                >
                  <Play size={14} aria-hidden="true" />
                  <span>Chạy kiểm thử</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={testing}
                  onClick={() => void handleRunTest(true)}
                >
                  <Save size={14} aria-hidden="true" />
                  <span>Ghi giao dịch thật</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setAiSampleText(testRawMessage);
                    setAiSource(testSource);
                    setAiSender(testSender);
                    setSubTab('ai');
                  }}
                >
                  <Wand2 size={14} aria-hidden="true" />
                  <span>Phân tích mẫu này bằng AI</span>
                </button>
              </div>

              <div className="section-divider" style={{ margin: '4px 0' }} />

              <div className="up-inline-row">
                <input
                  type="text"
                  className="input"
                  value={sampleNameInput}
                  onChange={(e) => setSampleNameInput(e.target.value)}
                  placeholder="Đặt tên để lưu mẫu test hồi quy..."
                  style={{ flex: 1, minWidth: 180 }}
                />
                <button type="button" className="btn btn-sm" onClick={() => void handleSaveSample()}>
                  <Plus size={13} aria-hidden="true" />
                  <span>Lưu mẫu</span>
                </button>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Kết quả Pipeline 5 bước &amp; Câu lệnh AI</h2>
                <p className="panel-sub">
                  Xem luồng Tiền xử lý → Regex Engine → Cloudflare Workers AI → Validate/Dedupe và sao chép câu lệnh AI cho AI.
                </p>
              </div>
              {testResult && (
                <CopyButton
                  value={JSON.stringify(testResult.normalized ?? testResult.engine.normalized, null, 2)}
                  label="JSON chuẩn"
                  size="sm"
                />
              )}
            </div>

            <div className="panel-body up-stack">
              {!testResult ? (
                <div className="empty-state" style={{ padding: '28px 14px' }}>
                  <div className="empty-state-icon">
                    <FlaskConical size={20} aria-hidden="true" />
                  </div>
                  <h3>Sẵn sàng chạy kiểm thử</h3>
                  <p>
                    Bấm <strong>Chạy kiểm thử</strong> bên trái để chạy thực tế qua Tiền xử lý, Regex Engine, Cloudflare Workers AI và kiểm tra trùng D1, đồng thời hiện kết quả và câu lệnh AI.
                  </p>
                </div>
              ) : (
                <>
                  <div className="chip-group">
                    {(testResult.stages?.validation_and_dedupe.valid ?? testResult.engine.matched) ? (
                      <span className="badge badge-success">
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>
                          {testResult.stages?.workers_ai.used_ai
                            ? `Workers AI xác nhận (${testResult.stages.workers_ai.model})`
                            : testResult.engine.matched_rule
                              ? `Khớp: ${testResult.engine.matched_rule.name} (v${testResult.engine.matched_rule.version})`
                              : 'Khớp bộ tách Ngân hàng VN mặc định'}
                        </span>
                      </span>
                    ) : (
                      <span className="badge badge-danger">
                        <AlertTriangle size={13} aria-hidden="true" />
                        <span>
                          {testResult.stages?.workers_ai.used_ai
                            ? 'Workers AI từ chối (không phải giao dịch)'
                            : 'Không khớp quy tắc nào'}
                        </span>
                      </span>
                    )}
                    <span className="badge badge-neutral">Bank: {testResult.engine.bank_code}</span>
                    {(testResult.legacy_parsed.order_id || testResult.engine.order_id) && (
                      <span className="badge badge-brand">
                        Order: {testResult.legacy_parsed.order_id || testResult.engine.order_id}
                      </span>
                    )}
                  </div>

                  {testResult.stages && (
                    <div className="up-stack-sm">
                      <span className="field-label">Luồng xử lý thực tế (5 bước iPhone / Multi-source)</span>
                      <div className="up-trace-list">
                        <div className="up-trace-row">
                          <div className="up-trace-top">
                            <span>
                              <strong>1. Tiền xử lý (Preprocessing)</strong> ·{' '}
                              <code>{testResult.stages.preprocessing.source}</code>
                            </span>
                            <span className="chip-group">
                              {testResult.stages.preprocessing.stripped_ios_noise && (
                                <span className="badge badge-info">Đã lọc ký tự ẩn iOS</span>
                              )}
                              <span className="badge badge-neutral">
                                {testResult.stages.preprocessing.raw_length} ký tự · {testResult.stages.preprocessing.batch_segments} đoạn
                              </span>
                            </span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                            Sender: <strong>{testResult.stages.preprocessing.sender}</strong>
                            {testResult.stages.preprocessing.subject
                              ? ` · Subject: ${testResult.stages.preprocessing.subject}`
                              : ''}
                          </div>
                        </div>

                        <div className="up-trace-row">
                          <div className="up-trace-top">
                            <span>
                              <strong>2. Regex Engine</strong>
                            </span>
                            <span className="badge badge-neutral">
                              {testResult.stages.regex_engine.matched
                                ? testResult.stages.regex_engine.matched_rule_name || 'Built-in Ngân hàng VN'
                                : 'Chưa khớp'}
                            </span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                            Regex tách: {testResult.stages.regex_engine.regex_amount > 0 ? formatVND(testResult.stages.regex_engine.regex_amount) : '—'} ·{' '}
                            {testResult.stages.regex_engine.regex_bank_code} ·{' '}
                            {testResult.stages.regex_engine.regex_direction === 'debit' ? 'OUT' : 'IN'}
                            {testResult.stages.regex_engine.regex_reference_code
                              ? ` · Ref: ${testResult.stages.regex_engine.regex_reference_code}`
                              : ''}
                          </div>
                        </div>

                        <div className="up-trace-row">
                          <div className="up-trace-top">
                            <span>
                              <strong>3. Cloudflare Workers AI</strong> · <code>{testResult.stages.workers_ai.model}</code>
                            </span>
                            <span
                              className={`badge ${
                                testResult.stages.workers_ai.used_ai
                                  ? 'badge-success'
                                  : testResult.stages.workers_ai.ai_error
                                    ? 'badge-warning'
                                    : 'badge-neutral'
                              }`}
                            >
                              {testResult.stages.workers_ai.used_ai
                                ? `Đã phân tích (${testResult.stages.workers_ai.provider}${testResult.stages.workers_ai.latency_ms ? ` · ${testResult.stages.workers_ai.latency_ms}ms` : ''})`
                                : testResult.stages.workers_ai.invoked
                                  ? 'Gọi AI nhưng không dùng kết quả'
                                  : testResult.stages.workers_ai.ai_error
                                    ? 'Chưa sẵn sàng'
                                    : 'Bỏ qua (Regex đã khớp / Chế độ tắt)'}
                            </span>
                          </div>
                          {testResult.stages.workers_ai.ai_reason && (
                            <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                              Lý do AI: {testResult.stages.workers_ai.ai_reason}
                            </div>
                          )}
                          {testResult.stages.workers_ai.ai_error && (
                            <div className="up-icon-danger" style={{ fontSize: 12 }}>
                              {testResult.stages.workers_ai.ai_error}
                            </div>
                          )}
                          {testResult.stages.workers_ai.raw_output && (
                            <details className="up-details" open>
                              <summary>
                                <span>JSON thô Cloudflare Workers AI trả về</span>
                                <ChevronDown size={14} aria-hidden="true" />
                              </summary>
                              <div className="up-details-body">
                                <pre className="up-code-block">{testResult.stages.workers_ai.raw_output}</pre>
                              </div>
                            </details>
                          )}
                        </div>

                        <div className="up-trace-row">
                          <div className="up-trace-top">
                            <span>
                              <strong>4. Validate &amp; Chống trùng (D1)</strong>
                            </span>
                            <span className="chip-group">
                              <span
                                className={`badge ${
                                  testResult.stages.validation_and_dedupe.valid ? 'badge-success' : 'badge-danger'
                                }`}
                              >
                                {testResult.stages.validation_and_dedupe.valid ? 'Hợp lệ' : 'Không hợp lệ'}
                              </span>
                              <span
                                className={`badge ${
                                  testResult.stages.validation_and_dedupe.duplicate_check.would_be_duplicate
                                    ? 'badge-warning'
                                    : 'badge-info'
                                }`}
                              >
                                {testResult.stages.validation_and_dedupe.duplicate_check.would_be_duplicate
                                  ? `Trùng (${testResult.stages.validation_and_dedupe.duplicate_check.reason}${testResult.stages.validation_and_dedupe.duplicate_check.matched_transaction_id ? ` #${testResult.stages.validation_and_dedupe.duplicate_check.matched_transaction_id}` : ''})`
                                  : 'Chưa trùng trong sổ'}
                              </span>
                            </span>
                          </div>
                          {testResult.stages.validation_and_dedupe.errors.length > 0 && (
                            <div className="up-icon-danger" style={{ fontSize: 12 }}>
                              {testResult.stages.validation_and_dedupe.errors.join(' · ')}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {(!testResult.engine.validation.valid ||
                    testResult.engine.validation.missing_fields.length > 0 ||
                    testResult.engine.validation.invalid_fields.length > 0) && (
                    <div className="notice notice-warning" style={{ marginBottom: 0, flexDirection: 'column', gap: 4 }}>
                      <strong>Cảnh báo trường dữ liệu</strong>
                      {testResult.engine.validation.missing_fields.length > 0 && (
                        <div>
                          Thiếu trường: <code>{testResult.engine.validation.missing_fields.join(', ')}</code>
                        </div>
                      )}
                      {testResult.engine.validation.invalid_fields.length > 0 && (
                        <div>
                          Không hợp lệ: <code>{testResult.engine.validation.invalid_fields.join(', ')}</code>
                        </div>
                      )}
                      {testResult.engine.validation.warnings.map((w, i) => (
                        <div key={i}>{w}</div>
                      ))}
                    </div>
                  )}

                  <ExtractedSummaryGrid
                    normalized={testResult.normalized ?? testResult.engine.normalized}
                    orderId={testResult.legacy_parsed.order_id ?? testResult.engine.order_id}
                  />

                  {testResult.ai_prompts && (
                    <div className="up-stack-sm">
                      <div className="up-inline-row" style={{ justifyContent: 'space-between' }}>
                        <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <Wand2 size={13} aria-hidden="true" />
                          <span>Câu lệnh AI cho AI (Workers AI Classifier &amp; Sinh Regex / MCP)</span>
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={generatingAiRule}
                          onClick={() =>
                            void handleGenerateRuleWithWorkersAi({
                              text: testRawMessage,
                              source: testSource,
                              sender: testSender,
                            })
                          }
                        >
                          <Bot size={13} aria-hidden="true" />
                          <span>Chạy Workers AI sinh Regex từ mẫu này</span>
                        </button>
                      </div>

                      <details className="up-details" open={Boolean(testResult.stages?.workers_ai.invoked)}>
                        <summary>
                          <span>1) Câu lệnh Phân loại gửi Cloudflare Workers AI (System + User Prompt)</span>
                          <ChevronDown size={15} aria-hidden="true" />
                        </summary>
                        <div className="up-details-body">
                          <div className="up-inline-row" style={{ justifyContent: 'flex-end' }}>
                            <CopyButton
                              value={`[SYSTEM]\n${testResult.ai_prompts.classifier_system}\n\n[USER]\n${testResult.ai_prompts.classifier_user}`}
                              label="câu lệnh phân loại Workers AI"
                              text="Chép Prompt"
                              size="sm"
                            />
                          </div>
                          <pre className="up-code-block">
                            {`[SYSTEM]\n${testResult.ai_prompts.classifier_system}\n\n[USER]\n${testResult.ai_prompts.classifier_user}`}
                          </pre>
                        </div>
                      </details>

                      <details className="up-details">
                        <summary>
                          <span>2) Câu lệnh AI sinh Quy tắc Regex &amp; Lệnh gọi MCP</span>
                          <ChevronDown size={15} aria-hidden="true" />
                        </summary>
                        <div className="up-details-body">
                          <div className="up-inline-row" style={{ justifyContent: 'flex-end' }}>
                            <CopyButton
                              value={testResult.ai_prompts.rule_generator}
                              label="câu lệnh sinh Regex cho AI"
                              text="Chép Prompt Regex"
                              size="sm"
                            />
                          </div>
                          <pre className="up-code-block">{testResult.ai_prompts.rule_generator}</pre>
                          <pre className="up-code-block">
                            {JSON.stringify(
                              {
                                tool: 'parse_bank_message',
                                arguments: {
                                  source: testSource,
                                  sender: testSender,
                                  text: testRawMessage,
                                  ai_mode: testAiMode,
                                },
                              },
                              null,
                              2,
                            )}
                          </pre>
                        </div>
                      </details>
                    </div>
                  )}

                  <details className="up-details">
                    <summary>
                      <span>JSON chuẩn 10 trường đầu ra</span>
                      <ChevronDown size={15} aria-hidden="true" />
                    </summary>
                    <div className="up-details-body">
                      <pre className="up-code-block">
                        {JSON.stringify(testResult.normalized ?? testResult.engine.normalized, null, 2)}
                      </pre>
                    </div>
                  </details>

                  {testResult.engine.rule_traces.length > 0 && (
                    <div className="up-stack-sm">
                      <span className="field-label">Vết chạy từng quy tắc ({testResult.engine.rule_traces.length})</span>
                      <div className="up-trace-list">
                        {testResult.engine.rule_traces.map((tr) => (
                          <div key={tr.rule_id} className="up-trace-row">
                            <div className="up-trace-top">
                              <span>
                                <strong>#{tr.priority}</strong> {tr.rule_name}{' '}
                                <span className="badge badge-neutral">{tr.mode}</span>
                              </span>
                              <span className="up-trace-status">
                                {tr.skipped_reason ? (
                                  <>
                                    <MinusCircle size={13} className="up-icon-muted" aria-hidden="true" />
                                    <span className="up-icon-muted">Bỏ qua ({tr.skipped_reason})</span>
                                  </>
                                ) : tr.matched && tr.valid ? (
                                  <>
                                    <CheckCircle2 size={13} className="up-icon-success" aria-hidden="true" />
                                    <span className="up-icon-success">Khớp &amp; Hợp lệ</span>
                                  </>
                                ) : tr.matched ? (
                                  <>
                                    <AlertTriangle size={13} className="up-icon-warning" aria-hidden="true" />
                                    <span className="up-icon-warning">Khớp nhưng thiếu/lỗi trường</span>
                                  </>
                                ) : (
                                  <>
                                    <MinusCircle size={13} className="up-icon-muted" aria-hidden="true" />
                                    <span className="up-icon-muted">Không khớp</span>
                                  </>
                                )}
                                <span className="mono up-icon-muted">· {tr.elapsed_ms}ms</span>
                              </span>
                            </div>
                            {tr.validation_errors.length > 0 && (
                              <div className="up-icon-danger" style={{ fontSize: 12 }}>
                                {tr.validation_errors.join(' · ')}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 4: SAVED SAMPLES, API ENDPOINT & ERROR LOGS */}
      {subTab === 'logs' && (
        <div className="up-stack">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Thông báo mẫu đã lưu ({config.saved_samples.length})</h2>
                <p className="panel-sub">
                  Chạy kiểm tra lại hàng loạt mỗi khi bạn thêm mới hoặc cập nhật bộ quy tắc.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={runningBatch || config.saved_samples.length === 0}
                onClick={() => void handleRunAllSamples()}
              >
                <Play size={14} aria-hidden="true" />
                <span>Chạy thử tất cả mẫu</span>
              </button>
            </div>

            {config.saved_samples.length === 0 ? (
              <div className="empty-state" style={{ padding: '32px 16px' }}>
                <div className="empty-state-icon">
                  <FlaskConical size={20} aria-hidden="true" />
                </div>
                <h3>Chưa có mẫu kiểm thử nào</h3>
                <p>
                  Vào tab <strong>Phòng Kiểm thử</strong>, dán thông báo mẫu và bấm <strong>Lưu mẫu</strong> để tạo bộ test tự động.
                </p>
                <button type="button" className="btn btn-sm" onClick={() => setSubTab('test')}>
                  <FlaskConical size={14} aria-hidden="true" />
                  <span>Mở Phòng Kiểm thử</span>
                </button>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Tên mẫu &amp; Nguồn</th>
                      <th>Nội dung thông báo</th>
                      <th>Kết quả chạy thử</th>
                      <th className="align-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {config.saved_samples.map((s) => {
                      const br = batchResults[s.id];
                      return (
                        <tr key={s.id}>
                          <td>
                            <div style={{ fontWeight: 600 }}>{s.name}</div>
                            <div className="chip-group" style={{ marginTop: 4 }}>
                              <span className="badge badge-neutral">{s.source}</span>
                              {s.sender && <span className="badge badge-brand">{s.sender}</span>}
                            </div>
                          </td>
                          <td>
                            <div className="up-sample-msg">{s.rawMessage}</div>
                          </td>
                          <td>
                            {br ? (
                              <span className={`badge ${br.matched && br.valid ? 'badge-success' : 'badge-danger'}`}>
                                {br.matched && br.valid ? (
                                  <CheckCircle2 size={12} aria-hidden="true" />
                                ) : (
                                  <AlertTriangle size={12} aria-hidden="true" />
                                )}
                                <span>
                                  {br.matched && br.valid
                                    ? `${formatVND(br.amount ?? 0)} (${br.rule || 'Matched'})`
                                    : 'Lỗi / Không khớp'}
                                </span>
                              </span>
                            ) : (
                              <span className="field-hint">Chưa chạy</span>
                            )}
                          </td>
                          <td className="align-right">
                            <div className="up-action-cluster" style={{ justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  setTestRawMessage(s.rawMessage);
                                  setTestSource(s.source);
                                  setTestSender(s.sender);
                                  setTestMode('all');
                                  setSubTab('test');
                                }}
                              >
                                <Play size={13} aria-hidden="true" />
                                <span>Mở kiểm thử</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                aria-label={`Xóa mẫu ${s.name}`}
                                onClick={() => void handleDeleteSample(s.id)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>API nhận thông báo đa nguồn (`/api/ingest/universal`)</h2>
                <p className="panel-sub">
                  Dùng chung một điểm cuối cho Android MacroDroid, Telegram Bot, SMS Gateway, Email và Webhook.
                </p>
              </div>
              <CopyButton value={universalIngestCurl} label="lệnh cURL" text="Chép cURL" size="sm" />
            </div>
            <div className="panel-body">
              <pre className="up-code-block">{universalIngestCurl}</pre>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Lịch sử xử lý &amp; Lỗi Parser gần đây</h2>
                <p className="panel-sub">Theo dõi mọi thông báo bị bỏ qua, thiếu trường bắt buộc hoặc đã ghi nhận vào sổ.</p>
              </div>
              <div className="up-action-cluster">
                <div className="segmented" role="tablist" aria-label="Lọc trạng thái log">
                  {[
                    { id: 'all', label: 'Tất cả' },
                    { id: 'skipped', label: 'Lỗi / Bỏ qua' },
                    { id: 'processed', label: 'Thành công' },
                    { id: 'duplicate', label: 'Trùng lặp' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={logsStatusFilter === opt.id ? 'is-active' : ''}
                      onClick={() => setLogsStatusFilter(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void loadLogs()} disabled={loadingLogs}>
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>Làm mới</span>
                </button>
              </div>
            </div>

            {logs.length === 0 ? (
              <div className="empty-state" style={{ padding: '28px 16px' }}>
                <div className="empty-state-icon">
                  <History size={20} aria-hidden="true" />
                </div>
                <h3>Chưa có bản ghi nhật ký nào</h3>
                <p>Các thông báo đi qua `/api/ingest/universal` hoặc được lưu từ Phòng Kiểm thử sẽ hiển thị tại đây.</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Nguồn &amp; Trạng thái</th>
                      <th>Người gửi</th>
                      <th>Nội dung / Chi tiết lỗi</th>
                      <th>Thời gian</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.map((ev) => {
                      const statusClass =
                        ev.status === 'processed'
                          ? 'badge-success'
                          : ev.status === 'duplicate'
                            ? 'badge-info'
                            : 'badge-danger';
                      return (
                        <tr key={ev.id}>
                          <td>
                            <div className="chip-group">
                              <span className="badge badge-neutral">{ev.channel}</span>
                              <span className={`badge ${statusClass}`}>{ev.status}</span>
                            </div>
                          </td>
                          <td style={{ fontWeight: 600 }}>{ev.sender || '—'}</td>
                          <td>
                            {ev.preview && <div className="up-sample-msg">{ev.preview}</div>}
                            {ev.error_message && (
                              <div className="up-icon-danger" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                                {ev.error_message}
                              </div>
                            )}
                            {ev.status !== 'processed' && ev.status !== 'duplicate' && (
                              <div style={{ marginTop: 6 }}>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() =>
                                    openBugReport({
                                      category: 'parser_mismatch',
                                      title: `Lỗi tách tin Universal Parser (${ev.sender || ev.channel})`,
                                      sourceChannel: ev.channel,
                                      sender: ev.sender || '',
                                      sampleText: ev.payload_json || ev.preview || '',
                                      parsedSummary: ev.error_message || `status=${ev.status}`,
                                    })
                                  }
                                >
                                  <Bug size={13} aria-hidden="true" />
                                  <span>Báo mẫu tin lỗi</span>
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="mono tabular" style={{ fontSize: 12, color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                            {ev.received_at}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
