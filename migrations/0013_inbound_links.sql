CREATE INDEX IF NOT EXISTS idx_inbound_events_tx ON inbound_events(transaction_id) WHERE transaction_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_inbound_unlink_tx AFTER DELETE ON transactions BEGIN
  UPDATE inbound_events SET transaction_id = NULL, status = 'skipped',
    error_message = 'Giao dịch liên kết đã bị xóa', processed_at = NULL
  WHERE transaction_id = OLD.id;
END;

-- Repair links left behind by earlier single or bulk deletes.
UPDATE inbound_events SET transaction_id = NULL, status = 'skipped',
  error_message = 'Giao dịch liên kết đã bị xóa', processed_at = NULL
WHERE transaction_id IS NOT NULL AND status IN ('processed', 'duplicate')
  AND NOT EXISTS (SELECT 1 FROM transactions WHERE id = inbound_events.transaction_id);
