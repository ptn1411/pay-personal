//! Authenticated, structured bank receipts. The caller authenticates the raw
//! request before decoding it; this adapter never promotes notifications,
//! simulations, or manual entries to automatic payment confirmations.
use crate::{db::NativeDb, fill_random, now_ms};
use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::{
    banks::find_bank,
    db::{
        epoch_ms_to_iso, get_settings, parse_iso_to_epoch_ms, webhooks, DbError, DbExecutor,
        RuntimeEnvConfig,
    },
    dispatcher::{self, OutboundHttpResponse, WebhookHttpTransport, MAX_RESPONSE_BYTES},
    pipeline::{commit_parsed_transaction, parse_webhook_payload, resolve_merged_order_prefixes},
    ssrf::{assert_allowed_webhook_url, is_private_or_reserved_ipv4, is_private_or_reserved_ipv6},
    types::{
        InboundChannel, PaymentLinkStatus, TransactionDirection, WebhookAuthType,
        WebhookFilterType, WebhookPayloadFormat, WebhookRule,
    },
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    io::Read,
    net::{IpAddr, SocketAddr},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::Duration,
};

type Reply = Result<(u16, Value), DbError>;

fn invalid(reason: &str) -> Reply {
    Ok((400, json!({"success":false,"error":reason})))
}

fn full_account(account: &str) -> bool {
    (7..=32).contains(&account.len()) && account.bytes().all(|b| b.is_ascii_digit())
}

// The general-purpose parser accepts text, negative/fractional amounts, and
// unknown directions. Never let these permissive defaults decide a payment.
fn bank_fields(raw: Value) -> Option<Map<String, Value>> {
    let Value::Object(mut fields) = raw else {
        return None;
    };
    let sepay = fields.contains_key("transferAmount");
    let field = |direct, sep| if sepay { sep } else { direct };
    let allowed: &[&str] = if sepay {
        &[
            "id",
            "gateway",
            "transactionDate",
            "accountNumber",
            "subAccount",
            "code",
            "content",
            "transferType",
            "description",
            "transferAmount",
            "accumulated",
            "referenceCode",
        ]
    } else {
        &[
            "event_id",
            "bank_code",
            "account_number",
            "amount",
            "transaction_type",
            "reference_code",
            "order_id",
            "description",
            "sender_name",
            "occurred_at",
            "transaction_date",
            "balance_after",
        ]
    };
    if fields.keys().any(|key| !allowed.contains(&key.as_str())) {
        return None;
    }
    let get = |name: &str| fields.get(name).and_then(Value::as_str);
    let bank = find_bank(get(field("bank_code", "gateway")))?;
    let account = get(field("account_number", "accountNumber"))?;
    let amount = fields.get(field("amount", "transferAmount"))?.as_i64()?;
    let reference = get(field("reference_code", "referenceCode"))?;
    let direction = get(field("transaction_type", "transferType"))?;
    if !full_account(account)
        || !(1..=999_999_999_999).contains(&amount)
        || !(4..=128).contains(&reference.len())
        || !reference.bytes().all(|b| b.is_ascii_graphic())
        || !matches!(direction, "credit" | "debit" | "in" | "out")
    {
        return None;
    }
    let order_key = field("order_id", "code");
    if let Some(code) = fields.get(order_key).filter(|v| !v.is_null()) {
        let code = code.as_str()?;
        if code.len() > 32
            || !code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return None;
        }
    }
    for key in [
        "description",
        "content",
        "sender_name",
        "occurred_at",
        "transaction_date",
        "transactionDate",
    ] {
        if let Some(v) = fields.get(key).filter(|v| !v.is_null()) {
            if v.as_str()?.len() > 4096 {
                return None;
            }
        }
    }
    if fields.contains_key("occurred_at") && fields.contains_key("transaction_date") {
        return None;
    }
    // Do not allow the sender's envelope id to override the canonical
    // bank/account/direction/reference replay key.
    fields.remove("event_id");
    fields.remove("id");
    fields.insert(field("bank_code", "gateway").into(), json!(bank.code));
    Some(fields)
}

pub async fn ingest(db: &NativeDb, raw: Value) -> Reply {
    let Some(fields) = bank_fields(raw) else {
        return invalid("Invalid structured receipt: use bank, full account, integer VND, direction and reference.");
    };
    // No HTTP/DNS in the write transaction: either receipt, allocation and
    // outbox commit together, or the sender can safely retry the whole event.
    db.transaction(|tx| block_on(record(tx, fields)))
}

async fn record(db: &dyn DbExecutor, fields: Map<String, Value>) -> Reply {
    let now = now_ms();
    let iso = epoch_ms_to_iso(now);
    let settings = get_settings(db, &RuntimeEnvConfig::default(), &iso, &mut fill_random).await?;
    let prefixes = resolve_merged_order_prefixes(db, &settings).await;
    let envelope = parse_webhook_payload(&fields, &prefixes);
    let parsed = envelope.parsed;
    // Missing dates use receipt time. A supplied timestamp must be valid
    // and cannot advance the ledger clock beyond a small device skew.
    if parsed
        .transaction_date
        .as_deref()
        .is_some_and(|s| parse_iso_to_epoch_ms(s).is_none_or(|booked| booked > now + 30_000))
    {
        return invalid("Invalid or future bank timestamp.");
    }
    let result = commit_parsed_transaction(
        db,
        InboundChannel::Webhook,
        &envelope.event_key,
        &envelope.sender,
        None,
        None,
        &envelope.preview,
        &Value::Object(fields).to_string(),
        parsed,
        &settings,
        false,
        now,
    )
    .await?;
    let outcome = result.outcome;
    if outcome.duplicate {
        // Never disclose the original transaction or a shop's responses.
        if let (Some(existing), Some(incoming)) = (&outcome.transaction, &outcome.parsed) {
            if existing.amount != incoming.amount
                || (incoming.order_id.is_some() && existing.order_id != incoming.order_id)
            {
                return Ok((
                    409,
                    json!({"success":false,"error":"Conflicting bank reference."}),
                ));
            }
        }
    }
    let mut queued = 0;
    let mut allocated = false;
    if let Some(pd) = result.pending_dispatch {
        let tx = &pd.tx;
        // Only the allocation created by this receipt is eligible. This rule
        // deliberately excludes ambiguous memos, expired links and replays.
        if let Some(link) = pd.matched_link {
            allocated = true;
            if tx.transaction_type == TransactionDirection::Credit
                && tx.source == "webhook"
                && tx.bank_code == link.bank_code
                && tx.account_number.as_deref() == Some(&link.account_number)
                && matches!(
                    link.status,
                    PaymentLinkStatus::Underpaid
                        | PaymentLinkStatus::Paid
                        | PaymentLinkStatus::Overpaid
                )
                && link
                    .expires_at
                    .as_deref()
                    .is_none_or(|s| parse_iso_to_epoch_ms(s).is_some_and(|end| now < end))
            {
                for rule in webhooks::list_webhooks(db, true, &iso).await? {
                    // Core's general match also accepts substrings/masks. A
                    // payment callback must target this exact receiving account.
                    if !signed_rule(&rule)
                        || rule.filter_banks[0] != tx.bank_code
                        || rule.filter_account != tx.account_number
                        || !dispatcher::match_webhook_rule(&rule, tx).0
                    {
                        continue;
                    }
                    let body =
                        dispatcher::build_webhook_payload(&rule, tx, Some(&link.order_code), now);
                    webhooks::create_delivery_lease(
                        db, tx.id, rule.id, &rule.name, &rule.url, &body, &iso, &iso,
                    )
                    .await?;
                    queued += 1;
                }
            }
        }
        if queued == 0 {
            webhooks::set_transaction_webhook_status(db, tx.id, "no_endpoint").await?;
        }
    }
    Ok((
        200,
        json!({
            "success":true, "status":outcome.status, "duplicate":outcome.duplicate,
            "transaction_id":outcome.transaction.map(|tx| tx.id),
            "new_allocation":allocated, "queued":queued
        }),
    ))
}

fn strong_key(key: &str) -> bool {
    (32..=256).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_graphic())
}

fn signed_rule(rule: &WebhookRule) -> bool {
    rule.is_active
        && rule.payload_format == WebhookPayloadFormat::Sepay
        && rule.http_method == "POST"
        && rule.require_sepay_ack
        && rule.auth_type == WebhookAuthType::Hmac
        && rule.secret_key.as_deref().is_some_and(strong_key)
        && rule.extra_headers.is_none()
        && rule.filter_type == WebhookFilterType::Credit
        && rule.filter_banks.len() == 1
        && rule.filter_account.as_deref().is_some_and(full_account)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Destination {
    name: String,
    url: String,
    secret_key: String,
    filter_banks: [String; 1],
    filter_account: String,
}

pub async fn create_webhook(db: &NativeDb, raw: Value) -> Reply {
    register(db, raw, allow_demo())
}

fn register(db: &NativeDb, raw: Value, demo: bool) -> Reply {
    let Ok(input) = serde_json::from_value::<Destination>(raw) else {
        return invalid("Expected name, url, secret_key, filter_banks (one bank), filter_account.");
    };
    let Some(bank) = find_bank(Some(&input.filter_banks[0])) else {
        return invalid("Unknown bank.");
    };
    if input.name.trim().is_empty()
        || input.name.len() > 100
        || !strong_key(&input.secret_key)
        || !full_account(&input.filter_account)
    {
        return invalid("Invalid name, account or HMAC key (32-256 printable ASCII characters).");
    }
    let Ok((url, _)) = destination(&input.url, demo) else {
        return invalid("Webhook requires a valid public HTTPS destination.");
    };
    db.transaction(|tx| {
        block_on(async {
            let iso = epoch_ms_to_iso(now_ms());
            if webhooks::list_webhooks(tx, true, &iso)
                .await?
                .iter()
                .any(|w| {
                    w.url == url
                        && w.filter_account.as_deref() == Some(&input.filter_account)
                        && w.filter_banks.iter().any(|code| code == bank.code)
                })
            {
                return Ok((
                    409,
                    json!({"success":false,"error":"Webhook already registered."}),
                ));
            }
            let spec = webhooks::WebhookInput {
                name: Some(input.name),
                url: Some(url),
                secret_key: Some(input.secret_key),
                filter_banks: Some(json!([bank.code])),
                filter_account: Some(input.filter_account),
                payload_format: Some("sepay".into()),
                auth_type: Some("hmac".into()),
                filter_type: Some("credit".into()),
                require_sepay_ack: Some(true),
                ..Default::default()
            };
            let rule = webhooks::create_webhook(tx, &spec, &iso)
                .await
                .map_err(DbError)?;
            Ok((201, json!({"success":true,"id":rule.id,"name":rule.name})))
        })
    })
}

fn allow_demo() -> bool {
    std::env::var("PAY_ALLOW_LOOPBACK_WEBHOOKS").as_deref() == Ok("1")
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !is_private_or_reserved_ipv4(ip)
                && !matches!(
                    ip.octets(),
                    [192, 88, 99, _] | [198, 51, 100, _] | [203, 0, 113, _] | [168, 63, 129, 16]
                )
        }
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&first)
                && !is_private_or_reserved_ipv6(ip)
                && !(first == 0x2001 && second < 0x0200)
                && first != 0x2002
                && !(first == 0x3fff && second < 0x1000)
        }
    }
}

// A timeout cannot cancel libc's resolver. Keep its permit until the OS
// lookup itself exits, including when the waiting HTTP request has timed out.
static DNS_JOBS: AtomicUsize = AtomicUsize::new(0);
struct DnsPermit;
impl Drop for DnsPermit {
    fn drop(&mut self) {
        DNS_JOBS.fetch_sub(1, Ordering::Relaxed);
    }
}

fn destination(raw: &str, demo: bool) -> Result<(String, Vec<SocketAddr>), String> {
    let local =
        demo && (raw.starts_with("http://127.0.0.1:") || raw.starts_with("http://127.0.0.1/"));
    let url = assert_allowed_webhook_url(raw, local)?;
    if raw.len() > 2048
        || url.fragment().is_some()
        || url.port() == Some(0)
        || (local && url.host_str() != Some("127.0.0.1"))
    {
        return Err("Invalid destination".into());
    }
    // Bound the blocking OS lookup; reject mixed public/private results.
    // ureq will use only these validated addresses, never a second DNS lookup.
    let addresses = if url.domain().is_none() {
        url.socket_addrs(|| None).map_err(|_| "Invalid IP")?
    } else {
        DNS_JOBS
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < 4).then_some(n + 1)
            })
            .map_err(|_| "Resolver busy")?;
        let permit = DnsPermit;
        let (send, recv) = mpsc::channel();
        let dns = url.clone();
        std::thread::Builder::new()
            .spawn(move || {
                let _permit = permit;
                let _ = send.send(dns.socket_addrs(|| None));
            })
            .map_err(|_| "DNS unavailable")?;
        recv.recv_timeout(Duration::from_secs(3))
            .map_err(|_| "DNS timeout")?
            .map_err(|_| "DNS failed")?
    };
    if addresses.is_empty()
        || addresses.iter().any(|a| {
            if local {
                a.ip() != std::net::Ipv4Addr::LOCALHOST
            } else {
                !public_ip(a.ip())
            }
        })
    {
        return Err("Destination blocked".into());
    }
    Ok((url.to_string(), addresses))
}

struct Transport {
    demo: bool,
}

#[async_trait(?Send)]
impl WebhookHttpTransport for Transport {
    async fn send_http(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String> {
        if method != "POST" {
            return Err("Only POST allowed".into());
        }
        let (target, pinned) = destination(url, self.demo)?;
        let agent = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout_connect(Duration::from_secs(3))
            .timeout(Duration::from_secs(8))
            .resolver(move |_: &str| Ok(pinned.clone()))
            .build();
        let mut req = agent.post(&target);
        for (k, v) in headers {
            req = req.set(k, v);
        }
        let response = match req.send_bytes(body.unwrap_or_default().as_bytes()) {
            Ok(resp) | Err(ureq::Error::Status(_, resp)) => resp,
            Err(_) => return Err("Webhook connection failed".into()),
        };
        let status = response.status();
        let mut bytes = Vec::new();
        response
            .into_reader()
            .take((MAX_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read webhook response")?;
        Ok(OutboundHttpResponse {
            status,
            body: String::from_utf8(bytes).unwrap_or_default(),
            // Suppress even the Worker's Apps Script redirect exception.
            location: None,
        })
    }
}

/// One non-overlapping consumer per database. Delivery ID stays fixed across
/// retries; shops should deduplicate it if they accepted an ACK that was lost.
pub async fn retry(db: &NativeDb) -> Result<usize, DbError> {
    let demo = allow_demo();
    let transport = Transport { demo };
    let iso = epoch_ms_to_iso(now_ms());
    let due = webhooks::list_due_deliveries(db, &iso, 15).await?;
    for &(id, tx_id) in &due {
        let Some(delivery) = webhooks::get_delivery_by_id(db, id, &iso).await? else {
            continue;
        };
        let active = webhooks::get_webhook_by_id(db, delivery.webhook_id, &iso)
            .await?
            .is_some_and(|r| signed_rule(&r) && r.url == delivery.url);
        if !active {
            db.execute(
                "UPDATE webhook_deliveries SET status='dead', error_code='SUPERSEDED' WHERE id=?",
                &[id.into()],
            )
            .await?;
            if let Some(id) = tx_id {
                webhooks::recompute_transaction_webhook_status(db, id).await?;
            }
            continue;
        }
        dispatcher::execute_delivery_by_id(db, &transport, id, demo, &now_ms).await?;
    }
    Ok(due.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pay_core::db::{create_payment_link, ensure_schema, row_i64, CreatePaymentLinkInput};

    fn receipt() -> Value {
        json!({"bank_code":"VCB","account_number":"1234567890","amount":150000,
            "reference_code":"BANK001","transaction_type":"credit","order_id":"DH123"})
    }

    async fn fixture() -> NativeDb {
        let db = NativeDb::in_memory().unwrap();
        ensure_schema(&db, &epoch_ms_to_iso(now_ms()))
            .await
            .unwrap();
        create_payment_link(
            &db,
            CreatePaymentLinkInput {
                order_code: Some("DH123".into()),
                expected_amount: Some(150000),
                bank_code: "VCB".into(),
                account_number: "1234567890".into(),
                account_holder: "TEST".into(),
                expires_in_minutes: Some(5),
                ..Default::default()
            },
            now_ms(),
            &mut fill_random,
        )
        .await
        .unwrap();
        let dest = json!({"name":"Shop","url":"http://127.0.0.1:12345/shop",
            "secret_key":"x".repeat(32),"filter_banks":["VCB"],"filter_account":"1234567890"});
        let (status, reply) = register(&db, dest.clone(), true).unwrap();
        assert_eq!(status, 201);
        assert!(reply.get("secret_key").is_none());
        assert_eq!(register(&db, dest, true).unwrap().0, 409);
        db
    }

    #[test]
    fn strict_receipts_and_public_destinations() {
        assert!(bank_fields(receipt()).is_some());
        for (name, value) in [
            ("account_number", json!("***7890")),
            ("transaction_type", json!("unexpected")),
            ("amount", json!(-1)),
            ("amount", json!(1.25)),
            ("reference_code", json!(null)),
            ("source", json!("manual")),
            ("transaction", json!({})),
            ("bank_code", json!("OTHER")),
        ] {
            let mut raw = receipt();
            raw[name] = value;
            assert!(bank_fields(raw).is_none(), "unexpected {name}");
        }
        for bad in [
            "http://127.0.0.1:1234/",
            "https://127.0.0.1/",
            "https://10.0.0.1/",
            "https://[::ffff:127.0.0.1]/",
            "https://169.254.169.254/",
            "https://[2002:0a00:1::]/",
            "https://192.0.2.10/",
            "https://203.0.113.5/",
        ] {
            assert!(destination(bad, false).is_err(), "{bad}");
        }
        assert!(destination("http://127.0.0.2:1234/", true).is_err());
        assert!(destination("http://127.0.0.1:1234/", true).is_ok());
    }

    #[test]
    fn receipt_allocation_and_signed_outbox_are_atomic_and_idempotent() {
        block_on(async {
            let db = fixture().await;
            db.execute(
                "CREATE TRIGGER stop_send BEFORE INSERT ON webhook_deliveries
                BEGIN SELECT RAISE(ABORT,'synthetic outbox failure'); END",
                &[],
            )
            .await
            .unwrap();
            assert!(ingest(&db, receipt()).await.is_err());
            db.execute("DROP TRIGGER stop_send", &[]).await.unwrap();
            let (_, first) = ingest(&db, receipt()).await.unwrap();
            assert_eq!(first["new_allocation"], true);
            assert_eq!(first["queued"], 1);
            let sepay = json!({"id":42,"gateway":"Vietcombank","accountNumber":"1234567890",
                "transferAmount":150000,"referenceCode":"BANK001","transferType":"in","code":"DH123"});
            let (_, replay) = ingest(&db, sepay).await.unwrap();
            assert_eq!(replay["duplicate"], true);
            assert_eq!(replay["queued"], 0);
            let mut conflict = receipt();
            conflict["amount"] = json!(1);
            assert_eq!(ingest(&db, conflict).await.unwrap().0, 409);
            let row = db
                .query_one(
                    "SELECT (SELECT COUNT(*) FROM transactions) AS tx,
                (SELECT COUNT(*) FROM webhook_deliveries) AS jobs, paid_amount FROM payment_links",
                    &[],
                )
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row_i64(&row, "tx"), 1);
            assert_eq!(row_i64(&row, "jobs"), 1);
            assert_eq!(row_i64(&row, "paid_amount"), 150000);
        });
    }

    #[test]
    fn wrong_account_debit_unknown_order_and_expiry_stay_ledger_only() {
        block_on(async {
            let db = fixture().await;
            for (key, val) in [
                ("account_number", "91234567890"),
                ("transaction_type", "debit"),
                ("order_id", "DH999"),
            ] {
                let mut raw = receipt();
                raw["reference_code"] = json!(format!("REF-{key}"));
                raw[key] = json!(val);
                let (status, event) = ingest(&db, raw).await.unwrap();
                assert_eq!(status, 200);
                assert_eq!(event["new_allocation"], false);
                assert_eq!(event["queued"], 0);
            }
            let mut future = receipt();
            future["transaction_date"] = json!(epoch_ms_to_iso(now_ms() + 86_400_000));
            assert_eq!(ingest(&db, future).await.unwrap().0, 400);
            db.execute(
                "UPDATE payment_links SET expires_at='2000-01-01T00:00:00Z'",
                &[],
            )
            .await
            .unwrap();
            let (_, late) = ingest(&db, receipt()).await.unwrap();
            assert_eq!(late["status"], "processed");
            assert_eq!(late["new_allocation"], false);
            assert_eq!(late["queued"], 0);
            let row = db.query_one("SELECT (SELECT COUNT(*) FROM transactions) AS tx, paid_amount FROM payment_links",&[]).await.unwrap().unwrap();
            assert_eq!(row_i64(&row, "tx"), 4);
            assert_eq!(row_i64(&row, "paid_amount"), 0);
        });
    }
}
