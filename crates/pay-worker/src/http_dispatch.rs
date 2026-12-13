use async_trait::async_trait;
use pay_core::db::{
    epoch_ms_to_iso, get_next_scheduled_work_epoch_ms, get_transaction_summary_row,
    validate_telegram_bot_token, DbExecutor,
};
use pay_core::dispatcher::{
    build_telegram_transaction_alert_html, dispatch_with_endpoint, OutboundHttpResponse,
    TelegramTransport, WebhookHttpTransport, MAX_RESPONSE_BYTES,
};
use pay_core::pipeline::PendingTxDispatch;
use pay_core::types::{AppSettings, PaymentLinkRecord, TransactionRecord};
use serde_json::Value;
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit, RequestRedirect};

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::js_shims::{fetch_with_timeout, now_iso, now_ms};

const OUTBOUND_HTTP_TIMEOUT_MS: u64 = 8_000;

// Read one byte past the limit to distinguish a complete 32 KiB reply from a
// partial JSON prefix. Dropping the stream ends consumption of larger replies.
async fn read_provider_body(response: &mut worker::Response) -> String {
    use futures_util::StreamExt;
    let Ok(mut stream) = response.stream() else {
        return String::new();
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            return String::new();
        };
        let remaining = MAX_RESPONSE_BYTES + 1 - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if bytes.len() > MAX_RESPONSE_BYTES {
            break;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

pub struct WorkerWebhookTransport;

#[async_trait(?Send)]
impl WebhookHttpTransport for WorkerWebhookTransport {
    async fn send_http(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String> {
        let req_headers = Headers::new();
        for (k, v) in headers {
            let _ = req_headers.set(k, v);
        }
        let worker_method = match method.to_ascii_uppercase().as_str() {
            "GET" => Method::Get,
            "PUT" => Method::Put,
            "PATCH" => Method::Patch,
            "DELETE" => Method::Delete,
            _ => Method::Post,
        };
        let mut init = RequestInit::new();
        init.with_method(worker_method);
        init.with_headers(req_headers);
        init.with_redirect(RequestRedirect::Manual);
        if let Some(b) = body {
            init.with_body(Some(JsValue::from_str(b)));
        }

        let req = Request::new_with_init(url, &init).map_err(|e| e.to_string())?;
        let mut resp = fetch_with_timeout(req, OUTBOUND_HTTP_TIMEOUT_MS).await?;
        let status = resp.status_code();
        let location = resp.headers().get("location").ok().flatten();
        let resp_body = read_provider_body(&mut resp).await;
        Ok(OutboundHttpResponse {
            status,
            body: resp_body,
            location,
        })
    }
}

pub async fn send_telegram_message(
    bot_token: &str,
    chat_id: &str,
    html_text: &str,
) -> (bool, Option<String>) {
    let token = bot_token.trim();
    let chat = chat_id.trim();
    if token.is_empty() || chat.is_empty() {
        return (false, Some("Thiếu Bot Token hoặc Chat ID".to_string()));
    }
    if !validate_telegram_bot_token(token) {
        return (
            false,
            Some("Telegram Bot Token không đúng định dạng".to_string()),
        );
    }

    let mut chats = Vec::new();
    for id in chat.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
        if !id.is_empty() && !chats.contains(&id) {
            chats.push(id);
            if chats.len() > 10 {
                return (false, Some("Tối đa 10 Chat ID".to_string()));
            }
        }
    }
    if chats.is_empty() {
        return (false, Some("Thiếu Chat ID".to_string()));
    }
    let sends = chats
        .into_iter()
        .map(|id| send_telegram_to_chat(token, id, html_text));
    futures_util::future::join_all(sends)
        .await
        .into_iter()
        .find(|(ok, _)| !ok)
        .unwrap_or((true, None))
}

async fn send_telegram_to_chat(token: &str, chat: &str, html_text: &str) -> (bool, Option<String>) {
    let url = format!("https://api.telegram.org/bot{token}/sendMessage");
    let body_str = serde_json::json!({
        "chat_id": chat,
        "text": html_text,
        "parse_mode": "HTML",
        "disable_web_page_preview": true,
    })
    .to_string();

    let headers = Headers::new();
    let _ = headers.set("Content-Type", "application/json");
    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    init.with_headers(headers);
    init.with_redirect(RequestRedirect::Manual);
    init.with_body(Some(JsValue::from_str(&body_str)));

    let Ok(req) = Request::new_with_init(&url, &init) else {
        return (false, Some("Lỗi tạo request Telegram".to_string()));
    };
    let Ok(mut resp) = fetch_with_timeout(req, 6_000).await else {
        return (
            false,
            Some("Không thể kết nối tới Telegram API".to_string()),
        );
    };
    let status = resp.status_code();
    let text = read_provider_body(&mut resp).await;
    let parsed: Option<Value> = if text.len() <= MAX_RESPONSE_BYTES {
        serde_json::from_str(&text).ok()
    } else {
        None
    };
    let tg_ok = parsed
        .as_ref()
        .and_then(|v| v.get("ok").and_then(|b| b.as_bool()))
        == Some(true);
    let desc = parsed
        .as_ref()
        .and_then(|v| v.get("description").and_then(|s| s.as_str()))
        .map(ToString::to_string);
    ((200..300).contains(&status) && tg_ok, desc)
}

pub async fn send_telegram_transaction_alert(
    settings: &AppSettings,
    tx: &TransactionRecord,
) -> (bool, Option<String>) {
    let html = build_telegram_transaction_alert_html(tx, now_ms());
    send_telegram_message(
        &settings.telegram_bot_token,
        &settings.telegram_chat_id,
        &html,
    )
    .await
}

pub struct WorkerTelegramTransport;

#[async_trait(?Send)]
impl TelegramTransport for WorkerTelegramTransport {
    async fn send_telegram_alert(&self, settings: &AppSettings, tx: &TransactionRecord) {
        let _ = send_telegram_transaction_alert(settings, tx).await;
    }
}

#[derive(serde::Serialize)]
struct BroadcastTxBody<'a> {
    tx: &'a TransactionRecord,
    staff_allowed_banks: &'a [String],
    staff_viewer_enabled: bool,
}

#[derive(serde::Serialize)]
struct BroadcastTxUpdateBody<'a> {
    tx: &'a TransactionRecord,
}

#[derive(serde::Serialize)]
struct BroadcastLinkBody<'a> {
    link: &'a PaymentLinkRecord,
}

#[derive(serde::Serialize)]
struct DisconnectBody<'a> {
    role: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    only_session_ids: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    except_session_id: Option<&'a str>,
}

#[derive(serde::Serialize)]
struct ScheduleAlarmBody {
    target_epoch_ms: i64,
}

async fn post_do_internal<T: serde::Serialize>(env: &AppEnv, path: &str, payload: &T) {
    if !env.realtime_bound() {
        return;
    }
    let Ok(ns) = env.raw.durable_object("REALTIME_HUB") else {
        return;
    };
    let Ok(stub) = ns.get_by_name("default") else {
        return;
    };
    let Ok(body_str) = serde_json::to_string(payload) else {
        return;
    };
    let headers = Headers::new();
    let _ = headers.set("Content-Type", "application/json");
    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    init.with_headers(headers);
    init.with_body(Some(JsValue::from_str(&body_str)));
    let url = format!("https://realtime-hub.internal{path}");
    if let Ok(req) = Request::new_with_init(&url, &init) {
        let _ = stub.fetch_with_request(req).await;
    }
}

pub async fn broadcast_realtime_transaction(
    env: &AppEnv,
    tx: &TransactionRecord,
    staff_allowed_banks: &[String],
    staff_viewer_enabled: bool,
) {
    post_do_internal(
        env,
        "/_internal/broadcast-tx",
        &BroadcastTxBody {
            tx,
            staff_allowed_banks,
            staff_viewer_enabled,
        },
    )
    .await;
}

pub async fn broadcast_realtime_transaction_update(env: &AppEnv, tx: &TransactionRecord) {
    post_do_internal(
        env,
        "/_internal/broadcast-tx-update",
        &BroadcastTxUpdateBody { tx },
    )
    .await;
}

pub async fn broadcast_realtime_payment_link(env: &AppEnv, link: &PaymentLinkRecord) {
    if link.order_code.starts_with("PAYTG")
        && matches!(
            link.status,
            pay_core::types::PaymentLinkStatus::Paid | pay_core::types::PaymentLinkStatus::Overpaid
        )
    {
        let _ =
            crate::routes::telegram::invoke(&env.raw, &serde_json::json!({"sweepQr":true})).await;
    }
    post_do_internal(
        env,
        "/_internal/broadcast-link",
        &BroadcastLinkBody { link },
    )
    .await;
}

pub async fn revoke_staff_realtime_sockets(env: &AppEnv) {
    post_do_internal(
        env,
        "/_internal/disconnect",
        &DisconnectBody {
            role: "staff",
            only_session_ids: None,
            except_session_id: None,
        },
    )
    .await;
}

pub async fn revoke_admin_realtime_sockets(
    env: &AppEnv,
    only_session_ids: Option<&[String]>,
    except_session_id: Option<&str>,
) {
    post_do_internal(
        env,
        "/_internal/disconnect",
        &DisconnectBody {
            role: "admin",
            only_session_ids,
            except_session_id,
        },
    )
    .await;
}

pub async fn schedule_realtime_wakeup(env: &AppEnv, target_epoch_ms: i64) {
    post_do_internal(
        env,
        "/_internal/schedule-alarm",
        &ScheduleAlarmBody { target_epoch_ms },
    )
    .await;
}

pub async fn sync_realtime_alarm_from_db(env: &AppEnv, db: &dyn DbExecutor) {
    if !env.realtime_bound() {
        return;
    }
    if let Ok(Some(next_ms)) = get_next_scheduled_work_epoch_ms(db, &now_iso()).await {
        schedule_realtime_wakeup(env, next_ms).await;
    }
}

pub async fn run_pending_dispatches(env: AppEnv, dispatches: Vec<PendingTxDispatch>) {
    let Ok(d1_raw) = env.d1() else {
        return;
    };
    let db = D1Executor::new(d1_raw);
    let transport = WorkerWebhookTransport;
    let telegram = WorkerTelegramTransport;
    let ladi_endpoint = env.str_opt("LADIPAGE_WEBHOOK_URL");

    for pd in dispatches {
        let link_fut = async {
            if let Some(ref link) = pd.matched_link {
                broadcast_realtime_payment_link(&env, link).await;
            }
        };
        let tx_fut = broadcast_realtime_transaction(
            &env,
            &pd.tx,
            &pd.settings.staff_allowed_banks,
            pd.settings.staff_viewer_enabled,
        );
        let push_fut = crate::web_push::send_push_notifications_for_transaction(
            &db,
            &pd.tx,
            &pd.settings,
            pd.allow_local,
        );
        let wh_fut = dispatch_with_endpoint(
            &db,
            &transport,
            &telegram,
            &pd.tx,
            &pd.settings,
            pd.allow_local,
            &now_ms,
            pd.bank_input.as_ref(),
            ladi_endpoint.as_deref(),
        );
        let (_, _, _, wh_res) =
            futures_util::future::join4(link_fut, tx_fut, push_fut, wh_fut).await;
        let created_ids = wh_res.unwrap_or_default();

        if !created_ids.is_empty() {
            sync_realtime_alarm_from_db(&env, &db).await;
        }

        if let Ok(Some(mut updated)) =
            get_transaction_summary_row(&db, pd.tx.id, &epoch_ms_to_iso(now_ms())).await
        {
            updated.deliveries = Some(Vec::new());
            broadcast_realtime_transaction_update(&env, &updated).await;
        }
    }
}
