pub mod ai_classifier;
pub mod account_aliases;
pub mod banks;
pub mod catalog;
pub mod crypto;
pub mod db;
pub mod deeplinks;
pub mod dispatcher;
pub mod halftone;
pub mod mail;
pub mod mcp;
pub mod mcp_widgets;
pub mod mime;
pub mod oauth;
pub mod open_api;
pub mod openai_compat;
pub mod parser;
pub mod pipeline;
pub mod push_security;
pub mod qr_png;
pub mod ssrf;
pub mod types;
pub mod universal_parser;
pub mod version;
pub mod vietqr;
pub mod vn_speech;

/// Case-insensitive ASCII prefix strip that never slices inside a multi-byte UTF-8 character.
pub fn strip_ascii_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        s.get(prefix.len()..)
    } else {
        None
    }
}

pub fn matches_if_none_match(header: Option<&str>, etag: &str) -> bool {
    let Some(h) = header else {
        return false;
    };
    let trimmed = h.trim();
    if trimmed == "*" {
        return true;
    }
    let normalize = |t: &str| -> String {
        let s = t.trim();
        strip_ascii_prefix_ci(s, "W/").unwrap_or(s).to_string()
    };
    let target = normalize(etag);
    trimmed.split(',').any(|part| normalize(part) == target)
}
