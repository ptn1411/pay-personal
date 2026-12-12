mod support;

use futures_lite::future::block_on;
use pay_core::db::{
    ensure_schema, export_transactions_csv, list_staff_credit_transactions, list_transactions,
    DbExecutor, TransactionQueryFilters,
};
use support::SqliteTestDb;

#[test]
fn tags_and_imported_history_match_in_list_csv_and_staff_feed() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now = "2026-12-12T00:00:00.000Z";
        ensure_schema(&db, now).await.unwrap();
        db.exec_script(
            "INSERT INTO transactions(id,amount,bank_code,bank_name,transaction_date,source)
              VALUES(1,100,'VCB','VCB','2026-12-12','email'),
                    (2,200,'VCB','VCB','2026-12-12','import'),
                    (3,300,'VCB','VCB','2026-12-12','import');
             INSERT INTO transaction_tags(id,name) VALUES(1,'A'),(2,'B');
             INSERT INTO transaction_tag_links(transaction_id,tag_id)
              VALUES(1,1),(2,2),(3,1),(3,2);",
        )
        .await
        .unwrap();
        for (all_tags, expected) in [(false, vec![3, 2, 1]), (true, vec![3])] {
            let filters = TransactionQueryFilters {
                tag_ids: vec![1, 1, 2],
                all_tags,
                ..Default::default()
            };
            let list = list_transactions(&db, &filters, now).await.unwrap();
            assert_eq!(list.total as usize, expected.len());
            assert_eq!(list.data.iter().map(|t| t.id).collect::<Vec<_>>(), expected);
            let csv = export_transactions_csv(&db, &filters, now).await.unwrap();
            assert_eq!(csv.lines().skip(1).count(), expected.len());
        }
        let staff = list_staff_credit_transactions(&db, &[], 10, now)
            .await
            .unwrap();
        assert_eq!(staff.iter().map(|t| t.id).collect::<Vec<_>>(), vec![1]);
    });
}

#[test]
fn csv_includes_every_row_across_pages_with_identical_timestamps() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now = "2026-12-12T00:00:00.000Z";
        ensure_schema(&db, now).await.unwrap();
        db.exec_script(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
             INSERT INTO transactions(id,amount,bank_code,bank_name,transaction_date,source)
             SELECT i,100,'VCB','VCB','2026-12-12','import' FROM n;",
        )
        .await
        .unwrap();
        let filters = TransactionQueryFilters {
            source: Some("import".into()),
            ..Default::default()
        };
        let csv = export_transactions_csv(&db, &filters, now).await.unwrap();
        let ids = csv
            .lines()
            .skip(1)
            .map(|row| row.split(',').next().unwrap().parse::<i64>().unwrap());
        assert!(ids.eq((1..=5001).rev()));
    });
}
