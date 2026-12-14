//! Native adapter for the same SQL and D1-shaped rows used by pay-core.
//! Share one instance per server. SQLite calls are synchronous; no guard
//! survives a suspension point, and a batch holds the connection throughout.
use async_trait::async_trait;
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    normalize_json_row, DbError, DbExecResult, DbExecutor, DbRow, DbStatement, DbValue, SchemaFlags,
};
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{params_from_iter, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const APP_ID: i32 = 0x50504c58; // "PPLX"
macro_rules! migration {
    ($name:literal) => {
        ($name, include_str!(concat!("../../../migrations/", $name)))
    };
}

const MIGRATIONS: &[(&str, &str)] = &[
    migration!("0001_init.sql"),
    migration!("0002_security_hardening.sql"),
    migration!("0003_sepay_features.sql"),
    migration!("0004_order_items_and_qr_studio.sql"),
    migration!("0005_mcp_oauth.sql"),
    migration!("0006_otter_auth_upgrade.sql"),
    migration!("0007_perf_fts_and_indexes.sql"),
    migration!("0008_web_push_subscriptions.sql"),
    migration!("0009_open_api_keys.sql"),
    migration!("0010_bank_account_aliases.sql"),
    migration!("0011_debts.sql"),
    migration!("0012_transaction_tags.sql"),
    migration!("0013_inbound_links.sql"),
    migration!("0014_admin_passkeys.sql"),
    migration!("0015_payment_allocations.sql"),
    migration!("0016_iphone_devices.sql"),
    migration!("0017_staff_accounts.sql"),
    // Append new entries *after* this one. The sequence is native to this
    // server and includes the complete D1 history without changing it.
    // Never round a bank timestamp up. Require both receipt and posting in
    // [creation, expiry); ignore only the allocation, never the credit itself.
    (
        "linux_0001_account_and_deadline.sql",
        "
        CREATE UNIQUE INDEX pay_linux_account_unique ON bank_accounts(bank_code, account_number);
        CREATE TRIGGER pay_linux_open_link BEFORE INSERT ON payment_allocations
        WHEN NOT EXISTS (
            SELECT 1 FROM payment_links l JOIN transactions t ON t.id = NEW.transaction_id
            WHERE l.id = NEW.payment_link_id AND l.status IN ('pending','underpaid')
            AND julianday(NEW.created_at) >= julianday(l.created_at)
            AND julianday(t.transaction_date) >= julianday(l.created_at)
            AND (l.expires_at IS NULL OR (
                julianday(NEW.created_at) < julianday(l.expires_at)
                AND julianday(t.transaction_date) < julianday(l.expires_at)
            ))
        ) BEGIN SELECT RAISE(IGNORE); END;
    ",
    ),
];

pub struct NativeDb<C = Connection> {
    connection: Mutex<C>,
    flags: Arc<SchemaFlags>,
}

// Pay-core can batch operations inside an outer ingest transaction. A
// savepoint also operates as a standalone transaction when none is active.
trait Handle {
    fn conn(&self) -> &Connection;
    fn savepoint(&mut self) -> rusqlite::Result<rusqlite::Savepoint<'_>>;
}

impl Handle for Connection {
    fn conn(&self) -> &Connection {
        self
    }
    fn savepoint(&mut self) -> rusqlite::Result<rusqlite::Savepoint<'_>> {
        Connection::savepoint(self)
    }
}

impl Handle for rusqlite::Transaction<'_> {
    fn conn(&self) -> &Connection {
        self
    }
    fn savepoint(&mut self) -> rusqlite::Result<rusqlite::Savepoint<'_>> {
        rusqlite::Transaction::savepoint(self)
    }
}

fn error(e: impl std::fmt::Display) -> DbError {
    DbError(e.to_string())
}

impl NativeDb {
    /// Use a private state directory. Run pay_core::db::ensure_schema at
    /// startup as well: e.g. migration 0012 leaves a column to that bootstrap.
    pub fn open(path: &Path) -> Result<Self, DbError> {
        if path.as_os_str().is_empty()
            || path == Path::new(":memory:")
            || path.as_os_str().as_encoded_bytes().starts_with(b"file:")
        {
            return Err("Expected a SQLite file path, not an in-memory database or URI".into());
        }
        // Pre-create with private permissions before SQLite or its journal
        // can write a byte. Never truncate, chmod or follow a supplied link.
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let empty = match options.open(path) {
            Ok(_) => true,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(path).map_err(error)?;
                if !meta.is_file() {
                    return Err("SQLite path must be a regular file".into());
                }
                meta.len() == 0
            }
            Err(e) => return Err(error(e)),
        };
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let mut conn = Connection::open_with_flags(path, flags).map_err(error)?;
        conn.busy_timeout(Duration::from_secs(5)).map_err(error)?;
        conn.pragma_update(None, "foreign_keys", true)
            .map_err(error)?;
        // WAL mode persists on disk, so never switch it on a foreign file.
        migrate(&mut conn, empty, MIGRATIONS)?;
        let guards: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE
                (type='index' AND name='pay_linux_account_unique' AND tbl_name='bank_accounts')
                OR (type='trigger' AND name='pay_linux_open_link' AND tbl_name='payment_allocations')",
            [], |r| r.get(0)).map_err(error)?;
        if guards != 2 {
            return Err("SQLite payment guards are missing; restore a verified backup".into());
        }
        let journal: String = conn
            .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
            .map_err(error)?;
        if journal != "wal" {
            return Err("SQLite WAL unavailable; use a local writable filesystem".into());
        }
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(error)?;
        Ok(Self {
            connection: Mutex::new(conn),
            flags: Arc::default(),
        })
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self, DbError> {
        let mut conn = Connection::open_in_memory().map_err(error)?;
        conn.pragma_update(None, "foreign_keys", true)
            .map_err(error)?;
        migrate(&mut conn, true, MIGRATIONS)?;
        Ok(Self {
            connection: Mutex::new(conn),
            flags: Arc::default(),
        })
    }

    /// One crash boundary for ledger writes, allocation and outbox enqueue.
    /// Use the scoped executor only, after startup bootstrap. The callback
    /// must not perform network I/O or suspend waiting for another task.
    pub fn transaction<T, E: From<DbError>>(
        &self,
        op: impl FnOnce(&dyn DbExecutor) -> Result<T, E>,
    ) -> Result<T, E> {
        let mut conn = self.lock()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(error)?;
        let scoped = NativeDb {
            connection: Mutex::new(tx),
            flags: Arc::clone(&self.flags),
        };
        let value = op(&scoped)?;
        let tx = scoped
            .connection
            .into_inner()
            .map_err(|_| DbError::from("SQLite transaction lock poisoned"))?;
        tx.commit().map_err(error)?;
        Ok(value)
    }
}

impl<C> NativeDb<C> {
    fn lock(&self) -> Result<MutexGuard<'_, C>, DbError> {
        self.connection
            .lock()
            .map_err(|_| "SQLite connection lock poisoned".into())
    }

    fn atomic<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError>
    where
        C: Handle,
    {
        let mut conn = self.lock()?;
        let tx = conn.savepoint().map_err(error)?;
        let result = f(&tx).map_err(error)?;
        tx.commit().map_err(error)?;
        Ok(result)
    }
}

fn migrate(conn: &mut Connection, empty: bool, migrations: &[(&str, &str)]) -> Result<(), DbError> {
    // Validate the whole existing prefix before applying anything. The
    // immediate transaction serializes startup and rolls back DDL and history
    // together, even if a later migration in the same upgrade fails.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(error)?;
    let owner: i32 = tx
        .query_row("PRAGMA application_id", [], |r| r.get(0))
        .map_err(error)?;
    let version: usize = tx
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(error)?;
    if owner == 0 && empty && version == 0 {
        let objects: i64 = tx
            .query_row("SELECT COUNT(*) FROM sqlite_schema", [], |r| r.get(0))
            .map_err(error)?;
        if objects != 0 {
            return Err("Refusing untracked SQLite schema".into());
        }
        tx.pragma_update(None, "application_id", APP_ID)
            .map_err(error)?;
        tx.execute_batch(
            "CREATE TABLE _pay_linux_migrations (
            version INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL,
            sha256 TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
        )
        .map_err(error)?;
    } else if owner != APP_ID || version == 0 {
        return Err("Refusing foreign or untracked SQLite database; use a new file".into());
    }
    let count: usize = tx
        .query_row("SELECT COUNT(*) FROM _pay_linux_migrations", [], |r| {
            r.get(0)
        })
        .map_err(error)?;
    if count != version || version > migrations.len() {
        return Err("Inconsistent or newer SQLite migration history".into());
    }
    for (index, &(name, sql)) in migrations.iter().enumerate() {
        let id = index + 1;
        // A Windows checkout and a Linux checkout can differ in line endings.
        let digest = sha256_hex(&sql.replace("\r\n", "\n"));
        if id <= version {
            let valid: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM _pay_linux_migrations WHERE version=? AND name=? AND sha256=?)",
                (id, name, &digest), |r| r.get(0)
            ).map_err(error)?;
            if !valid {
                return Err(DbError(format!(
                    "SQLite migration history mismatch: {name}"
                )));
            }
        } else {
            tx.execute_batch(sql)
                .map_err(|e| DbError(format!("Migration {name}: {e}")))?;
            tx.execute(
                "INSERT INTO _pay_linux_migrations(version,name,sha256) VALUES(?,?,?)",
                (id, name, &digest),
            )
            .map_err(error)?;
        }
    }
    if count < migrations.len() {
        tx.pragma_update(None, "user_version", migrations.len())
            .map_err(error)?;
    }
    tx.commit().map_err(error)
}

fn bind(value: &DbValue) -> ToSqlOutput<'_> {
    ToSqlOutput::Borrowed(match value {
        DbValue::Null => ValueRef::Null,
        DbValue::Integer(n) => ValueRef::Integer(*n),
        DbValue::Real(n) => ValueRef::Real(*n),
        DbValue::Text(s) => ValueRef::Text(s.as_bytes()),
        DbValue::Blob(b) => ValueRef::Blob(b),
    })
}

fn decode(row: &rusqlite::Row<'_>) -> rusqlite::Result<DbRow> {
    let mut map = DbRow::new();
    for index in 0..row.as_ref().column_count() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => n.into(),
            ValueRef::Real(n) => n.into(),
            ValueRef::Text(s) => String::from_utf8_lossy(s).into_owned().into(),
            ValueRef::Blob(b) => Value::Array(b.iter().copied().map(Value::from).collect()),
        };
        map.insert(row.as_ref().column_name(index)?.to_owned(), value);
    }
    Ok(normalize_json_row(map))
}

fn query(conn: &Connection, sql: &str, args: &[DbValue]) -> rusqlite::Result<Vec<DbRow>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map(params_from_iter(args.iter().map(bind)), decode)?;
    rows.collect()
}

fn run(conn: &Connection, sql: &str, args: &[DbValue]) -> rusqlite::Result<DbExecResult> {
    let changes = conn
        .prepare_cached(sql)?
        .execute(params_from_iter(args.iter().map(bind)))?;
    Ok(DbExecResult {
        changes: changes as u64,
        last_row_id: conn.last_insert_rowid(),
    })
}

#[async_trait(?Send)]
impl<C: Handle> DbExecutor for NativeDb<C> {
    async fn query_all(&self, sql: &str, args: &[DbValue]) -> Result<Vec<DbRow>, DbError> {
        let conn = self.lock()?;
        query(conn.conn(), sql, args).map_err(error)
    }

    async fn query_one(&self, sql: &str, args: &[DbValue]) -> Result<Option<DbRow>, DbError> {
        let conn = self.lock()?;
        conn.conn()
            .query_row(sql, params_from_iter(args.iter().map(bind)), decode)
            .optional()
            .map_err(error)
    }

    async fn execute(&self, sql: &str, args: &[DbValue]) -> Result<DbExecResult, DbError> {
        let conn = self.lock()?;
        run(conn.conn(), sql, args).map_err(error)
    }

    async fn batch(&self, statements: &[DbStatement]) -> Result<Vec<DbExecResult>, DbError> {
        self.atomic(|tx| {
            statements
                .iter()
                .map(|s| run(tx, &s.sql, &s.params))
                .collect()
        })
    }

    async fn batch_query(&self, statements: &[DbStatement]) -> Result<Vec<Vec<DbRow>>, DbError> {
        // Ingest combines UPDATE/SELECT/INSERT; preserve one result per
        // statement, including empty result sets for writes.
        self.atomic(|tx| {
            statements
                .iter()
                .map(|s| query(tx, &s.sql, &s.params))
                .collect()
        })
    }

    async fn exec_script(&self, sql: &str) -> Result<(), DbError> {
        self.atomic(|tx| tx.execute_batch(sql))
    }

    fn schema_flags(&self) -> Option<&SchemaFlags> {
        Some(&self.flags)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_lite::future::block_on;
    use std::path::PathBuf;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir =
                std::env::temp_dir().join(format!("pay-linux-{}-{unique}", std::process::id()));
            fs::create_dir(&dir).unwrap();
            Self(dir.join("test.sqlite"))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
            let _ = fs::remove_dir(self.0.parent().unwrap());
        }
    }

    #[test]
    fn embeds_the_complete_shared_history_in_order() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let mut files = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".sql"))
            .collect::<Vec<_>>();
        files.sort();
        let embedded: Vec<_> = MIGRATIONS
            .iter()
            .map(|&(name, _)| name)
            .filter(|name| !name.starts_with("linux_"))
            .collect();
        assert_eq!(embedded, files);
    }

    #[test]
    fn restart_preserves_data_and_can_bootstrap_core_twice() {
        fn send_sync<T: Send + Sync>() {}
        send_sync::<NativeDb>();
        let fixture = Fixture::new();
        for first in [true, false] {
            let db = NativeDb::open(&fixture.0).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(&fixture.0).unwrap().permissions().mode() & 0o077,
                    0
                );
            }
            block_on(async {
                assert!(pay_core::db::ensure_schema(&db, "2026-01-01T00:00:00Z")
                    .await
                    .unwrap());
                db.query_all("SELECT exclude_from_report FROM transactions", &[])
                    .await
                    .unwrap();
                for (name, expected) in [
                    ("journal_mode", Value::from("wal")),
                    ("foreign_keys", Value::from(1)),
                    ("busy_timeout", Value::from(5000)),
                    ("user_version", Value::from(MIGRATIONS.len())),
                ] {
                    let row = db
                        .query_one(&format!("PRAGMA {name}"), &[])
                        .await
                        .unwrap()
                        .unwrap();
                    assert_eq!(row.values().next(), Some(&expected), "{name}");
                }
                if first {
                    db.execute(
                        "INSERT INTO settings(key, value) VALUES('fixture', ?)",
                        &["cửa hàng".into()],
                    )
                    .await
                    .unwrap();
                }
                let row = db
                    .query_one("SELECT value FROM settings WHERE key='fixture'", &[])
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row["value"], "cửa hàng");
                assert!(db
                    .execute("INSERT INTO transaction_tag_links VALUES (999,999)", &[])
                    .await
                    .is_err());
            });
        }
    }

    #[test]
    fn foreign_database_is_untouched_and_mismatched_history_is_refused() {
        let other = Fixture::new();
        Connection::open(&other.0)
            .unwrap()
            .execute_batch("CREATE TABLE unrelated(x)")
            .unwrap();
        let bytes = fs::read(&other.0).unwrap();
        assert!(NativeDb::open(&other.0).is_err());
        assert_eq!(fs::read(&other.0).unwrap(), bytes);
        let owned = Fixture::new();
        let db = NativeDb::open(&owned.0).unwrap();
        db.lock()
            .unwrap()
            .execute(
                "UPDATE _pay_linux_migrations SET sha256='modified' WHERE version=3",
                [],
            )
            .unwrap();
        drop(db);
        assert!(NativeDb::open(&owned.0).is_err());
    }

    #[test]
    fn failed_upgrade_rolls_back_ddl_data_and_history() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn, true, &MIGRATIONS[..1]).unwrap();
        let mut failed = MIGRATIONS[..2].to_vec();
        failed.push((
            "broken.sql",
            "INSERT INTO settings(key,value) VALUES('test','1'); INVALID SQL;",
        ));
        assert!(migrate(&mut conn, false, &failed).is_err());
        let counts: (i64,i64,i64) = conn.query_row(
            "SELECT (SELECT COUNT(*) FROM _pay_linux_migrations), (SELECT COUNT(*) FROM settings),
            (SELECT COUNT(*) FROM sqlite_schema WHERE name='auth_rate_limits')",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).unwrap();
        assert_eq!(counts, (1, 0, 0));
        migrate(&mut conn, false, MIGRATIONS).unwrap();
        assert!(migrate(&mut conn, false, &MIGRATIONS[..2]).is_err());
    }

    #[test]
    fn batches_and_ingest_rollback_together() {
        let db = NativeDb::in_memory().unwrap();
        let insert = DbStatement::new(
            "INSERT INTO settings(key,value) VALUES('ledger','ok')",
            vec![],
        );
        let select = DbStatement::new("SELECT value FROM settings WHERE key='ledger'", vec![]);
        let duplicate = [insert.clone(), insert.clone()];
        assert!(block_on(db.batch(&duplicate)).is_err());
        assert!(block_on(db.batch_query(&duplicate)).is_err());
        let run = |fail: bool| -> Result<(), DbError> {
            db.transaction(|tx| {
                block_on(async {
                    let rows = tx.batch_query(&[insert.clone(), select.clone()]).await?;
                    assert!(rows[0].is_empty());
                    assert_eq!(rows[1][0]["value"], "ok");
                    if fail {
                        return Err(DbError::from("queue unavailable"));
                    }
                    tx.batch(&[DbStatement::new(
                        "INSERT INTO settings(key,value) VALUES('outbox','ok')",
                        vec![],
                    )])
                    .await?;
                    Ok(())
                })
            })
        };
        assert!(run(true).is_err());
        assert!(block_on(db.query_one(&select.sql, &[])).unwrap().is_none());
        run(false).unwrap();
        assert_eq!(
            block_on(db.query_all(
                "SELECT key FROM settings WHERE key IN ('ledger','outbox')",
                &[]
            ))
            .unwrap()
            .len(),
            2
        );
    }

    #[test]
    fn cached_guard_version_is_not_enough_if_an_index_was_dropped() {
        let fixture = Fixture::new();
        let db = NativeDb::open(&fixture.0).unwrap();
        let add =
            "INSERT INTO bank_accounts(bank_code,bank_bin,bank_name,account_number,account_holder)
                    VALUES(?, '000', 'Bank', '12345678', 'Demo')";
        block_on(async {
            db.execute(add, &["VCB".into()]).await.unwrap();
            assert!(db.execute(add, &["VCB".into()]).await.is_err());
            db.execute(add, &["MB".into()]).await.unwrap();
            db.execute("DROP INDEX pay_linux_account_unique", &[])
                .await
                .unwrap();
        });
        drop(db);
        assert!(NativeDb::open(&fixture.0).is_err());
    }

    #[test]
    fn deadline_guard_preserves_late_credit_without_marking_order_paid() {
        let db = NativeDb::in_memory().unwrap();
        block_on(async {
            db.exec_script("
            INSERT INTO transactions(amount,bank_code,bank_name,transaction_date) VALUES(10,'VCB','Bank','2026-01-01T12:00:00Z');
            INSERT INTO payment_links(slug,order_code,title,expected_amount,bank_code,bank_bin,bank_name,
              account_number,account_holder,expires_at,created_at,updated_at)
            VALUES('test','DH1','Demo',10,'VCB','000','Bank','12345678','Demo','2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.001Z','x');
            ").await.unwrap();
            let insert = "INSERT INTO payment_allocations(transaction_id,payment_link_id,amount,created_at) VALUES(1,1,10,?)";
            for (status, received) in [
                ("expired", "2026-01-01T23:59:59Z"),
                ("cancelled", "2026-01-01T23:59:59Z"),
                ("underpaid", "2026-01-02T00:00:00.001Z"),
                ("pending", "2026-01-02T00:00:00Z"),
            ] {
                db.execute("UPDATE payment_links SET status=?", &[status.into()])
                    .await
                    .unwrap();
                assert_eq!(
                    db.execute(insert, &[received.into()])
                        .await
                        .unwrap()
                        .changes,
                    0
                );
            }
            for posted in [
                "2026-01-01T00:00:00Z",
                "2026-01-02T00:00:00Z",
                "not a timestamp",
            ] {
                db.execute(
                    "UPDATE transactions SET transaction_date=?",
                    &[posted.into()],
                )
                .await
                .unwrap();
                assert_eq!(
                    db.execute(insert, &["2026-01-01T23:59:59Z".into()])
                        .await
                        .unwrap()
                        .changes,
                    0
                );
            }
            db.execute(
                "UPDATE transactions SET transaction_date='2026-01-01T00:00:00.001Z'",
                &[],
            )
            .await
            .unwrap();
            assert!(db
                .query_one("SELECT 1 FROM transactions WHERE id=1", &[])
                .await
                .unwrap()
                .is_some());
            assert_eq!(
                db.execute(insert, &["2026-01-01T23:59:59.999Z".into()])
                    .await
                    .unwrap()
                    .changes,
                1
            );
            assert!(db
                .query_one(
                    "SELECT 1 FROM payment_links WHERE status='paid' AND paid_amount=10",
                    &[]
                )
                .await
                .unwrap()
                .is_some());
        });
    }
}
