use crate::types::ForwardConfirmationResult;
use regex_lite::{Captures, Regex};
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

pub fn to_nfc(s: Option<&str>) -> String {
    match s {
        Some(v) if !v.is_empty() => v
            .nfc()
            .filter(|c| {
                !matches!(
                    *c,
                    '\u{200B}'..='\u{200F}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2060}'
                        | '\u{2066}'..='\u{2069}'
                        | '\u{FEFF}'
                )
            })
            .collect(),
        _ => String::new(),
    }
}

pub fn prev_byte_at(s: &str, idx: usize) -> Option<u8> {
    if idx == 0 {
        None
    } else {
        s.as_bytes().get(idx - 1).copied()
    }
}

pub fn next_byte_at(s: &str, idx: usize) -> Option<u8> {
    s.as_bytes().get(idx).copied()
}

pub fn is_order_boundary_byte(b: Option<u8>) -> bool {
    match b {
        Some(c) => c.is_ascii_alphanumeric() || matches!(c, b'_' | b'=' | b'-'),
        None => false,
    }
}

pub fn is_bank_ref(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:(?:[0-9]{0,8}[X*]{1,16}[0-9]{3,6}|[X*]{2,16}[-_ ]?[0-9]{2,12})|ft[0-9a-z]{6,}|zp\d{8,}|o5[0-9a-z]{6,}|mbvcb\b.*|ibft\w*|napas\w*|trace\d+|vqrq[0-9a-z]+|\d{4}[0-9a-z]*bftvg[0-9a-z]+)$",
        )
        .unwrap()
    });
    re.is_match(s)
}

pub fn decode_html_entities(s: &str) -> String {
    if s.is_empty() {
        return String::new();
    }
    static DEC_RE: OnceLock<Regex> = OnceLock::new();
    static HEX_RE: OnceLock<Regex> = OnceLock::new();
    static NAMED_RE: OnceLock<Regex> = OnceLock::new();

    let dec_re = DEC_RE.get_or_init(|| Regex::new(r"&#(\d+);").unwrap());
    let hex_re = HEX_RE.get_or_init(|| Regex::new(r"(?i)&#x([0-9a-f]+);").unwrap());
    let named_re = NAMED_RE.get_or_init(|| Regex::new(r"&([a-zA-Z]+);").unwrap());

    let step1 = dec_re.replace_all(s, |caps: &Captures| {
        caps[1]
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_default()
    });
    let step2 = hex_re.replace_all(&step1, |caps: &Captures| {
        u32::from_str_radix(&caps[1], 16)
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_default()
    });
    let step3 = named_re.replace_all(&step2, |caps: &Captures| {
        let name = &caps[1];
        let mapped = match name {
            "amp" => Some("&"),
            "lt" => Some("<"),
            "gt" => Some(">"),
            "quot" => Some("\""),
            "apos" => Some("'"),
            "nbsp" => Some(" "),
            "aacute" => Some("á"),
            "agrave" => Some("à"),
            "acirc" => Some("â"),
            "atilde" => Some("ã"),
            "eacute" => Some("é"),
            "egrave" => Some("è"),
            "ecirc" => Some("ê"),
            "iacute" => Some("í"),
            "igrave" => Some("ì"),
            "icirc" => Some("î"),
            "oacute" => Some("ó"),
            "ograve" => Some("ò"),
            "ocirc" => Some("ô"),
            "otilde" => Some("õ"),
            "uacute" => Some("ú"),
            "ugrave" => Some("ù"),
            "ucirc" => Some("û"),
            "yacute" => Some("ý"),
            "mdash" => Some("—"),
            "ndash" => Some("–"),
            "hellip" => Some("…"),
            _ => None,
        };
        mapped.unwrap_or(&caps[0]).to_string()
    });
    step3.nfc().collect()
}

pub fn html_to_clean_text(html: &str) -> String {
    if html.is_empty() {
        return String::new();
    }
    static STYLE_RE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static TR_RE: OnceLock<Regex> = OnceLock::new();
    static TD_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static BR_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static HSPACE_RE: OnceLock<Regex> = OnceLock::new();

    let s1 = STYLE_RE
        .get_or_init(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").unwrap())
        .replace_all(html, "");
    let s2 = SCRIPT_RE
        .get_or_init(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").unwrap())
        .replace_all(&s1, "");
    let s3 = TR_RE
        .get_or_init(|| Regex::new(r"(?i)</tr>").unwrap())
        .replace_all(&s2, "\n");
    let s4 = TD_RE
        .get_or_init(|| Regex::new(r"(?i)</td>").unwrap())
        .replace_all(&s3, "\t");
    let s5 = BLOCK_RE
        .get_or_init(|| Regex::new(r"(?i)</(?:div|p|li|h[1-6])>").unwrap())
        .replace_all(&s4, "\n");
    let s6 = BR_RE
        .get_or_init(|| Regex::new(r"(?i)<br\s*/?>").unwrap())
        .replace_all(&s5, "\n");
    let s7 = TAG_RE
        .get_or_init(|| Regex::new(r"<[^>]+>").unwrap())
        .replace_all(&s6, " ");
    let s8 = HSPACE_RE
        .get_or_init(|| Regex::new(r"[ \t]+").unwrap())
        .replace_all(&s7, " ");

    decode_html_entities(&s8)
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn normalize_key(s: &str) -> String {
    s.to_lowercase()
        .nfd()
        .filter(|&c| !('\u{0300}'..='\u{036f}').contains(&c))
        .map(|c| if c == 'đ' { 'd' } else { c })
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

pub fn fold_vietnamese(s: &str) -> String {
    s.nfd()
        .filter(|&c| !('\u{0300}'..='\u{036f}').contains(&c))
        .map(|c| match c {
            'đ' | 'Đ' | '₫' => 'd',
            other => other,
        })
        .collect::<String>()
        .to_lowercase()
}

pub fn strip_card_product_names(folded: &str) -> String {
    static RE1: OnceLock<Regex> = OnceLock::new();
    static RE2: OnceLock<Regex> = OnceLock::new();
    let re1 = RE1.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:visa|mastercard|master|jcb|amex|unionpay|napas|the(?:\s+(?:quoc\s+te|thanh\s+toan|ghi\s+no|tin\s+dung|ngan\s+hang|tpbank|vib|vpbank|acb|vcb|mbbank|techcombank|sacombank|bidv|vietinbank|hdbank|msb|ocb|timo|cake))?|card)\s+(?:debit|credit)\b",
        )
        .unwrap()
    });
    let re2 = RE2.get_or_init(|| Regex::new(r"(?i)\b(?:debit|credit)\s+card\b").unwrap());
    let s1 = re1.replace_all(folded, "the_nh");
    re2.replace_all(&s1, "the_nh").into_owned()
}

pub fn strip_noise_for_bank_parsing(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    static RE1: OnceLock<Regex> = OnceLock::new();
    static RE2: OnceLock<Regex> = OnceLock::new();
    static RE3: OnceLock<Regex> = OnceLock::new();
    static RE4: OnceLock<Regex> = OnceLock::new();
    static RE5: OnceLock<Regex> = OnceLock::new();

    let s1 = RE1
        .get_or_init(|| Regex::new(r"!\[[^\n]*?\]\([^)]*\)").unwrap())
        .replace_all(text, " ");
    let s2 = RE2
        .get_or_init(|| Regex::new(r"(?i)\[https?://[^\]]*\]").unwrap())
        .replace_all(&s1, " ");
    let s3 = RE3
        .get_or_init(|| Regex::new(r"(?i)\[[^\n]*?\]\((?:https?://|/)[^)]*\)").unwrap())
        .replace_all(&s2, " ");
    let s4 = RE4
        .get_or_init(|| Regex::new(r#"(?i)https?://[^\s<>"'\])]+ "#.trim_end()).unwrap())
        .replace_all(&s3, " ");
    RE5.get_or_init(|| Regex::new(r"\b[A-Za-z0-9_-]{45,}\b").unwrap())
        .replace_all(&s4, " ")
        .into_owned()
}

pub fn extract_html_table_key_values_ordered(html: &str) -> Vec<(String, String)> {
    let mut fields = Vec::new();
    if html.is_empty() {
        return fields;
    }
    static ROW_RE: OnceLock<Regex> = OnceLock::new();
    static CELL_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let row_re = ROW_RE.get_or_init(|| Regex::new(r"(?is)<tr[^>]*>(.*?)</tr>").unwrap());
    let cell_re = CELL_RE.get_or_init(|| Regex::new(r"(?is)<t[dh][^>]*>(.*?)</t[dh]>").unwrap());
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());

    for row_cap in row_re.captures_iter(html) {
        let row_inner = &row_cap[1];
        let mut cells = Vec::new();
        for cell_cap in cell_re.captures_iter(row_inner) {
            let no_tags = tag_re.replace_all(&cell_cap[1], " ");
            let collapsed = ws_re.replace_all(&no_tags, " ");
            let text_cell = decode_html_entities(collapsed.trim());
            if !text_cell.is_empty() {
                cells.push(text_cell);
            }
        }
        if cells.len() >= 2 && cells[0].chars().count() < 80 {
            fields.push((cells[0].clone(), cells[1..].join(" - ")));
        }
    }
    fields
}

pub fn extract_html_table_key_values(html: &str) -> BTreeMap<String, String> {
    extract_html_table_key_values_ordered(html).into_iter().collect()
}

pub fn parse_numeric_vnd(raw: Option<&str>) -> (i64, Option<crate::types::TransactionDirection>) {
    let Some(r) = raw else {
        return (0, None);
    };
    let trimmed = r.trim();
    if trimmed.is_empty() {
        return (0, None);
    }

    static CREDIT_RE: OnceLock<Regex> = OnceLock::new();
    static DEBIT_RE: OnceLock<Regex> = OnceLock::new();
    let credit_re = CREDIT_RE.get_or_init(|| {
        Regex::new(r"(?i)t[aă]ng|nh[aậ]n|c[oộ]ng|ghi\s*c[oó]|credit|\+").unwrap()
    });
    let debit_re = DEBIT_RE.get_or_init(|| {
        Regex::new(r"(?i)gi[aả]m|tr[uừ]|ghi\s*n[oợ]|debit|-").unwrap()
    });

    let direction = if trimmed.starts_with('+') || credit_re.is_match(trimmed) {
        Some(crate::types::TransactionDirection::Credit)
    } else if trimmed.starts_with('-') || debit_re.is_match(trimmed) {
        Some(crate::types::TransactionDirection::Debit)
    } else {
        None
    };

    let mut num_str: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == ',')
        .collect();
    if num_str.is_empty() {
        return (0, direction);
    }

    if num_str.contains('.') && num_str.contains(',') {
        let last_dot = num_str.rfind('.').unwrap();
        let last_comma = num_str.rfind(',').unwrap();
        if last_dot > last_comma {
            num_str = num_str
                .replace(',', "")
                .split('.')
                .next()
                .unwrap_or("")
                .to_string();
        } else {
            num_str = num_str
                .replace('.', "")
                .split(',')
                .next()
                .unwrap_or("")
                .to_string();
        }
    } else if num_str.contains('.') {
        let parts: Vec<&str> = num_str.split('.').collect();
        if parts.len() == 2 && parts[1].len() <= 2 {
            num_str = parts[0].to_string();
        } else {
            num_str = parts.concat();
        }
    } else if num_str.contains(',') {
        let parts: Vec<&str> = num_str.split(',').collect();
        if parts.len() == 2 && parts[1].len() <= 2 {
            num_str = parts[0].to_string();
        } else {
            num_str = parts.concat();
        }
    }

    let digits: String = num_str.chars().filter(|c| c.is_ascii_digit()).collect();
    let amount = digits
        .parse::<i64>()
        .ok()
        .filter(|&v| v <= MAX_EXACT_AMOUNT)
        .unwrap_or(0);
    (amount, direction)
}

// JSON consumers use IEEE-754 doubles. Do not round one integer receipt into another.
pub(crate) const MAX_EXACT_AMOUNT: i64 = (1_i64 << 53) - 1;

pub(crate) fn explicit_zero_balance(raw: &str) -> bool {
    static ZERO: OnceLock<Regex> = OnceLock::new();
    ZERO.get_or_init(|| {
        Regex::new(r"(?i)^(?:VND|VN[đĐ]|[đĐ₫d])?\s*[+-]?\s*0+(?:[.,]0{3})*(?:[.,]0{1,2})?\s*(?:VND|VN[đĐ]|[đĐ₫d])?\.?$").unwrap()
    })
    .is_match(raw.trim())
}

pub(super) fn parse_vnd_balance(raw: Option<&str>) -> Option<i64> {
    let value = raw?;
    let (amount, _) = parse_numeric_vnd(Some(value));
    (amount > 0 || explicit_zero_balance(value)).then_some(amount)
}

fn local_clock(
    year: &str, month: &str, day: &str, hour: &str, minute: &str, second: &str,
) -> Option<chrono::NaiveDateTime> {
    let yyyy = year.parse::<i32>().ok()? + if year.len() == 2 { 2000 } else { 0 };
    chrono::NaiveDate::from_ymd_opt(yyyy, month.parse().ok()?, day.parse().ok()?)?
        .and_hms_opt(hour.parse().ok()?, minute.parse().ok()?, second.parse().ok()?)
}

fn vietnam_iso(clock: chrono::NaiveDateTime) -> String {
    clock.format("%Y-%m-%dT%H:%M:%S%.f+07:00").to_string()
}

pub(super) fn local_time_iso(
    year: &str, month: &str, day: &str, hour: &str, minute: &str, second: &str,
) -> Option<String> {
    local_clock(year, month, day, hour, minute, second).map(vietnam_iso)
}

pub(super) fn compact_acb_time(text: &str, allow_month_first: bool) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let c = RE
        .get_or_init(|| Regex::new(r"\b(\d{2})(\d{2})(\d{2})-(\d{2}):(\d{2}):(\d{2})\b").unwrap())
        .captures(text)?;
    let (day, month) = if allow_month_first && &c[2] > "12" && &c[1] <= "12" {
        (&c[2], &c[1])
    } else {
        (&c[1], &c[2])
    };
    local_time_iso(&c[3], month, day, &c[4], &c[5], &c[6])
}

pub fn parse_vn_date_time_to_iso(val: Option<&str>) -> Option<String> {
    parse_transaction_time(val?, false)
}

pub(crate) fn parse_rule_date_time_to_iso(val: Option<&str>) -> Option<String> {
    parse_transaction_time(val?, true)
}

fn parse_transaction_time(val: &str, rule: bool) -> Option<String> {
    static YMD_RE: OnceLock<Regex> = OnceLock::new();
    static DMY_RE: OnceLock<Regex> = OnceLock::new();
    static HMDMY_RE: OnceLock<Regex> = OnceLock::new();

    // Bank clocks without an offset are local; an ISO offset describes an instant.
    let ymd_re = YMD_RE.get_or_init(|| {
        Regex::new(r"(?i)(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z\b|[+-]\d{2}:?\d{2})?").unwrap()
    });
    for caps in ymd_re.captures_iter(val) {
        let m = caps.get(0)?;
        if prev_byte_at(val, m.start()).is_some_and(|b| b.is_ascii_digit()) {
            continue;
        }
        if matches!(&val.as_bytes()[m.end()..],
            [b'0'..=b'9', ..] | [b'.' | b':' | b'+' | b'-', b'0'..=b'9', ..])
        {
            return None;
        }
        let ss = caps.get(6).map_or("00", |g| g.as_str());
        let mut wall = local_clock(&caps[1], &caps[2], &caps[3], &caps[4], &caps[5], ss)?;
        if let Some(fraction) = caps.get(7) {
            let ms = fraction.as_str().bytes().zip([100, 10, 1])
                .map(|(d, unit)| i64::from(d - b'0') * unit)
                .sum();
            wall = wall.checked_add_signed(chrono::TimeDelta::milliseconds(ms))?;
        }
        if let Some(zone) = caps.get(8) {
            let zone = zone.as_str();
            let offset = if zone.eq_ignore_ascii_case("Z") {
                0
            } else {
                let hours: i64 = zone[1..3].parse().ok()?;
                let minutes: i64 = zone[zone.len() - 2..].parse().ok()?;
                if hours > 23 || minutes > 59 {
                    return None;
                }
                let sign = if zone.starts_with('-') { -1 } else { 1 };
                sign * (hours * 60 + minutes)
            };
            wall = wall.checked_add_signed(chrono::TimeDelta::minutes(7 * 60 - offset))?;
        }
        return Some(vietnam_iso(wall));
    }

    let dmy_re = DMY_RE.get_or_init(|| {
        Regex::new(r"(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})[,;\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?")
            .unwrap()
    });
    for caps in dmy_re.captures_iter(val) {
        let m = caps.get(0)?;
        if prev_byte_at(val, m.start()).is_some_and(|b| b.is_ascii_digit()) {
            continue;
        }
        if matches!(&val.as_bytes()[m.end()..], [b'0'..=b'9', ..] | [b':', b'0'..=b'9', ..]) {
            return None;
        }
        let ss = caps.get(6).map_or("00", |g| g.as_str());
        return local_time_iso(&caps[3], &caps[2], &caps[1], &caps[4], &caps[5], ss);
    }

    let hmdmy_re = HMDMY_RE.get_or_init(|| {
        Regex::new(r"(\d{1,2}):(\d{2})(?::(\d{2}))?[,\s;]+(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})")
            .unwrap()
    });
    for caps in hmdmy_re.captures_iter(val) {
        let m = caps.get(0)?;
        if prev_byte_at(val, m.start()).is_some_and(|b| b.is_ascii_digit())
            || next_byte_at(val, m.end()).is_some_and(|b| b.is_ascii_digit())
        {
            continue;
        }
        let ss = caps.get(3).map_or("00", |g| g.as_str());
        return local_time_iso(&caps[6], &caps[5], &caps[4], &caps[1], &caps[2], ss);
    }

    if rule {
        return compact_acb_time(val, false);
    }

    // Date-only card notices use midnight in Vietnam. Ignore dates in transfer notes.
    static NOTE_RE: OnceLock<Regex> = OnceLock::new();
    static DATE_ONLY_RE: OnceLock<Regex> = OnceLock::new();
    let header = NOTE_RE
        .get_or_init(|| Regex::new(r"(?i)(?:\bND|N[oộ]i dung|M[oô] t[aả])\s*:").unwrap())
        .split(val)
        .next()?;
    let caps = DATE_ONLY_RE
        .get_or_init(|| Regex::new(r"\b([0-9]{1,2})[/-]([0-9]{1,2})[/-](20[0-9]{2})\b").unwrap())
        .captures(header)?;
    let date = chrono::NaiveDate::from_ymd_opt(
        caps[3].parse().ok()?,
        caps[2].parse().ok()?,
        caps[1].parse().ok()?,
    )?;
    Some(format!("{date}T00:00:00+07:00"))
}

fn replace_agribank_prefix(input: &str, replacement: &str) -> String {
    static AGRI_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static AGRI_COLON_RE: OnceLock<Regex> = OnceLock::new();
    let prefix_re = AGRI_PREFIX_RE
        .get_or_init(|| Regex::new(r"(?i)Agribank\s+th[oô]ng\s+b[aá]o\s*").unwrap());
    let colon_re = AGRI_COLON_RE.get_or_init(|| Regex::new(r"(?i)^Agribank\s*:").unwrap());

    let mut out = String::with_capacity(input.len());
    let mut last = 0;
    for m in prefix_re.find_iter(input) {
        if colon_re.is_match(&input[m.end()..]) {
            out.push_str(&input[last..m.start()]);
            out.push_str(replacement);
            last = m.end();
        }
    }
    out.push_str(&input[last..]);
    out
}

pub fn split_notification_batch(raw: &str) -> Vec<String> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let nfc = to_nfc(Some(raw));
    let pre_cleaned = replace_agribank_prefix(&nfc, "\n");

    static MARKER_RE: OnceLock<Regex> = OnceLock::new();
    let marker_re = MARKER_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:Agribank\s*:\s*\d{1,2}:\d{2}|(?:\(TPBank\)|TPBank)\s*:\s*\d{1,2}[/-]\d{1,2}|Th[oô]ng\s+b[aá]o\s+VCB\s+S[oố]\s+d[uư]\s+TK|Th[oô]ng\s+b[aá]o\s+bi[eế]n\s+đ[oộ]ng\s+s[oố]\s+d[uư]\s+S[oố]\s+d[uư]\s+t[aà]i\s+kho[aả]n|Tin\s+bi[eế]n\s+đ[oộ]ng\s+s[oố]\s+d[uư]\s+Th[oờ]i\s+gian\s*:|(?:Vietcombank|VCB|MBBank|Techcombank|TCB|BIDV|ACB|VPBank|VietinBank|Sacombank)\s*:\s*(?:S[oố]\s+d[uư]|So\s+du|SD\s+TK|TK|STK|T[aà]i\s+kho[aả]n|\d{1,2}[/-]\d{1,2}|\d{1,2}:\d{2}|[+-]))",
        )
        .unwrap()
    });

    let mut parts = Vec::new();
    let mut prev = 0usize;
    for m in marker_re.find_iter(&pre_cleaned) {
        if m.start() > prev {
            let seg = pre_cleaned[prev..m.start()].trim();
            if !seg.is_empty() {
                parts.push(seg.to_string());
            }
            prev = m.start();
        }
    }
    if prev < pre_cleaned.len() {
        let seg = pre_cleaned[prev..].trim();
        if !seg.is_empty() {
            parts.push(seg.to_string());
        }
    }

    if parts.is_empty() {
        vec![nfc.trim().to_string()]
    } else {
        parts
    }
}

fn insert_newline_before_lookahead(
    input: &str,
    prefix_re: &Regex,
    lookahead_re: &Regex,
    keep_prefix: bool,
) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    let mut last = 0;
    for m in prefix_re.find_iter(input) {
        if lookahead_re.is_match(&input[m.end()..]) {
            out.push_str(&input[last..m.start()]);
            if keep_prefix {
                out.push_str(m.as_str());
            }
            out.push('\n');
            last = m.end();
        }
    }
    out.push_str(&input[last..]);
    out
}

pub fn normalize_push_notification_text(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let s = replace_agribank_prefix(&to_nfc(Some(text)), "");

    static RE1_PRE: OnceLock<Regex> = OnceLock::new();
    static RE1_LA: OnceLock<Regex> = OnceLock::new();
    let s = insert_newline_before_lookahead(
        &s,
        RE1_PRE.get_or_init(|| Regex::new(r"\d{1,2}:\d{2}(?::\d{2})?").unwrap()),
        RE1_LA.get_or_init(|| Regex::new(r"(?i)^(?:TK|STK)\s*:").unwrap()),
        true,
    );

    static RE2_PRE: OnceLock<Regex> = OnceLock::new();
    static RE2_LA: OnceLock<Regex> = OnceLock::new();
    let s = insert_newline_before_lookahead(
        &s,
        RE2_PRE.get_or_init(|| Regex::new(r"[xX*0-9]{6,20}").unwrap()),
        RE2_LA.get_or_init(|| Regex::new(r"^(?:PS|GD|SD)\s*:").unwrap()),
        true,
    );

    static RE3_PRE: OnceLock<Regex> = OnceLock::new();
    static RE3_LA: OnceLock<Regex> = OnceLock::new();
    let s = insert_newline_before_lookahead(
        &s,
        RE3_PRE.get_or_init(|| Regex::new(r"(?:VND|vnd|đ|Đ|₫)").unwrap()),
        RE3_LA.get_or_init(|| {
            Regex::new(
                r"^(?:SD(?:\s+KHA\s+DUNG|\s+KH[AẢ]\s+D[UỤ]NG)?|ND|N[oộ]i\s+dung|SO\s+GD|S[oố]\s+GD|M[aã]\s+GD|Ref)\s*:",
            )
            .unwrap()
        }),
        true,
    );

    static RE4_PRE: OnceLock<Regex> = OnceLock::new();
    static RE4_LA: OnceLock<Regex> = OnceLock::new();
    let s = {
        let pre = RE4_PRE.get_or_init(|| Regex::new(r"(?i)(VND|vnd|đ|Đ|₫)\.\s*").unwrap());
        let la = RE4_LA.get_or_init(|| Regex::new(r"(?i)^Ref\b").unwrap());
        let mut out = String::with_capacity(s.len() + 8);
        let mut last = 0;
        for caps in pre.captures_iter(&s) {
            let m = caps.get(0).unwrap();
            if la.is_match(&s[m.end()..]) {
                out.push_str(&s[last..m.start()]);
                out.push_str(&caps[1]);
                out.push('\n');
                last = m.end();
            }
        }
        out.push_str(&s[last..]);
        out
    };

    static RE5_FULL: OnceLock<Regex> = OnceLock::new();
    let s = {
        let re5 = RE5_FULL
            .get_or_init(|| Regex::new(r"(?i)\s*((?:SO\s+GD|S[oố]\s+GD|M[aã]\s+GD)\s*:)").unwrap());
        re5.replace_all(&s, "\n$1").into_owned()
    };

    static RE6_PRE: OnceLock<Regex> = OnceLock::new();
    static RE6_LA: OnceLock<Regex> = OnceLock::new();
    insert_newline_before_lookahead(
        &s,
        RE6_PRE.get_or_init(|| Regex::new(r"\.\s*").unwrap()),
        RE6_LA.get_or_init(|| {
            Regex::new(
                r"(?i)^(?:S[oố]\s+d[uư](?:\s+cu[oố]i|\s+m[oớ]i|\s+hi[eệ]n\s+t[aạ]i)?|So\s+du(?:\s+cuoi|\s+moi|\s+hien\s+tai)?)(?:\s*:|\s+l[aà]\b|\s+c[uủ]a\s+t[aà]i\s+kho[aả]n\b|\s+[0-9])",
            )
            .unwrap()
        }),
        false,
    )
}

pub fn strip_interbank_wrapper_noise(raw: &str) -> String {
    let mut s = strip_noise_for_bank_parsing(&to_nfc(Some(raw)));

    static MBVCB_WRAP_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(caps) = MBVCB_WRAP_RE
        .get_or_init(|| {
            Regex::new(r"(?i)\bMBVCB\.\d+\.[A-Za-z0-9]+\.([^.\n\r]+)(?:\.CT\s+tu\b.*)?").unwrap()
        })
        .captures(&s)
    {
        let inner = caps[1].trim();
        if !inner.is_empty() {
            s = inner.to_string();
        }
    }

    static VCB_REF_RE: OnceLock<Regex> = OnceLock::new();
    static VCB_ENV_RE: OnceLock<Regex> = OnceLock::new();
    let s = VCB_REF_RE
        .get_or_init(|| Regex::new(r"(?i)\bRef[:\s]+[A-Za-z0-9_-]{4,36}\.").unwrap())
        .replace_all(&s, " ")
        .into_owned();

    let vcb_env_re = VCB_ENV_RE.get_or_init(|| {
        Regex::new(r"(?m)\.(?:20\d{6})\.(?:\d{6})\.[A-Za-z0-9_-]{3,28}\.[^.\n\r]{2,60}(?:\.\d{6})?\r?$")
            .unwrap()
    });
    let s_env = vcb_env_re.replace_all(&s, " ").into_owned();

    static GD_RE: OnceLock<Regex> = OnceLock::new();
    static TS_RE: OnceLock<Regex> = OnceLock::new();
    static FT_RE: OnceLock<Regex> = OnceLock::new();
    static ZP_RE: OnceLock<Regex> = OnceLock::new();
    static O5_RE: OnceLock<Regex> = OnceLock::new();
    static BFTVG_RE: OnceLock<Regex> = OnceLock::new();
    static IBFT_RE: OnceLock<Regex> = OnceLock::new();
    static QR_RE: OnceLock<Regex> = OnceLock::new();
    static CT_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let a = GD_RE
        .get_or_init(|| Regex::new(r"(?i)\bGD\s+[0-9A-Za-z]{8,30}\b").unwrap())
        .replace_all(&s_env, " ");
    let b = TS_RE
        .get_or_init(|| Regex::new(r"\b\d{6}-\d{2}:\d{2}:\d{2}\b").unwrap())
        .replace_all(&a, " ");
    let c = FT_RE
        .get_or_init(|| Regex::new(r"(?i)\bFT[0-9A-Za-z]{8,40}\b").unwrap())
        .replace_all(&b, " ");
    let d = ZP_RE
        .get_or_init(|| Regex::new(r"(?i)\bZP\d{8,30}\b").unwrap())
        .replace_all(&c, " ");
    let e = O5_RE
        .get_or_init(|| Regex::new(r"(?i)\bO5[0-9A-Za-z]{6,30}\b").unwrap())
        .replace_all(&d, " ");
    let f = BFTVG_RE
        .get_or_init(|| Regex::new(r"(?i)\b\d{4}[0-9A-Za-z]*BFTVG[0-9A-Za-z]+\b").unwrap())
        .replace_all(&e, " ");
    let g = IBFT_RE
        .get_or_init(|| Regex::new(r"(?i)\b(?:IBFT|MBVCB)\b").unwrap())
        .replace_all(&f, " ");
    let h = QR_RE
        .get_or_init(|| Regex::new(r"(?i)^\s*QR\s*[-:]\s*").unwrap())
        .replace_all(&g, " ");
    let i = CT_RE
        .get_or_init(|| Regex::new(r"(?i)\bCT\s+tu\s+\d+.*$").unwrap())
        .replace_all(&h, " ");
    WS_RE
        .get_or_init(|| Regex::new(r"\s+").unwrap())
        .replace_all(&i, " ")
        .trim()
        .to_string()
}

fn escape_regex_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for ch in raw.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

pub fn extract_order_id(
    text: Option<&str>,
    custom_prefixes: &[String],
    parser_hint: Option<&str>,
) -> Option<String> {
    static PURE_DIGITS_RE: OnceLock<Regex> = OnceLock::new();
    let pure_digits = PURE_DIGITS_RE.get_or_init(|| Regex::new(r"^\d{5,30}$").unwrap());

    static SKIP_BANK_TOKENS_RE: OnceLock<Regex> = OnceLock::new();
    let skip_re = SKIP_BANK_TOKENS_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:VND|VNĐ|USD|EUR|JPY|GBP|SGD|AUD|CAD|CHF|CNY|KRW|THB|ACB|VCB|TCB|TPB|VPB|BIDV|TIMO|CAKE|MBB|CTG|STB|VIB|MSB|HDB|HSBC)[0-9]*$")
            .unwrap()
    });
    if let Some(hint) = parser_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_bank_ref(hint) && !skip_re.is_match(hint) && !pure_digits.is_match(hint) {
            return Some(hint.to_string());
        }
    }
    let text = text?;
    if text.is_empty() {
        return None;
    }

    let raw_clean = normalize_push_notification_text(&strip_noise_for_bank_parsing(text));
    static ND_RE: OnceLock<Regex> = OnceLock::new();
    let nd_re = ND_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:(?:\bND\b|\bNoiDung\b|ma don|don hang|m[oô]\s*t[aả]|description|l[oờ]i\s*nh[aắ]n|loi\s*nhan|n[oộ]i dung(?: giao d[iị]ch)?|noi dung(?: giao dich)?)[:\s\t-]+|(?:\.\s*|(?:[0-9]|VND|vnd|đ|Đ|₫)\s+)GD\s*:\s*)([^\n\r|]+)",
        )
        .unwrap()
    });
    let candidate_source = nd_re
        .captures(&raw_clean)
        .map(|c| c[1].trim().to_string())
        .unwrap_or(raw_clean);
    let cleaned = strip_interbank_wrapper_noise(&candidate_source);
    if cleaned.is_empty() {
        return None;
    }

    // 1. User-configured custom prefixes first
    for raw_prefix in custom_prefixes {
        let p: String = raw_prefix.trim().chars().take(24).collect();
        if p.is_empty() {
            continue;
        }
        let escaped = escape_regex_literal(&p);
        let pattern = format!(r"(?i)\b({escaped}[-_]?[0-9A-Za-z_-]{{2,32}})\b");
        if let Ok(re) = Regex::new(&pattern) {
            if let Some(caps) = re.captures(&cleaned) {
                let val = &caps[1];
                if val.bytes().any(|b| b.is_ascii_digit()) && !is_bank_ref(val) {
                    return Some(val.to_uppercase());
                }
            }
        }
    }

    // 2. Built-in common VN merchant prefixes
    static BUILTIN_RE: OnceLock<Regex> = OnceLock::new();
    let builtin_re = BUILTIN_RE.get_or_init(|| {
        Regex::new(r"(?i)\b((?:TT|ORDER|BILL|INV|HD|DH|ORD|PAY|AUTO)[-_]?[0-9A-Za-z_-]{3,36})\b")
            .unwrap()
    });
    if let Some(caps) = builtin_re.captures(&cleaned) {
        let val = &caps[1];
        if val.bytes().any(|b| b.is_ascii_digit()) && !is_bank_ref(val) {
            let no_ws: String = val.chars().filter(|c| !c.is_whitespace()).collect();
            return Some(no_ws.to_uppercase());
        }
    }

    // 3. Alphanumeric merchant order token starting with 2-8 letters and containing digits
    static GENERIC_TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    let tok_re = GENERIC_TOKEN_RE
        .get_or_init(|| Regex::new(r"\b([A-Za-z]{2,8}[-_]?(?:[0-9]{2,12}|[0-9][A-Za-z0-9]{2,20}))\b").unwrap());
    for caps in tok_re.captures_iter(&cleaned) {
        let candidate = &caps[1];
        let ends_with_3d = candidate.len() >= 3 && candidate[candidate.len() - 3..].eq_ignore_ascii_case("-3d");
        if !is_bank_ref(candidate) && !skip_re.is_match(candidate) && !ends_with_3d {
            return Some(candidate.to_uppercase());
        }
    }

    None
}

fn slice_chars_before(s: &str, byte_idx: usize, max_chars: usize) -> &str {
    let prefix = &s[..byte_idx];
    let mut start = 0;
    let count = prefix.chars().count();
    if count > max_chars {
        for (i, (pos, _)) in prefix.char_indices().enumerate() {
            if i == count - max_chars {
                start = pos;
                break;
            }
        }
    }
    &prefix[start..]
}

fn slice_chars_after(s: &str, byte_idx: usize, max_chars: usize) -> &str {
    let suffix = &s[byte_idx..];
    match suffix.char_indices().nth(max_chars) {
        Some((end, _)) => &suffix[..end],
        None => suffix,
    }
}

pub fn extract_unsigned_vnd_amount(clean: &str) -> Option<String> {
    static UNSIGNED_VND_RE: OnceLock<Regex> = OnceLock::new();
    static CAP_OR_MIN_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static PERIODIC_RATE_SUFFIX_RE: OnceLock<Regex> = OnceLock::new();

    let vnd_re = UNSIGNED_VND_RE.get_or_init(|| {
        Regex::new(r"(?i)([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?)\s*(?:VND|vnd|đ|Đ|₫)")
            .unwrap()
    });
    let cap_re = CAP_OR_MIN_PREFIX_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:toi\s+da|len\s+den|len\s+toi|(?:hoa\s+)?don\s+tu|chi\s+tu|gia\s+tu|han\s+muc(?:\s+len\s+den)?)\s*[:-]?\s*$",
        )
        .unwrap()
    });
    let rate_re = PERIODIC_RATE_SUFFIX_RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*/\s*(?:thang|tuan|ngay|nam|ky|luot|hoa\s+don|don|nguoi|the)\b")
            .unwrap()
    });

    for caps in vnd_re.captures_iter(clean) {
        let m = caps.get(0).unwrap();
        if is_order_boundary_byte(prev_byte_at(clean, m.start()))
            || is_order_boundary_byte(next_byte_at(clean, m.end()))
        {
            continue;
        }
        let prefix = fold_vietnamese(slice_chars_before(clean, m.start(), 32));
        let suffix = fold_vietnamese(slice_chars_after(clean, m.end(), 24));
        if cap_re.is_match(&prefix) || rate_re.is_match(&suffix) {
            continue;
        }
        return Some(caps[1].to_string());
    }
    None
}

pub fn is_explicit_non_transaction_notice(subject: &str, text: &str) -> bool {
    let clean = normalize_push_notification_text(&strip_noise_for_bank_parsing(
        &decode_html_entities(text),
    ));
    let folded_clean = fold_vietnamese(&clean);
    static NOTICE_SPLIT_RE: OnceLock<Regex> = OnceLock::new();
    let split_re = NOTICE_SPLIT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:\|nd|\bnd|noi\s+dung(?:\s+giao\s+dich)?|loi\s+nhan|mo\s+ta)\s*:",
        )
        .unwrap()
    });
    let folded_notice_probe = split_re
        .split(&folded_clean)
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&folded_clean);
    let folded_header_and_notice = format!("{} {}", fold_vietnamese(subject), folded_notice_probe);

    static NON_TX_RE: OnceLock<Regex> = OnceLock::new();
    static STRONG_BAL_RE: OnceLock<Regex> = OnceLock::new();

    let non_tx_re = NON_TX_RE.get_or_init(|| {
        Regex::new(
            r"(?i)uu dai|khuyen mai|mo the|hoan tien len den|khong phai giao dich|flash\s+sale|san\s+ve|than\s+so\s+hoc|mo\s+khoa\s+van\s+menh|(?:duoc\s+)?hoan(?:\s+tien)?\s+\d{1,3}\s*%|(?:hoan(?:\s+tien)?|giam(?:\s+gia)?|thuong|tang|nhan)\s+(?:toi\s+da|len\s+den|toi|den)\b|(?:-\s*)?\b(?:toi\s+da|len\s+den|giam\s+den)\s+[0-9]{1,3}(?:[.,][0-9]{3})*\s*(?:dong|d|vnd)\b|[0-9]{1,3}(?:[.,][0-9]{3})+\s*(?:dong|d|vnd)\s*\/\s*(?:thang|tuan|ngay|nam|ky|luot|hoa\s+don|don)\b|\b(?:kham\s+pha|dang\s+ky|tham\s+gia|mo|san|trai\s+nghiem|xem|chuyen\s+khoan)\s+ngay\b|\b(?:xem\s+)?chi\s+tiet\s+tai\b|\b(?:xai|chi\s+tieu|dung|quet)\s+the\b[^.\n]{0,80}\b(?:de\s+duoc\s+hoan|nhan\s+hoan|moi\s+ngay)\b|\bcho\s+(?:hoa\s+don|don(?:\s+hang)?)\s+tu\s+[0-9]{1,3}(?:[.,][0-9]{3})*\s*(?:dong|d|vnd)\b|tang ban|nhan ngay|giam ngay|nhan qua (?:khi|ngay|tu)|vao app (?:de|nhan)|starpoint|tich diem|doi qua|\bvoucher\b|the qua|ma giam gia|co hoi trung|han muc vay|vay nhanh|mo vi tra sau|nang\s+cap\s+he\s+thong|bao\s+tri(?:\s+he\s+thong)?|gian\s+doan\s+giao\s+dich|(?:giao dich|thanh toan).*dang cho (?:xu ly|xac nhan|xac thuc)|ma otp|\botp(?: (?:cua|cho)|[: ]+\d{4,8}\b)|ma xac thuc|bi tu choi|khong thanh cong|bi huy|that bai|\b(?:declined|unsuccessful)\b|den (?:ky|han) thanh toan|(?:sap|qua) (?:den )?han(?: thanh toan)?|han thanh toan|chua thanh toan|(?:cham|nhan|bam|click) de thanh toan|thanh toan ngay|dong tien ngay|vui long thanh toan|hay thanh toan|nhac (?:nho )?(?:thanh toan|dong tien|tra no|lich thanh toan|ban tra)|(?:yeu cau|de nghi) (?:chuyen tien|thanh toan)|thong bao (?:hoa don|cuoc|tien (?:dien|nuoc|mang|internet))|hoa don\b[^.\n]{0,80}\b(?:thang nay|ky nay|da co|can thanh toan|phai thanh toan|cua ban la)|so tien (?:can|phai) thanh toan|ky sao ke|sao ke the|du no (?:cuoi ky|toi thieu|the)|thanh toan toi thieu|(?:giao dich|thanh toan|chuyen tien|chuyen khoan) (?:that bai|khong thanh cong|bi huy|bi tu choi)|khong du so du|so du khong du",
        )
        .unwrap()
    });
    let strong_bal_re = STRONG_BAL_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:sd tk|\bsd(?:\s+kha\s+dung)?\s*:\s*[0-9]|so du (?:tk|moi|cuoi|hien tai|sau giao dich|kha dung)|giao dich moi nhat|\bgd\s*:\s*[+-]|\bps\s*:\s*[+-]|[+-]\s*[0-9]{1,3}(?:[.,][0-9]{3})+\s*(?:vnd|d)\b|(?:(?:vua|da) nhan(?: duoc)?|nhan tien thanh cong|nap tien thanh cong|chuyen tien thanh cong|thanh toan thanh cong|giao dich[^\n.]{0,40}thanh cong)\s*:?\s*[+-]?\s*[0-9])",
        )
        .unwrap()
    });

    non_tx_re.is_match(&folded_header_and_notice) && !strong_bal_re.is_match(&folded_clean)
}

pub fn extract_forward_confirmation(
    sender: &str,
    subject: Option<&str>,
    text: &str,
) -> ForwardConfirmationResult {
    static ANGLE_RE: OnceLock<Regex> = OnceLock::new();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static CODE_TEXT_RE: OnceLock<Regex> = OnceLock::new();
    static CODE_SUBJ_RE: OnceLock<Regex> = OnceLock::new();
    static REQ_TEXT_RE: OnceLock<Regex> = OnceLock::new();
    static REQ_SUBJ_RE: OnceLock<Regex> = OnceLock::new();

    let angle_re = ANGLE_RE.get_or_init(|| Regex::new(r"<([^>]+)>").unwrap());
    let email_re = EMAIL_RE
        .get_or_init(|| Regex::new(r"([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})").unwrap());

    let clean_sender = angle_re
        .captures(sender)
        .or_else(|| email_re.captures(sender))
        .map(|c| c[1].trim().to_lowercase())
        .unwrap_or_else(|| sender.trim().to_lowercase());

    let is_google_sender = clean_sender == "forwarding-noreply@google.com"
        || clean_sender == "noreply@google.com"
        || clean_sender.ends_with(".google.com")
        || clean_sender.ends_with("@google.com");

    let subj_str = subject.unwrap_or("");
    let combined = format!("{clean_sender} {subj_str} {text}").to_lowercase();
    let has_confirm_signal = combined.contains("forwarding-noreply@google.com")
        || combined.contains("xác nhận chuyển tiếp")
        || combined.contains("gmail forwarding confirmation")
        || combined.contains("mail.google.com/mail/vf-")
        || combined.contains("mail-settings.google.com/mail/vf-");

    if !is_google_sender || !has_confirm_signal {
        return ForwardConfirmationResult {
            is_confirmation: false,
            requested_by: None,
            confirmation_code: None,
            confirmation_link: None,
        };
    }

    let confirmation_link = LINK_RE
        .get_or_init(|| {
            Regex::new(r"(?i)(https://mail(?:-settings)?\.google\.com/mail/vf-[A-Za-z0-9_%+-]+)")
                .unwrap()
        })
        .captures(text)
        .map(|c| c[1].to_string());

    let confirmation_code = CODE_TEXT_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:mã xác nhận|confirmation code|mã xác minh|verification code)[\s:]+([a-zA-Z0-9]{4,16})",
            )
            .unwrap()
        })
        .captures(text)
        .or_else(|| {
            CODE_SUBJ_RE
                .get_or_init(|| Regex::new(r"#([0-9]{3,12})").unwrap())
                .captures(subj_str)
        })
        .map(|c| c[1].to_string());

    let requested_by = REQ_TEXT_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s+(?:đã yêu cầu|has requested)",
            )
            .unwrap()
        })
        .captures(text)
        .or_else(|| {
            REQ_SUBJ_RE
                .get_or_init(|| {
                    Regex::new(
                        r"(?i)(?:từ|from)\s+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})",
                    )
                    .unwrap()
                })
                .captures(subj_str)
        })
        .map(|c| c[1].to_lowercase());

    ForwardConfirmationResult {
        is_confirmation: true,
        requested_by,
        confirmation_code,
        confirmation_link,
    }
}

pub fn default_custom_prefixes() -> Vec<String> {
    vec!["DH".to_string(), "ORD".to_string(), "PAY".to_string()]
}

#[allow(dead_code)]
fn _keep_hashmap_import(_: HashMap<String, String>) {}
