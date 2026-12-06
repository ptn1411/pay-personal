use pay_core::types::SystemVersionStatus;
use pay_core::version::{
    fallback_version_status, is_newer_semver, normalize_upstream_repo,
    parse_github_package_json_status, parse_github_release_status, APP_VERSION,
};
use serde_json::Value;
use worker::{Headers, Method, Request, RequestInit, RequestRedirect};

use crate::env::AppEnv;
use crate::js_shims::{fetch_with_timeout, get_edge_cache, now_iso, read_response_bytes_bounded};

const VERSION_CACHE_TTL_SEC: u32 = 1800;
const MAX_GITHUB_JSON_BYTES: usize = 128 * 1024;

fn encode_uri_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

async fn fetch_github_json(url: &str) -> Result<(u16, Option<Value>), String> {
    let headers = Headers::new();
    let _ = headers.set("Accept", "application/vnd.github+json");
    let _ = headers.set("User-Agent", &format!("PayPersonal-Updater/{APP_VERSION}"));

    let mut init = RequestInit::new();
    init.with_method(Method::Get);
    init.with_headers(headers);
    init.with_redirect(RequestRedirect::Manual);

    let req = Request::new_with_init(url, &init).map_err(|e| e.to_string())?;
    let mut resp = fetch_with_timeout(req, 6000).await?;
    let status = resp.status_code();
    if !(200..300).contains(&status) {
        return Ok((status, None));
    }

    let bytes = read_response_bytes_bounded(
        &mut resp,
        MAX_GITHUB_JSON_BYTES,
        "Phản hồi phiên bản từ GitHub vượt quá 128KB",
    )
    .await?;
    let val = serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())?;
    Ok((status, Some(val)))
}

pub async fn check_system_version(env: &AppEnv, force: bool) -> SystemVersionStatus {
    let repo = normalize_upstream_repo(env.str_opt("UPSTREAM_REPO").as_deref());
    let edge_cache = get_edge_cache();
    let cache_key = format!(
        "https://version-cache.pay-personal.local/v1/{}",
        encode_uri_component(&repo)
    );

    if !force {
        if let Some(ref cache) = edge_cache {
            if let Ok(Some(mut hit)) = cache.get(&cache_key, false).await {
                if let Ok(bytes) = read_response_bytes_bounded(
                    &mut hit,
                    MAX_GITHUB_JSON_BYTES,
                    "Cached version payload exceeded 128KB",
                )
                .await
                {
                    if let Ok(mut cached_payload) =
                        serde_json::from_slice::<SystemVersionStatus>(&bytes)
                    {
                        cached_payload.current_version = APP_VERSION.to_string();
                        cached_payload.update_available =
                            is_newer_semver(APP_VERSION, &cached_payload.latest_version);
                        cached_payload.cached = true;
                        return cached_payload;
                    }
                }
            }
        }
    }

    let checked_at = now_iso();
    let mut status_payload: Option<SystemVersionStatus> = None;
    let mut should_cache = false;

    let release_url = format!("https://api.github.com/repos/{repo}/releases/latest");
    match fetch_github_json(&release_url).await {
        Ok((_st, Some(rel_json))) => {
            if let Some(parsed) = parse_github_release_status(&rel_json, &repo, &checked_at) {
                status_payload = Some(parsed);
                should_cache = true;
            }
        }
        Ok((404, None)) => {
            let pkg_url = format!("https://raw.githubusercontent.com/{repo}/main/package.json");
            if let Ok((_st2, Some(pkg_json))) = fetch_github_json(&pkg_url).await {
                if let Some(parsed) =
                    parse_github_package_json_status(&pkg_json, &repo, &checked_at)
                {
                    status_payload = Some(parsed);
                    should_cache = true;
                }
            }
        }
        Ok((status, None)) => {
            status_payload = Some(fallback_version_status(
                &repo,
                &checked_at,
                &format!("GitHub API trả về HTTP {status}"),
            ));
        }
        Err(err) => {
            status_payload = Some(fallback_version_status(&repo, &checked_at, &err));
        }
    }

    let final_payload = status_payload.unwrap_or_else(|| {
        fallback_version_status(
            &repo,
            &checked_at,
            "Không đọc được thông tin phiên bản hợp lệ từ GitHub",
        )
    });

    if should_cache {
        if let Some(ref cache) = edge_cache {
            if let Ok(body_str) = serde_json::to_string(&final_payload) {
                if let Ok(mut cache_res) = worker::Response::from_bytes(body_str.into_bytes()) {
                    let hdrs = cache_res.headers_mut();
                    let _ = hdrs.set("Content-Type", "application/json; charset=utf-8");
                    let _ = hdrs.set(
                        "Cache-Control",
                        &format!("public, max-age={VERSION_CACHE_TTL_SEC}"),
                    );
                    let _ = cache.put(&cache_key, cache_res).await;
                }
            }
        }
    }

    final_payload
}
