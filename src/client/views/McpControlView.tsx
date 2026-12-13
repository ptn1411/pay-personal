import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Lock,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { McpOauthSessionRecord } from '../../shared/types';
import {
  api,
  type AppSettingsWithOtter,
  type McpOauthClientRecord,
  type McpToolGroupId,
} from '../api';
import { CopyButton, useToast } from '../components/Toast';

interface McpToolGroupDef {
  id: McpToolGroupId;
  label: string;
  desc: string;
  toolCount: number;
  approxTokens: number;
}

const MCP_TOOL_GROUP_META: readonly McpToolGroupDef[] = [
  {
    id: 'ledger',
    label: 'Sổ thu chi & Đối soát',
    desc: 'Tổng quan doanh thu, tra cứu giao dịch, kiểm tra đơn hàng và nhận/bóc tách tin nhắn iPhone 5 bước.',
    toolCount: 9,
    approxTokens: 1250,
  },
  {
    id: 'pos_qr',
    label: 'Thu ngân, VietQR & Link thu tiền',
    desc: 'Tạo mã VietQR, quản lý link thanh toán và danh sách tài khoản ngân hàng nhận tiền.',
    toolCount: 9,
    approxTokens: 1650,
  },
  {
    id: 'studio',
    label: 'Cửa hàng, Mẫu bill & Bảng giá',
    desc: 'Cấu hình cửa hàng, 10 mẫu hoá đơn, QR Halftone và danh mục sản phẩm.',
    toolCount: 7,
    approxTokens: 1550,
  },
  {
    id: 'ops',
    label: 'Hộp thư, Regex, Workers AI & Bảo mật',
    desc: 'Xem hộp thư đến, quản lý webhook, quy tắc Regex Engine, Cloudflare Workers AI và cảnh báo Telegram.',
    toolCount: 7,
    approxTokens: 1450,
  },
];

const DEFAULT_CHATGPT_REDIRECT_URIS = [
  'https://chatgpt.com/aip/*',
  'https://chat.openai.com/aip/*',
];

function authMethodBadgeLabel(method: McpOauthClientRecord['token_endpoint_auth_method']): string {
  if (method === 'client_secret_basic') return 'Basic Secret';
  if (method === 'client_secret_post') return 'POST Secret';
  return 'PKCE Public (none)';
}

interface McpToolItem {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

interface McpResourceItem {
  uri: string;
  name: string;
  description?: string;
}

interface McpPromptItem {
  name: string;
  title?: string;
  description?: string;
}

type ClientTab = 'chatgpt' | 'antigravity' | 'claude' | 'curl';
type WidgetTab = 'qr-checkout' | 'dashboard' | 'shop-studio';
type PreviewTheme = 'light' | 'dark';

interface WidgetPreviewSpec {
  id: WidgetTab;
  label: string;
  uri: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  caption: string;
}

const WIDGET_SPECS: readonly WidgetPreviewSpec[] = [
  {
    id: 'qr-checkout',
    label: 'Thẻ VietQR & Đối soát',
    uri: 'ui://pay-personal/qr-checkout.html',
    toolName: 'generate_vietqr',
    toolArgs: { amount: 150000, content: 'DH1024', template: 'standee', badge: 'PAY' },
    caption: 'Đổi mẫu QR trực tiếp hoặc bấm Kiểm tra tiền về để gọi MCP tools/call thật.',
  },
  {
    id: 'dashboard',
    label: 'Bảng Doanh thu 7 ngày',
    uri: 'ui://pay-personal/dashboard.html',
    toolName: 'get_dashboard_summary',
    toolArgs: {},
    caption: 'Biểu đồ thu/chi 7 ngày, số dư tài khoản và lọc giao dịch trực tiếp từ D1.',
  },
  {
    id: 'shop-studio',
    label: 'Xưởng Mẫu hoá đơn',
    uri: 'ui://pay-personal/shop-studio.html',
    toolName: 'get_shop_settings',
    toolArgs: {},
    caption: 'Chọn 1 trong 10 mẫu hoá đơn và màu chủ đạo rồi lưu cấu hình qua MCP.',
  },
];

const WIDGET_TAB_BY_TOOL: Partial<Record<string, WidgetTab>> = {
  generate_vietqr: 'qr-checkout',
  create_payment_link: 'qr-checkout',
  check_order_payment: 'qr-checkout',
  get_dashboard_summary: 'dashboard',
  list_transactions: 'dashboard',
  get_shop_settings: 'shop-studio',
  configure_receipt_style: 'shop-studio',
  update_shop_settings: 'shop-studio',
};

interface WidgetPreviewOverride {
  widgetId: WidgetTab;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
  eventLabel: string;
}

const QUICK_AI_PROMPTS = [
  {
    id: 'full-setup',
    label: 'Cấu hình trọn gói A-Z',
    text: 'Hãy kiểm tra và cấu hình trọn gói cửa hàng giúp tôi',
  },
  {
    id: 'receipt-qr',
    label: 'Đổi mẫu bill & QR quầy',
    text: 'Hãy kiểm tra các mẫu hoá đơn trong pay://receipt/templates, chọn mẫu phù hợp với quán của tôi rồi cấu hình bằng configure_receipt_style và sinh mã QR quầy đẹp bằng generate_vietqr.',
  },
  {
    id: 'menu-link',
    label: 'Nhập menu & tạo link thử',
    text: 'Hãy nhập thực đơn sau vào bảng giá bằng manage_product_catalog rồi tạo 1 link thanh toán mẫu có chi tiết món bằng create_payment_link.',
  },
  {
    id: 'audit-mail',
    label: 'Soát doanh thu & hộp thư',
    text: 'Hãy tổng hợp doanh thu hôm nay, kiểm tra các đơn đang chờ và rà soát hộp thư đến (list_inbound_events) xem có mail xác nhận Gmail hoặc mail lỗi nào không.',
  },
  {
    id: 'iphone-regex-ai',
    label: 'Tạo Regex & Workers AI cho iPhone',
    text: 'Hãy kiểm tra cấu hình Regex & Workers AI qua get_regex_and_ai_config, chạy thử parse_bank_message (ai_mode="force") với thông báo iPhone của tôi rồi dùng manage_workers_ai hoặc manage_regex_rules để tạo và lưu quy tắc Regex an toàn ReDoS.',
  },
] as const;

const SAMPLE_ARGS_BY_TOOL: Record<string, Record<string, unknown>> = {
  get_dashboard_summary: {},
  list_transactions: { page: 1, limit: 10 },
  get_transaction_detail: { id: 1 },
  check_order_payment: { order_code: 'DH1024' },
  list_bank_accounts: { include_supported_banks: false },
  generate_vietqr: {
    amount: 150000,
    content: 'DH1024',
    template: 'standee',
    badge: 'PAY',
  },
  list_payment_links: { limit: 20 },
  list_webhooks_and_deliveries: { include_deliveries: true, limit: 10 },
  parse_bank_message: {
    source: 'ios_shortcut',
    sender: 'TPBank',
    text: 'TPBank: +150.000 VND vao TK 69238686888. Noi dung: DH1024 thanh toan don hang. SO GD: 667ITC1260000011',
    ai_mode: 'force',
  },
  ingest_notification: {
    source: 'ios_shortcut',
    sender: 'TPBank',
    text: 'TPBank: +150.000 VND vao TK 69238686888. Noi dung: DH1024 thanh toan don hang. SO GD: 667ITC1260000011',
    ai_mode: 'auto',
  },
  get_regex_and_ai_config: {
    validate_pattern: 'TK\\s*(?<account>\\d+)[^+-]*(?<amount>[+-]?\\s*[\\d.,]+)',
    sample_source: 'ios_shortcut',
    sample_sender: 'TPBank',
    sample_text: 'TPBank: +150.000 VND vao TK 69238686888. ND: DH1024',
  },
  manage_regex_rules: {
    action: 'create',
    rule: {
      name: 'iPhone ShopPay Push',
      mode: 'regex',
      regex_pattern: 'ShopPay\\s+v[uừ]a\\s+c[oộ]ng\\s+(?<amount>[\\d.,]+)\\s*[đd].*?(?<orderId>DH\\d+)',
      sources: ['ios_shortcut'],
      direction_mode: 'in',
      currency: 'VND',
      priority: 220,
    },
  },
  manage_workers_ai: {
    action: 'test_classify',
    source: 'ios_shortcut',
    sender: 'ShopPay',
    text: 'Ví ShopPay vừa cộng 185.000đ cho đơn DH8899 (Mã tham chiếu SP2026121099)',
  },
  get_shop_settings: {},
  list_inbound_events: { channel: 'email', limit: 10 },
  create_payment_link: {
    title: 'Đơn hàng tạo qua AI',
    items: [
      { name: 'Cà phê sữa đá', qty: 2, price: 29000 },
      { name: 'Bánh sừng bò', qty: 1, price: 32000 },
    ],
    discount: 5000,
    customer_name: 'Khách đặt qua AI',
    expires_in_minutes: 60,
  },
  cancel_payment_link: { order_code: 'PAY123456' },
  delete_payment_link: { order_code: 'PAY123456' },
  upsert_bank_account: {
    bank_code: 'TPB',
    account_number: '69238686888',
    account_holder: 'PHAM THANH NAM',
    default_prefix: 'DH',
    is_default: true,
  },
  set_default_bank_account: { id: 1 },
  delete_bank_account: { id: 999 },
  update_shop_settings: {
    qr_subtitle: 'Quét mã VietQR để thanh toán',
  },
  configure_receipt_style: {
    template: 'ticket_stub',
    accent_color: '#047857',
    font_style: 'sans',
    header_align: 'center',
    divider_style: 'dashed',
    show_logo: true,
    logo_shape: 'rounded',
    logo_size: 56,
    custom_tagline: 'Pha chế thủ công mỗi ngày',
    stamp_label: 'ĐÃ THANH TOÁN',
    receipt_footer: 'Cảm ơn Quý khách và hẹn gặp lại!',
    bill_prefix: 'HD',
    bill_seq_mode: 'date_random',
  },
  configure_alerts_and_security: {
    telegram_enabled: false,
    ai_fallback_enabled: true,
    strict_email_whitelist: true,
    senders_action: 'add',
    senders: ['no-reply@tpb.vn'],
    staff_viewer_enabled: false,
    staff_allowed_banks: ['TPB'],
  },
  manage_halftone_presets: {
    action: 'create_procedural',
    name: 'Sóng xanh cửa hàng',
    dither: 'floyd',
    contrast: 1.3,
    brightness: 0,
    color_mode: 'custom',
    fg: '#1d4ed8',
    bg: '#ffffff',
  },
  manage_webhook: { action: 'test', id: 1 },
  record_manual_transaction: {
    amount: 150000,
    transaction_type: 'credit',
    order_code: 'DH1024',
    sender_name: 'KHACH TEST MCP',
    description: 'DH1024 thanh toan qua AI MCP',
  },
  get_product_catalog: {},
  configure_catalog_api: {
    save: false,
    sample_json: {
      products: [
        { title: 'Cà phê sữa đá', variants: [{ price: 29, sku: 'CF01' }], product_type: 'Đồ uống' },
      ],
    },
    mapping: {
      preset: 'custom',
      items_path: 'products',
      name_path: 'title',
      price_path: 'variants.0.price',
      sku_path: 'variants.0.sku',
      category_path: 'product_type',
      price_multiplier: 1000,
    },
  },
  manage_product_catalog: {
    action: 'import_lines',
    lines_text: 'Cà phê muối - 35k\nTrà đào cam sả | 39.000',
  },
};

function buildWidgetHostContext(theme: PreviewTheme) {
  const isDark = theme === 'dark';
  return {
    theme,
    platform: 'web',
    displayMode: 'inline',
    locale: 'vi-VN',
    timeZone: 'Asia/Ho_Chi_Minh',
    containerDimensions: { maxHeight: 760 },
    styles: {
      variables: {
        '--color-background-primary': isDark ? '#0f192d' : '#ffffff',
        '--color-background-secondary': isDark ? '#14213a' : '#f8fafc',
        '--color-background-tertiary': isDark ? '#0b1324' : '#f1f5f9',
        '--color-background-success': isDark ? 'rgba(16, 185, 129, 0.16)' : '#ecfdf5',
        '--color-background-danger': isDark ? 'rgba(239, 68, 68, 0.16)' : '#fef2f2',
        '--color-text-primary': isDark ? '#f1f5f9' : '#0f172a',
        '--color-text-secondary': isDark ? '#cbd5e1' : '#334155',
        '--color-text-tertiary': isDark ? '#9fb0c7' : '#526071',
        '--color-text-success': isDark ? '#34d399' : '#0b6b43',
        '--color-text-danger': isDark ? '#f87171' : '#b91c1c',
        '--color-border-primary': isDark ? '#2b4168' : '#cbd5e1',
        '--color-border-secondary': isDark ? '#1e2f4d' : '#e2e8f0',
        '--color-ring-primary': isDark ? 'rgba(96, 165, 250, 0.35)' : 'rgba(29, 112, 232, 0.25)',
        '--font-sans': "'Be Vietnam Pro', system-ui, sans-serif",
      },
    },
  };
}

function formatSessionDate(iso: string | null): string {
  if (!iso) return 'Chưa phát sinh';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function hasWriteScope(scope: string): boolean {
  return scope
    .split(/\s+/)
    .map((s) => s.trim())
    .includes('mcp:write');
}

export function McpControlView({
  refreshTrigger = 0,
  onMutated,
}: {
  refreshTrigger?: number;
  onMutated?: () => void;
}) {
  const [settings, setSettings] = useState<AppSettingsWithOtter | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const [savingToolGroups, setSavingToolGroups] = useState(false);

  const [clientTab, setClientTab] = useState<ClientTab>('chatgpt');
  const [copiedPromptId, setCopiedPromptId] = useState<string | null>(null);
  const [copiedCreatorPrompt, setCopiedCreatorPrompt] = useState(false);

  const [oauthSessions, setOauthSessions] = useState<McpOauthSessionRecord[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [revokingSessionId, setRevokingSessionId] = useState<number | null>(null);

  const [oauthClients, setOauthClients] = useState<McpOauthClientRecord[]>([]);
  const [loadingClients, setLoadingClients] = useState(false);
  const [deletingClientId, setDeletingClientId] = useState<string | null>(null);
  const [newClientName, setNewClientName] = useState('ChatGPT Custom GPT');
  const [newClientAuthMethod, setNewClientAuthMethod] = useState<
    'none' | 'client_secret_post' | 'client_secret_basic'
  >('client_secret_basic');
  const [newClientRedirectsText, setNewClientRedirectsText] = useState(
    DEFAULT_CHATGPT_REDIRECT_URIS.join('\n'),
  );
  const [creatingClient, setCreatingClient] = useState(false);
  const [showManualOauthClients, setShowManualOauthClients] = useState(false);
  const [createdClientSecretInfo, setCreatedClientSecretInfo] = useState<{
    client_id: string;
    client_name: string;
    client_secret?: string;
    auth_method: McpOauthClientRecord['token_endpoint_auth_method'];
  } | null>(null);

  const [tools, setTools] = useState<McpToolItem[]>([]);
  const [resources, setResources] = useState<McpResourceItem[]>([]);
  const [prompts, setPrompts] = useState<McpPromptItem[]>([]);
  const [loadingRegistry, setLoadingRegistry] = useState(true);
  const [filterMode, setFilterMode] = useState<'all' | 'read' | 'write'>('all');
  const [toolSearch, setToolSearch] = useState('');

  const [selectedTool, setSelectedTool] = useState<string>('get_dashboard_summary');
  const [argsJsonText, setArgsJsonText] = useState('{}');
  const [runningTool, setRunningTool] = useState(false);
  const [toolLatencyMs, setToolLatencyMs] = useState<number | null>(null);
  const [toolOutput, setToolOutput] = useState<string>('');
  const [toolFailed, setToolFailed] = useState(false);
  const [showRawWorkbench, setShowRawWorkbench] = useState(false);

  const [activeWidget, setActiveWidget] = useState<WidgetTab>('qr-checkout');
  const [previewTheme, setPreviewTheme] = useState<PreviewTheme>(() =>
    typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark'
      ? 'dark'
      : 'light',
  );
  const [widgetSrc, setWidgetSrc] = useState<string>('');
  const [widgetLoadSeq, setWidgetLoadSeq] = useState(0);
  const [widgetError, setWidgetError] = useState<string | null>(null);
  const [loadingWidget, setLoadingWidget] = useState(false);
  const [iframeHeight, setIframeHeight] = useState(500);
  const [lastWidgetEvent, setLastWidgetEvent] = useState<string>('');

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const widgetInitializedRef = useRef(false);
  const pendingToolPayloadRef = useRef<{
    arguments: Record<string, unknown>;
    result: Record<string, unknown>;
  } | null>(null);
  const skipNextWidgetReloadRef = useRef(false);
  const loadedWidgetIdRef = useRef<WidgetTab | null>(null);
  const customWidgetOverrideRef = useRef<WidgetPreviewOverride | null>(null);
  const previewThemeRef = useRef<PreviewTheme>(previewTheme);
  const onMutatedRef = useRef(onMutated);

  previewThemeRef.current = previewTheme;
  onMutatedRef.current = onMutated;

  const { notify, copyText } = useToast();

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://pay-personal.workers.dev';
  const mcpUrl = `${origin}/mcp`;
  const openApiUrl = `${origin}/openapi.json`;
  const oauthAuthorizeUrl = `${origin}/oauth/authorize`;
  const oauthTokenUrl = `${origin}/oauth/token`;
  const oauthDiscoveryUrl = `${origin}/.well-known/oauth-protected-resource`;
  const codexAddCommand = `codex mcp add pay-personal --url ${mcpUrl}`;

  const pluginCreatorPrompt = useMemo(
    () =>
      [
        'Create a ChatGPT Plugin / MCP Connector named "Pay Personal — VietQR & Sổ Thu Chi".',
        `- Streamable HTTP MCP endpoint: ${mcpUrl}`,
        `- Authentication: OAuth 2.1 + PKCE (auto-discovered via ${oauthDiscoveryUrl}, scopes: mcp:read mcp:write).`,
        '- Core workflows to expose clearly:',
        '  1) Daily revenue & bank transfer reconciliation (get_dashboard_summary, list_transactions, check_order_payment, list_inbound_events).',
        '  2) Itemized VietQR payment links & studio QR cards (list_bank_accounts, get_product_catalog, create_payment_link, generate_vietqr).',
        '  3) Catalog API JSON inspection & mapping (configure_catalog_api dry-run first, manage_product_catalog).',
        '  4) Customizing the 10 receipt templates & shop settings (pay://receipt/templates, get_shop_settings, configure_receipt_style, update_shop_settings).',
        '- Render interactive MCP Apps UI widgets (ui://pay-personal/qr-checkout.html, ui://pay-personal/dashboard.html, ui://pay-personal/shop-studio.html) whenever returned in _meta.ui.resourceUri.',
      ].join('\n'),
    [mcpUrl, oauthDiscoveryUrl],
  );

  const loadOauthSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await api.listMcpOauthSessions();
      setOauthSessions(Array.isArray(res.data) ? res.data : []);
    } catch {
      setOauthSessions([]);
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  const loadOauthClients = useCallback(async () => {
    setLoadingClients(true);
    try {
      const res = await api.listMcpOauthClients();
      setOauthClients(Array.isArray(res.data) ? res.data : []);
    } catch {
      setOauthClients([]);
    } finally {
      setLoadingClients(false);
    }
  }, []);

  const refreshToolsList = useCallback(async () => {
    const toolsRes = await api.callMcpRpc({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list' });
    const tResult = (toolsRes.result || {}) as { tools?: McpToolItem[] };
    const nextTools = Array.isArray(tResult.tools) ? tResult.tools : [];
    setTools(nextTools);
    if (nextTools.length > 0 && !nextTools.some((t) => t.name === selectedTool)) {
      const first = nextTools[0].name;
      setSelectedTool(first);
      setArgsJsonText(JSON.stringify(SAMPLE_ARGS_BY_TOOL[first] ?? {}, null, 2));
    }
  }, [selectedTool]);

  const loadAll = useCallback(async () => {
    setLoadingRegistry(true);
    try {
      const setRes = await api.getSettings();
      setSettings(setRes.data);
      const [toolsRes, resRes, promptsRes, sessionsRes, clientsRes] = await Promise.all([
        api.callMcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        api.callMcpRpc({ jsonrpc: '2.0', id: 2, method: 'resources/list' }),
        api.callMcpRpc({ jsonrpc: '2.0', id: 3, method: 'prompts/list' }),
        api.listMcpOauthSessions().catch(() => ({ data: [] as McpOauthSessionRecord[] })),
        api.listMcpOauthClients().catch(() => ({ data: [] as McpOauthClientRecord[] })),
      ]);
      const tResult = (toolsRes.result || {}) as { tools?: McpToolItem[] };
      const rResult = (resRes.result || {}) as { resources?: McpResourceItem[] };
      const pResult = (promptsRes.result || {}) as { prompts?: McpPromptItem[] };
      setTools(Array.isArray(tResult.tools) ? tResult.tools : []);
      setResources(Array.isArray(rResult.resources) ? rResult.resources : []);
      setPrompts(Array.isArray(pResult.prompts) ? pResult.prompts : []);
      setOauthSessions(Array.isArray(sessionsRes.data) ? sessionsRes.data : []);
      setOauthClients(Array.isArray(clientsRes.data) ? clientsRes.data : []);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được cài đặt Trợ lý AI', 'error');
    } finally {
      setLoadingRegistry(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTrigger]);

  const activeWidgetSpec = useMemo(
    () => WIDGET_SPECS.find((w) => w.id === activeWidget) || WIDGET_SPECS[0],
    [activeWidget],
  );

  const pushPendingToolPayloadToIframe = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    const payload = pendingToolPayloadRef.current;
    if (!win || !widgetInitializedRef.current || !payload) return;
    win.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: payload.arguments },
      },
      '*',
    );
    win.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: payload.result,
      },
      '*',
    );
  }, []);

  const loadWidgetPreview = useCallback(
    async (spec: WidgetPreviewSpec, override?: WidgetPreviewOverride) => {
      setLoadingWidget(true);
      setWidgetError(null);
      setLastWidgetEvent('');
      widgetInitializedRef.current = false;
      pendingToolPayloadRef.current = null;
      loadedWidgetIdRef.current = spec.id;
      try {
        const resourcePromise = api.callMcpRpc({
          jsonrpc: '2.0',
          id: 901,
          method: 'resources/read',
          params: { uri: spec.uri },
        });
        const toolPromise = override
          ? Promise.resolve(null)
          : api.callMcpRpc({
              jsonrpc: '2.0',
              id: 902,
              method: 'tools/call',
              params: { name: spec.toolName, arguments: spec.toolArgs },
            });
        const [resourceRes, toolRes] = await Promise.all([resourcePromise, toolPromise]);

        if (resourceRes.error) {
          const errObj = resourceRes.error as { message?: string };
          throw new Error(errObj.message || 'Widget giao diện chưa sẵn sàng trên máy chủ MCP');
        }

        const rResult = (resourceRes.result || {}) as { contents?: Array<{ text?: string }> };
        const html = rResult.contents?.[0]?.text || '';
        if (!html) {
          throw new Error(`Không tìm thấy nội dung HTML cho ${spec.uri}`);
        }

        const tResult = override
          ? override.result
          : ((toolRes?.result || {
              content: [{ type: 'text', text: 'Không tải được dữ liệu mẫu' }],
              isError: Boolean(toolRes?.error),
            }) as Record<string, unknown>);

        pendingToolPayloadRef.current = {
          arguments: override ? override.arguments : spec.toolArgs,
          result: tResult,
        };
        setWidgetSrc(`/api/mcp/widget-preview?uri=${encodeURIComponent(spec.uri)}`);
        setWidgetLoadSeq((n) => n + 1);
        setIframeHeight(520);
        setLastWidgetEvent(override ? override.eventLabel : `Đã nạp dữ liệu thật từ ${spec.toolName}`);
        pushPendingToolPayloadToIframe();
      } catch (err) {
        setWidgetSrc('');
        setWidgetError(err instanceof Error ? err.message : 'Không tải được widget xem trước');
      } finally {
        setLoadingWidget(false);
      }
    },
    [pushPendingToolPayloadToIframe],
  );

  useEffect(() => {
    const pendingOverride = customWidgetOverrideRef.current;
    if (pendingOverride && pendingOverride.widgetId === activeWidgetSpec.id) {
      customWidgetOverrideRef.current = null;
      skipNextWidgetReloadRef.current = false;
      void loadWidgetPreview(activeWidgetSpec, pendingOverride);
      return;
    }
    if (skipNextWidgetReloadRef.current && loadedWidgetIdRef.current === activeWidgetSpec.id) {
      skipNextWidgetReloadRef.current = false;
      return;
    }
    skipNextWidgetReloadRef.current = false;
    void loadWidgetPreview(activeWidgetSpec);
  }, [activeWidgetSpec, loadWidgetPreview, refreshTrigger]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !widgetInitializedRef.current) return;
    win.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: buildWidgetHostContext(previewTheme),
      },
      '*',
    );
  }, [previewTheme]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data as
        | {
            jsonrpc?: string;
            id?: string | number | null;
            method?: string;
            params?: Record<string, unknown>;
          }
        | null
        | undefined;
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return;

      if (msg.method === 'ui/initialize') {
        win.postMessage(
          {
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              protocolVersion: '2025-03-26',
              hostInfo: { name: 'pay-personal-preview', version: '1.0.0' },
              hostCapabilities: {
                openLinks: {},
                serverTools: {},
              },
              hostContext: buildWidgetHostContext(previewThemeRef.current),
            },
          },
          '*',
        );
        return;
      }

      if (msg.method === 'ui/notifications/initialized') {
        widgetInitializedRef.current = true;
        win.postMessage(
          {
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: buildWidgetHostContext(previewThemeRef.current),
          },
          '*',
        );
        pushPendingToolPayloadToIframe();
        return;
      }

      if (msg.method === 'ui/notifications/size-changed') {
        const h = Number(msg.params?.height);
        if (Number.isFinite(h) && h > 0) {
          setIframeHeight(Math.max(420, Math.min(820, Math.ceil(h) + 12)));
        }
        return;
      }

      if (msg.method === 'ping') {
        if (msg.id !== undefined) {
          win.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
        }
        return;
      }

      if (msg.method === 'ui/open-link') {
        const rawUrl = typeof msg.params?.url === 'string' ? msg.params.url.trim() : '';
        let resolvedUrl = '';
        try {
          const parsed = new URL(rawUrl, window.location.origin);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            resolvedUrl = parsed.toString();
          }
        } catch {
          resolvedUrl = '';
        }
        if (resolvedUrl) {
          window.open(resolvedUrl, '_blank', 'noopener,noreferrer');
        }
        if (msg.id !== undefined) {
          win.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*');
        }
        return;
      }

      if (msg.method === 'tools/call') {
        const callParams = msg.params || {};
        const toolName = typeof callParams.name === 'string' ? callParams.name : '';
        const callId = msg.id;
        void api
          .callMcpRpc({
            jsonrpc: '2.0',
            id: typeof callId === 'number' || typeof callId === 'string' ? callId : Date.now(),
            method: 'tools/call',
            params: callParams,
          })
          .then((rpcRes) => {
            const resultObj = rpcRes.result as { isError?: boolean } | undefined;
            const hasErr = Boolean(rpcRes.error || resultObj?.isError);
            if (!hasErr && toolName && toolName !== 'generate_vietqr' && toolName !== 'get_dashboard_summary' && toolName !== 'get_shop_settings' && toolName !== 'list_transactions' && toolName !== 'check_order_payment') {
              skipNextWidgetReloadRef.current = true;
              onMutatedRef.current?.();
            }
            setLastWidgetEvent(
              toolName ? `Widget vừa gọi ${toolName} (${hasErr ? 'bị chặn / lỗi' : 'thành công'})` : 'Đã xử lý tools/call',
            );
            iframeRef.current?.contentWindow?.postMessage(
              {
                jsonrpc: '2.0',
                id: callId ?? null,
                ...(rpcRes.error ? { error: rpcRes.error } : { result: rpcRes.result }),
              },
              '*',
            );
          })
          .catch((err) => {
            iframeRef.current?.contentWindow?.postMessage(
              {
                jsonrpc: '2.0',
                id: callId ?? null,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : 'Lỗi gọi MCP tool từ widget',
                },
              },
              '*',
            );
          });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [pushPendingToolPayloadToIframe]);

  const handleToggleSetting = async (patch: Partial<Pick<AppSettingsWithOtter, 'mcp_enabled' | 'mcp_allow_write'>>) => {
    setSavingToggle(true);
    try {
      const res = await api.updateSettings(patch);
      setSettings(res.data);
      notify('Đã cập nhật quyền cho trợ lý AI');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật thất bại', 'error');
    } finally {
      setSavingToggle(false);
    }
  };

  const disabledToolGroups = useMemo<McpToolGroupId[]>(
    () => (Array.isArray(settings?.mcp_disabled_groups) ? settings.mcp_disabled_groups : []),
    [settings],
  );

  const enabledGroupStats = useMemo(() => {
    const activeGroups = MCP_TOOL_GROUP_META.filter((g) => !disabledToolGroups.includes(g.id));
    return {
      groupCount: activeGroups.length,
      toolCount: activeGroups.reduce((acc, g) => acc + g.toolCount, 0),
      approxTokens: activeGroups.reduce((acc, g) => acc + g.approxTokens, 0),
    };
  }, [disabledToolGroups]);

  const applyDisabledToolGroups = async (nextDisabled: McpToolGroupId[], label?: string) => {
    setSavingToolGroups(true);
    try {
      const res = await api.updateSettings({ mcp_disabled_groups: nextDisabled });
      setSettings(res.data);
      await refreshToolsList();
      notify(label ? `Đã áp dụng nhóm công cụ: ${label}` : 'Đã cập nhật nhóm công cụ AI');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể cập nhật nhóm công cụ AI', 'error');
    } finally {
      setSavingToolGroups(false);
    }
  };

  const handleToggleToolGroup = (groupId: McpToolGroupId) => {
    const currentlyDisabled = disabledToolGroups.includes(groupId);
    const nextDisabled = currentlyDisabled
      ? disabledToolGroups.filter((g) => g !== groupId)
      : [...disabledToolGroups, groupId];
    void applyDisabledToolGroups(nextDisabled);
  };

  const handleCreateOauthClient = async (e: React.FormEvent) => {
    e.preventDefault();
    const clientName = newClientName.trim();
    const redirectUris = newClientRedirectsText
      .split(/\r?\n|,/)
      .map((u) => u.trim())
      .filter(Boolean);
    if (!clientName) {
      notify('Vui lòng nhập tên ứng dụng / OAuth Client', 'error');
      return;
    }
    if (redirectUris.length === 0) {
      notify('Vui lòng nhập ít nhất 1 Callback Redirect URI', 'error');
      return;
    }
    setCreatingClient(true);
    try {
      const res = await api.createMcpOauthClient({
        client_name: clientName,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: newClientAuthMethod,
      });
      setCreatedClientSecretInfo({
        client_id: res.data.client_id,
        client_name: res.data.client_name,
        client_secret: res.client_secret,
        auth_method: res.data.token_endpoint_auth_method,
      });
      await loadOauthClients();
      notify(`Đã tạo OAuth Client "${res.data.client_name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tạo OAuth Client', 'error');
    } finally {
      setCreatingClient(false);
    }
  };

  const handleDeleteOauthClient = async (client: McpOauthClientRecord) => {
    setDeletingClientId(client.client_id);
    try {
      await api.deleteMcpOauthClient(client.client_id);
      if (createdClientSecretInfo?.client_id === client.client_id) {
        setCreatedClientSecretInfo(null);
      }
      await Promise.all([loadOauthClients(), loadOauthSessions()]);
      notify(`Đã xoá OAuth Client "${client.client_name}" và thu hồi các token liên quan`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xoá OAuth Client', 'error');
    } finally {
      setDeletingClientId(null);
    }
  };

  const handleRotateKey = async () => {
    setRotating(true);
    try {
      const res = await api.rotateKeys('mcp_key');
      setSettings(res.data);
      setConfirmRotate(false);
      notify('Đã tạo mã kết nối AI mới (mã cũ không còn hiệu lực)');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Đổi mã kết nối AI thất bại', 'error');
    } finally {
      setRotating(false);
    }
  };

  const handleRevokeOauthSession = async (id: number) => {
    setRevokingSessionId(id);
    try {
      const res = await api.revokeMcpOauthSession(id);
      setOauthSessions(Array.isArray(res.data) ? res.data : []);
      notify('Đã thu hồi phiên OAuth 2.1');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể thu hồi phiên OAuth', 'error');
    } finally {
      setRevokingSessionId(null);
    }
  };

  const handleCopyQuickPrompt = (id: string, text: string) => {
    copyText(text, 'câu lệnh mẫu AI');
    setCopiedPromptId(id);
    window.setTimeout(() => {
      setCopiedPromptId((prev) => (prev === id ? null : prev));
    }, 1800);
  };

  const handleCopyCreatorPrompt = () => {
    copyText(pluginCreatorPrompt, 'câu lệnh @Plugin Creator');
    setCopiedCreatorPrompt(true);
    window.setTimeout(() => setCopiedCreatorPrompt(false), 1800);
  };

  const selectTool = (toolName: string) => {
    setSelectedTool(toolName);
    const sample = SAMPLE_ARGS_BY_TOOL[toolName] ?? {};
    setArgsJsonText(JSON.stringify(sample, null, 2));
    setToolOutput('');
    setToolLatencyMs(null);
    setToolFailed(false);
  };

  const handleRunTool = async () => {
    let parsedArgs: Record<string, unknown> = {};
    try {
      const raw = argsJsonText.trim() ? JSON.parse(argsJsonText) : {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Nội dung tuỳ chọn phải nằm trong cặp dấu ngoặc nhọn { ... }');
      }
      parsedArgs = raw as Record<string, unknown>;
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Nội dung tuỳ chọn chưa đúng định dạng', 'error');
      return;
    }

    setRunningTool(true);
    setShowRawWorkbench(true);
    const started = performance.now();
    try {
      const rpcRes = await api.callMcpRpc({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: selectedTool,
          arguments: parsedArgs,
        },
      });
      setToolLatencyMs(Math.round(performance.now() - started));
      const resultObj = rpcRes.result as { isError?: boolean; structuredContent?: unknown } | undefined;
      const hasErr = Boolean(rpcRes.error || resultObj?.isError);
      setToolFailed(hasErr);
      setToolOutput(JSON.stringify(rpcRes.result ?? rpcRes.error ?? rpcRes, null, 2));
      const toolDef = tools.find((t) => t.name === selectedTool);
      const willMutate = Boolean(!hasErr && toolDef && !toolDef.annotations?.readOnlyHint);
      const targetWidget = WIDGET_TAB_BY_TOOL[selectedTool];
      if (targetWidget) {
        const resultPayload = (
          rpcRes.result
            ? rpcRes.result
            : {
                content: [{ type: 'text', text: JSON.stringify(rpcRes.error ?? { error: 'Lỗi thực thi công cụ' }) }],
                isError: true,
              }
        ) as Record<string, unknown>;
        const eventLabel = `Đã đẩy kết quả chạy thử từ ${selectedTool}`;
        if (activeWidget === targetWidget && widgetSrc && widgetInitializedRef.current) {
          pendingToolPayloadRef.current = { arguments: parsedArgs, result: resultPayload };
          setLastWidgetEvent(eventLabel);
          pushPendingToolPayloadToIframe();
          if (willMutate) skipNextWidgetReloadRef.current = true;
        } else {
          const override: WidgetPreviewOverride = {
            widgetId: targetWidget,
            arguments: parsedArgs,
            result: resultPayload,
            eventLabel,
          };
          if (activeWidget !== targetWidget) {
            customWidgetOverrideRef.current = override;
            setActiveWidget(targetWidget);
          } else {
            if (willMutate) skipNextWidgetReloadRef.current = true;
            void loadWidgetPreview(activeWidgetSpec, override);
          }
        }
      }
      if (willMutate) {
        onMutated?.();
      }
    } catch (err) {
      setToolLatencyMs(Math.round(performance.now() - started));
      setToolFailed(true);
      setToolOutput(JSON.stringify({ error: err instanceof Error ? err.message : 'Không chạy được lệnh thử' }, null, 2));
    } finally {
      setRunningTool(false);
    }
  };

  const handleReadResource = async (uri: string) => {
    setRunningTool(true);
    setShowRawWorkbench(true);
    const started = performance.now();
    try {
      const rpcRes = await api.callMcpRpc({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'resources/read',
        params: { uri },
      });
      setToolLatencyMs(Math.round(performance.now() - started));
      setToolFailed(Boolean(rpcRes.error));
      setToolOutput(JSON.stringify(rpcRes.result ?? rpcRes.error, null, 2));
    } catch (err) {
      setToolFailed(true);
      setToolOutput(JSON.stringify({ error: err instanceof Error ? err.message : 'Không đọc được dữ liệu' }, null, 2));
    } finally {
      setRunningTool(false);
    }
  };

  const filteredTools = useMemo(() => {
    const q = toolSearch.trim().toLowerCase();
    return tools.filter((t) => {
      const isRead = Boolean(t.annotations?.readOnlyHint);
      if (filterMode === 'read' && !isRead) return false;
      if (filterMode === 'write' && isRead) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        (t.title || '').toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q)
      );
    });
  }, [tools, filterMode, toolSearch]);

  const activeToolDef = useMemo(
    () => tools.find((t) => t.name === selectedTool) || null,
    [tools, selectedTool],
  );

  const mcpKey = settings?.mcp_api_key || '';
  const maskedKey = mcpKey
    ? showKey
      ? mcpKey
      : `${mcpKey.slice(0, 10)}••••••••••••••••••••`
    : '';

  const configSnippet = useMemo(() => {
    const tokenDisplay = mcpKey || 'mcp_live_your_key';
    if (clientTab === 'antigravity') {
      return JSON.stringify(
        {
          mcpServers: {
            'pay-personal': {
              serverUrl: mcpUrl,
              headers: {
                Authorization: `Bearer ${tokenDisplay}`,
              },
            },
          },
        },
        null,
        2,
      );
    }
    if (clientTab === 'claude') {
      return JSON.stringify(
        {
          mcpServers: {
            'pay-personal': {
              command: 'node',
              args: ['scripts/mcp-stdio.mjs'],
              env: {
                PAY_PERSONAL_URL: mcpUrl,
                PAY_PERSONAL_MCP_KEY: tokenDisplay,
              },
            },
          },
        },
        null,
        2,
      );
    }
    return `curl -X POST "${mcpUrl}" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json" \\
  -H "Authorization: Bearer ${tokenDisplay}" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  }, [clientTab, mcpUrl, mcpKey]);

  const readCount = tools.filter((t) => t.annotations?.readOnlyHint).length;
  const writeCount = tools.length - readCount;
  const registrySummary = loadingRegistry ? 'Đang tải danh sách công cụ…'
    : !settings?.mcp_enabled ? 'Kết nối trợ lý AI đang tắt'
    : `${tools.length} công cụ (${readCount} xem · ${writeCount} cấu hình) · ${resources.length} tài nguyên · ${prompts.length} hướng dẫn`;

  if (!settings) {
    return <section className="panel panel-body">
      <h1>Trợ lý AI quản lý cửa hàng</h1>
      {loadingRegistry ? <div className="skeleton load-placeholder" role="status" aria-label="Đang tải cấu hình trợ lý AI" />
        : <button type="button" className="btn" onClick={() => void loadAll()}>Tải lại cấu hình</button>}
    </section>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <header className="page-header">
        <div>
          <h1>Trợ lý AI quản lý cửa hàng (MCP)</h1>
          <p>
            Kết nối ChatGPT, Codex, Antigravity, Claude hoặc Cursor qua OAuth 2.1 hoặc Bearer Key để AI đối soát doanh thu, tạo VietQR tương tác và tuỳ biến hoá đơn an toàn.
          </p>
        </div>
        <div className="header-actions">
          <span className={settings?.mcp_enabled ? 'badge badge-success' : 'badge badge-neutral'}>
            <Bot size={13} aria-hidden="true" />
            <span>{settings?.mcp_enabled ? 'Đang bật MCP' : 'Đang tắt MCP'}</span>
          </span>
          <span className={settings?.mcp_allow_write ? 'badge badge-brand' : 'badge badge-neutral'}>
            {settings?.mcp_allow_write ? 'Cho phép AI ghi' : 'Chỉ xem sổ'}
          </span>
        </div>
      </header>

      {/* Top Grid: Quick Connection + Client Config (ChatGPT OAuth 2.1 featured) */}
      <div className="grid-2">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Kết nối nhanh &amp; Quyền trợ lý AI</h2>
              <p className="panel-sub">Bật 2 công tắc dưới đây để AI có thể đọc sổ hoặc cấu hình cửa hàng thay bạn.</p>
            </div>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label className="switch-row" style={{ cursor: 'pointer' }}>
              <div className="switch-copy">
                <strong>Bật MCP</strong>
                <span>Mở cổng kết nối cho trợ lý AI từ ứng dụng bên ngoài. Tắt đi sẽ chặn toàn bộ kết nối ngay lập tức.</span>
              </div>
              <input
                type="checkbox"
                disabled={savingToggle || !settings}
                checked={!!settings.mcp_enabled}
                onChange={(e) => void handleToggleSetting({ mcp_enabled: e.target.checked })}
              />
            </label>

            <label className="switch-row" style={{ cursor: 'pointer' }}>
              <div className="switch-copy">
                <strong>Cho phép AI ghi/cấu hình</strong>
                <span>Tạo link thu tiền, chỉnh mẫu hoá đơn, QR Halftone, bảng giá và cảnh báo. Tắt nếu chỉ muốn AI xem báo cáo.</span>
              </div>
              <input
                type="checkbox"
                disabled={savingToggle || !settings}
                checked={settings?.mcp_allow_write ?? true}
                onChange={(e) => void handleToggleSetting({ mcp_allow_write: e.target.checked })}
              />
            </label>

            <div className="field">
              <span className="field-label">Đường dẫn MCP (OAuth 2.1 + Streamable HTTP)</span>
              <div className="copy-row">
                <input readOnly className="input mono" value={mcpUrl} aria-label="Đường dẫn kết nối MCP" />
                <CopyButton value={mcpUrl} label="đường dẫn MCP" text="Chép link" />
              </div>
            </div>

            <div className="field">
              <span className="field-label">Mã kết nối bí mật (cho Antigravity / Cursor / cURL)</span>
              <div className="copy-row">
                <div className="input-with-action" style={{ flex: 1 }}>
                  <input
                    readOnly
                    className="input mono"
                    style={{ paddingRight: 34 }}
                    value={maskedKey}
                    aria-label="Mã kết nối AI"
                  />
                  <button
                    type="button"
                    className="input-trailing-btn"
                    onClick={() => setShowKey((v) => !v)}
                    aria-label={showKey ? 'Ẩn mã kết nối AI' : 'Hiện mã kết nối AI'}
                  >
                    {showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                  </button>
                </div>
                <CopyButton value={mcpKey} label="mã kết nối AI" text="Chép mã" />
                {!confirmRotate ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setConfirmRotate(true)}
                    title="Đổi mã kết nối AI mới"
                    aria-label="Đổi mã kết nối AI mới"
                  >
                    <RotateCw size={14} aria-hidden="true" />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={rotating}
                      onClick={() => void handleRotateKey()}
                    >
                      Đổi mã?
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setConfirmRotate(false)}>
                      Huỷ
                    </button>
                  </>
                )}
              </div>
            </div>

            <div
              className="flat-well"
              style={{
                fontSize: '12.5px',
                color: 'var(--ink-secondary)',
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                padding: '10px 12px',
              }}
            >
              <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2, color: 'var(--emerald-ink)' }} aria-hidden="true" />
              <span>
                Bảo mật: AI không bao giờ đọc được mật khẩu quản trị, Bot Token Telegram hay các khoá bí mật gốc của cửa hàng.
              </span>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Gắn vào ứng dụng AI &amp; Lệnh mẫu</h2>
              <p className="panel-sub">ChatGPT dùng OAuth 2.1 tự động (không cần chép khoá tay), hoặc chọn cấu hình từng app.</p>
            </div>
            <div className="segmented">
              <button
                type="button"
                className={clientTab === 'chatgpt' ? 'is-active' : ''}
                onClick={() => setClientTab('chatgpt')}
              >
                ChatGPT Web &amp; App (OAuth 2.1)
              </button>
              <button
                type="button"
                className={clientTab === 'antigravity' ? 'is-active' : ''}
                onClick={() => setClientTab('antigravity')}
              >
                Antigravity / Cursor
              </button>
              <button
                type="button"
                className={clientTab === 'claude' ? 'is-active' : ''}
                onClick={() => setClientTab('claude')}
              >
                Claude Desktop
              </button>
              <button
                type="button"
                className={clientTab === 'curl' ? 'is-active' : ''}
                onClick={() => setClientTab('curl')}
              >
                cURL / n8n
              </button>
            </div>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {clientTab === 'chatgpt' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="flat-well" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--ink-primary)' }}>
                    3 bước kết nối ChatGPT Web &amp; ChatGPT Desktop App
                  </div>
                  <ol style={{ margin: 0, paddingLeft: 18, fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                    <li>
                      <strong>ChatGPT Web:</strong> Mở <code className="mono">chatgpt.com/plugins</code> &rarr; bấm <strong>+</strong> &rarr; <strong>Add custom MCP server</strong> &rarr; dán <code className="mono">{mcpUrl}</code>.
                    </li>
                    <li>
                      <strong>ChatGPT Desktop App:</strong> Vào <strong>Settings &rarr; MCP servers &rarr; Add server</strong> &rarr; chọn <strong>Streamable HTTP</strong> &rarr; dán <code className="mono">{mcpUrl}</code> &rarr; bấm <strong>Authenticate</strong>.
                    </li>
                    <li>
                      ChatGPT tự động đăng ký client qua OAuth 2.1 (DCR) &mdash; <strong>không cần tạo Client ID / Client Secret thủ công</strong>. Khi màn hình xác nhận (<code className="mono">/oauth/authorize</code>) mở lên, chỉ cần nhập mật khẩu quản trị và chọn quyền <strong>Chỉ đọc</strong> hoặc <strong>Đọc &amp; Cấu hình</strong>, phiên kết nối sẽ tự hiện ở mục <strong>Phiên OAuth 2.1 đang kết nối</strong> bên dưới.
                    </li>
                  </ol>
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleCopyCreatorPrompt}
                  >
                    {copiedCreatorPrompt ? <Check size={14} aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
                    <span>{copiedCreatorPrompt ? 'Đã chép câu lệnh @Plugin Creator' : 'Chép câu lệnh gửi @Plugin Creator'}</span>
                  </button>
                  <CopyButton value={oauthDiscoveryUrl} label="link OAuth discovery" text="Chép OAuth Discovery" />
                </div>

                <div className="field">
                  <span className="field-label">Codex CLI (OAuth 2.1 + PKCE tự động)</span>
                  <div className="copy-row">
                    <input readOnly className="input mono" value={codexAddCommand} aria-label="Lệnh Codex CLI thêm MCP" />
                    <CopyButton value={codexAddCommand} label="lệnh Codex CLI" text="Chép lệnh" />
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                  {clientTab === 'antigravity' ? (
                    <>
                      Dán vào <code className="mono">mcp_config.json</code> (Antigravity / Windsurf) hoặc <code className="mono">.cursor/mcp.json</code> (Cursor).
                    </>
                  ) : clientTab === 'claude' ? (
                    <>Dán vào file cấu hình MCP của ứng dụng Claude Desktop trên máy tính.</>
                  ) : (
                    <>Gọi trực tiếp JSON-RPC qua HTTP POST từ cURL, n8n hoặc script nội bộ.</>
                  )}
                </div>

                <pre
                  className="flat-well mono"
                  style={{
                    margin: 0,
                    padding: '10px 12px',
                    fontSize: '11.5px',
                    lineHeight: 1.45,
                    overflowX: 'auto',
                    whiteSpace: 'pre',
                  }}
                >
                  {mcpKey && !showKey ? configSnippet.replace(mcpKey, '••••••••') : configSnippet}
                </pre>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                    {registrySummary}
                  </span>
                  <CopyButton
                    value={configSnippet}
                    label={clientTab === 'curl' ? 'lệnh cURL MCP' : 'cấu hình kết nối AI'}
                    text={clientTab === 'curl' ? 'Chép cURL' : 'Chép cấu hình'}
                  />
                </div>
              </>
            )}

            <hr className="section-divider" />

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={14} style={{ color: 'var(--brand-ink)' }} aria-hidden="true" />
                <span>Câu lệnh mẫu cho chủ quán (bấm để chép gửi AI)</span>
              </div>
              <div className="chip-group">
                {QUICK_AI_PROMPTS.map((item) => {
                  const isCopied = copiedPromptId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`filter-chip${isCopied ? ' is-active' : ''}`}
                      onClick={() => handleCopyQuickPrompt(item.id, item.text)}
                      title={item.text}
                    >
                      {isCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      <span>{isCopied ? 'Đã chép lệnh' : item.label}</span>
                    </button>
                  );
                })}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                {registrySummary}
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Connected OAuth 2.1 Sessions Manager */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Phiên OAuth 2.1 đang kết nối ({oauthSessions.length})</h2>
            <p className="panel-sub">
              Danh sách ứng dụng ChatGPT / Codex đã đăng nhập qua OAuth 2.1 + PKCE. Thu hồi ngay nếu ngừng sử dụng thiết bị.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadOauthSessions()}
            disabled={loadingSessions}
          >
            <RefreshCw size={13} className={loadingSessions ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Làm mới phiên</span>
          </button>
        </div>

        <div className="panel-body">
          {oauthSessions.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 16px' }}>
              <div className="empty-state-icon" aria-hidden="true">
                <KeyRound size={18} />
              </div>
              <h3>Chưa có ứng dụng OAuth 2.1 nào kết nối</h3>
              <p style={{ marginBottom: 0 }}>
                Khi bạn kết nối qua ChatGPT Web, ChatGPT App hoặc Codex CLI bằng OAuth 2.1, phiên đang hoạt động sẽ hiển thị tại đây để bạn kiểm soát và thu hồi 1 chạm.
              </p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Ứng dụng / Client</th>
                    <th>Phạm vi quyền</th>
                    <th>Kết nối lúc</th>
                    <th>Dùng gần nhất</th>
                    <th className="align-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {oauthSessions.map((session) => {
                    const canWrite = hasWriteScope(session.scope);
                    const isRevoking = revokingSessionId === session.id;
                    return (
                      <tr key={session.id}>
                        <td>
                          <div style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>{session.client_name}</div>
                          <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                            {session.client_id}
                          </div>
                        </td>
                        <td>
                          <span className={canWrite ? 'badge badge-brand' : 'badge badge-success'}>
                            {canWrite ? 'Đọc & Ghi' : 'Chỉ đọc'}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                          {formatSessionDate(session.created_at)}
                        </td>
                        <td className="mono" style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                          {formatSessionDate(session.last_used_at)}
                        </td>
                        <td className="align-right">
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={isRevoking}
                            onClick={() => void handleRevokeOauthSession(session.id)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>{isRevoking ? 'Đang thu hồi...' : 'Thu hồi'}</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Tool Groups (Context & Token Optimization) */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <SlidersHorizontal size={16} aria-hidden="true" />
              <span>Nhóm công cụ AI</span>
            </h2>
            <p className="panel-sub">
              Bật đúng nhóm công cụ cần dùng để giảm tải ngữ cảnh cho ChatGPT / Claude và giới hạn phạm vi thao tác của AI.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="badge badge-brand mono">
              {loadingRegistry ? 'Đang tải…' : `${settings.mcp_enabled ? tools.length : 0} công cụ đang mở`}
            </span>
            <span className="badge badge-neutral mono">
              ~{enabledGroupStats.approxTokens.toLocaleString('vi-VN')} tokens
            </span>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Layers size={14} aria-hidden="true" />
              <span>Cấu hình nhanh theo nhu cầu</span>
            </span>
            <div className="chip-group">
              <button
                type="button"
                className={`filter-chip${disabledToolGroups.length === 0 ? ' is-active' : ''}`}
                disabled={savingToolGroups || !settings}
                onClick={() => void applyDisabledToolGroups([], 'Bật tất cả các nhóm')}
              >
                Bật tất cả các nhóm
              </button>
              <button
                type="button"
                className={`filter-chip${
                  disabledToolGroups.length === 2 &&
                  disabledToolGroups.includes('studio') &&
                  disabledToolGroups.includes('ops')
                    ? ' is-active'
                    : ''
                }`}
                disabled={savingToolGroups || !settings}
                onClick={() => void applyDisabledToolGroups(['studio', 'ops'], 'Thu ngân & QR (17)')}
              >
                Thu ngân &amp; QR (17)
              </button>
              <button
                type="button"
                className={`filter-chip${
                  disabledToolGroups.length === 3 &&
                  disabledToolGroups.includes('pos_qr') &&
                  disabledToolGroups.includes('studio') &&
                  disabledToolGroups.includes('ops')
                    ? ' is-active'
                    : ''
                }`}
                disabled={savingToolGroups || !settings}
                onClick={() => void applyDisabledToolGroups(['pos_qr', 'studio', 'ops'], 'Chỉ tra cứu sổ (8)')}
              >
                Chỉ tra cứu sổ (8)
              </button>
            </div>
          </div>

          <div className="form-grid">
            {MCP_TOOL_GROUP_META.map((group) => {
              const enabled = !disabledToolGroups.includes(group.id);
              return (
                <label key={group.id} className="switch-row" style={{ cursor: 'pointer' }}>
                  <div className="switch-copy">
                    <strong style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                      <span>{group.label}</span>
                      <span className="badge badge-neutral mono" style={{ fontSize: '11px' }}>
                        {group.toolCount} lệnh · ~{group.approxTokens.toLocaleString('vi-VN')}t
                      </span>
                    </strong>
                    <span>{group.desc}</span>
                  </div>
                  <input
                    type="checkbox"
                    disabled={savingToolGroups || !settings}
                    checked={enabled}
                    onChange={() => handleToggleToolGroup(group.id)}
                  />
                </label>
              );
            })}
          </div>
        </div>
      </section>

      {/* Custom GPT Actions (/openapi.json) & Registered OAuth Clients */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Tích hợp nâng cao: Custom GPT Actions (/openapi.json) &amp; OAuth Clients thủ công</h2>
            <p className="panel-sub">
              Chỉ dùng cho OpenAPI Actions hoặc ứng dụng không hỗ trợ OAuth 2.1 tự động. Kết nối ChatGPT MCP tự động không cần tạo Client tại đây.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="badge badge-neutral">{oauthClients.length} client</span>
            {showManualOauthClients && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={loadingClients}
                onClick={() => void loadOauthClients()}
              >
                <RefreshCw size={13} className={loadingClients ? 'spin-icon' : ''} aria-hidden="true" />
                <span>Làm mới Clients</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={showManualOauthClients}
              onClick={() => setShowManualOauthClients((v) => !v)}
            >
              {showManualOauthClients ? (
                <>
                  <ChevronUp size={13} aria-hidden="true" />
                  <span>Thu gọn</span>
                </>
              ) : (
                <>
                  <ChevronDown size={13} aria-hidden="true" />
                  <span>Mở cấu hình nâng cao</span>
                </>
              )}
            </button>
          </div>
        </div>

        {showManualOauthClients && (
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="flat-well" style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', padding: '10px 12px', lineHeight: 1.55 }}>
              Lưu ý: ChatGPT Web / App (MCP) tự đăng ký client qua <code className="mono">/oauth/register</code> và xác nhận trực tiếp trên <code className="mono">/oauth/authorize</code> — bạn không cần tạo Client thủ công ở khung này. Nếu đã lỡ tạo Client thử nghiệm, bạn có thể xoá ở bảng bên dưới.
            </div>
            <div className="form-grid">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="field">
                <span className="field-label">OpenAPI Schema URL (dán vào Import from URL trong GPT Actions)</span>
                <div className="copy-row">
                  <input readOnly className="input mono" value={openApiUrl} aria-label="OpenAPI Schema URL" />
                  <CopyButton value={openApiUrl} label="OpenAPI URL" text="Chép URL" />
                </div>
              </div>

              <div className="flat-well" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--ink-primary)' }}>
                  Thông số OAuth khi cấu hình ChatGPT Custom GPT Actions
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: '12.5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--ink-muted)' }}>Authorization URL:</span>
                    <div className="copy-row" style={{ flex: 1, minWidth: 200 }}>
                      <input readOnly className="input mono" style={{ height: 30, fontSize: '12px' }} value={oauthAuthorizeUrl} aria-label="Authorization URL" />
                      <CopyButton value={oauthAuthorizeUrl} label="Authorization URL" text="Chép" size="sm" />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--ink-muted)' }}>Token URL:</span>
                    <div className="copy-row" style={{ flex: 1, minWidth: 200 }}>
                      <input readOnly className="input mono" style={{ height: 30, fontSize: '12px' }} value={oauthTokenUrl} aria-label="Token URL" />
                      <CopyButton value={oauthTokenUrl} label="Token URL" text="Chép" size="sm" />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--ink-muted)' }}>Scope:</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <code className="mono" style={{ fontSize: '12px' }}>mcp:read mcp:write</code>
                      <CopyButton value="mcp:read mcp:write" label="OAuth Scope" text="Chép" size="sm" />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <form onSubmit={handleCreateOauthClient} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: '13.5px', fontWeight: 600 }}>Tạo nhanh OAuth Client</div>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Tên Client</span>
                  <input
                    className="input"
                    placeholder="VD: ChatGPT Custom GPT"
                    value={newClientName}
                    onChange={(e) => setNewClientName(e.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Phương thức xác thực</span>
                  <select
                    className="select"
                    value={newClientAuthMethod}
                    onChange={(e) =>
                      setNewClientAuthMethod(
                        e.target.value as 'none' | 'client_secret_post' | 'client_secret_basic',
                      )
                    }
                  >
                    <option value="client_secret_basic">client_secret_basic (Khuyên dùng cho GPT)</option>
                    <option value="client_secret_post">client_secret_post</option>
                    <option value="none">none (PKCE public)</option>
                  </select>
                </label>
              </div>

              <label className="field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span className="field-label">Callback Redirect URIs (mỗi dòng 1 URI)</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setNewClientRedirectsText(DEFAULT_CHATGPT_REDIRECT_URIS.join('\n'))}
                  >
                    Đặt lại URI ChatGPT
                  </button>
                </div>
                <textarea
                  className="textarea mono"
                  rows={2}
                  value={newClientRedirectsText}
                  onChange={(e) => setNewClientRedirectsText(e.target.value)}
                  required
                />
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="submit" className="btn btn-primary btn-sm" disabled={creatingClient}>
                  <Plus size={14} aria-hidden="true" />
                  <span>{creatingClient ? 'Đang tạo...' : 'Tạo OAuth Client'}</span>
                </button>
              </div>
            </form>
          </div>

          {createdClientSecretInfo && (
            <div className="notice notice-success" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10, marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: '13.5px' }}>
                  Đã tạo Client: {createdClientSecretInfo.client_name}
                </strong>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setCreatedClientSecretInfo(null)}
                >
                  Đóng thông báo
                </button>
              </div>
              <div className="form-grid">
                <div className="field">
                  <span className="field-label">Client ID</span>
                  <div className="copy-row">
                    <input readOnly className="input mono" value={createdClientSecretInfo.client_id} aria-label="Created Client ID" />
                    <CopyButton value={createdClientSecretInfo.client_id} label="Client ID" text="Chép" size="sm" />
                  </div>
                </div>
                {createdClientSecretInfo.client_secret ? (
                  <div className="field">
                    <span className="field-label">Client Secret (chỉ hiển thị 1 lần duy nhất)</span>
                    <div className="copy-row">
                      <input readOnly className="input mono" value={createdClientSecretInfo.client_secret} aria-label="Created Client Secret" />
                      <CopyButton value={createdClientSecretInfo.client_secret} label="Client Secret" text="Chép Secret" size="sm" />
                    </div>
                  </div>
                ) : (
                  <div className="field">
                    <span className="field-label">Client Secret</span>
                    <div className="flat-well" style={{ padding: '7px 10px', fontSize: '12.5px' }}>
                      Không có secret (chế độ <code className="mono">{createdClientSecretInfo.auth_method}</code>).
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div>
            <div className="field-label" style={{ marginBottom: 8 }}>
              Danh sách OAuth Clients đã đăng ký ({oauthClients.length})
            </div>
            {oauthClients.length === 0 ? (
              <div className="flat-well" style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                {loadingClients
                  ? 'Đang tải danh sách OAuth Clients...'
                  : 'Chưa có OAuth Client nào được tạo. Tạo Client ở khung bên trên hoặc kết nối qua ChatGPT/Codex DCR.'}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Client</th>
                      <th>Auth Method</th>
                      <th>Token đang hoạt động</th>
                      <th>Dùng gần nhất</th>
                      <th className="align-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {oauthClients.map((client) => {
                      const isDeleting = deletingClientId === client.client_id;
                      return (
                        <tr key={client.client_id}>
                          <td>
                            <div style={{ fontWeight: 600, color: 'var(--ink-primary)' }}>{client.client_name}</div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                              <code className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                                {client.client_id}
                              </code>
                              <CopyButton value={client.client_id} label="Client ID" text="Chép" size="sm" />
                            </div>
                          </td>
                          <td>
                            <span className="badge badge-neutral mono">
                              {authMethodBadgeLabel(client.token_endpoint_auth_method)}
                            </span>
                          </td>
                          <td className="mono" style={{ fontSize: '12.5px' }}>
                            {client.active_tokens}
                          </td>
                          <td className="mono" style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                            {formatSessionDate(client.last_used_at)}
                          </td>
                          <td className="align-right">
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={isDeleting}
                              onClick={() => void handleDeleteOauthClient(client)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              <span>{isDeleting ? 'Đang xoá...' : 'Xoá & Thu hồi'}</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          </div>
        )}
      </section>

      {/* Live 3-Widget MCP Apps Previewer */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Xem trước 3 Widget giao diện trong khung chat (MCP Apps UI)</h2>
            <p className="panel-sub">
              Chạy thử trực tiếp 3 thẻ giao diện <code className="mono">ui://pay-personal/*.html</code> với dữ liệu thật và tương tác <code className="mono">tools/call</code> qua <code className="mono">postMessage</code>.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="segmented">
              {WIDGET_SPECS.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className={activeWidget === w.id ? 'is-active' : ''}
                  onClick={() => setActiveWidget(w.id)}
                >
                  {w.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setPreviewTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
              aria-label={previewTheme === 'light' ? 'Chuyển khung xem trước sang nền tối' : 'Chuyển khung xem trước sang nền sáng'}
            >
              {previewTheme === 'light' ? <Moon size={13} aria-hidden="true" /> : <Sun size={13} aria-hidden="true" />}
              <span>{previewTheme === 'light' ? 'Nền tối' : 'Nền sáng'}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadWidgetPreview(activeWidgetSpec)}
              disabled={loadingWidget}
            >
              <RefreshCw size={13} className={loadingWidget ? 'spin-icon' : ''} aria-hidden="true" />
              <span>Làm mới</span>
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <AppWindow size={14} style={{ color: 'var(--brand-ink)' }} aria-hidden="true" />
              <code className="mono">{activeWidgetSpec.uri}</code>
              <span>· {activeWidgetSpec.caption}</span>
            </div>
            {lastWidgetEvent && (
              <span className="badge badge-neutral" style={{ fontSize: '11.5px' }}>
                {lastWidgetEvent}
              </span>
            )}
          </div>

          {widgetError ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <div className="empty-state-icon" aria-hidden="true">
                <AlertTriangle size={18} />
              </div>
              <h3>Chưa tải được widget xem trước</h3>
              <p>{widgetError}</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadWidgetPreview(activeWidgetSpec)}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>Thử nạp lại</span>
              </button>
            </div>
          ) : (
            <div
              className="flat-well"
              style={{
                padding: 10,
                background: previewTheme === 'dark' ? '#09101d' : '#f1f5f9',
              }}
            >
              {widgetSrc ? (
                <iframe
                  key={`${widgetSrc}:${widgetLoadSeq}`}
                  ref={iframeRef}
                  title={`Xem trước MCP Widget: ${activeWidgetSpec.label}`}
                  sandbox="allow-scripts"
                  src={widgetSrc}
                  style={{
                    width: '100%',
                    height: iframeHeight,
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-md)',
                    background: previewTheme === 'dark' ? '#0f192d' : '#ffffff',
                    display: 'block',
                  }}
                />
              ) : (
                <div style={{ padding: 36, textAlign: 'center', color: 'var(--ink-muted)', fontSize: '13px' }}>
                  Đang tải giao diện MCP App...
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Interactive MCP Tool Explorer & Calm Testbench */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Danh sách lệnh AI &amp; Dùng thử ({tools.length})</h2>
            <p className="panel-sub">
              Chọn một lệnh để xem AI có thể làm gì hoặc bấm chạy thử nhanh trực tiếp.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="segmented">
              <button
                type="button"
                className={filterMode === 'all' ? 'is-active' : ''}
                onClick={() => setFilterMode('all')}
              >
                Tất cả ({tools.length})
              </button>
              <button
                type="button"
                className={filterMode === 'read' ? 'is-active' : ''}
                onClick={() => setFilterMode('read')}
              >
                Chỉ xem ({readCount})
              </button>
              <button
                type="button"
                className={filterMode === 'write' ? 'is-active' : ''}
                onClick={() => setFilterMode('write')}
              >
                Cấu hình &amp; Tạo ({writeCount})
              </button>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadAll()}
              disabled={loadingRegistry}
            >
              <RefreshCw size={13} className={loadingRegistry ? 'spin-icon' : ''} aria-hidden="true" />
              <span>Tải lại</span>
            </button>
          </div>
        </div>

        <div className="panel-body">
          <div className="mcp-explorer">
            {/* Left: Tools & Resources Picker */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input
                className="input"
                placeholder="Tìm theo tên hoặc mô tả lệnh"
                value={toolSearch}
                onChange={(e) => setToolSearch(e.target.value)}
                aria-label="Tìm lệnh AI"
              />

              <div className="mcp-tool-list">
                {!filteredTools.length && (
                  <p className="panel-sub" role="status">
                    {loadingRegistry ? 'Đang tải danh sách lệnh…' : 'Không tìm thấy lệnh phù hợp.'}
                  </p>
                )}
                {filteredTools.map((t) => {
                  const active = selectedTool === t.name;
                  const isRead = Boolean(t.annotations?.readOnlyHint);
                  return (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => selectTool(t.name)}
                      aria-pressed={active}
                      className="flat-well"
                      style={{
                        textAlign: 'left',
                        cursor: 'pointer',
                        padding: '9px 12px',
                        border: active ? '1.5px solid var(--brand)' : '1px solid var(--border-subtle)',
                        background: active ? 'var(--brand-soft)' : undefined,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong className="mono" style={{ fontSize: '12.5px', color: active ? 'var(--brand-ink)' : 'var(--ink-primary)' }}>
                          {t.name}
                        </strong>
                        <span className={isRead ? 'badge badge-success' : 'badge badge-brand'}>
                          {isRead ? 'Chỉ xem' : 'Thao tác'}
                        </span>
                      </div>
                      {t.title && (
                        <div style={{ fontSize: '12.5px', fontWeight: 600, marginTop: 3 }}>{t.title}</div>
                      )}
                      <div style={{ fontSize: '12px', color: 'var(--ink-muted)', marginTop: 2, lineHeight: 1.4 }}>
                        {t.description}
                      </div>
                    </button>
                  );
                })}
              </div>

              {resources.length > 0 && (
                <div style={{ marginTop: 4 }}>
                  <div className="field-label" style={{ marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                    <BookOpen size={13} aria-hidden="true" />
                    <span>Tài nguyên đọc nhanh (bấm để xem)</span>
                  </div>
                  <div className="chip-group">
                    {resources.map((r) => (
                      <button
                        key={r.uri}
                        type="button"
                        className="filter-chip mono"
                        style={{ fontSize: '11.5px' }}
                        onClick={() => void handleReadResource(r.uri)}
                        title={r.description}
                      >
                        {r.uri}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Right: Streamlined Runner + Collapsible Raw JSON-RPC Testbench */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="flat-well" style={{ padding: '12px 14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <Terminal size={15} aria-hidden="true" />
                    <strong className="mono" style={{ fontSize: '13.5px' }}>{selectedTool}</strong>
                  </div>
                  {activeToolDef && !activeToolDef.annotations?.readOnlyHint && !settings?.mcp_allow_write && (
                    <span className="badge badge-neutral">
                      <Lock size={11} aria-hidden="true" />
                      <span>Đang bị khoá bởi chế độ Chỉ đọc</span>
                    </span>
                  )}
                </div>
                {activeToolDef?.title && (
                  <div style={{ fontSize: '13px', fontWeight: 600, marginTop: 6 }}>{activeToolDef.title}</div>
                )}
                {activeToolDef && (
                  <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                    {activeToolDef.description}
                  </p>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={runningTool}
                  onClick={() => void handleRunTool()}
                >
                  <Play size={14} aria-hidden="true" />
                  <span>{runningTool ? 'Đang chạy thử...' : 'Chạy thử lệnh này'}</span>
                </button>
                {toolLatencyMs !== null && (
                  <span className={toolFailed ? 'badge badge-danger' : 'badge badge-success'}>
                    {toolFailed ? <AlertTriangle size={12} aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />}
                    <span>{toolFailed ? 'Lỗi / Bị chặn' : 'Thành công'} · {toolLatencyMs}ms</span>
                  </span>
                )}
              </div>

              <details
                className="raw-details"
                open={showRawWorkbench}
                onToggle={(e) => setShowRawWorkbench(e.currentTarget.open)}
              >
                <summary>
                  <span>Tham số JSON-RPC &amp; Kết quả kỹ thuật</span>
                  <span style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                    {toolOutput ? 'Có kết quả' : 'Mở để chỉnh JSON'}
                  </span>
                </summary>
                <div className="raw-details-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <label className="field">
                    <span className="field-label">Dữ liệu đầu vào (JSON arguments)</span>
                    <textarea
                      className="textarea mono"
                      rows={7}
                      value={argsJsonText}
                      onChange={(e) => setArgsJsonText(e.target.value)}
                    />
                  </label>

                  {toolOutput && (
                    <div className="field">
                      <span className="field-label">Kết quả trả về cho trợ lý AI</span>
                      <pre
                        className="flat-well mono"
                        style={{
                          margin: 0,
                          padding: 12,
                          fontSize: '12px',
                          lineHeight: 1.5,
                          maxHeight: 300,
                          overflow: 'auto',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {toolOutput}
                      </pre>
                    </div>
                  )}
                </div>
              </details>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
