use std::net::{Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

pub fn normalize_webhook_method(raw: Option<&str>) -> Result<&'static str, String> {
    let m = raw.unwrap_or("POST").trim().to_ascii_uppercase();
    match m.as_str() {
        "POST" => Ok("POST"),
        "PUT" => Ok("PUT"),
        "PATCH" => Ok("PATCH"),
        _ => Err("Phương thức HTTP chỉ hỗ trợ POST, PUT hoặc PATCH".to_string()),
    }
}

pub fn is_private_or_reserved_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    if a == 0 || a == 10 || a == 127 {
        return true;
    }
    if a == 169 && b == 254 {
        return true;
    }
    if a == 172 && (16..=31).contains(&b) {
        return true;
    }
    if a == 192 && b == 168 {
        return true;
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return true; // RFC 6890 / TEST-NET-1
    }
    if a == 100 && (64..=127).contains(&b) {
        return true; // RFC 6598 CGNAT / Tailscale
    }
    if a == 198 && (b == 18 || b == 19) {
        return true; // RFC 2544 benchmark
    }
    if a >= 224 {
        return true; // Multicast & reserved
    }
    false
}

pub fn is_private_or_reserved_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_loopback() {
        return true;
    }
    let segs = ip.segments();
    // Unique local address fc00::/7
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Link-local fe80::/10
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // Multicast ff00::/8
    if (segs[0] & 0xff00) == 0xff00 {
        return true;
    }
    // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
    if segs[0] == 0x0064 && segs[1] == 0xff9b {
        return true;
    }
    // Documentation 2001:db8::/32
    if segs[0] == 0x2001 && segs[1] == 0x0db8 {
        return true;
    }
    // Teredo 2001::/32
    if segs[0] == 0x2001 && segs[1] == 0x0000 {
        return true;
    }
    // Discard-only 100::/64
    if segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 {
        return true;
    }
    // IPv4-mapped ::ffff:0:0/96
    if segs[0] == 0 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0xffff {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_private_or_reserved_ipv4(v4);
    }
    // IPv4-translated (SIIT) ::ffff:0:0:0/96 -> [0,0,0,0,0xffff,0,hi,lo]
    if segs[0] == 0 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 && segs[4] == 0xffff && segs[5] == 0 {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_private_or_reserved_ipv4(v4);
    }
    // IPv4-compatible ::/96
    if segs[0] == 0 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0 {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_private_or_reserved_ipv4(v4);
    }
    // 6to4 2002::/16
    if segs[0] == 0x2002 {
        let v4 = Ipv4Addr::new(
            (segs[1] >> 8) as u8,
            (segs[1] & 0xff) as u8,
            (segs[2] >> 8) as u8,
            (segs[2] & 0xff) as u8,
        );
        if is_private_or_reserved_ipv4(v4) {
            return true;
        }
    }
    false
}

pub fn assert_allowed_webhook_url(raw_url: &str, allow_local: bool) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    let url = Url::parse(trimmed).map_err(|_| "Webhook URL không hợp lệ".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Webhook URL không được chứa thông tin xác thực".to_string());
    }
    let scheme = url.scheme();
    if !allow_local && scheme != "https" {
        return Err("Webhook URL bắt buộc sử dụng HTTPS".to_string());
    }
    if scheme != "https" && scheme != "http" {
        return Err("Giao thức URL không được hỗ trợ".to_string());
    }

    let Some(host_str) = url.host_str() else {
        return Err("Webhook URL thiếu tên miền".to_string());
    };
    let host = host_str
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string();
    if host.is_empty() {
        return Err("Webhook URL thiếu tên miền".to_string());
    }

    if !allow_local {
        if host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host.ends_with(".internal")
            || host.ends_with(".arpa")
            || host == "metadata.google.internal"
        {
            return Err(
                "Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)"
                    .to_string(),
            );
        }
        match url.host() {
            Some(Host::Ipv4(v4)) => {
                if is_private_or_reserved_ipv4(v4) {
                    return Err(
                        "Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)"
                            .to_string(),
                    );
                }
            }
            Some(Host::Ipv6(v6)) => {
                if is_private_or_reserved_ipv6(v6) {
                    return Err(
                        "Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)"
                            .to_string(),
                    );
                }
            }
            _ => {
                if let Ok(v4) = host.parse::<Ipv4Addr>() {
                    if is_private_or_reserved_ipv4(v4) {
                        return Err(
                            "Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)"
                                .to_string(),
                        );
                    }
                } else if let Ok(v6) = host.parse::<Ipv6Addr>() {
                    if is_private_or_reserved_ipv6(v6) {
                        return Err(
                            "Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)"
                                .to_string(),
                        );
                    }
                }
            }
        }
    }

    Ok(url)
}
