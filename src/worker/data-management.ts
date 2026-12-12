import { allowedHost, domainConfig, type DomainLock } from '../shared/domain-lock';
import { isEncryptedBackupEnvelope } from '../shared/backup-crypto';
import { applySnapshot, backup, planChange } from './ledger-backup';
import { ensureSchema } from './db';
import { s3GetBackupObject, s3ListBackupObjects, s3PutBackupObject } from './s3-backup';
import type { Env } from './env';

export async function readLock(db: D1Database): Promise<DomainLock> {
  const load = () => db.prepare("SELECT value FROM settings WHERE key='domain_lock'").first<string>('value');
  let value;
  try {
    value = await load();
  } catch (error) {
    if (!String(error).includes('no such table: settings')) throw error;
    await ensureSchema(db);
    value = await load();
  }
  return value ? JSON.parse(value) : { enabled: false, domains: [] };
}

export async function allowRequest(db: D1Database, hostname: string) {
  return allowedHost(hostname, await readLock(db));
}

async function remoteBackup(env: Env, action: string, body: Record<string, unknown>) {
  const bucket = env.BACKUP_R2;
  const config = {
    endpoint: env.BACKUP_S3_ENDPOINT,
    bucket: env.BACKUP_S3_BUCKET,
    region: env.BACKUP_S3_REGION,
    prefix: (env.BACKUP_S3_PREFIX || 'pay-personal').replace(/^\/+|\/+$/g, ''),
    accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
  };
  if (!bucket && (!config.endpoint || !config.bucket || !config.accessKeyId || !config.secretAccessKey)) {
    throw Error('Chưa cấu hình kho S3/R2 trên Worker. Xem hướng dẫn bên dưới.');
  }
  const readObject = async (key: string) => {
    if (!bucket) return s3GetBackupObject(config, key);
    const object = await bucket.get(key);
    if (!object || object.size > 2_500_000) throw Error('Bản sao không tồn tại hoặc quá lớn.');
    return object.text();
  };
  const permitted = (key: string) =>
    key.startsWith(config.prefix + '/') &&
    /^pay-[\dT.Z-]+-[a-f0-9-]+\.enc\.json$/.test(key.slice(config.prefix.length + 1));
  try {
    if (action === 's3-list') {
      const cursor = typeof body.cursor === 'string' ? body.cursor : '';
      if (bucket) {
        const page = await bucket.list({ prefix: config.prefix + '/', limit: 100, cursor: cursor || undefined });
        const items = page.objects.filter((o) => permitted(o.key)).map((o) => ({
          key: o.key,
          size: o.size,
          lastModified: o.uploaded.toISOString(),
        }));
        return { items, cursor: page.truncated ? page.cursor : '' };
      }
      const page = await s3ListBackupObjects(config, cursor);
      return { ...page, items: page.items.filter((item) => permitted(item.key)) };
    }
    if (action === 's3-get' && typeof body.key === 'string' && permitted(body.key)) {
      const file = JSON.parse(await readObject(body.key));
      if (isEncryptedBackupEnvelope(file)) return file;
    }
    if (action === 's3-put' && isEncryptedBackupEnvelope(body.file)) {
      const text = JSON.stringify(body.file);
      const name = `pay-${new Date().toISOString().replace(/:/g, '-')}-${crypto.randomUUID()}.enc.json`;
      const result = bucket
        ? await bucket.put(config.prefix + '/' + name, text, { httpMetadata: { contentType: 'application/json' } })
        : await s3PutBackupObject(config, name, text);
      if (result && (await readObject(result.key)) === text) return { key: result.key, size: result.size };
    }
  } catch {
    throw Error('Không hoàn thành thao tác S3/R2. Kiểm tra kho, khu vực và quyền đọc ghi.');
  }
  throw Error('Tệp S3/R2 không hợp lệ hoặc không khớp sau khi tải lên.');
}

export async function manageData(env: Env, host: string, action: string, body: Record<string, unknown>) {
  const db = env.DB;
  if (action.startsWith('s3-')) return remoteBackup(env, action, body);
  if (action === 'export') return backup(db);
  if (action === 'domains') {
    const lock = domainConfig(body, host);
    await db
      .prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('domain_lock',?,?)")
      .bind(JSON.stringify(lock), new Date().toISOString())
      .run();
    return lock;
  }
  if (action === 'preview' || action === 'apply') {
    if (body.operation !== 'reset' && body.operation !== 'restore') throw Error('Chọn thao tác dữ liệu.');
    const { current, next, digest } = await planChange(db, body.operation, body);
    if (action === 'preview') return { current, next, digest };
    if (body.digest !== digest || body.confirm !== (body.operation === 'reset' ? 'RESET' : 'RESTORE')) {
      throw Error('Xác nhận chưa đúng hoặc sổ đã thay đổi. Vui lòng xem trước lại.');
    }
    if (
      body.operation === 'restore' &&
      current.tables.transactions.length &&
      !next.transactions.length &&
      body.allowEmpty !== true
    ) {
      throw Error('Cần xác nhận riêng khi thay thế giao dịch hiện có bằng sổ trống.');
    }
    try {
      await applySnapshot(db, current.tables, next);
    } catch {
      throw Error(
        'Không ghi được toàn bộ dữ liệu. Kiểm tra liên kết tin nhận, webhook, khoản vay và xem trước lại.',
      );
    }
    return { ok: true };
  }
  throw Error('Thao tác không hợp lệ.');
}
