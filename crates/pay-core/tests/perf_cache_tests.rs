mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::crypto::{hash_password_pbkdf2, parse_pbkdf2_stored_hash};
use pay_core::db::{
    add_bank_account, create_open_api_key, delete_bank_account, delete_open_api_key, ensure_schema,
    epoch_ms_to_iso, get_active_api_key_order_prefixes, get_settings, list_bank_accounts,
    resolve_runtime_secrets, set_default_bank_account, update_custom_admin_password,
    update_open_api_key, update_settings, DbError, DbExecResult, DbExecutor, DbRow, DbStatement,
    DbValue, IsolateCache, RuntimeEnvConfig, SchemaFlags,
};
use pay_core::types::AdminPasswordSource;
use serde_json::{json, Map};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use support::{SqliteTestDb, TestRng};

struct CountingCachedDb {
    inner: SqliteTestDb,
    cache: IsolateCache,
    now_ms: AtomicI64,
    queries: AtomicUsize,
}

impl CountingCachedDb {
    fn new(now_ms: i64) -> Self {
        Self {
            inner: SqliteTestDb::new_migrated(),
            cache: IsolateCache::default(),
            now_ms: AtomicI64::new(now_ms),
            queries: AtomicUsize::new(0),
        }
    }

    fn count(&self) -> usize {
        self.queries.load(Ordering::Relaxed)
    }

    fn reset_count(&self) {
        self.queries.store(0, Ordering::Relaxed);
    }

    fn set_now(&self, ms: i64) {
        self.now_ms.store(ms, Ordering::Relaxed);
    }
}

#[async_trait(?Send)]
impl DbExecutor for CountingCachedDb {
    async fn query_all(&self, sql: &str, params: &[DbValue]) -> Result<Vec<DbRow>, DbError> {
        self.queries.fetch_add(1, Ordering::Relaxed);
        if sql == "PRAGMA table_info(mcp_oauth_tokens)" {
            futures_lite::future::yield_now().await;
        }
        self.inner.query_all(sql, params).await
    }

    async fn query_one(&self, sql: &str, params: &[DbValue]) -> Result<Option<DbRow>, DbError> {
        self.queries.fetch_add(1, Ordering::Relaxed);
        self.inner.query_one(sql, params).await
    }

    async fn execute(&self, sql: &str, params: &[DbValue]) -> Result<DbExecResult, DbError> {
        self.queries.fetch_add(1, Ordering::Relaxed);
        self.inner.execute(sql, params).await
    }

    async fn batch(&self, stmts: &[DbStatement]) -> Result<Vec<DbExecResult>, DbError> {
        self.queries.fetch_add(stmts.len(), Ordering::Relaxed);
        self.inner.batch(stmts).await
    }

    async fn batch_query(&self, stmts: &[DbStatement]) -> Result<Vec<Vec<DbRow>>, DbError> {
        self.queries.fetch_add(stmts.len(), Ordering::Relaxed);
        self.inner.batch_query(stmts).await
    }

    async fn exec_script(&self, sql: &str) -> Result<(), DbError> {
        self.queries.fetch_add(1, Ordering::Relaxed);
        self.inner.exec_script(sql).await
    }

    fn schema_flags(&self) -> Option<&SchemaFlags> {
        self.inner.schema_flags()
    }

    fn isolate_cache(&self) -> Option<&IsolateCache> {
        Some(&self.cache)
    }

    fn current_epoch_ms(&self) -> Option<i64> {
        Some(self.now_ms.load(Ordering::Relaxed))
    }
}

#[test]
fn isolate_cache_hits_within_ttl_and_expires_after_5s() {
    block_on(async {
        let db = CountingCachedDb::new(1_000_000);
        let env = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(42);
        let iso = epoch_ms_to_iso(1_000_000);
        ensure_schema(&db, &iso).await.unwrap();
        db.reset_count();

        // 1st call populates cache
        let _s1 = get_settings(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        let after_s1 = db.count();
        assert!(after_s1 > 0);
        let _s2 = get_settings(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(db.count(), after_s1, "second get_settings should hit cache");

        let _sec1 = resolve_runtime_secrets(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        let after_sec1 = db.count();
        assert!(after_sec1 > after_s1);
        let _sec2 = resolve_runtime_secrets(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(
            db.count(),
            after_sec1,
            "second resolve_runtime_secrets should hit cache"
        );

        let _b1 = list_bank_accounts(&db, &iso).await.unwrap();
        let after_b1 = db.count();
        assert!(after_b1 > after_sec1);
        let _b2 = list_bank_accounts(&db, &iso).await.unwrap();
        assert_eq!(
            db.count(),
            after_b1,
            "second list_bank_accounts should hit cache"
        );

        let _p1 = get_active_api_key_order_prefixes(&db).await;
        let after_p1 = db.count();
        assert!(after_p1 > after_b1);
        let _p2 = get_active_api_key_order_prefixes(&db).await;
        assert_eq!(
            db.count(),
            after_p1,
            "second get_active_api_key_order_prefixes should hit cache"
        );

        // Advance past 5_000ms TTL -> every reader should refresh from DB
        db.set_now(1_005_001);
        let iso2 = epoch_ms_to_iso(1_005_001);
        let _s3 = get_settings(&db, &env, &iso2, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert!(db.count() > after_p1);
        let c1 = db.count();
        let _sec3 = resolve_runtime_secrets(&db, &env, &iso2, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert!(db.count() > c1);
        let c2 = db.count();
        let _b3 = list_bank_accounts(&db, &iso2).await.unwrap();
        assert!(db.count() > c2);
        let c3 = db.count();
        let _p3 = get_active_api_key_order_prefixes(&db).await;
        assert!(db.count() > c3);
    });
}

#[test]
fn isolate_cache_invalidates_immediately_on_mutations() {
    block_on(async {
        let db = CountingCachedDb::new(2_000_000);
        let env = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(99);
        let iso = epoch_ms_to_iso(2_000_000);
        ensure_schema(&db, &iso).await.unwrap();

        // Populate all caches at t=2_000_000
        let s0 = get_settings(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(s0.shop_name, "");
        let sec0 = resolve_runtime_secrets(&db, &env, &iso, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(sec0.password_source, AdminPasswordSource::Generated);
        assert!(list_bank_accounts(&db, &iso).await.unwrap().is_empty());
        assert!(get_active_api_key_order_prefixes(&db).await.is_empty());

        // Mutate within 100ms (still strictly inside 5s TTL)
        db.set_now(2_000_100);
        let iso1 = epoch_ms_to_iso(2_000_100);

        let mut patch = Map::new();
        patch.insert("shop_name".to_string(), json!("Pay Speed Shop"));
        let _ = update_settings(&db, &patch, &env, &iso1, &mut |b| rng.fill(b))
            .await
            .unwrap();
        let s1 = get_settings(&db, &env, &iso1, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(s1.shop_name, "Pay Speed Shop");

        update_custom_admin_password(&db, &env, "secretPass123", &iso1, &mut |b| rng.fill(b))
            .await
            .unwrap();
        let sec1 = resolve_runtime_secrets(&db, &env, &iso1, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert_eq!(sec1.password_source, AdminPasswordSource::Custom);

        let banks1 = add_bank_account(
            &db,
            "VCB",
            "1234567890",
            "NGUYEN VAN A",
            Some("DH"),
            false,
            &iso1,
        )
        .await
        .unwrap();
        assert_eq!(banks1.len(), 1);
        assert_eq!(list_bank_accounts(&db, &iso1).await.unwrap().len(), 1);
        let bank_id = banks1[0].id;
        assert!(!banks1[0].is_default);

        set_default_bank_account(&db, bank_id, &iso1)
            .await
            .unwrap()
            .unwrap();
        let banks2 = list_bank_accounts(&db, &iso1).await.unwrap();
        assert!(banks2[0].is_default);

        delete_bank_account(&db, bank_id, &iso1).await.unwrap();
        assert!(list_bank_accounts(&db, &iso1).await.unwrap().is_empty());

        let mut key_body = Map::new();
        key_body.insert("name".to_string(), json!("VIP Key"));
        key_body.insert("scopes".to_string(), json!(["transactions:read"]));
        key_body.insert("order_prefixes".to_string(), json!(["VIP"]));
        let (created_key, _) =
            create_open_api_key(&db, &key_body, &iso1, &mut |b| rng.fill(b))
                .await
                .unwrap();
        assert_eq!(
            get_active_api_key_order_prefixes(&db).await,
            vec!["VIP".to_string()]
        );

        let mut key_patch = Map::new();
        key_patch.insert("order_prefixes".to_string(), json!(["GOLD"]));
        update_open_api_key(&db, created_key.id, &key_patch, &iso1)
            .await
            .unwrap();
        assert_eq!(
            get_active_api_key_order_prefixes(&db).await,
            vec!["GOLD".to_string()]
        );

        assert!(delete_open_api_key(&db, created_key.id, &iso1)
            .await
            .unwrap());
        assert!(get_active_api_key_order_prefixes(&db).await.is_empty());
    });
}

#[test]
fn parse_pbkdf2_stored_hash_roundtrip() {
    let mut rng = TestRng::new(7);
    let stored = hash_password_pbkdf2("myStrongPass99", 100_000, &mut |b| rng.fill(b)).unwrap();
    let (iters, salt, hash_hex) = parse_pbkdf2_stored_hash(&stored).expect("valid hash");
    assert_eq!(iters, 100_000);
    assert_eq!(salt.len(), 16);
    assert_eq!(hash_hex.len(), 64);

    assert!(parse_pbkdf2_stored_hash("invalid").is_none());
    assert!(parse_pbkdf2_stored_hash("pbkdf2$999$0011$2233").is_none());
}

#[test]
fn schema_bootstrap_is_shared_and_dashboard_expires_or_invalidates() {
    use pay_core::db::get_dashboard_summary;
    block_on(async {
        let now = 2_000_000;
        let iso = epoch_ms_to_iso(now);
        let single = CountingCachedDb::new(now);
        ensure_schema(&single, &iso).await.unwrap();
        let db = CountingCachedDb::new(now);
        let (first, second) =
            futures_lite::future::zip(ensure_schema(&db, &iso), ensure_schema(&db, &iso)).await;
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(db.count(), single.count());

        let before = get_dashboard_summary(&db, now).await.unwrap();
        let cold = db.count();
        assert_eq!(
            get_dashboard_summary(&db, now + 4999).await.unwrap(),
            before
        );
        assert_eq!(db.count(), cold);
        get_dashboard_summary(&db, now + 5000).await.unwrap();
        assert!(db.count() > cold);
        add_bank_account(&db, "VCB", "123456789", "TEST", None, true, &iso)
            .await
            .unwrap();
        let after = get_dashboard_summary(&db, now + 5001).await.unwrap();
        assert_eq!(
            after.account_summaries.len(),
            before.account_summaries.len() + 1
        );
    });
}
