use axum::body::Body;
use axum::extract::Path;
use axum::response::Response;
use http::StatusCode;
use pay_core::db::{get_public_payment_link_by_slug, get_settings};

use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, now_iso};
use crate::middleware::{error_json, json_response};
use crate::router::{AppState, State};

#[worker::send]
pub async fn get_public_pay(
    State(state): State<AppState>,
    Path(slug): Path<String>,
) -> Response<Body> {
    let clean = slug.trim();
    if clean.is_empty() || clean.len() > 80 {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy liên kết thanh toán");
    }
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let settings = get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes)
        .await
        .ok();
    let app_title = state.env.app_title();

    match get_public_payment_link_by_slug(&db, clean, &app_title, settings.as_ref(), &iso).await {
        Ok(Some(checkout)) => json_response(
            &serde_json::json!({ "data": checkout }),
            StatusCode::OK,
            &[],
        ),
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy liên kết thanh toán"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}
