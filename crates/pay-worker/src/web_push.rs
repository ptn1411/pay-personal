use futures_util::future::join_all;
use pay_core::db::{
    delete_push_subscription_by_id, get_vapid_settings, list_push_subscriptions,
    save_vapid_settings_if_absent, DbExecutor, PushSubscriptionRow, MAX_PUSH_SUBS_PER_ROLE,
};
use pay_core::push_security::{
    build_lock_screen_push_payload, decode_base64url_strict, encode_base64url,
    is_allowed_web_push_host, PushNotificationPayload,
};
use pay_core::ssrf::assert_allowed_webhook_url;
use pay_core::types::{AppSettings, TransactionDirection, TransactionRecord};
use serde::Serialize;
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit, RequestRedirect};

use crate::js_shims::{
    encrypt_web_push_aes128gcm, fetch_with_timeout, generate_ecdsa_p256_vapid_keypair, now_iso,
    now_ms, now_sec, sign_ecdsa_p256_jwt,
};

const NEUTRAL_VAPID_SUBJECT: &str = "mailto:webpush@pay-personal.app";

#[derive(Debug, Clone)]
pub struct VapidKeys {
    pub public_key: String,
    pub private_jwk_json: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PushOutcome {
    Sent,
    Gone,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebPushSummary {
    pub sent: usize,
    pub removed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebPushTestSummary {
    pub total: usize,
    pub sent: usize,
    pub removed: usize,
}

pub async fn get_or_create_vapid_keys(db: &dyn DbExecutor) -> Result<VapidKeys, String> {
    let iso = now_iso();
    if let Some((public_key, private_jwk_json)) =
        get_vapid_settings(db, &iso).await.map_err(|e| e.0)?
    {
        if serde_json::from_str::<serde_json::Value>(&private_jwk_json).is_ok() {
            return Ok(VapidKeys {
                public_key,
                private_jwk_json,
            });
        }
    }

    let (pub_b64, priv_jwk) = generate_ecdsa_p256_vapid_keypair().await?;
    let (final_pub, final_priv) =
        save_vapid_settings_if_absent(db, &pub_b64, &priv_jwk, &now_iso())
            .await
            .map_err(|e| e.0)?;
    Ok(VapidKeys {
        public_key: final_pub,
        private_jwk_json: final_priv,
    })
}

pub async fn build_vapid_auth_header(
    endpoint_origin: &str,
    subject: &str,
    vapid: &VapidKeys,
) -> Result<String, String> {
    let header_b64 = encode_base64url(br#"{"typ":"JWT","alg":"ES256"}"#);
    let exp = now_sec() + 12 * 3600;
    let payload_json = serde_json::json!({
        "aud": endpoint_origin,
        "exp": exp,
        "sub": subject,
    })
    .to_string();
    let payload_b64 = encode_base64url(payload_json.as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let sig_b64 = sign_ecdsa_p256_jwt(&vapid.private_jwk_json, &signing_input).await?;
    Ok(format!(
        "vapid t={signing_input}.{sig_b64}, k={}",
        vapid.public_key
    ))
}

async fn send_to_subscription_row(
    db: &dyn DbExecutor,
    row: &PushSubscriptionRow,
    payload: &PushNotificationPayload,
    vapid: &VapidKeys,
    allow_local: bool,
) -> PushOutcome {
    let Ok(parsed_url) = assert_allowed_webhook_url(&row.endpoint, allow_local) else {
        return PushOutcome::Failed;
    };
    let host = parsed_url.host_str().unwrap_or("");
    if !allow_local && !is_allowed_web_push_host(host) {
        return PushOutcome::Failed;
    }

    let Ok(ua_pub) = decode_base64url_strict(&row.p256dh) else {
        return PushOutcome::Failed;
    };
    let Ok(auth_secret) = decode_base64url_strict(&row.auth) else {
        return PushOutcome::Failed;
    };
    let Ok(plaintext) = serde_json::to_vec(payload) else {
        return PushOutcome::Failed;
    };
    let Ok(encrypted) = encrypt_web_push_aes128gcm(&plaintext, &ua_pub, &auth_secret).await else {
        return PushOutcome::Failed;
    };
    let origin = parsed_url.origin().ascii_serialization();
    let Ok(auth_header) = build_vapid_auth_header(&origin, NEUTRAL_VAPID_SUBJECT, vapid).await
    else {
        return PushOutcome::Failed;
    };

    let headers = Headers::new();
    let _ = headers.set("Authorization", &auth_header);
    let _ = headers.set("Content-Encoding", "aes128gcm");
    let _ = headers.set("Content-Type", "application/octet-stream");
    let _ = headers.set("TTL", "1800");
    let _ = headers.set("Urgency", "high");

    let body_u8 = js_sys::Uint8Array::from(encrypted.as_slice());
    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    init.with_headers(headers);
    init.with_redirect(RequestRedirect::Manual);
    init.with_body(Some(JsValue::from(body_u8)));

    let Ok(req) = Request::new_with_init(parsed_url.as_str(), &init) else {
        return PushOutcome::Failed;
    };
    let Ok(resp) = fetch_with_timeout(req, 6000).await else {
        return PushOutcome::Failed;
    };
    let status = resp.status_code();
    if status == 404 || status == 410 {
        let _ = delete_push_subscription_by_id(db, row.id, &now_iso()).await;
        return PushOutcome::Gone;
    }
    if (200..300).contains(&status) {
        PushOutcome::Sent
    } else {
        PushOutcome::Failed
    }
}

pub async fn send_push_notifications_for_transaction(
    db: &dyn DbExecutor,
    tx: &TransactionRecord,
    settings: &AppSettings,
    allow_local: bool,
) -> WebPushSummary {
    let iso = now_iso();
    let admin_rows = list_push_subscriptions(db, "admin", MAX_PUSH_SUBS_PER_ROLE, &iso)
        .await
        .unwrap_or_default();
    let staff_rows = list_push_subscriptions(db, "staff", MAX_PUSH_SUBS_PER_ROLE, &iso)
        .await
        .unwrap_or_default();

    let allowed_banks_upper: Vec<String> = settings
        .staff_allowed_banks
        .iter()
        .map(|b| b.trim().to_ascii_uppercase())
        .filter(|b| !b.is_empty())
        .collect();
    let tx_bank_upper = tx.bank_code.to_ascii_uppercase();
    let staff_bank_allowed = settings.staff_viewer_enabled
        && tx.transaction_type == TransactionDirection::Credit
        && (allowed_banks_upper.is_empty() || allowed_banks_upper.contains(&tx_bank_upper));

    let mut targets = admin_rows;
    if staff_bank_allowed {
        targets.extend(staff_rows);
    }
    if targets.is_empty() {
        return WebPushSummary { sent: 0, removed: 0 };
    }

    let Ok(vapid) = get_or_create_vapid_keys(db).await else {
        return WebPushSummary { sent: 0, removed: 0 };
    };

    let futs = targets.iter().map(|row| {
        let target_url = if row.role == "staff" && !settings.staff_viewer_token.is_empty() {
            let encoded: String =
                url::form_urlencoded::byte_serialize(settings.staff_viewer_token.as_bytes())
                    .collect();
            format!("/staff/{encoded}")
        } else {
            "/#transactions".to_string()
        };
        let payload = build_lock_screen_push_payload(tx, &target_url);
        let vapid_cloned = vapid.clone();
        async move { send_to_subscription_row(db, row, &payload, &vapid_cloned, allow_local).await }
    });

    let outcomes = join_all(futs).await;
    let mut sent = 0usize;
    let mut removed = 0usize;
    for o in outcomes {
        match o {
            PushOutcome::Sent => sent += 1,
            PushOutcome::Gone => removed += 1,
            PushOutcome::Failed => {}
        }
    }
    WebPushSummary { sent, removed }
}

pub async fn send_test_web_push(
    db: &dyn DbExecutor,
    settings: &AppSettings,
    allow_local: bool,
) -> WebPushTestSummary {
    let iso = now_iso();
    let admin_rows = list_push_subscriptions(db, "admin", MAX_PUSH_SUBS_PER_ROLE, &iso)
        .await
        .unwrap_or_default();
    if admin_rows.is_empty() {
        return WebPushTestSummary {
            total: 0,
            sent: 0,
            removed: 0,
        };
    }

    let Ok(vapid) = get_or_create_vapid_keys(db).await else {
        return WebPushTestSummary {
            total: admin_rows.len(),
            sent: 0,
            removed: 0,
        };
    };

    let shop = settings.shop_name.trim();
    let shop_label = if shop.is_empty() { "Pay Personal" } else { shop };
    let payload = PushNotificationPayload {
        title: format!("+150.000 đ · {shop_label}"),
        body: "Kiểm tra thông báo đẩy màn hình khoá thành công (PWA Web Push)".to_string(),
        tag: Some(format!("push-test-{}", now_ms())),
        url: Some("/#voice".to_string()),
    };

    let futs = admin_rows
        .iter()
        .map(|row| send_to_subscription_row(db, row, &payload, &vapid, allow_local));
    let outcomes = join_all(futs).await;
    let mut sent = 0usize;
    let mut removed = 0usize;
    for o in outcomes {
        match o {
            PushOutcome::Sent => sent += 1,
            PushOutcome::Gone => removed += 1,
            PushOutcome::Failed => {}
        }
    }
    WebPushTestSummary {
        total: admin_rows.len(),
        sent,
        removed,
    }
}
