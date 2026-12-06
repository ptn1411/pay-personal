use crate::ssrf::assert_allowed_webhook_url;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedOpenAiEndpoints {
    pub origin: String,
    pub hostname: String,
    pub base_path: String,
    pub chat_completions_url: String,
    pub models_url: String,
}

/// Validates an OpenAI-compatible Base URL against SSRF/HTTPS/credential rules
/// and derives canonical `/chat/completions` and `/models` URLs.
pub fn resolve_open_ai_endpoints(
    raw_base_url: &str,
    allow_local: bool,
) -> Result<ResolvedOpenAiEndpoints, String> {
    let url = assert_allowed_webhook_url(raw_base_url, allow_local)?;
    let origin = url.origin().ascii_serialization();
    let hostname = url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();

    let mut pathname = url.path().trim_end_matches('/').to_string();
    let lower = pathname.to_ascii_lowercase();
    if lower.ends_with("/chat/completions") {
        let new_len = pathname.len() - "/chat/completions".len();
        pathname.truncate(new_len);
    } else if lower.ends_with("/models") {
        let new_len = pathname.len() - "/models".len();
        pathname.truncate(new_len);
    }
    if pathname.is_empty() {
        pathname = "/v1".to_string();
    }

    Ok(ResolvedOpenAiEndpoints {
        chat_completions_url: format!("{origin}{pathname}/chat/completions"),
        models_url: format!("{origin}{pathname}/models"),
        origin,
        hostname,
        base_path: pathname,
    })
}

pub fn is_masked_secret_placeholder(val: &str) -> bool {
    val.contains("••••")
}

pub fn mask_secret_preview(secret: &str) -> String {
    let clean = secret.trim();
    if clean.is_empty() {
        return String::new();
    }
    if clean.chars().count() <= 8 {
        return "••••••••".to_string();
    }
    let start: String = clean.chars().take(3).collect();
    let end: String = clean
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{start}••••••••{end}")
}

/// Resolves a secret bound to a remote service origin while blocking credential
/// exfiltration across origins when the caller omits or passes a masked placeholder.
pub fn resolve_origin_bound_secret(
    stored_url: &str,
    stored_secret: &str,
    target_url: &str,
    submitted_secret: Option<&str>,
    allow_local: bool,
    secret_label: &str,
) -> Result<(bool, String), String> {
    let old_origin = if stored_url.trim().is_empty() {
        None
    } else {
        assert_allowed_webhook_url(stored_url.trim(), allow_local)
            .ok()
            .map(|u| u.origin().ascii_serialization())
    };
    let new_origin = if target_url.trim().is_empty() {
        None
    } else {
        Some(
            assert_allowed_webhook_url(target_url.trim(), allow_local)?
                .origin()
                .ascii_serialization(),
        )
    };
    let cross_origin_with_stored = !stored_secret.trim().is_empty()
        && new_origin.is_some()
        && new_origin != old_origin;

    let Some(sub) = submitted_secret else {
        if cross_origin_with_stored {
            return Err(format!(
                "Khi đổi tên miền URL đích, vui lòng nhập lại {secret_label} tương ứng để bảo mật khoá hiện tại"
            ));
        }
        return Ok((false, stored_secret.to_string()));
    };

    let clean = sub.trim();
    if is_masked_secret_placeholder(clean) {
        if cross_origin_with_stored {
            return Err(format!(
                "Khi đổi tên miền URL đích, vui lòng nhập lại {secret_label} tương ứng để bảo mật khoá hiện tại"
            ));
        }
        return Ok((false, stored_secret.to_string()));
    }
    if clean.is_empty() {
        return Ok((true, String::new()));
    }
    if clean.len() > 512 || clean.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!(
            "{secret_label} không hợp lệ (không được chứa khoảng trắng hoặc ký tự điều khiển)"
        ));
    }
    Ok((true, clean.to_string()))
}

pub fn resolve_submitted_ai_api_key(
    stored_base_url: &str,
    stored_api_key: &str,
    target_base_url: &str,
    submitted_api_key: Option<&str>,
    allow_local: bool,
) -> Result<(bool, String), String> {
    resolve_origin_bound_secret(
        stored_base_url,
        stored_api_key,
        target_base_url,
        submitted_api_key,
        allow_local,
        "API Key AI",
    )
}

pub fn redact_key_from_text(text: &str, api_key: Option<&str>) -> String {
    let clean = api_key.map(str::trim).unwrap_or("");
    if clean.len() < 6 {
        return text.to_string();
    }
    text.replace(clean, "***")
}

pub fn strip_think_tags(raw: &str) -> String {
    static THINK_RE: OnceLock<Regex> = OnceLock::new();
    let re = THINK_RE.get_or_init(|| Regex::new(r"(?is)<think>.*?</think>").unwrap());
    re.replace_all(raw, " ").trim().to_string()
}

pub fn extract_open_ai_text_and_json(raw: &Value) -> (String, Option<Map<String, Value>>) {
    let mut raw_text = String::new();

    match raw {
        Value::String(s) => raw_text = s.clone(),
        Value::Object(obj) => {
            let msg_content = obj
                .get("choices")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("content"));

            if let Some(Value::String(s)) = msg_content {
                raw_text = s.clone();
            } else if let Some(Value::Array(parts)) = msg_content {
                let collected: Vec<String> = parts
                    .iter()
                    .filter_map(|p| match p {
                        Value::String(s) if !s.is_empty() => Some(s.clone()),
                        Value::Object(po) => po
                            .get("text")
                            .and_then(|t| t.as_str())
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string),
                        _ => None,
                    })
                    .collect();
                raw_text = collected.join("\n");
            } else if let Some(s) = obj
                .get("choices")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|c| c.get("text"))
                .and_then(|t| t.as_str())
            {
                raw_text = s.to_string();
            } else if let Some(resp_val) = obj.get("response") {
                if let Some(s) = resp_val.as_str() {
                    raw_text = s.to_string();
                } else if let Some(resp_obj) = resp_val.as_object() {
                    return (
                        serde_json::to_string(resp_obj).unwrap_or_default(),
                        Some(resp_obj.clone()),
                    );
                }
            } else if obj.contains_key("is_transaction")
                || obj.contains_key("amount")
                || obj.contains_key("items")
            {
                return (
                    serde_json::to_string(obj).unwrap_or_default(),
                    Some(obj.clone()),
                );
            }
        }
        _ => {}
    }

    let trimmed = strip_think_tags(&raw_text);
    if trimmed.is_empty() {
        return (String::new(), None);
    }

    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    let fence_re = FENCE_RE
        .get_or_init(|| Regex::new(r"(?is)```(?:json)?\s*(.*?)\s*```").unwrap());
    let candidate = fence_re
        .captures(&trimmed)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim())
        .unwrap_or(trimmed.as_str());

    if let Ok(Value::Object(direct)) = serde_json::from_str::<Value>(candidate) {
        return (trimmed, Some(direct));
    }

    if let (Some(start), Some(end)) = (candidate.find('{'), candidate.rfind('}')) {
        if end > start {
            if let Ok(Value::Object(sliced)) =
                serde_json::from_str::<Value>(&candidate[start..=end])
            {
                return (trimmed, Some(sliced));
            }
        }
    }

    (trimmed, None)
}

pub fn build_upstream_http_error_message(
    status: u16,
    body_text: &str,
    api_key: Option<&str>,
) -> String {
    let parsed_obj = serde_json::from_str::<Value>(body_text)
        .ok()
        .and_then(|v| v.as_object().cloned());
    let raw_err_msg = parsed_obj
        .as_ref()
        .and_then(|obj| {
            if let Some(s) = obj.get("error").and_then(|e| e.as_str()) {
                Some(s.to_string())
            } else if let Some(msg) = obj
                .get("error")
                .and_then(|e| e.as_object())
                .and_then(|eo| eo.get("message"))
                .and_then(|m| m.as_str())
            {
                Some(msg.to_string())
            } else {
                obj.get("message")
                    .and_then(|m| m.as_str())
                    .map(ToString::to_string)
            }
        })
        .unwrap_or_else(|| body_text.to_string());

    let collapsed: String = raw_err_msg.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean_detail: String = redact_key_from_text(&collapsed, api_key)
        .chars()
        .take(160)
        .collect();
    let suffix = if clean_detail.is_empty() {
        String::new()
    } else {
        format!(": {clean_detail}")
    };

    match status {
        401 | 403 => format!("API Key không hợp lệ hoặc bị từ chối ({status}){suffix}"),
        404 => format!("Không tìm thấy đường dẫn hoặc model AI (404){suffix}"),
        429 => format!("API AI đã chạm giới hạn tần suất / hết hạn mức (429){suffix}"),
        _ => format!("API AI trả về lỗi HTTP {status}{suffix}"),
    }
}

pub fn parse_openai_models_response(json: &Value, hostname: &str) -> Vec<String> {
    let raw_list = json
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| json.get("models").and_then(|v| v.as_array()))
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let is_gemini = hostname.eq_ignore_ascii_case("generativelanguage.googleapis.com");
    let mut models = Vec::new();
    let mut seen = HashSet::new();

    for entry in raw_list {
        let Some(item) = entry.as_object() else {
            continue;
        };
        let raw_id = item
            .get("id")
            .and_then(|v| v.as_str())
            .or_else(|| item.get("name").and_then(|v| v.as_str()))
            .map(str::trim)
            .unwrap_or("");
        if raw_id.is_empty() {
            continue;
        }
        let id = if is_gemini {
            raw_id.strip_prefix("models/").unwrap_or(raw_id)
        } else {
            raw_id
        };
        if seen.insert(id.to_string()) {
            models.push(id.to_string());
            if models.len() >= 120 {
                break;
            }
        }
    }
    models
}
