import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Download,
  ExternalLink,
  FileJson,
  FlaskConical,
  History,
  Layers,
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
} from 'lucide-react';
import type {
  BuilderFieldExtractor,
  InboundEventRecord,
  ParsedTransactionResult,
  UniversalDirectionMode,
  UniversalFieldName,
  UniversalParserConfig,
  UniversalParserEngineResult,
  UniversalParserRule,
  UniversalParserSample,
  UniversalRuleMode,
} from '../../shared/types';
import {
  buildAiRuleGeneratorPrompt,
  compileBuilderPreviewRegex,
  compileTemplateToRegex,
  DEFAULT_UNIVERSAL_PARSER_CONFIG,
  parseAiGeneratedParserPayload,
  UNIVERSAL_PARSER_PRESETS,
  validateSafeRegex,
} from '../../shared/universal-parser';
import { api } from '../api';
import { CopyButton, useToast } from '../components/Toast';

type ParserSubTab = 'rules' | 'test' | 'logs';

interface UniversalParserViewProps {
  refreshTrigger: number;
  onTransactionCreated: () => void;
}

const KNOWN_SOURCES: Array<{ id: string; label: string }> = [
  { id: '*', label: 'Tất cả nguồn (*)' },
  { id: 'android_notification', label: 'Android Notification' },
  { id: 'sms', label: 'SMS' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'email', label: 'Email' },
  { id: 'webhook', label: 'Webhook / API' },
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

const BUILTIN_QUICK_SAMPLES: Array<{ label: string; source: string; sender: string; text: string }> = [
  {
    label: 'ACB CK Có CTCP + AUTO9A4FEE',
    source: 'android_notification',
    sender: 'ACB ONE',
    text: 'ACB: TK 26420041(VND) + 360,000 luc 11:27 06/12/2026. So du 32,784,325. GD: CONG TY CO PHAN DICH VU DI DONG TRUC TUYEN CK, 160482132664-01638996391-AUTO9A4FEE',
  },
  {
    label: 'ACB GD Nhanh AUTOD44BA7D30F',
    source: 'sms',
    sender: 'ACB',
    text: 'ACB: TK 26420041(VND) + 360,000 luc 20:40 05/12/2026. So du 30,934,325. GD: AUTOD44BA7D30F GD 6339IBT1fJU375YG 051226-20:40:24',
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
    mode: 'regex',
    regex_pattern:
      'TK\\s*(?<account>\\d+)[^+-]*(?<amount>[+-]\\s*[\\d.,]+)\\s*(?<currency>VND|USD)?.*?(?:So du|SD)[:\\s]*(?<balance>[\\d.,]+).*?(?:ND|GD)[:\\s]*(?<description>.+)$',
    template_pattern: 'TK {account} {amount} {currency} So du {balance} ND: {description}',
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

  // Rule Editor State
  const [editingOpen, setEditingOpen] = useState(false);
  const [draft, setDraft] = useState<RuleDraftState>(emptyDraft);
  const [newMapKey, setNewMapKey] = useState('1');
  const [newMapField, setNewMapField] = useState<UniversalFieldName>('amount');
  const [openVersionsRuleId, setOpenVersionsRuleId] = useState<string | null>(null);

  // JSON Import / Export Modal State
  const [importOpen, setImportOpen] = useState(false);
  const [importJsonText, setImportJsonText] = useState('');

  // On-Page AI Prompt & Apply Wizard State
  const [aiWizardOpen, setAiWizardOpen] = useState(true);
  const [aiSampleText, setAiSampleText] = useState(BUILTIN_QUICK_SAMPLES[0].text);
  const [aiSource, setAiSource] = useState('android_notification');
  const [aiSender, setAiSender] = useState('ACB ONE');
  const [aiReplyText, setAiReplyText] = useState('');
  const [applyingAi, setApplyingAi] = useState(false);

  // Live Tester State
  const [testRawMessage, setTestRawMessage] = useState(BUILTIN_QUICK_SAMPLES[0].text);
  const [testSource, setTestSource] = useState<string>('android_notification');
  const [testSender, setTestSender] = useState<string>('ACB ONE');
  const [testMode, setTestMode] = useState<'all' | 'draft'>('all');
  const [sampleNameInput, setSampleNameInput] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    status: string;
    message?: string;
    duplicate?: boolean;
    engine: UniversalParserEngineResult;
    legacy_parsed: ParsedTransactionResult;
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
    () =>
      [...config.rules].sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name)),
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

  const handleTestAiGeneratedRule = async () => {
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
        draft_rule: draftToApiPayload(nextDraft),
        commit: false,
      });
      setTestResult(res.data);
      notify(
        res.data.engine.matched
          ? 'Quy tắc từ AI đã khớp mẫu kiểm thử!'
          : 'Quy tắc từ AI chưa khớp mẫu — hãy kiểm tra lại Regex hoặc nhờ AI chỉnh lại',
        res.data.engine.matched ? 'ok' : 'info',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi chạy thử quy tắc từ AI', 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleLoadAiRuleIntoEditor = () => {
    if (!aiParsedPreview?.ok || aiParsedPreview.rules.length === 0) return;
    setDraft({ ...ruleToDraft(aiParsedPreview.rules[0]), id: undefined });
    setEditingOpen(true);
    setSubTab('rules');
    notify('Đã nạp cấu hình từ AI vào form chỉnh sửa');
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
      notify(`Đã áp dụng & lưu ${aiParsedPreview.rules.length} quy tắc từ AI thành công!`);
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
          ? 'Đã bật Fallback về bộ tách ngân hàng mặc định'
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
        notify(`Đã cập nhật quy tắc "${draft.name}" (tạo phiên bản mới)`);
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
      notify(`Đã khôi phục cấu hình phiên bản v${version} (tạo v${res.data.version})`);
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
        if (!draft.name.trim()) draft.name = 'Draft Rule Preview';
        draftPayload = draftToApiPayload(draft);
      }
      const res = await api.testParser({
        raw_message: testRawMessage,
        source: testSource,
        sender: testSender,
        draft_rule: draftPayload,
        commit,
      });
      setTestResult(res.data);
      if (commit) {
        if (res.data.status === 'processed') {
          notify('Đã lưu giao dịch vào sổ thành công!');
          onTransactionCreated();
        } else if (res.data.status === 'duplicate') {
          notify('Giao dịch trùng lặp (đã phát hiện dedupe)', 'info');
        } else {
          notify(res.data.message || 'Không tạo giao dịch vì dữ liệu không hợp lệ', 'error');
        }
      } else {
        notify(
          res.data.engine.matched
            ? 'Đã chạy kiểm thử: khớp cấu trúc giao dịch'
            : 'Chưa khớp quy tắc nào — kiểm tra lại mẫu/Regex',
          res.data.engine.matched ? 'ok' : 'info',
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
          commit: false,
        });
        next[s.id] = {
          matched: res.data.engine.matched,
          amount: res.data.engine.normalized.amount,
          valid: res.data.engine.validation.valid,
          rule: res.data.engine.matched_rule?.name || (res.data.engine.used_builtin_fallback ? 'Fallback Mặc định' : undefined),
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

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const universalIngestCurl = `curl -X POST "${origin}/api/ingest/universal?source=telegram" \\\n  -H "Content-Type: application/json" \\\n  -H "X-Api-Key: <INGEST_API_KEY>" \\\n  -d '{"sender":"PayBot","message":"TG PAY +250,000 VND ID:TG998811 ND:DH1024 thanh toan"}'`;

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Universal Notification Parser</h1>
          <p>
            Tự cấu hình Regex Pattern, Template hoặc Rule Builder để trích xuất biến động số dư từ Android, SMS,
            Telegram, Email và Webhook mà không cần sửa mã nguồn.
          </p>
        </div>
        <div className="segmented" role="tablist" aria-label="Chế độ Universal Parser">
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
            aria-selected={subTab === 'test'}
            className={subTab === 'test' ? 'is-active' : ''}
            onClick={() => setSubTab('test')}
          >
            <FlaskConical size={14} aria-hidden="true" />
            <span>Kiểm thử Trực tiếp</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'logs'}
            className={subTab === 'logs' ? 'is-active' : ''}
            onClick={() => setSubTab('logs')}
          >
            <History size={14} aria-hidden="true" />
            <span>Mẫu lưu &amp; Nhật ký lỗi</span>
          </button>
        </div>
      </header>

      {/* Top Toolbar */}
      <section className="panel" style={{ marginBottom: 16 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 12,
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span className="pill">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>ReDoS Guard: tuyến tính · ≤ 1024 ký tự · ≤ 25ms</span>
            </span>
            <span className="pill">Owner: {ownerId}</span>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              <input
                type="checkbox"
                checked={config.builtin_fallback_enabled}
                disabled={saving}
                onChange={() => void handleToggleBuiltinFallback()}
              />
              <span>Fallback về bộ tách ngân hàng Việt Nam mặc định</span>
            </label>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadConfig()}
              disabled={loading}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>Làm mới</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={handleExportConfigJson}>
              <Download size={14} aria-hidden="true" />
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
              <Upload size={14} aria-hidden="true" />
              <span>Nhập JSON</span>
            </button>
            <button
              type="button"
              className={`btn btn-sm${aiWizardOpen ? ' btn-primary' : ''}`}
              onClick={() => setAiWizardOpen((v) => !v)}
            >
              <Wand2 size={14} aria-hidden="true" />
              <span>Câu lệnh AI phân tích</span>
            </button>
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
              <span>Tạo quy tắc mới</span>
            </button>
          </div>
        </div>

        {importOpen && (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border, #e5e7eb)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <strong>Nhập / Khôi phục cấu hình Universal Parser từ JSON</strong>
              <button type="button" className="btn btn-sm" onClick={() => setImportOpen(false)}>
                <X size={14} /> Đóng
              </button>
            </div>
            <textarea
              rows={8}
              value={importJsonText}
              onChange={(e) => setImportJsonText(e.target.value)}
              style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, padding: 10 }}
            />
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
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
        )}
      </section>

      {/* ON-PAGE AI PROMPT & APPLY WIZARD */}
      {aiWizardOpen && (
        <section
          className="panel"
          style={{
            marginBottom: 16,
            borderColor: 'var(--accent, #2563eb)',
            display: 'grid',
            gap: 14,
          }}
        >
          <div className="panel-header">
            <div>
              <h2>Trợ lý Câu lệnh AI Phân tích Thông báo &amp; Áp dụng Ngay</h2>
              <p className="panel-sub">
                Bước 1: Dán thông báo mẫu và chép câu lệnh gửi ChatGPT / Claude / Gemini. Bước 2: Dán kết quả AI trả về để test thử và áp dụng một chạm.
              </p>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => setAiWizardOpen(false)}>
              <X size={14} aria-hidden="true" />
              <span>Thu gọn</span>
            </button>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))',
              gap: 16,
            }}
          >
            {/* Step 1: Build & copy prompt */}
            <div
              style={{
                display: 'grid',
                gap: 10,
                padding: 12,
                borderRadius: 10,
                border: '1px solid var(--border, #e2e8f0)',
                alignContent: 'start',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <strong style={{ fontSize: 13.5 }}>Bước 1: Dán mẫu &amp; Sao chép câu lệnh gửi AI</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <a
                    href="https://chatgpt.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    ChatGPT <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <a
                    href="https://claude.ai/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    Claude <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <a
                    href="https://gemini.google.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    Gemini <ExternalLink size={12} aria-hidden="true" />
                  </a>
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {BUILTIN_QUICK_SAMPLES.map((s) => (
                  <button
                    key={`ai-${s.label}`}
                    type="button"
                    className="btn btn-sm"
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

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label className="field">
                  <span>Nguồn thông báo</span>
                  <select value={aiSource} onChange={(e) => setAiSource(e.target.value)}>
                    <option value="android_notification">android_notification</option>
                    <option value="sms">sms</option>
                    <option value="telegram">telegram</option>
                    <option value="email">email</option>
                    <option value="webhook">webhook</option>
                  </select>
                </label>
                <label className="field">
                  <span>Người gửi / App / Bot</span>
                  <input
                    type="text"
                    value={aiSender}
                    onChange={(e) => setAiSender(e.target.value)}
                    placeholder="ACB ONE / PayBot..."
                  />
                </label>
              </div>

              <label className="field">
                <span>Thông báo mẫu cần AI phân tích</span>
                <textarea
                  rows={3}
                  value={aiSampleText}
                  onChange={(e) => setAiSampleText(e.target.value)}
                  style={{ fontFamily: 'monospace', fontSize: 12 }}
                  placeholder="Dán 1–3 tin nhắn/thông báo giao dịch thực tế..."
                />
              </label>

              <label className="field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <span style={{ fontWeight: 600 }}>Câu lệnh chuẩn gửi cho AI (tự cập nhật theo mẫu):</span>
                  <CopyButton
                    value={aiPromptText}
                    label="câu lệnh phân tích cho AI"
                    text="Sao chép câu lệnh"
                    size="sm"
                  />
                </div>
                <textarea
                  rows={7}
                  readOnly
                  value={aiPromptText}
                  style={{
                    fontFamily: 'monospace',
                    fontSize: 11.5,
                    background: 'rgba(15,23,42,0.04)',
                  }}
                />
              </label>
            </div>

            {/* Step 2: Paste AI output & apply */}
            <div
              style={{
                display: 'grid',
                gap: 10,
                padding: 12,
                borderRadius: 10,
                border: '1px solid var(--border, #e2e8f0)',
                alignContent: 'start',
              }}
            >
              <strong style={{ fontSize: 13.5 }}>Bước 2: Dán kết quả AI trả về để Test &amp; Áp dụng</strong>
              <label className="field">
                <span>Dán toàn bộ câu trả lời hoặc JSON/Regex từ AI</span>
                <textarea
                  rows={8}
                  value={aiReplyText}
                  onChange={(e) => setAiReplyText(e.target.value)}
                  style={{ fontFamily: 'monospace', fontSize: 12 }}
                  placeholder={'Dán đoạn ```json { "rules": [...] } ``` hoặc biểu thức Regex chứa (?<amount>...) mà AI trả về...'}
                />
              </label>

              {aiParsedPreview && (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    border: aiParsedPreview.ok
                      ? '1px solid rgba(16,185,129,0.45)'
                      : '1px solid rgba(239,68,68,0.5)',
                    background: aiParsedPreview.ok
                      ? 'rgba(16,185,129,0.06)'
                      : 'rgba(239,68,68,0.06)',
                    display: 'grid',
                    gap: 6,
                    fontSize: 12.5,
                  }}
                >
                  {aiParsedPreview.ok ? (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, color: '#059669' }}>
                        <CheckCircle2 size={14} />
                        <span>Nhận diện {aiParsedPreview.rules.length} quy tắc hợp lệ &amp; an toàn ReDoS:</span>
                      </div>
                      {aiParsedPreview.rules.map((r, i) => (
                        <div key={`${r.name}-${i}`} style={{ fontSize: 12 }}>
                          • <strong>{r.name}</strong> ({r.mode}, ưu tiên #{r.priority}, nguồn: {r.sources.join(', ')})
                        </div>
                      ))}
                    </>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#dc2626', fontWeight: 600 }}>
                      <AlertTriangle size={14} />
                      <span>{aiParsedPreview.error}</span>
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!aiParsedPreview?.ok || testing}
                  onClick={() => void handleTestAiGeneratedRule()}
                >
                  <FlaskConical size={14} aria-hidden="true" />
                  <span>Test thử với mẫu Bước 1</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!aiParsedPreview?.ok}
                  onClick={handleLoadAiRuleIntoEditor}
                >
                  <Code2 size={14} aria-hidden="true" />
                  <span>Nạp vào Form chỉnh sửa</span>
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!aiParsedPreview?.ok || applyingAi}
                  onClick={() => void handleApplyAiRulesNow()}
                >
                  <Save size={14} aria-hidden="true" />
                  <span>Áp dụng &amp; Lưu ngay</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* TAB 1: RULES */}
      {subTab === 'rules' && (
        <div style={{ display: 'grid', gap: 16 }}>
          {/* Preset Quick Add */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Thư viện mẫu quy tắc nhanh (Presets)</h2>
                <p className="panel-sub">Chọn mẫu có sẵn để mở nhanh trong trình tạo quy tắc và tùy biến theo nhu cầu.</p>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {presets.map((p, idx) => (
                <button
                  key={`${p.name || 'preset'}-${idx}`}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setDraft(ruleToDraft(p));
                    setEditingOpen(true);
                  }}
                >
                  <Sparkles size={13} aria-hidden="true" />
                  <span>{p.name} ({p.mode})</span>
                </button>
              ))}
            </div>
          </section>

          {/* Rule Form Drawer/Panel */}
          {editingOpen && (
            <section className="panel" style={{ borderColor: 'var(--accent, #2563eb)' }}>
              <div className="panel-header">
                <div>
                  <h2>{draft.id ? `Chỉnh sửa: ${draft.name}` : 'Tạo quy tắc Parser mới'}</h2>
                  <p className="panel-sub">
                    Hỗ trợ Regex (Named Capture Groups), Template đơn giản, hoặc Rule Builder trực quan.
                  </p>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => setEditingOpen(false)}>
                  <X size={14} aria-hidden="true" />
                  <span>Đóng</span>
                </button>
              </div>

              <form onSubmit={(e) => void handleSaveRule(e)} style={{ display: 'grid', gap: 14 }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                    gap: 12,
                  }}
                >
                  <label className="field">
                    <span>Tên quy tắc *</span>
                    <input
                      type="text"
                      required
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="VD: ACB SMS Biến động"
                    />
                  </label>
                  <label className="field">
                    <span>Chế độ Parser</span>
                    <select
                      value={draft.mode}
                      onChange={(e) =>
                        setDraft({ ...draft, mode: e.target.value as UniversalRuleMode })
                      }
                    >
                      <option value="regex">Regex Pattern (Named Capture Groups)</option>
                      <option value="template">Template Parser (Không cần viết Regex)</option>
                      <option value="builder">Rule Builder (Trực quan theo nhãn)</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Độ ưu tiên (số lớn chạy trước)</span>
                    <input
                      type="number"
                      min={-1000}
                      max={10000}
                      value={draft.priority}
                      onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
                    />
                  </label>
                  <label className="field">
                    <span>Loại giao dịch (Direction)</span>
                    <select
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
                  <label className="field">
                    <span>Đơn vị tiền tệ</span>
                    <input
                      type="text"
                      maxLength={8}
                      value={draft.currency}
                      onChange={(e) => setDraft({ ...draft, currency: e.target.value })}
                      placeholder="VND"
                    />
                  </label>
                  <label className="field">
                    <span>Mã ngân hàng / Nguồn (tuỳ chọn)</span>
                    <input
                      type="text"
                      maxLength={16}
                      value={draft.bank_code}
                      onChange={(e) => setDraft({ ...draft, bank_code: e.target.value })}
                      placeholder="ACB / VCB / MOMO..."
                    />
                  </label>
                  <label className="field">
                    <span>Tên hiển thị ngân hàng / kênh</span>
                    <input
                      type="text"
                      maxLength={60}
                      value={draft.bank_name}
                      onChange={(e) => setDraft({ ...draft, bank_name: e.target.value })}
                      placeholder="ACB / Telegram Bot..."
                    />
                  </label>
                  <label className="field">
                    <span>Lọc người gửi (Sender contains)</span>
                    <input
                      type="text"
                      maxLength={80}
                      value={draft.sender_filter}
                      onChange={(e) => setDraft({ ...draft, sender_filter: e.target.value })}
                      placeholder="VD: ACB hoặc BotPay"
                    />
                  </label>
                </div>

                {/* Sources & Keywords */}
                <div style={{ display: 'grid', gap: 10 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>Nguồn thông báo áp dụng</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
                    {KNOWN_SOURCES.map((src) => (
                      <label key={src.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={draft.sources.includes(src.id)}
                          onChange={() => toggleSource(src.id)}
                        />
                        <span>{src.label}</span>
                      </label>
                    ))}
                    <input
                      type="text"
                      value={draft.custom_source}
                      onChange={(e) => setDraft({ ...draft, custom_source: e.target.value })}
                      placeholder="Nguồn mở rộng khác (zalo, slack...)"
                      style={{ minWidth: 220, fontSize: 13 }}
                    />
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                    gap: 12,
                  }}
                >
                  <label className="field">
                    <span>Từ khóa bắt buộc phải chứa (cách nhau dấu phẩy)</span>
                    <input
                      type="text"
                      value={draft.include_keywords}
                      onChange={(e) => setDraft({ ...draft, include_keywords: e.target.value })}
                      placeholder="VD: TK, So du"
                    />
                  </label>
                  <label className="field">
                    <span>Từ khóa loại trừ / bỏ qua (cách nhau dấu phẩy)</span>
                    <input
                      type="text"
                      value={draft.exclude_keywords}
                      onChange={(e) => setDraft({ ...draft, exclude_keywords: e.target.value })}
                      placeholder="VD: OTP, khuyen mai"
                    />
                  </label>
                </div>

                {/* Mode-specific Pattern Editors */}
                {draft.mode === 'regex' && (
                  <div style={{ display: 'grid', gap: 10 }}>
                    <label className="field">
                      <span>Regex Pattern (hỗ trợ Named Capture Groups `(?&lt;amount&gt;...)`)</span>
                      <textarea
                        rows={3}
                        value={draft.regex_pattern}
                        onChange={(e) => setDraft({ ...draft, regex_pattern: e.target.value })}
                        style={{ fontFamily: 'monospace', fontSize: 13 }}
                        placeholder="VD: PAY\s+(?<amount>[+-]?[\d.,]+)\s+(?<currency>VND|USD)\s+ID:(?<transactionId>[A-Z0-9]+)"
                      />
                    </label>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      <span style={{ fontSize: 12, opacity: 0.75 }}>Chèn nhanh nhóm đặt tên:</span>
                      {[
                        '(?<amount>[+-]?[\\d.,]+)',
                        '(?<currency>VND|USD)',
                        '(?<account>\\d+)',
                        '(?<transactionId>[A-Za-z0-9_-]+)',
                        '(?<balance>[\\d.,]+)',
                        '(?<occurredAt>[^\\n]+)',
                        '(?<description>.+)',
                      ].map((snippet) => (
                        <button
                          key={snippet}
                          type="button"
                          className="btn btn-sm"
                          style={{ fontFamily: 'monospace', fontSize: 11 }}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              regex_pattern: prev.regex_pattern ? `${prev.regex_pattern}${snippet}` : snippet,
                            }))
                          }
                        >
                          +{snippet.match(/\?<([^>]+)>/)?.[1]}
                        </button>
                      ))}
                    </div>

                    {/* Custom field_mappings for unnamed capture groups or renamed groups */}
                    <div style={{ padding: 10, borderRadius: 8, background: 'rgba(148,163,184,0.08)' }}>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                        Ánh xạ nhóm thủ công (`1`, `2` hoặc tên nhóm riêng → trường chuẩn)
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                        <input
                          type="text"
                          value={newMapKey}
                          onChange={(e) => setNewMapKey(e.target.value)}
                          placeholder="Số/tên nhóm (VD: 1)"
                          style={{ width: 130 }}
                        />
                        <select
                          value={newMapField}
                          onChange={(e) => setNewMapField(e.target.value as UniversalFieldName)}
                        >
                          {FIELD_OPTIONS.map((f) => (
                            <option key={f.value} value={f.value}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                        <button type="button" className="btn btn-sm" onClick={addMappingPair}>
                          <Plus size={13} /> Thêm ánh xạ
                        </button>
                      </div>
                      {Object.keys(draft.field_mappings).length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                          {Object.entries(draft.field_mappings).map(([k, v]) => (
                            <span key={k} className="pill" style={{ gap: 6 }}>
                              <code>{k}</code> → <strong>{v}</strong>
                              <button
                                type="button"
                                onClick={() =>
                                  setDraft((prev) => {
                                    const copy = { ...prev.field_mappings };
                                    delete copy[k];
                                    return { ...prev, field_mappings: copy };
                                  })
                                }
                                aria-label={`Xóa ánh xạ ${k}`}
                                style={{ background: 'none', border: 0, cursor: 'pointer', padding: 0 }}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {draft.mode === 'template' && (
                  <div style={{ display: 'grid', gap: 10 }}>
                    <label className="field">
                      <span>Mẫu thông báo đơn giản (Template Pattern)</span>
                      <textarea
                        rows={3}
                        value={draft.template_pattern}
                        onChange={(e) => setDraft({ ...draft, template_pattern: e.target.value })}
                        style={{ fontFamily: 'monospace', fontSize: 13 }}
                        placeholder="VD: ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}"
                      />
                    </label>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      <span style={{ fontSize: 12, opacity: 0.75 }}>Bấm để chèn biến:</span>
                      {TEMPLATE_TOKENS.map((tok) => (
                        <button
                          key={tok}
                          type="button"
                          className="btn btn-sm"
                          style={{ fontFamily: 'monospace', fontSize: 11 }}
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

                {draft.mode === 'builder' && (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong style={{ fontSize: 13 }}>Rule Builder (Cắt trường theo tiền tố / hậu tố)</strong>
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
                        <Plus size={13} /> Thêm trường trích xuất
                      </button>
                    </div>
                    {draft.builder_fields.map((row, idx) => (
                      <div
                        key={idx}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '1.2fr 1.2fr 1fr 0.9fr auto',
                          gap: 8,
                          alignItems: 'center',
                        }}
                      >
                        <select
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
                          value={row.prefix}
                          onChange={(e) => updateBuilderRow(idx, { prefix: e.target.value })}
                          placeholder="Tiền tố (VD: Số tiền:)"
                        />
                        <input
                          type="text"
                          value={row.suffix}
                          onChange={(e) => updateBuilderRow(idx, { suffix: e.target.value })}
                          placeholder="Hậu tố (VD: VND)"
                        />
                        <select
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
                          className="btn btn-sm"
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              builder_fields: prev.builder_fields.filter((_, i) => i !== idx),
                            }))
                          }
                          aria-label="Xóa dòng"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Regex Preview + ReDoS Status */}
                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    border: regexSafetyPreview.safe
                      ? '1px solid rgba(16,185,129,0.4)'
                      : '1px solid rgba(239,68,68,0.5)',
                    background: regexSafetyPreview.safe
                      ? 'rgba(16,185,129,0.06)'
                      : 'rgba(239,68,68,0.06)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700 }}>
                    {regexSafetyPreview.safe ? (
                      <>
                        <CheckCircle2 size={14} color="#10b981" />
                        <span>Regex an toàn &amp; hợp lệ trên cả JavaScript và Rust WASM</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle size={14} color="#ef4444" />
                        <span>{regexSafetyPreview.error}</span>
                      </>
                    )}
                  </div>
                  {regexSafetyPreview.normalizedPattern && (
                    <div
                      style={{
                        marginTop: 6,
                        fontFamily: 'monospace',
                        fontSize: 11,
                        wordBreak: 'break-all',
                        opacity: 0.85,
                      }}
                    >
                      {regexSafetyPreview.normalizedPattern}
                    </div>
                  )}
                </div>

                {/* Required fields & Flags */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Trường bắt buộc:</span>
                  {(['amount', 'transactionId', 'account', 'description', 'balance'] as UniversalFieldName[]).map(
                    (f) => (
                      <label key={f} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={draft.required_fields.includes(f)}
                          onChange={() => toggleRequiredField(f)}
                        />
                        <code>{f}</code>
                      </label>
                    ),
                  )}
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, marginLeft: 'auto' }}>
                    <input
                      type="checkbox"
                      checked={draft.case_insensitive}
                      onChange={(e) => setDraft({ ...draft, case_insensitive: e.target.checked })}
                    />
                    <span>Không phân biệt hoa/thường (`i`)</span>
                  </label>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                      setTestMode('draft');
                      setSubTab('test');
                    }}
                  >
                    <FlaskConical size={15} aria-hidden="true" />
                    <span>Chuyển sang Test nháp quy tắc này</span>
                  </button>
                </div>
              </form>
            </section>
          )}

          {/* Rules List */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Danh sách quy tắc đang quản lý ({sortedRules.length})</h2>
                <p className="panel-sub">
                  Chạy theo thứ tự ưu tiên từ cao xuống thấp; tự động fallback sang quy tắc kế tiếp nếu không khớp.
                </p>
              </div>
            </div>
            {loading ? (
              <p>Đang tải danh sách quy tắc...</p>
            ) : sortedRules.length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', opacity: 0.75 }}>
                Chưa có quy tắc tùy chỉnh nào. Hãy tạo quy tắc mới hoặc chọn từ Preset ở trên!
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {sortedRules.map((r) => (
                  <div
                    key={r.id}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      border: '1px solid var(--border, #e2e8f0)',
                      opacity: r.enabled ? 1 : 0.65,
                      display: 'grid',
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                        alignItems: 'center',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="pill">#{r.priority}</span>
                        <strong>{r.name}</strong>
                        <span className="pill">{r.mode.toUpperCase()}</span>
                        <span className="pill">v{r.version}</span>
                        <span className="pill">{r.direction_mode.toUpperCase()} · {r.currency}</span>
                        {r.sources.map((s) => (
                          <span key={s} className="pill">
                            {s}
                          </span>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={r.enabled}
                            onChange={() => void handleToggleRule(r)}
                          />
                          <span>{r.enabled ? 'Đang bật' : 'Đã tắt'}</span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setDraft(ruleToDraft(r));
                            setEditingOpen(true);
                          }}
                        >
                          <Code2 size={13} /> Sửa
                        </button>
                        {r.previous_versions.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setOpenVersionsRuleId((cur) => (cur === r.id ? null : r.id))
                            }
                          >
                            <RotateCcw size={13} /> Lịch sử ({r.previous_versions.length})
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleDeleteRule(r)}
                        >
                          <Trash2 size={13} /> Xóa
                        </button>
                      </div>
                    </div>

                    <div style={{ fontFamily: 'monospace', fontSize: 12, opacity: 0.8, wordBreak: 'break-all' }}>
                      {r.mode === 'regex' && r.regex_pattern}
                      {r.mode === 'template' && r.template_pattern}
                      {r.mode === 'builder' &&
                        r.builder_fields.map((bf) => `${bf.prefix}[${bf.field}]`).join(' · ')}
                    </div>

                    {openVersionsRuleId === r.id && r.previous_versions.length > 0 && (
                      <div style={{ marginTop: 4, paddingTop: 8, borderTop: '1px dashed var(--border, #cbd5e1)' }}>
                        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                          Các phiên bản trước đây của "{r.name}"
                        </div>
                        <div style={{ display: 'grid', gap: 6 }}>
                          {r.previous_versions.map((ver) => (
                            <div
                              key={ver.version}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: 8,
                                fontSize: 12,
                              }}
                            >
                              <span>
                                <strong>v{ver.version}</strong> · {ver.name} ·{' '}
                                <code>{ver.mode}</code> (ưu tiên {ver.priority})
                              </span>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleRestoreVersion(r.id, ver.version)}
                              >
                                <RotateCcw size={12} /> Khôi phục v{ver.version}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: LIVE PARSER TESTING */}
      {subTab === 'test' && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
            gap: 16,
          }}
        >
          <section className="panel" style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
            <div className="panel-header">
              <div>
                <h2>Kiểm thử trích xuất &amp; Regex trực tiếp</h2>
                <p className="panel-sub">
                  Dán tin nhắn ngân hàng hoặc JSON thông báo, kiểm tra dữ liệu đầu ra chuẩn trước khi lưu.
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {BUILTIN_QUICK_SAMPLES.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setTestRawMessage(s.text);
                    setTestSource(s.source);
                    setTestSender(s.sender);
                  }}
                >
                  <Wand2 size={12} /> {s.label}
                </button>
              ))}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label className="field">
                <span>Nguồn (Source)</span>
                <select value={testSource} onChange={(e) => setTestSource(e.target.value)}>
                  <option value="android_notification">android_notification</option>
                  <option value="sms">sms</option>
                  <option value="telegram">telegram</option>
                  <option value="email">email</option>
                  <option value="webhook">webhook</option>
                </select>
              </label>
              <label className="field">
                <span>Người gửi / App / Bot</span>
                <input
                  type="text"
                  value={testSender}
                  onChange={(e) => setTestSender(e.target.value)}
                  placeholder="ACB ONE / PayBot..."
                />
              </label>
            </div>

            <label className="field">
              <span>Nội dung thông báo mẫu *</span>
              <textarea
                rows={6}
                value={testRawMessage}
                onChange={(e) => setTestRawMessage(e.target.value)}
                style={{ fontFamily: 'monospace', fontSize: 12.5 }}
                placeholder="Dán SMS, Email, Telegram text hoặc chuỗi MacroDroid vào đây..."
              />
            </label>

            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <input
                  type="radio"
                  checked={testMode === 'all'}
                  onChange={() => setTestMode('all')}
                />
                <span>Chạy toàn bộ quy tắc đã lưu + fallback</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <input
                  type="radio"
                  checked={testMode === 'draft'}
                  onChange={() => setTestMode('draft')}
                />
                <span>Thử riêng bản nháp trong Editor</span>
              </label>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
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
                <span>Tạo giao dịch thật</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setAiSampleText(testRawMessage);
                  setAiSource(testSource);
                  setAiSender(testSender);
                  setAiWizardOpen(true);
                }}
              >
                <Wand2 size={14} aria-hidden="true" />
                <span>Tạo quy tắc bằng Câu lệnh AI</span>
              </button>
            </div>

            <div
              style={{
                display: 'flex',
                gap: 8,
                paddingTop: 10,
                borderTop: '1px solid var(--border, #e5e7eb)',
              }}
            >
              <input
                type="text"
                value={sampleNameInput}
                onChange={(e) => setSampleNameInput(e.target.value)}
                placeholder="Tên để lưu mẫu (tuỳ chọn)"
                style={{ flex: 1 }}
              />
              <button type="button" className="btn btn-sm" onClick={() => void handleSaveSample()}>
                <Plus size={13} /> Lưu mẫu
              </button>
            </div>
          </section>

          <section className="panel" style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
            <div className="panel-header">
              <div>
                <h2>Kết quả chuẩn hóa đầu ra (JSON)</h2>
                <p className="panel-sub">Xem trước toàn bộ trường trích xuất, trạng thái hợp lệ và vết thực thi.</p>
              </div>
              {testResult && (
                <CopyButton
                  value={JSON.stringify(testResult.engine.normalized, null, 2)}
                  label="JSON chuẩn"
                />
              )}
            </div>

            {!testResult ? (
              <div style={{ padding: 24, textAlign: 'center', opacity: 0.7 }}>
                Bấm <strong>Chạy kiểm thử</strong> để xem dữ liệu trích xuất và từng bước khớp quy tắc.
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  {testResult.engine.matched ? (
                    <span className="pill" style={{ background: 'rgba(16,185,129,0.14)', color: '#059669' }}>
                      <CheckCircle2 size={13} />
                      <span>
                        {testResult.engine.matched_rule
                          ? `Khớp quy tắc: ${testResult.engine.matched_rule.name} (v${testResult.engine.matched_rule.version})`
                          : 'Khớp bộ tách Ngân hàng VN mặc định (Fallback)'}
                      </span>
                    </span>
                  ) : (
                    <span className="pill" style={{ background: 'rgba(239,68,68,0.14)', color: '#dc2626' }}>
                      <AlertTriangle size={13} />
                      <span>Không khớp quy tắc nào</span>
                    </span>
                  )}
                  <span className="pill">Bank: {testResult.engine.bank_code}</span>
                  {testResult.engine.order_id && (
                    <span className="pill">Order: {testResult.engine.order_id}</span>
                  )}
                </div>

                {(!testResult.engine.validation.valid ||
                  testResult.engine.validation.missing_fields.length > 0 ||
                  testResult.engine.validation.invalid_fields.length > 0) && (
                  <div className="notice notice-warning" style={{ display: 'grid', gap: 4 }}>
                    <strong>Cảnh báo trường dữ liệu:</strong>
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

                <pre
                  style={{
                    margin: 0,
                    padding: 12,
                    borderRadius: 8,
                    background: 'rgba(15,23,42,0.06)',
                    fontSize: 12,
                    overflowX: 'auto',
                  }}
                >
                  {JSON.stringify(testResult.engine.normalized, null, 2)}
                </pre>

                {testResult.engine.rule_traces.length > 0 && (
                  <div style={{ display: 'grid', gap: 6 }}>
                    <strong style={{ fontSize: 13 }}>Nhật ký chạy từng quy tắc:</strong>
                    {testResult.engine.rule_traces.map((tr) => (
                      <div
                        key={tr.rule_id}
                        style={{
                          padding: 8,
                          borderRadius: 6,
                          border: '1px solid var(--border, #e2e8f0)',
                          fontSize: 12,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                          <span>
                            #{tr.priority} <strong>{tr.rule_name}</strong> ({tr.mode})
                          </span>
                          <span>
                            {tr.skipped_reason
                              ? `Bỏ qua (${tr.skipped_reason})`
                              : tr.matched && tr.valid
                                ? '✓ Khớp & Hợp lệ'
                                : tr.matched
                                  ? '⚠ Khớp nhưng thiếu/lỗi trường'
                                  : '— Không khớp'}{' '}
                            · {tr.elapsed_ms}ms
                          </span>
                        </div>
                        {tr.validation_errors.length > 0 && (
                          <div style={{ color: '#dc2626', marginTop: 4 }}>
                            {tr.validation_errors.join(' · ')}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: SAVED SAMPLES & ERROR LOGS */}
      {subTab === 'logs' && (
        <div style={{ display: 'grid', gap: 16 }}>
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Thông báo mẫu đã lưu ({config.saved_samples.length})</h2>
                <p className="panel-sub">
                  Chạy thử lại hàng loạt các mẫu thực tế mỗi khi bạn nâng cấp hoặc chỉnh sửa bộ quy tắc.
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
              <p style={{ opacity: 0.75 }}>
                Chưa có mẫu nào. Vào tab <strong>Kiểm thử Trực tiếp</strong> và bấm <strong>Lưu mẫu</strong>.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {config.saved_samples.map((s) => {
                  const br = batchResults[s.id];
                  return (
                    <div
                      key={s.id}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        border: '1px solid var(--border, #e2e8f0)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                        alignItems: 'center',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 240 }}>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong>{s.name}</strong>
                          <span className="pill">{s.source}</span>
                          {s.sender && <span className="pill">{s.sender}</span>}
                          {br && (
                            <span
                              className="pill"
                              style={{
                                color: br.matched && br.valid ? '#059669' : '#dc2626',
                              }}
                            >
                              {br.matched && br.valid
                                ? `✓ ${br.amount ?? 0} (${br.rule})`
                                : '✕ Lỗi / Không khớp'}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, fontFamily: 'monospace', opacity: 0.8, marginTop: 4 }}>
                          {s.rawMessage}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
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
                          Mở kiểm thử
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleDeleteSample(s.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>API nhận thông báo đa nguồn (`/api/ingest/universal`)</h2>
                <p className="panel-sub">
                  Hỗ trợ Telegram Bot, Android MacroDroid, SMS Gateway, Webhook và Email đi chung một Parser Engine.
                </p>
              </div>
              <CopyButton value={universalIngestCurl} label="lệnh cURL" />
            </div>
            <pre style={{ margin: 0, padding: 12, borderRadius: 8, background: 'rgba(15,23,42,0.06)', fontSize: 12, overflowX: 'auto' }}>
              {universalIngestCurl}
            </pre>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Lịch sử xử lý &amp; Lỗi Parser gần đây</h2>
                <p className="panel-sub">Theo dõi mọi thông báo bị bỏ qua, thiếu trường bắt buộc hoặc đã ghi nhận.</p>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <select
                  value={logsStatusFilter}
                  onChange={(e) => setLogsStatusFilter(e.target.value)}
                >
                  <option value="all">Tất cả trạng thái</option>
                  <option value="skipped">Chỉ lỗi / Bị bỏ qua</option>
                  <option value="processed">Thành công</option>
                  <option value="duplicate">Trùng lặp</option>
                </select>
                <button type="button" className="btn btn-sm" onClick={() => void loadLogs()} disabled={loadingLogs}>
                  <RefreshCw size={13} /> Làm mới
                </button>
              </div>
            </div>
            {logs.length === 0 ? (
              <p style={{ opacity: 0.75 }}>Chưa có bản ghi log nào.</p>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {logs.map((ev) => (
                  <div
                    key={ev.id}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      border: '1px solid var(--border, #e2e8f0)',
                      fontSize: 12.5,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span className="pill">{ev.channel}</span>
                        <span className="pill">{ev.status}</span>
                        <strong>{ev.sender || '(không rõ nguồn gửi)'}</strong>
                      </div>
                      <span style={{ opacity: 0.7 }}>{ev.received_at}</span>
                    </div>
                    {ev.preview && <div style={{ marginTop: 4, opacity: 0.85 }}>{ev.preview}</div>}
                    {ev.error_message && (
                      <div style={{ marginTop: 4, color: '#dc2626', fontWeight: 600 }}>
                        Lỗi Parser: {ev.error_message}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
