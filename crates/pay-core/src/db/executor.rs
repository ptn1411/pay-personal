use async_trait::async_trait;
use serde_json::{Map, Number, Value};
use std::fmt;
use std::sync::atomic::AtomicBool;

#[derive(Debug, Clone, PartialEq)]
pub enum DbValue {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl From<i64> for DbValue {
    fn from(v: i64) -> Self {
        Self::Integer(v)
    }
}

impl From<i32> for DbValue {
    fn from(v: i32) -> Self {
        Self::Integer(i64::from(v))
    }
}

impl From<u64> for DbValue {
    fn from(v: u64) -> Self {
        Self::Integer(v as i64)
    }
}

impl From<f64> for DbValue {
    fn from(v: f64) -> Self {
        Self::Real(v)
    }
}

impl From<String> for DbValue {
    fn from(v: String) -> Self {
        Self::Text(v)
    }
}

impl From<&str> for DbValue {
    fn from(v: &str) -> Self {
        Self::Text(v.to_string())
    }
}

impl<T: Into<DbValue>> From<Option<T>> for DbValue {
    fn from(opt: Option<T>) -> Self {
        match opt {
            Some(v) => v.into(),
            None => Self::Null,
        }
    }
}

pub type DbRow = Map<String, Value>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DbExecResult {
    pub changes: u64,
    pub last_row_id: i64,
}

#[derive(Debug, Clone)]
pub struct DbStatement {
    pub sql: String,
    pub params: Vec<DbValue>,
}

impl DbStatement {
    pub fn new(sql: impl Into<String>, params: Vec<DbValue>) -> Self {
        Self {
            sql: sql.into(),
            params,
        }
    }
}

#[derive(Debug, Clone)]
pub struct DbError(pub String);

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DbError {}

impl From<String> for DbError {
    fn from(s: String) -> Self {
        Self(s)
    }
}

impl From<&str> for DbError {
    fn from(s: &str) -> Self {
        Self(s.to_string())
    }
}

pub struct SchemaFlags {
    pub initialized: AtomicBool,
    pub fts_available: AtomicBool,
}

impl Default for SchemaFlags {
    fn default() -> Self {
        Self {
            initialized: AtomicBool::new(false),
            fts_available: AtomicBool::new(false),
        }
    }
}

#[async_trait(?Send)]
pub trait DbExecutor {
    async fn query_all(&self, sql: &str, params: &[DbValue]) -> Result<Vec<DbRow>, DbError>;
    async fn query_one(&self, sql: &str, params: &[DbValue]) -> Result<Option<DbRow>, DbError>;
    async fn execute(&self, sql: &str, params: &[DbValue]) -> Result<DbExecResult, DbError>;
    async fn batch(&self, stmts: &[DbStatement]) -> Result<Vec<DbExecResult>, DbError>;
    async fn batch_query(&self, stmts: &[DbStatement]) -> Result<Vec<Vec<DbRow>>, DbError> {
        let mut out = Vec::with_capacity(stmts.len());
        for stmt in stmts {
            out.push(self.query_all(&stmt.sql, &stmt.params).await?);
        }
        Ok(out)
    }
    async fn exec_script(&self, sql: &str) -> Result<(), DbError>;
    fn schema_flags(&self) -> Option<&SchemaFlags> {
        None
    }
}

/// Normalizes finite whole-valued `f64` JSON numbers (e.g. `123.0` from D1 JS) into `i64`
/// so `row.get("id").and_then(|v| v.as_i64())` behaves identically across `D1Executor` and `SqliteTestDb`.
pub fn normalize_json_value(val: Value) -> Value {
    match val {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Value::Number(Number::from(i))
            } else if let Some(f) = n.as_f64() {
                if f.is_finite()
                    && f.fract() == 0.0
                    && f.abs() <= 9_007_199_254_740_991.0
                {
                    Value::Number(Number::from(f as i64))
                } else {
                    Value::Number(n)
                }
            } else {
                Value::Number(n)
            }
        }
        Value::Object(map) => Value::Object(normalize_json_row(map)),
        Value::Array(arr) => Value::Array(arr.into_iter().map(normalize_json_value).collect()),
        other => other,
    }
}

pub fn normalize_json_row(row: DbRow) -> DbRow {
    row.into_iter()
        .map(|(k, v)| (k, normalize_json_value(v)))
        .collect()
}

pub fn row_opt_str(row: &DbRow, key: &str) -> Option<String> {
    match row.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

pub fn row_str_or_empty(row: &DbRow, key: &str) -> String {
    match row.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub fn row_opt_i64(row: &DbRow, key: &str) -> Option<i64> {
    match row.get(key) {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

pub fn row_i64(row: &DbRow, key: &str) -> i64 {
    row_opt_i64(row, key).unwrap_or(0)
}

pub fn row_bool(row: &DbRow, key: &str) -> bool {
    match row.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => s == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}
