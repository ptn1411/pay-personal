export interface S3BackupConfig {
  endpoint: string;
  region: string;
  bucket: string;
  prefix?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3BackupObject {
  key: string;
  lastModified: string;
  size: number;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(data: string): Promise<string> {
  const bytes = new TextEncoder().encode(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(digest);
}

async function hmacSha256(key: ArrayBuffer | string, data: string): Promise<ArrayBuffer> {
  const rawKey = typeof key === 'string' ? new TextEncoder().encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data));
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function normalizeEndpoint(raw: string): URL {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Thiếu S3 / R2 Endpoint URL');
  const u = new URL(trimmed);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw new Error('Endpoint S3 / R2 phải bắt đầu bằng https://');
  }
  return u;
}

export function validateS3Config(cfg: Partial<S3BackupConfig>): S3BackupConfig {
  const endpointUrl = normalizeEndpoint(cfg.endpoint || '');
  const bucket = (cfg.bucket || '').trim().replace(/^\/+|\/+$/g, '');
  if (!bucket || !/^[a-z0-9._-]+$/i.test(bucket)) {
    throw new Error('Tên Bucket S3 / R2 không hợp lệ');
  }
  const accessKeyId = (cfg.accessKeyId || '').trim();
  const secretAccessKey = (cfg.secretAccessKey || '').trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Thiếu Access Key ID hoặc Secret Access Key của S3 / R2');
  }
  const region = (cfg.region || 'auto').trim() || 'auto';
  const prefix = (cfg.prefix || '').trim().replace(/^\/+/, '');
  return {
    endpoint: endpointUrl.origin + endpointUrl.pathname.replace(/\/+$/, ''),
    region,
    bucket,
    prefix,
    accessKeyId,
    secretAccessKey,
  };
}

async function signedS3Fetch(
  cfg: S3BackupConfig,
  method: 'GET' | 'PUT',
  objectKey: string,
  queryParams: Record<string, string> = {},
  body?: string,
  contentType?: string,
): Promise<Response> {
  const baseUrl = normalizeEndpoint(cfg.endpoint);
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const cleanKey = objectKey.replace(/^\/+/, '');
  const rawPath = cleanKey ? `${basePath}/${cfg.bucket}/${cleanKey}` : `${basePath}/${cfg.bucket}`;
  const canonicalUri = encodeS3Path(rawPath);

  const sortedQueryKeys = Object.keys(queryParams).sort();
  const canonicalQuery = sortedQueryKeys
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
    .join('&');

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(body ?? '');

  const headersToSign: Record<string, string> = {
    host: baseUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) {
    headersToSign['content-type'] = contentType;
  }

  const signedHeaderNames = Object.keys(headersToSign).sort();
  const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headersToSign[k]}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, await sha256Hex(canonicalRequest)].join(
    '\n',
  );

  const kDate = await hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, cfg.region);
  const kService = await hmacSha256(kRegion, 's3');
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const finalUrl = `${baseUrl.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
  const fetchHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (contentType) fetchHeaders['content-type'] = contentType;

  return fetch(finalUrl, {
    method,
    redirect: 'error',
    headers: fetchHeaders,
    body: method === 'PUT' ? body : undefined,
    signal: AbortSignal.timeout(20_000),
  });
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractXmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decodeXmlEntities(m[1].trim()) : '';
}

export async function s3PutBackupObject(
  rawCfg: Partial<S3BackupConfig>,
  fileName: string,
  jsonText: string,
): Promise<{ key: string; size: number }> {
  const cfg = validateS3Config(rawCfg);
  const cleanPrefix = cfg.prefix ? `${cfg.prefix.replace(/\/+$/, '')}/` : '';
  const key = `${cleanPrefix}${fileName.replace(/^\/+/, '')}`;
  const resp = await signedS3Fetch(cfg, 'PUT', key, {}, jsonText, 'application/json; charset=utf-8');
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Lỗi tải lên S3/R2 (${resp.status}): ${errText.slice(0, 200) || resp.statusText}`);
  }
  return { key, size: new TextEncoder().encode(jsonText).byteLength };
}

export async function s3ListBackupObjects(
  rawCfg: Partial<S3BackupConfig>,
  cursor = '',
): Promise<{ items: S3BackupObject[]; cursor: string }> {
  const cfg = validateS3Config(rawCfg);
  const query: Record<string, string> = {
    'list-type': '2',
    'max-keys': '100',
    ...(cursor ? { 'continuation-token': cursor } : {}),
  };
  if (cfg.prefix) {
    query.prefix = cfg.prefix.replace(/\/+$/, '') + '/';
  }
  const resp = await signedS3Fetch(cfg, 'GET', '', query);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Lỗi đọc danh sách S3/R2 (${resp.status}): ${text.slice(0, 200) || resp.statusText}`);
  }
  const items: S3BackupObject[] = [];
  const matches = text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gi);
  for (const m of matches) {
    const block = m[1];
    const key = extractXmlTag(block, 'Key');
    if (!key || !key.toLowerCase().endsWith('.json')) continue;
    items.push({
      key,
      lastModified: extractXmlTag(block, 'LastModified'),
      size: Number(extractXmlTag(block, 'Size') || 0) || 0,
    });
  }
  items.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
  return { items, cursor: extractXmlTag(text, 'NextContinuationToken') };
}

export async function s3GetBackupObject(rawCfg: Partial<S3BackupConfig>, objectKey: string): Promise<string> {
  const cfg = validateS3Config(rawCfg);
  const cleanKey = objectKey.trim().replace(/^\/+/, '');
  if (!cleanKey) throw new Error('Thiếu tên file sao lưu trên S3/R2');
  const resp = await signedS3Fetch(cfg, 'GET', cleanKey);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Lỗi tải file từ S3/R2 (${resp.status}): ${text.slice(0, 200) || resp.statusText}`);
  }
  return text;
}
