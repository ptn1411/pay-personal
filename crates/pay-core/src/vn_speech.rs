use crate::types::{TransactionDirection, TransactionRecord};
use regex_lite::Regex;
use std::sync::OnceLock;

const DIGITS: [&str; 10] = [
    "không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín",
];
const SCALE_UNITS: [&str; 4] = ["", "nghìn", "triệu", "tỷ"];

pub const SPOKEN_BANK_MAP: [(&str, &str); 27] = [
    ("ACB", "A Cê Bê"),
    ("MB", "Mờ Bê Bank"),
    ("MBBANK", "Mờ Bê Bank"),
    ("TPB", "Tê Pê Bank"),
    ("TPBANK", "Tê Pê Bank"),
    ("BIDV", "Bê I Đê Vê"),
    ("VPB", "Vê Pê Bank"),
    ("VPBANK", "Vê Pê Bank"),
    ("VIB", "Vê I Bê"),
    ("SHB", "Ét Hát Bê"),
    ("OCB", "Ô Cê Bê"),
    ("MSB", "Mờ Ét Bê"),
    ("HDB", "Hát Đê Bank"),
    ("HDBANK", "Hát Đê Bank"),
    ("LPB", "Eo Pi Bank"),
    ("LPBANK", "Eo Pi Bank"),
    ("SCB", "Ét Cê Bê"),
    ("NCB", "En Cê Bê"),
    ("PGB", "Pê Gờ Bank"),
    ("CAKE", "Cake"),
    ("CAKE BY VPBANK", "Cake"),
    ("MOMO", "MoMo"),
    ("VCB", "Vietcombank"),
    ("TCB", "Techcombank"),
    ("ICB", "VietinBank"),
    ("STB", "Sacombank"),
    ("VBA", "Agribank"),
];

fn read_three_digits(num: u64, show_zero_hundreds: bool) -> String {
    let hundreds = (num / 100) as usize;
    let tens = ((num % 100) / 10) as usize;
    let ones = (num % 10) as usize;
    let mut parts: Vec<String> = Vec::new();

    if hundreds > 0 || show_zero_hundreds {
        parts.push(format!("{} trăm", DIGITS[hundreds]));
    }

    if tens == 0 {
        if ones > 0 {
            if hundreds > 0 || show_zero_hundreds {
                parts.push("linh".to_string());
            }
            parts.push(DIGITS[ones].to_string());
        }
    } else if tens == 1 {
        parts.push("mười".to_string());
        if ones == 5 {
            parts.push("lăm".to_string());
        } else if ones > 0 {
            parts.push(DIGITS[ones].to_string());
        }
    } else {
        parts.push(format!("{} mươi", DIGITS[tens]));
        if ones == 1 {
            parts.push("mốt".to_string());
        } else if ones == 5 {
            parts.push("lăm".to_string());
        } else if ones > 0 {
            parts.push(DIGITS[ones].to_string());
        }
    }

    parts.join(" ").trim().to_string()
}

pub fn amount_to_vietnamese_words(raw_amount: i64) -> String {
    if raw_amount == 0 {
        return "không đồng".to_string();
    }
    let is_negative = raw_amount < 0;
    let mut remaining = raw_amount.unsigned_abs();
    let mut groups = Vec::new();
    while remaining > 0 {
        groups.push(remaining % 1000);
        remaining /= 1000;
    }

    let mut parts = Vec::new();
    for idx in (0..groups.len()).rev() {
        let grp = groups[idx];
        let has_higher = idx < groups.len() - 1;
        if grp > 0 {
            let words = read_three_digits(grp, has_higher);
            let unit_index = if idx > 0 && idx % 3 == 0 {
                3
            } else {
                idx % 3
            };
            let unit = SCALE_UNITS[unit_index];
            if unit.is_empty() {
                parts.push(words);
            } else {
                parts.push(format!("{words} {unit}"));
            }
        } else if idx > 0 && idx % 3 == 0 && groups[idx..].iter().any(|&v| v > 0) {
            parts.push("tỷ".to_string());
        }
    }

    let joined = parts.join(" ");
    let collapsed: String = joined.split_whitespace().collect::<Vec<_>>().join(" ");
    let phrase = format!("{collapsed} đồng");
    if is_negative {
        format!("âm {phrase}")
    } else {
        phrase
    }
}

pub fn spoken_bank_name(raw: &str) -> String {
    let clean = raw.trim();
    if clean.is_empty() {
        return String::new();
    }
    let upper = clean.to_uppercase();
    for &(k, v) in &SPOKEN_BANK_MAP {
        if k == upper {
            return v.to_string();
        }
    }
    clean.to_string()
}

pub fn spoken_order_code(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .map(|c| c.to_string())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn build_transaction_speech_text(
    tx: &TransactionRecord,
    include_bank: bool,
    include_order: bool,
) -> String {
    build_transaction_speech_text_fields(
        tx.amount,
        tx.transaction_type,
        &tx.bank_name,
        tx.order_id.as_deref(),
        include_bank,
        include_order,
    )
}

pub fn build_transaction_speech_text_fields(
    amount: i64,
    tx_type: TransactionDirection,
    bank_name: &str,
    order_id: Option<&str>,
    include_bank: bool,
    include_order: bool,
) -> String {
    let words = amount_to_vietnamese_words(amount);
    let (verb, prep) = match tx_type {
        TransactionDirection::Debit => ("Đã chi", "từ"),
        TransactionDirection::Credit => ("Đã nhận", "vào"),
    };
    let mut sentence = format!("{verb} {words}");
    let clean_bank = bank_name.trim();
    if include_bank && !clean_bank.is_empty() {
        sentence.push_str(&format!(" {prep} {clean_bank}"));
    }
    if include_order {
        if let Some(oid) = order_id.map(str::trim).filter(|s| !s.is_empty()) {
            sentence.push_str(&format!(", mã đơn {oid}"));
        }
    }
    sentence
}

pub fn build_transaction_tts_prompt(
    tx: &TransactionRecord,
    include_bank: bool,
    include_order: bool,
) -> String {
    build_transaction_tts_prompt_fields(
        tx.amount,
        tx.transaction_type,
        &tx.bank_name,
        tx.order_id.as_deref(),
        include_bank,
        include_order,
    )
}

pub fn build_transaction_tts_prompt_fields(
    amount: i64,
    tx_type: TransactionDirection,
    bank_name: &str,
    order_id: Option<&str>,
    include_bank: bool,
    include_order: bool,
) -> String {
    let words = amount_to_vietnamese_words(amount);
    let (verb, prep) = match tx_type {
        TransactionDirection::Debit => ("Đã chi", "từ"),
        TransactionDirection::Credit => ("Đã nhận", "vào"),
    };
    let mut sentence = format!("{verb} {words}");
    let clean_bank = bank_name.trim();
    if include_bank && !clean_bank.is_empty() {
        sentence.push_str(&format!(" {prep} {}", spoken_bank_name(clean_bank)));
    }
    if include_order {
        if let Some(oid) = order_id.map(str::trim).filter(|s| !s.is_empty()) {
            sentence.push_str(&format!(", mã đơn {}", spoken_order_code(oid)));
        }
    }
    sentence
}

pub fn clean_text_for_speech(raw: &str) -> String {
    static STYLE_RE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static PUNCT_SPACE_RE: OnceLock<Regex> = OnceLock::new();

    let style_re = STYLE_RE.get_or_init(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").unwrap());
    let script_re = SCRIPT_RE.get_or_init(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").unwrap());
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").unwrap());
    let punct_re = PUNCT_SPACE_RE.get_or_init(|| Regex::new(r"\s+([.,!?;:])").unwrap());

    let s1 = style_re.replace_all(raw, " ");
    let s2 = script_re.replace_all(&s1, " ");
    let s3 = tag_re.replace_all(&s2, " ");
    let s4 = punct_re.replace_all(&s3, "$1");
    s4.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn split_overlong_clause(text: &str, max_len: usize) -> Vec<String> {
    let max_len = max_len.max(1);
    let mut out = Vec::new();
    let mut remaining = text.trim().to_string();

    while remaining.chars().count() > max_len {
        let chars: Vec<char> = remaining.chars().collect();
        let min_scan = (max_len * 45) / 100;
        let mut split_idx: Option<usize> = None;

        for i in (min_scan..=max_len.min(chars.len() - 1)).rev() {
            let ch = chars[i];
            if ch == ' ' {
                split_idx = Some(i);
                break;
            }
            if matches!(ch, ',' | '.' | ';' | ':' | '!' | '?') && i < max_len {
                split_idx = Some(i + 1);
                break;
            }
        }
        let idx = split_idx.filter(|&x| x > 0).unwrap_or(max_len);
        let head: String = chars[..idx].iter().collect();
        let head_trimmed = head.trim().to_string();
        if !head_trimmed.is_empty() {
            out.push(head_trimmed);
        }
        let tail: String = chars[idx..].iter().collect();
        remaining = tail.trim().to_string();
    }
    if !remaining.is_empty() {
        out.push(remaining);
    }
    out
}

pub fn segment_vietnamese_sentences(raw: &str, max_chunk_len: usize) -> Vec<String> {
    let clean = clean_text_for_speech(raw);
    if clean.is_empty() {
        return Vec::new();
    }
    let max_len = if max_chunk_len == 0 { 220 } else { max_chunk_len };

    // Split after sentence-ending punctuation followed by whitespace (no lookbehind in regex-lite)
    static SENT_BOUND_RE: OnceLock<Regex> = OnceLock::new();
    let re = SENT_BOUND_RE.get_or_init(|| Regex::new(r"[.!?…]\s+").unwrap());
    let mut base_sentences = Vec::new();
    let mut last = 0usize;
    for m in re.find_iter(&clean) {
        let punct_char_len = clean[m.start()..m.end()]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        let end_of_punct = m.start() + punct_char_len;
        let seg = clean[last..end_of_punct].trim();
        if !seg.is_empty() {
            base_sentences.push(seg.to_string());
        }
        last = m.end();
    }
    if last < clean.len() {
        let tail = clean[last..].trim();
        if !tail.is_empty() {
            base_sentences.push(tail.to_string());
        }
    }

    let mut out = Vec::new();
    for s in base_sentences {
        if s.chars().count() <= max_len {
            out.push(s);
        } else {
            out.extend(split_overlong_clause(&s, max_len));
        }
    }
    out
}

pub fn segment_vietnamese_chunks(raw: &str, max_chunk_len: usize) -> Vec<String> {
    let max_len = if max_chunk_len == 0 { 180 } else { max_chunk_len };
    let sentences = segment_vietnamese_sentences(raw, max_len);
    if sentences.len() <= 1 {
        return sentences;
    }

    let mut chunks = Vec::new();
    let mut current = String::new();
    for sentence in sentences {
        if current.is_empty() {
            current = sentence;
            continue;
        }
        let candidate_len = current.chars().count() + 1 + sentence.chars().count();
        if candidate_len > max_len {
            chunks.push(current);
            current = sentence;
        } else {
            current.push(' ');
            current.push_str(&sentence);
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}
