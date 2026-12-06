use crate::types::{
    BillSeqMode, CatalogAiPromptTemplate, CatalogFieldMapping, CatalogInspectionResult,
    CatalogItem, CatalogMappingPreset, ReceiptDividerSetting, ReceiptFontStyle, ReceiptHeaderAlign,
    ReceiptLogoShape, ReceiptStyleConfig, ReceiptTemplateId,
};
use chrono::{DateTime, FixedOffset};
use regex_lite::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

const BLOCKED_PATH_SEGMENTS: &[&str] = &["__proto__", "prototype", "constructor"];

pub const RECEIPT_TEMPLATE_IDS: [ReceiptTemplateId; 10] = [
    ReceiptTemplateId::ClassicThermal,
    ReceiptTemplateId::ModernCard,
    ReceiptTemplateId::TicketStub,
    ReceiptTemplateId::VintageStamp,
    ReceiptTemplateId::LuxuryFrame,
    ReceiptTemplateId::MinimalNordic,
    ReceiptTemplateId::BoldStreet,
    ReceiptTemplateId::CorporateInvoice,
    ReceiptTemplateId::PastelRibbon,
    ReceiptTemplateId::DarkVip,
];

pub const CATALOG_MAPPING_PRESETS_LIST: [CatalogMappingPreset; 6] = [
    CatalogMappingPreset::Auto,
    CatalogMappingPreset::Woocommerce,
    CatalogMappingPreset::Shopify,
    CatalogMappingPreset::Airtable,
    CatalogMappingPreset::Sheets,
    CatalogMappingPreset::Custom,
];

pub fn catalog_mapping_preset(preset: CatalogMappingPreset) -> CatalogFieldMapping {
    match preset {
        CatalogMappingPreset::Auto => CatalogFieldMapping::default(),
        CatalogMappingPreset::Woocommerce => CatalogFieldMapping {
            preset: CatalogMappingPreset::Woocommerce,
            items_path: String::new(),
            name_path: "name".to_string(),
            price_path: "price".to_string(),
            sku_path: "sku".to_string(),
            category_path: "categories.0.name".to_string(),
            unit_path: String::new(),
            price_multiplier: 1.0,
        },
        CatalogMappingPreset::Shopify => CatalogFieldMapping {
            preset: CatalogMappingPreset::Shopify,
            items_path: "products".to_string(),
            name_path: "title".to_string(),
            price_path: "variants.0.price".to_string(),
            sku_path: "variants.0.sku".to_string(),
            category_path: "product_type".to_string(),
            unit_path: String::new(),
            price_multiplier: 1.0,
        },
        CatalogMappingPreset::Airtable => CatalogFieldMapping {
            preset: CatalogMappingPreset::Airtable,
            items_path: "records".to_string(),
            name_path: "fields.Name".to_string(),
            price_path: "fields.Price".to_string(),
            sku_path: "fields.SKU".to_string(),
            category_path: "fields.Category".to_string(),
            unit_path: "fields.Unit".to_string(),
            price_multiplier: 1.0,
        },
        CatalogMappingPreset::Sheets => CatalogFieldMapping {
            preset: CatalogMappingPreset::Sheets,
            ..CatalogFieldMapping::default()
        },
        CatalogMappingPreset::Custom => CatalogFieldMapping {
            preset: CatalogMappingPreset::Custom,
            ..CatalogFieldMapping::default()
        },
    }
}

pub fn read_vietnam_date_ddmm(now_ms: i64) -> String {
    let dt = DateTime::from_timestamp_millis(now_ms).unwrap_or(DateTime::UNIX_EPOCH);
    let vn = FixedOffset::east_opt(7 * 3600).unwrap();
    dt.with_timezone(&vn).format("%d%m").to_string()
}

pub fn sanitize_bill_prefix(raw: Option<&str>, fallback: &str) -> String {
    let cleaned: String = raw
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(10)
        .collect::<String>()
        .to_uppercase();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

fn rand_u32(rng: &mut dyn FnMut(&mut [u8])) -> u32 {
    let mut b = [0u8; 4];
    rng(&mut b);
    u32::from_le_bytes(b)
}

pub fn format_bill_code(
    prefix: &str,
    mode: BillSeqMode,
    next_seq: i64,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> String {
    let pfx = sanitize_bill_prefix(Some(prefix), "HD");
    match mode {
        BillSeqMode::Counter => {
            let seq = next_seq.clamp(1, 9_999_999);
            format!("{pfx}{seq:04}")
        }
        BillSeqMode::Random => {
            let n = 10_000 + (rand_u32(rng) % 90_000);
            format!("{pfx}{n}")
        }
        BillSeqMode::DateRandom => {
            let ddmm = read_vietnam_date_ddmm(now_ms);
            let n = 100 + (rand_u32(rng) % 900);
            format!("{pfx}{ddmm}{n}")
        }
    }
}

/// Sanitizes a dot-path string (supports array notation like "variants[0].price") while blocking prototype pollution.
pub fn sanitize_dot_path(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return String::new();
    };
    let mut normalized = String::with_capacity(s.len());
    let chars: Vec<char> = s.trim().chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 1 && j < chars.len() && chars[j] == ']' {
                normalized.push('.');
                for &c in &chars[i + 1..j] {
                    normalized.push(c);
                }
                i = j + 1;
                continue;
            }
        }
        normalized.push(chars[i]);
        i += 1;
    }
    let capped: String = normalized.chars().take(80).collect();
    if capped.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = capped
        .split('.')
        .map(str::trim)
        .filter(|seg| !seg.is_empty())
        .collect();
    if parts.is_empty() || parts.len() > 6 {
        return String::new();
    }
    for &seg in &parts {
        if BLOCKED_PATH_SEGMENTS.contains(&seg)
            || seg.contains('<')
            || seg.contains('>')
            || seg.contains('\\')
        {
            return String::new();
        }
    }
    parts.join(".")
}

pub fn sanitize_catalog_mapping(raw: &Value) -> CatalogFieldMapping {
    let Some(obj) = raw.as_object() else {
        return CatalogFieldMapping::default();
    };
    let preset = match obj.get("preset").and_then(|v| v.as_str()).map(str::trim) {
        Some("woocommerce") => CatalogMappingPreset::Woocommerce,
        Some("shopify") => CatalogMappingPreset::Shopify,
        Some("airtable") => CatalogMappingPreset::Airtable,
        Some("sheets") => CatalogMappingPreset::Sheets,
        Some("custom") => CatalogMappingPreset::Custom,
        _ => CatalogMappingPreset::Auto,
    };
    let raw_mult = match obj.get("price_multiplier") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    let price_multiplier = raw_mult
        .filter(|n| n.is_finite() && *n >= 0.001 && *n <= 1_000_000.0)
        .unwrap_or(1.0);
    CatalogFieldMapping {
        preset,
        items_path: sanitize_dot_path(obj.get("items_path").and_then(|v| v.as_str())),
        name_path: sanitize_dot_path(obj.get("name_path").and_then(|v| v.as_str())),
        price_path: sanitize_dot_path(obj.get("price_path").and_then(|v| v.as_str())),
        sku_path: sanitize_dot_path(obj.get("sku_path").and_then(|v| v.as_str())),
        category_path: sanitize_dot_path(obj.get("category_path").and_then(|v| v.as_str())),
        unit_path: sanitize_dot_path(obj.get("unit_path").and_then(|v| v.as_str())),
        price_multiplier,
    }
}

/// Safely reads nested values by dot-path without traversing blocked keys.
pub fn read_by_dot_path<'a>(target: &'a Value, path: &str) -> Option<&'a Value> {
    let clean = sanitize_dot_path(Some(path));
    if clean.is_empty() {
        return None;
    }
    let mut cur = target;
    for seg in clean.split('.') {
        if BLOCKED_PATH_SEGMENTS.contains(&seg) {
            return None;
        }
        match cur {
            Value::Array(arr) => {
                if !seg.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let idx: usize = seg.parse().ok()?;
                if idx > 999 || idx >= arr.len() {
                    return None;
                }
                cur = &arr[idx];
            }
            Value::Object(map) => {
                cur = map.get(seg)?;
            }
            _ => return None,
        }
    }
    Some(cur)
}

/// Parses VND price strings like "35000.00", "35.000 đ", "1,250,000", or "29.5" (with multiplier=1000) safely.
pub fn parse_catalog_price(raw: Option<&Value>, multiplier: f64) -> i64 {
    let mult = if multiplier.is_finite() && multiplier > 0.0 {
        multiplier
    } else {
        1.0
    };
    let Some(val) = raw else {
        return 0;
    };
    match val {
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.is_finite() {
                (f * mult).round().max(0.0) as i64
            } else {
                0
            }
        }
        Value::String(s) => {
            static CURRENCY_STRIP_RE: OnceLock<Regex> = OnceLock::new();
            static MULT_FLOAT_RE: OnceLock<Regex> = OnceLock::new();
            static DEC_2_RE: OnceLock<Regex> = OnceLock::new();
            static THOUSANDS_RE: OnceLock<Regex> = OnceLock::new();

            let cur_re = CURRENCY_STRIP_RE
                .get_or_init(|| Regex::new(r"(?i)(?:vnđ|vnd|đ|₫|\s+)").unwrap());
            let trimmed = cur_re.replace_all(s, "").trim().to_string();
            if trimmed.is_empty() {
                return 0;
            }

            let mult_float_re =
                MULT_FLOAT_RE.get_or_init(|| Regex::new(r"^\d+(?:[.,]\d{1,3})?$").unwrap());
            if (mult - 1.0).abs() > f64::EPSILON && mult_float_re.is_match(&trimmed) {
                let normalized = trimmed.replace(',', ".");
                if let Ok(as_float) = normalized.parse::<f64>() {
                    if as_float.is_finite() {
                        return (as_float * mult).round().max(0.0) as i64;
                    }
                }
                return 0;
            }

            let dec2_re = DEC_2_RE.get_or_init(|| Regex::new(r"^\d+\.\d{1,2}$").unwrap());
            let thousands_re =
                THOUSANDS_RE.get_or_init(|| Regex::new(r"^\d{1,3}(?:[.,]\d{3})+$").unwrap());

            let base: i64 = if dec2_re.is_match(&trimmed) {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite())
                    .map(|f| f.round().max(0.0) as i64)
                    .unwrap_or(0)
            } else if thousands_re.is_match(&trimmed) {
                let digits: String = trimmed.chars().filter(|c| *c != '.' && *c != ',').collect();
                digits.parse::<i64>().unwrap_or(0).max(0)
            } else {
                let digits: String = trimmed.chars().filter(|c| c.is_ascii_digit()).collect();
                if digits.is_empty() {
                    0
                } else {
                    digits.parse::<i64>().unwrap_or(0).max(0)
                }
            };
            ((base as f64) * mult).round().max(0.0) as i64
        }
        _ => 0,
    }
}

fn as_non_empty_str(val: Option<&Value>, max_len: usize) -> Option<String> {
    let s = match val? {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let trimmed: String = s.trim().chars().take(max_len).collect();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn extract_raw_catalog_array<'a>(payload: &'a Value, items_path: &str) -> &'a [Value] {
    let clean_path = sanitize_dot_path(Some(items_path));
    if !clean_path.is_empty() {
        return read_by_dot_path(payload, &clean_path)
            .and_then(|v| v.as_array())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
    }
    if let Some(arr) = payload.as_array() {
        return arr.as_slice();
    }
    let Some(obj) = payload.as_object() else {
        return &[];
    };
    for key in [
        "data", "items", "products", "results", "menu", "list", "records", "rows", "entries",
    ] {
        if let Some(val) = obj.get(key) {
            if let Some(arr) = val.as_array() {
                return arr.as_slice();
            }
            if let Some(nested) = val.as_object() {
                for nkey in ["items", "products", "data", "results", "records", "rows"] {
                    if let Some(arr) = nested.get(nkey).and_then(|v| v.as_array()) {
                        return arr.as_slice();
                    }
                }
            }
        }
    }
    &[]
}

fn first_present<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

/// Normalizes remote POS/WooCommerce/Shopify/Airtable/Sheets JSON payloads into `Vec<CatalogItem>` (cap 400).
pub fn normalize_catalog_payload(
    payload: &Value,
    mapping: Option<&CatalogFieldMapping>,
) -> Vec<CatalogItem> {
    let cfg = mapping.cloned().unwrap_or_default();
    let list = extract_raw_catalog_array(payload, &cfg.items_path);
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for (i, row_val) in list.iter().enumerate() {
        if out.len() >= 400 {
            break;
        }
        let Some(row) = row_val.as_object() else {
            continue;
        };
        let airtable_fields = row.get("fields").and_then(|v| v.as_object());

        let name = if !cfg.name_path.is_empty() {
            as_non_empty_str(read_by_dot_path(row_val, &cfg.name_path), 120)
        } else {
            as_non_empty_str(row.get("name"), 120)
                .or_else(|| as_non_empty_str(row.get("title"), 120))
                .or_else(|| as_non_empty_str(row.get("product_name"), 120))
                .or_else(|| as_non_empty_str(row.get("ten"), 120))
                .or_else(|| as_non_empty_str(row.get("ten_mon"), 120))
                .or_else(|| as_non_empty_str(row.get("ten_sp"), 120))
                .or_else(|| as_non_empty_str(row.get("item_name"), 120))
                .or_else(|| as_non_empty_str(row.get("label"), 120))
                .or_else(|| {
                    airtable_fields.and_then(|f| {
                        as_non_empty_str(
                            first_present(f, &["Name", "name", "ten_mon", "Tên món"]),
                            120,
                        )
                    })
                })
        };
        let Some(name) = name else {
            continue;
        };

        let raw_price = if !cfg.price_path.is_empty() {
            read_by_dot_path(row_val, &cfg.price_path)
        } else {
            first_present(
                row,
                &[
                    "price",
                    "sale_price",
                    "regular_price",
                    "unit_price",
                    "gia",
                    "gia_ban",
                    "don_gia",
                    "amount",
                ],
            )
            .or_else(|| airtable_fields.and_then(|f| first_present(f, &["Price", "price", "Giá"])))
        };
        let price = parse_catalog_price(raw_price, cfg.price_multiplier);

        let sku = if !cfg.sku_path.is_empty() {
            as_non_empty_str(read_by_dot_path(row_val, &cfg.sku_path), 40)
        } else {
            as_non_empty_str(
                first_present(row, &["sku", "code", "ma", "ma_sp"])
                    .or_else(|| airtable_fields.and_then(|f| f.get("SKU"))),
                40,
            )
        };
        let category = if !cfg.category_path.is_empty() {
            as_non_empty_str(read_by_dot_path(row_val, &cfg.category_path), 60)
        } else {
            as_non_empty_str(
                first_present(row, &["category", "nhom", "group", "product_type"])
                    .or_else(|| airtable_fields.and_then(|f| f.get("Category"))),
                60,
            )
        };
        let unit = if !cfg.unit_path.is_empty() {
            as_non_empty_str(read_by_dot_path(row_val, &cfg.unit_path), 24)
        } else {
            as_non_empty_str(
                first_present(row, &["unit", "dvt"])
                    .or_else(|| airtable_fields.and_then(|f| f.get("Unit"))),
                24,
            )
        };
        let id = as_non_empty_str(row.get("id"), 64).unwrap_or_else(|| format!("item-{}", i + 1));

        let dedupe_key = format!(
            "{}::{}::{}",
            name.to_lowercase(),
            price,
            sku.as_deref().unwrap_or("").to_lowercase()
        );
        if !seen.insert(dedupe_key) {
            continue;
        }
        out.push(CatalogItem {
            id,
            name,
            price,
            sku,
            category,
            unit,
        });
    }
    out
}

pub fn discover_array_paths(payload: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    let mut add_path = |p: String| {
        if paths.len() < 12 && seen.insert(p.clone()) {
            paths.push(p);
        }
    };

    if payload.is_array() {
        add_path(String::new());
        return paths;
    }
    let Some(obj) = payload.as_object() else {
        return paths;
    };
    for (key, val) in obj {
        if BLOCKED_PATH_SEGMENTS.contains(&key.as_str()) {
            continue;
        }
        if val.is_array() {
            add_path(key.clone());
        } else if let Some(sub_obj) = val.as_object() {
            for (sub_key, sub_val) in sub_obj {
                if BLOCKED_PATH_SEGMENTS.contains(&sub_key.as_str()) {
                    continue;
                }
                if sub_val.is_array() {
                    add_path(format!("{key}.{sub_key}"));
                }
            }
        }
    }
    paths
}

pub fn discover_sample_keys(rows: &[Value]) -> Vec<String> {
    let mut keys = Vec::new();
    let mut seen = HashSet::new();
    let mut add_key = |k: String| {
        if keys.len() < 40 && seen.insert(k.clone()) {
            keys.push(k);
        }
    };

    for row in rows.iter().take(3) {
        let Some(obj) = row.as_object() else {
            continue;
        };
        for (k, v) in obj {
            if BLOCKED_PATH_SEGMENTS.contains(&k.as_str()) {
                continue;
            }
            if let Some(sub) = v.as_object() {
                for sub_k in sub.keys() {
                    if !BLOCKED_PATH_SEGMENTS.contains(&sub_k.as_str()) {
                        add_key(format!("{k}.{sub_k}"));
                    }
                }
            } else if let Some(arr) = v.as_array() {
                if let Some(first_obj) = arr.first().and_then(|x| x.as_object()) {
                    for sub_k in first_obj.keys() {
                        if !BLOCKED_PATH_SEGMENTS.contains(&sub_k.as_str()) {
                            add_key(format!("{k}.0.{sub_k}"));
                        }
                    }
                } else {
                    add_key(k.clone());
                }
            } else {
                add_key(k.clone());
            }
        }
    }
    keys
}

fn compact_sample_rows(rows: &[Value]) -> Vec<Map<String, Value>> {
    let mut out = Vec::new();
    for row in rows.iter().take(2) {
        let Some(obj) = row.as_object() else {
            continue;
        };
        let json_len = serde_json::to_string(obj).map(|s| s.len()).unwrap_or(0);
        if json_len <= 2_500 {
            out.push(obj.clone());
        } else {
            let mut compact = Map::new();
            for (k, v) in obj.iter().take(12) {
                match v {
                    Value::String(s) if s.chars().count() > 160 => {
                        let head: String = s.chars().take(160).collect();
                        compact.insert(k.clone(), Value::String(format!("{head}...")));
                    }
                    Value::Array(a) => {
                        compact.insert(k.clone(), Value::Array(a.iter().take(2).cloned().collect()));
                    }
                    _ => {
                        compact.insert(k.clone(), v.clone());
                    }
                }
            }
            out.push(compact);
        }
    }
    out
}

pub fn inspect_catalog_payload(
    payload: &Value,
    mapping: Option<&CatalogFieldMapping>,
) -> CatalogInspectionResult {
    let cfg = mapping.cloned().unwrap_or_default();
    let detected_array_paths = discover_array_paths(payload);
    let mut raw_list = extract_raw_catalog_array(payload, &cfg.items_path);
    if raw_list.is_empty() && cfg.items_path.is_empty() && !detected_array_paths.is_empty() {
        raw_list = extract_raw_catalog_array(payload, &detected_array_paths[0]);
    }
    let sample_keys = discover_sample_keys(raw_list);
    let raw_sample = compact_sample_rows(raw_list);
    let items = normalize_catalog_payload(payload, Some(&cfg));
    CatalogInspectionResult {
        count: items.len(),
        items,
        detected_array_paths,
        sample_keys,
        raw_sample,
    }
}

pub const GOOGLE_SHEETS_CATALOG_APPS_SCRIPT: &str = r#"function doGet() {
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
}"#;

pub fn build_catalog_ai_prompts(origin: &str) -> Vec<CatalogAiPromptTemplate> {
    let clean_origin = origin.trim_end_matches('/');
    let mcp_url = if clean_origin.is_empty() {
        "https://<ten-mien-cua-ban>/api/mcp".to_string()
    } else {
        format!("{clean_origin}/api/mcp")
    };

    vec![
        CatalogAiPromptTemplate {
            id: "api_endpoint".to_string(),
            title: "Tạo link API từ Web có sẵn".to_string(),
            subtitle: "Dán cho AI đang code website / phần mềm bán hàng của bạn để mở sẵn đường dẫn lấy bảng giá chuẩn.".to_string(),
            prompt: r#"Hãy tạo cho tôi một đường dẫn API GET (ví dụ /api/public/catalog) trả về JSON đúng cấu trúc dưới đây để tôi gắn vào catalog_api_url của Pay Personal:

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
- Giới hạn tối đa 400 món đang kinh doanh và không cần đăng nhập cookie trình duyệt."#.to_string(),
            script: None,
        },
        CatalogAiPromptTemplate {
            id: "google_sheets".to_string(),
            title: "Biến Google Trang tính thành API".to_string(),
            subtitle: "Dùng Google Sheets quản lý bảng giá miễn phí rồi xuất ra link https://script.google.com/... để dán vào Pay Personal.".to_string(),
            prompt: r#"Tôi muốn quản lý danh sách món / bảng giá trên Google Sheets và xuất thành link JSON để dán vào catalog_api_url.
Bảng của tôi có dòng 1 là tiêu đề cột (ví dụ: name, price, sku, category, unit — hoặc TenMon, GiaBan, DVT).
Hãy hướng dẫn tôi từng bước đơn giản (bằng tiếng Việt, dễ hiểu cho người không rành lập trình):
1. Mở Tiện ích mở rộng (Extensions) -> Apps Script.
2. Dán hàm doGet() trả về JSON từ sheet đầu tiên.
3. Bấm Triển khai (Deploy) -> Tệp triển khai mới -> Ứng dụng web -> Người có quyền truy cập: Bất kỳ ai (Anyone), rồi copy đường dẫn kết thúc bằng /exec dán vào Pay Personal."#.to_string(),
            script: Some(GOOGLE_SHEETS_CATALOG_APPS_SCRIPT.to_string()),
        },
        CatalogAiPromptTemplate {
            id: "extract_or_mcp".to_string(),
            title: "Đọc ảnh Menu thành JSON / Chỉnh qua MCP".to_string(),
            subtitle: "Gửi ảnh chụp menu hoặc file Excel cho ChatGPT/Claude/Gemini xuất JSON chuẩn, hoặc bảo AI kết nối MCP tự sửa.".to_string(),
            prompt: format!(
                r#"Dưới đây là thực đơn / bảng giá của cửa hàng tôi (ảnh đính kèm hoặc danh sách bên dưới). Hãy chuyển toàn bộ sang MỘT MẢNG JSON hợp lệ (chỉ trả về JSON trong block code, không giải thích dài dòng) để tôi dán vào Pay Personal:

[
  {{ "id": "SP01", "name": "Tên món đầy đủ", "price": 35000, "sku": "M01", "category": "Đồ uống", "unit": "Ly" }}
]

Yêu cầu:
- "price" quy đổi về số nguyên VND (ví dụ 35k -> 35000, 1.5tr -> 1500000).
- Nếu sản phẩm có nhiều size (M/L), tách thành từng dòng riêng như "Trà sữa size M" và "Trà sữa size L".

--- (Nếu AI của bạn đã kết nối MCP tại {mcp_url}, chỉ cần nhắn lệnh này): ---
Hãy dùng công cụ configure_catalog_api trên Pay Personal MCP để kiểm tra catalog_api_url hiện tại của quán, xem raw_sample + sample_keys rồi tự đặt lại catalog_mapping (items_path, name_path, price_path, price_multiplier) và lưu giúp tôi cho đúng chuẩn tên món + giá VND."#
            ),
            script: None,
        },
    ]
}

/// Parses multi-line quick menu text like "Cà phê sữa đá - 29k" or "Cắt tóc nam | 80.000" (cap 300).
pub fn parse_quick_menu_lines(text: &str) -> Vec<CatalogItem> {
    static LINE_RE: OnceLock<Regex> = OnceLock::new();
    let re = LINE_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(.*?)\s*(?:[-|:;\t]+|\s{2,})\s*(\d[\d.,]*)\s*(k|ngh[iì]n|ng|tr|tri[eệ]u|đ|d|vnd)?\s*$",
        )
        .unwrap()
    });

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for (i, raw_line) in text.lines().enumerate() {
        if out.len() >= 300 {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        let name: String;
        let mut price: i64 = 0;

        if let Some(caps) = re.captures(line) {
            let head = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            if !head.is_empty() {
                name = head.chars().take(120).collect();
                let raw_num = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let suffix = caps
                    .get(3)
                    .map(|m| m.as_str().to_lowercase())
                    .unwrap_or_default();
                if suffix == "k" || suffix.starts_with("ng") {
                    if let Ok(val) = raw_num.replace(',', ".").parse::<f64>() {
                        if val.is_finite() {
                            price = (val * 1_000.0).round().max(0.0) as i64;
                        }
                    }
                } else if suffix.starts_with("tr") {
                    if let Ok(val) = raw_num.replace(',', ".").parse::<f64>() {
                        if val.is_finite() {
                            price = (val * 1_000_000.0).round().max(0.0) as i64;
                        }
                    }
                } else {
                    price = parse_catalog_price(Some(&Value::String(raw_num.to_string())), 1.0);
                }
            } else {
                name = line.chars().take(120).collect();
            }
        } else {
            name = line.chars().take(120).collect();
        }

        if name.is_empty() {
            continue;
        }
        let dedupe_key = format!("{}::{}", name.to_lowercase(), price);
        if !seen.insert(dedupe_key) {
            continue;
        }
        out.push(CatalogItem {
            id: format!("menu-{}", i + 1),
            name,
            price,
            sku: None,
            category: None,
            unit: None,
        });
    }
    out
}

pub fn sanitize_receipt_style(raw: &Value) -> ReceiptStyleConfig {
    let Some(obj) = raw.as_object() else {
        return ReceiptStyleConfig::default();
    };
    let template = match obj.get("template").and_then(|v| v.as_str()).map(str::trim) {
        Some("modern_card") => ReceiptTemplateId::ModernCard,
        Some("ticket_stub") => ReceiptTemplateId::TicketStub,
        Some("vintage_stamp") => ReceiptTemplateId::VintageStamp,
        Some("luxury_frame") => ReceiptTemplateId::LuxuryFrame,
        Some("minimal_nordic") => ReceiptTemplateId::MinimalNordic,
        Some("bold_street") => ReceiptTemplateId::BoldStreet,
        Some("corporate_invoice") => ReceiptTemplateId::CorporateInvoice,
        Some("pastel_ribbon") => ReceiptTemplateId::PastelRibbon,
        Some("dark_vip") => ReceiptTemplateId::DarkVip,
        _ => ReceiptTemplateId::ClassicThermal,
    };
    let raw_color = obj
        .get("accent_color")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let accent_color = if raw_color.len() == 7
        && raw_color.starts_with('#')
        && raw_color[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        raw_color.to_lowercase()
    } else {
        "#1d4ed8".to_string()
    };
    let font_style = match obj.get("font_style").and_then(|v| v.as_str()).map(str::trim) {
        Some("mono") => ReceiptFontStyle::Mono,
        Some("serif") => ReceiptFontStyle::Serif,
        _ => ReceiptFontStyle::Sans,
    };
    let header_align = match obj.get("header_align").and_then(|v| v.as_str()).map(str::trim) {
        Some("center") => ReceiptHeaderAlign::Center,
        Some("left") => ReceiptHeaderAlign::Left,
        _ => ReceiptHeaderAlign::Auto,
    };
    let divider_style = match obj
        .get("divider_style")
        .and_then(|v| v.as_str())
        .map(str::trim)
    {
        Some("dashed") => ReceiptDividerSetting::Dashed,
        Some("dotted") => ReceiptDividerSetting::Dotted,
        Some("solid") => ReceiptDividerSetting::Solid,
        Some("double") => ReceiptDividerSetting::Double,
        Some("ornament") => ReceiptDividerSetting::Ornament,
        _ => ReceiptDividerSetting::Auto,
    };
    let show_logo = obj
        .get("show_logo")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let logo_shape = match obj.get("logo_shape").and_then(|v| v.as_str()).map(str::trim) {
        Some("circle") => ReceiptLogoShape::Circle,
        Some("square") => ReceiptLogoShape::Square,
        _ => ReceiptLogoShape::Rounded,
    };
    let logo_size = obj
        .get("logo_size")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| n.round().clamp(36.0, 96.0) as u32)
        .unwrap_or(56);
    let custom_tagline: String = obj
        .get("custom_tagline")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(100)
        .collect();
    let stamp_label: String = obj
        .get("stamp_label")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_uppercase()
        .chars()
        .take(36)
        .collect();

    ReceiptStyleConfig {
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
    }
}

/// Validates raster base64 data URIs (PNG/JPEG/WebP only — blocks SVG/script XSS) up to 140KB.
pub fn sanitize_receipt_logo_data_url(raw: Option<&str>) -> String {
    let Some(r) = raw else {
        return String::new();
    };
    let trimmed = r.trim();
    if trimmed.is_empty() || trimmed.len() > 140_000 {
        return String::new();
    }
    let rest = if let Some(s) = trimmed.strip_prefix("data:image/png;base64,") {
        s
    } else if let Some(s) = trimmed.strip_prefix("data:image/jpeg;base64,") {
        s
    } else if let Some(s) = trimmed.strip_prefix("data:image/webp;base64,") {
        s
    } else {
        return String::new();
    };
    if rest.is_empty()
        || !rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return String::new();
    }
    trimmed.to_string()
}

/// Merges D1 preset items and remote catalog items, deduplicating by lowercase name + price.
pub fn merge_catalog_items(
    preset_items: &[CatalogItem],
    remote_items: &[CatalogItem],
) -> Vec<CatalogItem> {
    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    for item in preset_items.iter().chain(remote_items.iter()) {
        let key = format!("{}::{}", item.name.to_lowercase(), item.price);
        if seen.insert(key) {
            merged.push(item.clone());
        }
    }
    merged
}
