use crate::banks::find_bank;
use unicode_normalization::UnicodeNormalization;

/// EMVCo CRC-16/CCITT-FALSE (Tag 63)
/// Polynomial: 0x1021, Initial value: 0xFFFF
pub fn crc16(data: &str) -> String {
    let mut crc: u16 = 0xffff;
    for unit in data.encode_utf16() {
        crc ^= unit << 8;
        for _ in 0..8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    format!("{crc:04X}")
}

pub fn format_tlv(tag: &str, value: Option<&str>) -> String {
    let Some(val) = value else {
        return String::new();
    };
    if val.is_empty() {
        return String::new();
    }
    let byte_len = val.len();
    format!("{tag}{byte_len:02}{val}")
}

pub fn normalize_account_number(raw: Option<&str>) -> String {
    let Some(s) = raw else {
        return String::new();
    };
    s.chars()
        .filter(|c| !c.is_whitespace() && *c != '\u{00A0}' && *c != '-' && *c != '.')
        .collect()
}

pub struct VietQrPayloadParams<'a> {
    pub bin: &'a str,
    pub account_number: &'a str,
    pub amount: Option<f64>,
    pub add_info: Option<&'a str>,
    pub service_code: Option<&'a str>,
}

/// Generates an EMVCo NAPAS 247 VietQR string for local QR rendering.
pub fn generate_vietqr_payload(params: VietQrPayloadParams<'_>) -> Result<String, String> {
    let clean_bin = params.bin.trim();
    let clean_acc = normalize_account_number(Some(params.account_number));
    if clean_bin.is_empty() || clean_acc.is_empty() {
        return Err("Thiếu mã BIN ngân hàng hoặc Số tài khoản".to_string());
    }

    let numeric_amount = params
        .amount
        .filter(|a| a.is_finite())
        .map(|a| a.round() as i64)
        .unwrap_or(0);
    let has_dynamic_amount = numeric_amount > 0;
    let service_code = params.service_code.unwrap_or("QRIBFTTA");

    let mut payload = String::with_capacity(128);
    payload.push_str(&format_tlv("00", Some("01")));
    payload.push_str(&format_tlv("01", Some(if has_dynamic_amount { "12" } else { "11" })));

    let napas_guid = format_tlv("00", Some("A000000727"));
    let beneficiary = format!(
        "{}{}",
        format_tlv("00", Some(clean_bin)),
        format_tlv("01", Some(&clean_acc))
    );
    let payment_network = format_tlv("01", Some(&beneficiary));
    let service = format_tlv("02", Some(service_code));
    let merchant_acct = format!("{napas_guid}{payment_network}{service}");
    payload.push_str(&format_tlv("38", Some(&merchant_acct)));

    payload.push_str(&format_tlv("53", Some("704")));
    if has_dynamic_amount {
        let amt_str = numeric_amount.to_string();
        payload.push_str(&format_tlv("54", Some(&amt_str)));
    }
    payload.push_str(&format_tlv("58", Some("VN")));

    if let Some(info) = params.add_info {
        let ascii_filtered: String = info
            .nfd()
            .filter(|&c| !('\u{0300}'..='\u{036f}').contains(&c))
            .map(|c| match c {
                'đ' => 'd',
                'Đ' => 'D',
                _ => c,
            })
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '.' | '-'))
            .collect();
        let trimmed = ascii_filtered.trim();
        let clean_info: String = trimmed.chars().take(50).collect();
        if !clean_info.is_empty() {
            let sub = format_tlv("08", Some(&clean_info));
            payload.push_str(&format_tlv("62", Some(&sub)));
        }
    }

    payload.push_str("6304");
    let crc = crc16(&payload);
    payload.push_str(&crc);
    Ok(payload)
}

fn encode_uri_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

pub fn build_vietqr_image_url(
    bank_code: &str,
    account_number: &str,
    account_holder: Option<&str>,
    amount: Option<f64>,
    add_info: Option<&str>,
    template: Option<&str>,
) -> String {
    let code = find_bank(Some(bank_code))
        .map(|b| b.code.to_string())
        .unwrap_or_else(|| bank_code.trim().to_uppercase());
    let tpl = template.unwrap_or("compact2");
    let clean_acc = normalize_account_number(Some(account_number));
    let base = format!(
        "https://img.vietqr.io/image/{}-{}-{}.png",
        encode_uri_component(&code),
        encode_uri_component(&clean_acc),
        tpl
    );

    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    let mut has_params = false;
    if let Some(amt) = amount {
        if amt.is_finite() && amt > 0.0 {
            ser.append_pair("amount", &amt.round().to_string());
            has_params = true;
        }
    }
    if let Some(info) = add_info.map(str::trim).filter(|s| !s.is_empty()) {
        ser.append_pair("addInfo", info);
        has_params = true;
    }
    if let Some(holder) = account_holder.map(str::trim).filter(|s| !s.is_empty()) {
        ser.append_pair("accountName", holder);
        has_params = true;
    }
    if has_params {
        format!("{base}?{}", ser.finish())
    } else {
        base
    }
}

pub fn format_vnd(amount: f64) -> String {
    let val = if amount.is_finite() {
        amount.round() as i64
    } else {
        0
    };
    let sign = if val < 0 { "-" } else { "" };
    let digits = val.unsigned_abs().to_string();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (idx, ch) in digits.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            grouped.push('.');
        }
        grouped.push(ch);
    }
    let formatted: String = grouped.chars().rev().collect();
    format!("{sign}{formatted}\u{00a0}₫")
}

pub fn get_smart_vnd_suggestions(raw_amount: f64) -> Vec<i64> {
    if !raw_amount.is_finite() {
        return Vec::new();
    }
    let n = raw_amount.floor() as i64;
    if n <= 0 {
        return Vec::new();
    }
    if n >= 10_000 && (n >= 100_000 || n % 1_000 == 0) {
        return Vec::new();
    }

    const MULTIPLIERS: [i64; 6] = [10, 100, 1_000, 10_000, 100_000, 1_000_000];
    let mut out = Vec::with_capacity(4);
    for m in MULTIPLIERS {
        let Some(candidate) = n.checked_mul(m) else {
            continue;
        };
        if (1_000..=500_000_000).contains(&candidate)
            && candidate % 1_000 == 0
            && candidate != n
            && !out.contains(&candidate)
        {
            out.push(candidate);
            if out.len() == 4 {
                break;
            }
        }
    }
    out
}
