import React, { useEffect, useState } from 'react';
import {
  CloudUpload,
  Download,
  Globe,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import {
  findInvalidDomainTokens,
  parseAllowedDomains,
  validateDomainLockConfig,
} from '../../shared/allowed-domains';
import type { AppSettings, S3BackupItem } from '../../shared/types';
import { api } from '../api';
import { useToast } from './Toast';

interface PanelProps {
  settings: AppSettings | null;
  onUpdated?: () => void;
}

export function AllowedDomainsPanel({ settings, onUpdated }: PanelProps) {
  const { notify } = useToast();
  const currentHost = typeof window !== 'undefined' ? window.location.hostname.trim().toLowerCase() : '';
  const [enabled, setEnabled] = useState(false);
  const [domainsText, setDomainsText] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setEnabled(Boolean(settings.domain_lock_enabled));
    const list = Array.isArray(settings.allowed_domains) ? settings.allowed_domains : [];
    setDomainsText(list.length > 0 ? list.join('\n') : currentHost);
  }, [settings, currentHost]);

  const handleSave = async () => {
    const rawTokens = domainsText
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const invalid = findInvalidDomainTokens(rawTokens);
    if (invalid.length > 0) {
      notify(`Tên miền không hợp lệ: ${invalid.slice(0, 3).join(', ')}`, 'error');
      return;
    }
    const cleanDomains = parseAllowedDomains(rawTokens);
    const check = validateDomainLockConfig({
      enabled,
      allowedDomains: cleanDomains,
      currentHost,
    });
    if (!check.ok) {
      notify(check.error || 'Cấu hình khóa tên miền không hợp lệ', 'error');
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateSettings({
        domain_lock_enabled: enabled,
        allowed_domains: cleanDomains,
      });
      setEnabled(Boolean(res.data.domain_lock_enabled));
      setDomainsText(
        res.data.allowed_domains.length > 0 ? res.data.allowed_domains.join('\n') : currentHost,
      );
      notify(
        res.data.domain_lock_enabled
          ? `Đã bật khóa tên miền (${res.data.allowed_domains.length} domain được phép)`
          : 'Đã lưu danh sách tên miền (đang tắt chế độ chặn)',
        'ok',
      );
      onUpdated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu cấu hình tên miền thất bại', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="allowed-domains-heading">
      <div className="panel-header">
        <div>
          <h2 id="allowed-domains-heading" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Globe size={16} aria-hidden="true" />
            <span>Khóa tên miền truy cập (Allowed Domains)</span>
          </h2>
          <p className="panel-subtitle">
            Chỉ cho phép truy cập ứng dụng qua danh sách tên miền đã cấu hình; mọi domain khác (ví dụ{' '}
            <code>*.workers.dev</code>) sẽ nhận mã 403.
          </p>
        </div>
        <span className={`badge ${enabled ? 'badge-success' : 'badge-neutral'}`}>
          {enabled ? 'Đang bật chặn' : 'Đang tắt'}
        </span>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>
            <strong>Bật chặn truy cập từ tên miền ngoài danh sách</strong>
          </span>
        </label>

        <div className="field">
          <label htmlFor="allowed-domains-textarea">
            Danh sách tên miền được phép (mỗi dòng 1 domain, hỗ trợ wildcard <code>*.example.com</code>)
          </label>
          <textarea
            id="allowed-domains-textarea"
            className="input mono"
            rows={3}
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
            placeholder={currentHost || 'pay.example.com'}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
            <span className="field-hint">
              Domain đang mở: <strong className="mono">{currentHost || 'không xác định'}</strong> (hệ thống tự chặn lưu nếu thiếu domain hiện tại để tránh tự khóa).
            </span>
            {currentHost && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const existing = parseAllowedDomains(domainsText);
                  if (!existing.includes(currentHost)) {
                    setDomainsText([...existing, currentHost].join('\n'));
                  }
                }}
              >
                + Thêm domain hiện tại
              </button>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <Save size={14} aria-hidden="true" />
            <span>{saving ? 'Đang lưu...' : 'Lưu khóa tên miền'}</span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function BackupAndS3Panel({ settings, onUpdated }: PanelProps) {
  const { notify } = useToast();
  const [endpoint, setEndpoint] = useState('');
  const [region, setRegion] = useState('auto');
  const [bucket, setBucket] = useState('');
  const [prefix, setPrefix] = useState('');
  const [accessKey, setAccessKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [password, setPassword] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [savingS3, setSavingS3] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [s3Items, setS3Items] = useState<S3BackupItem[]>([]);

  useEffect(() => {
    if (!settings) return;
    setEndpoint(settings.backup_s3_endpoint || '');
    setRegion(settings.backup_s3_region || 'auto');
    setBucket(settings.backup_s3_bucket || '');
    setPrefix(settings.backup_s3_prefix || '');
    setAccessKey(settings.backup_s3_access_key || '');
    setSecretKey(settings.backup_s3_secret_key || '');
  }, [settings]);

  const handleDownloadJson = async () => {
    try {
      const res = await api.exportBackup(includeSecrets);
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pay-personal-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('Đã tải xuống file sao lưu JSON', 'ok');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xuất sao lưu thất bại', 'error');
    }
  };

  const handleLocalRestore = async (file: File) => {
    if (!window.confirm('Khôi phục dữ liệu sẽ ghi đè dữ liệu hiện tại trong database. Bạn có chắc muốn tiếp tục?')) {
      return;
    }
    setRestoring(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      await api.restoreBackup(parsed, password.trim() || undefined);
      notify('Đã khôi phục dữ liệu thành công từ file JSON!', 'ok');
      onUpdated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Khôi phục từ file thất bại', 'error');
    } finally {
      setRestoring(false);
    }
  };

  const handleSaveS3 = async () => {
    setSavingS3(true);
    try {
      await api.updateSettings({
        backup_s3_endpoint: endpoint.trim(),
        backup_s3_region: region.trim() || 'auto',
        backup_s3_bucket: bucket.trim(),
        backup_s3_prefix: prefix.trim(),
        backup_s3_access_key: accessKey.trim(),
        backup_s3_secret_key: secretKey.trim(),
      });
      notify('Đã lưu cấu hình S3 / Cloudflare R2', 'ok');
      onUpdated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu cấu hình S3 thất bại', 'error');
    } finally {
      setSavingS3(false);
    }
  };

  const handleListS3 = async () => {
    setLoadingList(true);
    try {
      const res = await api.listS3Backups();
      setS3Items(res.data || []);
      notify(`Tìm thấy ${(res.data || []).length} bản sao lưu trên S3/R2`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được danh sách S3/R2', 'error');
    } finally {
      setLoadingList(false);
    }
  };

  const handleUploadS3 = async () => {
    setUploading(true);
    try {
      const res = await api.uploadS3Backup(includeSecrets, password.trim() || undefined);
      notify(
        `Đã tải lên ${res.data.key}${res.data.encrypted ? ' (đã mã hóa AES-256-GCM)' : ''}`,
        'ok',
      );
      await handleListS3();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Tải sao lưu lên S3/R2 thất bại', 'error');
    } finally {
      setUploading(false);
    }
  };

  const handleRestoreS3 = async (key: string) => {
    if (!window.confirm(`Khôi phục toàn bộ dữ liệu từ bản sao lưu "${key}"? Dữ liệu hiện tại sẽ bị ghi đè.`)) {
      return;
    }
    setRestoring(true);
    try {
      await api.restoreS3Backup(key, password.trim() || undefined);
      notify('Đã khôi phục dữ liệu từ S3/R2 thành công!', 'ok');
      onUpdated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Khôi phục từ S3/R2 thất bại', 'error');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="backup-s3-heading">
      <div className="panel-header">
        <div>
          <h2 id="backup-s3-heading" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <CloudUpload size={16} aria-hidden="true" />
            <span>Sao lưu &amp; Khôi phục (JSON / S3 / R2 có mã hóa)</span>
          </h2>
          <p className="panel-subtitle">
            Xuất hoặc khôi phục toàn bộ cơ sở dữ liệu ra file JSON cục bộ hoặc lưu trữ trực tiếp lên S3 / Cloudflare R2 (hỗ trợ mã hóa AES-256-GCM).
          </p>
        </div>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <button type="button" className="btn btn-primary" onClick={() => void handleDownloadJson()}>
            <Download size={14} aria-hidden="true" />
            <span>Tải file sao lưu JSON</span>
          </button>
          <label className="btn" style={{ cursor: 'pointer' }}>
            <Upload size={14} aria-hidden="true" />
            <span>{restoring ? 'Đang khôi phục...' : 'Khôi phục từ file JSON'}</span>
            <input
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              disabled={restoring}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleLocalRestore(file);
                e.target.value = '';
              }}
            />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
            />
            <span>Bao gồm khóa bí mật khi xuất</span>
          </label>
        </div>

        <div className="field">
          <label htmlFor="backup-enc-pass" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Lock size={13} aria-hidden="true" />
            <span>Mật khẩu mã hóa / giải mã bản sao lưu (tùy chọn, AES-256-GCM)</span>
          </label>
          <input
            id="backup-enc-pass"
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Để trống nếu lưu JSON thường; nhập mật khẩu để mã hóa hoặc giải mã file .enc.json"
          />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          <div className="field">
            <label>S3 / R2 Endpoint</label>
            <input
              className="input mono"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://<account>.r2.cloudflarestorage.com"
            />
          </div>
          <div className="field">
            <label>Region</label>
            <input className="input mono" value={region} onChange={(e) => setRegion(e.target.value)} placeholder="auto" />
          </div>
          <div className="field">
            <label>Bucket</label>
            <input className="input mono" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="my-backups" />
          </div>
          <div className="field">
            <label>Thư mục Prefix (tùy chọn)</label>
            <input className="input mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="pay-personal/" />
          </div>
          <div className="field">
            <label>Access Key ID</label>
            <input className="input mono" value={accessKey} onChange={(e) => setAccessKey(e.target.value)} />
          </div>
          <div className="field">
            <label>Secret Access Key</label>
            <input
              type="password"
              className="input mono"
              value={secretKey}
              onChange={(e) => setSecretKey(e.target.value)}
              placeholder={settings?.backup_s3_has_secret ? 'Đã lưu (nhập mới để thay đổi)' : ''}
            />
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn" disabled={savingS3} onClick={() => void handleSaveS3()}>
            <Save size={14} aria-hidden="true" />
            <span>{savingS3 ? 'Đang lưu...' : 'Lưu cấu hình S3/R2'}</span>
          </button>
          <button type="button" className="btn btn-primary" disabled={uploading} onClick={() => void handleUploadS3()}>
            <CloudUpload size={14} aria-hidden="true" />
            <span>{uploading ? 'Đang tải lên...' : 'Sao lưu lên S3/R2 ngay'}</span>
          </button>
          <button type="button" className="btn" disabled={loadingList} onClick={() => void handleListS3()}>
            <RefreshCw size={14} aria-hidden="true" />
            <span>{loadingList ? 'Đang tải...' : 'Xem danh sách S3/R2'}</span>
          </button>
        </div>

        {s3Items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Tên bản sao lưu</th>
                  <th>Kích thước</th>
                  <th>Thời gian</th>
                  <th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {s3Items.map((item) => (
                  <tr key={item.key}>
                    <td className="mono">{item.key}</td>
                    <td>{(item.size / 1024).toFixed(1)} KB</td>
                    <td>{item.lastModified ? new Date(item.lastModified).toLocaleString('vi-VN') : '—'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={restoring}
                        onClick={() => void handleRestoreS3(item.key)}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        <span>Khôi phục</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="field-hint" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldAlert size={13} aria-hidden="true" />
          <span>Khi khôi phục bản sao lưu, hệ thống tự giữ nguyên trạng thái khóa tên miền hiện tại để tránh tự khóa truy cập.</span>
        </div>
      </div>
    </section>
  );
}
