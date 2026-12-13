use pay_core::db::{
    epoch_ms_to_iso, expire_due_payment_links, get_next_scheduled_work_epoch_ms,
    get_transaction_summary_row,
};
use pay_core::dispatcher::retry_due_deliveries;
use pay_core::types::{
    PaymentLinkRecord, PaymentLinkStatus, TransactionDirection, TransactionRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use worker::*;

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::http_dispatch::WorkerWebhookTransport;
use crate::js_shims::{now_iso, now_ms};

const MAX_RECENT_EVENTS: i64 = 25;
const MAX_OPEN_API_EVENTS: i64 = 100;
const MAX_CHECKOUT_SOCKETS_PER_SLUG: usize = 25;
const MAX_TOTAL_CHECKOUT_SOCKETS: usize = 200;
const MAX_OPEN_API_SOCKETS_PER_KEY: usize = 5;
const MAX_TOTAL_OPEN_API_SOCKETS: usize = 100;
const MAX_WS_MESSAGE_BYTES: usize = 256;

const OPEN_API_SCOPES: &[&str] = &[
    "events:stream",
    "transactions:read",
    "links:read",
    "links:write",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct WsAttachment {
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    banks: Vec<String>,
    #[serde(default)]
    sid: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    key_id: Option<i64>,
    #[serde(default)]
    key_name: Option<String>,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default)]
    allowed_banks: Vec<String>,
    #[serde(default)]
    order_prefixes: Vec<String>,
    #[serde(default)]
    allow_sensitive: bool,
}

#[derive(Debug, Clone)]
struct OpenApiKeyFilter {
    id: i64,
    #[allow(dead_code)]
    name: String,
    scopes: Vec<String>,
    allowed_banks: Vec<String>,
    order_prefixes: Vec<String>,
    allow_sensitive: bool,
}

#[derive(Debug, Deserialize)]
struct SqlPayloadRow {
    payload: String,
}

#[derive(Debug, Deserialize)]
struct SqlIdPayloadRow {
    id: i64,
    payload: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct OpenApiEventRow {
    id: i64,
    event_type: String,
    payload: String,
    created_at: String,
}

#[derive(Debug, Deserialize)]
struct BoundsRow {
    min_id: Option<i64>,
    max_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct IdRow {
    id: i64,
}

#[derive(Debug, Deserialize)]
struct BroadcastTxReq {
    tx: TransactionRecord,
    #[serde(default)]
    staff_allowed_banks: Vec<String>,
    #[serde(default = "default_true")]
    staff_viewer_enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct BroadcastTxUpdateReq {
    tx: TransactionRecord,
}

#[derive(Debug, Deserialize)]
struct BroadcastLinkReq {
    link: PaymentLinkRecord,
}

#[derive(Debug, Deserialize)]
struct DisconnectReq {
    role: String,
    #[serde(default)]
    only_session_ids: Option<Vec<String>>,
    #[serde(default)]
    except_session_id: Option<String>,
    #[serde(default)]
    key_id: Option<i64>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PushOpenApiTestReq {
    key_id: i64,
    envelope: Value,
}

#[derive(Debug, Deserialize)]
struct ScheduleAlarmReq {
    target_epoch_ms: i64,
}

fn sanitize_for_staff(mut tx: TransactionRecord) -> TransactionRecord {
    tx.tags = None;
    tx.exclude_from_report = false;
    tx.balance_after = None;
    tx.raw_data = None;
    tx
}

fn is_allowed_for_staff(tx: &TransactionRecord, allowed_banks: &[String]) -> bool {
    if tx.transaction_type != TransactionDirection::Credit {
        return false;
    }
    if allowed_banks.is_empty() {
        return true;
    }
    let upper = tx.bank_code.to_ascii_uppercase();
    allowed_banks
        .iter()
        .any(|b| b.trim().to_ascii_uppercase() == upper)
}

fn has_open_api_scope(scopes: &[String], required: &[&str]) -> bool {
    required.iter().any(|req| scopes.iter().any(|s| s == req))
}

fn is_tx_visible_to_key(tx: &TransactionRecord, key: &OpenApiKeyFilter) -> bool {
    if !key.allow_sensitive && tx.transaction_type != TransactionDirection::Credit {
        return false;
    }
    if !key.allowed_banks.is_empty() {
        let tx_bank = tx.bank_code.trim().to_ascii_uppercase();
        if !key
            .allowed_banks
            .iter()
            .any(|b| b.trim().to_ascii_uppercase() == tx_bank)
        {
            return false;
        }
    }
    if !key.order_prefixes.is_empty() {
        let oid = tx.order_id.as_deref().unwrap_or("").trim().to_ascii_uppercase();
        if oid.is_empty()
            || !key
                .order_prefixes
                .iter()
                .any(|p| oid.starts_with(&p.trim().to_ascii_uppercase()))
        {
            return false;
        }
    }
    true
}

fn is_link_visible_to_key(link: &PaymentLinkRecord, key: &OpenApiKeyFilter) -> bool {
    if !key.allowed_banks.is_empty() {
        let bank = link.bank_code.trim().to_ascii_uppercase();
        if !key
            .allowed_banks
            .iter()
            .any(|b| b.trim().to_ascii_uppercase() == bank)
        {
            return false;
        }
    }
    if !key.order_prefixes.is_empty() {
        let code = link.order_code.trim().to_ascii_uppercase();
        if code.is_empty()
            || !key
                .order_prefixes
                .iter()
                .any(|p| code.starts_with(&p.trim().to_ascii_uppercase()))
        {
            return false;
        }
    }
    true
}

fn effective_link_status(link: &PaymentLinkRecord, now_iso_str: &str) -> PaymentLinkStatus {
    if link.status == PaymentLinkStatus::Pending {
        if let Some(ref exp) = link.expires_at {
            if exp.as_str() < now_iso_str {
                return PaymentLinkStatus::Expired;
            }
        }
    }
    link.status
}

// Each instance belongs to one broadcast. Per-subscriber filters run before frame lookup.
struct TransactionFrames<'a> {
    event_id: i64,
    timestamp: &'a str,
    tx: &'a TransactionRecord,
    by_balance_visibility: [Option<String>; 2],
}

impl TransactionFrames<'_> {
    fn frame(&mut self, allow_sensitive: bool) -> &str {
        self.by_balance_visibility[usize::from(allow_sensitive)].get_or_insert_with(|| {
            serde_json::json!({
                "event_id": self.event_id,
                "type": "transaction.created",
                "test": false,
                "timestamp": self.timestamp,
                "data": to_open_api_transaction(self.tx, allow_sensitive),
            })
            .to_string()
        })
    }
}

fn to_open_api_transaction(tx: &TransactionRecord, allow_sensitive: bool) -> Value {
    serde_json::json!({
        "id": tx.id,
        "bank_code": tx.bank_code,
        "bank_name": tx.bank_name,
        "account_number": tx.account_number,
        "amount": tx.amount,
        "currency": "VND",
        "transaction_type": tx.transaction_type,
        "order_code": tx.order_id,
        "reference_code": tx.reference_code,
        "sender_name": tx.sender_name,
        "description": tx.description.as_deref().unwrap_or(""),
        "transaction_date": tx.transaction_date,
        "created_at": tx.created_at,
        "balance_after": if allow_sensitive { tx.balance_after } else { None },
    })
}

fn to_open_api_payment_link_snapshot(link: &PaymentLinkRecord, now_iso_str: &str) -> Value {
    let status = effective_link_status(link, now_iso_str);
    let remaining = if link.expected_amount > 0 {
        (link.expected_amount - link.paid_amount).max(0)
    } else {
        0
    };
    serde_json::json!({
        "slug": link.slug.trim().to_ascii_lowercase(),
        "order_code": link.order_code,
        "status": status,
        "expected_amount": link.expected_amount,
        "paid_amount": link.paid_amount,
        "remaining_amount": remaining,
        "bank_code": link.bank_code,
        "paid_at": link.paid_at,
        "updated_at": link.updated_at,
    })
}

fn format_stored_open_api_event_row(
    row: &OpenApiEventRow,
    key: &OpenApiKeyFilter,
) -> Option<Value> {
    if row.event_type == "transaction.created" {
        if !has_open_api_scope(&key.scopes, &["events:stream", "transactions:read"]) {
            return None;
        }
        let tx: TransactionRecord = serde_json::from_str(&row.payload).ok()?;
        if !is_tx_visible_to_key(&tx, key) {
            return None;
        }
        return Some(serde_json::json!({
            "event_id": row.id,
            "type": "transaction.created",
            "test": false,
            "timestamp": row.created_at,
            "data": to_open_api_transaction(&tx, key.allow_sensitive),
        }));
    }
    if row.event_type == "payment_link.updated" {
        if !has_open_api_scope(&key.scopes, &["events:stream", "links:read"]) {
            return None;
        }
        let link: PaymentLinkRecord = serde_json::from_str(&row.payload).ok()?;
        if !is_link_visible_to_key(&link, key) {
            return None;
        }
        return Some(serde_json::json!({
            "event_id": row.id,
            "type": "payment_link.updated",
            "test": false,
            "timestamp": row.created_at,
            "data": to_open_api_payment_link_snapshot(&link, &row.created_at),
        }));
    }
    None
}

#[durable_object]
pub struct RealtimeHub {
    state: State,
    env: Env,
}

impl RealtimeHub {
    fn sql(&self) -> SqlStorage {
        self.state.storage().sql()
    }

    fn read_recent_transactions(&self) -> Vec<TransactionRecord> {
        let Ok(cursor) = self.sql().exec(
            "SELECT payload FROM recent_events ORDER BY id DESC LIMIT 10",
            None,
        ) else {
            return Vec::new();
        };
        let Ok(rows) = cursor.to_array::<SqlPayloadRow>() else {
            return Vec::new();
        };
        rows.into_iter()
            .filter_map(|r| serde_json::from_str::<TransactionRecord>(&r.payload).ok())
            .collect()
    }

    fn read_attachment(&self, ws: &WebSocket) -> Option<WsAttachment> {
        let mut att = ws.deserialize_attachment::<WsAttachment>().ok().flatten()?;
        att.banks = att
            .banks
            .into_iter()
            .map(|b| b.trim().to_ascii_uppercase())
            .filter(|b| !b.is_empty())
            .collect();
        att.allowed_banks = att
            .allowed_banks
            .into_iter()
            .map(|b| b.trim().to_ascii_uppercase())
            .filter(|b| !b.is_empty())
            .collect();
        att.order_prefixes = att
            .order_prefixes
            .into_iter()
            .map(|p| p.trim().to_ascii_uppercase())
            .filter(|p| !p.is_empty())
            .collect();
        att.scopes = att
            .scopes
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| OPEN_API_SCOPES.contains(&s.as_str()))
            .collect();
        att.sid = att
            .sid
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        att.slug = att
            .slug
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        att.key_id = att.key_id.filter(|&id| id > 0);
        Some(att)
    }

    fn send_to_sockets(&self, sockets: &[WebSocket], payload: &str) -> usize {
        let mut delivered = 0usize;
        for ws in sockets {
            if ws.send_with_str(payload).is_ok() {
                delivered += 1;
            } else {
                let _ = ws.close(Some(1011), Some("Send failed"));
            }
        }
        delivered
    }

    fn get_open_api_sockets(&self, key_id: Option<i64>) -> Vec<(WebSocket, OpenApiKeyFilter)> {
        let tag = match key_id {
            Some(id) => format!("apikey:{id}"),
            None => "apikey".to_string(),
        };
        let raw_sockets = self.state.get_websockets_with_tag(&tag);
        let mut out = Vec::new();
        for ws in raw_sockets {
            let Some(att) = self.read_attachment(&ws) else {
                continue;
            };
            if att.role.as_deref() != Some("apikey") {
                continue;
            }
            let Some(kid) = att.key_id else {
                continue;
            };
            if key_id.is_some_and(|target| target != kid) {
                continue;
            }
            out.push((
                ws,
                OpenApiKeyFilter {
                    id: kid,
                    name: att.key_name.unwrap_or_else(|| format!("key_{kid}")),
                    scopes: att.scopes,
                    allowed_banks: att.allowed_banks,
                    order_prefixes: att.order_prefixes,
                    allow_sensitive: att.allow_sensitive,
                },
            ));
        }
        out
    }

    fn partition_sockets(&self) -> (Vec<WebSocket>, Vec<(WebSocket, Vec<String>)>) {
        let mut admin_sockets = Vec::new();
        let mut staff_sockets = Vec::new();

        for ws in self.state.get_websockets_with_tag("staff") {
            let att = self.read_attachment(&ws);
            if matches!(
                att.as_ref().and_then(|a| a.role.as_deref()),
                Some("checkout") | Some("apikey")
            ) {
                continue;
            }
            let banks = att.map(|a| a.banks).unwrap_or_default();
            staff_sockets.push((ws, banks));
        }
        for ws in self.state.get_websockets_with_tag("admin") {
            let att = self.read_attachment(&ws);
            let role = att.as_ref().and_then(|a| a.role.as_deref());
            if matches!(role, Some("checkout") | Some("apikey")) {
                continue;
            }
            if role == Some("staff") {
                staff_sockets.push((ws, att.map(|a| a.banks).unwrap_or_default()));
            } else {
                admin_sockets.push(ws);
            }
        }
        (admin_sockets, staff_sockets)
    }

    fn append_open_api_event(&self, event_type: &str, payload_obj: &Value, created_at: &str) -> i64 {
        let Ok(cursor) = self.sql().exec(
            "INSERT INTO open_api_events (event_type, payload, created_at) VALUES (?, ?, ?) RETURNING id",
            Some(vec![
                SqlStorageValue::String(event_type.to_string()),
                SqlStorageValue::String(payload_obj.to_string()),
                SqlStorageValue::String(created_at.to_string()),
            ]),
        ) else {
            return 0;
        };
        let inserted_id = cursor
            .to_array::<IdRow>()
            .ok()
            .and_then(|mut v| v.pop())
            .map(|r| r.id)
            .unwrap_or(0);
        let _ = self.sql().exec(
            "DELETE FROM open_api_events WHERE id <= (SELECT COALESCE(MAX(id), 0) - ? FROM open_api_events)",
            Some(vec![SqlStorageValue::Integer(MAX_OPEN_API_EVENTS)]),
        );
        inserted_id
    }

    fn read_open_api_event_bounds(&self) -> (i64, i64) {
        let Ok(cursor) = self.sql().exec(
            "SELECT MIN(id) AS min_id, MAX(id) AS max_id FROM open_api_events",
            None,
        ) else {
            return (0, 0);
        };
        let Ok(rows) = cursor.to_array::<BoundsRow>() else {
            return (0, 0);
        };
        if let Some(first) = rows.first() {
            (first.min_id.unwrap_or(0), first.max_id.unwrap_or(0))
        } else {
            (0, 0)
        }
    }

    fn disconnect_staff_sockets(&self, reason: Option<&str>) -> usize {
        let (_, staff_sockets) = self.partition_sockets();
        let msg = reason.unwrap_or("Staff viewer disabled or token rotated");
        let mut closed = 0usize;
        for (ws, _) in staff_sockets {
            if ws.close(Some(1008), Some(msg)).is_ok() {
                closed += 1;
            }
        }
        closed
    }

    fn disconnect_admin_sockets(
        &self,
        only_session_ids: Option<&[String]>,
        except_session_id: Option<&str>,
        reason: Option<&str>,
    ) -> usize {
        let (admin_sockets, _) = self.partition_sockets();
        let only_set: Option<std::collections::HashSet<String>> = only_session_ids.map(|list| {
            list.iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        });
        let keep_sid = except_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let Some(ref set) = only_set {
            if set.is_empty() && keep_sid.is_none() {
                return 0;
            }
        }

        let msg = reason.unwrap_or("Admin session revoked");
        let mut closed = 0usize;
        for ws in admin_sockets {
            let sid = self.read_attachment(&ws).and_then(|a| a.sid);
            let should_close = if let Some(ref set) = only_set {
                sid.as_deref().is_some_and(|s| set.contains(s))
            } else if let Some(keep) = keep_sid {
                sid.as_deref() != Some(keep)
            } else {
                true
            };
            if should_close && ws.close(Some(1008), Some(msg)).is_ok() {
                closed += 1;
            }
        }
        closed
    }

    fn disconnect_api_key_sockets(&self, key_id: i64, reason: Option<&str>) -> usize {
        let targets = self.get_open_api_sockets(Some(key_id));
        let msg = reason.unwrap_or("API key revoked or updated");
        let mut closed = 0usize;
        for (ws, _) in targets {
            if ws.close(Some(1008), Some(msg)).is_ok() {
                closed += 1;
            }
        }
        closed
    }

    fn broadcast_transaction(
        &self,
        tx: &TransactionRecord,
        staff_allowed_banks: &[String],
        staff_viewer_enabled: bool,
    ) -> usize {
        let now_iso_str = now_iso();
        if let Ok(tx_json) = serde_json::to_string(tx) {
            let _ = self.sql().exec(
                "INSERT INTO recent_events (payload, created_at) VALUES (?, ?)",
                Some(vec![
                    SqlStorageValue::String(tx_json),
                    SqlStorageValue::String(now_iso_str.clone()),
                ]),
            );
            let _ = self.sql().exec(
                "DELETE FROM recent_events WHERE id <= (SELECT COALESCE(MAX(id), 0) - ? FROM recent_events)",
                Some(vec![SqlStorageValue::Integer(MAX_RECENT_EVENTS)]),
            );
        }

        let mut tx_for_openapi = serde_json::to_value(tx).unwrap_or(Value::Null);
        if let Some(obj) = tx_for_openapi.as_object_mut() {
            obj.insert("raw_data".to_string(), Value::Null);
        }
        let open_api_event_id =
            self.append_open_api_event("transaction.created", &tx_for_openapi, &now_iso_str);

        let (admin_sockets, staff_sockets) = self.partition_sockets();
        let admin_payload = serde_json::json!({
            "type": "transaction.created",
            "transaction": tx,
            "timestamp": now_iso_str,
        })
        .to_string();

        let mut delivered = self.send_to_sockets(&admin_sockets, &admin_payload);

        if !staff_sockets.is_empty() {
            if !staff_viewer_enabled {
                self.disconnect_staff_sockets(None);
            } else if tx.transaction_type == TransactionDirection::Credit {
                let sanitized = sanitize_for_staff(tx.clone());
                let staff_payload = serde_json::json!({
                    "type": "transaction.created",
                    "transaction": sanitized,
                    "timestamp": now_iso_str,
                })
                .to_string();
                for (ws, sock_banks) in staff_sockets {
                    let effective = if !staff_allowed_banks.is_empty() {
                        staff_allowed_banks
                    } else {
                        &sock_banks
                    };
                    if is_allowed_for_staff(tx, effective) {
                        delivered += self.send_to_sockets(&[ws], &staff_payload);
                    }
                }
            }
        }

        let mut frames = TransactionFrames {
            event_id: open_api_event_id,
            timestamp: &now_iso_str,
            tx,
            by_balance_visibility: [None, None],
        };
        for (ws, key) in self.get_open_api_sockets(None) {
            if !has_open_api_scope(&key.scopes, &["events:stream", "transactions:read"]) {
                continue;
            }
            if !is_tx_visible_to_key(tx, &key) {
                continue;
            }
            delivered += self.send_to_sockets(&[ws], frames.frame(key.allow_sensitive));
        }

        delivered
    }

    fn broadcast_transaction_update(&self, tx: &TransactionRecord) -> usize {
        let now_iso_str = now_iso();
        if let Ok(serialized) = serde_json::to_string(tx) {
            if let Ok(cursor) = self
                .sql()
                .exec("SELECT id, payload FROM recent_events ORDER BY id DESC", None)
            {
                if let Ok(rows) = cursor.to_array::<SqlIdPayloadRow>() {
                    for r in rows {
                        if let Ok(val) = serde_json::from_str::<Value>(&r.payload) {
                            if val.get("id").and_then(|v| v.as_i64()) == Some(tx.id) {
                                let _ = self.sql().exec(
                                    "UPDATE recent_events SET payload = ? WHERE id = ?",
                                    Some(vec![
                                        SqlStorageValue::String(serialized.clone()),
                                        SqlStorageValue::Integer(r.id),
                                    ]),
                                );
                            }
                        }
                    }
                }
            }
        }

        let (admin_sockets, _) = self.partition_sockets();
        let admin_payload = serde_json::json!({
            "type": "transaction.updated",
            "transaction": tx,
            "timestamp": now_iso_str,
        })
        .to_string();
        self.send_to_sockets(&admin_sockets, &admin_payload)
    }

    fn broadcast_payment_link_update(&self, link: &PaymentLinkRecord) -> usize {
        let slug = link.slug.trim().to_ascii_lowercase();
        let now_iso_str = now_iso();
        let link_val = serde_json::to_value(link).unwrap_or(Value::Null);
        let open_api_event_id =
            self.append_open_api_event("payment_link.updated", &link_val, &now_iso_str);

        let remaining = if link.expected_amount > 0 {
            (link.expected_amount - link.paid_amount).max(0)
        } else {
            0
        };
        let payload_str = serde_json::json!({
            "type": "payment_link.updated",
            "payment_link": {
                "slug": slug,
                "order_code": link.order_code,
                "status": link.status,
                "expected_amount": link.expected_amount,
                "paid_amount": link.paid_amount,
                "remaining_amount": remaining,
                "paid_at": link.paid_at,
                "updated_at": link.updated_at,
            },
            "timestamp": now_iso_str,
        })
        .to_string();

        let checkout_sockets = self
            .state
            .get_websockets_with_tag(&format!("checkout:{slug}"));
        let (admin_sockets, _) = self.partition_sockets();

        let mut delivered = self.send_to_sockets(&checkout_sockets, &payload_str);
        delivered += self.send_to_sockets(&admin_sockets, &payload_str);

        let mut frame = None;
        for (ws, key) in self.get_open_api_sockets(None) {
            if !has_open_api_scope(&key.scopes, &["events:stream", "links:read"]) {
                continue;
            }
            if !is_link_visible_to_key(link, &key) {
                continue;
            }
            let bytes = frame.get_or_insert_with(|| {
                serde_json::json!({
                    "event_id": open_api_event_id,
                    "type": "payment_link.updated",
                    "test": false,
                    "timestamp": now_iso_str,
                    "data": to_open_api_payment_link_snapshot(link, &now_iso_str),
                })
                .to_string()
            });
            delivered += self.send_to_sockets(&[ws], bytes);
        }

        delivered
    }

    async fn schedule_next_alarm(&self, target_epoch_ms: i64) -> Option<i64> {
        let safe_target = (now_ms() + 500).max(target_epoch_ms);
        let existing = self.state.storage().get_alarm().await.ok().flatten();
        if existing.is_none_or(|ex| safe_target < ex - 250) {
            let js_date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(safe_target as f64));
            if self
                .state
                .storage()
                .set_alarm(ScheduledTime::new(js_date))
                .await
                .is_ok()
            {
                return Some(safe_target);
            }
        }
        existing
    }

    fn handle_open_api_stream_upgrade(&self, req: &Request, url: &Url) -> Result<Response> {
        let params: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let parse_json_arr = |raw: Option<&String>| -> Vec<String> {
            let Some(s) = raw else {
                return Vec::new();
            };
            serde_json::from_str::<Vec<Value>>(s)
                .map(|arr| {
                    arr.into_iter()
                        .filter_map(|v| match v {
                            Value::String(s) => Some(s),
                            Value::Number(n) => Some(n.to_string()),
                            Value::Bool(b) => Some(b.to_string()),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default()
        };

        let hub_auth: Option<Value> = req
            .headers()
            .get("x-internal-hub-auth")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());

        let key_id = hub_auth
            .as_ref()
            .and_then(|v| v.get("key_id").and_then(|x| x.as_i64()))
            .or_else(|| params.get("key_id").and_then(|s| s.parse::<i64>().ok()))
            .unwrap_or(0);
        if key_id <= 0 {
            return Response::from_json(&serde_json::json!({
                "error": "Invalid key_id",
                "code": "BAD_REQUEST",
                "status": 400,
            }))
            .map(|r| r.with_status(400));
        }

        let key_name = hub_auth
            .as_ref()
            .and_then(|v| v.get("key_name").and_then(|x| x.as_str()))
            .map(ToString::to_string)
            .or_else(|| params.get("key_name").cloned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("key_{key_id}"));

        let raw_scopes: Vec<String> = hub_auth
            .as_ref()
            .and_then(|v| v.get("scopes").and_then(|x| x.as_array()))
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_else(|| parse_json_arr(params.get("scopes")));
        let scopes: Vec<String> = raw_scopes
            .into_iter()
            .filter(|s| OPEN_API_SCOPES.contains(&s.as_str()))
            .collect();

        let allowed_banks: Vec<String> = hub_auth
            .as_ref()
            .and_then(|v| v.get("allowed_banks").and_then(|x| x.as_array()))
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_ascii_uppercase()))
                    .collect()
            })
            .unwrap_or_else(|| {
                parse_json_arr(params.get("allowed_banks"))
                    .into_iter()
                    .map(|s| s.to_ascii_uppercase())
                    .collect()
            });

        let order_prefixes: Vec<String> = hub_auth
            .as_ref()
            .and_then(|v| v.get("order_prefixes").and_then(|x| x.as_array()))
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_ascii_uppercase()))
                    .collect()
            })
            .unwrap_or_else(|| {
                parse_json_arr(params.get("order_prefixes"))
                    .into_iter()
                    .map(|s| s.to_ascii_uppercase())
                    .collect()
            });

        let allow_sensitive = hub_auth
            .as_ref()
            .and_then(|v| v.get("allow_sensitive").and_then(|x| x.as_bool()))
            .unwrap_or_else(|| params.get("allow_sensitive").is_some_and(|v| v == "1"));

        let forced_subprotocol = hub_auth
            .as_ref()
            .and_then(|v| v.get("subprotocol").and_then(|x| x.as_str()))
            .map(ToString::to_string)
            .or_else(|| params.get("subprotocol").cloned())
            .unwrap_or_default();

        let all_apikey = self.get_open_api_sockets(None);
        let same_key: Vec<&WebSocket> = all_apikey
            .iter()
            .filter(|(_, k)| k.id == key_id)
            .map(|(ws, _)| ws)
            .collect();
        if all_apikey.len() >= MAX_TOTAL_OPEN_API_SOCKETS
            && same_key.len() < MAX_OPEN_API_SOCKETS_PER_KEY
        {
            return Response::from_json(&serde_json::json!({
                "error": "Quá nhiều kết nối realtime API đang hoạt động",
                "code": "TOO_MANY_CONNECTIONS",
                "status": 429,
            }))
            .map(|r| r.with_status(429));
        }
        if same_key.len() >= MAX_OPEN_API_SOCKETS_PER_KEY {
            let excess = same_key.len() - MAX_OPEN_API_SOCKETS_PER_KEY + 1;
            for ws in same_key.iter().take(excess) {
                let _ = ws.close(Some(1000), Some("Superseded by newer API stream connection"));
            }
        }

        let pair = WebSocketPair::new()?;
        let key_tag = format!("apikey:{key_id}");
        self.state
            .accept_websocket_with_tags(&pair.server, &["apikey", &key_tag]);

        let attachment = WsAttachment {
            role: Some("apikey".to_string()),
            key_id: Some(key_id),
            key_name: Some(key_name.clone()),
            scopes: scopes.clone(),
            allowed_banks: allowed_banks.clone(),
            order_prefixes: order_prefixes.clone(),
            allow_sensitive,
            ..Default::default()
        };
        let _ = pair.server.serialize_attachment(&attachment);

        let key_filter = OpenApiKeyFilter {
            id: key_id,
            name: key_name.clone(),
            scopes: scopes.clone(),
            allowed_banks,
            order_prefixes,
            allow_sensitive,
        };

        let parsed_since = params
            .get("since_id")
            .filter(|s| !s.is_empty())
            .map(|s| s.parse::<i64>().unwrap_or(0).max(0));
        let (min_id, latest_id) = self.read_open_api_event_bounds();

        let mut replayed_envelopes = Vec::new();
        let mut missed_events = false;
        if let Some(since) = parsed_since {
            missed_events = min_id > 0 && min_id > since + 1;
            if let Ok(cursor) = self.sql().exec(
                "SELECT id, event_type, payload, created_at FROM open_api_events WHERE id > ? ORDER BY id ASC LIMIT ?",
                Some(vec![
                    SqlStorageValue::Integer(since),
                    SqlStorageValue::Integer(MAX_OPEN_API_EVENTS),
                ]),
            ) {
                if let Ok(rows) = cursor.to_array::<OpenApiEventRow>() {
                    for row in rows {
                        if let Some(env_val) = format_stored_open_api_event_row(&row, &key_filter) {
                            replayed_envelopes.push(env_val);
                        }
                    }
                }
            }
        }

        let connected_msg = serde_json::json!({
            "type": "connected",
            "key_id": key_id,
            "key_name": key_name,
            "scopes": scopes,
            "latest_event_id": latest_id,
            "replayed_count": replayed_envelopes.len(),
            "missed_events": missed_events,
            "timestamp": now_iso(),
        })
        .to_string();
        let _ = pair.server.send_with_str(&connected_msg);
        for env_msg in replayed_envelopes {
            let _ = pair.server.send_with_str(env_msg.to_string());
        }

        let req_proto = req
            .headers()
            .get("sec-websocket-protocol")
            .ok()
            .flatten()
            .unwrap_or_default();
        let has_pay_v1 = forced_subprotocol == "pay-v1"
            || req_proto
                .split(',')
                .any(|p| p.trim() == "pay-v1");

        let resp = Response::from_websocket(pair.client)?;
        if has_pay_v1 {
            let headers = Headers::new();
            let _ = headers.set("Sec-WebSocket-Protocol", "pay-v1");
            Ok(resp.with_headers(headers))
        } else {
            Ok(resp)
        }
    }

    async fn read_req_json<T: serde::de::DeserializeOwned>(req: &mut Request) -> Result<T> {
        let bytes = req.bytes().await?;
        serde_json::from_slice(&bytes).map_err(|e| Error::RustError(e.to_string()))
    }
}

impl DurableObject for RealtimeHub {
    fn new(state: State, env: Env) -> Self {
        let sql = state.storage().sql();
        let _ = sql.exec(
            "CREATE TABLE IF NOT EXISTS recent_events (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, created_at TEXT NOT NULL)",
            None,
        );
        let _ = sql.exec(
            "CREATE TABLE IF NOT EXISTS open_api_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL)",
            None,
        );
        if let Ok(pair) = WebSocketRequestResponsePair::new("ping", "pong") {
            state.set_websocket_auto_response(&pair);
        }
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let url = req.url()?;
        let path = url.path();

        if path.starts_with("/_internal/") {
            match (req.method(), path) {
                (Method::Post, "/_internal/broadcast-tx") => {
                    let body: BroadcastTxReq = Self::read_req_json(&mut req).await?;
                    let delivered = self.broadcast_transaction(
                        &body.tx,
                        &body.staff_allowed_banks,
                        body.staff_viewer_enabled,
                    );
                    return Response::from_json(
                        &serde_json::json!({ "ok": true, "delivered": delivered }),
                    );
                }
                (Method::Post, "/_internal/broadcast-tx-update") => {
                    let body: BroadcastTxUpdateReq = Self::read_req_json(&mut req).await?;
                    let delivered = self.broadcast_transaction_update(&body.tx);
                    return Response::from_json(
                        &serde_json::json!({ "ok": true, "delivered": delivered }),
                    );
                }
                (Method::Post, "/_internal/broadcast-link") => {
                    let body: BroadcastLinkReq = Self::read_req_json(&mut req).await?;
                    let delivered = self.broadcast_payment_link_update(&body.link);
                    return Response::from_json(
                        &serde_json::json!({ "ok": true, "delivered": delivered }),
                    );
                }
                (Method::Post, "/_internal/disconnect") => {
                    let body: DisconnectReq = Self::read_req_json(&mut req).await?;
                    let closed = match body.role.as_str() {
                        "staff" => self.disconnect_staff_sockets(body.reason.as_deref()),
                        "admin" => self.disconnect_admin_sockets(
                            body.only_session_ids.as_deref(),
                            body.except_session_id.as_deref(),
                            body.reason.as_deref(),
                        ),
                        "apikey" => self.disconnect_api_key_sockets(
                            body.key_id.unwrap_or(0),
                            body.reason.as_deref(),
                        ),
                        _ => 0,
                    };
                    return Response::from_json(
                        &serde_json::json!({ "ok": true, "closed": closed }),
                    );
                }
                (Method::Post, "/_internal/push-openapi-test") => {
                    let body: PushOpenApiTestReq = Self::read_req_json(&mut req).await?;
                    let targets: Vec<WebSocket> = self
                        .get_open_api_sockets(Some(body.key_id))
                        .into_iter()
                        .map(|(ws, _)| ws)
                        .collect();
                    let delivered = self.send_to_sockets(&targets, &body.envelope.to_string());
                    return Response::from_json(
                        &serde_json::json!({ "ok": true, "delivered": delivered }),
                    );
                }
                (Method::Get, "/_internal/openapi-events") => {
                    let params: HashMap<String, String> = url.query_pairs().into_owned().collect();
                    let safe_since = params
                        .get("since_id")
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(0)
                        .max(0);
                    let safe_limit = params
                        .get("limit")
                        .and_then(|s| s.parse::<i64>().ok())
                        .unwrap_or(50)
                        .clamp(1, MAX_OPEN_API_EVENTS);
                    let (min_id, latest_id) = self.read_open_api_event_bounds();
                    let rows = self
                        .sql()
                        .exec(
                            "SELECT id, event_type, payload, created_at FROM open_api_events WHERE id > ? ORDER BY id ASC LIMIT ?",
                            Some(vec![
                                SqlStorageValue::Integer(safe_since),
                                SqlStorageValue::Integer(safe_limit),
                            ]),
                        )
                        .and_then(|c| c.to_array::<OpenApiEventRow>())
                        .unwrap_or_default();
                    return Response::from_json(&serde_json::json!({
                        "rows": rows,
                        "latest_event_id": latest_id,
                        "min_event_id": min_id,
                    }));
                }
                (Method::Get, "/_internal/openapi-stats") => {
                    let sockets = self.get_open_api_sockets(None);
                    let mut sockets_by_key: HashMap<String, usize> = HashMap::new();
                    for (_, key) in &sockets {
                        *sockets_by_key.entry(key.id.to_string()).or_insert(0) += 1;
                    }
                    let (_, latest_id) = self.read_open_api_event_bounds();
                    return Response::from_json(&serde_json::json!({
                        "total_online_sockets": sockets.len(),
                        "sockets_by_key": sockets_by_key,
                        "latest_event_id": latest_id,
                    }));
                }
                (Method::Post, "/_internal/schedule-alarm") => {
                    let body: ScheduleAlarmReq = Self::read_req_json(&mut req).await?;
                    let scheduled = self.schedule_next_alarm(body.target_epoch_ms).await;
                    return Response::from_json(&serde_json::json!({
                        "ok": true,
                        "scheduled_epoch_ms": scheduled,
                    }));
                }
                _ => return Response::error("Not found", 404),
            }
        }

        let upgrade = req
            .headers()
            .get("upgrade")
            .ok()
            .flatten()
            .unwrap_or_default();
        if !upgrade.eq_ignore_ascii_case("websocket") {
            return Response::error("Expected Upgrade: websocket", 426);
        }

        let params: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let role = match params.get("role").map(String::as_str) {
            Some("admin") => "admin",
            Some("checkout") => "checkout",
            Some("apikey") => "apikey",
            _ => "staff",
        };
        let slug = params
            .get("slug")
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let sid = params
            .get("sid")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let banks: Vec<String> = params
            .get("banks")
            .map(|b| {
                b.split(',')
                    .map(|s| s.trim().to_ascii_uppercase())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        if role == "checkout" && slug.is_empty() {
            return Response::error("Missing checkout slug", 400);
        }

        if role == "apikey" {
            return self.handle_open_api_stream_upgrade(&req, &url);
        }

        let tag = if role == "checkout" {
            format!("checkout:{slug}")
        } else {
            role.to_string()
        };

        if role == "checkout" {
            let mut total_checkout = 0usize;
            for ws in self.state.get_websockets() {
                if self
                    .read_attachment(&ws)
                    .and_then(|a| a.role)
                    .as_deref()
                    == Some("checkout")
                {
                    total_checkout += 1;
                }
            }
            let same_slug = self.state.get_websockets_with_tag(&tag);
            if total_checkout >= MAX_TOTAL_CHECKOUT_SOCKETS
                && same_slug.len() < MAX_CHECKOUT_SOCKETS_PER_SLUG
            {
                return Response::error("Too many active checkout connections", 429);
            }
            if same_slug.len() >= MAX_CHECKOUT_SOCKETS_PER_SLUG {
                let excess = same_slug.len() - MAX_CHECKOUT_SOCKETS_PER_SLUG + 1;
                for ws in same_slug.iter().take(excess) {
                    let _ = ws.close(Some(1000), Some("Superseded by newer checkout connection"));
                }
            }
        }

        let pair = WebSocketPair::new()?;
        self.state.accept_websocket_with_tags(&pair.server, &[&tag]);

        if role == "checkout" {
            let _ = pair.server.serialize_attachment(&WsAttachment {
                role: Some("checkout".to_string()),
                slug: Some(slug),
                ..Default::default()
            });
            let welcome = serde_json::json!({
                "type": "connected",
                "timestamp": now_iso(),
            })
            .to_string();
            let _ = pair.server.send_with_str(&welcome);
        } else {
            let _ = pair.server.serialize_attachment(&WsAttachment {
                role: Some(role.to_string()),
                banks: banks.clone(),
                sid,
                ..Default::default()
            });
            let recent_raw = self.read_recent_transactions();
            let recent: Vec<TransactionRecord> = if role == "staff" {
                recent_raw
                    .into_iter()
                    .filter(|t| is_allowed_for_staff(t, &banks))
                    .map(sanitize_for_staff)
                    .collect()
            } else {
                recent_raw
            };
            let online = self.state.get_websockets().len();
            let welcome = serde_json::json!({
                "type": "connected",
                "online": online,
                "recent": recent,
                "timestamp": now_iso(),
            })
            .to_string();
            let _ = pair.server.send_with_str(&welcome);
        }

        Response::from_websocket(pair.client)
    }

    async fn alarm(&self) -> Result<Response> {
        let Ok(d1_raw) = self.env.d1("DB") else {
            return Response::ok("no db");
        };
        let db = D1Executor::new(d1_raw);
        let app_env = AppEnv::new(self.env.clone());
        let allow_local = app_env.allow_local_webhooks();
        let transport = WorkerWebhookTransport;

        let (_, updated_tx_ids) =
            retry_due_deliveries(&db, &transport, allow_local, &now_ms)
                .await
                .unwrap_or_default();
        for tx_id in updated_tx_ids {
            if let Ok(Some(mut tx)) =
                get_transaction_summary_row(&db, tx_id, &epoch_ms_to_iso(now_ms())).await
            {
                tx.deliveries = Some(Vec::new());
                self.broadcast_transaction_update(&tx);
            }
        }

        let expired_links = expire_due_payment_links(&db, &now_iso())
            .await
            .unwrap_or_default();
        for link in &expired_links {
            self.broadcast_payment_link_update(link);
        }

        if let Ok(Some(next_ms)) = get_next_scheduled_work_epoch_ms(&db, &now_iso()).await {
            let safe_target = (now_ms() + 500).max(next_ms);
            let js_date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(safe_target as f64));
            let _ = self
                .state
                .storage()
                .set_alarm(ScheduledTime::new(js_date))
                .await;
        }

        Response::ok("ok")
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        match message {
            WebSocketIncomingMessage::Binary(bytes) => {
                if bytes.len() > MAX_WS_MESSAGE_BYTES {
                    let _ = ws.close(Some(1009), Some("Message too large"));
                }
            }
            WebSocketIncomingMessage::String(text) => {
                if text.len() > MAX_WS_MESSAGE_BYTES {
                    let _ = ws.close(Some(1009), Some("Message too large"));
                    return Ok(());
                }
                let trimmed = text.trim();
                if trimmed == "ping" {
                    let _ = ws.send_with_str("pong");
                    return Ok(());
                }
                if trimmed.starts_with('{') && trimmed.ends_with('}') {
                    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                        if val.get("type").and_then(|v| v.as_str()) == Some("ping") {
                            let pong = serde_json::json!({
                                "type": "pong",
                                "timestamp": now_iso(),
                            })
                            .to_string();
                            let _ = ws.send_with_str(&pong);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        code: usize,
        reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        let _ = ws.close(Some(code as u16), Some(&reason));
        Ok(())
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        let _ = ws.close(Some(1011), Some("WebSocket error"));
        Ok(())
    }
}

#[cfg(test)]
mod fanout_tests {
    use super::*;

    #[test]
    fn a_credit_event_reuses_one_frame_per_balance_tier() {
        let now = "2026-01-02T03:04:05Z";
        let tx: TransactionRecord = serde_json::from_value(serde_json::json!({
            "id": 1, "amount": 15000, "bank_code": "TPB", "bank_name": "Demo",
            "transaction_type": "credit", "transaction_date": now, "balance_after": 27000,
            "source": "test", "webhook_status": "pending", "created_at": now,
        })).unwrap();
        let mut frames = TransactionFrames {
            event_id: 7,
            timestamp: now,
            tx: &tx,
            by_balance_visibility: [None, None],
        };
        assert_eq!(frames.by_balance_visibility, [None, None]);
        let first = frames.frame(true).as_ptr();
        assert!(frames.by_balance_visibility[0].is_none());
        let second = frames.frame(false).as_ptr();
        for _ in 0..50 {
            assert_eq!(frames.frame(true).as_ptr(), first);
            assert_eq!(frames.frame(false).as_ptr(), second);
        }
        for visible in [true, false] {
            let wire: Value = serde_json::from_str(frames.frame(visible)).unwrap();
            assert_eq!(wire["event_id"], 7);
            assert_eq!(wire["data"]["balance_after"].as_i64(), visible.then_some(27000));
        }
    }
}
