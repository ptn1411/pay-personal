use std::sync::Arc;
use tower_service::Service;
use worker::*;

pub mod ai;
pub mod catalog_fetcher;
pub mod d1;
pub mod email_handler;
pub mod email_routing;
pub mod env;
pub mod http_dispatch;
pub mod js_shims;
pub mod middleware;
pub mod open_api_cache;
pub mod realtime;
pub mod router;
pub mod routes;
pub mod scheduled;
pub mod security;
pub mod tts;
pub mod updater;
pub mod vision;
pub mod web_push;

pub use realtime::RealtimeHub;

#[event(fetch)]
async fn fetch(
    mut req: HttpRequest,
    env: Env,
    ctx: Context,
) -> Result<http::Response<axum::body::Body>> {
    console_error_panic_hook::set_once();
    let mut app_env = env::AppEnv::new(env);
    let ctx = Arc::new(ctx);
    app_env.ctx = Some(ctx.clone());
    req.extensions_mut().insert(router::AppState {
        env: app_env,
        ctx: Some(ctx),
    });
    let mut app = router::get_router();
    let https = req.uri().scheme_str() == Some("https");
    let mut response = app.call(req).await?;
    if https && response.status() != http::StatusCode::SWITCHING_PROTOCOLS {
        response
            .headers_mut()
            .entry(http::header::STRICT_TRANSPORT_SECURITY)
            .or_insert(http::HeaderValue::from_static("max-age=86400"));
    }
    Ok(response)
}

#[event(scheduled)]
async fn scheduled(event: ScheduledEvent, env: Env, ctx: ScheduleContext) {
    console_error_panic_hook::set_once();
    scheduled::handle_scheduled(event, env, ctx).await;
}

#[event(email)]
async fn email(message: ForwardableEmailMessage, env: Env, ctx: Context) -> Result<()> {
    console_error_panic_hook::set_once();
    email_handler::handle_email(message, env, ctx).await
}
