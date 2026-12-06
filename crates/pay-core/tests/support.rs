use async_trait::async_trait;
use pay_core::db::{
    normalize_json_row, DbError, DbExecResult, DbExecutor, DbRow, DbStatement, DbValue, SchemaFlags,
};
use rusqlite::types::{Value as SqliteValue, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde_json::{Number, Value};
use std::cell::RefCell;

pub const MIGRATIONS: &[(&str, &str)] = &[
    (
        "0001_init.sql",
        include_str!("../../../migrations/0001_init.sql"),
    ),
    (
        "0002_security_hardening.sql",
        include_str!("../../../migrations/0002_security_hardening.sql"),
    ),
    (
        "0003_sepay_features.sql",
        include_str!("../../../migrations/0003_sepay_features.sql"),
    ),
    (
        "0004_order_items_and_qr_studio.sql",
        include_str!("../../../migrations/0004_order_items_and_qr_studio.sql"),
    ),
    (
        "0005_mcp_oauth.sql",
        include_str!("../../../migrations/0005_mcp_oauth.sql"),
    ),
    (
        "0006_otter_auth_upgrade.sql",
        include_str!("../../../migrations/0006_otter_auth_upgrade.sql"),
    ),
    (
        "0007_perf_fts_and_indexes.sql",
        include_str!("../../../migrations/0007_perf_fts_and_indexes.sql"),
    ),
    (
        "0008_web_push_subscriptions.sql",
        include_str!("../../../migrations/0008_web_push_subscriptions.sql"),
    ),
    (
        "0009_open_api_keys.sql",
        include_str!("../../../migrations/0009_open_api_keys.sql"),
    ),
];

pub struct SqliteTestDb {
    pub conn: RefCell<Connection>,
    pub flags: SchemaFlags,
}

impl SqliteTestDb {
    pub fn new_empty() -> Self {
        let conn = Connection::open_in_memory().expect("open_in_memory");
        Self {
            conn: RefCell::new(conn),
            flags: SchemaFlags::default(),
        }
    }

    pub fn new_migrated() -> Self {
        let db = Self::new_empty();
        {
            let conn = db.conn.borrow();
            for (name, sql) in MIGRATIONS {
                conn.execute_batch(sql)
                    .unwrap_or_else(|e| panic!("Migration {name} failed: {e}"));
            }
        }
        db
    }
}

fn to_sqlite_val(v: &DbValue) -> SqliteValue {
    match v {
        DbValue::Null => SqliteValue::Null,
        DbValue::Integer(i) => SqliteValue::Integer(*i),
        DbValue::Real(f) => SqliteValue::Real(*f),
        DbValue::Text(s) => SqliteValue::Text(s.clone()),
        DbValue::Blob(b) => SqliteValue::Blob(b.clone()),
    }
}

fn value_ref_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::Number(Number::from(i)),
        ValueRef::Real(f) => Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(b) => Value::String(String::from_utf8_lossy(b).into_owned()),
        ValueRef::Blob(b) => Value::Array(b.iter().map(|&x| Value::from(x)).collect()),
    }
}

#[async_trait(?Send)]
impl DbExecutor for SqliteTestDb {
    async fn query_all(&self, sql: &str, params: &[DbValue]) -> Result<Vec<DbRow>, DbError> {
        let conn = self.conn.borrow();
        let mut stmt = conn.prepare(sql).map_err(|e| DbError(e.to_string()))?;
        let col_names: Vec<String> = stmt
            .column_names()
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let bound: Vec<SqliteValue> = params.iter().map(to_sqlite_val).collect();
        let rows = stmt
            .query_map(params_from_iter(bound.iter()), |row| {
                let mut map = DbRow::new();
                for (i, name) in col_names.iter().enumerate() {
                    let v = row.get_ref(i)?;
                    map.insert(name.clone(), value_ref_to_json(v));
                }
                Ok(normalize_json_row(map))
            })
            .map_err(|e| DbError(e.to_string()))?;

        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| DbError(e.to_string()))?);
        }
        Ok(out)
    }

    async fn query_one(&self, sql: &str, params: &[DbValue]) -> Result<Option<DbRow>, DbError> {
        let mut all = self.query_all(sql, params).await?;
        if all.is_empty() {
            Ok(None)
        } else {
            Ok(Some(all.swap_remove(0)))
        }
    }

    async fn execute(&self, sql: &str, params: &[DbValue]) -> Result<DbExecResult, DbError> {
        let conn = self.conn.borrow();
        let bound: Vec<SqliteValue> = params.iter().map(to_sqlite_val).collect();
        let changes = conn
            .execute(sql, params_from_iter(bound.iter()))
            .map_err(|e| DbError(e.to_string()))?;
        let last_row_id = conn.last_insert_rowid();
        Ok(DbExecResult {
            changes: changes as u64,
            last_row_id,
        })
    }

    async fn batch(&self, stmts: &[DbStatement]) -> Result<Vec<DbExecResult>, DbError> {
        let mut conn = self.conn.borrow_mut();
        let tx = conn.transaction().map_err(|e| DbError(e.to_string()))?;
        let mut results = Vec::with_capacity(stmts.len());
        for s in stmts {
            let bound: Vec<SqliteValue> = s.params.iter().map(to_sqlite_val).collect();
            let changes = tx
                .execute(&s.sql, params_from_iter(bound.iter()))
                .map_err(|e| DbError(e.to_string()))?;
            let last_row_id = tx.last_insert_rowid();
            results.push(DbExecResult {
                changes: changes as u64,
                last_row_id,
            });
        }
        tx.commit().map_err(|e| DbError(e.to_string()))?;
        Ok(results)
    }

    async fn batch_query(&self, stmts: &[DbStatement]) -> Result<Vec<Vec<DbRow>>, DbError> {
        let mut out = Vec::with_capacity(stmts.len());
        for s in stmts {
            out.push(self.query_all(&s.sql, &s.params).await?);
        }
        Ok(out)
    }

    async fn exec_script(&self, sql: &str) -> Result<(), DbError> {
        let conn = self.conn.borrow();
        conn.execute_batch(sql)
            .map_err(|e| DbError(e.to_string()))?;
        Ok(())
    }

    fn schema_flags(&self) -> Option<&SchemaFlags> {
        Some(&self.flags)
    }
}

#[allow(dead_code)]
pub struct TestRng {
    state: u64,
}

#[allow(dead_code)]
impl TestRng {
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn fill(&mut self, buf: &mut [u8]) {
        for byte in buf.iter_mut() {
            // xorshift64*
            self.state ^= self.state >> 12;
            self.state ^= self.state << 25;
            self.state ^= self.state >> 27;
            let val = self.state.wrapping_mul(0x2545_F491_4F6C_DD1D);
            *byte = (val >> 32) as u8;
        }
    }
}
