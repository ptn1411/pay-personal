import type {
  BillSeqMode,
  CatalogFieldMapping,
  CatalogItem,
  CatalogMappingPreset,
  ReceiptDividerStyle,
  ReceiptFontStyle,
  ReceiptLogoShape,
  ReceiptStyleConfig,
  ReceiptTemplateId,
} from './types';

function readVietnamDateDdMm(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
  }).formatToParts(now);
  const dd = parts.find((p) => p.type === 'day')?.value || '01';
  const mm = parts.find((p) => p.type === 'month')?.value || '01';
  return `${dd}${mm}`;
}

export function sanitizeBillPrefix(raw: string | null | undefined, fallback = 'HD'): string {
  const cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 10);
  return cleaned || fallback;
}

/** Formats a clean alphanumeric invoice/order code for QR transfer descriptions & printed receipts. */
export function formatBillCode(
  prefix: string,
  mode: BillSeqMode = 'date_random',
  nextSeq = 1,
  now = new Date(),
): string {
  const pfx = sanitizeBillPrefix(prefix, 'HD');
  if (mode === 'counter') {
    const seq = Math.max(1, Math.min(9_999_999, Math.floor(Number(nextSeq) || 1)));
    return `${pfx}${String(seq).padStart(4, '0')}`;
  }
  if (mode === 'random') {
    return `${pfx}${Math.floor(10000 + Math.random() * 90000)}`;
  }
  const ddmm = readVietnamDateDdMm(now);
  return `${pfx}${ddmm}${Math.floor(100 + Math.random() * 900)}`;
}

export const DEFAULT_CATALOG_MAPPING: CatalogFieldMapping = {
  preset: 'auto',
  items_path: '',
  name_path: '',
  price_path: '',
  sku_path: '',
  category_path: '',
  unit_path: '',
  price_multiplier: 1,
};

export const CATALOG_MAPPING_PRESETS: Record<CatalogMappingPreset, CatalogFieldMapping> = {
  auto: { ...DEFAULT_CATALOG_MAPPING },
  woocommerce: {
    preset: 'woocommerce',
    items_path: '',
    name_path: 'name',
    price_path: 'price',
    sku_path: 'sku',
    category_path: 'categories.0.name',
    unit_path: '',
    price_multiplier: 1,
  },
  shopify: {
    preset: 'shopify',
    items_path: 'products',
    name_path: 'title',
    price_path: 'variants.0.price',
    sku_path: 'variants.0.sku',
    category_path: 'product_type',
    unit_path: '',
    price_multiplier: 1,
  },
  airtable: {
    preset: 'airtable',
    items_path: 'records',
    name_path: 'fields.Name',
    price_path: 'fields.Price',
    sku_path: 'fields.SKU',
    category_path: 'fields.Category',
    unit_path: 'fields.Unit',
    price_multiplier: 1,
  },
  sheets: {
    preset: 'sheets',
    items_path: '',
    name_path: '',
    price_path: '',
    sku_path: '',
    category_path: '',
    unit_path: '',
    price_multiplier: 1,
  },
  custom: {
    ...DEFAULT_CATALOG_MAPPING,
    preset: 'custom',
  },
};

const VALID_MAPPING_PRESETS = new Set<CatalogMappingPreset>([
  'auto',
  'woocommerce',
  'shopify',
  'airtable',
  'sheets',
  'custom',
]);
const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/** Sanitizes a dot-path string (supports array notation like "variants[0].price") while blocking prototype pollution. */
export function sanitizeDotPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const normalized = raw
    .trim()
    .replace(/\[(\d+)\]/g, '.$1')
    .slice(0, 80);
  if (!normalized) return '';
  const parts = normalized
    .split('.')
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 6) return '';
  for (const seg of parts) {
    if (BLOCKED_PATH_SEGMENTS.has(seg) || /[<>\\]/.test(seg)) return '';
  }
  return parts.join('.');
}

/** Validates and normalizes CatalogFieldMapping stored in D1 or passed by API/MCP. */
export function sanitizeCatalogMapping(raw: unknown): CatalogFieldMapping {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawPreset = typeof obj.preset === 'string' ? obj.preset.trim() : '';
  const preset: CatalogMappingPreset = VALID_MAPPING_PRESETS.has(rawPreset as CatalogMappingPreset)
    ? (rawPreset as CatalogMappingPreset)
    : 'auto';

  const rawMult = Number(obj.price_multiplier);
  const price_multiplier =
    Number.isFinite(rawMult) && rawMult >= 0.001 && rawMult <= 1_000_000 ? rawMult : 1;

  return {
    preset,
    items_path: sanitizeDotPath(obj.items_path),
    name_path: sanitizeDotPath(obj.name_path),
    price_path: sanitizeDotPath(obj.price_path),
    sku_path: sanitizeDotPath(obj.sku_path),
    category_path: sanitizeDotPath(obj.category_path),
    unit_path: sanitizeDotPath(obj.unit_path),
    price_multiplier,
  };
}

/** Safely reads nested values by dot-path without traversing prototype properties. */
export function readByDotPath(target: unknown, path: string): unknown {
  const clean = sanitizeDotPath(path);
  if (!clean) return undefined;
  let cur: unknown = target;
  for (const seg of clean.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      const idx = Number.parseInt(seg, 10);
      if (idx < 0 || idx >= cur.length || idx > 999) return undefined;
      cur = cur[idx];
    } else {
      if (BLOCKED_PATH_SEGMENTS.has(seg) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
        return undefined;
      }
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

/** Parses VND price strings like "35000.00", "35.000 đ", "1,250,000", or "29.5" (with multiplier=1000) safely. */
export function parseCatalogPrice(raw: unknown, multiplier = 1): number {
  const mult = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw * mult)) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw
    .replace(/(?:vnd|vnđ|đ|₫)/gi, '')
    .replace(/\s+/g, '')
    .trim();
  if (!trimmed) return 0;

  let base = 0;
  if (mult !== 1 && /^\d+(?:[.,]\d{1,3})?$/.test(trimmed)) {
    const asFloat = Number.parseFloat(trimmed.replace(',', '.'));
    return Number.isFinite(asFloat) ? Math.max(0, Math.round(asFloat * mult)) : 0;
  }
  if (/^\d+\.\d{1,2}$/.test(trimmed)) {
    base = Math.max(0, Math.round(Number.parseFloat(trimmed)));
  } else if (/^\d{1,3}(?:[.,]\d{3})+$/.test(trimmed)) {
    const digits = trimmed.replace(/[.,]/g, '');
    base = Math.max(0, Number.parseInt(digits, 10) || 0);
  } else {
    const digits = trimmed.replace(/\D/g, '');
    base = digits ? Math.max(0, Number.parseInt(digits, 10) || 0) : 0;
  }
  return Math.max(0, Math.round(base * mult));
}

function asNonEmptyStr(val: unknown, maxLen = 120): string | undefined {
  if (typeof val !== 'string' && typeof val !== 'number') return undefined;
  const s = String(val).trim().slice(0, maxLen);
  return s || undefined;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function extractRawCatalogArray(payload: unknown, itemsPath = ''): unknown[] {
  const cleanPath = sanitizeDotPath(itemsPath);
  if (cleanPath) {
    const matched = readByDotPath(payload, cleanPath);
    return Array.isArray(matched) ? matched : [];
  }
  if (Array.isArray(payload)) return payload;
  if (!isPlainRecord(payload)) return [];
  for (const key of ['data', 'items', 'products', 'results', 'menu', 'list', 'records', 'rows', 'entries']) {
    const val = payload[key];
    if (Array.isArray(val)) return val;
    if (isPlainRecord(val)) {
      for (const nKey of ['items', 'products', 'data', 'results', 'records', 'rows']) {
        if (Array.isArray(val[nKey])) return val[nKey] as unknown[];
      }
    }
  }
  return [];
}

/** Normalizes remote POS/WooCommerce/Shopify/Airtable/Sheets JSON payloads or saved presets into CatalogItem[]. */
export function normalizeCatalogPayload(
  payload: unknown,
  mapping?: Partial<CatalogFieldMapping>,
): CatalogItem[] {
  const cfg = mapping ? sanitizeCatalogMapping(mapping) : DEFAULT_CATALOG_MAPPING;
  const list = extractRawCatalogArray(payload, cfg.items_path);
  const out: CatalogItem[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < list.length && out.length < 400; i += 1) {
    const row = list[i];
    if (!isPlainRecord(row)) continue;

    const airtableFields = isPlainRecord(row.fields) ? row.fields : undefined;
    const name = cfg.name_path
      ? asNonEmptyStr(readByDotPath(row, cfg.name_path))
      : asNonEmptyStr(row.name) ||
        asNonEmptyStr(row.title) ||
        asNonEmptyStr(row.product_name) ||
        asNonEmptyStr(row.ten) ||
        asNonEmptyStr(row.ten_mon) ||
        asNonEmptyStr(row.ten_sp) ||
        asNonEmptyStr(row.item_name) ||
        asNonEmptyStr(row.label) ||
        (airtableFields
          ? asNonEmptyStr(airtableFields.Name ?? airtableFields.name ?? airtableFields.ten_mon ?? airtableFields['Tên món'])
          : undefined);
    if (!name) continue;

    const rawPrice = cfg.price_path
      ? readByDotPath(row, cfg.price_path)
      : row.price ??
        row.sale_price ??
        row.regular_price ??
        row.unit_price ??
        row.gia ??
        row.gia_ban ??
        row.don_gia ??
        row.amount ??
        airtableFields?.Price ??
        airtableFields?.price ??
        airtableFields?.['Giá'] ??
        0;
    const price = parseCatalogPrice(rawPrice, cfg.price_multiplier);
    const sku = cfg.sku_path
      ? asNonEmptyStr(readByDotPath(row, cfg.sku_path), 40)
      : asNonEmptyStr(row.sku ?? row.code ?? row.ma ?? row.ma_sp ?? airtableFields?.SKU, 40);
    const category = cfg.category_path
      ? asNonEmptyStr(readByDotPath(row, cfg.category_path), 60)
      : asNonEmptyStr(row.category ?? row.nhom ?? row.group ?? row.product_type ?? airtableFields?.Category, 60);
    const unit = cfg.unit_path
      ? asNonEmptyStr(readByDotPath(row, cfg.unit_path), 24)
      : asNonEmptyStr(row.unit ?? row.dvt ?? airtableFields?.Unit, 24);
    const id = asNonEmptyStr(row.id, 64) || `item-${i + 1}`;

    const dedupeKey = `${name.toLowerCase()}::${price}::${(sku || '').toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    out.push({
      id,
      name,
      price,
      ...(sku ? { sku } : {}),
      ...(category ? { category } : {}),
      ...(unit ? { unit } : {}),
    });
  }
  return out;
}

/** Discovers candidate array paths in an arbitrary JSON payload for 1-click JSON mapping. */
export function discoverArrayPaths(payload: unknown): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const addPath = (p: string) => {
    if (!seen.has(p) && paths.length < 12) {
      seen.add(p);
      paths.push(p);
    }
  };

  if (Array.isArray(payload)) {
    addPath('');
    return paths;
  }
  if (!isPlainRecord(payload)) return paths;

  for (const [key, val] of Object.entries(payload)) {
    if (BLOCKED_PATH_SEGMENTS.has(key)) continue;
    if (Array.isArray(val)) {
      addPath(key);
    } else if (isPlainRecord(val)) {
      for (const [subKey, subVal] of Object.entries(val)) {
        if (BLOCKED_PATH_SEGMENTS.has(subKey)) continue;
        if (Array.isArray(subVal)) {
          addPath(`${key}.${subKey}`);
        }
      }
    }
  }
  return paths;
}

/** Discovers flat & 1-level nested / array-index keys (e.g. variants.0.price) from sample item objects. */
export function discoverSampleKeys(rows: unknown[], order: 'input' | 'sorted' = 'input'): string[] {
  function fieldNames(row: Record<string, unknown>) {
    const fields = Object.keys(row);
    return order === 'sorted' ? fields.sort() : fields;
  }

  const keys: string[] = [];
  const seen = new Set<string>();
  const addKey = (k: string) => {
    if (!seen.has(k) && keys.length < 40) {
      seen.add(k);
      keys.push(k);
    }
  };

  for (const row of rows.slice(0, 3)) {
    if (!isPlainRecord(row)) continue;
    for (const k of fieldNames(row)) {
      const v = row[k];
      if (BLOCKED_PATH_SEGMENTS.has(k)) continue;
      if (isPlainRecord(v)) {
        for (const subK of fieldNames(v)) {
          if (!BLOCKED_PATH_SEGMENTS.has(subK)) addKey(`${k}.${subK}`);
        }
      } else if (Array.isArray(v) && v.length > 0 && isPlainRecord(v[0])) {
        for (const subK of fieldNames(v[0])) {
          if (!BLOCKED_PATH_SEGMENTS.has(subK)) addKey(`${k}.0.${subK}`);
        }
      } else {
        addKey(k);
      }
    }
  }
  return keys;
}

function compactSampleRows(rows: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const row of rows.slice(0, 2)) {
    if (!isPlainRecord(row)) continue;
    const json = JSON.stringify(row);
    if (json.length <= 2_500) {
      out.push(row);
    } else {
      const compact: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row).slice(0, 12)) {
        if (typeof v === 'string' && v.length > 160) compact[k] = `${v.slice(0, 160)}...`;
        else if (Array.isArray(v)) compact[k] = v.slice(0, 2);
        else compact[k] = v;
      }
      out.push(compact);
    }
  }
  return out;
}

export interface CatalogInspectionResult {
  items: CatalogItem[];
  count: number;
  detected_array_paths: string[];
  sample_keys: string[];
  raw_sample: Record<string, unknown>[];
}

/** Inspects an unknown JSON payload, extracts candidate paths/keys, and returns mapped CatalogItem[]. */
export function inspectCatalogPayload(
  payload: unknown,
  mapping?: Partial<CatalogFieldMapping>,
  sampleKeyOrder: 'input' | 'sorted' = 'input',
): CatalogInspectionResult {
  const cfg = mapping ? sanitizeCatalogMapping(mapping) : DEFAULT_CATALOG_MAPPING;
  const detected_array_paths = discoverArrayPaths(payload);
  let rawList = extractRawCatalogArray(payload, cfg.items_path);
  if (rawList.length === 0 && !cfg.items_path && detected_array_paths.length > 0) {
    rawList = extractRawCatalogArray(payload, detected_array_paths[0]);
  }
  const sample_keys = discoverSampleKeys(rawList, sampleKeyOrder);
  const raw_sample = compactSampleRows(rawList);
  const items = normalizeCatalogPayload(payload, cfg);
  return {
    items,
    count: items.length,
    detected_array_paths,
    sample_keys,
    raw_sample,
  };
}

export const GOOGLE_SHEETS_CATALOG_APPS_SCRIPT = `function doGet() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  var rows = sheet.getDataRange().getValues();
  if (rows.length < 2) {
    return ContentService.createTextOutput('[]').setMimeType(ContentService.MimeType.JSON);
  }
  var headers = rows[0].map(function (h) { return String(h).trim(); });
  var items = [];
  for (var i = 1; i < rows.length; i++) {
    var row = rows[i];
    if (!row.join('').trim()) continue;
    var obj = {};
    for (var j = 0; j < headers.length; j++) {
      if (headers[j]) obj[headers[j]] = row[j];
    }
    items.push(obj);
  }
  return ContentService
    .createTextOutput(JSON.stringify(items))
    .setMimeType(ContentService.MimeType.JSON);
}`;

export interface CatalogAiPromptTemplate {
  id: 'api_endpoint' | 'google_sheets' | 'extract_or_mcp';
  title: string;
  subtitle: string;
  prompt: string;
  script?: string;
}

/** Builds copy-ready Vietnamese prompts so users can ask any AI to output standard catalog JSON or configure MCP. */
export function buildCatalogAiPrompts(origin = ''): CatalogAiPromptTemplate[] {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const mcpUrl = cleanOrigin ? `${cleanOrigin}/api/mcp` : 'https://<ten-mien-cua-ban>/api/mcp';

  return [
    {
      id: 'api_endpoint',
      title: 'Tạo link API từ Web có sẵn',
      subtitle: 'Dán cho AI đang code website / phần mềm bán hàng của bạn để mở sẵn đường dẫn lấy bảng giá chuẩn.',
      prompt: `Hãy tạo cho tôi một đường dẫn API GET (ví dụ /api/public/catalog) trả về JSON đúng cấu trúc dưới đây để tôi gắn vào catalog_api_url của Pay Personal:

- Method: GET
- Content-Type: application/json; charset=utf-8
- Hỗ trợ header xác thực tùy chọn: X-Api-Key hoặc Authorization: Bearer <token> (nếu để công khai thì bỏ qua)
- Dữ liệu trả về là mảng JSON (hoặc object { "items": [...] }), mỗi sản phẩm gồm:
  {
    "id": "SP01",
    "name": "Tên món / dịch vụ",
    "price": 29000,
    "sku": "CF01",
    "category": "Nhóm hàng",
    "unit": "Ly"
  }
- Lưu ý: "price" phải là số nguyên VND (ví dụ 29000, không nhân/chia nghìn), không dùng dấu chấm/chữ "đ".
- Giới hạn tối đa 400 món đang kinh doanh và không cần đăng nhập cookie trình duyệt.`,
    },
    {
      id: 'google_sheets',
      title: 'Biến Google Trang tính thành API',
      subtitle: 'Dùng Google Sheets quản lý bảng giá miễn phí rồi xuất ra link https://script.google.com/... để dán vào Pay Personal.',
      script: GOOGLE_SHEETS_CATALOG_APPS_SCRIPT,
      prompt: `Tôi muốn quản lý danh sách món / bảng giá trên Google Sheets và xuất thành link JSON để dán vào catalog_api_url.
Bảng của tôi có dòng 1 là tiêu đề cột (ví dụ: name, price, sku, category, unit — hoặc TenMon, GiaBan, DVT).
Hãy hướng dẫn tôi từng bước đơn giản (bằng tiếng Việt, dễ hiểu cho người không rành lập trình):
1. Mở Tiện ích mở rộng (Extensions) -> Apps Script.
2. Dán hàm doGet() trả về JSON từ sheet đầu tiên.
3. Bấm Triển khai (Deploy) -> Tệp triển khai mới -> Ứng dụng web -> Người có quyền truy cập: Bất kỳ ai (Anyone), rồi copy đường dẫn kết thúc bằng /exec dán vào Pay Personal.`,
    },
    {
      id: 'extract_or_mcp',
      title: 'Đọc ảnh Menu thành JSON / Chỉnh qua MCP',
      subtitle: 'Gửi ảnh chụp menu hoặc file Excel cho ChatGPT/Claude/Gemini xuất JSON chuẩn, hoặc bảo AI kết nối MCP tự sửa.',
      prompt: `Dưới đây là thực đơn / bảng giá của cửa hàng tôi (ảnh đính kèm hoặc danh sách bên dưới). Hãy chuyển toàn bộ sang MỘT MẢNG JSON hợp lệ (chỉ trả về JSON trong block code, không giải thích dài dòng) để tôi dán vào Pay Personal:

[
  { "id": "SP01", "name": "Tên món đầy đủ", "price": 35000, "sku": "M01", "category": "Đồ uống", "unit": "Ly" }
]

Yêu cầu:
- "price" quy đổi về số nguyên VND (ví dụ 35k -> 35000, 1.5tr -> 1500000).
- Nếu sản phẩm có nhiều size (M/L), tách thành từng dòng riêng như "Trà sữa size M" và "Trà sữa size L".

--- (Nếu AI của bạn đã kết nối MCP tại ${mcpUrl}, chỉ cần nhắn lệnh này): ---
Hãy dùng công cụ configure_catalog_api trên Pay Personal MCP để kiểm tra catalog_api_url hiện tại của quán, xem raw_sample + sample_keys rồi tự đặt lại catalog_mapping (items_path, name_path, price_path, price_multiplier) và lưu giúp tôi cho đúng chuẩn tên món + giá VND.`,
    },
  ];
}

/** Parses multi-line quick menu text like "Cà phê sữa đá - 29k" or "Cắt tóc nam | 80.000". */
export function parseQuickMenuLines(text: string): CatalogItem[] {
  const out: CatalogItem[] = [];
  const seen = new Set<string>();
  const lines = String(text || '').split(/\r?\n/);

  for (let i = 0; i < lines.length && out.length < 300; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    // Match trailing price separated by -, |, :, ;, tab, or whitespace
    const match = line.match(
      /^(.*?)\s*(?:[-|:;\t]+|\s{2,})\s*(\d[\d.,]*)\s*(k|ngh[iì]n|ng|tr|tri[eệ]u|đ|d|vnd)?\s*$/i,
    );
    let name = line;
    let price = 0;

    if (match && match[1].trim()) {
      name = match[1].trim().slice(0, 120);
      const rawNum = match[2];
      const suffix = (match[3] || '').toLowerCase();
      if (suffix === 'k' || suffix.startsWith('ng')) {
        const val = Number.parseFloat(rawNum.replace(',', '.'));
        price = Number.isFinite(val) ? Math.max(0, Math.round(val * 1_000)) : 0;
      } else if (suffix.startsWith('tr')) {
        const val = Number.parseFloat(rawNum.replace(',', '.'));
        price = Number.isFinite(val) ? Math.max(0, Math.round(val * 1_000_000)) : 0;
      } else {
        price = parseCatalogPrice(rawNum);
      }
    } else {
      name = line.slice(0, 120);
    }

    const dedupeKey = `${name.toLowerCase()}::${price}`;
    if (!name || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ id: `menu-${i + 1}`, name, price });
  }
  return out;
}

export const RECEIPT_TEMPLATE_IDS: readonly ReceiptTemplateId[] = [
  'classic_thermal',
  'modern_card',
  'ticket_stub',
  'vintage_stamp',
  'luxury_frame',
  'minimal_nordic',
  'bold_street',
  'corporate_invoice',
  'pastel_ribbon',
  'dark_vip',
];

export const DEFAULT_RECEIPT_STYLE: ReceiptStyleConfig = {
  template: 'classic_thermal',
  accent_color: '#1d4ed8',
  font_style: 'sans',
  header_align: 'auto',
  divider_style: 'auto',
  show_logo: true,
  logo_shape: 'rounded',
  logo_size: 56,
  custom_tagline: '',
  stamp_label: '',
};

const VALID_FONTS = new Set<ReceiptFontStyle>(['sans', 'mono', 'serif']);
const VALID_DIVIDERS = new Set<'auto' | ReceiptDividerStyle>(['auto', 'dashed', 'dotted', 'solid', 'double', 'ornament']);
const VALID_LOGO_SHAPES = new Set<ReceiptLogoShape>(['rounded', 'circle', 'square']);

/** Validates & normalizes ReceiptStyleConfig stored in D1. */
export function sanitizeReceiptStyle(raw: unknown): ReceiptStyleConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawTpl = typeof obj.template === 'string' ? obj.template.trim() : '';
  const template: ReceiptTemplateId = (RECEIPT_TEMPLATE_IDS as readonly string[]).includes(rawTpl)
    ? (rawTpl as ReceiptTemplateId)
    : DEFAULT_RECEIPT_STYLE.template;

  const rawColor = typeof obj.accent_color === 'string' ? obj.accent_color.trim() : '';
  const accent_color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toLowerCase() : DEFAULT_RECEIPT_STYLE.accent_color;

  const rawFont = typeof obj.font_style === 'string' ? obj.font_style.trim() : '';
  const font_style: ReceiptFontStyle = VALID_FONTS.has(rawFont as ReceiptFontStyle)
    ? (rawFont as ReceiptFontStyle)
    : DEFAULT_RECEIPT_STYLE.font_style;

  const rawAlign = typeof obj.header_align === 'string' ? obj.header_align.trim() : '';
  const header_align: 'auto' | 'center' | 'left' =
    rawAlign === 'center' || rawAlign === 'left' || rawAlign === 'auto' ? rawAlign : 'auto';

  const rawDivider = typeof obj.divider_style === 'string' ? obj.divider_style.trim() : '';
  const divider_style: 'auto' | ReceiptDividerStyle = VALID_DIVIDERS.has(rawDivider as 'auto' | ReceiptDividerStyle)
    ? (rawDivider as 'auto' | ReceiptDividerStyle)
    : 'auto';

  const show_logo = obj.show_logo === undefined ? true : Boolean(obj.show_logo);

  const rawShape = typeof obj.logo_shape === 'string' ? obj.logo_shape.trim() : '';
  const logo_shape: ReceiptLogoShape = VALID_LOGO_SHAPES.has(rawShape as ReceiptLogoShape)
    ? (rawShape as ReceiptLogoShape)
    : 'rounded';

  const rawSize = Number(obj.logo_size);
  const logo_size = Number.isFinite(rawSize) ? Math.max(36, Math.min(96, Math.round(rawSize))) : 56;

  const custom_tagline = typeof obj.custom_tagline === 'string' ? obj.custom_tagline.trim().slice(0, 100) : '';
  const stamp_label = typeof obj.stamp_label === 'string' ? obj.stamp_label.trim().toUpperCase().slice(0, 36) : '';

  return {
    template,
    accent_color,
    font_style,
    header_align,
    divider_style,
    show_logo,
    logo_shape,
    logo_size,
    custom_tagline,
    stamp_label,
  };
}

/** Validates raster base64 data URIs (PNG/JPEG/WebP only — blocks SVG/script XSS) up to 140KB. */
export function sanitizeReceiptLogoDataUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 140_000) return '';
  if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)) return '';
  return trimmed;
}
