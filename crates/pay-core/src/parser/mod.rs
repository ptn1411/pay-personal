pub mod banks;
pub mod filters;

pub use filters::{
    decode_html_entities, default_custom_prefixes, extract_forward_confirmation,
    extract_html_table_key_values, extract_order_id, html_to_clean_text,
    is_explicit_non_transaction_notice, normalize_key, normalize_push_notification_text,
    parse_numeric_vnd, split_notification_batch, strip_noise_for_bank_parsing, to_nfc,
};

use crate::types::ParsedTransactionResult;
use regex_lite::Regex;
use std::sync::OnceLock;

pub fn parse_bank_email(
    from: &str,
    subject: &str,
    text: Option<&str>,
    html: Option<&str>,
    custom_prefixes: Option<&[String]>,
) -> ParsedTransactionResult {
    let from = to_nfc(Some(from));
    let subject = to_nfc(Some(subject));
    let html = to_nfc(html);
    let text = to_nfc(text);
    let prefixes_owned;
    let prefixes = match custom_prefixes {
        Some(p) => p,
        None => {
            prefixes_owned = default_custom_prefixes();
            &prefixes_owned
        }
    };

    let header_probe = format!("{from} {subject}").to_lowercase();
    let body_src = if !text.is_empty() {
        text.clone()
    } else {
        html_to_clean_text(&html)
    };
    let body_probe = body_src.chars().take(800).collect::<String>()
        .replace(['\u{00a0}', '\u{202f}'], " ").to_lowercase();

    if header_probe.contains("cake.vn")
        || header_probe.contains("[cake]")
        || body_probe.contains("cake by vpbank")
    {
        let cake_res = banks::parse_cake_email(&html, &text, prefixes);
        if cake_res.is_transaction {
            return cake_res;
        }
    }

    static ACB_WORD_RE: OnceLock<Regex> = OnceLock::new();
    static ACB_BODY_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static ACB_TK_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static ACB_TK_VND_RE: OnceLock<Regex> = OnceLock::new();
    let acb_word_re = ACB_WORD_RE.get_or_init(|| Regex::new(r"\bacb\b").unwrap());
    let acb_prefix_re = ACB_BODY_PREFIX_RE.get_or_init(|| Regex::new(r"(?m)^\s*acb\s*:").unwrap());
    let acb_tk_prefix_re = ACB_TK_PREFIX_RE.get_or_init(|| Regex::new(r"\bacb\s*:\s*tk\b").unwrap());
    let acb_tk_re = ACB_TK_VND_RE
        .get_or_init(|| Regex::new(r"\btk\s+[0-9x*]{6,19}\s*\(\s*vnd\s*\)\s*[+-]").unwrap());
    if header_probe.contains("acb.com.vn")
        || acb_word_re.is_match(&header_probe)
        || body_probe.contains("acb trân trọng thông báo")
        || acb_prefix_re.is_match(&body_probe)
        || acb_tk_prefix_re.is_match(&body_probe)
        || acb_tk_re.is_match(&body_probe)
    {
        let acb_res = banks::parse_acb_email(&html, &text, prefixes);
        if acb_res.is_transaction {
            return acb_res;
        }
    }

    static TIMO_WORD_RE: OnceLock<Regex> = OnceLock::new();
    let timo_word_re = TIMO_WORD_RE.get_or_init(|| Regex::new(r"\btimo\b").unwrap());
    if header_probe.contains("timo.vn")
        || timo_word_re.is_match(&header_probe)
        || body_probe.contains("timo digital bank")
    {
        let timo_res = banks::parse_timo_email(&html, &text, prefixes);
        if timo_res.is_transaction {
            return timo_res;
        }
    }

    banks::parse_generic_bank_content(&from, &subject, &html, &text, prefixes)
}

pub fn parse_bank_notification(
    sender: &str,
    subject: Option<&str>,
    text: &str,
    custom_prefixes: Option<&[String]>,
) -> ParsedTransactionResult {
    parse_bank_email(
        sender,
        subject.unwrap_or(""),
        Some(text),
        None,
        custom_prefixes,
    )
}
