use crate::banks::find_bank;
use crate::parser::filters::{
    decode_html_entities, extract_html_table_key_values_ordered, extract_order_id,
    extract_unsigned_vnd_amount, fold_vietnamese, html_to_clean_text,
    is_explicit_non_transaction_notice, is_order_boundary_byte, next_byte_at, normalize_key,
    normalize_push_notification_text, parse_numeric_vnd, parse_vn_date_time_to_iso, prev_byte_at,
    strip_card_product_names, strip_noise_for_bank_parsing,
};
use crate::types::{ParsedTransactionResult, TransactionDirection};
use regex_lite::Regex;
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub fn empty_result(bank_code: &str, bank_name: &str) -> ParsedTransactionResult {
    ParsedTransactionResult {
        is_transaction: false,
        bank_code: bank_code.to_string(),
        bank_name: bank_name.to_string(),
        amount: 0,
        transaction_type: TransactionDirection::Credit,
        order_id: None,
        reference_code: None,
        account_number: None,
        sender_name: None,
        sender_account: None,
        sender_bank: None,
        transaction_date: None,
        balance_after: None,
        description: None,
        raw_fields: BTreeMap::new(),
    }
}

fn clean_owner_account(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    static DASH_RE: OnceLock<Regex> = OnceLock::new();
    let stripped = DASH_RE
        .get_or_init(|| Regex::new(r"\s*[-–].*$").unwrap())
        .replace(raw, "")
        .trim()
        .to_string();
    if stripped.is_empty() {
        return None;
    }
    Some(stripped)
}

pub fn parse_cake_email(
    html: &str,
    text: &str,
    custom_prefixes: &[String],
) -> ParsedTransactionResult {
    let mut res = empty_result("CAKE", "Cake by VPBank");
    let clean_text = if !text.is_empty() {
        decode_html_entities(text)
    } else {
        html_to_clean_text(html)
    };
    let table_fields = extract_html_table_key_values_ordered(html);
    res.raw_fields = table_fields.iter().cloned().collect();

    let mut raw_amount: Option<String> = None;
    let mut raw_balance: Option<String> = None;
    let mut recv_acc: Option<String> = None;
    let mut send_acc: Option<String> = None;
    let mut generic_acc: Option<String> = None;
    let mut sender_name: Option<String> = None;
    let mut receiver_name: Option<String> = None;
    let mut sender_bank: Option<String> = None;
    let mut tx_type_label: Option<String> = None;

    static REF_TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    let ref_token_re = REF_TOKEN_RE.get_or_init(|| Regex::new(r"[0-9A-Za-z_-]{4,30}").unwrap());

    for (raw_key, val) in &table_fields {
        let k = normalize_key(raw_key);
        if k.contains("sotien") || k == "amount" {
            raw_amount = Some(val.clone());
        } else if k.contains("sotaikhoannhan") || k.contains("taikhoannhan") || k == "tknhan" {
            recv_acc = Some(val.trim().to_string());
        } else if k.contains("sotaikhoanchuyen") || k.contains("taikhoanchuyen") || k == "tkchuyen"
        {
            send_acc = Some(val.trim().to_string());
        } else if k == "taikhoan" || k == "sotaikhoan" {
            generic_acc = Some(val.trim().to_string());
        } else if k.contains("tennguoichuyen") || k == "nguoichuyen" {
            sender_name = Some(val.trim().to_string());
        } else if k.contains("tennguoinhan") || k == "nguoinhan" {
            receiver_name = Some(val.trim().to_string());
        } else if k.contains("nganhangchuyen") || k.contains("nganhangnhan") {
            sender_bank = Some(val.trim().to_string());
        } else if k.contains("loaigiaodich") {
            tx_type_label = Some(val.trim().to_string());
        } else if k.contains("magiaodich") || k == "magd" || k == "refno" {
            res.reference_code = Some(
                ref_token_re
                    .find(val)
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| val.trim().to_string()),
            );
        } else if k.contains("ngaygiogiaodich") || k.contains("thoigian") || k.contains("ngaygiaodich")
        {
            res.transaction_date = parse_vn_date_time_to_iso(Some(val));
        } else if k.contains("noidunggiao")
            || k.contains("noidung")
            || k.contains("loinhan")
            || k.contains("mota")
        {
            res.description = Some(val.trim().to_string());
        } else if k.contains("sodumoi")
            || k.contains("soduhientai")
            || k.contains("sodusaugiaodich")
        {
            raw_balance = Some(val.clone());
        }
    }

    if recv_acc.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:tài khoản nhận|tai khoan nhan)[:\t ]*\r?\n?\s*([^\n\r]+)")
                    .unwrap()
            })
            .captures(&clean_text)
        {
            recv_acc = Some(c[1].trim().to_string());
        }
    }
    if send_acc.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:tài khoản chuyển|tai khoan chuyen)[:\t ]*\r?\n?\s*([^\n\r]+)")
                    .unwrap()
            })
            .captures(&clean_text)
        {
            send_acc = Some(c[1].trim().to_string());
        }
    }
    if generic_acc.is_none() && recv_acc.is_none() && send_acc.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:tài khoản|tai khoan)(?:\s+thanh\s+toán|\s+thanh\s+toan)?[:\t ]*\r?\n?\s*([0-9]{6,16})",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            generic_acc = Some(c[1].trim().to_string());
        }
    }
    if sender_name.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:tên người chuyển|ten nguoi chuyen)[:\t ]*\r?\n?\s*([^\n\r]+)")
                    .unwrap()
            })
            .captures(&clean_text)
        {
            sender_name = Some(c[1].trim().to_string());
        }
    }
    if raw_amount.is_none() {
        static RE1: OnceLock<Regex> = OnceLock::new();
        static RE2: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE1
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:số tiền(?: giao dịch)?|so tien(?: giao dich)?)[:\t ]*\r?\n?\s*([+-]?\s*[0-9.,]{1,20}\s*(?:đ|vnd|d)?)",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            raw_amount = Some(c[1].to_string());
        } else {
            let re2 = RE2.get_or_init(|| {
                Regex::new(
                    r"(?i)([+-]\s*[0-9]{1,3}(?:[.,][0-9]{3})+|[+-]\s*[0-9]{1,6})\s*(?:đ|vnd|\s+d)\b",
                )
                .unwrap()
            });
            for c in re2.captures_iter(&clean_text) {
                let m = c.get(0).unwrap();
                if !prev_byte_at(&clean_text, m.start()).is_some_and(|b| b.is_ascii_alphanumeric()) {
                    raw_amount = Some(c[1].to_string());
                    break;
                }
            }
        }
    }
    if res.description.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:nội dung giao dịch|noi dung giao dich|nội dung|noi dung)[:\t ]*\r?\n?\s*([^\n\r]+)",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            res.description = Some(c[1].trim().to_string());
        }
    }
    if res.reference_code.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:mã giao dịch|ma giao dich|ma gd)[:\t ]*\r?\n?\s*([0-9A-Za-z_-]{4,30})",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            res.reference_code = Some(c[1].to_string());
        }
    }
    if res.transaction_date.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:ngày giờ giao dịch|ngay gio giao dich)[:\t ]*\r?\n?\s*([^\n\r]+)",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            res.transaction_date = parse_vn_date_time_to_iso(Some(&c[1]));
        }
    }

    let (amt, amt_dir) = parse_numeric_vnd(raw_amount.as_deref());
    let (bal, _) = parse_numeric_vnd(raw_balance.as_deref());
    res.amount = amt;
    res.balance_after = if bal > 0 { Some(bal) } else { None };

    static DEBIT_LABEL_RE: OnceLock<Regex> = OnceLock::new();
    static INTEREST_RE: OnceLock<Regex> = OnceLock::new();
    static DEBIT_BODY_RE: OnceLock<Regex> = OnceLock::new();
    let debit_label_re = DEBIT_LABEL_RE.get_or_init(|| Regex::new(r"(?i)thanh toán|rút tiền").unwrap());
    let interest_re = INTEREST_RE.get_or_init(|| Regex::new(r"(?i)trả lãi").unwrap());
    let debit_body_re = DEBIT_BODY_RE
        .get_or_init(|| Regex::new(r"(?i)chuyển tiền đến|chuyển tiền đi|rút tiền|ghi nợ").unwrap());

    if let Some(d) = amt_dir {
        res.transaction_type = d;
    } else if tx_type_label
        .as_deref()
        .is_some_and(|l| debit_label_re.is_match(l) && !interest_re.is_match(l))
        || (debit_body_re.is_match(&clean_text)
            && raw_amount.as_deref().is_some_and(|a| a.contains('-')))
    {
        res.transaction_type = TransactionDirection::Debit;
    } else {
        res.transaction_type = TransactionDirection::Credit;
    }

    static DASH_SUFFIX_RE: OnceLock<Regex> = OnceLock::new();
    let dash_re = DASH_SUFFIX_RE.get_or_init(|| Regex::new(r"\s*[-–].*$").unwrap());

    if res.transaction_type == TransactionDirection::Debit {
        res.account_number = clean_owner_account(send_acc.as_deref().or(generic_acc.as_deref()));
        res.sender_account = recv_acc
            .as_deref()
            .map(|s| dash_re.replace(s, "").trim().to_string());
        res.sender_name = receiver_name.or(sender_name);
    } else {
        res.account_number = clean_owner_account(recv_acc.as_deref().or(generic_acc.as_deref()));
        res.sender_account = send_acc
            .as_deref()
            .map(|s| dash_re.replace(s, "").trim().to_string());
        res.sender_name = sender_name;
    }
    res.sender_bank = sender_bank;
    res.order_id = extract_order_id(res.description.as_deref(), custom_prefixes, None)
        .or_else(|| extract_order_id(Some(&clean_text), custom_prefixes, None));
    res.is_transaction = res.amount > 0;
    res
}

pub fn parse_acb_email(
    html: &str,
    text: &str,
    custom_prefixes: &[String],
) -> ParsedTransactionResult {
    let mut res = empty_result("ACB", "ACB");
    let clean_text = if !text.is_empty() {
        decode_html_entities(text)
    } else {
        html_to_clean_text(html)
    };
    let table_fields = extract_html_table_key_values_ordered(html);
    res.raw_fields = table_fields.iter().cloned().collect();

    let mut raw_amount: Option<String> = None;
    let mut raw_balance: Option<String> = None;
    let mut direction_hint: Option<TransactionDirection> = None;

    static CREDIT_RE: OnceLock<Regex> = OnceLock::new();
    static DEBIT_RE: OnceLock<Regex> = OnceLock::new();
    let credit_re = CREDIT_RE.get_or_init(|| Regex::new(r"(?i)ghi c[oó]|credit").unwrap());
    let debit_re = DEBIT_RE.get_or_init(|| Regex::new(r"(?i)ghi n[oợ]|debit").unwrap());

    for (raw_key, val) in &table_fields {
        let k = normalize_key(raw_key);
        if k.contains("giaodichmoinhat") || k.contains("latesttransaction") {
            raw_amount = Some(val.clone());
            if credit_re.is_match(val) {
                direction_hint = Some(TransactionDirection::Credit);
            } else if debit_re.is_match(val) {
                direction_hint = Some(TransactionDirection::Debit);
            }
        } else if k.contains("noidung") || k.contains("content") {
            res.description = Some(val.trim().to_string());
        } else if k.contains("sodumoi") || k.contains("updatedaccountbalance") {
            raw_balance = Some(val.clone());
        }
    }

    // ACB SMS / App Push header:
    // "ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: ..."
    static SMS_HDR_RE: OnceLock<Regex> = OnceLock::new();
    let sms_hdr_caps = SMS_HDR_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)\bTK\s+([0-9xX*]{6,19})(?:\s*\(([A-Za-z]{3})\))?\s*([+-]\s*[0-9][0-9.,]*)\s*(?:VND|vnd|đ|Đ|₫)?(?:\s+(?:luc|lúc)\s+(\d{1,2}:\d{2}(?::\d{2})?[,\s]+\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}[,\s]+\d{1,2}:\d{2}(?::\d{2})?|[^\r\n.]+))?",
            )
            .unwrap()
        })
        .captures(&clean_text);
    let mut sms_luc_date: Option<String> = None;
    if let Some(ref c) = sms_hdr_caps {
        if res.account_number.is_none() {
            res.account_number = Some(c[1].trim().to_string());
        }
        if raw_amount.is_none() {
            raw_amount = Some(c[3].trim().to_string());
        }
        sms_luc_date = c.get(4).map(|m| m.as_str().trim().to_string());
    }

    if raw_amount.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:giao d[iị]ch m[oớ]i nh[aấ]t|latest transaction)[:\s]*(?:ghi c[oó]|ghi n[oợ]|credit|debit)?[:\s]*([+-]?\s*[0-9.,]{1,20}\s*(?:đ|vnd|d)?)",
                )
                .unwrap()
            })
            .captures(&clean_text)
        {
            raw_amount = Some(c[1].to_string());
        }
    }
    if direction_hint.is_none() {
        if credit_re.is_match(&clean_text) {
            direction_hint = Some(TransactionDirection::Credit);
        } else if debit_re.is_match(&clean_text) {
            direction_hint = Some(TransactionDirection::Debit);
        }
    }
    if raw_balance.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        static RE_SMS_BAL: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:s[oố] d[uư] m[oớ]i(?: c[uủ]a t[aà]i kho[aả]n tr[eê]n)? l[aà]|updated account balance)[:\s]*([0-9.,]{1,20}\s*(?:đ|vnd|d)?)",
                )
                .unwrap()
            })
            .captures(&clean_text)
            .or_else(|| {
                RE_SMS_BAL
                    .get_or_init(|| {
                        Regex::new(
                            r"(?i)(?:s[oố]\s*d[uư]|so\s*du|\bSD)\s*[:\s]*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9][0-9.,]*)\s*(?:đ|vnd|d)?",
                        )
                        .unwrap()
                    })
                    .captures(&clean_text)
            })
        {
            raw_balance = Some(c[1].to_string());
        }
    }
    if res.description.is_none() {
        static RE: OnceLock<Regex> = OnceLock::new();
        static RE_SMS_GD: OnceLock<Regex> = OnceLock::new();
        static TRAIL_DOT: OnceLock<Regex> = OnceLock::new();
        let captured_desc = RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:n[oộ]i dung giao d[iị]ch|content)[^\n\r:]{0,10}[:\t]([^\n\r]+)")
                    .unwrap()
            })
            .captures(&clean_text)
            .map(|c| c[1].to_string())
            .or_else(|| {
                RE_SMS_GD
                    .get_or_init(|| {
                        Regex::new(
                            r"(?i)(?:\.\s*|\n|(?:[0-9]|VND|vnd|đ|Đ|₫)\s+)GD\s*:\s*([^\n\r]+)",
                        )
                        .unwrap()
                    })
                    .captures(&clean_text)
                    .and_then(|c| {
                        let s = c[1].trim_start();
                        let signed_num = (s.starts_with('+') || s.starts_with('-'))
                            && s[1..]
                                .trim_start()
                                .as_bytes()
                                .first()
                                .is_some_and(|b| b.is_ascii_digit());
                        if signed_num {
                            None
                        } else {
                            Some(c[1].to_string())
                        }
                    })
            });
        if let Some(raw_d) = captured_desc {
            let trimmed = TRAIL_DOT
                .get_or_init(|| Regex::new(r"\s*\.\s*$").unwrap())
                .replace(&raw_d, "")
                .trim()
                .to_string();
            res.description = Some(trimmed);
        }
    }

    if res.account_number.is_none() {
        static ACC_RE1: OnceLock<Regex> = OnceLock::new();
        static ACC_RE2: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = ACC_RE1
            .get_or_init(|| {
                Regex::new(r"(?i)(?:t[aà]i kho[aả]n|tai khoan|account|updates your)\s*(?:s[oố]|no\.?)?[:\s]*([0-9]{6,16})").unwrap()
            })
            .captures(&clean_text)
            .or_else(|| {
                ACC_RE2
                    .get_or_init(|| {
                        Regex::new(r"(?i)([0-9]{6,16})\s*(?:account|c[uủ]a Qu[yý] kh[aá]ch)").unwrap()
                    })
                    .captures(&clean_text)
            })
        {
            res.account_number = Some(c[1].trim().to_string());
        }
    }

    let desc_or_text = res.description.as_deref().unwrap_or(&clean_text);
    static GD_RE: OnceLock<Regex> = OnceLock::new();
    static CK_REF_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = GD_RE
        .get_or_init(|| Regex::new(r"\bGD\s+([0-9A-Za-z]{6,30})\b").unwrap())
        .captures(desc_or_text)
    {
        res.reference_code = Some(c[1].to_string());
    } else if let Some(desc) = res.description.as_deref() {
        if let Some(c) = CK_REF_RE
            .get_or_init(|| Regex::new(r"(?i)(?:^|\bCK\s*,\s*)(\d{8,20})-\d{9,12}-").unwrap())
            .captures(desc)
        {
            res.reference_code = Some(c[1].to_string());
        }
    }

    static TIME_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = TIME_RE
        .get_or_init(|| Regex::new(r"\b(\d{2})(\d{2})(\d{2})-(\d{2}):(\d{2}):(\d{2})\b").unwrap())
        .captures(desc_or_text)
    {
        let mut day = c[1].parse::<u32>().unwrap_or(1);
        let mut month = c[2].parse::<u32>().unwrap_or(1);
        let year = 2000 + c[3].parse::<u32>().unwrap_or(0);
        if month > 12 && day <= 12 {
            std::mem::swap(&mut day, &mut month);
        }
        res.transaction_date = Some(format!(
            "{year}-{month:02}-{day:02}T{}:{}:{}+07:00",
            &c[4], &c[5], &c[6]
        ));
    } else {
        res.transaction_date =
            parse_vn_date_time_to_iso(sms_luc_date.as_deref().or(Some(&clean_text)));
    }

    if let Some(desc) = &res.description {
        static SENDER_RE: OnceLock<Regex> = OnceLock::new();
        static BANK_WORD_RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = SENDER_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)^([A-Z\s]{3,60}?)\s+(?:CHUYEN TIEN|CHUYEN KHOAN|CK|THANH TOAN|GD)\b",
                )
                .unwrap()
            })
            .captures(desc)
        {
            let name = c[1].trim_end_matches([',', ' ']).trim();
            if !BANK_WORD_RE
                .get_or_init(|| {
                    Regex::new(r"(?i)^(?:ACB|MB|VCB|TCB|TPB|VPB|BIDV|TIMO|NGAN HANG|CHUYEN TIEN|CHUYEN KHOAN|THANH TOAN|NAP TIEN|RUT TIEN|HOA DON|DON HANG|MUA HANG|GUI TIEN|NHAN TIEN)$").unwrap()
                })
                .is_match(name)
            {
                res.sender_name = Some(name.to_string());
            }
        }
    }

    let (amt, amt_dir) = parse_numeric_vnd(raw_amount.as_deref());
    let (bal, _) = parse_numeric_vnd(raw_balance.as_deref());
    res.amount = amt;
    res.balance_after = if bal > 0 { Some(bal) } else { None };
    res.transaction_type = direction_hint
        .or(amt_dir)
        .unwrap_or(TransactionDirection::Credit);
    res.order_id = extract_order_id(res.description.as_deref(), custom_prefixes, None)
        .or_else(|| extract_order_id(Some(&clean_text), custom_prefixes, None));
    res.is_transaction = res.amount > 0;
    res
}

pub fn parse_timo_email(
    html: &str,
    text: &str,
    custom_prefixes: &[String],
) -> ParsedTransactionResult {
    let mut res = empty_result("TIMO", "Timo");
    let clean_text = if !text.is_empty() {
        decode_html_entities(text)
    } else {
        html_to_clean_text(html)
    };

    static ACC_RE1: OnceLock<Regex> = OnceLock::new();
    static ACC_RE2: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = ACC_RE1
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:T[aà]i kho[aả]n|Tai khoan)\s+([A-Za-z0-9\s]{3,25}?)\s+v[uừ]a\s+(?:t[aă]ng|gi[aả]m)",
            )
            .unwrap()
        })
        .captures(&clean_text)
        .or_else(|| {
            ACC_RE2
                .get_or_init(|| {
                    Regex::new(r"(?i)(?:TK|T[aà]i kho[aả]n|Tai khoan)[:\s]*([0-9]{6,16})").unwrap()
                })
                .captures(&clean_text)
        })
    {
        res.account_number = Some(c[1].trim().to_string());
    }

    static AMT_RE1: OnceLock<Regex> = OnceLock::new();
    static AMT_RE2: OnceLock<Regex> = OnceLock::new();
    static AMT_RE3: OnceLock<Regex> = OnceLock::new();
    let Some(timo_amt) = AMT_RE1
        .get_or_init(|| {
            Regex::new(r"(?i)(?:v[uừ]a\s+)?t[aă]ng\s+([+-]?\s*[0-9.,]{1,20}\s*(?:đ|vnd|d)?)\b")
                .unwrap()
        })
        .captures(&clean_text)
        .or_else(|| {
            AMT_RE2
                .get_or_init(|| {
                    Regex::new(
                        r"(?i)(?:v[uừ]a\s+)?(?:gi[aả]m|tr[uừ])\s+([+-]?\s*[0-9.,]{1,20}\s*(?:đ|vnd|d)?)\b",
                    )
                    .unwrap()
                })
                .captures(&clean_text)
        })
        .or_else(|| {
            AMT_RE3
                .get_or_init(|| {
                    Regex::new(r"(?i)(?:s[oố] ti[eề]n|amount)[:\s]*([+-]?\s*[0-9.,]{1,20}\s*(?:đ|vnd|d)?)")
                        .unwrap()
                })
                .captures(&clean_text)
        })
    else {
        return res;
    };

    let (amt, amt_dir) = parse_numeric_vnd(Some(&timo_amt[1]));
    res.amount = amt;
    static DEBIT_CUE_RE: OnceLock<Regex> = OnceLock::new();
    res.transaction_type = if DEBIT_CUE_RE
        .get_or_init(|| Regex::new(r"(?i)gi[aả]m|tr[uừ]").unwrap())
        .is_match(&timo_amt[0])
    {
        TransactionDirection::Debit
    } else {
        amt_dir.unwrap_or(TransactionDirection::Credit)
    };

    static BAL_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = BAL_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:s[oố] d[uư] hi[eệ]n t[aạ]i|s[oố] d[uư] sau giao d[iị]ch)[:\s]*([0-9.,]{1,20}\s*(?:đ|vnd|d)?)",
            )
            .unwrap()
        })
        .captures(&clean_text)
    {
        let (pb, _) = parse_numeric_vnd(Some(&c[1]));
        res.balance_after = if pb > 0 { Some(pb) } else { None };
    }

    static DESC_RE: OnceLock<Regex> = OnceLock::new();
    static TRAIL_DOT: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = DESC_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:m[oô] t[aả]|mo ta|n[oộ]i dung giao d[iị]ch|n[oộ]i dung|l[oờ]i nh[aắ]n)[^\n\r:]{0,10}[:\t]([^\n\r]+)",
            )
            .unwrap()
        })
        .captures(&clean_text)
    {
        let d = TRAIL_DOT
            .get_or_init(|| Regex::new(r"\s*\.\s*$").unwrap())
            .replace(&c[1], "")
            .trim()
            .to_string();
        res.description = Some(d);
    }

    static FT_RE: OnceLock<Regex> = OnceLock::new();
    let desc_or_text = res.description.as_deref().unwrap_or(&clean_text);
    if let Some(c) = FT_RE
        .get_or_init(|| Regex::new(r"(?i)\b(FT[A-Z0-9]{6,40})\b").unwrap())
        .captures(desc_or_text)
    {
        res.reference_code = Some(c[1].to_string());
    }

    static TIME_RE: OnceLock<Regex> = OnceLock::new();
    if let Some(c) = TIME_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)\b(?:v[aà]o|vao)\s+(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?",
            )
            .unwrap()
        })
        .captures(&clean_text)
    {
        let dd = &c[1];
        let mm = &c[2];
        let yyyy = &c[3];
        let hh = c.get(4).map(|g| g.as_str()).unwrap_or("00");
        let mi = c.get(5).map(|g| g.as_str()).unwrap_or("00");
        let ss = c.get(6).map(|g| g.as_str()).unwrap_or("00");
        res.transaction_date = Some(format!(
            "{yyyy}-{mm:0>2}-{dd:0>2}T{hh:0>2}:{mi:0>2}:{ss:0>2}+07:00"
        ));
    }

    res.order_id = extract_order_id(res.description.as_deref(), custom_prefixes, None)
        .or_else(|| extract_order_id(Some(&clean_text), custom_prefixes, None));
    res.is_transaction = res.amount > 0;
    res
}

fn bank_patterns() -> &'static [(Regex, &'static str, &'static str)] {
    static PATTERNS: OnceLock<Vec<(Regex, &'static str, &'static str)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            (Regex::new(r"(?i)\b(CAKE(?:\s+BANK|\s+BY\s+VPBANK)?)\b").unwrap(), "CAKE", "CAKE"),
            (Regex::new(r"(?i)\b(TIMO(?:\s+BANK|\s+DIGITAL\s+BANK)?)\b").unwrap(), "TIMO", "Timo"),
            (Regex::new(r"(?i)\b(VCB|VIETCOMBANK)\b").unwrap(), "VCB", "Vietcombank"),
            (Regex::new(r"(?i)\b(MBBANK|MB BANK|\bMB\b)\b").unwrap(), "MB", "MBBank"),
            (Regex::new(r"(?i)\b(TCB|TECHCOMBANK)\b").unwrap(), "TCB", "Techcombank"),
            (Regex::new(r"(?i)\b(ACB)\b").unwrap(), "ACB", "ACB"),
            (Regex::new(r"(?i)\b(TPB|TPBANK)\b").unwrap(), "TPB", "TPBank"),
            (Regex::new(r"(?i)\b(VPB|VPBANK)\b").unwrap(), "VPB", "VPBank"),
            (Regex::new(r"(?i)\b(BIDV)\b").unwrap(), "BIDV", "BIDV"),
            (Regex::new(r"(?i)\b(ICB|VTB|CTG|VIETINBANK)\b").unwrap(), "ICB", "VietinBank"),
            (Regex::new(r"(?i)\b(STB|SACOMBANK)\b").unwrap(), "STB", "Sacombank"),
            (Regex::new(r"(?i)\b(VIB)\b").unwrap(), "VIB", "VIB"),
            (Regex::new(r"(?i)\b(MSB)\b").unwrap(), "MSB", "MSB"),
            (Regex::new(r"(?i)\b(HDB|HDBANK)\b").unwrap(), "HDB", "HDBank"),
            (Regex::new(r"(?i)\b(SHB)\b").unwrap(), "SHB", "SHB"),
            (Regex::new(r"(?i)\b(VBA|AGRIBANK)\b").unwrap(), "VBA", "Agribank"),
            (Regex::new(r"(?i)\b(OCB)\b").unwrap(), "OCB", "OCB"),
            (Regex::new(r"(?i)\b(LPB|LPBANK|LIENVIETPOSTBANK)\b").unwrap(), "LPB", "LPBank"),
            (Regex::new(r"(?i)\b(SEAB|SEABANK)\b").unwrap(), "SEAB", "SeABank"),
            (Regex::new(r"(?i)\b(EIB|EXIMBANK)\b").unwrap(), "EIB", "Eximbank"),
            (Regex::new(r"(?i)\bHSBC\b").unwrap(), "HSBC", "HSBC"),
            (Regex::new(r"(?i)\b(MOMO)\b").unwrap(), "MOMO", "MoMo"),
            (Regex::new(r"(?i)\b(VIETTEL\s*MONEY)\b").unwrap(), "VTLMONEY", "ViettelMoney"),
            (Regex::new(r"(?i)\b(VNPT\s*MONEY)\b").unwrap(), "VNPTMONEY", "VNPTMoney"),
        ]
    })
}

fn detect_generic_bank(sender: &str, subject: &str, text: &str) -> (String, String) {
    let header_probe = format!("{sender} {subject}");
    let patterns = bank_patterns();
    for (re, code, name) in patterns {
        if re.is_match(&header_probe) {
            return (code.to_string(), name.to_string());
        }
    }
    if let Some(b) = find_bank(Some(sender)).or_else(|| find_bank(Some(subject))) {
        return (b.code.to_string(), b.short_name.to_string());
    }

    static PRE_DESC_RE: OnceLock<Regex> = OnceLock::new();
    let split_re = PRE_DESC_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:\|ND|\bND|N[oộ]i\s+dung|Noi\s+dung|L[oờ]i\s+nh[aắ]n|Loi\s+nhan|M[oô]\s+t[aả])\s*:",
        )
        .unwrap()
    });
    let pre_desc_probe = split_re
        .split(text)
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(text);

    for probe in [pre_desc_probe, text] {
        let mut best: Option<(usize, &str, &str)> = None;
        for (re, code, name) in patterns {
            if let Some(m) = re.find(probe) {
                if best.is_none_or(|(idx, _, _)| m.start() < idx) {
                    best = Some((m.start(), code, name));
                }
            }
        }
        if let Some((_, code, name)) = best {
            return (code.to_string(), name.to_string());
        }
    }

    let fallback_name = if sender.is_empty() {
        "Ngân hàng".to_string()
    } else {
        sender.to_string()
    };
    ("OTHER".to_string(), fallback_name)
}

pub fn parse_generic_bank_content(
    sender: &str,
    subject: &str,
    html: &str,
    text: &str,
    custom_prefixes: &[String],
) -> ParsedTransactionResult {
    let raw_clean = if !text.is_empty() {
        decode_html_entities(text)
    } else {
        html_to_clean_text(html)
    };
    let clean = normalize_push_notification_text(&strip_noise_for_bank_parsing(&raw_clean));
    let (code, name) = detect_generic_bank(sender, subject, &clean);
    let mut res = empty_result(&code, &name);
    let table_fields = extract_html_table_key_values_ordered(html);
    res.raw_fields = table_fields.iter().cloned().collect();

    let folded_clean = fold_vietnamese(&clean);
    let stripped_folded_clean = strip_card_product_names(&folded_clean);

    static NOTICE_SPLIT_RE: OnceLock<Regex> = OnceLock::new();
    let notice_split_re = NOTICE_SPLIT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:\|nd|\bnd|noi\s+dung(?:\s+giao\s+dich)?|loi\s+nhan|mo\s+ta)\s*:",
        )
        .unwrap()
    });
    let folded_notice_probe = notice_split_re
        .split(&folded_clean)
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&folded_clean);
    let stripped_notice_probe = strip_card_product_names(folded_notice_probe);

    if is_explicit_non_transaction_notice(subject, &clean) {
        return res;
    }

    let mut raw_amount: Option<String> = None;
    let mut raw_balance: Option<String> = None;

    static ACC_DIGITS_RE: OnceLock<Regex> = OnceLock::new();
    let acc_digits_re = ACC_DIGITS_RE.get_or_init(|| Regex::new(r"[0-9]{6,16}").unwrap());

    for (raw_key, val) in &table_fields {
        let k = normalize_key(raw_key);
        if k.contains("sotien") && !k.contains("sotienphi") {
            raw_amount = Some(val.clone());
        } else if k.contains("taikhoannhan")
            || k.contains("taikhoannguon")
            || k.contains("sotaikhoan")
        {
            if let Some(m) = acc_digits_re.find(val) {
                res.account_number = Some(m.as_str().to_string());
            }
        } else if k.contains("magiaodich") || k.contains("solenhgiaodich") || k == "refno" {
            res.reference_code = Some(val.trim().to_string());
        } else if k.contains("noidung") || k.contains("mota") || k == "content" {
            res.description = Some(val.trim().to_string());
        } else if k.contains("sodu") {
            raw_balance = Some(val.clone());
        }
    }

    // A labelled amount can match before the VND-prefix rule. Infer the card
    // direction from the notice itself, never from a transfer memo.
    static HSBC_CHARGE_RE: OnceLock<Regex> = OnceLock::new();
    let hsbc_charge = code == "HSBC"
        && HSBC_CHARGE_RE
            .get_or_init(|| {
                Regex::new(r"\b(?:thanh toan (?:bang|qua) the|the [^.;\n|]{0,100}\b(?:vua|da) (?:(?:duoc )?su dung tai|thuc hien giao dich)|card [^.;\n|]{0,80}\b(?:was|has been) charged)\b").unwrap()
            })
            .is_match(folded_notice_probe);
    let mut card_payment = hsbc_charge;
    if raw_amount.is_none() {
        static UNSIGNED_CTX_RE: OnceLock<Regex> = OnceLock::new();
        let has_unsigned_tx_context = UNSIGNED_CTX_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:(?:vua|da) nhan|nhan duoc|nhan tien|cong tien|nap tien|ghi co|chuyen tien|chuyen khoan|(?:vua|da) chuyen|thanh toan thanh cong|giao dich thanh cong|(?:vua|da) thanh toan|rut tien|tru tien|ghi no|hoan tien thanh cong|bien dong|so du|\b(?:tk|stk|sd|gd|ps|nd)\b|tai khoan|\bcredit\b|\bdebit\b)",
                )
                .unwrap()
            })
            .is_match(&stripped_folded_clean);

        static AMT_PRE_SPLIT_RE: OnceLock<Regex> = OnceLock::new();
        static AMT_RE1: OnceLock<Regex> = OnceLock::new();
        static AMT_RE1_GD_SIGNED: OnceLock<Regex> = OnceLock::new();
        static AMT_RE2: OnceLock<Regex> = OnceLock::new();
        static AMT_RE3: OnceLock<Regex> = OnceLock::new();

        let pre_desc_raw = AMT_PRE_SPLIT_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:\|ND|\bND|N[oộ]i\s+dung|Noi\s+dung|L[oờ]i\s+nh[aắ]n|Loi\s+nhan|M[oô]\s+t[aả]|(?:\.\s*|(?:[0-9]|VND|vnd|đ|Đ|₫)\s+)GD)\s*:",
                )
                .unwrap()
            })
            .split(&clean)
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean);

        let re1 = AMT_RE1.get_or_init(|| {
            Regex::new(
                r"(?i)(?:\bGD\s+m[oớ]i|\bPS|\bso tien|\bs[oố] ti[eề]n|\bbi[eế]n d[oộ]ng|\bbien dong|\bgiao d[iị]ch m[oớ]i nh[aấ]t|\bgiao dich moi nhat|(?:v[uừ]a|vua|đ[aã]|da)\s+(?:t[aă]ng|tang|gi[aả]m|giam|tr[uừ]|tru|c[oộ]ng|cong))[:\s]*([+-]?\s*(?:[0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,12}(?:[.,][0-9]{1,2})?))\s*(?:VND|vnd|đ|Đ|₫|d)?",
            )
            .unwrap()
        });
        let re1_gd = AMT_RE1_GD_SIGNED.get_or_init(|| {
            Regex::new(
                r"(?i)\bGD\s*:\s*([+-]\s*(?:[0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,12}(?:[.,][0-9]{1,2})?))\s*(?:VND|vnd|đ|Đ|₫|d)?",
            )
            .unwrap()
        });
        let re2 = AMT_RE2.get_or_init(|| {
            Regex::new(
                r"(?i)([+-]\s*(?:[0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,12}(?:[.,][0-9]{1,2})?))\s*(?:VND|vnd|đ|Đ|₫|\s+d)",
            )
            .unwrap()
        });
        let re3 = AMT_RE3.get_or_init(|| {
            Regex::new(r"([+-]\s*[0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?)").unwrap()
        });

        static PREFIX_AMOUNT_RE: OnceLock<Regex> = OnceLock::new();
        // A reference such as "Mã giao dịch VND123456" alone is not a charge.
        static PAYMENT_CONTEXT_RE: OnceLock<Regex> = OnceLock::new();
        let has_payment_context = PAYMENT_CONTEXT_RE
            .get_or_init(|| {
                Regex::new(r"(?i)thuc hien giao dich|(?:da|vua) (?:thanh toan|chi tieu)|thanh cong|\b(?:the|card)\b").unwrap()
            })
            .is_match(folded_notice_probe);
        let prefix_amount = PREFIX_AMOUNT_RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:giao\s+d[iị]ch|thanh\s+to[aá]n|chi\s+ti[eê]u)(?:\s+th[aà]nh\s+c[oô]ng)?[\s:]*(?:VND|VNĐ)\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,12})(?:$|[\s|;]|[.,](?:\s|$))").unwrap()
            })
            .captures(pre_desc_raw)
            .filter(|_| has_payment_context);
        let mut match_amount_in = |probe: &str| -> Option<String> {
            for re in [re1, re1_gd] {
                for c in re.captures_iter(probe) {
                    let m = c.get(0).unwrap();
                    let g1 = c.get(1).unwrap();
                    if !is_order_boundary_byte(next_byte_at(probe, m.end()))
                        || !is_order_boundary_byte(next_byte_at(probe, g1.end()))
                    {
                        return Some(g1.as_str().to_string());
                    }
                }
            }
            for c in re2.captures_iter(probe) {
                let m = c.get(0).unwrap();
                if !is_order_boundary_byte(prev_byte_at(probe, m.start()))
                    && !is_order_boundary_byte(next_byte_at(probe, m.end()))
                {
                    return Some(c[1].to_string());
                }
            }
            for c in re3.captures_iter(probe) {
                let m = c.get(0).unwrap();
                let next_b = next_byte_at(probe, m.end());
                let next_forbidden =
                    is_order_boundary_byte(next_b) || matches!(next_b, Some(b'.') | Some(b','));
                if !is_order_boundary_byte(prev_byte_at(probe, m.start())) && !next_forbidden {
                    return Some(c[1].to_string());
                }
            }
            if let Some(c) = &prefix_amount {
                card_payment = true;
                return Some(c[1].to_string());
            }
            if hsbc_charge {
                static HSBC_VND_RE: OnceLock<Regex> = OnceLock::new();
                static HSBC_SUFFIX_RE: OnceLock<Regex> = OnceLock::new();
                let charge = HSBC_VND_RE
                    .get_or_init(|| Regex::new(r"\b(?:charged|so tien)\s*:?\s*vnd\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,12})(?:$|[\s|;]|[.,](?:\s|$))").unwrap())
                    .captures(folded_notice_probe)
                    .or_else(|| {
                        HSBC_SUFFIX_RE
                            .get_or_init(|| Regex::new(r"\bcharged\s+([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{4,12})\s*vnd\b").unwrap())
                            .captures(folded_notice_probe)
                    });
                if let Some(c) = charge {
                    return Some(c[1].to_string());
                }
            }
            if has_unsigned_tx_context {
                extract_unsigned_vnd_amount(probe)
            } else {
                None
            }
        };

        raw_amount = match_amount_in(pre_desc_raw);
        if raw_amount.is_none() && pre_desc_raw != clean {
            raw_amount = match_amount_in(&clean);
        }
    }

    if raw_balance.is_none() {
        static BAL_RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = BAL_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:SD(?:\s+kh[aả]\s+d[uụ]ng|\s+kha\s+dung)?|s[oố]\s*d[uư](?:\s+cu[oố]i|\s+m[oớ]i|\s+hi[eệ]n\s+t[aạ]i|\s+sau\s+giao\s+d[iị]ch|\s+kh[aả]\s+d[uụ]ng)?|so\s*du(?:\s+cuoi|\s+moi|\s+hien\s+tai|\s+kha\s+dung)?)(?:\s+c[uủ]a\s+t[aà]i\s+kho[aả]n\s+[^\n\r:]{1,40}?)?(?:\s+l[aà]\b)?[:\s]*([0-9]{1,3}(?:[.,][0-9]{3})+)\s*(?:VND|vnd|đ|Đ|₫|d)?",
                )
                .unwrap()
            })
            .captures(&clean)
        {
            raw_balance = Some(c[1].to_string());
        }
    }

    if res.account_number.is_none() {
        static ACC_RE: OnceLock<Regex> = OnceLock::new();
        static POT_RE: OnceLock<Regex> = OnceLock::new();
        static POT_IGNORE_RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = ACC_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:SD\s+TK|S[oố]\s+d[uư]\s+TK|So\s+du\s+TK|TK|STK|T[aà]i\s+kho[aả]n|Tai\s+khoan|account)(?:\s+(?:thanh\s+to[aá]n|thanh\s+toan|VCB|Vietcombank|MBBank|MB|TCB|Techcombank|ACB|TPB|TPBank|VPB|VPBank|BIDV|VietinBank|CTG|ICB|STB|Sacombank|VIB|MSB|HDB|HDBank|SHB|Agribank|VBA|OCB|LPB|LPBank|SeABank|Eximbank))?(?:\s*:\s*|\s+)([0-9]{1,8}[xX*]{2,12}[0-9]{2,10}|[xX*]{2,12}[0-9]{2,12}|[0-9]{6,19})",
                )
                .unwrap()
            })
            .captures(&clean)
        {
            res.account_number = Some(c[1].to_string());
        } else if let Some(c) = POT_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:S[oố]\s+d[uư]\s+)?t[aà]i\s+kho[aả]n\s+([^\n\r:.]{2,35}?)\s+(?:v[uừ]a|vua)\s+(?:t[aă]ng|tang|gi[aả]m|giam)",
                )
                .unwrap()
            })
            .captures(&clean)
        {
            let pot = c[1].trim();
            if !POT_IGNORE_RE
                .get_or_init(|| {
                    Regex::new(
                        r"(?i)^(?:c[uủ]a\s+b[aạ]n|cua\s+ban|thanh\s+to[aá]n|thanh\s+toan|ch[ií]nh|chinh)$",
                    )
                    .unwrap()
                })
                .is_match(pot)
            {
                res.account_number = Some(pot.to_string());
            }
        }
    }

    if res.account_number.is_none() {
        static CARD_RE: OnceLock<Regex> = OnceLock::new();
        res.account_number = CARD_RE
            .get_or_init(|| {
                Regex::new(r"(?i)(?:th[eẻ](?:\s+t[ií]n\s+d[uụ]ng)?(?:\s+HSBC)?(?:\s+c[uủ]a\s+qu[yý]\s+kh[aá]ch)?(?:\s+s[oố])?|card(?:\s+ending(?:\s+in)?)?)[\s:]+([0-9]{0,8}[X*]{1,16}[0-9]{3,6})\b").unwrap()
            })
            .captures(&clean)
            .map(|c| c[1].to_ascii_uppercase());
    }

    // VCB Napas envelope with (?m)\r?$ end-of-line anchor
    static VCB_NAPAS_RE: OnceLock<Regex> = OnceLock::new();
    static MBVCB_REF_RE: OnceLock<Regex> = OnceLock::new();
    let vcb_napas_re = VCB_NAPAS_RE.get_or_init(|| {
        Regex::new(
            r"(?im)\bRef[:\s]+([A-Za-z0-9_-]{4,36})\.([^\n\r]+?)\.(20\d{6})\.(\d{6})\.([A-Za-z0-9_-]{3,28})\.([^.\n\r]{2,60}?)(?:\.(\d{6}))?\r?$",
        )
        .unwrap()
    });
    let mut matched_vcb_napas = false;
    if let Some(c) = vcb_napas_re.captures(&clean) {
        matched_vcb_napas = true;
        if res.reference_code.is_none() {
            res.reference_code = Some(c[1].to_string());
        }
        if res.description.is_none() {
            res.description = Some(c[2].trim().to_string());
        }
        if res.sender_account.is_none() {
            res.sender_account = Some(c[5].trim().to_string());
        }
        if res.sender_name.is_none() {
            res.sender_name = Some(c[6].trim().to_string());
        }
        if res.sender_bank.is_none() {
            if let Some(bin_m) = c.get(7) {
                let bin_str = bin_m.as_str();
                res.sender_bank = Some(
                    find_bank(Some(bin_str))
                        .map(|b| b.short_name.to_string())
                        .unwrap_or_else(|| bin_str.to_string()),
                );
            }
        }
    }
    if !matched_vcb_napas {
        if let Some(c) = MBVCB_REF_RE
            .get_or_init(|| {
                Regex::new(r"(?i)\bRef[:\s]+MBVCB\.(\d+)\.([A-Za-z0-9]+)\.([^\n\r]+)").unwrap()
            })
            .captures(&clean)
        {
            if res.reference_code.is_none() {
                res.reference_code = Some(c[2].to_string());
            }
            if res.description.is_none() {
                static CT_TU_RE: OnceLock<Regex> = OnceLock::new();
                static TRAIL_DOT_RE: OnceLock<Regex> = OnceLock::new();
                let s1 = CT_TU_RE
                    .get_or_init(|| Regex::new(r"(?i)\.?CT\s+tu\b.*$").unwrap())
                    .replace(&c[3], "");
                let s2 = TRAIL_DOT_RE
                    .get_or_init(|| Regex::new(r"\s*\.\s*$").unwrap())
                    .replace(&s1, "")
                    .trim()
                    .to_string();
                res.description = Some(s2);
            }
        }
    }

    if res.description.is_none() {
        static DM1_RE: OnceLock<Regex> = OnceLock::new();
        static DM2_RE: OnceLock<Regex> = OnceLock::new();
        static TRAIL_DOT_RE: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = DM1_RE
            .get_or_init(|| {
                Regex::new(
                    r"(?i)(?:\|ND|\bND|N[oộ]i dung(?: giao d[iị]ch)?|Noi dung|L[oờ]i nh[aắ]n|Loi nhan|M[oô] t[aả]|L[yý] do)[:\s]+([^\n\r|]+)",
                )
                .unwrap()
            })
            .captures(&clean)
            .or_else(|| {
                DM2_RE
                    .get_or_init(|| {
                        Regex::new(r"(?i)\bRef[:\s]+[A-Za-z0-9_-]{4,36}\.([^\n\r]+)").unwrap()
                    })
                    .captures(&clean)
            })
        {
            let d = TRAIL_DOT_RE
                .get_or_init(|| Regex::new(r"\s*\.\s*$").unwrap())
                .replace(&c[1], "")
                .trim()
                .to_string();
            res.description = Some(d);
        }
    }

    if card_payment && res.description.is_none() {
        static MERCHANT_RE: OnceLock<Regex> = OnceLock::new();
        res.description = MERCHANT_RE
            .get_or_init(|| {
                Regex::new(r"(?i)\b(?:t[aạ]i|at)\s+([^\n\r.|]{2,80}?)(?:\s+(?:v[aà]o|ng[aà]y|HA|on|v[oớ]i\s+s[oố]\s+ti[eề]n)\b|\s*[.,|]|$)").unwrap()
            })
            .captures(&clean)
            .map(|c| c[1].trim().to_string());
    }

    if res.reference_code.is_none() {
        static RM1: OnceLock<Regex> = OnceLock::new();
        static RM2: OnceLock<Regex> = OnceLock::new();
        static RM3: OnceLock<Regex> = OnceLock::new();
        static RM4: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = RM1
            .get_or_init(|| Regex::new(r"(?i)\b(FT[0-9A-Za-z]{6,30})\b").unwrap())
            .captures(&clean)
            .or_else(|| {
                RM2.get_or_init(|| Regex::new(r"(?i)\bRef[:\s]+([A-Za-z0-9_-]{4,36})").unwrap())
                    .captures(&clean)
            })
            .or_else(|| {
                RM3.get_or_init(|| {
                    Regex::new(
                        r"(?i)\b(?:S[oố]\s+GD|SO\s+GD|M[aã]\s+GD|Ma\s+GD|GD)[:\s]+([A-Za-z0-9_-]{5,30})",
                    )
                    .unwrap()
                })
                .captures(&clean)
            })
            .or_else(|| {
                res.description.as_deref().and_then(|d| {
                    RM4.get_or_init(|| Regex::new(r"^(\d{5,12})-[A-Z]{2,10};").unwrap())
                        .captures(d)
                })
            })
        {
            res.reference_code = Some(c[1].trim_end_matches('.').to_string());
        }
    }

    if res.transaction_date.is_none() {
        res.transaction_date = parse_vn_date_time_to_iso(Some(&clean));
    }

    let (amt, amt_dir) = parse_numeric_vnd(raw_amount.as_deref());
    let (bal, _) = parse_numeric_vnd(raw_balance.as_deref());
    res.amount = amt;
    res.balance_after = if bal > 0 { Some(bal) } else { None };

    static CREDIT_CUE_RE: OnceLock<Regex> = OnceLock::new();
    static DEBIT_CUE_RE: OnceLock<Regex> = OnceLock::new();
    static HSBC_REFUND_RE: OnceLock<Regex> = OnceLock::new();
    let hsbc_refund = hsbc_charge
        && HSBC_REFUND_RE
            .get_or_init(|| Regex::new(r"\b(?:refund(?:ed)?|reversed|reversal|credited)\b").unwrap())
            .is_match(folded_notice_probe);
    let has_credit_cue = CREDIT_CUE_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:ghi co|\bcredit\b|(?:vua|da)\s+nhan|nhan duoc|nhan tien|cong tien|nap tien|hoan tien|tra lai|vua tang)",
            )
            .unwrap()
        })
        .is_match(&stripped_notice_probe)
        || hsbc_refund;
    let has_debit_cue = DEBIT_CUE_RE
        .get_or_init(|| {
            Regex::new(
                r"(?i)(?:ghi no|\bdebit\b|rut tien|tru tien|(?:vua|da)\s+(?:giam|tru)\b|chuyen tien di|phi dich vu|thanh toan thanh cong|(?:vua|da)\s+thanh toan|(?:ban\s+)?(?:vua|da)\s+chuyen\b|chuyen tien thanh cong)",
            )
            .unwrap()
        })
        .is_match(&stripped_notice_probe);

    if let Some(d) = amt_dir {
        res.transaction_type = d;
    } else if !has_credit_cue && (card_payment || (has_debit_cue && !clean.contains('+'))) {
        res.transaction_type = TransactionDirection::Debit;
    } else {
        res.transaction_type = TransactionDirection::Credit;
    }

    if res.amount > 0 && res.description.is_none() {
        static NL_HEADER_RE: OnceLock<Regex> = OnceLock::new();
        static NL_AMT_RE: OnceLock<Regex> = OnceLock::new();
        static NL_ACC_RE: OnceLock<Regex> = OnceLock::new();
        static NL_BAL_RE: OnceLock<Regex> = OnceLock::new();
        static NL_TIME_RE: OnceLock<Regex> = OnceLock::new();
        static WS_RE: OnceLock<Regex> = OnceLock::new();

        let h_re = NL_HEADER_RE.get_or_init(|| {
            Regex::new(r"(?i)^(?:th[oô]ng\s+b[aá]o\b|tin\s+bi[eế]n\s+đ[oộ]ng\b)").unwrap()
        });
        let a_re = NL_AMT_RE
            .get_or_init(|| Regex::new(r"(?i)^[+-]?\s*[0-9.,]+\s*(?:VND|vnd|đ|Đ|₫|d)?$").unwrap());
        let acc_re = NL_ACC_RE.get_or_init(|| {
            Regex::new(
                r"(?i)^(?:SD\s+TK|S[oố]\s+d[uư]\s+TK|TK|STK|T[aà]i\s+kho[aả]n|Tai\s+khoan|account)\s*:",
            )
            .unwrap()
        });
        let bal_re = NL_BAL_RE.get_or_init(|| {
            Regex::new(
                r"(?i)^(?:SD|S[oố]\s+d[uư]|So\s+du)(?:\s+cu[oố]i|\s+m[oớ]i|\s+hi[eệ]n\s+t[aạ]i)?\s*:",
            )
            .unwrap()
        });
        let t_re = NL_TIME_RE
            .get_or_init(|| Regex::new(r"(?i)^(?:Th[oờ]i\s+gian|Thoi\s+gian|Ng[aà]y)\s*:").unwrap());

        let note_lines: Vec<&str> = clean
            .lines()
            .map(str::trim)
            .filter(|l| {
                !l.is_empty()
                    && !h_re.is_match(l)
                    && !a_re.is_match(l)
                    && !acc_re.is_match(l)
                    && !bal_re.is_match(l)
                    && !t_re.is_match(l)
            })
            .collect();
        let joined = if !note_lines.is_empty() && note_lines.len() <= 2 {
            note_lines.join(" ")
        } else {
            WS_RE
                .get_or_init(|| Regex::new(r"\s+").unwrap())
                .replace_all(&clean, " ")
                .trim()
                .to_string()
        };
        res.description = Some(joined.chars().take(300).collect());
    }

    res.order_id = extract_order_id(res.description.as_deref(), custom_prefixes, None)
        .or_else(|| extract_order_id(Some(&clean), custom_prefixes, None));
    res.is_transaction = res.amount > 0;
    res
}
