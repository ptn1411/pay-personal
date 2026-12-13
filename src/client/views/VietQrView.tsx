import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Download,
  Image as ImageIcon,
  Monitor,
  Palette,
  QrCode,
  Save,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { findBank, VIETQR_BANKS } from '../../shared/banks';
import {
  alignmentPatternCenters,
  buildDefaultHalftoneArtGrid,
  CANONICAL_HALFTONE_GRID_W,
  clampDarkRgb,
  ditherRgbaToHalftone,
  extractPhotoRgbGrid,
  getBankBrandRgb,
  isProtectedQrModule,
  packDarkBits,
  packRgbGrid,
  parseHexRgb,
  type RgbColor,
  unpackDarkBits,
  unpackRgbGrid,
} from '../../shared/halftone';
import type {
  HalftoneColorMode,
  HalftoneDitherMethod,
  HalftonePreset,
  QrStudioTemplate,
} from '../../shared/types';
import { buildVietQRImageUrl, formatVND, generateVietQRPayload } from '../../shared/vietqr';
import { AccountLoadNotice, type ReceivingAccounts } from '../receiving-accounts';
import { api } from '../api';
import { CopyButton, CopyChip, useToast } from '../components/Toast';
import type { SettingsSection } from './SettingsView';

const QUICK_AMOUNTS: ReadonlyArray<{ label: string; value: number }> = [
  { label: 'Khách tự nhập', value: 0 },
  { label: '20k', value: 20_000 },
  { label: '50k', value: 50_000 },
  { label: '100k', value: 100_000 },
  { label: '200k', value: 200_000 },
  { label: '500k', value: 500_000 },
  { label: '1 triệu', value: 1_000_000 },
];

const STUDIO_TEMPLATES: ReadonlyArray<{
  id: QrStudioTemplate;
  name: string;
  desc: string;
}> = [
  { id: 'sepay', name: 'Thẻ SePay', desc: 'Khung ngân hàng chuẩn gửi khách' },
  { id: 'standee', name: 'Standee Quầy', desc: 'Poster thu ngân rõ nét' },
  { id: 'compact', name: 'Nhỏ gọn', desc: 'Gọn nhẹ nhúng app & web' },
  { id: 'qronly', name: 'Chỉ mã QR', desc: 'Tối giản nền trắng sắc nét' },
  { id: 'halftone', name: 'Halftone Art', desc: 'Nhúng ảnh nghệ thuật chấm hạt' },
];

export function VietQrView({
  receivingAccounts,
  appTitle = 'Pay Personal',
  refreshTrigger = 0,
  onNavigate,
  onOpenSettings,
}: {
  receivingAccounts: ReceivingAccounts;
  appTitle?: string;
  refreshTrigger?: number;
  onNavigate?: (tab: string) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
}) {
  const { accounts, error: accountError } = receivingAccounts;
  const [selectedBankCode, setSelectedBankCode] = useState('TPB');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountHolder, setAccountHolder] = useState('');
  const [activePrefix, setActivePrefix] = useState('DH');
  const [amount, setAmount] = useState<number>(100_000);
  const [orderCode, setOrderCode] = useState('DH1024');
  const [studioTemplate, setStudioTemplate] = useState<QrStudioTemplate>('sepay');
  const [badgeMode, setBadgeMode] = useState<'vietqr' | 'bank' | 'none' | 'custom'>('vietqr');
  const [customBadge, setCustomBadge] = useState('PAY');

  // Halftone builder state
  const [savedPresets, setSavedPresets] = useState<HalftonePreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string>('');
  const [dither, setDither] = useState<HalftoneDitherMethod>('floyd');
  const [contrast, setContrast] = useState<number>(1.25);
  const [brightness, setBrightness] = useState<number>(0);
  const [colorMode, setColorMode] = useState<HalftoneColorMode>('custom');
  const [fgColor, setFgColor] = useState<string>('#0f172a');
  const [bgColor, setBgColor] = useState<string>('#ffffff');
  const [uploadedRgba, setUploadedRgba] = useState<Uint8ClampedArray | null>(null);
  const [presetName, setPresetName] = useState<string>('');
  const [savingPreset, setSavingPreset] = useState(false);

  const [qrImage, setQrImage] = useState({ payload: '', url: '' });
  const [serverImgBust, setServerImgBust] = useState(0);
  const [loadedImage, setLoadedImage] = useState('');
  const [failedImage, setFailedImage] = useState('');
  const [busyAction, setBusyAction] = useState<'download' | 'copy' | 'share' | null>(null);
  const [copiedImg, setCopiedImg] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const { notify } = useToast();

  const canWebShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  useEffect(() => {
    if (!accounts) return;
    if (accounts.length === 0) {
      setAccountNumber('');
      setAccountHolder('');
    } else if (!accountNumber || !accounts.some((a) => a.bank_code === selectedBankCode && a.account_number === accountNumber)) {
      const def = accounts.find((a) => a.is_default) || accounts[0];
      setSelectedBankCode(def.bank_code);
      setAccountNumber(def.account_number);
      setAccountHolder(def.account_holder);
      setActivePrefix(def.default_prefix || 'DH');
      setOrderCode(`${def.default_prefix || 'DH'}${Math.floor(1000 + Math.random() * 9000)}`);
    }
  }, [accounts, accountNumber, selectedBankCode]);

  useEffect(() => {
    let active = true;
    api.getSettings().then((setRes) => {
      if (!active) return;
      if (setRes?.data?.halftone_presets) {
        setSavedPresets(setRes.data.halftone_presets);
      }
    }).catch(() => { /* Local defaults are available before shop settings load. */ });
    return () => { active = false; };
  }, [refreshTrigger]);

  const activeBank = useMemo(
    () => findBank(selectedBankCode) || VIETQR_BANKS[0],
    [selectedBankCode],
  );

  const resolvedBadgeParam = useMemo(() => {
    if (badgeMode === 'none') return 'none';
    if (badgeMode === 'bank') return activeBank.code;
    if (badgeMode === 'custom') return customBadge.trim().slice(0, 10) || 'VIETQR';
    return 'VIETQR';
  }, [badgeMode, activeBank.code, customBadge]);

  const emvPayload = useMemo(() => {
    if (!accountNumber.trim()) return '';
    try {
      return generateVietQRPayload({
        bin: activeBank.bin,
        accountNumber: accountNumber.trim(),
        amount: amount > 0 ? amount : undefined,
        addInfo: orderCode.trim() || undefined,
      });
    } catch {
      return '';
    }
  }, [activeBank, accountNumber, amount, orderCode]);

  const qrPreviewDataUrl = qrImage.payload === emvPayload ? qrImage.url : '';

  useEffect(() => {
    if (!emvPayload) return;
    let cancelled = false;
    void QRCode.toDataURL(emvPayload, {
      margin: 1,
      width: 240,
      color: { dark: '#0b1426', light: '#ffffff' },
    }).then((url) => {
      if (!cancelled) setQrImage({ payload: emvPayload, url });
    }).catch(() => { if (!cancelled) setQrImage({ payload: emvPayload, url: '' }); });
    return () => {
      cancelled = true;
    };
  }, [emvPayload]);

  // Compute live local Halftone draft (either from uploaded photo or selected saved preset)
  const localHalftoneResult = useMemo(() => {
    const preset = savedPresets.find((p) => p.preset_id === selectedPresetId) || null;
    if (uploadedRgba) {
      const darkGrid = ditherRgbaToHalftone(uploadedRgba, CANONICAL_HALFTONE_GRID_W, {
        dither,
        contrast,
        brightness,
      });
      const rgbGrid = colorMode === 'photo' ? extractPhotoRgbGrid(uploadedRgba, CANONICAL_HALFTONE_GRID_W) : undefined;
      return { gridW: CANONICAL_HALFTONE_GRID_W, darkGrid, rgbGrid, preset };
    }
    if (preset) {
      return {
        gridW: preset.grid_w,
        darkGrid: unpackDarkBits(preset.bits_pack, preset.grid_w * preset.grid_w),
        rgbGrid: colorMode === 'photo' ? unpackRgbGrid(preset.rgb_pack, preset.grid_w * preset.grid_w) : undefined,
        preset,
      };
    }
    return {
      gridW: CANONICAL_HALFTONE_GRID_W,
      darkGrid: buildDefaultHalftoneArtGrid(CANONICAL_HALFTONE_GRID_W, { dither, contrast, brightness }),
      rgbGrid: undefined,
      preset: null,
    };
  }, [uploadedRgba, selectedPresetId, savedPresets, dither, contrast, brightness, colorMode]);

  // Render crisp client Halftone QR dataURL whenever Halftone template + custom photo is active
  const halftonePreviewUrl = useMemo(() => {
    if (studioTemplate !== 'halftone' || !emvPayload) {
      return '';
    }
    try {
      const qr = QRCode.create(emvPayload, { errorCorrectionLevel: 'H' });
      const n = qr.modules.size;
      const modData = qr.modules.data;
      const sub = 3;
      const subW = n * sub;
      const subPx = 4;
      const modPx = sub * subPx;
      const quiet = 3 * modPx;
      const canvasSize = n * modPx + quiet * 2;
      const canvas = document.createElement('canvas');
      canvas.width = canvasSize;
      canvas.height = canvasSize;
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';

      const bgRgb = parseHexRgb(bgColor) ?? ([255, 255, 255] as RgbColor);
      const fgBase = clampDarkRgb(
        colorMode === 'bank' ? getBankBrandRgb(activeBank.code) : parseHexRgb(fgColor) ?? [15, 23, 42],
      );
      ctx.fillStyle = `rgb(${bgRgb[0]},${bgRgb[1]},${bgRgb[2]})`;
      ctx.fillRect(0, 0, canvasSize, canvasSize);

      const centers = alignmentPatternCenters(Math.floor(Math.max(0, n - 17) / 4));
      const { gridW, darkGrid, rgbGrid } = localHalftoneResult;

      for (let my = 0; my < n; my++) {
        for (let mx = 0; mx < n; mx++) {
          const qrDark = Boolean(modData[my * n + mx]);
          const prot = isProtectedQrModule(mx, my, n, centers);
          for (let sy = 0; sy < sub; sy++) {
            const gy = my * sub + sy;
            const srcY = gridW === subW ? gy : Math.min(gridW - 1, Math.floor((gy * gridW) / subW));
            for (let sx = 0; sx < sub; sx++) {
              const gx = mx * sub + sx;
              const srcX = gridW === subW ? gx : Math.min(gridW - 1, Math.floor((gx * gridW) / subW));
              const srcIdx = srcY * gridW + srcX;
              const isDark = prot || (sx === 1 && sy === 1) ? qrDark : Boolean(darkGrid[srcIdx]);
              if (isDark) {
                const rgb = prot ? fgBase : rgbGrid?.[srcIdx] ?? fgBase;
                ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
                ctx.fillRect(quiet + mx * modPx + sx * subPx, quiet + my * modPx + sy * subPx, subPx, subPx);
              }
            }
          }
        }
      }
      return canvas.toDataURL('image/png');
    } catch {
      return '';
    }
  }, [studioTemplate, emvPayload, localHalftoneResult, fgColor, bgColor, colorMode, activeBank.code]);

  const studioImgUrl = useMemo(() => {
    if (!accountNumber.trim()) return '';
    const qs = new URLSearchParams();
    qs.set('bank', activeBank.code);
    qs.set('acc', accountNumber.trim());
    if (amount > 0) qs.set('amount', String(Math.round(amount)));
    if (orderCode.trim()) qs.set('des', orderCode.trim());
    qs.set('template', studioTemplate);
    qs.set('badge', resolvedBadgeParam);
    if (studioTemplate === 'halftone') {
      qs.set('dither', dither);
      qs.set('contrast', contrast.toFixed(2));
      qs.set('brightness', brightness.toFixed(2));
      qs.set('colormode', colorMode);
      qs.set('fg', fgColor.replace('#', ''));
      qs.set('bg', bgColor.replace('#', ''));
      if (selectedPresetId) qs.set('preset', selectedPresetId);
    }
    return `/img?${qs.toString()}`;
  }, [
    accountNumber,
    activeBank.code,
    amount,
    orderCode,
    studioTemplate,
    resolvedBadgeParam,
    dither,
    contrast,
    brightness,
    colorMode,
    fgColor,
    bgColor,
    selectedPresetId,
  ]);

  const fullStudioImgUrl = useMemo(
    () => (studioImgUrl ? `${window.location.origin}${studioImgUrl}` : ''),
    [studioImgUrl],
  );

  const vietQrImgUrl = useMemo(() => {
    if (!accountNumber.trim()) return '';
    return buildVietQRImageUrl({
      bankCode: activeBank.code,
      accountNumber: accountNumber.trim(),
      accountHolder: accountHolder.trim(),
      amount: amount > 0 ? amount : undefined,
      addInfo: orderCode.trim(),
    });
  }, [activeBank, accountNumber, accountHolder, amount, orderCode]);

  const imageUrl = studioImgUrl + (serverImgBust ? `&_v=${serverImgBust}` : '');
  const serverImgError = failedImage === imageUrl;

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = Math.floor((img.naturalWidth - side) / 2);
        const sy = Math.floor((img.naturalHeight - side) / 2);
        const c = document.createElement('canvas');
        c.width = CANONICAL_HALFTONE_GRID_W;
        c.height = CANONICAL_HALFTONE_GRID_W;
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, c.width, c.height);
        const imageData = ctx.getImageData(0, 0, c.width, c.height);
        setUploadedRgba(imageData.data);
        setSelectedPresetId('');
        if (!presetName) {
          setPresetName(file.name.replace(/\.[^.]+$/, '').slice(0, 32));
        }
        notify('Đã chuyển ảnh thành lưới chấm Halftone QR 135x135');
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  };

  const handleSavePreset = async () => {
    if (!localHalftoneResult.darkGrid.length) return;
    setSavingPreset(true);
    try {
      const cleanName = presetName.trim() || `Art ${savedPresets.length + 1}`;
      const idBase = cleanName
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 24);
      const presetId = `${idBase || 'art'}-${Date.now().toString(36).slice(-4)}`;
      const preset: HalftonePreset = {
        preset_id: presetId,
        name: cleanName,
        grid_w: localHalftoneResult.gridW,
        dither,
        contrast,
        brightness,
        color_mode: colorMode,
        fg: fgColor,
        bg: bgColor,
        bits_pack: packDarkBits(localHalftoneResult.darkGrid),
        ...(localHalftoneResult.rgbGrid ? { rgb_pack: packRgbGrid(localHalftoneResult.rgbGrid) } : {}),
        created_at: new Date().toISOString(),
      };
      const res = await api.saveHalftonePreset(preset);
      setSavedPresets(res.presets);
      setSelectedPresetId(preset.preset_id);
      setUploadedRgba(null);
      setServerImgBust((n) => n + 1);
      notify(`Đã lưu mẫu Halftone "${cleanName}" lên Server`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể lưu Halftone Preset', 'error');
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (id: string) => {
    try {
      const res = await api.deleteHalftonePreset(id);
      setSavedPresets(res.presets);
      if (selectedPresetId === id) setSelectedPresetId('');
      notify('Đã xoá mẫu Halftone');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xoá preset', 'error');
    }
  };

  const fetchActivePngBlob = async (): Promise<Blob> => {
    // If editing an unsaved local photo halftone, export the live Halftone canvas
    if (studioTemplate === 'halftone' && uploadedRgba && halftonePreviewUrl) {
      const res = await fetch(halftonePreviewUrl);
      return await res.blob();
    }
    if (studioImgUrl) {
      const res = await fetch(imageUrl, {
        credentials: 'same-origin',
      });
      if (res.ok) return await res.blob();
    }
    if (!qrPreviewDataUrl) throw new Error('Chưa có mã QR để xuất ảnh');
    const res = await fetch(qrPreviewDataUrl);
    return await res.blob();
  };

  const handleDownloadPng = async () => {
    if (!emvPayload) return;
    setBusyAction('download');
    try {
      const blob = await fetchActivePngBlob();
      const pngUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = pngUrl;
      a.download = `vietqr-${studioTemplate}-${activeBank.code.toLowerCase()}-${(orderCode || accountNumber).trim().toLowerCase()}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(pngUrl);
      notify('Đã tải ảnh PNG mã QR về máy');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tải ảnh mã QR', 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyPng = async () => {
    if (!emvPayload) return;
    setBusyAction('copy');
    try {
      const blob = await fetchActivePngBlob();
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        setCopiedImg(true);
        window.setTimeout(() => setCopiedImg(false), 1800);
        notify('Đã sao chép ảnh QR — bạn có thể dán thẳng vào Zalo, Messenger, Telegram');
      } else {
        await handleDownloadPng();
      }
    } catch {
      notify('Trình duyệt này chưa hỗ trợ chép ảnh trực tiếp, hãy bấm Tải ảnh mã QR', 'info');
    } finally {
      setBusyAction(null);
    }
  };

  const handleShareZalo = async () => {
    if (!emvPayload) return;
    setBusyAction('share');
    try {
      const blob = await fetchActivePngBlob();
      const text = `${activeBank.shortName} - STK ${accountNumber.trim()}${amount > 0 ? ` - ${formatVND(amount)}` : ''}${orderCode.trim() ? ` - Nội dung: ${orderCode.trim()}` : ''}`;
      if (canWebShare) {
        const file = new File([blob], `vietqr-${activeBank.code.toLowerCase()}.png`, { type: 'image/png' });
        await navigator.share({
          title: `Mã QR thanh toán ${activeBank.shortName}`,
          text,
          files: navigator.canShare?.({ files: [file] }) ? [file] : undefined,
        });
      } else if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        notify('Đã chép ảnh QR — đang mở Zalo để bạn dán (Ctrl+V) gửi khách');
        window.open('https://chat.zalo.me/', '_blank', 'noopener,noreferrer');
      } else {
        await handleDownloadPng();
      }
    } catch {
      // cancelled share
    } finally {
      setBusyAction(null);
    }
  };

  const showLiveCanvasHalftone = studioTemplate === 'halftone' && Boolean(uploadedRgba) && Boolean(halftonePreviewUrl);

  const previewReady = showLiveCanvasHalftone || (serverImgError ? !!qrPreviewDataUrl : loadedImage === imageUrl);

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Tạo mã QR nhận tiền</h1>
          <p>
            Chọn mẫu thẻ, nhập số tiền và nội dung chuyển khoản để tạo mã QR gửi khách.
          </p>
        </div>
        {onNavigate && (
          <div className="header-actions">
            <button type="button" className="btn" onClick={() => onNavigate('qrdisplay')}>
              <Monitor size={15} aria-hidden="true" />
              <span>Mở Màn hình QR tại quầy</span>
            </button>
          </div>
        )}
      </header>

      <div className="vietqr-layout">
        {/* Left: Generator & Studio Controls */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Thông tin nhận chuyển khoản</h2>
                <p className="panel-sub">Chọn tài khoản sẽ nhận tiền khi khách quét mã.</p>
              </div>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 15 }}>
              {!accounts ? <AccountLoadNotice error={accountError} /> : accounts.length > 0 ? (
                <div className="field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="field-label">Chọn tài khoản nhận tiền đã lưu</span>
                    {onOpenSettings && (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => onOpenSettings('accounts')}
                      >
                        <Settings size={12} aria-hidden="true" />
                        <span>Quản lý tài khoản →</span>
                      </button>
                    )}
                  </div>
                  <div className="chip-group">
                    {accounts.map((acc) => {
                      const isCurrent =
                        acc.bank_code === selectedBankCode && acc.account_number === accountNumber;
                      return (
                        <button
                          key={acc.id}
                          type="button"
                          className={`filter-chip${isCurrent ? ' is-active' : ''}`}
                          onClick={() => {
                            const pfx = acc.default_prefix || 'DH';
                            setSelectedBankCode(acc.bank_code);
                            setAccountNumber(acc.account_number);
                            setAccountHolder(acc.account_holder);
                            setActivePrefix(pfx);
                            setOrderCode(`${pfx}${Math.floor(1000 + Math.random() * 9000)}`);
                          }}
                        >
                          <span>
                            {acc.bank_name} · <span className="mono">{acc.account_number}</span>
                            {acc.is_default ? ' ★' : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                    Chưa có tài khoản nhận cố định trong Cài đặt.
                  </span>
                  {onOpenSettings && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => onOpenSettings('accounts')}
                    >
                      <Settings size={13} aria-hidden="true" />
                      <span>Cấu hình tài khoản →</span>
                    </button>
                  )}
                </div>
              )}

              <div className="form-grid">
                <div className="field">
                  <span className="field-label">Nội dung chuyển khoản / Mã đơn</span>
                  <div className="copy-row">
                    <input
                      className="input mono"
                      value={orderCode}
                      onChange={(e) => setOrderCode(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn"
                      title="Đổi mã đơn ngẫu nhiên mới"
                      onClick={() =>
                        setOrderCode(`${activePrefix}${Math.floor(10000 + Math.random() * 90000)}`)
                      }
                    >
                      <Sparkles size={14} aria-hidden="true" />
                      <span>Mã mới</span>
                    </button>
                  </div>
                </div>

                <div className="field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span className="field-label">Số tiền cần thu (VND)</span>
                    <strong className="amount-credit" style={{ fontSize: '13px' }}>
                      {amount > 0 ? formatVND(amount) : 'Khách tự nhập'}
                    </strong>
                  </div>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Số tiền cần thu"
                    placeholder="0"
                    className="input mono"
                    value={amount ? amount.toLocaleString('vi-VN') : ''}
                    onChange={(e) => setAmount(Number(e.target.value.replace(/\D/g, '').slice(0, 11)))}
                  />
                </div>
              </div>

              <div className="chip-group" role="group" aria-label="Chọn nhanh số tiền">
                {QUICK_AMOUNTS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={`filter-chip${amount === item.value ? ' is-active' : ''}`}
                    onClick={() => setAmount(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </section>

          {/* Studio Appearance & Halftone Art QR Builder */}
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2><Palette size={16} aria-hidden="true" style={{ verticalAlign: 'middle', marginRight: 6 }} />Giao diện thẻ QR &amp; Nghệ thuật Halftone</h2>
                <p className="panel-sub">Đổi mẫu thẻ PNG sinh ra từ `/img`, huy hiệu tâm QR hoặc nhúng ảnh logo thành QR Halftone.</p>
              </div>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="field">
                <span className="field-label">Mẫu bố cục PNG</span>
                <div className="qr-studio-tpl-grid">
                  {STUDIO_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`qr-studio-tpl-btn${studioTemplate === tpl.id ? ' is-active' : ''}`}
                      onClick={() => setStudioTemplate(tpl.id)}
                    >
                      <strong>{tpl.name}</strong>
                      <span>{tpl.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <span className="field-label">Huy hiệu ở tâm mã QR</span>
                <div className="chip-group">
                  {(
                    [
                      ['vietqr', 'VIETQR (Mặc định)'],
                      ['bank', `Mã ${activeBank.code}`],
                      ['none', 'Ẩn huy hiệu'],
                      ['custom', 'Chữ tuỳ chọn'],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      className={`filter-chip${badgeMode === val ? ' is-active' : ''}`}
                      onClick={() => setBadgeMode(val)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                {badgeMode === 'custom' && (
                  <input
                    className="input mono"
                    style={{ marginTop: 8, maxWidth: 200 }}
                    maxLength={10}
                    placeholder="VD: PAY24"
                    value={customBadge}
                    onChange={(e) => setCustomBadge(e.target.value.toUpperCase())}
                  />
                )}
              </div>

              {studioTemplate === 'halftone' && (
                <div className="halftone-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 13.5 }}>Xưởng tạo Halftone QR (3×3 sub-pixel chuẩn ECC Level H)</strong>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        hidden
                        onChange={handlePhotoUpload}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <ImageIcon size={14} aria-hidden="true" />
                        <span>{uploadedRgba ? 'Đổi ảnh khác' : 'Tải ảnh / Logo lên'}</span>
                      </button>
                      {uploadedRgba && (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => setUploadedRgba(null)}
                        >
                          Dùng hoạ tiết mặc định
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="form-grid" style={{ marginTop: 10 }}>
                    <label className="field">
                      <span className="field-label">Thuật toán chấm hạt (Dither)</span>
                      <select
                        className="select"
                        value={dither}
                        onChange={(e) => {
                          setDither(e.target.value as HalftoneDitherMethod);
                          setSelectedPresetId('');
                        }}
                      >
                        <option value="floyd">Floyd-Steinberg (Mịn tự nhiên)</option>
                        <option value="atkinson">Atkinson (Tương phản cổ điển)</option>
                        <option value="bayer">Bayer 4×4 (Lưới retro)</option>
                        <option value="threshold">Threshold (Đen trắng gắt)</option>
                      </select>
                    </label>

                    <label className="field">
                      <span className="field-label">Chế độ màu QR</span>
                      <select
                        className="select"
                        value={colorMode}
                        onChange={(e) => setColorMode(e.target.value as HalftoneColorMode)}
                      >
                        <option value="custom">Màu tự chọn (An toàn Y ≤ 120)</option>
                        <option value="bank">Theo màu thương hiệu {activeBank.shortName}</option>
                        <option value="photo">Theo màu ảnh gốc (tối an toàn)</option>
                      </select>
                    </label>
                  </div>

                  <div className="form-grid" style={{ marginTop: 10 }}>
                    <label className="field">
                      <span className="field-label">Tương phản ({contrast.toFixed(2)})</span>
                      <input
                        type="range"
                        min={0.5}
                        max={2.4}
                        step={0.05}
                        value={contrast}
                        onChange={(e) => setContrast(Number(e.target.value))}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Độ sáng ({brightness > 0 ? `+${brightness.toFixed(2)}` : brightness.toFixed(2)})</span>
                      <input
                        type="range"
                        min={-0.4}
                        max={0.4}
                        step={0.05}
                        value={brightness}
                        onChange={(e) => setBrightness(Number(e.target.value))}
                      />
                    </label>
                  </div>

                  {colorMode === 'custom' && (
                    <div className="form-grid" style={{ marginTop: 10 }}>
                      <label className="field">
                        <span className="field-label">Màu mực QR</span>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input type="color" value={fgColor} onChange={(e) => setFgColor(e.target.value)} />
                          <input className="input mono" value={fgColor} onChange={(e) => setFgColor(e.target.value)} />
                        </div>
                      </label>
                      <label className="field">
                        <span className="field-label">Màu nền QR</span>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input type="color" value={bgColor} onChange={(e) => setBgColor(e.target.value)} />
                          <input className="input mono" value={bgColor} onChange={(e) => setBgColor(e.target.value)} />
                        </div>
                      </label>
                    </div>
                  )}

                  <div className="copy-row" style={{ marginTop: 12 }}>
                    <input
                      className="input"
                      placeholder="Tên mẫu để lưu lên server (VD: Logo Quán Cà Phê)"
                      value={presetName}
                      onChange={(e) => setPresetName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={savingPreset}
                      onClick={() => void handleSavePreset()}
                    >
                      <Save size={14} aria-hidden="true" />
                      <span>{savingPreset ? 'Đang lưu...' : 'Lưu Preset lên Server'}</span>
                    </button>
                  </div>

                  {savedPresets.length > 0 && (
                    <div style={{ marginTop: 10 }}>
                      <div className="field-label" style={{ marginBottom: 6 }}>
                        Mẫu Halftone đã lưu trên Server ({savedPresets.length}/20)
                      </div>
                      <div className="chip-group">
                        {savedPresets.map((p) => (
                          <div key={p.preset_id} className="preset-chip-wrap">
                            <button
                              type="button"
                              className={`filter-chip${selectedPresetId === p.preset_id && !uploadedRgba ? ' is-active' : ''}`}
                              onClick={() => {
                                setUploadedRgba(null);
                                setSelectedPresetId(p.preset_id);
                                setDither(p.dither);
                                setContrast(p.contrast);
                                setBrightness(p.brightness);
                                setColorMode(p.color_mode);
                                setFgColor(p.fg);
                                setBgColor(p.bg);
                              }}
                            >
                              {p.name}
                            </button>
                            <button
                              type="button"
                              className="preset-del-btn"
                              aria-label={`Xoá mẫu ${p.name}`}
                              onClick={() => void handleDeletePreset(p.preset_id)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right: Branded Studio PNG Preview with Copy / Share / Download */}
        <section className="panel studio-preview-sticky">
          <div className="panel-header">
            <div>
              <h2>Thẻ mã QR gửi khách ({STUDIO_TEMPLATES.find((t) => t.id === studioTemplate)?.name})</h2>
              <p className="panel-sub">
                Kiểm tra số tiền và nội dung chuyển khoản trước khi gửi mã cho khách.
              </p>
            </div>
          </div>

          <div
            className="panel-body"
            style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}
          >
            {!accounts ? <AccountLoadNotice error={accountError} /> : accounts.length && !accountNumber ? <AccountLoadNotice error={false} /> : !emvPayload ? (
              <div className="empty-state">
                <div className="empty-state-icon" aria-hidden="true">
                  <QrCode size={20} />
                </div>
                <h3>Chưa có tài khoản nhận tiền</h3>
                <p>
                  Thêm tài khoản ngân hàng trong Cài đặt để tạo và tải ảnh QR.
                </p>
                {onOpenSettings && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onOpenSettings('accounts')}
                  >
                    <Settings size={14} aria-hidden="true" />
                    <span>Cấu hình tài khoản →</span>
                  </button>
                )}
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', width: '100%' }}>
                  <button
                    type="button"
                    className={`btn btn-primary${copiedImg ? ' is-copied-btn' : ''}`}
                    disabled={busyAction !== null || !previewReady}
                    onClick={() => void handleCopyPng()}
                  >
                    {copiedImg ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                    <span>{copiedImg ? 'Đã chép ảnh QR!' : 'Chép ảnh gửi Zalo'}</span>
                  </button>

                  <button
                    type="button"
                    className="btn"
                    disabled={busyAction !== null || !previewReady}
                    onClick={() => void handleDownloadPng()}
                  >
                    <Download size={15} aria-hidden="true" />
                    <span>{busyAction === 'download' ? 'Đang tạo...' : 'Tải ảnh PNG'}</span>
                  </button>

                  <button
                    type="button"
                    className="btn"
                    disabled={busyAction !== null || !previewReady}
                    onClick={() => void handleShareZalo()}
                  >
                    {canWebShare ? <Share2 size={15} aria-hidden="true" /> : <Send size={15} aria-hidden="true" />}
                    <span>{canWebShare ? 'Chia sẻ' : 'Gửi Zalo'}</span>
                  </button>
                </div>

                {showLiveCanvasHalftone ? (
                  <div className="studio-png-frame">
                    <img
                      src={halftonePreviewUrl}
                      alt="Xem trước Halftone Art QR"
                      style={{ maxWidth: 320, width: '100%', height: 'auto', display: 'block', borderRadius: 12 }}
                    />
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 8, textAlign: 'center' }}>
                      Xem trước ảnh tải lên trực tiếp · Bấm <strong>Lưu Preset lên Server</strong> để dùng qua link `/img`
                    </div>
                  </div>
                ) : studioImgUrl && !serverImgError ? (
                  <div className="studio-png-frame">
                    {loadedImage !== imageUrl && <p role="status">Đang tạo ảnh QR…</p>}
                    <img
                      key={imageUrl}
                      src={imageUrl}
                      alt={`Thẻ VietQR ${activeBank.shortName}`}
                      style={{ maxWidth: 340, width: '100%', height: 'auto', display: loadedImage === imageUrl ? 'block' : 'none', borderRadius: 12 }}
                      onLoad={() => setLoadedImage(imageUrl)}
                      onError={() => setFailedImage(imageUrl)}
                    />
                  </div>
                ) : (
                  <div className="vietqr-standee">
                    <div className="vietqr-standee-head">
                      <div className="vietqr-brand-lockup">
                        <span className="vietqr-brand-dot" aria-hidden="true">
                          <ShieldCheck size={15} />
                        </span>
                        <div style={{ textAlign: 'left' }}>
                          <div style={{ fontWeight: 700, fontSize: '14px', lineHeight: 1.2 }}>{appTitle}</div>
                          <div style={{ fontSize: '12px', color: '#94a3b8' }}>Quét mã chuyển khoản 24/7</div>
                        </div>
                      </div>
                      <span className="vietqr-napas-tag">NAPAS 247</span>
                    </div>
                    <div className="vietqr-standee-body">
                      <div className="vietqr-bank-bar">
                        <span>{activeBank.shortName}</span>
                      </div>
                      <div className="vietqr-frame">
                        {qrPreviewDataUrl && (
                          <img src={qrPreviewDataUrl} alt={`Mã VietQR ${activeBank.shortName}`} width={224} height={224} />
                        )}
                      </div>
                      <div className="vietqr-amount-box mono">
                        {amount > 0 ? formatVND(amount) : 'Khách tự nhập số tiền'}
                      </div>
                      <div className="vietqr-standee-meta">
                        <div className="vietqr-meta-row">
                          <span>Số tài khoản</span>
                          <CopyChip value={accountNumber.trim()} label="số tài khoản" className="code-chip-neutral" />
                        </div>
                        {orderCode.trim() && (
                          <div className="vietqr-meta-row">
                            <span>Nội dung CK</span>
                            <CopyChip value={orderCode.trim()} label="nội dung chuyển khoản" />
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <details className="raw-details" style={{ width: '100%' }}>
                  <summary>
                    <span>Dành cho tích hợp Web / Webhook: Link `/img` nội bộ &amp; Chuỗi EMVCo</span>
                  </summary>
                  <div className="raw-details-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div className="field">
                      <span className="field-label">Link ảnh PNG trực tiếp từ Worker (`/img`)</span>
                      <div className="copy-row">
                        <input readOnly className="input mono" value={fullStudioImgUrl} aria-label="Link ảnh Worker /img" />
                        <CopyButton value={fullStudioImgUrl} label="link ảnh /img" text="Chép Link" size="sm" />
                      </div>
                    </div>

                    <div className="field">
                      <span className="field-label">Liên kết ảnh VietQR.io tham khảo</span>
                      <div className="copy-row">
                        <input readOnly className="input mono" value={vietQrImgUrl} aria-label="Link ảnh VietQR.io" />
                        <CopyButton value={vietQrImgUrl} label="liên kết ảnh VietQR" text="Chép Link" size="sm" />
                      </div>
                    </div>

                    <div className="field">
                      <span className="field-label">Chuỗi dữ liệu QR EMVCo gốc</span>
                      <div className="copy-row">
                        <input readOnly className="input mono" value={emvPayload} aria-label="Chuỗi EMVCo QR" />
                        <CopyButton value={emvPayload} label="chuỗi EMVCo QR" text="Chép mã" size="sm" />
                      </div>
                    </div>
                  </div>
                </details>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
