use base64::{engine::general_purpose::STANDARD, Engine};
use pay_core::catalog::{merge_catalog_items, normalize_catalog_payload};
use pay_core::ssrf::assert_allowed_webhook_url;
use pay_core::types::{AppSettings, CatalogItem, MergedCatalogResult};
use serde_json::Value;
use url::Url;
use worker::{Headers, Method, Request, RequestInit, RequestRedirect};

use crate::js_shims::{fetch_with_timeout, read_response_bytes_bounded};
use crate::vision::{matches_image_magic_bytes, MAX_VISION_IMAGE_BYTES};

const MAX_CATALOG_REDIRECTS: usize = 3;
const MAX_CATALOG_BYTES: usize = 1024 * 1024;

pub async fn fetch_remote_catalog_payload(
    raw_url: &str,
    api_key: &str,
    allow_local: bool,
) -> Result<Value, String> {
    let clean_url = raw_url.trim();
    if clean_url.is_empty() {
        return Err("Chưa nhập đường dẫn API danh sách sản phẩm".to_string());
    }
    let initial_parsed = assert_allowed_webhook_url(clean_url, allow_local)?;
    let initial_origin = initial_parsed.origin().ascii_serialization();

    let mut auth_header: Option<String> = None;
    let mut x_api_key_header: Option<String> = None;
    let key = api_key.trim();
    if !key.is_empty() {
        let lower = key.to_ascii_lowercase();
        if lower.starts_with("bearer ") || lower.starts_with("basic ") || lower.starts_with("apikey ") {
            auth_header = Some(key.to_string());
        } else {
            auth_header = Some(format!("Bearer {key}"));
            x_api_key_header = Some(key.to_string());
        }
    }

    let mut current_url = clean_url.to_string();
    let mut final_resp: Option<worker::Response> = None;

    for hop in 0..=MAX_CATALOG_REDIRECTS {
        let headers = Headers::new();
        let _ = headers.set("Accept", "application/json");
        let _ = headers.set("User-Agent", "PayPersonal-Catalog/1.1");
        if let Some(ref auth) = auth_header {
            let _ = headers.set("Authorization", auth);
        }
        if let Some(ref xak) = x_api_key_header {
            let _ = headers.set("X-Api-Key", xak);
        }

        let mut init = RequestInit::new();
        init.with_method(Method::Get);
        init.with_headers(headers);
        init.with_redirect(RequestRedirect::Manual);
        let req = Request::new_with_init(&current_url, &init).map_err(|e| e.to_string())?;
        let resp = fetch_with_timeout(req, 8000).await?;
        let status = resp.status_code();

        if (300..400).contains(&status) {
            if hop == MAX_CATALOG_REDIRECTS {
                return Err(
                    "Đường dẫn sản phẩm chuyển hướng quá nhiều lần (tối đa 3 lần)".to_string(),
                );
            }
            let location = resp
                .headers()
                .get("Location")
                .ok()
                .flatten()
                .or_else(|| resp.headers().get("location").ok().flatten())
                .unwrap_or_default();
            if location.trim().is_empty() {
                return Err(
                    "Máy chủ chuyển hướng nhưng không trả về địa chỉ đích hợp lệ".to_string(),
                );
            }
            let base = Url::parse(&current_url).map_err(|e| e.to_string())?;
            let next_parsed = base
                .join(location.trim())
                .map_err(|_| "Địa chỉ chuyển hướng không hợp lệ".to_string())?;
            let next_str = next_parsed.to_string();
            let validated_next = assert_allowed_webhook_url(&next_str, allow_local)?;
            if validated_next.origin().ascii_serialization() != initial_origin {
                auth_header = None;
                x_api_key_header = None;
            }
            current_url = next_str;
            continue;
        }

        final_resp = Some(resp);
        break;
    }

    let mut res = final_resp
        .ok_or_else(|| "Không nhận được phản hồi từ API sản phẩm".to_string())?;
    let status = res.status_code();
    if !(200..300).contains(&status) {
        return Err(format!("API sản phẩm trả về mã lỗi {status}"));
    }

    let bytes = read_response_bytes_bounded(
        &mut res,
        MAX_CATALOG_BYTES,
        "Dữ liệu danh sách sản phẩm vượt quá giới hạn 1 MB",
    )
    .await?;
    serde_json::from_slice::<Value>(&bytes)
        .map_err(|_| "API sản phẩm không trả về dữ liệu JSON hợp lệ".to_string())
}

pub async fn load_merged_catalog(
    settings: &AppSettings,
    allow_local: bool,
) -> MergedCatalogResult {
    let mut remote_items: Vec<CatalogItem> = Vec::new();
    let mut source_error: Option<String> = None;

    if !settings.catalog_api_url.is_empty() {
        match fetch_remote_catalog_payload(
            &settings.catalog_api_url,
            &settings.catalog_api_key,
            allow_local,
        )
        .await
        {
            Ok(raw) => {
                remote_items = normalize_catalog_payload(&raw, Some(&settings.catalog_mapping));
            }
            Err(e) => {
                source_error = Some(e);
            }
        }
    }

    let merged = merge_catalog_items(&settings.catalog_preset_items, &remote_items);
    MergedCatalogResult {
        items: merged,
        remote_count: remote_items.len(),
        preset_count: settings.catalog_preset_items.len(),
        api_configured: !settings.catalog_api_url.is_empty(),
        catalog_mapping: settings.catalog_mapping.clone(),
        source_error,
    }
}

pub async fn fetch_remote_logo_data_url(raw_url: &str, allow_local: bool) -> Result<String, String> {
    let clean_url = raw_url.trim();
    if clean_url.is_empty() {
        return Err("Vui lòng nhập đường dẫn ảnh logo (https://...)".to_string());
    }
    assert_allowed_webhook_url(clean_url, allow_local)?;

    let headers = Headers::new();
    let _ = headers.set("Accept", "image/png,image/jpeg,image/webp,image/*");
    let _ = headers.set("User-Agent", "PayPersonal-LogoFetcher/1.0");
    let mut init = RequestInit::new();
    init.with_method(Method::Get);
    init.with_headers(headers);
    init.with_redirect(RequestRedirect::Manual);
    let req = Request::new_with_init(clean_url, &init).map_err(|e| e.to_string())?;

    let mut resp = fetch_with_timeout(req, 8000).await?;
    let status = resp.status_code();
    if (300..400).contains(&status) {
        return Err("Không hỗ trợ chuyển hướng (redirect) khi tải logo".to_string());
    }
    if !(200..300).contains(&status) {
        return Err(format!("Không tải được ảnh (mã lỗi {status})"));
    }

    let raw_ct = resp
        .headers()
        .get("content-type")
        .ok()
        .flatten()
        .unwrap_or_default();
    let raw_mime = raw_ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mime = match raw_mime.as_str() {
        "image/jpg" | "image/jpeg" => "image/jpeg",
        "image/png" => "image/png",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        _ => return Err("Chỉ hỗ trợ ảnh PNG, JPG, WebP hoặc GIF trực tiếp".to_string()),
    };

    let bytes = read_response_bytes_bounded(
        &mut resp,
        MAX_VISION_IMAGE_BYTES,
        "Ảnh logo phải nhỏ hơn 1.5 MB",
    )
    .await?;
    if bytes.is_empty() {
        return Err("Ảnh logo phải nhỏ hơn 1.5 MB".to_string());
    }
    if !matches_image_magic_bytes(mime, &bytes) {
        return Err("Nội dung tải về không khớp chữ ký nhị phân của định dạng ảnh".to_string());
    }

    Ok(format!("data:{mime};base64,{}", STANDARD.encode(&bytes)))
}
