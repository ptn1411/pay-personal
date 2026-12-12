import type { FullBackupPayload, RestoreBackupResult } from '../shared/types';
import {
  RESET_SCOPE_DEFINITIONS,
  resolveResetScopesWithDependencies,
  type ResetScopeId,
} from '../shared/reset-data';
import { ensureSchema, invalidateTransactionCaches } from './db';

export const BACKUP_TABLES_RESTORE_ORDER = [
  'settings',
  'bank_accounts',
  'credit_card_installments',
  'transaction_tags',
  'transactions',
  'transaction_tag_links',
  'debts',
  'debt_payments',
  'payment_links',
  'precious_price_sources',
  'precious_quotes',
  'precious_holdings',
  'webhooks',
  'webhook_deliveries',
  'api_keys',
  'inbound_events',
] as const;

const SECRET_SETTING_KEYS = new Set([
  'admin_password_hash',
  'ingest_api_key',
  'ingest_hmac_secret',
  'telegram_bot_token',
  'telegram_webhook_secret',
  'ai_custom_api_key',
  'catalog_api_key',
  'staff_viewer_token',
  'mcp_api_key',
  'backup_s3_secret_key',
]);

export async function exportFullBackup(
  db: D1Database,
  options?: { includeSecrets?: boolean },
): Promise<FullBackupPayload> {
  await ensureSchema(db);
  const includeSecrets = Boolean(options?.includeSecrets);
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const counts: Record<string, number> = {};

  for (const table of BACKUP_TABLES_RESTORE_ORDER) {
    if (!includeSecrets && table === 'api_keys') {
      tables[table] = [];
      counts[table] = 0;
      continue;
    }
    const res = await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
    let rows = res.results || [];
    if (!includeSecrets && table === 'settings') {
      rows = rows.filter((r) => !SECRET_SETTING_KEYS.has(String(r.key || '')));
    }
    tables[table] = rows;
    counts[table] = rows.length;
  }

  return {
    format: 'pay-personal-backup',
    version: 1,
    exported_at: new Date().toISOString(),
    include_secrets: includeSecrets,
    counts,
    tables,
  };
}

export async function restoreFullBackup(
  db: D1Database,
  rawPayload: unknown,
): Promise<RestoreBackupResult> {
  await ensureSchema(db);
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Dữ liệu sao lưu không hợp lệ');
  }
  const payload = rawPayload as Partial<FullBackupPayload>;
  if (
    payload.format !== 'pay-personal-backup' ||
    payload.version !== 1 ||
    !payload.tables ||
    typeof payload.tables !== 'object'
  ) {
    throw new Error('File sao lưu không đúng định dạng pay-personal-backup v1');
  }

  const incomingTables = payload.tables as Record<string, unknown>;
  const deleteOrder = [...BACKUP_TABLES_RESTORE_ORDER].reverse();
  const deleteStmts: D1PreparedStatement[] = [];

  for (const table of deleteOrder) {
    if (table === 'settings') {
      const incomingSettings = Array.isArray(incomingTables.settings) ? incomingTables.settings : [];
      const hasAdminHash = incomingSettings.some(
        (r) => r && typeof r === 'object' && String((r as Record<string, unknown>).key || '') === 'admin_password_hash',
      );
      if (hasAdminHash) {
        deleteStmts.push(db.prepare('DELETE FROM settings'));
      } else {
        deleteStmts.push(
          db.prepare(
            "DELETE FROM settings WHERE key NOT IN ('admin_password_hash','ingest_api_key','ingest_hmac_secret','telegram_bot_token','telegram_webhook_secret','ai_custom_api_key','catalog_api_key','staff_viewer_token','mcp_api_key','backup_s3_secret_key')",
          ),
        );
      }
    } else if (table === 'api_keys' && payload.include_secrets === false) {
      continue;
    } else {
      deleteStmts.push(db.prepare(`DELETE FROM ${table}`));
    }
  }

  await db.batch(deleteStmts);

  const restoredCounts: Record<string, number> = {};
  for (const table of BACKUP_TABLES_RESTORE_ORDER) {
    const rawRows = incomingTables[table];
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      restoredCounts[table] = 0;
      continue;
    }
    const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    const validCols = new Set((info.results || []).map((c) => String(c.name)));
    const stmts: D1PreparedStatement[] = [];

    for (const row of rawRows) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      // Never lock out a freshly deployed target domain immediately after restoring a backup
      if (table === 'settings' && String(rec.key || '') === 'domain_lock_enabled') continue;
      const cols = Object.keys(rec).filter((k) => validCols.has(k));
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const colSql = cols.map((c) => `"${c}"`).join(', ');
      const vals = cols.map((c) => (rec[c] === undefined ? null : rec[c]));
      stmts.push(db.prepare(`INSERT OR REPLACE INTO ${table} (${colSql}) VALUES (${placeholders})`).bind(...vals));
    }

    for (let i = 0; i < stmts.length; i += 50) {
      await db.batch(stmts.slice(i, i + 50));
    }
    restoredCounts[table] = stmts.length;
  }

  await db.batch([
    db.prepare('DELETE FROM tx_global_stats'),
    db.prepare(
      `INSERT INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count)
       SELECT 1,
         COUNT(*),
         SUM(CASE WHEN webhook_status = 'success' THEN 1 ELSE 0 END),
         SUM(CASE WHEN webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
       FROM transactions`,
    ),
  ]);

  invalidateTransactionCaches(db);
  return {
    restored_at: new Date().toISOString(),
    counts: restoredCounts,
  };
}

export interface ResetSelectedDataResult {
  cleared_scopes: ResetScopeId[];
  cleared_tables: string[];
  reset_sequence: boolean;
}

export async function resetSelectedData(
  db: D1Database,
  params: { scopes: readonly string[]; resetSequence?: boolean },
): Promise<ResetSelectedDataResult> {
  await ensureSchema(db);
  const resolved = resolveResetScopesWithDependencies(params.scopes);
  if (resolved.length === 0) {
    throw new Error('Vui lòng chọn ít nhất một mục dữ liệu cần reset');
  }
  const set = new Set<ResetScopeId>(resolved);
  const stmts: D1PreparedStatement[] = [];
  const clearedTables: string[] = [];

  if (set.has('transactions') || set.has('transaction_tags')) {
    stmts.push(db.prepare('DELETE FROM transaction_tag_links'));
    clearedTables.push('transaction_tag_links');
  }
  if (set.has('webhook_deliveries')) {
    stmts.push(db.prepare('DELETE FROM webhook_deliveries'));
    clearedTables.push('webhook_deliveries');
  }
  if (set.has('inbound_events')) {
    stmts.push(db.prepare('DELETE FROM inbound_events'));
    clearedTables.push('inbound_events');
  }
  if (set.has('debt_payments')) {
    stmts.push(db.prepare('DELETE FROM debt_payments'));
    clearedTables.push('debt_payments');
  }
  if (set.has('debts')) {
    stmts.push(db.prepare('DELETE FROM debts'));
    clearedTables.push('debts');
  }
  if (set.has('credit_card_installments')) {
    stmts.push(db.prepare('DELETE FROM credit_card_installments'));
    clearedTables.push('credit_card_installments');
  }
  if (set.has('payment_links')) {
    stmts.push(db.prepare('DELETE FROM payment_links'));
    clearedTables.push('payment_links');
  }
  if (set.has('precious_holdings')) {
    stmts.push(db.prepare('DELETE FROM precious_holdings'));
    clearedTables.push('precious_holdings');
  }
  if (set.has('transactions')) {
    if (!set.has('debts')) {
      stmts.push(db.prepare('UPDATE debts SET linked_transaction_id = NULL WHERE linked_transaction_id IS NOT NULL'));
    }
    if (!set.has('debt_payments')) {
      stmts.push(
        db.prepare('UPDATE debt_payments SET linked_transaction_id = NULL WHERE linked_transaction_id IS NOT NULL'),
      );
    }
    if (!set.has('precious_holdings')) {
      stmts.push(
        db.prepare('UPDATE precious_holdings SET linked_transaction_id = NULL WHERE linked_transaction_id IS NOT NULL'),
      );
    }
    stmts.push(db.prepare('DELETE FROM transactions'));
    stmts.push(db.prepare('DELETE FROM tx_global_stats'));
    stmts.push(
      db.prepare('INSERT INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count) VALUES (1, 0, 0, 0)'),
    );
    clearedTables.push('transactions', 'tx_global_stats');
  }
  if (set.has('transaction_tags')) {
    stmts.push(db.prepare('DELETE FROM transaction_tags'));
    clearedTables.push('transaction_tags');
  }
  if (set.has('precious_quotes')) {
    stmts.push(db.prepare('DELETE FROM precious_quotes'));
    clearedTables.push('precious_quotes');
  }
  if (set.has('bank_accounts')) {
    stmts.push(db.prepare('DELETE FROM bank_accounts'));
    clearedTables.push('bank_accounts');
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }

  const resetSeq = params.resetSequence !== false;
  if (resetSeq) {
    const seqTables = Array.from(
      new Set(
        RESET_SCOPE_DEFINITIONS.filter((d) => set.has(d.id)).flatMap((d) => [...d.autoSequenceTables]),
      ),
    );
    if (seqTables.length > 0) {
      const hasSeqTable = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
        .first<{ name: string }>();
      if (hasSeqTable) {
        const placeholders = seqTables.map(() => '?').join(', ');
        await db
          .prepare(`DELETE FROM sqlite_sequence WHERE name IN (${placeholders})`)
          .bind(...seqTables)
          .run();
      }
    }
  }

  invalidateTransactionCaches(db);
  return {
    cleared_scopes: resolved,
    cleared_tables: clearedTables,
    reset_sequence: resetSeq,
  };
}
