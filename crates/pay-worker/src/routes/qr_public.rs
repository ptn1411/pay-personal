use axum::body::Body;
use axum::extract::{Query, State};
use http::{header, HeaderMap, Method, Response, StatusCode, Uri};
use pay_core::banks::{find_bank, VietQrBank, VIETQR_BANKS};
use pay_core::crypto::sha256_hex;
use pay_core::db::{get_settings, list_bank_accounts, resolve_runtime_secrets};
use pay_core::deeplinks::BANK_APP_DEEPLINKS;
use pay_core::matches_if_none_match;
use pay_core::qr_png::{render_vietqr_png, render_vietqr_svg, RenderVietQrPngOptions};
use pay_core::types::{PublicLegalFeatures, PublicLegalInfo, QrStudioTemplate};
use pay_core::vietqr::{generate_vietqr_payload, normalize_account_number, VietQrPayloadParams};
use std::collections::HashMap;

use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, get_edge_cache, now_iso};
use crate::middleware::{
    apply_security_headers, error_json, json_response, request_origin, resolve_admin_auth,
};
use crate::router::AppState;

struct ResolvedQrAccount {
    bank: &'static VietQrBank,
    account_number: String,
    account_holder: String,
    is_admin: bool,
    is_owned_account: bool,
}

async fn resolve_qr_account_for_request(
    state: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    bank_param: &str,
    acc_param: &str,
    allow_default_fallback: bool,
) -> Result<ResolvedQrAccount, Response<Body>> {
    let Ok(d1_raw) = state.env.d1() else {
        return Err(error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Lỗi máy chủ nội bộ",
        ));
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;

    let accounts = list_bank_accounts(&db, &now)
        .await
        .map_err(|_| error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"))?;
    let secrets = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng)
        .await
        .map_err(|_| error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"))?;
    let (origin, _) = request_origin(uri, headers);
    let is_admin =
        resolve_admin_auth(method, headers, &origin, &db, &state.env, &secrets, None)
            .await
            .authenticated;

    let mut resolved_acc = normalize_account_number(Some(acc_param));
    let mut resolved_holder = String::new();
    let mut bank = if bank_param.is_empty() {
        None
    } else {
        find_bank(Some(bank_param))
    };

    if resolved_acc.is_empty() {
        if !allow_default_fallback {
            return Err(error_json(
                StatusCode::BAD_REQUEST,
                "Thiếu hoặc sai tham số bank / acc hợp lệ",
            ));
        }
        let preferred = bank
            .and_then(|b| {
                accounts.iter().find(|a| {
                    find_bank(Some(&a.bank_code))
                        .map(|fb| fb.code)
                        .unwrap_or(&a.bank_code)
                        .eq_ignore_ascii_case(b.code)
                })
            })
            .or_else(|| accounts.iter().find(|a| a.is_default))
            .or_else(|| accounts.first());

        let Some(pref) = preferred else {
            return Err(error_json(
                StatusCode::BAD_REQUEST,
                "Chưa cấu hình tài khoản ngân hàng nhận tiền trong shop",
            ));
        };
        resolved_acc = normalize_account_number(Some(&pref.account_number));
        resolved_holder = pref.account_holder.clone();
        if bank.is_none() {
            bank = find_bank(Some(&pref.bank_code));
        }
    } else if bank.is_none() {
        if !allow_default_fallback {
            return Err(error_json(
                StatusCode::BAD_REQUEST,
                "Thiếu hoặc sai tham số bank / acc hợp lệ",
            ));
        }
        if let Some(matched) = accounts
            .iter()
            .find(|a| normalize_account_number(Some(&a.account_number)) == resolved_acc)
        {
            bank = find_bank(Some(&matched.bank_code));
            resolved_holder = matched.account_holder.clone();
        }
    } else if let Some(b) = bank {
        if let Some(matched) = accounts.iter().find(|a| {
            normalize_account_number(Some(&a.account_number)) == resolved_acc
                && find_bank(Some(&a.bank_code))
                    .map(|fb| fb.code)
                    .unwrap_or(&a.bank_code)
                    .eq_ignore_ascii_case(b.code)
        }) {
            resolved_holder = matched.account_holder.clone();
        }
    }

    let Some(resolved_bank) = bank else {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "Thiếu hoặc sai tham số bank / acc hợp lệ",
        ));
    };
    if !(4..=24).contains(&resolved_acc.len())
        || !resolved_acc.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "Thiếu hoặc sai tham số bank / acc hợp lệ",
        ));
    }

    let is_owned_account = accounts.iter().any(|a| {
        normalize_account_number(Some(&a.account_number)) == resolved_acc
            && find_bank(Some(&a.bank_code))
                .map(|fb| fb.code)
                .unwrap_or(&a.bank_code)
                .eq_ignore_ascii_case(resolved_bank.code)
    });

    if !is_admin && !is_owned_account {
        return Err(error_json(
            StatusCode::FORBIDDEN,
            "Số tài khoản chưa được đăng ký trong cấu hình shop của bạn",
        ));
    }

    Ok(ResolvedQrAccount {
        bank: resolved_bank,
        account_number: resolved_acc,
        account_holder: resolved_holder,
        is_admin,
        is_owned_account,
    })
}

fn cache_hit_response(
    cached: worker::Response,
    cache_control: &str,
    etag: &str,
) -> Option<Response<Body>> {
    let mut http_res: Response<Body> = cached.into();
    let headers = http_res.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_str(cache_control).ok()?,
    );
    headers.insert(header::ETAG, header::HeaderValue::from_str(etag).ok()?);
    headers.insert("x-edge-cache", header::HeaderValue::from_static("HIT"));
    headers.insert(
        "cross-origin-resource-policy",
        header::HeaderValue::from_static("cross-origin"),
    );
    apply_security_headers(headers);
    Some(http_res)
}

async fn store_bytes_in_edge_cache(
    cache: &worker::Cache,
    cache_key: &str,
    bytes: &[u8],
    content_type: &str,
    ttl_sec: u32,
) {
    let Ok(mut resp) = worker::Response::from_bytes(bytes.to_vec()) else {
        return;
    };
    let headers = resp.headers_mut();
    let _ = headers.set("Content-Type", content_type);
    let _ = headers.set("Cache-Control", &format!("public, max-age={ttl_sec}"));
    let _ = cache.put(cache_key, resp).await;
}

#[worker::send]
pub async fn get_public_legal(State(state): State<AppState>) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(settings) = get_settings(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let shop_name_trimmed = settings.shop_name.trim().to_string();
    let app_title = if shop_name_trimmed.is_empty() {
        state.env.app_title()
    } else {
        shop_name_trimmed.clone()
    };

    let legal = PublicLegalInfo {
        app_title,
        shop_name: shop_name_trimmed,
        shop_tax_id: settings.shop_tax_id.trim().to_string(),
        shop_address: settings.shop_address.trim().to_string(),
        shop_phone: settings.shop_phone.trim().to_string(),
        shop_email: settings.shop_email.trim().to_string(),
        shop_refund_policy: settings.shop_refund_policy.trim().to_string(),
        checkout_tax_note: settings.checkout_tax_note.trim().to_string(),
        policy_version: "1.0".to_string(),
        features: PublicLegalFeatures {
            ai_enabled: settings.ai_fallback_enabled || state.env.ai_bound(),
            ai_custom_provider: matches!(
                settings.ai_provider,
                pay_core::types::AiProviderMode::OpenaiCompatible
            ) && !settings.ai_custom_base_url.trim().is_empty(),
            telegram_enabled: settings.telegram_enabled
                && !settings.telegram_bot_token.trim().is_empty()
                && !settings.telegram_chat_id.trim().is_empty(),
            google_auth_enabled: settings.google_auth_enabled
                && !settings.google_client_id.trim().is_empty(),
            mcp_enabled: settings.mcp_enabled,
            turnstile_enabled: state.env.str_opt("TURNSTILE_SITE_KEY").is_some()
                && state.env.str_opt("TURNSTILE_SECRET_KEY").is_some(),
        },
    };

    json_response(&serde_json::json!({ "data": legal }), StatusCode::OK, &[])
}

#[worker::send]
pub async fn get_banks(headers: HeaderMap) -> Response<Body> {
    let etag = format!(
        "\"banks-v1-{}-{}\"",
        VIETQR_BANKS.len(),
        BANK_APP_DEEPLINKS.len()
    );
    let cache_ctrl = "public, max-age=86400";
    if matches_if_none_match(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, cache_ctrl)
            .body(Body::empty())
            .unwrap();
        apply_security_headers(res.headers_mut());
        return res;
    }

    json_response(
        &serde_json::json!({
            "banks": VIETQR_BANKS,
            "deeplinks": BANK_APP_DEEPLINKS,
            "total_banks": VIETQR_BANKS.len(),
            "total_deeplinks": BANK_APP_DEEPLINKS.len(),
        }),
        StatusCode::OK,
        &[("etag", &etag), ("cache-control", cache_ctrl)],
    )
}

#[worker::send]
pub async fn get_qr_png(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let bank_param = q.get("bank").map(|s| s.trim()).unwrap_or("");
    let acc_param = q
        .get("acc")
        .or_else(|| q.get("account"))
        .map(|s| s.trim())
        .unwrap_or("");
    let amount_raw = q
        .get("amount")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let normalized_amount = if amount_raw.is_finite() && amount_raw > 0.0 {
        Some(amount_raw.round() as i64)
    } else {
        None
    };
    let des_param: String = q
        .get("des")
        .or_else(|| q.get("addInfo"))
        .map(|s| s.trim())
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();
    let template_raw = q
        .get("template")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_else(|| "sepay".to_string());
    let (template, template_str) = match template_raw.as_str() {
        "standee" => (QrStudioTemplate::Standee, "standee"),
        "compact" => (QrStudioTemplate::Compact, "compact"),
        "qronly" => (QrStudioTemplate::Qronly, "qronly"),
        "halftone" => (QrStudioTemplate::Halftone, "halftone"),
        _ => (QrStudioTemplate::Sepay, "sepay"),
    };
    let badge_param: String = q
        .get("badge")
        .map(|s| s.trim())
        .unwrap_or("")
        .chars()
        .take(12)
        .collect();
    let dither_param = q.get("dither").map(|s| s.trim()).unwrap_or("");
    let contrast_param = q
        .get("contrast")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite());
    let brightness_param = q
        .get("brightness")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite());
    let color_mode_param = q
        .get("colormode")
        .or_else(|| q.get("colorMode"))
        .map(|s| s.trim())
        .unwrap_or("");
    let fg_param = q.get("fg").map(|s| s.trim()).unwrap_or("");
    let bg_param = q.get("bg").map(|s| s.trim()).unwrap_or("");
    let preset_id_param = q.get("preset").map(|s| s.trim()).unwrap_or("");

    let resolved = match resolve_qr_account_for_request(
        &state,
        &method,
        &uri,
        &headers,
        bank_param,
        acc_param,
        true,
    )
    .await
    {
        Ok(r) => r,
        Err(resp) => return resp,
    };

    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(settings) = get_settings(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let preset = if !preset_id_param.is_empty() {
        settings
            .halftone_presets
            .iter()
            .find(|p| p.preset_id == preset_id_param)
    } else {
        None
    };
    let shop_name = if settings.shop_name.trim().is_empty() {
        state.env.app_title()
    } else {
        settings.shop_name.trim().to_string()
    };

    let Ok(payload) = generate_vietqr_payload(VietQrPayloadParams {
        bin: resolved.bank.bin,
        account_number: &resolved.account_number,
        amount: normalized_amount.map(|a| a as f64),
        add_info: if des_param.is_empty() {
            None
        } else {
            Some(&des_param)
        },
        service_code: None,
    }) else {
        return error_json(StatusCode::BAD_REQUEST, "Không thể tạo mã VietQR");
    };

    let preset_json = preset.map(|p| {
        serde_json::json!([
            p.preset_id,
            p.created_at,
            p.grid_w,
            p.dither,
            p.contrast,
            p.brightness,
            p.color_mode,
            p.fg,
            p.bg,
            p.bits_pack,
            p.rgb_pack,
        ])
    });
    let etag_hash = sha256_hex(
        &serde_json::json!([
            "png-v1",
            payload,
            template_str,
            resolved.bank.code,
            resolved.bank.short_name,
            resolved.account_number,
            resolved.account_holder,
            normalized_amount.unwrap_or(0),
            des_param,
            shop_name,
            badge_param,
            dither_param,
            contrast_param,
            brightness_param,
            color_mode_param,
            fg_param,
            bg_param,
            preset_json,
        ])
        .to_string(),
    );
    let etag = format!("\"{}\"", &etag_hash[..32]);
    let cache_control = if resolved.is_admin {
        "private, max-age=300"
    } else {
        "public, max-age=3600"
    };

    if matches_if_none_match(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, cache_control)
            .header("cross-origin-resource-policy", "cross-origin")
            .body(Body::empty())
            .unwrap();
        apply_security_headers(res.headers_mut());
        return res;
    }

    let edge_cache = if resolved.is_owned_account {
        get_edge_cache()
    } else {
        None
    };
    let cache_key = format!("https://qr-cache.pay-personal.local/png/v1/{etag_hash}");
    if let Some(ref cache) = edge_cache {
        if let Ok(Some(cached)) = cache.get(&cache_key, false).await {
            if let Some(hit) = cache_hit_response(cached, cache_control, &etag) {
                return hit;
            }
        }
    }

    let Ok(png_bytes) = render_vietqr_png(&RenderVietQrPngOptions {
        payload: &payload,
        template,
        bank_code: resolved.bank.code,
        bank_short_name: Some(resolved.bank.short_name),
        account_number: &resolved.account_number,
        account_holder: if resolved.account_holder.is_empty() {
            None
        } else {
            Some(&resolved.account_holder)
        },
        amount: normalized_amount,
        add_info: if des_param.is_empty() {
            None
        } else {
            Some(&des_param)
        },
        shop_name: Some(&shop_name),
        badge: if badge_param.is_empty() {
            None
        } else {
            Some(&badge_param)
        },
        dither: if dither_param.is_empty() {
            None
        } else {
            Some(dither_param)
        },
        contrast: contrast_param,
        brightness: brightness_param,
        color_mode: if color_mode_param.is_empty() {
            None
        } else {
            Some(color_mode_param)
        },
        fg_color: if fg_param.is_empty() {
            None
        } else {
            Some(fg_param)
        },
        bg_color: if bg_param.is_empty() {
            None
        } else {
            Some(bg_param)
        },
        preset,
    }) else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi tạo ảnh PNG QR");
    };

    if let Some(ref cache) = edge_cache {
        store_bytes_in_edge_cache(cache, &cache_key, &png_bytes, "image/png", 86400).await;
    }

    let x_cache = if edge_cache.is_some() {
        "MISS"
    } else {
        "BYPASS"
    };
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, cache_control)
        .header("x-edge-cache", x_cache)
        .header("cross-origin-resource-policy", "cross-origin")
        .body(Body::from(png_bytes))
        .unwrap();
    apply_security_headers(res.headers_mut());
    res
}

#[worker::send]
pub async fn get_qr_svg(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let bank_param = q.get("bank").map(|s| s.trim()).unwrap_or("");
    let acc_param = q
        .get("acc")
        .or_else(|| q.get("account"))
        .map(|s| s.trim())
        .unwrap_or("");
    let amount_raw = q
        .get("amount")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let normalized_amount = if amount_raw.is_finite() && amount_raw > 0.0 {
        Some(amount_raw.round() as i64)
    } else {
        None
    };
    let des_param: String = q
        .get("des")
        .or_else(|| q.get("addInfo"))
        .map(|s| s.trim())
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();

    let resolved = match resolve_qr_account_for_request(
        &state,
        &method,
        &uri,
        &headers,
        bank_param,
        acc_param,
        false,
    )
    .await
    {
        Ok(r) => r,
        Err(resp) => return resp,
    };

    let Ok(payload) = generate_vietqr_payload(VietQrPayloadParams {
        bin: resolved.bank.bin,
        account_number: &resolved.account_number,
        amount: normalized_amount.map(|a| a as f64),
        add_info: if des_param.is_empty() {
            None
        } else {
            Some(&des_param)
        },
        service_code: None,
    }) else {
        return error_json(StatusCode::BAD_REQUEST, "Không thể tạo mã VietQR");
    };

    let etag_hash = sha256_hex(&serde_json::json!(["svg-v1", payload]).to_string());
    let etag = format!("\"{}\"", &etag_hash[..32]);
    let cache_control = if resolved.is_admin {
        "private, max-age=300"
    } else {
        "public, max-age=86400"
    };

    if matches_if_none_match(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, cache_control)
            .header("cross-origin-resource-policy", "cross-origin")
            .body(Body::empty())
            .unwrap();
        apply_security_headers(res.headers_mut());
        return res;
    }

    let edge_cache = if resolved.is_owned_account {
        get_edge_cache()
    } else {
        None
    };
    let cache_key = format!("https://qr-cache.pay-personal.local/svg/v1/{etag_hash}");
    if let Some(ref cache) = edge_cache {
        if let Ok(Some(cached)) = cache.get(&cache_key, false).await {
            if let Some(hit) = cache_hit_response(cached, cache_control, &etag) {
                return hit;
            }
        }
    }

    let Ok(svg) = render_vietqr_svg(&payload) else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi tạo ảnh SVG QR");
    };

    if let Some(ref cache) = edge_cache {
        store_bytes_in_edge_cache(
            cache,
            &cache_key,
            svg.as_bytes(),
            "image/svg+xml; charset=utf-8",
            86400,
        )
        .await;
    }

    let x_cache = if edge_cache.is_some() {
        "MISS"
    } else {
        "BYPASS"
    };
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "image/svg+xml; charset=utf-8")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, cache_control)
        .header("x-edge-cache", x_cache)
        .header("cross-origin-resource-policy", "cross-origin")
        .body(Body::from(svg))
        .unwrap();
    apply_security_headers(res.headers_mut());
    res
}
