//! Read and create payment links on the native server. Authentication runs in
//! the HTTP router; the public response is always built from an allowlist.
use crate::{db::NativeDb, fill_random, now_ms};
use pay_core::{
    banks::{find_bank, VIETQR_BANKS},
    db::{
        add_bank_account, create_payment_link, epoch_ms_to_iso, get_dashboard_summary,
        get_public_payment_link_by_slug, list_bank_accounts, list_payment_links, list_transactions,
        parse_iso_to_epoch_ms, CreatePaymentLinkInput, DbError, TransactionQueryFilters,
    },
    qr_png::render_vietqr_svg,
    types::{PaymentLinkStatus as Status, PublicPaymentCheckout},
    vietqr::{generate_vietqr_payload, VietQrPayloadParams},
};
use serde::Deserialize;
use serde_json::{json, Value};

type Response = Result<(u16, Value), DbError>;
const MAX_AMOUNT: i64 = 999_999_999_999;
const PUBLIC: &str = "/api/public/payment-links/";

fn error(status: u16, message: &str) -> Response {
    Ok((status, json!({"error": message})))
}

fn account_number_ok(s: &str) -> bool {
    (7..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn code_ok(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        && s.bytes().any(|c| c.is_ascii_alphanumeric())
}

fn text_ok(s: &str, limit: usize) -> bool {
    !s.chars().any(char::is_control) && s.chars().count() <= limit
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Account {
    bank_code: String,
    account_number: String,
    account_holder: String,
    is_default: Option<bool>,
}

async fn save_account(db: &NativeDb, body: Value, now: &str) -> Response {
    let Ok(input) = serde_json::from_value::<Account>(body) else {
        return error(400, "Cần ngân hàng, số tài khoản và tên chủ tài khoản.");
    };
    let Some(bank) = find_bank(Some(&input.bank_code)) else {
        return error(400, "Ngân hàng không hợp lệ.");
    };
    let number = input.account_number.trim();
    let holder = input.account_holder.trim();
    if !account_number_ok(number) {
        return error(400, "Số tài khoản phải có 7 đến 32 chữ số.");
    }
    if holder.is_empty() || !text_ok(holder, 120) {
        return error(400, "Tên chủ tài khoản cần từ 1 đến 120 ký tự.");
    }
    let saved = list_bank_accounts(db, now).await?;
    let duplicate = "Tài khoản này đã được thêm.";
    if saved
        .iter()
        .any(|a| a.bank_code == bank.code && a.account_number == number)
    {
        return error(409, duplicate);
    }
    match add_bank_account(
        db,
        bank.code,
        number,
        holder,
        None,
        input.is_default.unwrap_or(saved.is_empty()),
        now,
    )
    .await
    {
        Ok(accounts) => Ok((201, json!({"accounts": accounts}))),
        // The native unique index also protects against simultaneous submissions.
        Err(e) if e.contains("UNIQUE constraint failed: bank_accounts.") => error(409, duplicate),
        Err(e) => Err(DbError(e)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    account_id: i64,
    expected_amount: i64,
    order_code: Option<String>,
    title: Option<String>,
    customer_name: Option<String>,
    expires_in_minutes: Option<i64>,
}

async fn save_order(db: &NativeDb, body: Value, ms: i64) -> Response {
    let Ok(order) = serde_json::from_value::<Order>(body) else {
        return error(400, "Chọn tài khoản đã lưu và nhập số tiền nguyên (VND).");
    };
    if !(1..=MAX_AMOUNT).contains(&order.expected_amount) {
        return error(400, "Số tiền phải từ 1 đến 999.999.999.999 VND.");
    }
    if order
        .expires_in_minutes
        .is_some_and(|m| !(1..=525_600).contains(&m))
    {
        return error(400, "Thời hạn phải từ 1 đến 525.600 phút.");
    }
    let code = order.order_code.filter(|s| !s.trim().is_empty());
    if code.as_deref().is_some_and(|s| !code_ok(s)) {
        return error(
            400,
            "Mã đơn tối đa 32 ký tự, chỉ dùng A-Z, 0-9, dấu - hoặc _.",
        );
    }
    let title = order.title.unwrap_or_default();
    if !text_ok(&title, 160)
        || order
            .customer_name
            .as_deref()
            .is_some_and(|s| !text_ok(s, 120))
    {
        return error(400, "Tiêu đề tối đa 160 ký tự, tên khách tối đa 120 ký tự.");
    }
    // Never take a transfer destination from a checkout URL or arbitrary JSON.
    let Some(account) = list_bank_accounts(db, &epoch_ms_to_iso(ms))
        .await?
        .into_iter()
        .find(|a| a.id == order.account_id)
    else {
        return error(400, "Tài khoản nhận tiền chưa được cấu hình.");
    };
    if !account_number_ok(&account.account_number)
        || account.account_holder.trim().is_empty()
        || find_bank(Some(&account.bank_code)).is_none_or(|b| b.bin != account.bank_bin)
    {
        return error(409, "Vui lòng kiểm tra lại tài khoản nhận tiền.");
    }
    let input = CreatePaymentLinkInput {
        title,
        order_code: code,
        customer_name: order.customer_name,
        expected_amount: Some(order.expected_amount),
        expires_in_minutes: order.expires_in_minutes,
        bank_code: account.bank_code,
        account_number: account.account_number,
        account_holder: account.account_holder,
        ..Default::default()
    };
    match create_payment_link(db, input, ms, &mut fill_random).await {
        Ok(link) => Ok((201, json!({"link": link}))),
        Err(e) if e.starts_with("Mã đơn ") && e.contains("đã tồn tại") => {
            error(409, "Mã đơn đã tồn tại. Vui lòng chọn mã khác.")
        }
        Err(e) => Err(DbError(e)),
    }
}

// Core expires pending links lazily. Apply the same deadline to partially paid
// links and fail closed for malformed timestamps, including at the exact cutoff.
fn current_status(status: Status, deadline: Option<&str>, now: i64) -> Status {
    if matches!(status, Status::Pending | Status::Underpaid)
        && deadline.is_some_and(|s| parse_iso_to_epoch_ms(s).is_none_or(|end| end <= now))
    {
        Status::Expired
    } else {
        status
    }
}

fn checkout(c: PublicPaymentCheckout, ms: i64) -> Response {
    let status = current_status(c.status, c.expires_at.as_deref(), ms);
    let mut data = json!({
        "slug": c.slug, "order_code": c.order_code, "title": c.title, "status": status,
        "expected_amount": c.expected_amount, "paid_amount": c.paid_amount,
        "remaining_amount": c.remaining_amount, "expires_at": c.expires_at,
    });
    if matches!(status, Status::Pending | Status::Underpaid) {
        if !(1..=MAX_AMOUNT).contains(&c.expected_amount)
            || !(0..c.expected_amount).contains(&c.paid_amount)
            || c.remaining_amount != c.expected_amount - c.paid_amount
            || !account_number_ok(&c.account_number)
            || c.account_holder.trim().is_empty()
            || !code_ok(&c.order_code)
            || find_bank(Some(&c.bank_code)).is_none_or(|b| b.bin != c.bank_bin)
        {
            return error(409, "Chưa thể hiển thị hướng dẫn chuyển khoản.");
        }
        let payload = generate_vietqr_payload(VietQrPayloadParams {
            bin: &c.bank_bin,
            account_number: &c.account_number,
            amount: Some(c.remaining_amount as f64),
            add_info: Some(&c.order_code),
            service_code: None,
        })
        .map_err(DbError)?;
        data["qr_svg"] = json!(render_vietqr_svg(&payload).map_err(DbError)?);
        data["bank_code"] = json!(c.bank_code);
        data["bank_name"] = json!(c.bank_name);
        data["account_number"] = json!(c.account_number);
        data["account_holder"] = json!(c.account_holder);
        data["transfer_content"] = json!(c.order_code);
    }
    Ok((200, data))
}

fn paging(query: &str, allow_page: bool) -> Option<(i64, i64)> {
    let (mut page, mut limit) = (None, None);
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let (key, value) = pair.split_once('=')?;
        let n: i64 = value.parse().ok()?;
        match key {
            "page" if allow_page && page.is_none() && (1..=1_000_000).contains(&n) => {
                page = Some(n)
            }
            "limit" if limit.is_none() && (1..=200).contains(&n) => limit = Some(n),
            _ => return None,
        }
    }
    Some((page.unwrap_or(1), limit.unwrap_or(100)))
}

pub async fn run(db: &NativeDb, method: &str, path: &str, body: Value) -> Response {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let ms = now_ms();
    let now = epoch_ms_to_iso(ms);
    match (method, path) {
        ("GET", "/api/admin/banks") => {
            let banks: Vec<_> = VIETQR_BANKS
                .iter()
                .map(|b| json!({"code":b.code, "name":b.short_name}))
                .collect();
            Ok((200, json!({"banks":banks})))
        }
        ("GET", "/api/admin/accounts") => Ok((
            200,
            json!({"accounts": list_bank_accounts(db, &now).await?}),
        )),
        ("POST", "/api/admin/accounts") => save_account(db, body, &now).await,
        ("POST", "/api/admin/payment-links") => save_order(db, body, ms).await,
        ("GET", "/api/admin/payment-links") => {
            let Some((_, limit)) = paging(query, false) else {
                return error(400, "Giới hạn phải từ 1 đến 200.");
            };
            let mut links = list_payment_links(db, None, limit, &now).await?;
            for link in &mut links {
                link.status = current_status(link.status, link.expires_at.as_deref(), ms);
            }
            Ok((200, json!({"links": links})))
        }
        ("GET", "/api/admin/transactions") => {
            let Some((page, limit)) = paging(query, true) else {
                return error(400, "Số trang hoặc giới hạn không hợp lệ.");
            };
            let filters = TransactionQueryFilters {
                page: Some(page),
                limit: Some(limit),
                ..Default::default()
            };
            Ok((200, json!(list_transactions(db, &filters, &now).await?)))
        }
        ("GET", "/api/admin/dashboard") => Ok((200, json!(get_dashboard_summary(db, ms).await?))),
        ("GET", p) if p.starts_with(PUBLIC) => {
            let slug = &p[PUBLIC.len()..];
            if (8..=64).contains(&slug.len()) && slug.bytes().all(|b| b.is_ascii_alphanumeric()) {
                if let Some(c) =
                    get_public_payment_link_by_slug(db, slug, "Pay Personal", None, &now).await?
                {
                    return checkout(c, ms);
                }
            }
            error(404, "Không tìm thấy liên kết thanh toán.")
        }
        _ => error(404, "Không tìm thấy đường dẫn."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_lite::future::block_on;

    const ACCOUNTS: &str = "/api/admin/accounts";
    const LINKS: &str = "/api/admin/payment-links";

    fn test_db() -> NativeDb {
        let db = NativeDb::in_memory().unwrap();
        block_on(pay_core::db::ensure_schema(&db, &epoch_ms_to_iso(now_ms()))).unwrap();
        db
    }

    fn request(db: &NativeDb, method: &str, url: &str, body: Value, status: u16) -> Value {
        let (code, data) = block_on(run(db, method, url, body)).unwrap();
        assert_eq!(code, status, "{method} {url}: {data}");
        data
    }

    fn account(number: &str) -> Value {
        json!({"bank_code":"VCB","account_number":number,"account_holder":"SHOP TEST"})
    }

    #[test]
    fn guards_account_and_order_inputs_before_writing() {
        let db = test_db();
        request(&db, "POST", ACCOUNTS, account("123456"), 400);
        request(&db, "POST", ACCOUNTS, account("0123456789"), 201);
        request(&db, "POST", ACCOUNTS, account("0123456789"), 409);
        let accounts = request(&db, "GET", ACCOUNTS, Value::Null, 200);
        assert_eq!(accounts["accounts"].as_array().unwrap().len(), 1);
        let id = &accounts["accounts"][0]["id"];
        for body in [
            json!({"account_id":999,"expected_amount":100}),
            json!({"account_id":id,"expected_amount":-1}),
            json!({"account_id":id,"expected_amount":1.5}),
            json!({"account_id":id,"expected_amount":100,"expires_in_minutes":i64::MAX}),
            json!({"account_id":id,"expected_amount":100,"order_code":"PAY 123"}),
            json!({"account_id":id,"expected_amount":100,"account_number":"99999999"}),
        ] {
            request(&db, "POST", LINKS, body, 400);
        }
        assert_eq!(
            request(&db, "GET", LINKS, Value::Null, 200)["links"],
            json!([])
        );
    }

    #[test]
    fn checkout_uses_selected_account_and_only_the_remaining_amount() {
        let db = test_db();
        request(&db, "POST", ACCOUNTS, account("0001234567"), 201);
        let saved = request(&db, "POST", ACCOUNTS, account("9991234567"), 201);
        let target = saved["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["account_number"] == "9991234567")
            .unwrap();
        let order = json!({"account_id":target["id"],"order_code":"pay123456","expected_amount":125000,
            "customer_name":"PRIVATE CUSTOMER","expires_in_minutes":30});
        let created = request(&db, "POST", LINKS, order.clone(), 201);
        request(&db, "POST", LINKS, order, 409);
        let slug = created["link"]["slug"].as_str().unwrap();
        let public = request(
            &db,
            "GET",
            &format!("{PUBLIC}{slug}?amount=1"),
            Value::Null,
            200,
        );
        assert_eq!(public["account_number"], "9991234567");
        assert_eq!(public["transfer_content"], "PAY123456");
        assert_eq!(public["remaining_amount"], 125000);
        for private in ["customer_name", "id", "items", "matched_tx_id", "bank_bin"] {
            assert!(public.get(private).is_none());
        }
        let ms = now_ms();
        let mut c = block_on(get_public_payment_link_by_slug(
            &db,
            slug,
            "test",
            None,
            &epoch_ms_to_iso(ms),
        ))
        .unwrap()
        .unwrap();
        c.status = Status::Underpaid;
        c.paid_amount = 25_000;
        c.remaining_amount = 100_000;
        let partial = checkout(c.clone(), ms).unwrap().1;
        let payload = generate_vietqr_payload(VietQrPayloadParams {
            bin: "970436",
            account_number: "9991234567",
            amount: Some(100_000.0),
            add_info: Some("PAY123456"),
            service_code: None,
        })
        .unwrap();
        assert_eq!(partial["qr_svg"], render_vietqr_svg(&payload).unwrap());
        assert_ne!(partial["qr_svg"], public["qr_svg"]);
        let deadline = parse_iso_to_epoch_ms(c.expires_at.as_deref().unwrap()).unwrap();
        assert_eq!(
            checkout(c.clone(), deadline).unwrap().1["status"],
            "expired"
        );
        for status in [
            Status::Paid,
            Status::Overpaid,
            Status::Cancelled,
            Status::Expired,
        ] {
            c.status = status;
            let closed = checkout(c.clone(), ms).unwrap().1;
            for key in [
                "qr_svg",
                "transfer_content",
                "bank_code",
                "account_number",
                "account_holder",
            ] {
                assert!(closed.get(key).is_none());
            }
        }
    }

    #[test]
    fn list_bounds_and_public_path() {
        let db = test_db();
        let tx = request(
            &db,
            "GET",
            "/api/admin/transactions?page=2&limit=12",
            Value::Null,
            200,
        );
        assert_eq!(tx, json!({"page":2,"limit":12,"total":0,"data":[]}));
        let dash = request(&db, "GET", "/api/admin/dashboard", Value::Null, 200);
        assert_eq!(dash["total_count"], 0);
        for q in [
            "page=0",
            "limit=1&limit=2",
            "limit=201",
            "page=9223372036854775807",
        ] {
            assert!(paging(q, true).is_none());
        }
        request(&db, "GET", &format!("{PUBLIC}notfound"), Value::Null, 404);
        request(
            &db,
            "GET",
            &format!("{PUBLIC}invalid/slug"),
            Value::Null,
            404,
        );
        assert_eq!(
            current_status(Status::Underpaid, Some("invalid"), 0),
            Status::Expired
        );
    }
}
