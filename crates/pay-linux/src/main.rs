mod db;
mod ingest;
mod orders;
mod server;

use pay_core::db::{ensure_schema, epoch_ms_to_iso, prune_expired_auth_artifacts};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock")
        .as_millis() as i64
}

pub(crate) fn fill_random(bytes: &mut [u8]) {
    getrandom::fill(bytes).expect("operating-system randomness");
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("pay-linux: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let settings = server::Config::from_env()?;
    let db = Arc::new(db::NativeDb::open(&settings.db_path)?);
    ensure_schema(db.as_ref(), &epoch_ms_to_iso(now_ms())).await?;
    let listener = tokio::net::TcpListener::bind(settings.bind).await?;
    let state = server::State::new(settings, db.clone())?;
    eprintln!("pay-linux ready on {}", listener.local_addr()?);

    // A single retry loop avoids overlapping leases and remains private to this instance.
    let upkeep = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut next_cleanup = 0;
        loop {
            tick.tick().await;
            let db = db.clone();
            let cleanup = now_ms() >= next_cleanup;
            if cleanup {
                next_cleanup = now_ms() + 60_000;
            }
            let handle = tokio::runtime::Handle::current();
            if !matches!(
                tokio::task::spawn_blocking(move || handle.block_on(async {
                    if cleanup {
                        prune_expired_auth_artifacts(db.as_ref(), now_ms()).await?;
                    }
                    ingest::retry(db.as_ref()).await
                }))
                .await,
                Ok(Ok(_))
            ) {
                eprintln!("pay-linux: background maintenance will be retried");
            }
        }
    });

    let result = axum::serve(listener, server::router(state))
        .with_graceful_shutdown(shutdown())
        .await;
    upkeep.abort();
    result?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler");
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
