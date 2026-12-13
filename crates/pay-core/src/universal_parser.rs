use crate::banks::find_bank;
use crate::parser::filters::{extract_order_id, html_to_clean_text, to_nfc};
use crate::parser::parse_bank_email;
use crate::types::{
    BuilderFieldExtractor, MatchedRuleSummary, ParsedTransactionResult, TransactionDirection,
    UniversalDirection, UniversalDirectionMode, UniversalFieldName, UniversalParsedTransaction,
    UniversalParserConfig, UniversalParserEngineResult, UniversalParserRule,
    UniversalParserRuleVersion, UniversalParserSample, UniversalRuleMode, UniversalRuleTrace,
    UniversalValidationResult,
};
use regex_lite::{Regex, RegexBuilder};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

pub const UNIVERSAL_PARSER_SCHEMA_VERSION: i64 = 1;
pub const MAX_PARSER_PATTERN_CHARS: usize = 1024;
pub const MAX_PARSER_INPUT_CHARS: usize = 4096;
pub const MAX_STORED_RAW_MESSAGE_CHARS: usize = 8192;
pub const MAX_PARSER_WALL_MS: f64 = 25.0;
pub const MAX_PREVIOUS_RULE_VERSIONS: usize = 5;

#[derive(Debug, Clone)]
pub struct AdaptedSourceEnvelope {
    pub source: String,
    pub sender: String,
    pub subject: String,
    pub raw_message: String,
    pub normalized_text: String,
    pub stripped_ios_noise: bool,
    pub html: String,
    pub external_event_id: String,
    pub occurred_at_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafeRegexCheckResult {
    pub safe: bool,
    pub normalized_pattern: String,
    pub error: Option<String>,
}

pub fn sanitize_owner_id(raw: Option<&str>) -> String {
    let clean: String = raw
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '@' | '-'))
        .take(64)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

fn is_generic_ios_device_title(raw: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:i\s*phone|ios(?:\s+shortcut)?|ph[ií]m\s+t[aắ]t|shortcuts?)$").unwrap()
    })
    .is_match(raw.trim())
}

pub fn strip_ios_notification_artifacts(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2069}'
            | '\u{FEFF}' => {}
            '\u{00A0}' | '\u{202F}' => out.push(' '),
            '\u{2018}' | '\u{2019}' => out.push('\''),
            '\u{201C}' | '\u{201D}' => out.push('"'),
            _ => out.push(ch),
        }
    }
    // Normalize Unicode en-dash / em-dash used around numbers (e.g., "— 50,000" -> "- 50,000")
    static DASH_RE: OnceLock<Regex> = OnceLock::new();
    let dash_re = DASH_RE.get_or_init(|| Regex::new(r"(\d|\s)[\u{2013}\u{2014}](\s*\d)").unwrap());
    dash_re.replace_all(&out, "$1-$2").into_owned()
}

pub fn sanitize_source_name(raw: Option<&str>) -> String {
    let raw_s = raw.unwrap_or("").trim().to_ascii_lowercase();
    let mut mapped = String::with_capacity(raw_s.len());
    let mut prev_ws = false;
    for ch in raw_s.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                mapped.push('_');
                prev_ws = true;
            }
        } else {
            prev_ws = false;
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                mapped.push(ch);
            }
        }
    }
    if mapped.is_empty() {
        return "webhook".to_string();
    }
    match mapped.as_str() {
        "iphone" | "ios" | "ios_shortcut" | "iphone_shortcut" | "shortcuts" => {
            "ios_shortcut".to_string()
        }
        "android" | "macrodroid" => "android_notification".to_string(),
        "mail" | "gmail" => "email".to_string(),
        "tg" => "telegram".to_string(),
        other => other.chars().take(40).collect(),
    }
}

pub fn sanitize_rule_source_pattern(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim().to_ascii_lowercase();
    if trimmed == "*" || trimmed == "all" {
        "*".to_string()
    } else {
        sanitize_source_name(raw)
    }
}

pub fn normalize_regex_named_groups(pattern: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\(\?P<([A-Za-z_][A-Za-z0-9_]*)>").unwrap())
        .replace_all(pattern, "(?<$1>")
        .into_owned()
}

pub fn validate_safe_regex(raw_pattern: &str) -> SafeRegexCheckResult {
    let pattern = raw_pattern.trim();
    if pattern.is_empty() {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some("Regex Pattern không được để trống".to_string()),
        };
    }
    if pattern.chars().count() > MAX_PARSER_PATTERN_CHARS {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some(format!(
                "Regex Pattern vượt quá giới hạn {MAX_PARSER_PATTERN_CHARS} ký tự"
            )),
        };
    }
    if pattern.contains('\0') {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some("Regex chứa ký tự NULL không hợp lệ".to_string()),
        };
    }

    static BACKREF_RE: OnceLock<Regex> = OnceLock::new();
    if BACKREF_RE
        .get_or_init(|| Regex::new(r"\\[1-9]|\\k<").unwrap())
        .is_match(pattern)
    {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some(
                "Không hỗ trợ backreference (\\1.. \\k<...>) để phòng chống ReDoS".to_string(),
            ),
        };
    }

    static LOOKAROUND_RE: OnceLock<Regex> = OnceLock::new();
    if LOOKAROUND_RE
        .get_or_init(|| Regex::new(r"\(\?(?:=|!|<=|<!)").unwrap())
        .is_match(pattern)
    {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some(
                "Không hỗ trợ lookaround (?= / (?! / (?<= / (?<!) để bảo đảm tương thích Rust & chống ReDoS".to_string(),
            ),
        };
    }

    let bytes = pattern.as_bytes();
    let mut frames: Vec<(bool, bool)> = vec![(false, false)];
    let mut in_class = false;
    let mut class_start = 0usize;
    let mut just_opened_group = false;
    let mut i = 0usize;
    let mut wildcard_runs = 0usize;
    let mut variable_quant_count = 0usize;
    let mut last_atom_broad = false;
    let mut last_atom_whitespace = false;
    let mut prev_atom_var_quant = false;
    let mut consecutive_var_quant_atoms = 0usize;

    let is_dual_complement_class = |inner: &str| -> bool {
        (inner.contains(r"\s") && inner.contains(r"\S"))
            || (inner.contains(r"\d") && inner.contains(r"\D"))
            || (inner.contains(r"\w") && inner.contains(r"\W"))
    };

    let begin_atom = |is_broad: bool,
                      is_ws: bool,
                      prev_vq: &mut bool,
                      consec_vq: &mut usize,
                      atom_broad: &mut bool,
                      atom_ws: &mut bool| {
        if !*prev_vq {
            *consec_vq = 0;
        }
        *prev_vq = false;
        *atom_broad = is_broad;
        *atom_ws = is_ws;
    };

    let record_variable_quant = |is_plus: bool,
                                 is_wide_range: bool,
                                 var_count: &mut usize,
                                 w_runs: &mut usize,
                                 atom_broad: &mut bool,
                                 atom_ws: &mut bool,
                                 prev_vq: &mut bool,
                                 consec_vq: &mut usize|
     -> Option<String> {
        *var_count += 1;
        if *var_count > 32 {
            return Some("Regex chứa quá nhiều quantifier biến thiên (tối đa 32)".to_string());
        }
        if *atom_broad && is_wide_range {
            *w_runs += 1;
            if *w_runs > 4 {
                return Some(
                    "Quá nhiều wildcard rộng (.*, .+, [^...]+, [\\s\\S]+) trong cùng một Regex (nguy cơ ReDoS)"
                        .to_string(),
                );
            }
        }
        if *atom_ws && is_plus {
            *consec_vq = 0;
            *prev_vq = false;
        } else {
            *consec_vq += 1;
            *prev_vq = true;
            if *consec_vq >= 3 {
                return Some(
                    "Phát hiện chuỗi 3+ quantifier biến thiên liên tiếp không có ký tự phân cách (nguy cơ ReDoS đa thức)"
                        .to_string(),
                );
            }
        }
        *atom_broad = false;
        *atom_ws = false;
        None
    };

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' {
            just_opened_group = false;
            if i + 1 >= bytes.len() {
                return SafeRegexCheckResult {
                    safe: false,
                    normalized_pattern: String::new(),
                    error: Some("Ký tự escape \\ ở cuối Regex không hợp lệ".to_string()),
                };
            }
            if !in_class {
                begin_atom(
                    false,
                    bytes[i + 1] == b's',
                    &mut prev_atom_var_quant,
                    &mut consecutive_var_quant_atoms,
                    &mut last_atom_broad,
                    &mut last_atom_whitespace,
                );
            }
            let step = pattern[i + 1..].chars().next().map_or(1, char::len_utf8);
            i += 1 + step;
            continue;
        }
        if in_class {
            if ch == b']' {
                let inner_class = &pattern[class_start + 1..i];
                let broad = inner_class.starts_with('^') || is_dual_complement_class(inner_class);
                in_class = false;
                last_atom_broad = broad;
                last_atom_whitespace = false;
            }
            let step = pattern[i..].chars().next().map_or(1, char::len_utf8);
            i += step;
            continue;
        }
        let was_open_group = just_opened_group;
        just_opened_group = false;
        if ch == b'[' {
            begin_atom(
                false,
                false,
                &mut prev_atom_var_quant,
                &mut consecutive_var_quant_atoms,
                &mut last_atom_broad,
                &mut last_atom_whitespace,
            );
            in_class = true;
            class_start = i;
            i += 1;
            continue;
        }
        if ch == b'(' {
            begin_atom(
                false,
                false,
                &mut prev_atom_var_quant,
                &mut consecutive_var_quant_atoms,
                &mut last_atom_broad,
                &mut last_atom_whitespace,
            );
            frames.push((false, false));
            just_opened_group = true;
            i += 1;
            continue;
        }
        if ch == b'|' {
            begin_atom(
                false,
                false,
                &mut prev_atom_var_quant,
                &mut consecutive_var_quant_atoms,
                &mut last_atom_broad,
                &mut last_atom_whitespace,
            );
            if let Some(last) = frames.last_mut() {
                last.1 = true;
            }
            i += 1;
            continue;
        }
        if ch == b'?' {
            if !was_open_group {
                if matches!(bytes.get(i + 1), Some(b'*' | b'+' | b'{')) {
                    return SafeRegexCheckResult {
                        safe: false,
                        normalized_pattern: String::new(),
                        error: Some("Phát hiện quantifier lặp liên tiếp không hợp lệ".to_string()),
                    };
                }
                if let Some(last) = frames.last_mut() {
                    last.0 = true;
                }
            }
            last_atom_broad = false;
            last_atom_whitespace = false;
            i += 1;
            continue;
        }
        if ch == b')' {
            if frames.len() <= 1 {
                return SafeRegexCheckResult {
                    safe: false,
                    normalized_pattern: String::new(),
                    error: Some("Dấu ngoặc đóng ) không khớp trong Regex".to_string()),
                };
            }
            begin_atom(
                false,
                false,
                &mut prev_atom_var_quant,
                &mut consecutive_var_quant_atoms,
                &mut last_atom_broad,
                &mut last_atom_whitespace,
            );
            let (group_had_quant, group_had_alt) = frames.pop().unwrap_or((false, false));
            if let Some(last) = frames.last_mut() {
                if group_had_quant {
                    last.0 = true;
                }
                if group_had_alt {
                    last.1 = true;
                }
            }
            if matches!(bytes.get(i + 1), Some(b'*' | b'+' | b'{')) {
                if group_had_quant || group_had_alt {
                    return SafeRegexCheckResult {
                        safe: false,
                        normalized_pattern: String::new(),
                        error: Some(
                            "Phát hiện nhóm lặp chứa quantifier hoặc nhánh | dễ gây ReDoS, ví dụ (a?)+ hoặc (a|aa)+"
                                .to_string(),
                        ),
                    };
                }
                if let Some(last) = frames.last_mut() {
                    last.0 = true;
                }
            } else if matches!(bytes.get(i + 1), Some(b'?')) {
                if let Some(last) = frames.last_mut() {
                    last.0 = true;
                }
            }
            i += 1;
            continue;
        }
        if ch == b'*' || ch == b'+' {
            if matches!(bytes.get(i + 1), Some(b'*' | b'+' | b'{')) {
                return SafeRegexCheckResult {
                    safe: false,
                    normalized_pattern: String::new(),
                    error: Some("Phát hiện quantifier lặp liên tiếp không hợp lệ".to_string()),
                };
            }
            if let Some(err) = record_variable_quant(
                ch == b'+',
                true,
                &mut variable_quant_count,
                &mut wildcard_runs,
                &mut last_atom_broad,
                &mut last_atom_whitespace,
                &mut prev_atom_var_quant,
                &mut consecutive_var_quant_atoms,
            ) {
                return SafeRegexCheckResult {
                    safe: false,
                    normalized_pattern: String::new(),
                    error: Some(err),
                };
            }
            if let Some(last) = frames.last_mut() {
                last.0 = true;
            }
            i += 1;
            continue;
        }
        if ch == b'{' {
            if let Some(rel_close) = pattern[i + 1..].find('}') {
                let inner = &pattern[i + 1..i + 1 + rel_close];
                let valid_brace = !inner.is_empty()
                    && inner.bytes().all(|b| b.is_ascii_digit() || b == b',')
                    && inner.bytes().filter(|&b| b == b',').count() <= 1
                    && !inner.starts_with(',');
                if valid_brace {
                    let comma_idx = inner.find(',');
                    let min_str = comma_idx.map_or(inner, |idx| &inner[..idx]);
                    let max_str = comma_idx.map(|idx| &inner[idx + 1..]).unwrap_or("");
                    let Ok(min_rep) = min_str.parse::<u32>() else {
                        return SafeRegexCheckResult {
                            safe: false,
                            normalized_pattern: String::new(),
                            error: Some("Giới hạn lặp {m,n} không hợp lệ hoặc vượt quá 512".to_string()),
                        };
                    };
                    let max_rep = if max_str.is_empty() {
                        None
                    } else {
                        let Ok(v) = max_str.parse::<u32>() else {
                            return SafeRegexCheckResult {
                                safe: false,
                                normalized_pattern: String::new(),
                                error: Some("Giới hạn lặp {m,n} không hợp lệ hoặc vượt quá 512".to_string()),
                            };
                        };
                        Some(v)
                    };
                    if min_rep > 512 || max_rep.is_some_and(|mx| mx < min_rep || mx > 512) {
                        return SafeRegexCheckResult {
                            safe: false,
                            normalized_pattern: String::new(),
                            error: Some("Giới hạn lặp {m,n} không hợp lệ hoặc vượt quá 512".to_string()),
                        };
                    }
                    let close_idx = i + 1 + rel_close;
                    if matches!(bytes.get(close_idx + 1), Some(b'*' | b'+' | b'{')) {
                        return SafeRegexCheckResult {
                            safe: false,
                            normalized_pattern: String::new(),
                            error: Some("Phát hiện quantifier lồng sau {m,n}".to_string()),
                        };
                    }
                    if comma_idx.is_some() && max_rep != Some(min_rep) {
                        let is_wide_range = max_rep.is_none_or(|mx| mx - min_rep > 40);
                        if let Some(err) = record_variable_quant(
                            min_rep >= 1,
                            is_wide_range,
                            &mut variable_quant_count,
                            &mut wildcard_runs,
                            &mut last_atom_broad,
                            &mut last_atom_whitespace,
                            &mut prev_atom_var_quant,
                            &mut consecutive_var_quant_atoms,
                        ) {
                            return SafeRegexCheckResult {
                                safe: false,
                                normalized_pattern: String::new(),
                                error: Some(err),
                            };
                        }
                        if let Some(last) = frames.last_mut() {
                            last.0 = true;
                        }
                    } else {
                        last_atom_broad = false;
                        last_atom_whitespace = false;
                    }
                    i = close_idx + 1;
                    continue;
                }
            }
        }
        begin_atom(
            ch == b'.',
            false,
            &mut prev_atom_var_quant,
            &mut consecutive_var_quant_atoms,
            &mut last_atom_broad,
            &mut last_atom_whitespace,
        );
        let step = pattern[i..].chars().next().map_or(1, char::len_utf8);
        i += step;
    }

    if in_class || frames.len() != 1 {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some("Dấu ngoặc () hoặc [] chưa được đóng đúng cách".to_string()),
        };
    }

    let normalized = normalize_regex_named_groups(pattern);
    if let Err(err) = RegexBuilder::new(&normalized)
        .size_limit(256 * 1024)
        .multi_line(true)
        .build()
    {
        return SafeRegexCheckResult {
            safe: false,
            normalized_pattern: String::new(),
            error: Some(format!("Cú pháp Regex không hợp lệ: {err}")),
        };
    }

    SafeRegexCheckResult {
        safe: true,
        normalized_pattern: normalized,
        error: None,
    }
}

fn escape_regex_literal_with_ws(raw: &str, ws_replacement: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_whitespace() {
            while chars.peek().is_some_and(|c| c.is_whitespace()) {
                chars.next();
            }
            out.push_str(ws_replacement);
            continue;
        }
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

pub fn compile_template_to_regex(template: &str) -> Result<String, String> {
    let src = template.trim();
    if src.is_empty() {
        return Err("Template không được để trống".to_string());
    }
    if src.chars().count() > 768 {
        return Err("Template tối đa 768 ký tự".to_string());
    }

    static TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    let token_re = TOKEN_RE.get_or_init(|| Regex::new(r"\{([A-Za-z0-9_*]+)\}").unwrap());

    let mut out = String::new();
    let mut last_idx = 0usize;
    let mut has_field = false;

    for caps in token_re.captures_iter(src) {
        let full = caps.get(0).unwrap();
        let literal = &src[last_idx..full.start()];
        if !literal.is_empty() {
            out.push_str(&escape_regex_literal_with_ws(literal, r"\s+"));
        }
        let key = &caps[1];
        let trailing = &src[full.end()..];
        let at_line_end =
            trailing.trim().is_empty() || trailing.starts_with('\n') || trailing.starts_with('\r');

        match key {
            "*" => out.push_str(r"[^\r\n]{0,120}?"),
            "amount" => {
                has_field = true;
                out.push_str(
                    r"(?P<amount>[+-]?\s*[0-9]{1,3}(?:[.,][0-9]{3})*(?:[.,][0-9]{1,2})?|[+-]?\s*[0-9]{1,15}(?:[.,][0-9]{1,2})?)",
                );
            }
            "balance" => {
                has_field = true;
                out.push_str(
                    r"(?P<balance>[0-9]{1,3}(?:[.,][0-9]{3})*(?:[.,][0-9]{1,2})?|[0-9]{1,15}(?:[.,][0-9]{1,2})?)",
                );
            }
            "account" => {
                has_field = true;
                out.push_str(r"(?P<account>[0-9xX*]{4,24})");
            }
            "transactionId" => {
                has_field = true;
                out.push_str(r"(?P<transactionId>[A-Za-z0-9_.-]{4,48})");
            }
            "orderId" => {
                has_field = true;
                out.push_str(r"(?P<orderId>[A-Za-z0-9_-]{3,40})");
            }
            "currency" => {
                has_field = true;
                out.push_str(r"(?P<currency>[A-Za-z₫đĐ]{1,6})");
            }
            "direction" => {
                has_field = true;
                out.push_str(r"(?P<direction>[^\r\n]{1,32}?)");
            }
            "occurredAt" => {
                has_field = true;
                out.push_str(r"(?P<occurredAt>[0-9T:./\s-]{8,32})");
            }
            "senderName" => {
                has_field = true;
                out.push_str(r"(?P<senderName>[^\r\n]{1,80}?)");
            }
            "description" => {
                has_field = true;
                if at_line_end {
                    out.push_str(r"(?P<description>[^\r\n]+)");
                } else {
                    out.push_str(r"(?P<description>[^\r\n]{1,240}?)");
                }
            }
            other if UniversalFieldName::parse(other).is_some() => {
                has_field = true;
                out.push_str(&format!(r"(?P<{other}>[^\r\n]{{1,160}}?)"));
            }
            other => {
                return Err(format!("Biến template {{{other}}} không hợp lệ"));
            }
        }
        last_idx = full.end();
    }

    let tail = &src[last_idx..];
    if !tail.is_empty() {
        out.push_str(&escape_regex_literal_with_ws(tail, r"\s+"));
    }
    if !has_field {
        return Err(
            "Template cần ít nhất 1 biến trích xuất như {amount}, {account}, {description}..."
                .to_string(),
        );
    }

    let check = validate_safe_regex(&out);
    if check.safe {
        Ok(check.normalized_pattern)
    } else {
        Err(check
            .error
            .unwrap_or_else(|| "Template không hợp lệ".to_string()))
    }
}

fn builder_kind_group(kind: &str) -> &'static str {
    match kind {
        "amount" => {
            r"([+-]?\s*[0-9]{1,3}(?:[.,][0-9]{3})*(?:[.,][0-9]{1,2})?|[+-]?\s*[0-9]{1,15}(?:[.,][0-9]{1,2})?)"
        }
        "digits" => r"([0-9xX*]{4,24})",
        "token" => r"([A-Za-z0-9_.-]{3,48})",
        "datetime" => r"([0-9T:./\s-]{8,32})",
        _ => r"([^\r\n]+?)",
    }
}

fn clean_macro_token(v: Option<&str>) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let Some(s) = v.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    if RE
        .get_or_init(|| {
            Regex::new(r"(?i)^\s*(?:\[(?:not_[a-z0-9_]+|sms_[a-z0-9_]+)\]|\{(?:not_[a-z0-9_]+|sms_[a-z0-9_]+)\})\s*$")
                .unwrap()
        })
        .is_match(s)
    {
        String::new()
    } else {
        s.to_string()
    }
}

fn value_str(map: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        if let Some(Value::String(s)) = map.get(*k) {
            return s.clone();
        }
    }
    String::new()
}

pub fn normalize_notification_input(raw_message: &str, html: &str) -> String {
    static CTRL_RE: OnceLock<Regex> = OnceLock::new();
    let src = if !raw_message.trim().is_empty() {
        raw_message.to_string()
    } else {
        html_to_clean_text(html)
    };
    let ios_cleaned = strip_ios_notification_artifacts(&src);
    let nfc = to_nfc(Some(&ios_cleaned))
        .replace('\u{00a0}', " ")
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let cleaned = CTRL_RE
        .get_or_init(|| Regex::new(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]").unwrap())
        .replace_all(&nfc, " ");
    cleaned
        .chars()
        .take(MAX_PARSER_INPUT_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn adapt_input_source(
    raw_payload: &Value,
    explicit_source: Option<&str>,
    explicit_sender: Option<&str>,
) -> AdaptedSourceEnvelope {
    adapt_input_source_full(raw_payload, explicit_source, explicit_sender, None)
}

pub fn adapt_input_source_full(
    raw_payload: &Value,
    explicit_source: Option<&str>,
    explicit_sender: Option<&str>,
    explicit_subject: Option<&str>,
) -> AdaptedSourceEnvelope {
    let mut detected_source = explicit_source.map(|s| sanitize_source_name(Some(s))).unwrap_or_default();
    let mut sender = explicit_sender.unwrap_or("").trim().to_string();
    let mut subject = explicit_subject.unwrap_or("").trim().to_string();
    let mut html = String::new();
    let mut raw_message = String::new();
    let mut external_event_id = String::new();
    let mut occurred_at_hint = None;

    match raw_payload {
        Value::String(s) => raw_message = s.clone(),
        Value::Object(obj) => {
            if detected_source.is_empty() {
                let s = value_str(obj, &["source", "channel"]);
                if !s.is_empty() {
                    detected_source = sanitize_source_name(Some(&s));
                }
            }
            let tg_msg = obj
                .get("message")
                .and_then(|v| v.as_object())
                .or_else(|| obj.get("channel_post").and_then(|v| v.as_object()));
            if tg_msg.is_some() || obj.contains_key("update_id") || detected_source == "telegram" {
                if detected_source.is_empty() {
                    detected_source = "telegram".to_string();
                }
                let msg_obj = tg_msg.unwrap_or(obj);
                if sender.is_empty() {
                    if let Some(from_obj) = msg_obj.get("from").and_then(|v| v.as_object()) {
                        sender = value_str(from_obj, &["username", "first_name"]);
                    }
                    if sender.is_empty() {
                        if let Some(chat_obj) = msg_obj.get("chat").and_then(|v| v.as_object()) {
                            sender = value_str(chat_obj, &["title", "username"]);
                        }
                    }
                    if sender.is_empty() {
                        sender = value_str(obj, &["sender"]);
                    }
                    if sender.is_empty() {
                        sender = "Telegram".to_string();
                    }
                }
                raw_message = value_str(msg_obj, &["text", "caption"]);
                if raw_message.is_empty() {
                    raw_message = value_str(obj, &["rawMessage", "message"]);
                }
                if let Some(mid) = msg_obj.get("message_id").and_then(|v| v.as_i64()) {
                    let chat_id = msg_obj
                        .get("chat")
                        .and_then(|c| c.get("id"))
                        .and_then(|id| id.as_i64())
                        .unwrap_or(0);
                    external_event_id = format!("tg:{chat_id}:{mid}");
                }
                if let Some(ts_sec) = msg_obj.get("date").and_then(|v| v.as_i64()) {
                    if let Some(dt) = chrono::DateTime::from_timestamp(ts_sec, 0) {
                        occurred_at_hint = Some(dt.to_rfc3339());
                    }
                }
            } else if obj.contains_key("sms_body")
                || obj.contains_key("sms_from")
                || detected_source == "sms"
            {
                if detected_source.is_empty() {
                    detected_source = "sms".to_string();
                }
                if sender.is_empty() {
                    sender = [obj.get("sms_from"), obj.get("sender"), obj.get("address")]
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str())
                        .map(|s| clean_macro_token(Some(s)))
                        .find(|s| !s.is_empty())
                        .unwrap_or_else(|| "SMS".to_string());
                }
                raw_message = value_str(obj, &["sms_body", "rawMessage", "message", "text", "body"]);
            } else if obj.contains_key("packageName")
                || obj.contains_key("package_name")
                || obj.contains_key("appName")
                || obj.contains_key("app_name")
                || obj.contains_key("not_title")
                || obj.contains_key("not_text_big")
                || detected_source == "android_notification"
            {
                if detected_source.is_empty() {
                    detected_source = "android_notification".to_string();
                }
                let title = clean_macro_token(Some(&value_str(obj, &["title", "not_title"])));
                let big = clean_macro_token(Some(&value_str(obj, &["not_text_big", "big_text"])));
                let body_s = clean_macro_token(Some(&value_str(
                    obj,
                    &["rawMessage", "message", "text", "body"],
                )));
                let primary = if big.len() >= body_s.len() {
                    big
                } else {
                    body_s
                };
                if sender.is_empty() {
                    let app = clean_macro_token(Some(&value_str(
                        obj,
                        &["appName", "app_name", "sender"],
                    )));
                    sender = if !app.is_empty() {
                        app
                    } else if !title.is_empty() {
                        title.clone()
                    } else {
                        "Android".to_string()
                    };
                }
                if subject.is_empty() {
                    subject = title.clone();
                }
                raw_message = if !title.is_empty()
                    && !primary.is_empty()
                    && !primary.to_lowercase().starts_with(&title.to_lowercase())
                {
                    format!("{title}\n{primary}")
                } else if !primary.is_empty() {
                    primary
                } else {
                    title
                };
            } else if obj.contains_key("from")
                || obj.contains_key("html")
                || obj.contains_key("message_id")
                || detected_source == "email"
            {
                if detected_source.is_empty() {
                    detected_source = "email".to_string();
                }
                if sender.is_empty() {
                    let s = value_str(obj, &["from", "sender"]);
                    sender = if s.is_empty() { "Email".to_string() } else { s };
                }
                if subject.is_empty() {
                    subject = value_str(obj, &["subject"]);
                }
                html = value_str(obj, &["html"]);
                raw_message = value_str(obj, &["rawMessage", "text", "body", "message"]);
                if raw_message.is_empty() && !html.is_empty() {
                    raw_message = html_to_clean_text(&html);
                }
                external_event_id = value_str(obj, &["message_id"]);
            } else {
                let raw_title = value_str(obj, &["title"]).trim().to_string();
                let raw_platform = value_str(obj, &["platform", "device"]).trim().to_ascii_lowercase();
                let is_generic_ios = is_generic_ios_device_title(&raw_title);
                let is_ios_payload = detected_source == "ios_shortcut"
                    || is_generic_ios
                    || raw_platform == "ios"
                    || raw_platform == "iphone";
                if detected_source.is_empty() {
                    detected_source = if is_ios_payload {
                        "ios_shortcut".to_string()
                    } else {
                        "webhook".to_string()
                    };
                }
                if sender.is_empty() {
                    let explicit_obj_sender =
                        value_str(obj, &["sender", "from", "bank", "appName", "app_name"]);
                    sender = if !explicit_obj_sender.is_empty() {
                        explicit_obj_sender
                    } else if is_generic_ios {
                        "iOS Shortcut".to_string()
                    } else {
                        raw_title.clone()
                    };
                }
                if subject.is_empty() {
                    let sub_val = value_str(obj, &["subject"]);
                    subject = if !sub_val.is_empty() {
                        sub_val
                    } else if is_generic_ios {
                        String::new()
                    } else {
                        raw_title
                    };
                }
                raw_message = value_str(
                    obj,
                    &["rawMessage", "message", "text", "body", "content", "description"],
                );
                external_event_id = value_str(obj, &["event_id", "id"]);
            }
        }
        _ => {}
    }

    let trimmed_raw: String = to_nfc(Some(&raw_message))
        .trim()
        .chars()
        .take(MAX_STORED_RAW_MESSAGE_CHARS)
        .collect();

    static APP_ENV_RE: OnceLock<Regex> = OnceLock::new();
    static SMS_ENV_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = APP_ENV_RE
        .get_or_init(|| {
            Regex::new(r"(?is)^APP:[ \t]*([^\r\n]*)\r?\nTITLE:[ \t]*([^\r\n]*)\r?\nBIG:[ \t]*(.*?)\r?\nTEXT:[ \t]*(.*)$").unwrap()
        })
        .captures(&trimmed_raw)
    {
        detected_source = "android_notification".to_string();
        let app = clean_macro_token(Some(&c[1]));
        let title = clean_macro_token(Some(&c[2]));
        let big = clean_macro_token(Some(&c[3]));
        let txt = clean_macro_token(Some(&c[4]));
        let body = if big.len() >= txt.len() { big } else { txt };
        if sender.is_empty() {
            sender = if !app.is_empty() {
                app
            } else if !title.is_empty() {
                title.clone()
            } else {
                "Android".to_string()
            };
        }
        if subject.is_empty() {
            subject = title.clone();
        }
        raw_message = if !title.is_empty()
            && !body.is_empty()
            && !body.to_lowercase().starts_with(&title.to_lowercase())
        {
            format!("{title}\n{body}")
        } else if !body.is_empty() {
            body
        } else {
            title
        };
    } else if let Some(c) = SMS_ENV_RE
        .get_or_init(|| Regex::new(r"(?is)^SMS_FROM:[ \t]*([^\r\n]*)\r?\nSMS_BODY:[ \t]*(.*)$").unwrap())
        .captures(&trimmed_raw)
    {
        detected_source = "sms".to_string();
        if sender.is_empty() {
            let s = clean_macro_token(Some(&c[1]));
            sender = if s.is_empty() { "SMS".to_string() } else { s };
        }
        raw_message = clean_macro_token(Some(&c[2]));
    } else {
        raw_message = trimmed_raw;
    }

    let normalized_text = normalize_notification_input(&raw_message, &html);
    let cleaned_html = if raw_message.trim().is_empty() {
        html_to_clean_text(&html)
    } else {
        String::new()
    };
    let pre_strip_source = if raw_message.trim().is_empty() {
        cleaned_html.as_str()
    } else {
        raw_message.as_str()
    };
    let stripped_ios_noise = strip_ios_notification_artifacts(pre_strip_source) != pre_strip_source;

    AdaptedSourceEnvelope {
        source: if detected_source.is_empty() {
            "webhook".to_string()
        } else {
            detected_source
        },
        sender: if sender.is_empty() {
            "Unknown".to_string()
        } else {
            sender
        },
        subject,
        raw_message,
        normalized_text,
        stripped_ios_noise,
        html,
        external_event_id,
        occurred_at_hint,
    }
}

pub fn parse_flexible_amount(raw: Option<&str>) -> (Option<f64>, Option<UniversalDirection>) {
    let Some(r) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    static IN_RE: OnceLock<Regex> = OnceLock::new();
    static OUT_RE: OnceLock<Regex> = OnceLock::new();
    let dir_hint = if IN_RE
        .get_or_init(|| Regex::new(r"(?i)^\s*\+|t[aă]ng|nh[aậ]n|c[oộ]ng|ghi\s*c[oó]|\bcredit\b|\bIN\b").unwrap())
        .is_match(r)
    {
        Some(UniversalDirection::In)
    } else if OUT_RE
        .get_or_init(|| Regex::new(r"(?i)^\s*-|gi[aả]m|tr[uừ]|ghi\s*n[oợ]|\bdebit\b|\bOUT\b").unwrap())
        .is_match(r)
    {
        Some(UniversalDirection::Out)
    } else {
        None
    };

    let num_str: String = r
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == ',')
        .collect();
    if num_str.is_empty() {
        return (None, dir_hint);
    }

    let parsed: Option<f64> = if num_str.contains('.') && num_str.contains(',') {
        let last_dot = num_str.rfind('.').unwrap();
        let last_comma = num_str.rfind(',').unwrap();
        if last_dot > last_comma {
            let cleaned = num_str.replace(',', "");
            let dec_len = cleaned.len() - cleaned.rfind('.').unwrap() - 1;
            if dec_len <= 2 {
                cleaned.parse::<f64>().ok()
            } else {
                cleaned.replace('.', "").parse::<f64>().ok()
            }
        } else {
            let cleaned = num_str.replace('.', "").replace(',', ".");
            let dec_len = cleaned.len() - cleaned.rfind('.').unwrap() - 1;
            if dec_len <= 2 {
                cleaned.parse::<f64>().ok()
            } else {
                cleaned.replace('.', "").parse::<f64>().ok()
            }
        }
    } else if num_str.contains('.') {
        let parts: Vec<&str> = num_str.split('.').collect();
        if parts.len() == 2 && parts[1].len() <= 2 {
            format!("{}.{}", parts[0], parts[1]).parse::<f64>().ok()
        } else {
            parts.concat().parse::<f64>().ok()
        }
    } else if num_str.contains(',') {
        let parts: Vec<&str> = num_str.split(',').collect();
        if parts.len() == 2 && parts[1].len() <= 2 {
            format!("{}.{}", parts[0], parts[1]).parse::<f64>().ok()
        } else {
            parts.concat().parse::<f64>().ok()
        }
    } else {
        num_str.parse::<f64>().ok()
    };

    let Some(val) = parsed.filter(|v| v.is_finite() && *v > 0.0) else {
        return (None, dir_hint);
    };
    let abs_v = val.abs();
    let normalized = if (abs_v - abs_v.round()).abs() < 1e-6 {
        abs_v.round()
    } else {
        (abs_v * 100.0).round() / 100.0
    };
    (Some(normalized), dir_hint)
}

pub fn parse_flexible_datetime(raw: Option<&str>) -> Option<String> {
    let val = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let opt = crate::parser::filters::parse_vn_date_time_to_iso(Some(val));
    if opt.is_some() {
        return opt;
    }
    static ACB_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = ACB_RE
        .get_or_init(|| Regex::new(r"\b(\d{2})(\d{2})(\d{2})-(\d{2}):(\d{2}):(\d{2})\b").unwrap())
        .captures(val)
    {
        let dd: u32 = c[1].parse().ok()?;
        let mm: u32 = c[2].parse().ok()?;
        let yy: u32 = c[3].parse().ok()?;
        if (1..=12).contains(&mm) && (1..=31).contains(&dd) {
            return Some(format!(
                "{}-{mm:02}-{dd:02}T{}:{}:{}+07:00",
                2000 + yy,
                &c[4],
                &c[5],
                &c[6]
            ));
        }
    }
    None
}

fn normalize_currency(raw: Option<&str>, default_currency: &str) -> String {
    let c = raw.unwrap_or("").trim().to_uppercase();
    if c.is_empty() || matches!(c.as_str(), "Đ" | "₫" | "D" | "VNĐ" | "VND") {
        if default_currency.trim().is_empty() {
            return "VND".to_string();
        }
        return default_currency.trim().to_uppercase();
    }
    if c.len() == 3 && c.bytes().all(|b| b.is_ascii_alphabetic()) {
        return c;
    }
    let def = default_currency.trim().to_uppercase();
    if def.is_empty() {
        "VND".to_string()
    } else {
        def
    }
}

fn normalize_direction(
    raw_cap: Option<&str>,
    amt_dir: Option<UniversalDirection>,
    mode: UniversalDirectionMode,
    text: &str,
) -> UniversalDirection {
    match mode {
        UniversalDirectionMode::In => return UniversalDirection::In,
        UniversalDirectionMode::Out => return UniversalDirection::Out,
        UniversalDirectionMode::Auto => {}
    }
    static IN_RE: OnceLock<Regex> = OnceLock::new();
    static OUT_RE: OnceLock<Regex> = OnceLock::new();
    let in_re = IN_RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*\+|t[aă]ng|nh[aậ]n|c[oộ]ng|ghi\s*c[oó]|\bcredit\b|\bIN\b").unwrap()
    });
    let out_re = OUT_RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*-|gi[aả]m|tr[uừ]|ghi\s*n[oợ]|\bdebit\b|\bOUT\b").unwrap()
    });
    if let Some(c) = raw_cap {
        if in_re.is_match(c) {
            return UniversalDirection::In;
        }
        if out_re.is_match(c) {
            return UniversalDirection::Out;
        }
    }
    if let Some(d) = amt_dir {
        return d;
    }
    static TEXT_IN: OnceLock<Regex> = OnceLock::new();
    static TEXT_OUT: OnceLock<Regex> = OnceLock::new();
    if TEXT_IN
        .get_or_init(|| {
            Regex::new(r"(?i)(?:ghi\s*c[oó]|\bcredit\b|v[uừ]a\s*nh[aậ]n|v[uừ]a\s*t[aă]ng|nh[aậ]n\s+ti[eề]n)")
                .unwrap()
        })
        .is_match(text)
    {
        return UniversalDirection::In;
    }
    if TEXT_OUT
        .get_or_init(|| {
            Regex::new(r"(?i)(?:ghi\s*n[oợ]|\bdebit\b|r[uú]t\s+ti[eề]n|tr[uừ]\s+ti[eề]n|v[uừ]a\s*gi[aả]m)")
                .unwrap()
        })
        .is_match(text)
    {
        return UniversalDirection::Out;
    }
    UniversalDirection::Unknown
}

fn extract_via_builder(rule: &UniversalParserRule, text: &str) -> (bool, BTreeMap<String, String>) {
    let mut captures = BTreeMap::new();
    let mut hits = 0usize;
    for ext in &rule.builder_fields {
        let pre = if ext.prefix.is_empty() {
            String::new()
        } else {
            format!(r"{}\s*", escape_regex_literal_with_ws(&ext.prefix, r"\s*"))
        };
        let suf = if ext.suffix.is_empty() {
            String::new()
        } else {
            format!(r"\s*{}", escape_regex_literal_with_ws(&ext.suffix, r"\s*"))
        };
        let raw_re = format!("{pre}{}{suf}", builder_kind_group(&ext.kind));
        let check = validate_safe_regex(&raw_re);
        if !check.safe {
            continue;
        }
        if let Ok(re) = RegexBuilder::new(&check.normalized_pattern)
            .size_limit(256 * 1024)
            .case_insensitive(rule.case_insensitive)
            .multi_line(true)
            .build()
        {
            if let Some(caps) = re.captures(text) {
                if let Some(m1) = caps.get(1) {
                    captures.insert(ext.field.as_str().to_string(), m1.as_str().trim().to_string());
                    hits += 1;
                }
            }
        }
    }
    (hits > 0, captures)
}

fn extract_via_regex(
    rule: &UniversalParserRule,
    text: &str,
) -> (bool, BTreeMap<String, String>, Option<String>) {
    let effective = if rule.mode == UniversalRuleMode::Template {
        match compile_template_to_regex(&rule.template_pattern) {
            Ok(p) => p,
            Err(e) => return (false, BTreeMap::new(), Some(e)),
        }
    } else {
        rule.regex_pattern.clone()
    };

    let check = validate_safe_regex(&effective);
    if !check.safe {
        return (false, BTreeMap::new(), check.error);
    }

    let re = match RegexBuilder::new(&check.normalized_pattern)
        .size_limit(256 * 1024)
        .case_insensitive(rule.case_insensitive)
        .multi_line(true)
        .build()
    {
        Ok(r) => r,
        Err(e) => return (false, BTreeMap::new(), Some(e.to_string())),
    };

    let Some(caps) = re.captures(text) else {
        return (false, BTreeMap::new(), None);
    };

    let mut out = BTreeMap::new();
    for name in re.capture_names().flatten() {
        if let Some(m) = caps.name(name) {
            out.insert(name.to_string(), m.as_str().trim().to_string());
        }
    }
    for i in 1..caps.len() {
        if let Some(m) = caps.get(i) {
            out.insert(i.to_string(), m.as_str().trim().to_string());
        }
    }
    (true, out, None)
}

pub fn validate_universal_output(
    tx: &UniversalParsedTransaction,
    required_fields: &[UniversalFieldName],
) -> UniversalValidationResult {
    let mut missing = Vec::new();
    let mut invalid = Vec::new();
    let mut warnings = Vec::new();

    match tx.amount {
        None => missing.push("amount".to_string()),
        Some(a) if !a.is_finite() || a <= 0.0 => invalid.push("amount".to_string()),
        _ => {}
    }

    if let Some(b) = tx.balance {
        if !b.is_finite() || b < 0.0 {
            invalid.push("balance".to_string());
        }
    }
    if let Some(ref c) = tx.currency {
        if c.len() != 3 || !c.bytes().all(|b| b.is_ascii_uppercase()) {
            invalid.push("currency".to_string());
        }
    }
    if tx.direction == UniversalDirection::Unknown {
        warnings.push("Không xác định rõ chiều giao dịch (IN/OUT), đặt mặc định UNKNOWN".to_string());
    }

    for f in required_fields {
        if *f == UniversalFieldName::Amount {
            continue;
        }
        let present = match f {
            UniversalFieldName::Currency => tx.currency.as_deref().is_some_and(|s| !s.is_empty()),
            UniversalFieldName::Direction => tx.direction != UniversalDirection::Unknown,
            UniversalFieldName::TransactionId => tx.transaction_id.as_deref().is_some_and(|s| !s.is_empty()),
            UniversalFieldName::Account => tx.account.as_deref().is_some_and(|s| !s.is_empty()),
            UniversalFieldName::Description => tx.description.as_deref().is_some_and(|s| !s.is_empty()),
            UniversalFieldName::Balance => tx.balance.is_some(),
            UniversalFieldName::OccurredAt => tx.occurred_at.as_deref().is_some_and(|s| !s.is_empty()),
            UniversalFieldName::Amount | UniversalFieldName::SenderName | UniversalFieldName::OrderId => true,
        };
        if !present {
            let name = f.as_str().to_string();
            if !missing.contains(&name) {
                missing.push(name);
            }
        }
    }

    UniversalValidationResult {
        valid: missing.is_empty() && invalid.is_empty(),
        missing_fields: missing,
        invalid_fields: invalid,
        warnings,
    }
}

pub fn rule_matches_conditions(
    rule: &UniversalParserRule,
    envelope: &AdaptedSourceEnvelope,
) -> Result<(), String> {
    if !rule.enabled {
        return Err("disabled".to_string());
    }
    if !rule.sources.is_empty() && !rule.sources.iter().any(|s| s == "*") {
        let matched_source = rule.sources.iter().any(|s| {
            let norm = sanitize_rule_source_pattern(Some(s));
            norm == "*" || norm == envelope.source
        });
        if !matched_source {
            return Err(format!("source_mismatch:{}", envelope.source));
        }
    }
    if !rule.sender_filter.trim().is_empty() {
        let sf = rule.sender_filter.trim().to_lowercase();
        let hay = format!("{} {}", envelope.sender, envelope.subject).to_lowercase();
        if !hay.contains(&sf) {
            return Err("sender_mismatch".to_string());
        }
    }
    let body_lower = format!("{}\n{}\n{}", envelope.sender, envelope.subject, envelope.normalized_text)
        .to_lowercase();
    for kw in &rule.include_keywords {
        let k = kw.trim().to_lowercase();
        if !k.is_empty() && !body_lower.contains(&k) {
            return Err("missing_include_keyword".to_string());
        }
    }
    for ex in &rule.exclude_keywords {
        let k = ex.trim().to_lowercase();
        if !k.is_empty() && body_lower.contains(&k) {
            return Err(format!("excluded_keyword:{k}"));
        }
    }
    Ok(())
}

pub fn universal_from_legacy_parsed(
    legacy: &ParsedTransactionResult,
    source: &str,
    raw_message: &str,
) -> UniversalParsedTransaction {
    UniversalParsedTransaction {
        amount: if legacy.is_transaction && legacy.amount > 0 {
            Some(legacy.amount as f64)
        } else {
            None
        },
        currency: Some("VND".to_string()),
        direction: if !legacy.is_transaction {
            UniversalDirection::Unknown
        } else if legacy.transaction_type == TransactionDirection::Debit {
            UniversalDirection::Out
        } else {
            UniversalDirection::In
        },
        transaction_id: legacy.reference_code.clone(),
        account: legacy.account_number.clone(),
        description: legacy.description.clone(),
        balance: legacy.balance_after.map(|b| b as f64),
        occurred_at: legacy.transaction_date.clone(),
        source: source.to_string(),
        raw_message: raw_message.to_string(),
    }
}

pub fn universal_to_legacy_parsed(
    res: &UniversalParserEngineResult,
    custom_prefixes: &[String],
) -> ParsedTransactionResult {
    let n = &res.normalized;
    let amount_int = n.amount.filter(|a| a.is_finite()).map(|a| a.round() as i64).unwrap_or(0);
    let bal_int = n.balance.filter(|b| b.is_finite()).map(|b| b.round() as i64);
    let hint = if !res.bank_code.is_empty() {
        res.bank_code.as_str()
    } else {
        res.bank_name.as_str()
    };
    let bank = find_bank(Some(hint));
    let mut raw_fields = BTreeMap::new();
    if let Some(ref mr) = res.matched_rule {
        raw_fields.insert("_parser_rule_id".to_string(), mr.id.clone());
        raw_fields.insert("_parser_rule_name".to_string(), mr.name.clone());
        raw_fields.insert("_parser_rule_version".to_string(), mr.version.to_string());
    }
    if let Some(ref cur) = n.currency {
        raw_fields.insert("currency".to_string(), cur.clone());
    }

    let order_probe = n.description.as_deref().unwrap_or(&n.raw_message);
    let order_id = res
        .order_id
        .clone()
        .or_else(|| extract_order_id(Some(order_probe), custom_prefixes, None));

    ParsedTransactionResult {
        is_transaction: res.validation.valid && amount_int > 0,
        bank_code: bank
            .map(|b| b.code.to_string())
            .unwrap_or_else(|| if res.bank_code.is_empty() { "OTHER".to_string() } else { res.bank_code.clone() }),
        bank_name: bank
            .map(|b| b.short_name.to_string())
            .unwrap_or_else(|| if res.bank_name.is_empty() { "Universal".to_string() } else { res.bank_name.clone() }),
        amount: amount_int,
        transaction_type: if n.direction == UniversalDirection::Out {
            TransactionDirection::Debit
        } else {
            TransactionDirection::Credit
        },
        order_id,
        reference_code: n.transaction_id.clone(),
        account_number: n.account.clone(),
        sender_name: res.sender_name.clone(),
        sender_account: None,
        sender_bank: None,
        transaction_date: n.occurred_at.clone(),
        balance_after: bal_int,
        description: n.description.clone(),
        raw_fields,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn run_universal_parser_engine(
    payload: &Value,
    explicit_source: Option<&str>,
    explicit_sender: Option<&str>,
    owner_id: Option<&str>,
    config: &UniversalParserConfig,
    draft_rule: Option<&UniversalParserRule>,
    custom_prefixes: &[String],
    now_ms: &dyn Fn() -> f64,
) -> UniversalParserEngineResult {
    let envelope = adapt_input_source(payload, explicit_source, explicit_sender);
    let target_owner = sanitize_owner_id(owner_id);

    let empty_normalized = UniversalParsedTransaction {
        amount: None,
        currency: None,
        direction: UniversalDirection::Unknown,
        transaction_id: None,
        account: None,
        description: None,
        balance: None,
        occurred_at: envelope.occurred_at_hint.clone(),
        source: envelope.source.clone(),
        raw_message: envelope.raw_message.clone(),
    };

    let mut candidates: Vec<UniversalParserRule> = match draft_rule {
        Some(r) => {
            let mut copy = r.clone();
            copy.enabled = true;
            vec![copy]
        }
        None => config
            .rules
            .iter()
            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == target_owner)
            .cloned()
            .collect(),
    };
    candidates.sort_by(|a, b| b.priority.cmp(&a.priority).then_with(|| a.id.cmp(&b.id)));

    let mut traces = Vec::new();
    let engine_start = now_ms();

    for rule in candidates {
        if now_ms() - engine_start > MAX_PARSER_WALL_MS {
            traces.push(UniversalRuleTrace {
                rule_id: rule.id,
                rule_name: rule.name,
                priority: rule.priority,
                mode: rule.mode,
                version: rule.version,
                skipped_reason: Some("time_budget_exceeded".to_string()),
                matched: false,
                valid: false,
                captures: BTreeMap::new(),
                validation_errors: vec!["Quá giới hạn thời gian xử lý Parser Engine".to_string()],
                elapsed_ms: 0.0,
            });
            break;
        }

        let t0 = now_ms();
        if let Err(reason) = rule_matches_conditions(&rule, &envelope) {
            traces.push(UniversalRuleTrace {
                rule_id: rule.id,
                rule_name: rule.name,
                priority: rule.priority,
                mode: rule.mode,
                version: rule.version,
                skipped_reason: Some(reason),
                matched: false,
                valid: false,
                captures: BTreeMap::new(),
                validation_errors: Vec::new(),
                elapsed_ms: (now_ms() - t0).max(0.0),
            });
            continue;
        }

        let (matched, captures, regex_err) = if rule.mode == UniversalRuleMode::Builder {
            let (m, caps) = extract_via_builder(&rule, &envelope.normalized_text);
            (m, caps, None)
        } else {
            extract_via_regex(&rule, &envelope.normalized_text)
        };

        if !matched {
            traces.push(UniversalRuleTrace {
                rule_id: rule.id,
                rule_name: rule.name,
                priority: rule.priority,
                mode: rule.mode,
                version: rule.version,
                skipped_reason: regex_err.as_ref().map(|e| format!("regex_error:{e}")),
                matched: false,
                valid: false,
                captures: BTreeMap::new(),
                validation_errors: regex_err.into_iter().collect(),
                elapsed_ms: (now_ms() - t0).max(0.0),
            });
            continue;
        }

        let mut mapped: BTreeMap<&'static str, String> = BTreeMap::new();
        for (k, v) in &captures {
            if let Some(std_f) = UniversalFieldName::parse(k) {
                mapped.insert(std_f.as_str(), v.clone());
            }
            if let Some(alias) = rule.field_mappings.get(k) {
                mapped.insert(alias.as_str(), v.clone());
            }
        }

        let (amt_val, amt_dir) = parse_flexible_amount(mapped.get("amount").map(String::as_str));
        let (bal_val, _) = parse_flexible_amount(mapped.get("balance").map(String::as_str));
        let occurred_iso = parse_flexible_datetime(mapped.get("occurredAt").map(String::as_str))
            .or_else(|| parse_flexible_datetime(Some(&envelope.normalized_text)))
            .or_else(|| envelope.occurred_at_hint.clone());
        let desc = mapped
            .get("description")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let normalized = UniversalParsedTransaction {
            amount: amt_val,
            currency: Some(normalize_currency(
                mapped.get("currency").map(String::as_str),
                &rule.currency,
            )),
            direction: normalize_direction(
                mapped.get("direction").map(String::as_str),
                amt_dir,
                rule.direction_mode,
                &envelope.normalized_text,
            ),
            transaction_id: mapped
                .get("transactionId")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            account: mapped
                .get("account")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            description: desc.clone(),
            balance: bal_val,
            occurred_at: occurred_iso,
            source: envelope.source.clone(),
            raw_message: envelope.raw_message.clone(),
        };

        let validation = validate_universal_output(&normalized, &rule.required_fields);
        let mut errs = Vec::new();
        for f in &validation.missing_fields {
            errs.push(format!("Thiếu trường: {f}"));
        }
        for f in &validation.invalid_fields {
            errs.push(format!("Không hợp lệ: {f}"));
        }

        traces.push(UniversalRuleTrace {
            rule_id: rule.id.clone(),
            rule_name: rule.name.clone(),
            priority: rule.priority,
            mode: rule.mode,
            version: rule.version,
            skipped_reason: None,
            matched: true,
            valid: validation.valid,
            captures,
            validation_errors: errs,
            elapsed_ms: (now_ms() - t0).max(0.0),
        });

        if validation.valid {
            let bank_hint = if !rule.bank_code.is_empty() {
                rule.bank_code.as_str()
            } else if !rule.bank_name.is_empty() {
                rule.bank_name.as_str()
            } else {
                envelope.sender.as_str()
            };
            let bank = find_bank(Some(bank_hint));
            let order_probe = desc.as_deref().unwrap_or(&envelope.normalized_text);
            let order_id = mapped
                .get("orderId")
                .map(|s| s.trim().to_uppercase())
                .filter(|s| !s.is_empty())
                .or_else(|| extract_order_id(Some(order_probe), custom_prefixes, None));
            let bank_code = bank
                .map(|b| b.code.to_string())
                .unwrap_or_else(|| {
                    if rule.bank_code.is_empty() {
                        "OTHER".to_string()
                    } else {
                        rule.bank_code.clone()
                    }
                });
            let bank_name = bank
                .map(|b| b.short_name.to_string())
                .unwrap_or_else(|| {
                    if rule.bank_name.is_empty() {
                        rule.name.clone()
                    } else {
                        rule.bank_name.clone()
                    }
                });

            return UniversalParserEngineResult {
                matched: true,
                used_builtin_fallback: false,
                matched_rule: Some(MatchedRuleSummary {
                    id: rule.id,
                    name: rule.name,
                    version: rule.version,
                    priority: rule.priority,
                    mode: rule.mode,
                    bank_code: bank_code.clone(),
                    bank_name: bank_name.clone(),
                }),
                normalized,
                validation,
                bank_code,
                bank_name,
                order_id,
                sender_name: mapped
                    .get("senderName")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                rule_traces: traces,
            };
        }
    }

    if draft_rule.is_none() && config.builtin_fallback_enabled {
        let html_opt = (!envelope.html.is_empty()).then_some(envelope.html.as_str());
        let legacy = parse_bank_email(
            &envelope.sender,
            &envelope.subject,
            Some(&envelope.normalized_text),
            html_opt,
            Some(custom_prefixes),
        );
        if legacy.is_transaction {
            let normalized =
                universal_from_legacy_parsed(&legacy, &envelope.source, &envelope.raw_message);
            let validation = validate_universal_output(&normalized, &[]);
            return UniversalParserEngineResult {
                matched: true,
                used_builtin_fallback: true,
                matched_rule: None,
                normalized,
                validation,
                bank_code: legacy.bank_code,
                bank_name: legacy.bank_name,
                order_id: legacy.order_id,
                sender_name: legacy.sender_name,
                rule_traces: traces,
            };
        }
    }

    let validation = validate_universal_output(&empty_normalized, &[]);
    UniversalParserEngineResult {
        matched: false,
        used_builtin_fallback: false,
        matched_rule: None,
        normalized: empty_normalized,
        validation,
        bank_code: "OTHER".to_string(),
        bank_name: if envelope.sender.is_empty() {
            "Universal".to_string()
        } else {
            envelope.sender
        },
        order_id: None,
        sender_name: None,
        rule_traces: traces,
    }
}

pub fn sanitize_universal_parser_rule_input(
    raw: &serde_json::Map<String, Value>,
    existing: Option<&UniversalParserRule>,
    owner_id: &str,
    now_iso: &str,
) -> Result<UniversalParserRule, String> {
    let name: String = raw
        .get("name")
        .and_then(|v| v.as_str())
        .or_else(|| existing.map(|e| e.name.as_str()))
        .unwrap_or("")
        .trim()
        .chars()
        .take(100)
        .collect();
    if name.is_empty() {
        return Err("Tên quy tắc không được để trống".to_string());
    }

    let mode_str = raw
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| match existing.map(|e| e.mode) {
            Some(UniversalRuleMode::Template) => "template",
            Some(UniversalRuleMode::Builder) => "builder",
            _ => "regex",
        });
    let mode = match mode_str {
        "template" => UniversalRuleMode::Template,
        "builder" => UniversalRuleMode::Builder,
        _ => UniversalRuleMode::Regex,
    };

    let regex_pattern = raw
        .get("regex_pattern")
        .and_then(|v| v.as_str())
        .or_else(|| existing.map(|e| e.regex_pattern.as_str()))
        .unwrap_or("")
        .trim()
        .to_string();
    let template_pattern = raw
        .get("template_pattern")
        .and_then(|v| v.as_str())
        .or_else(|| existing.map(|e| e.template_pattern.as_str()))
        .unwrap_or("")
        .trim()
        .to_string();

    let builder_fields: Vec<BuilderFieldExtractor> = match raw.get("builder_fields") {
        Some(Value::Array(arr)) => arr
            .iter()
            .take(10)
            .filter_map(|item| serde_json::from_value::<BuilderFieldExtractor>(item.clone()).ok())
            .map(|mut b| {
                b.prefix = b.prefix.chars().take(80).collect();
                b.suffix = b.suffix.chars().take(80).collect();
                if !matches!(b.kind.as_str(), "amount" | "digits" | "token" | "datetime" | "line") {
                    b.kind = "line".to_string();
                }
                b
            })
            .collect(),
        _ => existing.map(|e| e.builder_fields.clone()).unwrap_or_default(),
    };

    match mode {
        UniversalRuleMode::Regex => {
            let check = validate_safe_regex(&regex_pattern);
            if !check.safe {
                return Err(check.error.unwrap_or_else(|| "Regex không hợp lệ".to_string()));
            }
        }
        UniversalRuleMode::Template => {
            compile_template_to_regex(&template_pattern)?;
        }
        UniversalRuleMode::Builder => {
            if builder_fields.is_empty() {
                return Err("Rule Builder cần ít nhất 1 trường trích xuất".to_string());
            }
        }
    }

    let field_mappings = match raw.get("field_mappings") {
        Some(Value::Object(map)) => map
            .iter()
            .filter_map(|(k, v)| {
                let target = v.as_str().and_then(UniversalFieldName::parse)?;
                let clean_k: String = k.trim().chars().take(48).collect();
                (!clean_k.is_empty()).then_some((clean_k, target))
            })
            .collect(),
        _ => existing.map(|e| e.field_mappings.clone()).unwrap_or_default(),
    };

    let sources = match raw.get("sources") {
        Some(Value::Array(arr)) => {
            let mut seen = HashSet::new();
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(|s| sanitize_rule_source_pattern(Some(s)))
                .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                .collect()
        }
        _ => existing.map(|e| e.sources.clone()).unwrap_or_default(),
    };

    let parse_kw = |key: &str, fallback: Vec<String>| -> Vec<String> {
        match raw.get(key) {
            Some(Value::Array(arr)) => {
                let mut seen = HashSet::new();
                arr.iter()
                    .filter_map(|v| v.as_str())
                    .map(|s| s.trim().chars().take(64).collect::<String>())
                    .filter(|s| !s.is_empty() && seen.insert(s.clone()))
                    .take(20)
                    .collect()
            }
            _ => fallback,
        }
    };

    let required_fields = match raw.get("required_fields") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().and_then(UniversalFieldName::parse))
            .collect(),
        _ => existing.map(|e| e.required_fields.clone()).unwrap_or_default(),
    };

    let dir_mode = match raw
        .get("direction_mode")
        .and_then(|v| v.as_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("in") => UniversalDirectionMode::In,
        Some("out") => UniversalDirectionMode::Out,
        Some("auto") => UniversalDirectionMode::Auto,
        _ => existing
            .map(|e| e.direction_mode)
            .unwrap_or(UniversalDirectionMode::Auto),
    };

    let currency = normalize_currency(
        raw.get("currency")
            .and_then(|v| v.as_str())
            .or_else(|| existing.map(|e| e.currency.as_str())),
        "VND",
    );
    let priority = raw
        .get("priority")
        .and_then(|v| v.as_i64())
        .or_else(|| existing.map(|e| e.priority))
        .unwrap_or(100)
        .clamp(-1000, 10000);

    let mut previous_versions = existing
        .map(|e| e.previous_versions.clone())
        .unwrap_or_default();
    let version = if let Some(ex) = existing {
        previous_versions.insert(
            0,
            UniversalParserRuleVersion {
                version: ex.version,
                updated_at: ex.updated_at.clone(),
                name: ex.name.clone(),
                mode: ex.mode,
                regex_pattern: ex.regex_pattern.clone(),
                template_pattern: ex.template_pattern.clone(),
                builder_fields: ex.builder_fields.clone(),
                field_mappings: ex.field_mappings.clone(),
                sources: ex.sources.clone(),
                sender_filter: ex.sender_filter.clone(),
                include_keywords: ex.include_keywords.clone(),
                exclude_keywords: ex.exclude_keywords.clone(),
                direction_mode: ex.direction_mode,
                currency: ex.currency.clone(),
                bank_code: ex.bank_code.clone(),
                bank_name: ex.bank_name.clone(),
                priority: ex.priority,
                case_insensitive: ex.case_insensitive,
                required_fields: ex.required_fields.clone(),
            },
        );
        previous_versions.truncate(MAX_PREVIOUS_RULE_VERSIONS);
        ex.version + 1
    } else {
        1
    };

    let id = existing
        .map(|e| e.id.clone())
        .or_else(|| {
            raw.get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| {
                    s.len() >= 3
                        && s.len() <= 48
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                })
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| format!("upr_{}", now_iso.replace([':', '-', '.', 'T', 'Z'], "")));

    Ok(UniversalParserRule {
        id,
        owner_id: sanitize_owner_id(
            existing.map(|e| e.owner_id.as_str()).or(Some(owner_id)),
        ),
        enabled: raw
            .get("enabled")
            .and_then(|v| v.as_bool())
            .or_else(|| existing.map(|e| e.enabled))
            .unwrap_or(true),
        version,
        created_at: existing
            .map(|e| e.created_at.clone())
            .unwrap_or_else(|| now_iso.to_string()),
        updated_at: now_iso.to_string(),
        name,
        mode,
        regex_pattern: if mode == UniversalRuleMode::Regex {
            normalize_regex_named_groups(&regex_pattern)
        } else {
            regex_pattern
        },
        template_pattern,
        builder_fields,
        field_mappings,
        sources,
        sender_filter: raw
            .get("sender_filter")
            .and_then(|v| v.as_str())
            .or_else(|| existing.map(|e| e.sender_filter.as_str()))
            .unwrap_or("")
            .trim()
            .chars()
            .take(80)
            .collect(),
        include_keywords: parse_kw(
            "include_keywords",
            existing.map(|e| e.include_keywords.clone()).unwrap_or_default(),
        ),
        exclude_keywords: parse_kw(
            "exclude_keywords",
            existing.map(|e| e.exclude_keywords.clone()).unwrap_or_default(),
        ),
        direction_mode: dir_mode,
        currency,
        bank_code: raw
            .get("bank_code")
            .and_then(|v| v.as_str())
            .or_else(|| existing.map(|e| e.bank_code.as_str()))
            .unwrap_or("")
            .trim()
            .to_uppercase()
            .chars()
            .take(16)
            .collect(),
        bank_name: raw
            .get("bank_name")
            .and_then(|v| v.as_str())
            .or_else(|| existing.map(|e| e.bank_name.as_str()))
            .unwrap_or("")
            .trim()
            .chars()
            .take(60)
            .collect(),
        priority,
        case_insensitive: raw
            .get("case_insensitive")
            .and_then(|v| v.as_bool())
            .or_else(|| existing.map(|e| e.case_insensitive))
            .unwrap_or(true),
        required_fields,
        previous_versions,
    })
}

pub fn parse_universal_parser_config_json(raw: Option<&str>) -> UniversalParserConfig {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return UniversalParserConfig::default();
    };
    serde_json::from_str::<UniversalParserConfig>(s).unwrap_or_default()
}

pub fn universal_parser_presets_json() -> Value {
    serde_json::json!([
        {
            "enabled": true,
            "version": 1,
            "name": "ACB SMS / App TK(VND) Regex chuẩn",
            "mode": "regex",
            "regex_pattern": "ACB:\\s*TK\\s+(?<account>[0-9xX*]{6,19})(?:\\s*\\(\\s*(?<currency>[A-Z]{3})\\s*\\))?\\s*(?<amount>[+-]\\s*[0-9.,]+)\\s*(?:luc|lúc)\\s+(?<occurredAt>[0-9:]+\\s+[0-9/]+)\\.?\\s*So\\s+du\\s+(?<balance>[0-9.,]+)\\.?\\s*GD:\\s*(?<description>[^\\r\\n]+)",
            "template_pattern": "ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}",
            "builder_fields": [],
            "field_mappings": {},
            "sources": ["sms", "android_notification", "webhook"],
            "sender_filter": "",
            "include_keywords": ["ACB:", "TK "],
            "exclude_keywords": [],
            "direction_mode": "auto",
            "currency": "VND",
            "bank_code": "ACB",
            "bank_name": "ACB",
            "priority": 200,
            "case_insensitive": true,
            "required_fields": ["amount"]
        },
        {
            "enabled": true,
            "version": 1,
            "name": "Template mẫu (Tài khoản + Số tiền + Số dư + Nội dung)",
            "mode": "template",
            "regex_pattern": "",
            "template_pattern": "TK {account} {amount} VND. SD: {balance} VND. ND: {description}",
            "builder_fields": [],
            "field_mappings": {},
            "sources": [],
            "sender_filter": "",
            "include_keywords": [],
            "exclude_keywords": [],
            "direction_mode": "auto",
            "currency": "VND",
            "bank_code": "OTHER",
            "bank_name": "Ngân hàng",
            "priority": 120,
            "case_insensitive": true,
            "required_fields": ["amount"]
        },
        {
            "enabled": true,
            "version": 1,
            "name": "Telegram Bot Chuyển tiếp Biến động (USD / VND)",
            "mode": "regex",
            "regex_pattern": "(?:BANK|VCB|MB|ACB|USDT).*?(?<direction>IN|OUT|\\+|-)\\s*(?<amount>[0-9.,]+)\\s*(?<currency>[A-Z]{3}|đ|₫)?\\s*(?:TX|ID|REF)[:\\s]*(?<transactionId>[A-Za-z0-9_-]{4,40})\\s*(?:ND|MEMO|DESC)?[:\\s]*(?<description>[^\\r\\n]+)?",
            "template_pattern": "",
            "builder_fields": [],
            "field_mappings": {},
            "sources": ["telegram"],
            "sender_filter": "",
            "include_keywords": [],
            "exclude_keywords": [],
            "direction_mode": "auto",
            "currency": "VND",
            "bank_code": "OTHER",
            "bank_name": "Telegram Forwarder",
            "priority": 110,
            "case_insensitive": true,
            "required_fields": ["amount"]
        },
        {
            "enabled": true,
            "version": 1,
            "name": "Rule Builder mẫu (Tách từng dòng không cần Regex)",
            "mode": "builder",
            "regex_pattern": "",
            "template_pattern": "",
            "builder_fields": [
                { "field": "account", "prefix": "TK:", "suffix": "", "kind": "digits", "required": false },
                { "field": "amount", "prefix": "Số tiền:", "suffix": "VND", "kind": "amount", "required": true },
                { "field": "balance", "prefix": "Số dư:", "suffix": "VND", "kind": "amount", "required": false },
                { "field": "transactionId", "prefix": "Mã GD:", "suffix": "", "kind": "token", "required": false },
                { "field": "description", "prefix": "Nội dung:", "suffix": "", "kind": "line", "required": false }
            ],
            "field_mappings": {},
            "sources": [],
            "sender_filter": "",
            "include_keywords": ["Số tiền:"],
            "exclude_keywords": [],
            "direction_mode": "auto",
            "currency": "VND",
            "bank_code": "OTHER",
            "bank_name": "Rule Builder",
            "priority": 90,
            "case_insensitive": true,
            "required_fields": ["amount"]
        }
    ])
}

pub fn filter_config_for_owner(
    config: &UniversalParserConfig,
    owner_id: &str,
) -> UniversalParserConfig {
    let owner = sanitize_owner_id(Some(owner_id));
    UniversalParserConfig {
        schema_version: config.schema_version,
        builtin_fallback_enabled: config.builtin_fallback_enabled,
        rules: config
            .rules
            .iter()
            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner)
            .cloned()
            .collect(),
        saved_samples: config
            .saved_samples
            .iter()
            .filter(|s| sanitize_owner_id(Some(&s.owner_id)) == owner)
            .cloned()
            .collect(),
    }
}

#[allow(dead_code)]
fn _keep_sample_type(_: UniversalParserSample) {}

pub fn build_ai_rule_generator_prompt(
    sample_text: Option<&str>,
    source: Option<&str>,
    sender: Option<&str>,
) -> String {
    let source_clean = sanitize_source_name(Some(source.unwrap_or("android_notification")));
    let sender_clean = sender.unwrap_or("").trim();
    let sample_clean = sample_text.unwrap_or("").trim();
    let sample_block = if sample_clean.is_empty() {
        "[DÁN 1–3 THÔNG BÁO GIAO DỊCH MẪU CỦA BẠN VÀO ĐÂY]"
    } else {
        sample_clean
    };
    let sender_line = if sender_clean.is_empty() {
        "- Người gửi / Ứng dụng / Bot (sender): (không cố định)".to_string()
    } else {
        format!("- Người gửi / Ứng dụng / Bot (sender): {sender_clean}")
    };
    let escaped_sender = sender_clean.replace('"', "\\\"");
    let sender_json_line = if sender_clean.is_empty() {
        "      \"sender_filter\": \"\",".to_string()
    } else {
        format!("      \"sender_filter\": \"{escaped_sender}\",")
    };

    [
        "Bạn là chuyên gia phân tích thông báo ngân hàng & Regex tuyến tính cho hệ thống Pay Personal (Universal Notification Parser).",
        "Hãy phân tích thông báo mẫu bên dưới và trả về ĐÚNG 1 khối JSON theo schema quy tắc để tôi dán trực tiếp vào trang Universal Parser và bấm Áp dụng ngay.",
        "",
        "1) Thông tin đầu vào:",
        &format!("- Nguồn thông báo (source): {source_clean}"),
        &sender_line,
        "- Nội dung mẫu:",
        "```text",
        sample_block,
        "```",
        "",
        "2) Ràng buộc kỹ thuật BẮT BUỘC (tương thích cả JavaScript RegExp & Rust regex-lite, chống ReDoS):",
        "- KHÔNG dùng lookaround (`(?=...)`, `(?!...)`, `(?<=...)`, `(?<!...)`).",
        "- KHÔNG dùng backreference (`\\1`, `\\k<...>`).",
        "- KHÔNG dùng quantifier lồng nhau như `(a+)+`, tối đa 3 lần `.*` và độ dài `regex_pattern` <= 1024 ký tự.",
        "- Với `mode: \"regex\"`, đặt tên Named Capture Groups chuẩn trong danh sách sau:",
        "  `amount`, `currency`, `direction`, `transactionId`, `account`, `description`, `balance`, `occurredAt`, `senderName`, `orderId`.",
        "- Hoặc dùng `mode: \"template\"` với biến `{amount}`, `{currency}`, `{direction}`, `{transactionId}`, `{account}`, `{balance}`, `{occurredAt}`, `{description}`, `{orderId}`, `{*}`.",
        "- Giá trị `direction_mode`: `\"auto\"` (tự nhận diện dấu `+`/`-`), `\"in\"` (tiền vào), hoặc `\"out\"` (tiền ra).",
        "",
        "3) Định dạng JSON đầu ra (chỉ trả về 1 code block ```json ... ``` hợp lệ):",
        "```json",
        "{",
        "  \"rules\": [",
        "    {",
        "      \"name\": \"Tên quy tắc ngắn gọn (VD: ACB Push Biến động)\",",
        "      \"mode\": \"regex\",",
        "      \"regex_pattern\": \"TK\\\\s*(?<account>\\\\d+)[^+-]*(?<amount>[+-]?\\\\s*[\\\\d.,]+)\",",
        &format!("      \"sources\": [\"{source_clean}\"],"),
        &sender_json_line,
        "      \"include_keywords\": [],",
        "      \"exclude_keywords\": [\"OTP\", \"quang cao\"],",
        "      \"direction_mode\": \"auto\",",
        "      \"currency\": \"VND\",",
        "      \"bank_code\": \"\",",
        "      \"bank_name\": \"\",",
        "      \"priority\": 200,",
        "      \"case_insensitive\": true,",
        "      \"required_fields\": [\"amount\"]",
        "    }",
        "  ]",
        "}",
        "```",
    ]
    .join("\n")
}

fn try_extract_json_candidates(raw_text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return out;
    }

    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    let fence_re =
        FENCE_RE.get_or_init(|| Regex::new(r"(?is)```(?:json|jsonc)?\s*(.*?)\s*```").unwrap());
    for caps in fence_re.captures_iter(trimmed) {
        if let Some(m) = caps.get(1) {
            if let Ok(v) = serde_json::from_str::<Value>(m.as_str().trim()) {
                out.push(v);
            }
        }
    }
    if !out.is_empty() {
        return out;
    }

    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        out.push(v);
        return out;
    }

    if let (Some(first_obj), Some(last_obj)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if last_obj > first_obj {
            if let Ok(v) = serde_json::from_str::<Value>(&trimmed[first_obj..=last_obj]) {
                out.push(v);
                return out;
            }
        }
    }

    if let (Some(first_arr), Some(last_arr)) = (trimmed.find('['), trimmed.rfind(']')) {
        if last_arr > first_arr {
            if let Ok(v) = serde_json::from_str::<Value>(&trimmed[first_arr..=last_arr]) {
                out.push(v);
            }
        }
    }

    out
}

pub fn parse_ai_generated_parser_payload(
    raw_text: &str,
    owner_id: &str,
    now_iso: &str,
) -> Result<Vec<UniversalParserRule>, String> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err("Chưa có nội dung kết quả từ AI".to_string());
    }

    let mut raw_rule_objects: Vec<serde_json::Map<String, Value>> = Vec::new();
    for cand in try_extract_json_candidates(trimmed) {
        match cand {
            Value::Array(arr) => {
                for item in arr {
                    if let Value::Object(map) = item {
                        raw_rule_objects.push(map);
                    }
                }
            }
            Value::Object(obj) => {
                if let Some(Value::Array(arr)) = obj.get("rules") {
                    for item in arr {
                        if let Value::Object(map) = item {
                            raw_rule_objects.push(map.clone());
                        }
                    }
                } else if let Some(Value::Object(rule_obj)) = obj.get("rule") {
                    raw_rule_objects.push(rule_obj.clone());
                } else if obj.get("regex_pattern").is_some_and(Value::is_string)
                    || obj.get("template_pattern").is_some_and(Value::is_string)
                    || obj.get("builder_fields").is_some_and(Value::is_array)
                {
                    raw_rule_objects.push(obj);
                }
            }
            _ => {}
        }
    }

    static AMOUNT_GROUP_RE: OnceLock<Regex> = OnceLock::new();
    let has_amount_grp = AMOUNT_GROUP_RE
        .get_or_init(|| Regex::new(r"\(\?P?<amount>").unwrap())
        .is_match(trimmed);
    if raw_rule_objects.is_empty() && has_amount_grp {
        let clean_pattern = trimmed.trim_matches('`').trim();
        let mut fallback_map = serde_json::Map::new();
        fallback_map.insert("name".into(), Value::String("Quy tắc từ AI".into()));
        fallback_map.insert("mode".into(), Value::String("regex".into()));
        fallback_map.insert(
            "regex_pattern".into(),
            Value::String(clean_pattern.to_string()),
        );
        fallback_map.insert("sources".into(), serde_json::json!(["*"]));
        fallback_map.insert("required_fields".into(), serde_json::json!(["amount"]));
        raw_rule_objects.push(fallback_map);
    }

    if raw_rule_objects.is_empty() {
        return Err(
            "Không tìm thấy JSON quy tắc hợp lệ (hoặc Regex chứa `(?<amount>...)`) trong phản hồi của AI."
                .to_string(),
        );
    }

    let mut sanitized = Vec::new();
    for raw_rule in raw_rule_objects.iter().take(20) {
        let rule_name = raw_rule
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("(không tên)");
        match sanitize_universal_parser_rule_input(raw_rule, None, owner_id, now_iso) {
            Ok(rule) => sanitized.push(rule),
            Err(err) => {
                return Err(format!("Quy tắc \"{rule_name}\" không hợp lệ: {err}"));
            }
        }
    }

    Ok(sanitized)
}
