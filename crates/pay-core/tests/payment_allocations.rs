mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::db::{
    add_bank_account, bulk_delete_transactions, create_payment_link, delete_transaction,
    ensure_schema, epoch_ms_to_iso, get_transaction_detail, list_payment_links, update_transaction,
    CreatePaymentLinkInput, DbError, DbExecResult, DbExecutor, DbRow, DbStatement, DbValue,
    RuntimeEnvConfig, SchemaFlags, UpdateTransactionError,
};
use pay_core::pipeline::{ingest_webhook_json, parse_webhook_payload, preview_duplicate_transaction, NoopAiRefineHook};
use pay_core::types::{IngestOutcome, IngestOutcomeStatus, PaymentLinkRecord, PaymentLinkStatus};
use serde_json::{json, Value};
use std::cell::Cell;
use support::{SqliteTestDb, TestRng};

const NOW: i64 = 1_796_500_000_000;
const A: &str = "111122223333";
const B: &str = "999922223333";

async fn seed(db: &SqliteTestDb) {
    let mut rng = TestRng::new(318);
    for code in ["DH7101", "DH7102"] {
        create_payment_link(db, CreatePaymentLinkInput {
            title: code.into(), order_code: Some(code.into()), customer_name: None,
            expected_amount: Some(150_000), discount: None, items: vec![], bank_code: "ACB".into(),
            account_number: A.into(), account_holder: "DEMO".into(), expires_in_minutes: None,
        }, NOW, &mut |b| rng.fill(b)).await.unwrap();
    }
}

fn receipt(account: &str, reference: &str, amount: i64) -> Value {
    json!({"gateway":"ACB","transferType":"in","transferAmount":amount,"content":"DH7101",
        "code":"DH7101","accountNumber":account,"referenceCode":reference})
}

async fn ingest(db: &SqliteTestDb, v: Value, origin: Option<&'static str>) -> IngestOutcome {
    let mut rng = TestRng::new(506);
    let env = RuntimeEnvConfig { ingest_origin: origin, ..Default::default() };
    ingest_webhook_json(db,&env,&v.to_string(),v.as_object().unwrap(),&NoopAiRefineHook,NOW,&mut |b| rng.fill(b))
        .await.unwrap().outcome
}

async fn link(db: &SqliteTestDb, code: &str) -> PaymentLinkRecord {
    list_payment_links(db, None, 10, &epoch_ms_to_iso(NOW)).await.unwrap()
        .into_iter().find(|l|l.order_code==code).unwrap()
}

async fn edit(db:&SqliteTestDb, id:i64, patch:Value) {
    update_transaction(db,id,patch.as_object().unwrap(),false,&epoch_ms_to_iso(NOW)).await.unwrap();
}

#[test]
fn equal_instalments_replay_edit_first_then_delete_one_or_many() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let first = ingest(&db, receipt(A, "REF-1001", 75_000), None).await.transaction.unwrap();
        let mut next = receipt(A,"REF-1002",75_000);
        let parsed = parse_webhook_payload(next.as_object().unwrap(),&[]).parsed;
        assert!(!preview_duplicate_transaction(&db,"webhook",Some("fresh"),&parsed,NOW).await.unwrap().would_be_duplicate);
        let second = ingest(&db,next.clone(),None).await.transaction.unwrap();
        assert_ne!(first.id,second.id);
        assert_eq!(link(&db,"DH7101").await.status,PaymentLinkStatus::Paid);
        next["event_id"] = json!("second-channel");
        next["transferAmount"] = json!(90000);
        assert_eq!(ingest(&db,next,None).await.status,IngestOutcomeStatus::Duplicate);
        assert_eq!(preview_duplicate_transaction(&db,"email",Some("test"),&parsed,NOW).await.unwrap().reason.as_deref(),Some("reference_code"));
        edit(&db,first.id,json!({"amount":50_000})).await;
        let partial = link(&db,"DH7101").await;
        assert_eq!(partial.paid_amount,125_000);
        assert_eq!(partial.status,PaymentLinkStatus::Underpaid);
        assert!(partial.paid_at.is_none());
        assert_eq!(partial.matched_tx_id,Some(second.id));
        delete_transaction(&db,second.id,&epoch_ms_to_iso(NOW)).await.unwrap();
        let last = link(&db,"DH7101").await;
        assert_eq!(last.paid_amount,50_000);
        assert_eq!(last.matched_tx_id,Some(first.id));
        let third = ingest(&db,receipt(A,"REF-1003",100_000),None).await.transaction.unwrap();
        bulk_delete_transactions(&db,&[first.id,third.id],&epoch_ms_to_iso(NOW)).await.unwrap();
        let empty = link(&db,"DH7101").await;
        assert_eq!(empty.paid_amount,0);
        assert!(empty.matched_tx_id.is_none());
        assert_eq!(empty.status, PaymentLinkStatus::Pending);
    });
}

#[test]
fn source_account_direction_ambiguity_and_weak_replays_are_isolated() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        for source in ["manual","simulation","import","cash","debt"] {
            let entry = ingest(&db, receipt(A,"REF-2100",100_000),Some(source)).await;
            assert_eq!(entry.transaction.unwrap().source,source);
        }
        // Same last six digits and same bank reference, but not the recipient.
        assert_eq!(ingest(&db,receipt(B,"REF-2100",100_000),None).await.status,IngestOutcomeStatus::Processed);
        let mut other_bank = receipt(A,"REF-2100",100_000);
        other_bank["gateway"]=json!("TPB");
        ingest(&db,other_bank,None).await;
        let mut debit=receipt(A,"REF-2100",100_000);
        debit["transferType"]=json!("out");
        ingest(&db,debit,None).await;
        let mut ambiguous=receipt(A,"REF-2101",100_000);
        ambiguous["content"]=json!("DH7101 DH7102");
        let uncertain = ingest(&db, ambiguous, None).await.transaction.unwrap();
        edit(&db, uncertain.id, json!({"amount":80_000})).await;
        ingest(&db,receipt("","REF-2102",100_000),None).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,0);
        assert_eq!(link(&db,"DH7102").await.paid_amount,0);
        let good=ingest(&db,receipt(A,"REF-2100",100_000),None).await;
        assert_eq!(good.status,IngestOutcomeStatus::Processed);
        let mut weak=receipt(A,"",100_000);
        weak["event_id"]=json!("no-reference");
        assert_eq!(ingest(&db,weak,None).await.status,IngestOutcomeStatus::Duplicate);
        assert_eq!(link(&db,"DH7101").await.paid_amount,100_000);
    });
}

#[test]
fn masked_recipient_requires_a_unique_saved_account_and_unlink_is_explicit() {
    block_on(async {
        let db=SqliteTestDb::new_migrated();
        seed(&db).await;
        add_bank_account(&db,"ACB",A,"DEMO",None,true,&epoch_ms_to_iso(NOW)).await.unwrap();
        let tx=ingest(&db,receipt("****3333","REF-3101",50_000),None).await.transaction.unwrap();
        assert_eq!(tx.account_number.as_deref(),Some(A));
        assert_eq!(link(&db,"DH7101").await.paid_amount,50_000);
        add_bank_account(&db,"ACB",B,"DEMO2",None,false,&epoch_ms_to_iso(NOW)).await.unwrap();
        ingest(&db,receipt("****3333","REF-3102",100_000),None).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,50_000);
        edit(&db,tx.id,json!({"order_id":"DH7102"})).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,0);
        assert_eq!(link(&db,"DH7102").await.paid_amount,50_000);
        edit(&db, tx.id, json!({"amount":65_000})).await;
        assert_eq!(link(&db, "DH7102").await.paid_amount, 65_000);
        edit(&db,tx.id,json!({"order_id":null})).await;
        edit(&db,tx.id,json!({"amount":80_000})).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,0);
        assert_eq!(link(&db,"DH7102").await.paid_amount,0);
        edit(&db,tx.id,json!({"order_id":"DH7101"})).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,80_000);
        edit(&db,tx.id,json!({"account_number":B})).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,0);
    });
}

#[test]
fn legacy_installments_never_reappear_as_fresh_contributions() {
    block_on(async {
        let db=SqliteTestDb::new_migrated();
        seed(&db).await;
        db.exec_script("INSERT INTO transactions
            (id,order_id,bank_code,bank_name,account_number,transaction_type,amount,source,transaction_date,created_at)
            VALUES (1,'DH7101','ACB','ACB','111122223333','credit',60000,'webhook','2026-01-01','2026-01-01'),
                   (2,'DH7101','ACB','ACB','111122223333','credit',40000,'webhook','2026-01-01','2026-01-01');
            UPDATE payment_links SET paid_amount=100000,matched_tx_id=2 WHERE order_code='DH7101';
            DELETE FROM payment_allocation_state;").await.unwrap();
        // Re-run only the idempotent upgrade against this pre-ledger state.
        db.exec_script(include_str!("../../../migrations/0015_payment_allocations.sql")).await.unwrap();
        edit(&db,1,json!({"order_id":"DH7102"})).await;
        edit(&db,2,json!({"amount":20_000})).await;
        assert_eq!(link(&db,"DH7102").await.paid_amount,0);
        assert_eq!(link(&db,"DH7101").await.paid_amount,100_000);
        let new=ingest(&db,receipt(A,"REF-4100",50_000),None).await.transaction.unwrap();
        assert_eq!(link(&db,"DH7101").await.paid_amount,150_000);
        edit(&db,new.id,json!({"amount":25_000})).await;
        assert_eq!(link(&db,"DH7101").await.paid_amount,125_000);
        delete_transaction(&db,new.id,&epoch_ms_to_iso(NOW)).await.unwrap();
        assert_eq!(link(&db,"DH7101").await.paid_amount,100_000);
    });
}

// Simulate another real admin edit landing after the stale request's reads
// but immediately before its D1 batch. No sleeps or parallel DB writers.
struct Race<'a> { inner:&'a SqliteTestDb, tx_id:i64, pending:Cell<bool> }

#[async_trait(?Send)]
impl DbExecutor for Race<'_> {
    async fn query_all(&self,sql:&str,params:&[DbValue])->Result<Vec<DbRow>,DbError> { self.inner.query_all(sql,params).await }
    async fn query_one(&self,sql:&str,params:&[DbValue])->Result<Option<DbRow>,DbError> { self.inner.query_one(sql,params).await }
    async fn execute(&self,sql:&str,params:&[DbValue])->Result<DbExecResult,DbError> { self.inner.execute(sql,params).await }
    async fn batch(&self,stmts:&[DbStatement])->Result<Vec<DbExecResult>,DbError> {
        if stmts[0].sql.contains("stale_ledger_edit") && self.pending.replace(false) {
            edit(self.inner,self.tx_id,json!({"order_id":"DH7102"})).await;
        }
        self.inner.batch(stmts).await
    }
    async fn exec_script(&self,sql:&str)->Result<(),DbError> { self.inner.exec_script(sql).await }
    fn schema_flags(&self)->Option<&SchemaFlags> {self.inner.schema_flags()}
}

#[test]
fn stale_amount_edit_cannot_corrupt_a_concurrent_order_move() {
    block_on(async {
        let db=SqliteTestDb::new_migrated();
        seed(&db).await;
        ensure_schema(&db,&epoch_ms_to_iso(NOW)).await.unwrap();
        let tx=ingest(&db,receipt(A,"REF-5101",50_000),None).await.transaction.unwrap();
        let race=Race {inner:&db,tx_id:tx.id,pending:Cell::new(true)};
        let result=update_transaction(&race,tx.id,json!({"amount":77_000}).as_object().unwrap(),false,&epoch_ms_to_iso(NOW)).await;
        assert!(matches!(result,Err(UpdateTransactionError::Validation(_))));
        assert!(!race.pending.get());
        let fresh=get_transaction_detail(&db,tx.id,&epoch_ms_to_iso(NOW)).await.unwrap().unwrap();
        assert_eq!(fresh.order_id.as_deref(),Some("DH7102"));
        assert_eq!(fresh.amount,50_000);
        assert_eq!(link(&db,"DH7101").await.paid_amount,0);
        assert_eq!(link(&db,"DH7102").await.paid_amount,50_000);
    });
}

#[test]
fn rejected_adjustment_rolls_back_the_transaction_and_retains_previous_total() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let tx = ingest(&db, receipt(A, "REF-6001", 30_000), None)
            .await.transaction.unwrap();
        // Some imported optional string fields are empty rather than NULL.
        db.exec_script("UPDATE transactions SET sender_name='';
            CREATE TRIGGER reject_adjustment BEFORE UPDATE OF amount ON payment_allocations
            BEGIN SELECT RAISE(ABORT, 'synthetic_reject'); END;").await.unwrap();
        let result = update_transaction(
            &db, tx.id, json!({"amount":80_000}).as_object().unwrap(), false, &epoch_ms_to_iso(NOW)
        ).await;
        assert!(matches!(result, Err(UpdateTransactionError::Db(error))
            if error.0.contains("synthetic_reject")));
        let fresh = get_transaction_detail(&db, tx.id, &epoch_ms_to_iso(NOW)).await.unwrap().unwrap();
        assert_eq!(fresh.amount, 30_000);
        assert_eq!(link(&db, "DH7101").await.paid_amount, 30_000);
    });
}
