use pay_core::db::{epoch_ms_to_iso, get_settings};
use pay_core::pipeline::ingest_raw_mime_email;
use pay_core::types::IngestOutcomeStatus;
use worker::{Context, Env, ForwardableEmailMessage, Result};

use crate::ai::WorkerAiRefineHook;

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::http_dispatch::run_pending_dispatches;
use crate::js_shims::{fill_random_bytes, now_ms};

const MAX_EMAIL_RAW_BYTES: usize = 2 * 1024 * 1024;

pub async fn handle_email(
    message: ForwardableEmailMessage,
    env: Env,
    ctx: Context,
) -> Result<()> {
    let raw_bytes = match message.raw_bytes().await {
        Ok(b) => b,
        Err(e) => {
            message.set_reject(&format!("Cannot read email body: {e}"));
            return Ok(());
        }
    };

    if raw_bytes.len() > MAX_EMAIL_RAW_BYTES {
        message.set_reject("Email payload exceeds maximum size (2 MiB)");
        return Ok(());
    }

    let envelope_from = message.from();
    let envelope_to = message.to();
    let edge_auth_results = message
        .headers()
        .get("authentication-results")
        .ok()
        .flatten();

    let mut app_env = AppEnv::new(env);
    app_env.ctx = Some(std::sync::Arc::new(ctx));
    let d1_raw = app_env.d1()?;
    let db = D1Executor::new(d1_raw);
    let env_cfg = app_env.bank_ingress_config();
    let now = now_ms();
    let ai_hook = WorkerAiRefineHook::new(app_env.clone());

    let result = match ingest_raw_mime_email(
        &db,
        &env_cfg,
        &raw_bytes,
        Some(envelope_from.as_str()),
        Some(envelope_to.as_str()),
        edge_auth_results.as_deref(),
        true,
        &ai_hook,
        now,
        &mut fill_random_bytes,
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            worker::console_error!("email ingest error: {e}");
            return Ok(());
        }
    };

    if result.outcome.status == IngestOutcomeStatus::RejectedSpoof {
        message.set_reject(&result.outcome.message);
        return Ok(());
    }

    if !result.pending_dispatches.is_empty() {
        run_pending_dispatches(app_env.clone(), result.pending_dispatches).await;
    }

    if let Ok(settings) = get_settings(
        &db,
        &env_cfg,
        &epoch_ms_to_iso(now),
        &mut fill_random_bytes,
    )
    .await
    {
        let backup_to = settings.email_backup_forward_to.trim().to_ascii_lowercase();
        let env_to_norm = envelope_to.trim().to_ascii_lowercase();
        if !backup_to.is_empty() && backup_to != env_to_norm {
            let _ = message.forward(&backup_to).await;
        }
    }

    Ok(())
}
