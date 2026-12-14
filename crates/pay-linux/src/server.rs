use axum::{
    body::{to_bytes, Body},
    extract::{Request, State as AxumState},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use pay_core::{
    crypto::{
        generate_random_secret, sha256_hex, sign_admin_session, timing_safe_equal_str,
        verify_admin_session_decoded, AdminSessionMeta,
    },
    db::{
        consume_action_rate_limit, create_admin_session_record, epoch_ms_to_iso,
        revoke_admin_session_by_session_id, validate_tracked_admin_session,
        CreateAdminSessionInput, DbError, DbExecutor,
    },
    types::AdminAuthMethod,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{env, net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::sync::Semaphore;
use url::Url;

use crate::{db::NativeDb, fill_random, ingest, now_ms, orders};

const HTML: &str = include_str!("../static/index.html");
const COOKIE: &str = "pay_linux_session";
const TTL: i64 = 8 * 60 * 60;
const MAX_JSON: usize = 64 * 1024;

pub struct Config {
    pub(crate) bind: SocketAddr,
    pub(crate) db_path: PathBuf,
    origin: String,
    authority: String,
    secure_cookie: bool,
    password_hash: String,
    ingest_hash: String,
    session_secret: String,
}

fn required(key: &str, min: usize) -> Result<String, String> {
    let value = env::var(key).map_err(|_| format!("Thiếu biến {key}"))?;
    if value.len() < min
        || value.len() > 512
        || value.trim() != value
        || value.chars().any(char::is_control)
    {
        return Err(format!("{key} phải có {min}–512 ký tự byte, không có khoảng trắng ở đầu/cuối hoặc ký tự điều khiển."));
    }
    Ok(value)
}

impl Config {
    pub fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let bind: SocketAddr = env::var("PAY_BIND")
            .unwrap_or_else(|_| "127.0.0.1:8787".into())
            .parse()?;
        if !bind.ip().is_loopback() || bind.port() == 0 {
            return Err("PAY_BIND chỉ được dùng địa chỉ loopback và cổng cố định. Dùng HTTPS reverse proxy cho truy cập ngoài máy.".into());
        }
        let origin = required("PAY_PUBLIC_ORIGIN", 8)?;
        let parsed = Url::parse(&origin)?;
        let secure_cookie = parsed.scheme() == "https";
        if parsed.origin().ascii_serialization() != origin
            || parsed.host_str().is_none()
            || (!secure_cookie && origin != format!("http://{bind}"))
        {
            return Err("PAY_PUBLIC_ORIGIN phải là origin HTTPS chuẩn, hoặc đúng địa chỉ HTTP loopback đang lắng nghe.".into());
        }
        if env::var("PAY_ALLOW_LOOPBACK_WEBHOOKS").as_deref() == Ok("1") && secure_cookie {
            return Err("Chỉ cho phép webhook loopback trong demo HTTP loopback.".into());
        }
        let db_path = PathBuf::from(required("PAY_DB", 2)?);
        if !db_path.is_absolute() {
            return Err("PAY_DB phải là đường dẫn tuyệt đối.".into());
        }
        let pass = required("PAY_ADMIN_PASSWORD", 12)?;
        let ingest = required("PAY_INGEST_SECRET", 32)?;
        let session_secret = required("PAY_SESSION_SECRET", 32)?;
        if pass == ingest || pass == session_secret || ingest == session_secret {
            return Err("Mỗi bí mật PAY_ADMIN_PASSWORD, PAY_INGEST_SECRET và PAY_SESSION_SECRET phải khác nhau.".into());
        }
        let authority = origin
            .split_once("://")
            .expect("canonical URL")
            .1
            .to_string();
        Ok(Self {
            bind,
            db_path,
            authority,
            origin,
            secure_cookie,
            password_hash: sha256_hex(&pass),
            ingest_hash: sha256_hex(&ingest),
            session_secret,
        })
    }
}

#[derive(Clone)]
pub struct State {
    cfg: Arc<Config>,
    db: Arc<NativeDb>,
    work: Arc<Semaphore>,
    csp: HeaderValue,
}

impl State {
    pub fn new(cfg: Config, db: Arc<NativeDb>) -> Result<Self, Box<dyn std::error::Error>> {
        let hash = |name| -> Result<String, String> {
            let prefix = format!("<{name}>");
            let suffix = format!("</{name}>");
            let (_, content) = HTML
                .split_once(&prefix)
                .ok_or_else(|| format!("missing inline {name}"))?;
            let (content, tail) = content
                .split_once(&suffix)
                .ok_or_else(|| format!("missing closing {name}"))?;
            if tail.contains(&prefix) {
                return Err(format!("duplicate inline {name}"));
            }
            Ok(STANDARD.encode(Sha256::digest(
                content.replace("\r\n", "\n").replace('\r', "\n").as_bytes(),
            )))
        };
        let csp = format!(
            "default-src 'none'; script-src 'sha256-{}'; style-src 'sha256-{}'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
            hash("script")?, hash("style")?,
        );
        Ok(Self {
            cfg: Arc::new(cfg),
            db,
            work: Arc::new(Semaphore::new(32)),
            csp: HeaderValue::from_str(&csp)?,
        })
    }
}

type Api = Result<Response, ApiError>;
struct ApiError(StatusCode, &'static str);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        result(self.0, json!({ "error": self.1 }))
    }
}
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Lỗi lưu trữ. Thử lại hoặc kiểm tra nhật ký server.",
        )
    }
}
fn result(status: StatusCode, data: Value) -> Response {
    (status, Json(data)).into_response()
}
fn unauthorized() -> ApiError {
    ApiError(
        StatusCode::UNAUTHORIZED,
        "Chưa đăng nhập hoặc thông tin không hợp lệ.",
    )
}

pub fn router(state: State) -> Router {
    Router::new()
        .route("/", get(|| async { Html(HTML) }))
        .route("/p/{slug}", get(|| async { Html(HTML) }))
        .route("/healthz", get(health))
        .route("/api/auth/me", get(me))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/admin/{*rest}", get(admin).post(admin))
        .route("/api/public/payment-links/{slug}", get(public))
        .route("/api/ingest/webhook", post(bank_ingest))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "Không tìm thấy trang.") })
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers,
        ))
        .with_state(state)
}

async fn security_headers(
    AxumState(state): AxumState<State>,
    req: Request,
    next: Next,
) -> Response {
    let is_api = req.uri().path().starts_with("/api/");
    let same_host = req
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| host.eq_ignore_ascii_case(&state.cfg.authority));
    let mut res = if !same_host {
        ApiError(
            StatusCode::MISDIRECTED_REQUEST,
            "Host không khớp PAY_PUBLIC_ORIGIN.",
        )
        .into_response()
    } else {
        next.run(req).await
    };
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    if !is_api {
        headers.insert(header::CONTENT_SECURITY_POLICY, state.csp);
    }
    res
}

fn check_origin(cfg: &Config, headers: &HeaderMap) -> Result<(), ApiError> {
    let origin_bad = headers
        .get(header::ORIGIN)
        .is_some_and(|x| x.to_str().ok() != Some(&cfg.origin));
    let site_bad = headers
        .get("sec-fetch-site")
        .is_some_and(|x| !matches!(x.to_str().ok(), Some("same-origin" | "none")));
    if origin_bad || site_bad {
        return Err(ApiError(StatusCode::FORBIDDEN, "Yêu cầu khác nguồn."));
    }
    Ok(())
}

async fn json_body(headers: &HeaderMap, body: Body, limit: usize) -> Result<Value, ApiError> {
    if !headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|s| {
            s.split(';')
                .next()
                .is_some_and(|ty| ty.trim().eq_ignore_ascii_case("application/json"))
        })
    {
        return Err(ApiError(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Cần Content-Type application/json.",
        ));
    }
    let bytes = to_bytes(body, limit).await.map_err(|_| {
        ApiError(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Dữ liệu gửi lên vượt giới hạn.",
        )
    })?;
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "JSON không hợp lệ."))?;
    if !val.is_object() {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "Cần gửi một đối tượng JSON.",
        ));
    }
    Ok(val)
}

fn token(headers: &HeaderMap) -> Option<String> {
    let mut matches = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|cookie| {
            let (name, val) = cookie.trim().split_once('=')?;
            (name == COOKIE).then_some(val)
        });
    let first = matches.next()?;
    if matches.next().is_some() || first.len() > 2048 {
        return None;
    }
    Some(first.to_string())
}

async fn session(state: &State, value: Option<String>) -> Result<Option<String>, ApiError> {
    let now = now_ms();
    let Some(raw) = value else { return Ok(None) };
    let decoded =
        verify_admin_session_decoded(Some(&raw), Some(&state.cfg.session_secret), now / 1000);
    if !decoded.valid {
        return Ok(None);
    }
    let Some(id) = decoded.jti else {
        return Ok(None);
    };
    if validate_tracked_admin_session(state.db.as_ref(), &id, &raw, now).await? {
        Ok(Some(id))
    } else {
        Ok(None)
    }
}

fn cookie(cfg: &Config, value: &str, max_age: i64) -> Result<HeaderValue, ApiError> {
    let secure = if cfg.secure_cookie { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Strict{secure}"
    ))
    .map_err(|_| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không tạo được phiên đăng nhập.",
        )
    })
}

// pay-core's DbExecutor is intentionally !Send for WASM. Keep each future on
// one blocking worker; Axum stays responsive and never blocks its IO threads.
async fn block<F, T>(state: &State, f: F) -> Result<T, ApiError>
where
    F: FnOnce(tokio::runtime::Handle) -> Result<T, ApiError> + Send + 'static,
    T: Send + 'static,
{
    let permit = state.work.clone().try_acquire_owned().map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "Server đang bận. Hãy thử lại.",
        )
    })?;
    let handle = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        f(handle)
    })
    .await
    .map_err(|_| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không xử lý được yêu cầu.",
        )
    })?
}

async fn health(AxumState(state): AxumState<State>) -> Api {
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            s.db.query_one("SELECT 1 AS ready", &[]).await?;
            Ok(result(
                StatusCode::OK,
                json!({ "status": "ok", "runtime": "linux-native" }),
            ))
        })
    })
    .await
}

async fn me(AxumState(state): AxumState<State>, headers: HeaderMap) -> Api {
    let s = state.clone();
    let t = token(&headers);
    block(&state, move |h| {
        h.block_on(async move {
            let authenticated = session(&s, t).await?.is_some();
            Ok(result(
                StatusCode::OK,
                json!({"authenticated":authenticated,"features":{"native":true}}),
            ))
        })
    })
    .await
}

async fn login(AxumState(state): AxumState<State>, request: Request) -> Api {
    let (parts, body) = request.into_parts();
    check_origin(&state.cfg, &parts.headers)?;
    let val = json_body(&parts.headers, body, 4096).await?;
    let pass = val
        .get("password")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            let now = now_ms();
            // Do not trust forwarding headers for authentication limits.
            let (allow, retry) = consume_action_rate_limit(
                s.db.as_ref(),
                "linux:admin-login",
                10,
                60,
                now / 1000,
                &epoch_ms_to_iso(now),
            )
            .await?;
            if !allow {
                let mut res = result(
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({"error":"Thử đăng nhập quá nhiều lần."}),
                );
                if let Ok(v) = HeaderValue::from_str(&retry.to_string()) {
                    res.headers_mut().insert(header::RETRY_AFTER, v);
                }
                return Ok(res);
            }
            if !timing_safe_equal_str(&sha256_hex(&pass), &s.cfg.password_hash) {
                return Err(unauthorized());
            }
            let id = generate_random_secret("ls_", 24, &mut fill_random);
            let raw = sign_admin_session(
                &s.cfg.session_secret,
                TTL,
                Some(&AdminSessionMeta {
                    jti: Some(id.clone()),
                    method: Some("password".into()),
                    email: None,
                }),
                now / 1000,
            )
            .map_err(|_| {
                ApiError(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Không tạo được phiên đăng nhập.",
                )
            })?;
            create_admin_session_record(
                s.db.as_ref(),
                CreateAdminSessionInput {
                    session_id: &id,
                    raw_token: &raw,
                    auth_method: AdminAuthMethod::Password,
                    user_email: None,
                    ip_address: None,
                    user_agent: None,
                    ttl_seconds: Some(TTL),
                    expires_at: None,
                },
                now,
            )
            .await?;
            let mut res = result(StatusCode::OK, json!({"authenticated":true}));
            res.headers_mut()
                .insert(header::SET_COOKIE, cookie(&s.cfg, &raw, TTL)?);
            Ok(res)
        })
    })
    .await
}

async fn logout(AxumState(state): AxumState<State>, headers: HeaderMap) -> Api {
    check_origin(&state.cfg, &headers)?;
    let t = token(&headers);
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            if let Some(id) = session(&s, t).await? {
                revoke_admin_session_by_session_id(s.db.as_ref(), &id, &epoch_ms_to_iso(now_ms()))
                    .await?;
            }
            let mut res = result(StatusCode::OK, json!({"authenticated":false}));
            res.headers_mut()
                .insert(header::SET_COOKIE, cookie(&s.cfg, "", 0)?);
            Ok(res)
        })
    })
    .await
}

async fn admin(AxumState(state): AxumState<State>, request: Request) -> Api {
    let (parts, body) = request.into_parts();
    check_origin(&state.cfg, &parts.headers)?;
    let val = if parts.method == Method::POST {
        json_body(&parts.headers, body, MAX_JSON).await?
    } else {
        json!({})
    };
    let path = parts
        .uri
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or(parts.uri.path())
        .to_string();
    let t = token(&parts.headers);
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            if session(&s, t).await?.is_none() {
                return Err(unauthorized());
            }
            if parts.uri.path() == "/api/admin/webhooks" {
                if parts.method == Method::POST {
                    let (status, data) = ingest::create_webhook(s.db.as_ref(), val).await?;
                    return Ok(result(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), data));
                }
                let rules = s.db.query_all(
                    "SELECT id,name,is_active,filter_banks,filter_account FROM webhooks ORDER BY id DESC LIMIT 100",
                    &[],
                ).await?;
                return Ok(result(StatusCode::OK, json!({"webhooks":rules})));
            }
            if parts.method == Method::POST {
                if let Some(raw_id) = parts.uri.path().strip_prefix("/api/admin/webhooks/")
                    .and_then(|path| path.strip_suffix("/disable")) {
                    let id = raw_id.parse::<i64>().ok().filter(|n| *n > 0)
                        .ok_or(ApiError(StatusCode::BAD_REQUEST, "Mã webhook không hợp lệ."))?;
                    if val.as_object().is_none_or(|obj| !obj.is_empty()) {
                        return Err(ApiError(StatusCode::BAD_REQUEST, "Yêu cầu tắt webhook chỉ nhận {}."));
                    }
                    let write = s.db.execute(
                        "UPDATE webhooks SET is_active=0, updated_at=? WHERE id=?",
                        &[epoch_ms_to_iso(now_ms()).into(), id.into()],
                    ).await?;
                    if write.changes == 0 { return Err(ApiError(StatusCode::NOT_FOUND, "Không tìm thấy webhook.")); }
                    return Ok(result(StatusCode::OK, json!({"id":id,"active":false})));
                }
            }
            let (status, data) =
                orders::run(s.db.as_ref(), parts.method.as_str(), &path, val).await?;
            Ok(result(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                data,
            ))
        })
    })
    .await
}

async fn public(AxumState(state): AxumState<State>, request: Request) -> Api {
    let path = request.uri().path().to_string();
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            let (status, data) = orders::run(s.db.as_ref(), "GET", &path, json!({})).await?;
            Ok(result(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                data,
            ))
        })
    })
    .await
}

async fn bank_ingest(AxumState(state): AxumState<State>, request: Request) -> Api {
    let (parts, body) = request.into_parts();
    check_origin(&state.cfg, &parts.headers)?;
    let key = parts
        .headers
        .get("x-api-key")
        .and_then(|x| x.to_str().ok())
        .unwrap_or("");
    if !timing_safe_equal_str(&sha256_hex(key), &state.cfg.ingest_hash) {
        return Err(unauthorized());
    }
    let val = json_body(&parts.headers, body, MAX_JSON).await?;
    let s = state.clone();
    block(&state, move |h| {
        h.block_on(async move {
            let (status, data) = ingest::ingest(s.db.as_ref(), val).await?;
            Ok(result(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                data,
            ))
        })
    })
    .await
}
