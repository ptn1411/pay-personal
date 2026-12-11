use async_trait::async_trait;
use js_sys::futures::JsFuture;
use js_sys::{Array, Reflect, Uint8Array, JSON};
use pay_core::db::{
    normalize_json_row_in_place, DbError, DbExecResult, DbExecutor, DbRow, DbStatement, DbValue,
    IsolateCache, SchemaFlags,
};
use wasm_bindgen::JsValue;
use worker::d1::{D1Database, D1PreparedStatement};

static SCHEMA_FLAGS: SchemaFlags = SchemaFlags {
    init_lock: std::sync::OnceLock::new(),
    initialized: std::sync::atomic::AtomicBool::new(false),
    fts_available: std::sync::atomic::AtomicBool::new(false),
};

static ISOLATE_CACHE: IsolateCache = IsolateCache::new_const();

pub struct D1Executor {
    db: D1Database,
}

impl D1Executor {
    pub fn new(db: D1Database) -> Self {
        Self { db }
    }

    fn bind_stmt(&self, sql: &str, params: &[DbValue]) -> Result<D1PreparedStatement, DbError> {
        let stmt = self.db.prepare(sql);
        if params.is_empty() {
            return Ok(stmt);
        }
        let js_params: Vec<JsValue> = params
            .iter()
            .map(|p| match p {
                DbValue::Null => JsValue::NULL,
                DbValue::Integer(i) => JsValue::from_f64(*i as f64),
                DbValue::Real(f) => JsValue::from_f64(*f),
                DbValue::Text(s) => JsValue::from_str(s),
                DbValue::Blob(b) => Uint8Array::from(b.as_slice()).into(),
            })
            .collect();
        stmt.bind(&js_params).map_err(|e| DbError(e.to_string()))
    }

    fn extract_rows_from_js(res_js: JsValue) -> Result<Vec<DbRow>, DbError> {
        let raw_results = Reflect::get(&res_js, &JsValue::from_str("results"))
            .map_err(|e| DbError(format!("D1 results read error: {e:?}")))?;
        if raw_results.is_undefined() || raw_results.is_null() {
            return Ok(Vec::new());
        }
        if Array::is_array(&raw_results) && Array::from(&raw_results).length() == 0 {
            return Ok(Vec::new());
        }
        let json_str = JSON::stringify(&raw_results)
            .map_err(|e| DbError(format!("D1 JSON.stringify error: {e:?}")))?
            .as_string()
            .unwrap_or_else(|| "[]".to_string());
        let mut rows: Vec<DbRow> =
            serde_json::from_str(&json_str).map_err(|e| DbError(e.to_string()))?;
        for row in &mut rows {
            normalize_json_row_in_place(row);
        }
        Ok(rows)
    }

    fn extract_rows(res: worker::D1Result) -> Result<Vec<DbRow>, DbError> {
        let mut rows: Vec<DbRow> = res.results().map_err(|e| DbError(e.to_string()))?;
        for row in &mut rows {
            normalize_json_row_in_place(row);
        }
        Ok(rows)
    }

    fn extract_exec_result(res: &worker::D1Result) -> DbExecResult {
        let meta = res.meta().ok().flatten();
        DbExecResult {
            changes: meta.as_ref().and_then(|m| m.changes).unwrap_or(0) as u64,
            last_row_id: meta.as_ref().and_then(|m| m.last_row_id).unwrap_or(0),
        }
    }
}

#[async_trait(?Send)]
impl DbExecutor for D1Executor {
    async fn query_all(&self, sql: &str, params: &[DbValue]) -> Result<Vec<DbRow>, DbError> {
        let stmt = self.bind_stmt(sql, params)?;
        let promise = stmt.inner().all().map_err(|e| DbError(format!("{e:?}")))?;
        let res_js = JsFuture::from(promise)
            .await
            .map_err(|e| DbError(format!("{e:?}")))?;
        Self::extract_rows_from_js(res_js)
    }

    async fn query_one(&self, sql: &str, params: &[DbValue]) -> Result<Option<DbRow>, DbError> {
        let mut rows = self.query_all(sql, params).await?;
        if rows.is_empty() {
            Ok(None)
        } else {
            Ok(Some(rows.swap_remove(0)))
        }
    }

    async fn execute(&self, sql: &str, params: &[DbValue]) -> Result<DbExecResult, DbError> {
        let stmt = self.bind_stmt(sql, params)?;
        let res = stmt.run().await.map_err(|e| DbError(e.to_string()))?;
        Ok(Self::extract_exec_result(&res))
    }

    async fn batch(&self, stmts: &[DbStatement]) -> Result<Vec<DbExecResult>, DbError> {
        if stmts.is_empty() {
            return Ok(Vec::new());
        }
        let mut prepared = Vec::with_capacity(stmts.len());
        for s in stmts {
            prepared.push(self.bind_stmt(&s.sql, &s.params)?);
        }
        let results = self
            .db
            .batch(prepared)
            .await
            .map_err(|e| DbError(e.to_string()))?;
        Ok(results.iter().map(Self::extract_exec_result).collect())
    }

    async fn batch_query(&self, stmts: &[DbStatement]) -> Result<Vec<Vec<DbRow>>, DbError> {
        if stmts.is_empty() {
            return Ok(Vec::new());
        }
        let mut prepared = Vec::with_capacity(stmts.len());
        for s in stmts {
            prepared.push(self.bind_stmt(&s.sql, &s.params)?);
        }
        let results = self
            .db
            .batch(prepared)
            .await
            .map_err(|e| DbError(e.to_string()))?;
        let mut out = Vec::with_capacity(results.len());
        for r in results {
            out.push(Self::extract_rows(r)?);
        }
        Ok(out)
    }

    async fn exec_script(&self, sql: &str) -> Result<(), DbError> {
        self.db.exec(sql).await.map_err(|e| DbError(e.to_string()))?;
        Ok(())
    }

    fn schema_flags(&self) -> Option<&SchemaFlags> {
        Some(&SCHEMA_FLAGS)
    }

    fn isolate_cache(&self) -> Option<&IsolateCache> {
        Some(&ISOLATE_CACHE)
    }

    fn current_epoch_ms(&self) -> Option<i64> {
        Some(crate::js_shims::now_ms())
    }
}
