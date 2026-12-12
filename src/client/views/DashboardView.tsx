import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ExternalLink,
  Check,
  ArrowRight,
  ArrowUp,
  ArrowDown,
  Eye,
  EyeOff,
  GripVertical,
  MailCheck,
  Monitor,
  Printer,
  Link2,
  Landmark,
  FileSpreadsheet,
  Bell,
  HelpCircle,
  RotateCcw,
  SlidersHorizontal,
  X,
  Coins,
} from 'lucide-react';
import {
  DASHBOARD_WIDGET_DEFINITIONS,
  DEFAULT_DASHBOARD_LAYOUT,
  moveDashboardWidget,
  normalizeDashboardLayout,
  toggleDashboardWidgetHidden,
  type DashboardLayoutConfig,
  type DashboardWidgetId,
} from '../../shared/dashboard-layout';
import type { AppSettings, BankAccountRecord, DashboardSummary, PreciousOverviewResponse, TransactionRecord } from '../../shared/types';
import { findBank } from '../../shared/banks';
import {
  buildPieBreakdown,
  type ReportChartPeriod,
  type ReportPieMode,
} from '../../shared/report-charts';
import { formatVND } from '../../shared/vietqr';
import { api } from '../api';
import { CopyChip, useToast } from '../components/Toast';

interface DashboardViewProps {
  onNavigate: (tab: string) => void;
  onInspectTransaction: (id: number) => void;
  refreshTrigger?: number;
}

export function StatusBadge({
  status,
  attemptNumber,
  pendingLabel,
}: {
  status: string;
  attemptNumber?: number;
  pendingLabel?: string;
}) {
  switch (status) {
    case 'success':
      return <span className="badge badge-success">Đã báo đơn</span>;
    case 'processed':
    case 'confirmed':
      return <span className="badge badge-success">Đã ghi sổ</span>;
    case 'pending': {
      const label =
        pendingLabel ||
        (attemptNumber === 0
          ? 'Đang gửi...'
          : attemptNumber !== undefined && attemptNumber > 0
            ? 'Đang chờ gửi lại'
            : 'Đang chờ báo đơn');
      return <span className="badge badge-warning">{label}</span>;
    }
    case 'failed':
    case 'dead':
      return <span className="badge badge-danger">Gửi lỗi</span>;
    case 'rejected_spoof':
      return <span className="badge badge-danger">Thư lạ bị chặn</span>;
    case 'partial':
      return <span className="badge badge-warning">Một phần</span>;
    case 'duplicate':
      return <span className="badge badge-info">Trùng lặp</span>;
    case 'forward_confirmation':
      return <span className="badge badge-warning">Duyệt Gmail</span>;
    case 'no_endpoint':
      return (
        <span className="badge badge-neutral" title="Đã lưu vào sổ giao dịch, chưa gắn Web bán hàng đích">
          Đã lưu sổ
        </span>
      );
    case 'skipped':
      return <span className="badge badge-neutral">Bỏ qua</span>;
    case 'paid':
      return <span className="badge badge-success">Đã thanh toán</span>;
    case 'underpaid':
      return <span className="badge badge-warning">Thiếu tiền</span>;
    case 'overpaid':
      return <span className="badge badge-info">Chuyển dư</span>;
    case 'expired':
      return <span className="badge badge-neutral">Hết hạn</span>;
    case 'cancelled':
      return <span className="badge badge-danger">Đã huỷ</span>;
    case 'dry_run':
      return <span className="badge badge-info">Xem trước</span>;
    default:
      return <span className="badge badge-neutral">{status}</span>;
  }
}

export function transactionSourceLabel(source: string, detailed = false) {
  if (source === 'manual') return 'Ghi tay';
  if (source === 'debt') return 'Sổ vay nợ';
  if (source === 'email') return detailed ? 'Email ngân hàng' : 'Email';
  return detailed ? 'Thông báo điện thoại' : 'Điện thoại';
}

export function BankBadge({ code, name }: { code: string; name?: string }) {
  const bank = findBank(code) || findBank(name);
  return (
    <span className="bank-pill">
      {bank?.logo && (
        <img
          src={bank.logo}
          alt=""
          aria-hidden="true"
          onError={(e) => {
            e.currentTarget.style.display = 'none';
          }}
        />
      )}
      <span>{bank?.shortName || name || code || 'Ngân hàng'}</span>
    </span>
  );
}

export function formatShortDateTime(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: iso.slice(0, 10), time: iso.slice(11, 19) };
  return {
    date: d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    time: d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  };
}

function compactVndLabel(val: number): string {
  if (val <= 0) return '0 ₫';
  if (val >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1).replace(/\.0$/, '')} tỷ`;
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, '')} tr`;
  if (val >= 1_000) return `${Math.round(val / 1_000)}k`;
  return `${val} ₫`;
}

export function isTrustedGoogleConfirmUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'mail.google.com' || u.hostname === 'mail-settings.google.com') &&
      u.pathname.startsWith('/mail/vf-')
    );
  } catch {
    return false;
  }
}

function buildFallback7DaySeries(txs: TransactionRecord[]) {
  const map = new Map<string, { date: string; credit: number; debit: number; count: number }>();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400 * 1000 + 7 * 3600 * 1000);
    const key = d.toISOString().slice(0, 10);
    map.set(key, { date: key, credit: 0, debit: 0, count: 0 });
  }
  for (const tx of txs) {
    const key = tx.transaction_date.slice(0, 10);
    const bucket = map.get(key);
    if (bucket) {
      if (tx.transaction_type === 'debit') bucket.debit += tx.amount;
      else bucket.credit += tx.amount;
      bucket.count += 1;
    }
  }
  return Array.from(map.values());
}

function vnIsoDateOffset(daysOffset: number): string {
  return new Date(Date.now() + daysOffset * 86400 * 1000 + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

export function DashboardView({
  onNavigate,
  onInspectTransaction,
  refreshTrigger = 0,
}: DashboardViewProps) {
  const [data, setData] = useState<DashboardSummary | null>(null);
  const [accounts, setAccounts] = useState<BankAccountRecord[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [precious, setPrecious] = useState<PreciousOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [hideGuide, setHideGuide] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('pp_hide_onboarding') === '1';
    } catch {
      return false;
    }
  });
  const [showGuideWhenConfigured, setShowGuideWhenConfigured] = useState(false);
  const [dashboardLayout, setDashboardLayout] = useState<DashboardLayoutConfig>(() => {
    try {
      const raw = window.localStorage.getItem('pp_dashboard_layout');
      return raw ? normalizeDashboardLayout(JSON.parse(raw)) : DEFAULT_DASHBOARD_LAYOUT;
    } catch {
      return DEFAULT_DASHBOARD_LAYOUT;
    }
  });
  const [showLayoutModal, setShowLayoutModal] = useState(false);
  const [draftLayout, setDraftLayout] = useState<DashboardLayoutConfig>(DEFAULT_DASHBOARD_LAYOUT);
  const [savingLayout, setSavingLayout] = useState(false);
  const [draggedWidgetId, setDraggedWidgetId] = useState<DashboardWidgetId | null>(null);
  const { notify } = useToast();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [dashRes, accRes, setRes, precRes] = await Promise.all([
        api.dashboard(),
        api.listBankAccounts().catch(() => ({ data: [] as BankAccountRecord[] })),
        api.getSettings().catch(() => ({ data: null as unknown as AppSettings })),
        api.getPreciousOverview().catch(() => null),
      ]);
      setData(dashRes.data);
      setAccounts(Array.isArray(accRes?.data) ? accRes.data : []);
      if (setRes?.data) {
        setSettings(setRes.data);
        if (setRes.data.dashboard_layout) {
          const synced = normalizeDashboardLayout(setRes.data.dashboard_layout);
          setDashboardLayout(synced);
          try {
            window.localStorage.setItem('pp_dashboard_layout', JSON.stringify(synced));
          } catch {
            // ignore
          }
        }
      }
      if (precRes?.data) setPrecious(precRes.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi tải dữ liệu tổng quan', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);

  const toggleGuideVisibility = (hide: boolean) => {
    setHideGuide(hide);
    try {
      window.localStorage.setItem('pp_hide_onboarding', hide ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const openLayoutModal = () => {
    setDraftLayout({
      order: [...dashboardLayout.order],
      hidden: [...dashboardLayout.hidden],
    });
    setShowLayoutModal(true);
  };

  const handleSaveDashboardLayout = async () => {
    const clean = normalizeDashboardLayout(draftLayout);
    setSavingLayout(true);
    try {
      setDashboardLayout(clean);
      try {
        window.localStorage.setItem('pp_dashboard_layout', JSON.stringify(clean));
      } catch {
        // ignore
      }
      await api.updateSettings({ dashboard_layout: clean });
      setShowLayoutModal(false);
      notify('Đã lưu bố cục trang Tổng quan (đồng bộ đa thiết bị)');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể lưu bố cục trang Tổng quan', 'error');
    } finally {
      setSavingLayout(false);
    }
  };

  const handleDismissConfirm = async (id: number) => {
    try {
      await api.dismissInboundEvent(id);
      notify('Đã ẩn thông báo xác nhận chuyển tiếp Gmail');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi cập nhật trạng thái', 'error');
    }
  };

  const series = useMemo(() => {
    if (data?.daily_series && data.daily_series.length > 0) {
      return data.daily_series;
    }
    return buildFallback7DaySeries(data?.recent_transactions || []);
  }, [data]);

  const chartStats = useMemo(() => {
    let weekCredit = 0;
    let weekDebit = 0;
    let weekCount = 0;
    let maxVal = 0;
    for (const d of series) {
      weekCredit += d.credit;
      weekDebit += d.debit;
      weekCount += d.count;
      maxVal = Math.max(maxVal, d.credit, d.debit);
    }
    return {
      weekCredit,
      weekDebit,
      weekNet: weekCredit - weekDebit,
      weekCount,
      maxVal: Math.max(maxVal, 100_000),
    };
  }, [series]);

  const activeDayItem = useMemo(() => {
    if (!series.length) return null;
    if (selectedDay) {
      const found = series.find((d) => d.date === selectedDay);
      if (found) return found;
    }
    return series[series.length - 1];
  }, [series, selectedDay]);

  const todayNet = (data?.today_credit || 0) - (data?.today_debit || 0);
  const [piePeriod, setPiePeriod] = useState<ReportChartPeriod>('month');
  const [pieMode, setPieMode] = useState<ReportPieMode>('pie_debit_tag');
  const [pieTxs, setPieTxs] = useState<TransactionRecord[]>([]);
  const [pieLoading, setPieLoading] = useState(false);
  const [activeSliceIdx, setActiveSliceIdx] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const today = vnIsoDateOffset(0);
    const dateFrom =
      piePeriod === 'today'
        ? today
        : piePeriod === '7d'
          ? vnIsoDateOffset(-6)
          : piePeriod === 'year'
            ? `${today.slice(0, 4)}-01-01`
            : `${today.slice(0, 8)}01`;
    setPieLoading(true);
    setActiveSliceIdx(null);
    void api
      .listTransactions({ page: 1, limit: piePeriod === 'year' ? 500 : 200, date_from: dateFrom, date_to: today })
      .then((res) => {
        if (!cancelled) setPieTxs(res.data || []);
      })
      .catch(() => {
        if (!cancelled) setPieTxs([]);
      })
      .finally(() => {
        if (!cancelled) setPieLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [piePeriod, refreshTrigger]);

  const pieBreakdown = useMemo(() => buildPieBreakdown(pieTxs, pieMode, 6), [pieTxs, pieMode]);
  const activeSlice =
    activeSliceIdx !== null && pieBreakdown.slices[activeSliceIdx]
      ? pieBreakdown.slices[activeSliceIdx]
      : null;

  const activeHooks = data?.active_webhooks_count ?? 0;

  const step1Done = (data?.total_count ?? 0) > 0;
  const step2Done = accounts.length > 0;
  const step3Done = activeHooks > 0 || Boolean(settings?.telegram_enabled && settings?.telegram_bot_token);
  const completedSteps = [step1Done, step2Done, step3Done].filter(Boolean).length;
  const isGuideVisible = !loading && (accounts.length === 0 ? !hideGuide : showGuideWhenConfigured);

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Tổng quan dòng tiền</h1>
          <p>
            Theo dõi nhanh các khoản tiền vào, tiền ra trong ngày và trạng thái báo đơn tự động của bạn.
          </p>
        </div>
        <div className="header-actions">
          {!loading && !isGuideVisible && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                if (accounts.length > 0) setShowGuideWhenConfigured(true);
                else toggleGuideVisibility(false);
              }}
            >
              <HelpCircle size={14} aria-hidden="true" />
              <span>Hướng dẫn 3 bước</span>
            </button>
          )}
          {!loading && accounts.length === 0 && (
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('settings')}>
              <Landmark size={15} aria-hidden="true" />
              <span>Cài đặt tài khoản</span>
            </button>
          )}
          <button type="button" className="btn" onClick={openLayoutModal} title="Ẩn/hiện và sắp xếp các mục trên trang Tổng quan">
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>Tuỳ chỉnh</span>
          </button>
          <button type="button" className="btn" onClick={() => onNavigate('orders')}>
            <Link2 size={15} aria-hidden="true" />
            <span>Tạo Link thu tiền</span>
          </button>
          <button type="button" className="btn" onClick={() => onNavigate('billing')}>
            <Printer size={15} aria-hidden="true" />
            <span>In hoá đơn</span>
          </button>
          <button
            type="button"
            className={`btn${accounts.length > 0 ? ' btn-primary' : ''}`}
            onClick={() => onNavigate('qrdisplay')}
          >
            <Monitor size={15} aria-hidden="true" />
            <span>QR tại quầy</span>
          </button>
        </div>
      </header>

      {/* Gmail Auto-Forward Confirmation Banner */}
      {data?.pending_confirmations.map((ev) => {
        let meta: { confirmationCode?: string; confirmationLink?: string; requestedBy?: string } = {};
        try {
          meta = JSON.parse(ev.payload_json || '{}');
        } catch {
          // ignore malformed payload
        }
        return (
          <div key={ev.id} className="notice notice-warning">
            <div style={{ display: 'flex', gap: 11, alignItems: 'flex-start' }}>
              <MailCheck size={20} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
              <div>
                <div style={{ fontWeight: 700, fontSize: '14px' }}>
                  Cần xác nhận chuyển tiếp Gmail tự động
                  {meta.requestedBy ? ` từ ${meta.requestedBy}` : ''}
                </div>
                <div style={{ fontSize: '13px', marginTop: 5, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {meta.confirmationCode && (
                    <>
                      <span>Mã xác nhận Gmail:</span>
                      <CopyChip value={meta.confirmationCode} label="mã xác nhận Gmail" />
                    </>
                  )}
                  {isTrustedGoogleConfirmUrl(meta.confirmationLink) && (
                    <a
                      href={meta.confirmationLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    >
                      <span>Bấm mở link xác nhận Google</span>
                      <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                </div>
              </div>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void handleDismissConfirm(ev.id)}>
              <Check size={14} aria-hidden="true" />
              <span>Đã xác nhận xong</span>
            </button>
          </div>
        );
      })}

      {/* Guided 3-Step Getting Started Checklist (auto-collapsed once a bank account is configured) */}
      {isGuideVisible && (
        <section className="panel" style={{ marginBottom: 18 }} aria-label="Các bước thiết lập nhanh">
          <div className="panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h2>Bắt đầu nhanh trong 3 bước</h2>
              <span className={completedSteps === 3 ? 'badge badge-success' : 'badge badge-brand'}>
                Hoàn tất {completedSteps}/3
              </span>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                if (accounts.length > 0) setShowGuideWhenConfigured(false);
                else toggleGuideVisibility(true);
              }}
              aria-label="Ẩn bảng hướng dẫn bắt đầu"
            >
              <X size={14} aria-hidden="true" />
              <span>Ẩn hướng dẫn</span>
            </button>
          </div>

          <div className="onboarding-grid">
            <div className={`onboarding-step${step1Done ? ' is-done' : ''}`}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={`step-badge-circle${step1Done ? ' is-done' : ''}`} aria-hidden="true">
                    {step1Done ? <Check size={13} /> : '1'}
                  </span>
                  <strong style={{ fontSize: '13.5px' }}>Kết nối điện thoại hoặc Gmail</strong>
                </div>
                <span style={{ fontSize: '12.5px', color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                  {step1Done
                    ? `Đã kết nối thành công và ghi nhận ${(data?.total_count ?? 0).toLocaleString('vi-VN')} giao dịch.`
                    : 'Cài Phím tắt iPhone, MacroDroid hoặc chuyển tiếp Email ngân hàng vào cổng nhận.'}
                </span>
              </div>
              <button type="button" className="link-btn" onClick={() => onNavigate('inbound')}>
                <span>{step1Done ? 'Xem hướng dẫn & cổng nhận' : 'Cài đặt nguồn nhận ngay'}</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            </div>

            <div className={`onboarding-step${step2Done ? ' is-done' : ''}`}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={`step-badge-circle${step2Done ? ' is-done' : ''}`} aria-hidden="true">
                    {step2Done ? <Check size={13} /> : '2'}
                  </span>
                  <strong style={{ fontSize: '13.5px' }}>Lưu tài khoản ngân hàng tạo QR</strong>
                </div>
                <span style={{ fontSize: '12.5px', color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                  {step2Done
                    ? `Đã lưu ${accounts.length} tài khoản thụ hưởng để tạo mã VietQR 1 chạm.`
                    : 'Lưu số tài khoản cá nhân để tạo nhanh ảnh mã VietQR gửi cho khách thanh toán.'}
                </span>
              </div>
              <button type="button" className="link-btn" onClick={() => onNavigate('vietqr')}>
                <span>{step2Done ? 'Mở trình tạo VietQR' : 'Thêm tài khoản nhận tiền'}</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            </div>

            <div className={`onboarding-step${step3Done ? ' is-done' : ''}`}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className={`step-badge-circle${step3Done ? ' is-done' : ''}`} aria-hidden="true">
                    {step3Done ? <Check size={13} /> : '3'}
                  </span>
                  <strong style={{ fontSize: '13.5px' }}>Bật báo tin Telegram / Web bán hàng</strong>
                </div>
                <span style={{ fontSize: '12.5px', color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                  {step3Done
                    ? `Đang bật ${activeHooks > 0 ? `${activeHooks} kênh nhận báo đơn` : 'báo tin Telegram tức thì'}.`
                    : 'Nhận thông báo thu chi ngay trên Telegram hoặc tự xác nhận đơn trên Website.'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <button type="button" className="link-btn" onClick={() => onNavigate('settings')}>
                  <Bell size={13} aria-hidden="true" />
                  <span>Cài Telegram</span>
                </button>
                <button type="button" className="link-btn" onClick={() => onNavigate('webhooks')}>
                  <span>Thêm nơi nhận báo đơn</span>
                  <ArrowRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {(() => {
        const hiddenSet = new Set<DashboardWidgetId>(dashboardLayout.hidden);
        const visibleIds = dashboardLayout.order.filter((id) => !hiddenSet.has(id));
        if (visibleIds.length === 0) {
          return (
            <section className="panel" style={{ marginBottom: 20 }}>
              <div className="panel-body" style={{ textAlign: 'center', padding: '28px 16px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
                <div style={{ fontWeight: 700, fontSize: '15px' }}>Tất cả các mục trên trang Tổng quan đang được ẩn</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                  Bấm nút bên dưới để bật lại hoặc sắp xếp các hạng mục bạn muốn theo dõi.
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={openLayoutModal}>
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>Mở tuỳ chỉnh bố cục</span>
                </button>
              </div>
            </section>
          );
        }
        const widgetNodes: Record<DashboardWidgetId, React.ReactNode> = {
          metrics: (
      <section className="metric-strip" aria-label="Tổng hợp thu chi hôm nay">
        <div className="metric-cell">
          <div className="metric-label">Tiền vào hôm nay</div>
          <div className="metric-value amount-credit">
            {loading && !data ? (
              <div className="skeleton" style={{ height: 28, width: 136 }} />
            ) : (
              `+${formatVND(data?.today_credit || 0)}`
            )}
          </div>
          <div className="metric-foot">
            <span className="mono">{data?.today_count ?? 0}</span> giao dịch trong hôm nay
          </div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">Tiền ra hôm nay</div>
          <div
            className="metric-value"
            style={{ color: (data?.today_debit || 0) > 0 ? 'var(--danger)' : 'var(--ink-primary)' }}
          >
            {loading && !data ? (
              <div className="skeleton" style={{ height: 28, width: 120 }} />
            ) : (
              `-${formatVND(data?.today_debit || 0)}`
            )}
          </div>
          <div className="metric-foot">Tổng các khoản chuyển đi / thanh toán</div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">Chênh lệch hôm nay</div>
          <div
            className="metric-value tabular"
            style={{ color: todayNet >= 0 ? 'var(--emerald-ink)' : 'var(--danger)' }}
          >
            {loading && !data ? (
              <div className="skeleton" style={{ height: 28, width: 120 }} />
            ) : (
              `${todayNet >= 0 ? '+' : ''}${formatVND(todayNet)}`
            )}
          </div>
          <div className="metric-foot">
            Tổng sổ tích luỹ: <strong className="mono">{(data?.total_count ?? 0).toLocaleString('vi-VN')}</strong> GD
          </div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">Báo đơn tự động</div>
          <div className="metric-value tabular">
            {loading && !data ? (
              <div className="skeleton" style={{ height: 28, width: 84 }} />
            ) : activeHooks > 0 ? (
              `${data?.webhook_success_rate ?? 100}%`
            ) : (
              'Chưa bật'
            )}
          </div>
          <div className="metric-foot">
            {activeHooks > 0 ? (
              <span>
                <strong className="mono">{activeHooks}</strong> kênh bật ·{' '}
                <span className="mono">{data?.webhook_failed_count ?? 0}</span> lỗi
              </span>
            ) : (
              <button type="button" className="link-btn" onClick={() => onNavigate('webhooks')}>
                <span>Thêm nơi nhận báo đơn</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </section>
          ),
          accounts: (
            <>
              {/* Per-Account Balance & Cashflow Summary (SePay style) */}
      {(data?.account_summaries?.length || 0) > 0 && (
        <section style={{ marginBottom: 20 }} aria-label="Số dư theo tài khoản ngân hàng">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 700 }}>
              Số dư &amp; Dòng tiền theo tài khoản ({data!.account_summaries.length})
            </h2>
            <button type="button" className="link-btn" onClick={() => onNavigate('settings')}>
              <span>Quản lý tài khoản</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>
          <div className="account-summary-grid">
            {data!.account_summaries.map((acc) => (
              <div key={`${acc.bank_code}-${acc.account_number}`} className="account-summary-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <BankBadge code={acc.bank_code} name={acc.bank_name} />
                  <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                    {acc.account_number}
                  </span>
                </div>
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>Số dư gần nhất</div>
                  <div className="mono" style={{ fontSize: '18px', fontWeight: 800, marginTop: 2 }}>
                    {acc.latest_balance !== null ? formatVND(acc.latest_balance) : 'Chưa có dữ liệu'}
                  </div>
                </div>
                <div
                  style={{
                    marginTop: 10,
                    paddingTop: 8,
                    borderTop: '1px dashed var(--border-subtle)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '12px',
                  }}
                >
                  <span className="amount-credit mono">+{formatVND(acc.today_credit)}</span>
                  {acc.today_debit > 0 ? (
                    <span className="amount-debit mono">-{formatVND(acc.today_debit)}</span>
                  ) : (
                    <span style={{ color: 'var(--ink-muted)' }}>{acc.today_count} GD hôm nay</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
            </>
          ),
          cashflow_7d: (
      <section className="panel" style={{ marginBottom: 20 }}>
        <div className="panel-header">
          <div>
            <h2>Biểu đồ thu chi 7 ngày qua</h2>
            <p className="panel-sub">
              {activeDayItem ? (
                <>
                  Ngày <strong className="mono">{activeDayItem.date}</strong>:{' '}
                  <span className="amount-credit">+{formatVND(activeDayItem.credit)}</span> ·{' '}
                  <span style={{ color: 'var(--ink-secondary)' }} className="mono">
                    -{formatVND(activeDayItem.debit)}
                  </span>{' '}
                  ({activeDayItem.count} giao dịch)
                </>
              ) : (
                'Chạm vào từng ngày để xem tổng thu và tổng chi'
              )}
            </p>
          </div>

          <div className="cashflow-header-stats">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="legend-dot" style={{ background: 'var(--emerald)' }} />
              <span>
                Thu 7 ngày: <strong className="amount-credit">+{formatVND(chartStats.weekCredit)}</strong>
              </span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="legend-dot" style={{ background: 'var(--danger)' }} />
              <span>
                Chi 7 ngày: <strong className="mono">-{formatVND(chartStats.weekDebit)}</strong>
              </span>
            </span>
          </div>
        </div>

        <div className="panel-body">
          {loading && !data ? (
            <div className="skeleton" style={{ height: 196, width: '100%' }} />
          ) : (
            <>
              <div className="cashflow-svg-wrap">
                <svg
                  className="cashflow-svg"
                  viewBox="0 0 700 184"
                  role="img"
                  aria-label="Biểu đồ thu chi trong 7 ngày gần nhất"
                >
                  <line x1="64" y1="20" x2="684" y2="20" stroke="var(--border-subtle)" strokeDasharray="3 3" />
                  <line x1="64" y1="84" x2="684" y2="84" stroke="var(--border-subtle)" strokeDasharray="3 3" />
                  <line x1="64" y1="148" x2="684" y2="148" stroke="var(--border-strong)" />

                  <text x="56" y="24" textAnchor="end" fill="var(--ink-muted)" fontSize="12" fontFamily="JetBrains Mono, monospace">
                    {compactVndLabel(chartStats.maxVal)}
                  </text>
                  <text x="56" y="88" textAnchor="end" fill="var(--ink-muted)" fontSize="12" fontFamily="JetBrains Mono, monospace">
                    {compactVndLabel(Math.round(chartStats.maxVal / 2))}
                  </text>
                  <text x="56" y="152" textAnchor="end" fill="var(--ink-muted)" fontSize="12" fontFamily="JetBrains Mono, monospace">
                    0 ₫
                  </text>

                  {series.map((day, idx) => {
                    const colWidth = 620 / Math.max(series.length, 7);
                    const centerX = 64 + colWidth * idx + colWidth / 2;
                    const maxBarHeight = 124;
                    const creditH =
                      day.credit > 0
                        ? Math.max(5, Math.round((day.credit / chartStats.maxVal) * maxBarHeight))
                        : 3;
                    const debitH =
                      day.debit > 0
                        ? Math.max(5, Math.round((day.debit / chartStats.maxVal) * maxBarHeight))
                        : 3;
                    const isSelected = activeDayItem?.date === day.date;
                    const shortDate = `${day.date.slice(8, 10)}/${day.date.slice(5, 7)}`;

                    return (
                      <g
                        key={day.date}
                        style={{ cursor: 'pointer' }}
                        onClick={() => setSelectedDay(day.date)}
                      >
                        <title>
                          {`${day.date}: Thu +${formatVND(day.credit)} | Chi -${formatVND(day.debit)} (${day.count} GD)`}
                        </title>

                        {isSelected && (
                          <rect
                            x={centerX - 30}
                            y={12}
                            width={60}
                            height={162}
                            rx={6}
                            fill="var(--brand-soft)"
                            stroke="var(--brand-border)"
                          />
                        )}

                        <rect
                          x={centerX - 17}
                          y={148 - creditH}
                          width={15}
                          height={creditH}
                          rx={3}
                          fill={day.credit > 0 ? 'var(--emerald)' : 'var(--border-strong)'}
                          opacity={day.credit > 0 ? 1 : 0.45}
                        />

                        <rect
                          x={centerX + 2}
                          y={148 - debitH}
                          width={15}
                          height={debitH}
                          rx={3}
                          fill={day.debit > 0 ? 'var(--danger)' : 'var(--border-strong)'}
                          opacity={day.debit > 0 ? 0.9 : 0.35}
                        />

                        <text
                          x={centerX}
                          y="168"
                          textAnchor="middle"
                          fill={isSelected ? 'var(--brand-ink)' : 'var(--ink-secondary)'}
                          fontWeight={isSelected ? '700' : '500'}
                          fontSize="12"
                          fontFamily="JetBrains Mono, monospace"
                        >
                          {shortDate}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>

              <div className="cashflow-day-strip" role="list" aria-label="Số lượng giao dịch theo từng ngày">
                {series.map((day) => {
                  const isSelected = activeDayItem?.date === day.date;
                  const shortDate = `${day.date.slice(8, 10)}/${day.date.slice(5, 7)}`;
                  return (
                    <button
                      key={day.date}
                      type="button"
                      className={`cashflow-day-pill${isSelected ? ' is-selected' : ''}`}
                      onClick={() => setSelectedDay(day.date)}
                    >
                      <div className="cashflow-day-date">{shortDate}</div>
                      <div className="cashflow-day-count">{day.count} GD</div>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </section>
          ),
          pie_breakdown: (
      <section className="panel" style={{ marginBottom: 20 }}>
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2>Biểu đồ cơ cấu thu chi (Pie / Donut)</h2>
            <p className="panel-sub">
              Phân bổ theo thẻ phân loại, ngân hàng hoặc tỉ lệ thu/chi (tự động bỏ qua các giao dịch đã ẩn khỏi báo cáo).
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="segmented" role="tablist" aria-label="Khoảng thời gian biểu đồ tròn">
              {(
                [
                  ['today', 'Hôm nay'],
                  ['7d', '7 ngày'],
                  ['month', 'Tháng này'],
                  ['year', 'Năm nay'],
                ] as const
              ).map(([p, label]) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={piePeriod === p}
                  className={piePeriod === p ? 'is-active' : ''}
                  onClick={() => setPiePeriod(p)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div className="segmented" role="tablist" aria-label="Góc nhìn biểu đồ tròn">
              {(
                [
                  ['pie_debit_tag', 'Chi theo thẻ'],
                  ['pie_credit_tag', 'Thu theo thẻ'],
                  ['pie_bank', 'Theo ngân hàng'],
                  ['pie_inout', 'Thu vs Chi'],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={pieMode === m}
                  className={pieMode === m ? 'is-active' : ''}
                  onClick={() => {
                    setPieMode(m);
                    setActiveSliceIdx(null);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {pieBreakdown.excludedCount > 0 && (
              <span className="badge badge-warning" title="Các giao dịch này đã bật Ẩn khỏi báo cáo">
                Đã ẩn {pieBreakdown.excludedCount} GD khỏi biểu đồ
              </span>
            )}
          </div>

          {pieLoading && pieTxs.length === 0 ? (
            <div className="skeleton" style={{ height: 210, width: '100%' }} />
          ) : pieBreakdown.slices.length === 0 ? (
            <div className="flat-well" style={{ textAlign: 'center', padding: '26px 16px', color: 'var(--ink-muted)', fontSize: '13.5px' }}>
              Chưa có giao dịch tính báo cáo phù hợp trong khoảng thời gian này.
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                gap: 20,
                alignItems: 'center',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'center' }}>
                <svg
                  viewBox="0 0 220 220"
                  width="220"
                  height="220"
                  role="img"
                  aria-label="Biểu đồ tròn cơ cấu thu chi"
                >
                  {(() => {
                    const radius = 74;
                    const circumference = 2 * Math.PI * radius;
                    let cumulative = 0;
                    return pieBreakdown.slices.map((slice, idx) => {
                      const frac = slice.value / (pieBreakdown.total || 1);
                      const dash = frac * circumference;
                      const offset = -cumulative * circumference;
                      cumulative += frac;
                      const isActive = activeSliceIdx === idx;
                      return (
                        <circle
                          key={slice.label}
                          cx="110"
                          cy="110"
                          r={radius}
                          fill="transparent"
                          stroke={slice.color}
                          strokeWidth={isActive ? 36 : 30}
                          strokeDasharray={`${Math.max(0, dash - 1.5)} ${circumference}`}
                          strokeDashoffset={offset}
                          transform="rotate(-90 110 110)"
                          style={{ cursor: 'pointer', transition: 'stroke-width 0.15s ease' }}
                          onMouseEnter={() => setActiveSliceIdx(idx)}
                          onMouseLeave={() => setActiveSliceIdx(null)}
                          onClick={() => setActiveSliceIdx(isActive ? null : idx)}
                        >
                          <title>{`${slice.label}: ${formatVND(slice.value)} (${slice.percent}%)`}</title>
                        </circle>
                      );
                    });
                  })()}
                  <text
                    x="110"
                    y="102"
                    textAnchor="middle"
                    fill="var(--ink-muted)"
                    fontSize="11"
                    fontWeight="600"
                  >
                    {activeSlice ? activeSlice.label.slice(0, 18) : `TỔNG (${pieBreakdown.count} GD)`}
                  </text>
                  <text
                    x="110"
                    y="124"
                    textAnchor="middle"
                    fill="var(--ink-primary)"
                    fontSize="15"
                    fontWeight="700"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {compactVndLabel(activeSlice ? activeSlice.value : pieBreakdown.total)}
                  </text>
                  {activeSlice && (
                    <text
                      x="110"
                      y="142"
                      textAnchor="middle"
                      fill="var(--brand-ink)"
                      fontSize="12"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {activeSlice.percent}%
                    </text>
                  )}
                </svg>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {pieBreakdown.slices.map((slice, idx) => {
                  const isActive = activeSliceIdx === idx;
                  return (
                    <button
                      key={slice.label}
                      type="button"
                      className="flat-well"
                      onMouseEnter={() => setActiveSliceIdx(idx)}
                      onMouseLeave={() => setActiveSliceIdx(null)}
                      onClick={() => setActiveSliceIdx(isActive ? null : idx)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '8px 12px',
                        textAlign: 'left',
                        cursor: 'pointer',
                        borderColor: isActive ? slice.color : undefined,
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <span
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 3,
                            background: slice.color,
                            flexShrink: 0,
                          }}
                        />
                        <span style={{ fontWeight: 600, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {slice.label}
                        </span>
                        <span style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>({slice.count})</span>
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }} className="mono">
                        <strong style={{ fontSize: '12.5px' }}>{formatVND(slice.value)}</strong>
                        <span className="badge badge-neutral" style={{ minWidth: 48, justifyContent: 'center' }}>
                          {slice.percent}%
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </section>
          ),
          precious: (
            <>
              {/* Compact Precious Assets & Top Market Quotes Widget */}
      {precious && (
        <section className="panel" style={{ marginBottom: 20 }}>
          <div className="panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Coins size={18} style={{ color: '#d97706' }} aria-hidden="true" />
              <div>
                <h2>Sổ Vàng, Bạc &amp; Ngoại tệ</h2>
                <p className="panel-sub">
                  Tài sản tích lũy và bảng giá cập nhật tự động
                </p>
              </div>
            </div>
            <button type="button" className="link-btn" onClick={() => onNavigate('precious')}>
              <span>Xem chi tiết</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="account-summary-grid">
              {(['gold', 'silver', 'fx'] as const).map((t) => {
                const s = precious.summaries[t];
                const label = t === 'gold' ? 'Vàng' : t === 'silver' ? 'Bạc' : 'Ngoại tệ';
                const unitLabel = t === 'gold' ? 'chỉ' : t === 'silver' ? 'lượng' : 'đơn vị';
                const pnlPos = s.pnl_amount >= 0;
                return (
                  <div key={t} className="account-summary-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong style={{ fontSize: '13.5px' }}>{label}</strong>
                      <span className="badge badge-neutral mono">
                        {s.total_quantity.toLocaleString('vi-VN')} {unitLabel}
                      </span>
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>Giá trị hiện tại</div>
                      <div className="mono" style={{ fontSize: '17px', fontWeight: 800, marginTop: 2 }}>
                        {formatVND(s.current_value)}
                      </div>
                    </div>
                    <div
                      style={{
                        marginTop: 8,
                        paddingTop: 6,
                        borderTop: '1px dashed var(--border-subtle)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: '12px',
                      }}
                    >
                      <span style={{ color: 'var(--ink-muted)' }}>Vốn: {formatVND(s.total_cost)}</span>
                      <span className={pnlPos ? 'amount-credit mono' : 'amount-debit mono'}>
                        {pnlPos ? '+' : ''}
                        {formatVND(s.pnl_amount)} ({pnlPos ? '+' : ''}
                        {s.pnl_pct}%)
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {precious.quotes.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {(['GOLD:SJL1L10', 'GOLD:SJ9999', 'SILVER:WORLD_LUONG', 'FX:USD']
                  .map((c) => precious.quotes.find((q) => q.code === c))
                  .filter((q): q is NonNullable<typeof q> => Boolean(q))
                  .slice(0, 4)
                ).map((q) => (
                  <div
                    key={q.code}
                    style={{
                      flex: '1 1 200px',
                      padding: '8px 12px',
                      borderRadius: 10,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-subtle)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      fontSize: '12.5px',
                    }}
                  >
                    <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {q.name}
                    </span>
                    <span className="mono" style={{ flexShrink: 0 }}>
                      <span className="amount-debit">{Math.round(q.buy_price).toLocaleString('vi-VN')}</span>
                      {' / '}
                      <span className="amount-credit">{Math.round(q.sell_price).toLocaleString('vi-VN')}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
            </>
          ),
          recent_tx: (
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Giao dịch gần đây</h2>
            <p className="panel-sub">Chạm vào một giao dịch bất kỳ để xem đầy đủ chi tiết số dư và mã tham chiếu.</p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('transactions')}>
            <span>Xem tất cả</span>
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>

        {loading && !data ? (
          <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="skeleton" style={{ height: 42 }} />
            <div className="skeleton" style={{ height: 42 }} />
            <div className="skeleton" style={{ height: 42 }} />
          </div>
        ) : !data?.recent_transactions.length ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              <FileSpreadsheet size={20} />
            </div>
            <h3>Chưa có giao dịch nào</h3>
            <p>
              Bạn có thể kết nối Phím tắt iPhone / Gmail hoặc dán thử một tin nhắn ngân hàng vào phần Nguồn nhận để trải nghiệm ngay.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('inbound')}>
              <span>Mở Nguồn nhận thông báo</span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <>
            {/* Mobile-Friendly Banking Activity Rows */}
            <div className="mobile-tx-list">
              {data.recent_transactions.map((tx: TransactionRecord) => {
                const dt = formatShortDateTime(tx.transaction_date);
                return (
                  <div
                    key={tx.id}
                    role="button"
                    tabIndex={0}
                    className="mobile-tx-item"
                    onClick={() => onInspectTransaction(tx.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onInspectTransaction(tx.id);
                      }
                    }}
                  >
                    <div className="mobile-tx-left">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <BankBadge code={tx.bank_code} name={tx.bank_name} />
                        {tx.order_id && <CopyChip value={tx.order_id} label="mã đơn" stopPropagation />}
                      </div>
                      <div className="mobile-tx-desc">{tx.description || 'Không có nội dung'}</div>
                      <div className="mobile-tx-meta mono">
                        <span>{dt.time.slice(0, 5)} · {dt.date}</span>
                        {tx.account_number && <span>· {tx.account_number}</span>}
                      </div>
                    </div>

                    <div className="mobile-tx-right">
                      <span
                        className={tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}
                        style={{ fontSize: '15px' }}
                      >
                        {tx.transaction_type === 'debit' ? '-' : '+'}
                        {formatVND(tx.amount)}
                      </span>
                      <StatusBadge status={tx.webhook_status} />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Ledger Table */}
            <div className="table-wrap desktop-table-only">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Thời gian</th>
                    <th>Ngân hàng</th>
                    <th>Số tài khoản</th>
                    <th>Mã đơn &amp; Nội dung chuyển khoản</th>
                    <th className="align-right">Số tiền</th>
                    <th>Nguồn</th>
                    <th>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recent_transactions.map((tx: TransactionRecord) => {
                    const dt = formatShortDateTime(tx.transaction_date);
                    return (
                      <tr
                        key={tx.id}
                        className="clickable"
                        tabIndex={0}
                        aria-label={`Xem giao dịch #${tx.id} số tiền ${formatVND(tx.amount)}`}
                        onClick={() => onInspectTransaction(tx.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onInspectTransaction(tx.id);
                          }
                        }}
                      >
                        <td className="mono" style={{ fontSize: '12.5px' }}>
                          <div>{dt.date}</div>
                          <div style={{ color: 'var(--ink-muted)' }}>{dt.time}</div>
                        </td>
                        <td>
                          <BankBadge code={tx.bank_code} name={tx.bank_name} />
                        </td>
                        <td className="mono" style={{ fontSize: '12.5px' }}>
                          {tx.account_number || '—'}
                        </td>
                        <td style={{ maxWidth: 340 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            {tx.order_id && <CopyChip value={tx.order_id} label="mã đơn" stopPropagation />}
                            <span
                              style={{
                                color: 'var(--ink-secondary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                maxWidth: 240,
                              }}
                            >
                              {tx.description || '—'}
                            </span>
                          </div>
                        </td>
                        <td className="align-right">
                          <span className={tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}>
                            {tx.transaction_type === 'debit' ? '-' : '+'}
                            {formatVND(tx.amount)}
                          </span>
                        </td>
                        <td>
                          <span className="badge badge-neutral">
                            {tx.source === 'email' ? 'Email' : 'Điện thoại'}
                          </span>
                        </td>
                        <td>
                          <StatusBadge status={tx.webhook_status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
          ),
        };
        return visibleIds.map((id) => (
          <React.Fragment key={id}>{widgetNodes[id]}</React.Fragment>
        ));
      })()}

      {showLayoutModal && createPortal(
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!savingLayout) setShowLayoutModal(false);
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520 }}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <SlidersHorizontal size={16} aria-hidden="true" />
                <span>Tuỳ chỉnh trang Tổng quan</span>
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={savingLayout}
                onClick={() => setShowLayoutModal(false)}
                aria-label="Đóng"
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                Bật/tắt các hạng mục muốn hiển thị và kéo thả hoặc bấm mũi tên ▲ / ▼ để sắp xếp thứ tự. Cấu hình tự động đồng bộ giữa máy tính và điện thoại.
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {draftLayout.order.map((widgetId, idx) => {
                  const def = DASHBOARD_WIDGET_DEFINITIONS.find((d) => d.id === widgetId);
                  if (!def) return null;
                  const isHidden = draftLayout.hidden.includes(widgetId);
                  return (
                    <div
                      key={widgetId}
                      draggable
                      onDragStart={() => setDraggedWidgetId(widgetId)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (!draggedWidgetId || draggedWidgetId === widgetId) return;
                        const fromIdx = draftLayout.order.indexOf(draggedWidgetId);
                        const toIdx = draftLayout.order.indexOf(widgetId);
                        if (fromIdx >= 0 && toIdx >= 0) {
                          setDraftLayout((prev) => ({
                            ...prev,
                            order: moveDashboardWidget(prev.order, fromIdx, toIdx),
                          }));
                        }
                        setDraggedWidgetId(null);
                      }}
                      onDragEnd={() => setDraggedWidgetId(null)}
                      className="flat-well"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: '10px 12px',
                        opacity: isHidden ? 0.58 : 1,
                        cursor: 'grab',
                        borderColor: draggedWidgetId === widgetId ? 'var(--brand-border)' : undefined,
                      }}
                    >
                      <GripVertical size={15} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} aria-hidden="true" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
                          {idx + 1}. {def.label}
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', marginTop: 2 }}>
                          {def.description}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === 0}
                          title="Đưa lên trên"
                          aria-label={`Đưa ${def.label} lên trên`}
                          onClick={() =>
                            setDraftLayout((prev) => ({
                              ...prev,
                              order: moveDashboardWidget(prev.order, idx, idx - 1),
                            }))
                          }
                        >
                          <ArrowUp size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === draftLayout.order.length - 1}
                          title="Đưa xuống dưới"
                          aria-label={`Đưa ${def.label} xuống dưới`}
                          onClick={() =>
                            setDraftLayout((prev) => ({
                              ...prev,
                              order: moveDashboardWidget(prev.order, idx, idx + 1),
                            }))
                          }
                        >
                          <ArrowDown size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm${isHidden ? '' : ' btn-primary'}`}
                          style={{ padding: '4px 8px' }}
                          title={isHidden ? 'Đang ẩn — bấm để hiện' : 'Đang hiện — bấm để ẩn'}
                          onClick={() =>
                            setDraftLayout((prev) => ({
                              ...prev,
                              hidden: toggleDashboardWidgetHidden(prev.hidden, widgetId),
                            }))
                          }
                        >
                          {isHidden ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingLayout}
                  onClick={() => setDraftLayout({ order: [...DEFAULT_DASHBOARD_LAYOUT.order], hidden: [] })}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>Mặc định</span>
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={savingLayout}
                    onClick={() => setShowLayoutModal(false)}
                  >
                    Huỷ
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingLayout}
                    onClick={() => void handleSaveDashboardLayout()}
                  >
                    <Check size={14} aria-hidden="true" />
                    <span>{savingLayout ? 'Đang lưu...' : 'Lưu bố cục'}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
