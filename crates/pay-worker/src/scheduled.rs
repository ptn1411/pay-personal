use pay_core::db::{
    epoch_ms_to_iso, expire_due_payment_links, get_transaction_summary_row,
    prune_expired_auth_artifacts,
};
use pay_core::dispatcher::retry_due_deliveries;
use worker::{Env, ScheduleContext, ScheduledEvent};

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::http_dispatch::{
    broadcast_realtime_payment_link, broadcast_realtime_transaction_update,
    sync_realtime_alarm_from_db, WorkerWebhookTransport,
};
use crate::js_shims::{now_iso, now_ms};

pub async fn handle_scheduled(_event: ScheduledEvent, env: Env, _ctx: ScheduleContext) {
    let app_env = AppEnv::new(env);
    let Ok(d1_raw) = app_env.d1() else {
        return;
    };
    let db = D1Executor::new(d1_raw);
    let allow_local = app_env.allow_local_webhooks();
    let transport = WorkerWebhookTransport;

    let (_, updated_tx_ids) = retry_due_deliveries(&db, &transport, allow_local, &now_ms)
        .await
        .unwrap_or_default();
    for tx_id in updated_tx_ids {
        if let Ok(Some(mut tx)) =
            get_transaction_summary_row(&db, tx_id, &epoch_ms_to_iso(now_ms())).await
        {
            tx.deliveries = Some(Vec::new());
            broadcast_realtime_transaction_update(&app_env, &tx).await;
        }
    }

    let expired_links = expire_due_payment_links(&db, &now_iso())
        .await
        .unwrap_or_default();
    for link in &expired_links {
        broadcast_realtime_payment_link(&app_env, link).await;
    }

    let _ = crate::routes::telegram::invoke(&app_env.raw, &serde_json::json!({"sweepQr":true})).await;
    let _ = prune_expired_auth_artifacts(&db, now_ms()).await;

    sync_realtime_alarm_from_db(&app_env, &db).await;
}
