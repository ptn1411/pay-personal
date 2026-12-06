use pay_core::push_security::{
    build_zone_candidates, is_valid_email_routing_domain, normalize_domain_host,
    sanitize_email_local_part,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit};

use crate::js_shims::{fetch_with_timeout, read_response_bytes_bounded};

pub struct AutoBindEmailDomainInput {
    pub domain: String,
    pub local_part: Option<String>,
    pub catch_all: bool,
    pub worker_name: Option<String>,
    pub api_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoBindEmailDomainResult {
    pub zone_id: String,
    pub zone_name: String,
    pub domain: String,
    pub email_address: String,
    pub worker_name: String,
    pub mode: String,
    pub dns_status: String,
    pub rule_id: String,
}

async fn cf_request(
    path: &str,
    api_token: &str,
    method: Method,
    body: Option<&Value>,
) -> Result<(u16, Value), String> {
    let url = format!("https://api.cloudflare.com/client/v4{path}");
    let headers = Headers::new();
    let _ = headers.set("Authorization", &format!("Bearer {api_token}"));
    let _ = headers.set("Content-Type", "application/json");

    let mut init = RequestInit::new();
    init.with_method(method);
    init.with_headers(headers);
    if let Some(b) = body {
        init.with_body(Some(JsValue::from_str(&b.to_string())));
    }

    let req = Request::new_with_init(&url, &init).map_err(|e| e.to_string())?;
    let mut resp = fetch_with_timeout(req, 15_000).await?;
    let status = resp.status_code();
    let bytes = read_response_bytes_bounded(
        &mut resp,
        256 * 1024,
        "Phản hồi từ Cloudflare API vượt quá 256 KB",
    )
    .await?;
    let data: Value = serde_json::from_slice(&bytes)
        .map_err(|_| format!("Cloudflare API trả về dữ liệu không phải JSON (HTTP {status})"))?;
    Ok((status, data))
}

fn cf_success(data: &Value) -> bool {
    data.get("success").and_then(|v| v.as_bool()) == Some(true)
}

fn format_cf_errors(data: &Value, fallback: &str) -> String {
    let msgs: Vec<&str> = data
        .get("errors")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|e| e.get("message").and_then(|m| m.as_str()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if msgs.is_empty() {
        fallback.to_string()
    } else {
        msgs.join("; ")
    }
}

pub async fn auto_bind_cloudflare_email_domain(
    input: AutoBindEmailDomainInput,
) -> Result<AutoBindEmailDomainResult, String> {
    let domain = normalize_domain_host(&input.domain);
    if !is_valid_email_routing_domain(&domain) {
        return Err("Tên miền không hợp lệ (VD: tenmien.com hoặc notify.tenmien.com)".to_string());
    }

    let token = input.api_token.trim();
    if token.len() < 20 {
        return Err(
            "Thiếu Cloudflare API Token (cần quyền Zone:Read, DNS:Edit và Email Routing Rules:Edit)"
                .to_string(),
        );
    }

    let worker_name = input
        .worker_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("pay-personal")
        .to_string();
    let catch_all = input.catch_all;
    let clean_local = sanitize_email_local_part(input.local_part.as_deref());
    if !catch_all && clean_local.is_empty() {
        return Err("Tên hộp thư (phần trước @) không hợp lệ (VD: pay, nganhang)".to_string());
    }

    // 1. Find active Zone in Cloudflare (supports root domain & subdomain)
    let candidates = build_zone_candidates(&domain);
    let mut matched_zone_id: Option<String> = None;
    let mut matched_zone_name: Option<String> = None;
    for candidate in &candidates {
        let encoded: String = url::form_urlencoded::byte_serialize(candidate.as_bytes()).collect();
        let (status, z_data) = cf_request(
            &format!("/zones?name={encoded}&status=active"),
            token,
            Method::Get,
            None,
        )
        .await?;
        if !cf_success(&z_data) {
            return Err(format_cf_errors(
                &z_data,
                &format!("Không kiểm tra được Zone trên Cloudflare (HTTP {status})"),
            ));
        }
        if let Some(first) = z_data
            .get("result")
            .and_then(|r| r.as_array())
            .and_then(|a| a.first())
        {
            if let (Some(zid), Some(zname)) = (
                first.get("id").and_then(|v| v.as_str()),
                first.get("name").and_then(|v| v.as_str()),
            ) {
                matched_zone_id = Some(zid.to_string());
                matched_zone_name = Some(zname.to_string());
                break;
            }
        }
    }

    let (Some(zone_id), Some(zone_name)) = (matched_zone_id, matched_zone_name) else {
        return Err(format!(
            "Không tìm thấy tên miền \"{domain}\" (hoặc zone cha) đang Active trong tài khoản Cloudflare của API Token này."
        ));
    };

    // 2. Ensure Email Routing & MX/SPF DNS records are enabled on the domain/subdomain
    let dns_body = serde_json::json!({ "name": domain });
    let (_, dns_data) = cf_request(
        &format!("/zones/{zone_id}/email/routing/dns"),
        token,
        Method::Post,
        Some(&dns_body),
    )
    .await?;

    let dns_status = if !cf_success(&dns_data) {
        let err_msg = format_cf_errors(&dns_data, "");
        let (_, status_data) = cf_request(
            &format!("/zones/{zone_id}/email/routing"),
            token,
            Method::Get,
            None,
        )
        .await?;
        let enabled = status_data
            .pointer("/result/enabled")
            .and_then(|v| v.as_bool())
            == Some(true);
        if enabled {
            status_data
                .pointer("/result/status")
                .and_then(|v| v.as_str())
                .unwrap_or("already_enabled")
                .to_string()
        } else {
            let lower_err = err_msg.to_ascii_lowercase();
            if lower_err.contains("already")
                || lower_err.contains("exists")
                || lower_err.contains("enabled")
                || lower_err.contains("configured")
            {
                "already_enabled".to_string()
            } else {
                return Err(if err_msg.is_empty() {
                    format!("Không bật được Email Routing DNS cho {domain}")
                } else {
                    err_msg
                });
            }
        }
    } else {
        dns_data
            .pointer("/result/status")
            .and_then(|v| v.as_str())
            .unwrap_or("enabled")
            .to_string()
    };

    // 3. Idempotent Catch-All OR Literal Rule targeting Worker
    if catch_all {
        let catch_body = serde_json::json!({
            "name": format!("Pay Personal Catch-All ({domain})"),
            "enabled": true,
            "matchers": [{ "type": "all" }],
            "actions": [{ "type": "worker", "value": [worker_name] }],
        });
        let (_, catch_data) = cf_request(
            &format!("/zones/{zone_id}/email/routing/rules/catch_all"),
            token,
            Method::Put,
            Some(&catch_body),
        )
        .await?;
        if !cf_success(&catch_data) || catch_data.get("result").is_none_or(|r| r.is_null()) {
            return Err(format_cf_errors(
                &catch_data,
                "Không cập nhật được rule Catch-All sang Worker",
            ));
        }
        let rule_id = catch_data
            .pointer("/result/id")
            .and_then(|v| v.as_str())
            .unwrap_or("catch_all")
            .to_string();
        return Ok(AutoBindEmailDomainResult {
            zone_id,
            zone_name,
            email_address: format!("*@{domain}"),
            domain,
            worker_name,
            mode: "catch_all".to_string(),
            dns_status,
            rule_id,
        });
    }

    let target_email = format!("{clean_local}@{domain}");
    let (_, list_data) = cf_request(
        &format!("/zones/{zone_id}/email/routing/rules?per_page=50"),
        token,
        Method::Get,
        None,
    )
    .await?;
    if !cf_success(&list_data) {
        return Err(format_cf_errors(
            &list_data,
            "Không đọc được danh sách Email Routing Rules hiện tại",
        ));
    }

    let existing_rule_id = list_data
        .get("result")
        .and_then(|r| r.as_array())
        .and_then(|rules| {
            rules.iter().find_map(|rule| {
                let matched = rule
                    .get("matchers")
                    .and_then(|m| m.as_array())
                    .is_some_and(|matchers| {
                        matchers.iter().any(|m| {
                            m.get("type").and_then(|v| v.as_str()) == Some("literal")
                                && m.get("field").and_then(|v| v.as_str()) == Some("to")
                                && m.get("value")
                                    .and_then(|v| v.as_str())
                                    .is_some_and(|v| v.eq_ignore_ascii_case(&target_email))
                        })
                    });
                if matched {
                    rule.get("id")
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string)
                } else {
                    None
                }
            })
        });

    let rule_body = serde_json::json!({
        "name": format!("Pay Personal Auto ({target_email})"),
        "enabled": true,
        "matchers": [{ "type": "literal", "field": "to", "value": target_email }],
        "actions": [{ "type": "worker", "value": [worker_name] }],
    });

    if let Some(existing_id) = existing_rule_id {
        let (_, upd_data) = cf_request(
            &format!("/zones/{zone_id}/email/routing/rules/{existing_id}"),
            token,
            Method::Put,
            Some(&rule_body),
        )
        .await?;
        if !cf_success(&upd_data) || upd_data.get("result").is_none_or(|r| r.is_null()) {
            return Err(format_cf_errors(
                &upd_data,
                &format!("Không cập nhật được rule cho {target_email}"),
            ));
        }
        let rule_id = upd_data
            .pointer("/result/id")
            .and_then(|v| v.as_str())
            .unwrap_or(&existing_id)
            .to_string();
        return Ok(AutoBindEmailDomainResult {
            zone_id,
            zone_name,
            domain,
            email_address: target_email,
            worker_name,
            mode: "updated".to_string(),
            dns_status,
            rule_id,
        });
    }

    let (_, create_data) = cf_request(
        &format!("/zones/{zone_id}/email/routing/rules"),
        token,
        Method::Post,
        Some(&rule_body),
    )
    .await?;
    if !cf_success(&create_data) || create_data.get("result").is_none_or(|r| r.is_null()) {
        return Err(format_cf_errors(
            &create_data,
            &format!("Không tạo được Email Routing rule cho {target_email}"),
        ));
    }
    let rule_id = create_data
        .pointer("/result/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(AutoBindEmailDomainResult {
        zone_id,
        zone_name,
        domain,
        email_address: target_email,
        worker_name,
        mode: "created".to_string(),
        dns_status,
        rule_id,
    })
}
