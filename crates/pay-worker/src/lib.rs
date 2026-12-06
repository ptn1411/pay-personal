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
    req: HttpRequest,
    env: Env,
    ctx: Context,
) -> Result<http::Response<axum::body::Body>> {
    console_error_panic_hook::set_once();
    let app_env = env::AppEnv::new(env);
    let mut app = router::build_router(app_env, Some(Arc::new(ctx)));
    Ok(app.call(req).await?)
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
