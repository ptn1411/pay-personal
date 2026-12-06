use axum::http::{HeaderMap, Uri};
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    check_login_rate_limit, load_active_api_keys_by_hash, record_login_failure,
    touch_api_key_last_used, CachedApiKey, DbExecutor,
};
use pay_core::open_api::{
    has_open_api_scope, is_forbidden_query_param, is_valid_subprotocol_key,
    resolve_cors_origin_for_key,
};
use pay_core::types::{OpenApiErrorResponse, OpenApiScope};
use std::cell::RefCell;
use std::collections::HashMap;
use url::form_urlencoded;

const KEY_CACHE_TTL_MS: i64 = 60_000;
const LAST_USED_THROTTLE_MS: i64 = 15 * 60 * 1000;
const RATE_WINDOW_MS: i64 = 60_000;
pub const REST_RATE_LIMIT_MAX: i64 = 120;
pub const WS_RATE_LIMIT_MAX: i64 = 20;
const MAX_BUCKETS: usize = 1024;

#[derive(Clone)]
struct CachedKeysMap {
    expires_at_ms: i64,
    by_hash: HashMap<String, CachedApiKey>,
}

#[derive(Clone, Copy)]
struct RateBucket {
    window_start_ms: i64,
    count: i64,
}

thread_local! {
    static KEY_MAP_CACHE: RefCell<Option<CachedKeysMap>> = const { RefCell::new(None) };
    static LAST_USED_TOUCHED: RefCell<HashMap<i64, i64>> = RefCell::new(HashMap::new());
    static RATE_BUCKETS: RefCell<HashMap<String, RateBucket>> = RefCell::new(HashMap::new());
}

pub fn invalidate_open_api_cache() {
    KEY_MAP_CACHE.with(|c| *c.borrow_mut() = None);
    LAST_USED_TOUCHED.with(|m| m.borrow_mut().clear());
}

pub struct ExtractedOpenApiToken {
    pub token: String,
    pub query_forbidden: bool,
    pub used_subprotocol: bool,
}

pub fn extract_open_api_token(
    headers: &HeaderMap,
    uri: &Uri,
    is_stream_ws: bool,
) -> ExtractedOpenApiToken {
    if let Some(q) = uri.query() {
        for (k, v) in form_urlencoded::parse(q.as_bytes()) {
            if is_forbidden_query_param(&k, &v) {
                return ExtractedOpenApiToken {
                    token: String::new(),
                    query_forbidden: true,
                    used_subprotocol: false,
                };
            }
        }
    }

    if let Some(x_key) = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return ExtractedOpenApiToken {
            token: x_key.to_string(),
            query_forbidden: false,
            used_subprotocol: false,
        };
    }

    if let Some(auth) = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        let mut parts = auth.splitn(2, char::is_whitespace);
        if let (Some(scheme), Some(rest)) = (parts.next(), parts.next()) {
            if scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("apikey") {
                let tok = rest.trim();
                if !tok.is_empty() {
                    return ExtractedOpenApiToken {
                        token: tok.to_string(),
                        query_forbidden: false,
                        used_subprotocol: false,
                    };
                }
            }
        }
    }

    if is_stream_ws {
        if let Some(proto_hdr) = headers
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok())
        {
            let parts: Vec<&str> = proto_hdr
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect();
            let has_pay_v1 = parts.contains(&"pay-v1");
            if let Some(key_part) = parts.into_iter().find(|p| is_valid_subprotocol_key(p)) {
                if has_pay_v1 {
                    return ExtractedOpenApiToken {
                        token: key_part.to_string(),
                        query_forbidden: false,
                        used_subprotocol: true,
                    };
                }
            }
        }
    }

    ExtractedOpenApiToken {
        token: String::new(),
        query_forbidden: false,
        used_subprotocol: false,
    }
}

async fn get_cached_keys_map(
    db: &dyn DbExecutor,
    now_ms: i64,
    now_iso: &str,
) -> Result<HashMap<String, CachedApiKey>, String> {
    if let Some(hit) = KEY_MAP_CACHE.with(|c| {
        let borrow = c.borrow();
        borrow
            .as_ref()
            .filter(|entry| entry.expires_at_ms > now_ms)
            .map(|entry| entry.by_hash.clone())
    }) {
        return Ok(hit);
    }

    let loaded = load_active_api_keys_by_hash(db, now_iso)
        .await
        .map_err(|e| e.0)?;
    KEY_MAP_CACHE.with(|c| {
        *c.borrow_mut() = Some(CachedKeysMap {
            expires_at_ms: now_ms + KEY_CACHE_TTL_MS,
            by_hash: loaded.clone(),
        });
    });
    Ok(loaded)
}

pub fn check_in_memory_rate_limit(
    key_id: i64,
    is_ws: bool,
    now_ms: i64,
) -> (bool, i64, i64) {
    let limit = if is_ws {
        WS_RATE_LIMIT_MAX
    } else {
        REST_RATE_LIMIT_MAX
    };
    let bucket_key = format!("{}:{key_id}", if is_ws { "ws" } else { "rest" });
    RATE_BUCKETS.with(|m| {
        let mut map = m.borrow_mut();
        if map.len() > MAX_BUCKETS {
            map.retain(|_, v| now_ms - v.window_start_ms < RATE_WINDOW_MS);
        }
        let entry = map.entry(bucket_key).or_insert(RateBucket {
            window_start_ms: now_ms,
            count: 0,
        });
        if now_ms - entry.window_start_ms >= RATE_WINDOW_MS {
            entry.window_start_ms = now_ms;
            entry.count = 0;
        }
        if entry.count >= limit {
            let rem_ms = (entry.window_start_ms + RATE_WINDOW_MS - now_ms).max(1_000);
            return (false, 0, (rem_ms + 999) / 1000);
        }
        entry.count += 1;
        let remaining = (limit - entry.count).max(0);
        (true, remaining, 0)
    })
}

fn should_touch_last_used(key_id: i64, now_ms: i64) -> bool {
    LAST_USED_TOUCHED.with(|m| {
        let mut map = m.borrow_mut();
        if let Some(&prev) = map.get(&key_id) {
            if now_ms - prev < LAST_USED_THROTTLE_MS {
                return false;
            }
        }
        if map.len() > MAX_BUCKETS {
            map.retain(|_, ts| now_ms - *ts < LAST_USED_THROTTLE_MS);
        }
        map.insert(key_id, now_ms);
        true
    })
}

pub enum OpenApiAuthResult {
    Ok {
        key: CachedApiKey,
        cors_origin: Option<String>,
        rate_remaining: i64,
        used_subprotocol: bool,
    },
    Err {
        status: u16,
        body: OpenApiErrorResponse,
        retry_after: Option<i64>,
        cors_origin: Option<String>,
    },
}

#[allow(clippy::too_many_arguments)]
pub async fn authenticate_open_api_key(
    db: &dyn DbExecutor,
    headers: &HeaderMap,
    uri: &Uri,
    expected_origin: &str,
    client_ip: &str,
    is_stream_ws: bool,
    required_scopes: &[OpenApiScope],
    now_ms: i64,
    now_iso: &str,
    now_sec: i64,
) -> OpenApiAuthResult {
    let req_origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let same_origin_cors = req_origin
        .filter(|o| *o == expected_origin)
        .map(ToString::to_string);

    let extracted = extract_open_api_token(headers, uri, is_stream_ws);
    if extracted.query_forbidden {
        return OpenApiAuthResult::Err {
            status: 401,
            body: OpenApiErrorResponse {
                error: "Không truyền API Key qua query string (?api_key=). Hãy dùng header Authorization, X-Api-Key hoặc Sec-WebSocket-Protocol.".to_string(),
                code: "QUERY_KEY_FORBIDDEN".to_string(),
                status: 401,
                retry_after: None,
            },
            retry_after: None,
            cors_origin: same_origin_cors,
        };
    }

    let tok_rate_key = format!("tok:{client_ip}");
    if extracted.token.is_empty() || !extracted.token.starts_with("ppk_") {
        if let Ok((allowed, retry_after_sec)) =
            check_login_rate_limit(db, &tok_rate_key, now_sec, now_iso).await
        {
            if !allowed {
                return OpenApiAuthResult::Err {
                    status: 429,
                    body: OpenApiErrorResponse {
                        error: format!(
                            "Quá nhiều lần xác thực thất bại. Vui lòng thử lại sau {retry_after_sec} giây."
                        ),
                        code: "RATE_LIMITED".to_string(),
                        status: 429,
                        retry_after: Some(retry_after_sec),
                    },
                    retry_after: Some(retry_after_sec),
                    cors_origin: same_origin_cors,
                };
            }
        }
        let _ = record_login_failure(db, &tok_rate_key, now_sec, now_iso).await;
        return OpenApiAuthResult::Err {
            status: 401,
            body: OpenApiErrorResponse {
                error: "Thiếu hoặc sai API Key (ppk_...)".to_string(),
                code: "UNAUTHORIZED".to_string(),
                status: 401,
                retry_after: None,
            },
            retry_after: None,
            cors_origin: same_origin_cors,
        };
    }

    let hash = sha256_hex(&extracted.token);
    let keys_map = match get_cached_keys_map(db, now_ms, now_iso).await {
        Ok(m) => m,
        Err(msg) => {
            return OpenApiAuthResult::Err {
                status: 500,
                body: OpenApiErrorResponse {
                    error: msg,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                retry_after: None,
                cors_origin: same_origin_cors,
            };
        }
    };

    let Some(key) = keys_map.get(&hash).cloned() else {
        if let Ok((allowed, retry_after_sec)) =
            check_login_rate_limit(db, &tok_rate_key, now_sec, now_iso).await
        {
            if !allowed {
                return OpenApiAuthResult::Err {
                    status: 429,
                    body: OpenApiErrorResponse {
                        error: format!(
                            "Quá nhiều lần xác thực thất bại. Vui lòng thử lại sau {retry_after_sec} giây."
                        ),
                        code: "RATE_LIMITED".to_string(),
                        status: 429,
                        retry_after: Some(retry_after_sec),
                    },
                    retry_after: Some(retry_after_sec),
                    cors_origin: same_origin_cors,
                };
            }
        }
        let _ = record_login_failure(db, &tok_rate_key, now_sec, now_iso).await;
        return OpenApiAuthResult::Err {
            status: 401,
            body: OpenApiErrorResponse {
                error: "API Key không hợp lệ hoặc đã bị vô hiệu hóa".to_string(),
                code: "UNAUTHORIZED".to_string(),
                status: 401,
                retry_after: None,
            },
            retry_after: None,
            cors_origin: same_origin_cors,
        };
    };

    let (origin_allowed, cors_origin) =
        resolve_cors_origin_for_key(req_origin, expected_origin, &key.allowed_origins);
    if !origin_allowed {
        return OpenApiAuthResult::Err {
            status: 403,
            body: OpenApiErrorResponse {
                error: "Origin không nằm trong danh sách Allowed Origins của API Key này"
                    .to_string(),
                code: "ORIGIN_FORBIDDEN".to_string(),
                status: 403,
                retry_after: None,
            },
            retry_after: None,
            cors_origin: None,
        };
    }

    if !required_scopes.is_empty() && !has_open_api_scope(&key.scopes, required_scopes) {
        let needed: Vec<&str> = required_scopes.iter().map(|s| s.as_str()).collect();
        return OpenApiAuthResult::Err {
            status: 403,
            body: OpenApiErrorResponse {
                error: format!("API Key thiếu quyền yêu cầu ({})", needed.join(" hoặc ")),
                code: "INSUFFICIENT_SCOPE".to_string(),
                status: 403,
                retry_after: None,
            },
            retry_after: None,
            cors_origin,
        };
    }

    let (allowed, rate_remaining, retry_after) =
        check_in_memory_rate_limit(key.id, is_stream_ws, now_ms);
    if !allowed {
        return OpenApiAuthResult::Err {
            status: 429,
            body: OpenApiErrorResponse {
                error: format!("Vượt quá giới hạn tần suất. Vui lòng thử lại sau {retry_after} giây."),
                code: "RATE_LIMITED".to_string(),
                status: 429,
                retry_after: Some(retry_after),
            },
            retry_after: Some(retry_after),
            cors_origin,
        };
    }

    if should_touch_last_used(key.id, now_ms) {
        let _ = touch_api_key_last_used(db, key.id, now_iso).await;
    }

    OpenApiAuthResult::Ok {
        key,
        cors_origin,
        rate_remaining,
        used_subprotocol: extracted.used_subprotocol,
    }
}
