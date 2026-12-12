import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Coins,
  Download,
  Upload,
  Edit3,
  Globe,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  TrendingDown,
  TrendingUp,
  AlertTriangle,
  Bell,
  Eye,
  EyeOff,
  Image as ImageIcon,
  ArrowUp,
  ArrowDown,
  X,
  Search,
  GripVertical,
  Star,
} from 'lucide-react';
import type {
  PreciousAssetType,
  PreciousHoldingRecord,
  PreciousOverviewResponse,
  PreciousPriceSourceRecord,
  PreciousQuoteRecord,
  PreciousTradeAction,
} from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import { reorderArray, normalizeViSearchText } from '../../shared/precious-assets';
import { api } from '../api';
import { parseXlsxSheets, sheetsToPreciousCsv } from '../xlsx-reader';
import { useToast } from '../components/Toast';

type PreciousSubTab = 'ledger' | 'market' | 'sources';
type MarketFilter = 'all' | 'gold' | 'silver' | 'world_fx';
type MarketSortMode = 'default' | 'buy_desc' | 'buy_asc' | 'sell_asc' | 'sell_desc' | 'spread_asc';
type TgQuoteGroup = 'all' | 'gold' | 'silver' | 'fx' | 'world';
type CronUnit = 'minutes' | 'hours';

function assetTypeLabel(t: PreciousAssetType): string {
  if (t === 'gold') return 'Vàng';
  if (t === 'silver') return 'Bạc';
  if (t === 'fx') return 'Ngoại tệ';
  return 'Thế giới';
}

interface PreciousAssetsViewProps {
  refreshTrigger?: number;
}

function splitCronMinutes(totalMinutes: number): { value: string; unit: CronUnit } {
  const m = Math.min(1440, Math.max(0, Math.round(totalMinutes)));
  if (m > 0 && m % 60 === 0) return { value: String(m / 60), unit: 'hours' };
  return { value: String(m), unit: 'minutes' };
}

function toCronMinutes(valueStr: string, unit: CronUnit): number {
  const num = Number(valueStr);
  if (!Number.isFinite(num) || num < 0) return 30;
  const mul = unit === 'hours' ? 60 : 1;
  return Math.min(1440, Math.max(0, Math.round(num * mul)));
}

function formatPriceNumber(val: number, unit: string): string {
  if (!Number.isFinite(val) || val === 0) return '—';
  if (unit === 'USD/oz' || unit === 'điểm') {
    return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return `${Math.round(val).toLocaleString('vi-VN')} đ`;
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return 'Chưa cập nhật';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

async function compressImageFileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Không đọc được file ảnh'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('File ảnh không hợp lệ'));
      img.onload = () => {
        const maxDim = 800;
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(String(reader.result || ''));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.75));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

type HoldingSortMode = 'newest' | 'oldest' | 'value_desc' | 'qty_desc';
type TgScheduleMode = 'interval' | 'hourly' | 'daily' | 'weekly' | 'monthly';

function todayIsoDate(): string {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

export function PreciousAssetsView({ refreshTrigger = 0 }: PreciousAssetsViewProps) {
  const { notify } = useToast();
  const [subTab, setSubTab] = useState<PreciousSubTab>('ledger');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [importingCsv, setImportingCsv] = useState(false);
  const precCsvInputRef = React.useRef<HTMLInputElement | null>(null);
  const [overview, setOverview] = useState<PreciousOverviewResponse | null>(null);

  // Ledger state
  const [ledgerAsset, setLedgerAsset] = useState<'gold' | 'silver' | 'fx'>('gold');
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [ledgerSort, setLedgerSort] = useState<HoldingSortMode>('newest');
  const [hExtraTab, setHExtraTab] = useState<'note' | 'image'>('note');
  const [hImageDataUrl, setHImageDataUrl] = useState<string | null>(null);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const [showHoldingModal, setShowHoldingModal] = useState(false);
  const [editingHolding, setEditingHolding] = useState<PreciousHoldingRecord | null>(null);
  const [hAssetType, setHAssetType] = useState<'gold' | 'silver' | 'fx'>('gold');
  const [hAction, setHAction] = useState<PreciousTradeAction>('buy');
  const [hQuoteCode, setHQuoteCode] = useState('');
  const [hBrandName, setHBrandName] = useState('');
  const [hQuantity, setHQuantity] = useState('1');
  const [hUnit, setHUnit] = useState('chỉ');
  const [hUnitPrice, setHUnitPrice] = useState('');
  const [hDate, setHDate] = useState(todayIsoDate());
  const [hNote, setHNote] = useState('');
  const [savingHolding, setSavingHolding] = useState(false);

  // Market state
  const [marketFilter, setMarketFilter] = useState<MarketFilter>('gold');
  const [marketSearch, setMarketSearch] = useState('');
  const [marketSource, setMarketSource] = useState('');
  const [marketSort, setMarketSort] = useState<MarketSortMode>('default');
  const [showQuoteModal, setShowQuoteModal] = useState(false);
  const [qCode, setQCode] = useState('');
  const [qAssetType, setQAssetType] = useState<PreciousAssetType>('gold');
  const [qName, setQName] = useState('');
  const [qUnit, setQUnit] = useState('chỉ');
  const [qBuy, setQBuy] = useState('');
  const [qSell, setQSell] = useState('');
  const [savingQuote, setSavingQuote] = useState(false);

  // Cron & Sources state
  const [cronValue, setCronValue] = useState('30');
  const [cronUnit, setCronUnit] = useState<CronUnit>('minutes');
  const [savingCron, setSavingCron] = useState(false);
  const [showSourceModal, setShowSourceModal] = useState(false);
  const [srcName, setSrcName] = useState('');
  const [srcAssetType, setSrcAssetType] = useState<PreciousAssetType>('gold');
  const [srcUrl, setSrcUrl] = useState('');
  const [srcItemName, setSrcItemName] = useState('');
  const [srcUnit, setSrcUnit] = useState('chỉ');
  const [srcBuyPath, setSrcBuyPath] = useState('buy');
  const [srcSellPath, setSrcSellPath] = useState('sell');
  const [srcScale, setSrcScale] = useState('1');
  const [savingSource, setSavingSource] = useState(false);
  const [testingSourceId, setTestingSourceId] = useState<number | null>(null);

  // Telegram price alert state
  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgScheduleMode, setTgScheduleMode] = useState<TgScheduleMode>('interval');
  const [tgHour, setTgHour] = useState('8');
  const [tgMinute, setTgMinute] = useState('0');
  const [tgWeekday, setTgWeekday] = useState('1');
  const [tgMonthday, setTgMonthday] = useState('1');
  const [tgStartHour, setTgStartHour] = useState('8');
  const [tgEndHour, setTgEndHour] = useState('21');
  const [tgIntervalValue, setTgIntervalValue] = useState('60');
  const [tgIntervalUnit, setTgIntervalUnit] = useState<CronUnit>('minutes');
  const [tgMinChangePct, setTgMinChangePct] = useState('0');
  const [tgQuoteCodes, setTgQuoteCodes] = useState<string[]>([]);
  const [tgQuoteGroup, setTgQuoteGroup] = useState<TgQuoteGroup>('all');
  const [tgQuoteSearch, setTgQuoteSearch] = useState('');
  const [dragTgIndex, setDragTgIndex] = useState<number | null>(null);
  const [dragOverTgIndex, setDragOverTgIndex] = useState<number | null>(null);

  // Pinned quick-watch quotes on ledger tab (max 5)
  const [pinnedQuoteCodes, setPinnedQuoteCodes] = useState<string[]>([]);
  const [showPinModal, setShowPinModal] = useState(false);
  const [pinGroup, setPinGroup] = useState<TgQuoteGroup>('all');
  const [pinSearch, setPinSearch] = useState('');
  const [savingPins, setSavingPins] = useState(false);
  const [dragPinIndex, setDragPinIndex] = useState<number | null>(null);
  const [dragOverPinIndex, setDragOverPinIndex] = useState<number | null>(null);
  const [savingTg, setSavingTg] = useState(false);
  const [testingTg, setTestingTg] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const [res, settingsRes] = await Promise.all([
        api.getPreciousOverview(),
        api.getSettings().catch(() => null),
      ]);
      setOverview(res.data);
      const parts = splitCronMinutes(res.data.cron_minutes);
      setCronValue(parts.value);
      setCronUnit(parts.unit);
      if (settingsRes?.data) {
        const s = settingsRes.data;
        setTgEnabled(Boolean(s.precious_telegram_enabled));
        setTgScheduleMode(s.precious_telegram_schedule_mode || 'interval');
        setTgHour(String(s.precious_telegram_hour ?? 8));
        setTgMinute(String(s.precious_telegram_minute ?? 0));
        setTgWeekday(String(s.precious_telegram_weekday ?? 1));
        setTgMonthday(String(s.precious_telegram_monthday ?? 1));
        setTgStartHour(String(s.precious_telegram_start_hour ?? 8));
        setTgEndHour(String(s.precious_telegram_end_hour ?? 21));
        const tgParts = splitCronMinutes(s.precious_telegram_interval_minutes ?? 60);
        setTgIntervalValue(tgParts.value);
        setTgIntervalUnit(tgParts.unit);
        setTgMinChangePct(String(s.precious_telegram_min_change_pct ?? 0));
        setTgQuoteCodes(Array.isArray(s.precious_telegram_quote_codes) ? s.precious_telegram_quote_codes : []);
        setPinnedQuoteCodes(Array.isArray(s.precious_pinned_quote_codes) ? s.precious_pinned_quote_codes.slice(0, 5) : []);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi tải dữ liệu Sổ Vàng & Bạc', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, refreshTrigger]);

  const quotes = overview?.quotes || [];
  const holdings = overview?.holdings || [];
  const sources = overview?.sources || [];

  const quoteMap = useMemo(() => {
    const m = new Map<string, PreciousQuoteRecord>();
    for (const q of quotes) m.set(q.code, q);
    return m;
  }, [quotes]);

  const quotesForHoldingAsset = useMemo(
    () => quotes.filter((q) => q.asset_type === hAssetType),
    [quotes, hAssetType],
  );

  const activeSummary = overview?.summaries?.[ledgerAsset] ?? {
    asset_type: ledgerAsset,
    total_cost: 0,
    current_value: 0,
    total_quantity: 0,
    buy_count: 0,
    sell_count: 0,
    avg_cost_price: 0,
    avg_market_price: 0,
    pnl_amount: 0,
    pnl_pct: 0,
  };

  const filteredHoldings = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    const list = holdings.filter((h) => {
      if (h.asset_type !== ledgerAsset) return false;
      if (!q) return true;
      return (
        h.brand_name.toLowerCase().includes(q) ||
        (h.note || '').toLowerCase().includes(q) ||
        h.trade_date.includes(q)
      );
    });
    return list.slice().sort((a, b) => {
      if (ledgerSort === 'oldest') {
        const cmp = a.trade_date.localeCompare(b.trade_date);
        return cmp !== 0 ? cmp : a.id - b.id;
      }
      if (ledgerSort === 'value_desc') return b.total_amount - a.total_amount;
      if (ledgerSort === 'qty_desc') return b.quantity - a.quantity;
      const cmp = b.trade_date.localeCompare(a.trade_date);
      return cmp !== 0 ? cmp : b.id - a.id;
    });
  }, [holdings, ledgerAsset, ledgerSearch, ledgerSort]);

  const quotesByGroup = useMemo(() => {
    if (marketFilter === 'all') return quotes;
    if (marketFilter === 'gold') return quotes.filter((q) => q.asset_type === 'gold');
    if (marketFilter === 'silver') return quotes.filter((q) => q.asset_type === 'silver');
    return quotes.filter((q) => q.asset_type === 'world' || q.asset_type === 'fx');
  }, [quotes, marketFilter]);

  const marketSources = useMemo(() => {
    const set = new Set<string>();
    for (const q of quotesByGroup) {
      if (q.source_name) set.add(q.source_name);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [quotesByGroup]);

  const filteredQuotes = useMemo(() => {
    const needle = normalizeViSearchText(marketSearch);
    const list = quotesByGroup.filter((q) => {
      if (marketSource && q.source_name !== marketSource) return false;
      if (!needle) return true;
      return (
        normalizeViSearchText(q.name).includes(needle) ||
        normalizeViSearchText(q.code).includes(needle) ||
        normalizeViSearchText(q.source_name).includes(needle) ||
        normalizeViSearchText(q.unit).includes(needle)
      );
    });
    if (marketSort === 'default') return list;
    return list.slice().sort((a, b) => {
      if (marketSort === 'buy_desc') {
        const av = a.buy_price > 0 ? a.buy_price : -1;
        const bv = b.buy_price > 0 ? b.buy_price : -1;
        return bv - av;
      }
      if (marketSort === 'buy_asc') {
        const av = a.buy_price > 0 ? a.buy_price : Number.MAX_SAFE_INTEGER;
        const bv = b.buy_price > 0 ? b.buy_price : Number.MAX_SAFE_INTEGER;
        return av - bv;
      }
      if (marketSort === 'sell_asc') {
        const av = a.sell_price > 0 ? a.sell_price : Number.MAX_SAFE_INTEGER;
        const bv = b.sell_price > 0 ? b.sell_price : Number.MAX_SAFE_INTEGER;
        return av - bv;
      }
      if (marketSort === 'sell_desc') {
        const av = a.sell_price > 0 ? a.sell_price : -1;
        const bv = b.sell_price > 0 ? b.sell_price : -1;
        return bv - av;
      }
      // spread_asc
      const aSpread = a.buy_price > 0 && a.sell_price > 0 ? a.sell_price - a.buy_price : Number.MAX_SAFE_INTEGER;
      const bSpread = b.buy_price > 0 && b.sell_price > 0 ? b.sell_price - b.buy_price : Number.MAX_SAFE_INTEGER;
      return aSpread - bSpread;
    });
  }, [quotesByGroup, marketSearch, marketSource, marketSort]);

  const tgPickerQuotes = useMemo(() => {
    const needle = normalizeViSearchText(tgQuoteSearch);
    return quotes.filter((q) => {
      if (tgQuoteGroup !== 'all' && q.asset_type !== tgQuoteGroup) return false;
      if (!needle) return true;
      return (
        normalizeViSearchText(q.name).includes(needle) ||
        normalizeViSearchText(q.code).includes(needle) ||
        normalizeViSearchText(q.source_name).includes(needle)
      );
    });
  }, [quotes, tgQuoteGroup, tgQuoteSearch]);

  const toggleTgQuote = (code: string) => {
    setTgQuoteCodes((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));
  };

  const moveTgQuote = (index: number, delta: -1 | 1) => {
    setTgQuoteCodes((prev) => reorderArray(prev, index, index + delta));
  };

  const pinPickerQuotes = useMemo(() => {
    const needle = normalizeViSearchText(pinSearch);
    return quotes.filter((q) => {
      if (pinGroup !== 'all' && q.asset_type !== pinGroup) return false;
      if (!needle) return true;
      return (
        normalizeViSearchText(q.name).includes(needle) ||
        normalizeViSearchText(q.code).includes(needle) ||
        normalizeViSearchText(q.source_name).includes(needle)
      );
    });
  }, [quotes, pinGroup, pinSearch]);

  const persistPinnedCodes = async (nextCodes: string[], successMsg?: string) => {
    const clean = Array.from(new Set(nextCodes)).slice(0, 5);
    setPinnedQuoteCodes(clean);
    setSavingPins(true);
    try {
      await api.updateSettings({ precious_pinned_quote_codes: clean });
      if (successMsg) notify(successMsg);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu mục ghim thất bại', 'error');
    } finally {
      setSavingPins(false);
    }
  };

  const handleTogglePinQuote = (code: string, persistImmediately: boolean = true) => {
    if (pinnedQuoteCodes.includes(code)) {
      const next = pinnedQuoteCodes.filter((c) => c !== code);
      if (persistImmediately) {
        void persistPinnedCodes(next, 'Đã bỏ ghim khỏi trang Sổ');
      } else {
        setPinnedQuoteCodes(next);
      }
      return;
    }
    if (pinnedQuoteCodes.length >= 5) {
      notify('Chỉ được chọn tối đa 5 mục hiển thị ngoài trang Sổ', 'info');
      return;
    }
    const next = [...pinnedQuoteCodes, code];
    if (persistImmediately) {
      void persistPinnedCodes(next, `Đã ghim ra trang Sổ (${next.length}/5)`);
    } else {
      setPinnedQuoteCodes(next);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    try {
      const res = await api.syncPreciousPrices();
      setOverview(res.data);
      const { synced_quotes, errors } = res.data.sync_result;
      if (errors.length > 0) {
        notify(`Đã cập nhật ${synced_quotes} mức giá (${errors.length} nguồn lỗi: ${errors[0].source})`, 'info');
      } else {
        notify(`Đã đồng bộ ${synced_quotes} mức giá vàng, bạc & ngoại tệ mới nhất!`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Đồng bộ giá thất bại', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const openAddHolding = () => {
    const defaultQuotes = quotes.filter((q) => q.asset_type === ledgerAsset);
    const firstQ = defaultQuotes[0];
    setEditingHolding(null);
    setHAssetType(ledgerAsset);
    setHAction('buy');
    setHQuoteCode(firstQ?.code || '');
    setHBrandName(firstQ?.name || '');
    setHQuantity('1');
    setHUnit(ledgerAsset === 'gold' ? 'chỉ' : ledgerAsset === 'silver' ? 'lượng' : firstQ?.code.replace('FX:', '') || 'USD');
    setHUnitPrice(firstQ && firstQ.sell_price > 0 ? String(Math.round(firstQ.sell_price)) : '');
    setHDate(todayIsoDate());
    setHNote('');
    setHImageDataUrl(null);
    setHExtraTab('note');
    setShowHoldingModal(true);
  };

  const openEditHolding = (h: PreciousHoldingRecord) => {
    setEditingHolding(h);
    setHAssetType(h.asset_type);
    setHAction(h.action);
    setHQuoteCode(h.quote_code);
    setHBrandName(h.brand_name);
    setHQuantity(String(h.quantity));
    setHUnit(h.unit);
    setHUnitPrice(String(h.unit_price));
    setHDate(h.trade_date);
    setHNote(h.note || '');
    setHImageDataUrl(h.image_data_url || null);
    setHExtraTab(h.image_data_url ? 'image' : 'note');
    setShowHoldingModal(true);
  };

  const handleSaveHolding = async (e: React.FormEvent) => {
    e.preventDefault();
    const qty = Number(hQuantity);
    const price = Number(hUnitPrice);
    if (!Number.isFinite(qty) || qty <= 0) {
      notify('Số lượng phải lớn hơn 0', 'error');
      return;
    }
    if (!Number.isFinite(price) || price <= 0) {
      notify('Đơn giá phải lớn hơn 0', 'error');
      return;
    }
    const resolvedBrand = hBrandName.trim() || quoteMap.get(hQuoteCode)?.name || 'Tài sản tích lũy';
    setSavingHolding(true);
    try {
      if (editingHolding) {
        await api.updatePreciousHolding(editingHolding.id, {
          action: hAction,
          quote_code: hQuoteCode || editingHolding.quote_code,
          brand_name: resolvedBrand,
          quantity: qty,
          unit: hUnit.trim() || 'chỉ',
          unit_price: price,
          trade_date: hDate,
          note: hNote.trim() || null,
          image_data_url: hImageDataUrl,
        });
        notify('Đã cập nhật giao dịch tích lũy!');
      } else {
        await api.createPreciousHolding({
          asset_type: hAssetType,
          action: hAction,
          quote_code: hQuoteCode || `${hAssetType.toUpperCase()}:MANUAL`,
          brand_name: resolvedBrand,
          quantity: qty,
          unit: hUnit.trim() || 'chỉ',
          unit_price: price,
          trade_date: hDate,
          note: hNote.trim() || null,
          image_data_url: hImageDataUrl,
        });
        notify('Đã lưu vào sổ tích lũy!');
      }
      setShowHoldingModal(false);
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu giao dịch thất bại', 'error');
    } finally {
      setSavingHolding(false);
    }
  };

  const handleDeleteHolding = async (id: number) => {
    try {
      await api.deletePreciousHolding(id);
      notify('Đã xóa giao dịch khỏi sổ');
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xóa thất bại', 'error');
    }
  };

  const handleExportCsv = () => {
    const rows = [
      ['Ngày', 'Loại', 'Hành động', 'Thương hiệu', 'Số lượng', 'Đơn vị', 'Đơn giá (VNĐ)', 'Thành tiền (VNĐ)', 'Ghi chú'],
      ...holdings.map((h) => [
        h.trade_date,
        h.asset_type === 'gold' ? 'Vàng' : h.asset_type === 'silver' ? 'Bạc' : 'Ngoại tệ',
        h.action === 'buy' ? 'Mua' : 'Bán',
        h.brand_name,
        String(h.quantity),
        h.unit,
        String(h.unit_price),
        String(h.total_amount),
        h.note || '',
      ]),
    ];
    const csv = '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `so-vang-bac-ngoai-te-${todayIsoDate()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const openQuoteEditor = (q?: PreciousQuoteRecord) => {
    if (q) {
      setQCode(q.code);
      setQAssetType(q.asset_type);
      setQName(q.name);
      setQUnit(q.unit);
      setQBuy(String(q.buy_price));
      setQSell(String(q.sell_price));
    } else {
      setQCode('');
      setQAssetType(marketFilter === 'silver' ? 'silver' : marketFilter === 'world_fx' ? 'fx' : 'gold');
      setQName('');
      setQUnit(marketFilter === 'silver' ? 'lượng' : marketFilter === 'world_fx' ? 'VND' : 'chỉ');
      setQBuy('');
      setQSell('');
    }
    setShowQuoteModal(true);
  };

  const handleSaveManualQuote = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingQuote(true);
    try {
      await api.upsertPreciousQuote({
        code: qCode || undefined,
        asset_type: qAssetType,
        name: qName.trim(),
        unit: qUnit.trim() || 'chỉ',
        buy_price: Number(qBuy || 0),
        sell_price: Number(qSell || qBuy || 0),
      });
      notify('Đã lưu mức giá thủ công!');
      setShowQuoteModal(false);
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu giá thủ công thất bại', 'error');
    } finally {
      setSavingQuote(false);
    }
  };

  const handleSaveCron = async () => {
    const mins = toCronMinutes(cronValue, cronUnit);
    setSavingCron(true);
    try {
      await api.updateSettings({ precious_cron_minutes: mins });
      notify(mins === 0 ? 'Đã tắt cập nhật tự động' : `Đã lưu lịch cron: mỗi ${mins} phút`);
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu tần suất cron thất bại', 'error');
    } finally {
      setSavingCron(false);
    }
  };

  const handleSaveTelegramAlert = async () => {
    setSavingTg(true);
    try {
      const intervalMins = Math.max(5, toCronMinutes(tgIntervalValue, tgIntervalUnit));
      await api.updateSettings({
        precious_telegram_enabled: tgEnabled,
        precious_telegram_schedule_mode: tgScheduleMode,
        precious_telegram_start_hour: Math.min(23, Math.max(0, Math.trunc(Number(tgStartHour) || 0))),
        precious_telegram_end_hour: Math.min(23, Math.max(0, Math.trunc(Number(tgEndHour) || 0))),
        precious_telegram_interval_minutes: intervalMins,
        precious_telegram_hour: Math.min(23, Math.max(0, Math.trunc(Number(tgHour) || 0))),
        precious_telegram_minute: Math.min(59, Math.max(0, Math.trunc(Number(tgMinute) || 0))),
        precious_telegram_weekday: Math.min(6, Math.max(0, Math.trunc(Number(tgWeekday) || 0))),
        precious_telegram_monthday: Math.min(31, Math.max(1, Math.trunc(Number(tgMonthday) || 1))),
        precious_telegram_min_change_pct: Math.min(50, Math.max(0, Number(tgMinChangePct) || 0)),
        precious_telegram_quote_codes: tgQuoteCodes,
      });
      notify(tgEnabled ? 'Đã lưu cấu hình gửi biến động giá về Telegram!' : 'Đã tắt thông báo giá về Telegram');
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu cấu hình Telegram thất bại', 'error');
    } finally {
      setSavingTg(false);
    }
  };

  const handleTestTelegramAlert = async () => {
    setTestingTg(true);
    try {
      await api.updateSettings({ precious_telegram_quote_codes: tgQuoteCodes });
      const res = await api.testPreciousTelegramAlert();
      notify(`Đã gửi bản tin giá vàng/bạc tới ${res.data.chats || 1} nhóm/chat Telegram!`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi thử Telegram thất bại', 'error');
    } finally {
      setTestingTg(false);
    }
  };

  const handleToggleSource = async (src: PreciousPriceSourceRecord) => {
    try {
      await api.updatePreciousSource(src.id, { enabled: !src.enabled });
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật nguồn thất bại', 'error');
    }
  };

  const handleTestSource = async (id: number) => {
    setTestingSourceId(id);
    try {
      const res = await api.testPreciousSource(id);
      const first = res.data.quotes[0];
      notify(
        first
          ? `Test OK (${res.data.quotes.length} mục): ${first.name} — Mua ${formatPriceNumber(first.buy_price, first.unit)}`
          : 'Kết nối OK nhưng không có mục giá nào',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Test nguồn thất bại', 'error');
    } finally {
      setTestingSourceId(null);
    }
  };

  const handleCreateSource = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSource(true);
    try {
      await api.createPreciousSource({
        name: srcName.trim(),
        asset_type: srcAssetType,
        url: srcUrl.trim(),
        config: {
          item_name: srcItemName.trim() || srcName.trim(),
          unit: srcUnit.trim() || 'chỉ',
          buy_path: srcBuyPath.trim(),
          sell_path: srcSellPath.trim(),
          scale_multiplier: Number(srcScale || 1) || 1,
        },
      });
      notify('Đã thêm nguồn giá tùy chỉnh!');
      setShowSourceModal(false);
      setSrcName('');
      setSrcUrl('');
      setSrcItemName('');
      await loadOverview();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Thêm nguồn thất bại', 'error');
    } finally {
      setSavingSource(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Header panel */}
      <section className="panel">
        <div
          className="panel-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0, fontSize: '18px' }}>Sổ Vàng, Bạc &amp; Ngoại tệ</h2>
              <span className="badge badge-info">
                {overview?.cron_minutes ? `Cron: ${overview.cron_minutes} phút` : 'Cron: Tắt'}
              </span>
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', marginTop: 4 }}>
              Cập nhật thị trường gần nhất: <strong>{formatShortDate(overview?.last_sync_at)}</strong>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSyncNow()}
              disabled={syncing}
            >
              <RefreshCw size={14} className={syncing ? 'spin-icon' : ''} />
              <span>{syncing ? 'Đang cập nhật...' : 'Cập nhật giá ngay'}</span>
            </button>
          </div>
        </div>

        {/* Sub-tab switch */}
        <div
          style={{
            display: 'flex',
            gap: 8,
            padding: '0 18px 14px',
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 12,
            flexWrap: 'wrap',
          }}
        >
          <button
            type="button"
            className={`filter-chip${subTab === 'ledger' ? ' is-active' : ''}`}
            onClick={() => setSubTab('ledger')}
          >
            <Coins size={14} />
            <span>Sổ tích lũy</span>
          </button>
          <button
            type="button"
            className={`filter-chip${subTab === 'market' ? ' is-active' : ''}`}
            onClick={() => setSubTab('market')}
          >
            <Globe size={14} />
            <span>Bảng giá thị trường ({quotes.length})</span>
          </button>
          <button
            type="button"
            className={`filter-chip${subTab === 'sources' ? ' is-active' : ''}`}
            onClick={() => setSubTab('sources')}
          >
            <Settings2 size={14} />
            <span>Nguồn giá &amp; Cron ({sources.length})</span>
          </button>
        </div>
      </section>

      {loading && !overview ? (
        <div className="panel">
          <div className="panel-body">Đang tải dữ liệu Sổ Vàng &amp; Bạc...</div>
        </div>
      ) : null}

      {/* SUBTAB 1: SỔ TÍCH LŨY */}
      {subTab === 'ledger' && overview && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {(
                [
                  { id: 'gold', label: 'Vàng' },
                  { id: 'silver', label: 'Bạc' },
                  { id: 'fx', label: 'Ngoại tệ' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`filter-chip${ledgerAsset === item.id ? ' is-active' : ''}`}
                  onClick={() => setLedgerAsset(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                ref={precCsvInputRef}
                type="file"
                accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  setImportingCsv(true);
                  try {
                    let csvText = '';
                    if (file.name.toLowerCase().endsWith('.xlsx')) {
                      const sheets = await parseXlsxSheets(await file.arrayBuffer());
                      csvText = sheetsToPreciousCsv(sheets);
                    } else {
                      csvText = await file.text();
                    }
                    if (!csvText.trim()) {
                      notify('Không tìm thấy dữ liệu hợp lệ trong file', 'error');
                      return;
                    }
                    const res = await api.importPreciousHoldingsCsv(csvText);
                    notify(`Đã nhập ${res.data.imported} giao dịch vào Sổ Vàng & Bạc${res.data.skipped ? ` (bỏ qua ${res.data.skipped})` : ''}`);
                    await loadOverview();
                  } catch (err) {
                    notify(err instanceof Error ? err.message : 'Lỗi nhập file Sổ Vàng & Bạc', 'error');
                  } finally {
                    setImportingCsv(false);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={importingCsv}
                onClick={() => precCsvInputRef.current?.click()}
              >
                <Upload size={14} />
                <span>{importingCsv ? 'Đang nhập...' : 'Nhập Excel / CSV'}</span>
              </button>
              <button type="button" className="btn btn-sm" onClick={handleExportCsv}>
                <Download size={14} />
                <span>Xuất CSV</span>
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={openAddHolding}>
                <Plus size={14} />
                <span>Thêm giao dịch</span>
              </button>
            </div>
          </div>

          <section className="panel">
            <div
              className="panel-header"
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Star size={15} style={{ color: 'var(--warning, #d97706)' }} />
                <h3 className="panel-title">Theo dõi giá nhanh ({pinnedQuoteCodes.length}/5)</h3>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowPinModal(true)}
              >
                <Edit3 size={13} />
                <span>Chọn / Sắp xếp ({pinnedQuoteCodes.length}/5)</span>
              </button>
            </div>
            <div className="panel-body">
              {pinnedQuoteCodes.length === 0 ? (
                <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                  Chưa chọn mục nào để theo dõi nhanh. Bấm <strong>Chọn / Sắp xếp</strong> hoặc bấm biểu tượng ngôi sao ở Bảng giá thị trường (tối đa 5 mục).
                </div>
              ) : (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
                    gap: 10,
                  }}
                >
                  {pinnedQuoteCodes.map((code) => {
                    const q = quoteMap.get(code);
                    if (!q) return null;
                    const isWorld = q.unit === 'USD/oz' || q.unit === 'điểm';
                    return (
                      <div
                        key={code}
                        className="flat-well"
                        style={{
                          padding: '10px 12px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                          position: 'relative',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: '13px', lineHeight: 1.3 }}>
                              {q.name}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, flexWrap: 'wrap' }}>
                              <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                                {assetTypeLabel(q.asset_type)}
                              </span>
                              <span style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                                /{q.unit}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: '2px 4px', flexShrink: 0 }}
                            title="Bỏ ghim"
                            onClick={() => handleTogglePinQuote(code, true)}
                          >
                            <X size={12} />
                          </button>
                        </div>

                        {isWorld ? (
                          <div className="mono" style={{ fontSize: '14px', fontWeight: 700, color: 'var(--emerald-ink)' }}>
                            {formatPriceNumber(q.sell_price || q.buy_price, q.unit)} <span style={{ fontSize: '11px', fontWeight: 400 }}>{q.unit}</span>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: '12px' }}>
                            <div>
                              <div style={{ fontSize: '10.5px', color: 'var(--ink-muted)' }}>Mua vào</div>
                              <div className="mono" style={{ fontWeight: 700, color: 'var(--danger)' }}>
                                {formatPriceNumber(q.buy_price, q.unit)}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right' }}>
                              <div style={{ fontSize: '10.5px', color: 'var(--ink-muted)' }}>Bán ra</div>
                              <div className="mono" style={{ fontWeight: 700, color: 'var(--emerald-ink)' }}>
                                {formatPriceNumber(q.sell_price, q.unit)}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <div className="metric-strip">
            <div className="metric-cell">
              <div className="metric-label">
                <span>Tổng chi phí vốn</span>
                <Coins size={15} style={{ color: 'var(--brand)' }} aria-hidden="true" />
              </div>
              <div className="metric-value">{formatVND(activeSummary.total_cost)}</div>
              <div className="metric-foot">
                TB vốn: {activeSummary.avg_cost_price > 0 ? formatVND(activeSummary.avg_cost_price) : '—'}
              </div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Giá trị hiện tại</span>
                <Globe size={15} style={{ color: 'var(--emerald-ink)' }} aria-hidden="true" />
              </div>
              <div className="metric-value">{formatVND(activeSummary.current_value)}</div>
              <div className="metric-foot">
                TB thị trường: {activeSummary.avg_market_price > 0 ? formatVND(activeSummary.avg_market_price) : '—'}
              </div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Tổng số lượng nắm giữ</span>
                <Coins size={15} style={{ color: '#d97706' }} aria-hidden="true" />
              </div>
              <div className="metric-value">
                {activeSummary.total_quantity.toLocaleString('vi-VN')}{' '}
                {ledgerAsset === 'gold' ? 'chỉ' : ledgerAsset === 'silver' ? 'lượng' : 'đơn vị'}
              </div>
              <div className="metric-foot">
                {activeSummary.buy_count} lần mua · {activeSummary.sell_count} lần bán
              </div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Lãi / Lỗ tạm tính</span>
                {activeSummary.pnl_amount >= 0 ? (
                  <TrendingUp size={15} style={{ color: 'var(--emerald-ink)' }} aria-hidden="true" />
                ) : (
                  <TrendingDown size={15} style={{ color: 'var(--danger)' }} aria-hidden="true" />
                )}
              </div>
              <div
                className="metric-value"
                style={{ color: activeSummary.pnl_amount >= 0 ? 'var(--emerald-ink)' : 'var(--danger)' }}
              >
                {activeSummary.pnl_amount >= 0 ? '+' : ''}
                {formatVND(activeSummary.pnl_amount)}
              </div>
              <div className="metric-foot">
                <span className={`badge ${activeSummary.pnl_amount >= 0 ? 'badge-success' : 'badge-danger'}`}>
                  {activeSummary.pnl_pct >= 0 ? '+' : ''}
                  {activeSummary.pnl_pct}%
                </span>
              </div>
            </div>
          </div>

          <section className="panel">
            <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <h3 className="panel-title">Lịch sử tích lũy</h3>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  className="input"
                  style={{ width: 170 }}
                  aria-label="Sắp xếp lịch sử tích lũy"
                  value={ledgerSort}
                  onChange={(e) => setLedgerSort(e.target.value as HoldingSortMode)}
                >
                  <option value="newest">Mới nhất trước</option>
                  <option value="oldest">Cũ nhất trước</option>
                  <option value="value_desc">Giá trị cao → thấp</option>
                  <option value="qty_desc">Số lượng nhiều → ít</option>
                </select>
                <input
                  type="search"
                  className="input"
                  style={{ maxWidth: 240 }}
                  placeholder="Lọc thương hiệu, ngày, ghi chú..."
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                />
              </div>
            </div>
            <div className="panel-body">
              {filteredHoldings.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--ink-secondary)' }}>
                  Chưa có giao dịch tích lũy nào ở mục này. Bấm <strong>Thêm giao dịch</strong> để ghi nhận lô mua/bán đầu tiên.
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Ngày</th>
                        <th>Loại</th>
                        <th>Thương hiệu / Sản phẩm</th>
                        <th className="align-right">Số lượng</th>
                        <th className="align-right">{ledgerAsset === 'fx' ? 'Tỷ giá mua/bán' : 'Đơn giá mua/bán'}</th>
                        <th className="align-right">{ledgerAsset === 'fx' ? 'Tỷ giá hiện tại' : 'Giá hiện tại'}</th>
                        <th className="align-right">Thành tiền</th>
                        <th className="align-right">Tạm tính hiện tại</th>
                        <th>Ghi chú</th>
                        <th className="align-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredHoldings.map((h) => {
                        const q = quoteMap.get(h.quote_code);
                        const curUnit = q && q.buy_price > 0 ? q.buy_price : h.unit_price;
                        const curTotal = Math.round(h.quantity * curUnit);
                        const diff = curTotal - h.total_amount;
                        return (
                          <tr key={h.id} style={h.is_hidden ? { opacity: 0.5 } : undefined}>
                            <td className="mono">{h.trade_date}</td>
                            <td>
                              <span className={`badge ${h.action === 'buy' ? 'badge-info' : 'badge-warning'}`}>
                                {h.action === 'buy' ? 'Mua' : 'Bán'}
                              </span>
                            </td>
                            <td style={{ fontWeight: 600 }}>
                              <div>{h.brand_name}</div>
                              {h.linked_transaction_id ? (
                                <span className="badge badge-info" style={{ fontSize: '10.5px', marginTop: 2 }}>
                                  Liên kết GD #{h.linked_transaction_id}
                                </span>
                              ) : null}
                            </td>
                            <td className="align-right mono">
                              {h.quantity.toLocaleString('vi-VN')} {h.unit}
                            </td>
                            <td className="align-right mono">{formatVND(h.unit_price)}</td>
                            <td className="align-right mono">
                              {q && q.buy_price > 0 ? (
                                <div>
                                  <div>{formatVND(q.buy_price)}</div>
                                  {h.unit_price > 0 && (
                                    <div
                                      style={{
                                        fontSize: '11px',
                                        color: q.buy_price >= h.unit_price ? 'var(--emerald-ink)' : 'var(--danger)',
                                      }}
                                    >
                                      {q.buy_price >= h.unit_price ? '+' : ''}
                                      {(((q.buy_price - h.unit_price) / h.unit_price) * 100).toFixed(2)}%
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span style={{ color: 'var(--ink-muted)' }}>—</span>
                              )}
                            </td>
                            <td className="align-right mono">{formatVND(h.total_amount)}</td>
                            <td className="align-right mono">
                              {h.action === 'buy' ? (
                                <div>
                                  <div>{formatVND(curTotal)}</div>
                                  <div
                                    style={{
                                      fontSize: '11px',
                                      color: diff >= 0 ? 'var(--emerald-ink)' : 'var(--danger)',
                                    }}
                                  >
                                    {diff >= 0 ? '+' : ''}
                                    {formatVND(diff)}
                                  </div>
                                </div>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td style={{ color: 'var(--ink-secondary)', maxWidth: 180 }}>{h.note || '—'}</td>
                            <td className="align-right">
                              <div style={{ display: 'inline-flex', gap: 4 }}>
                                {h.image_data_url && (
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    title="Xem ảnh chứng từ"
                                    onClick={() => setPreviewImageUrl(h.image_data_url || null)}
                                  >
                                    <ImageIcon size={13} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  title={h.is_hidden ? 'Hiện lại trong tổng kết' : 'Ẩn khỏi tổng kết'}
                                  onClick={() =>
                                    void api
                                      .updatePreciousHolding(h.id, { is_hidden: !h.is_hidden })
                                      .then(() => loadOverview())
                                  }
                                >
                                  {h.is_hidden ? <EyeOff size={13} /> : <Eye size={13} />}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  title="Sửa"
                                  onClick={() => openEditHolding(h)}
                                >
                                  <Edit3 size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  title="Xóa"
                                  onClick={() => void handleDeleteHolding(h.id)}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </>
      )}

      {/* SUBTAB 2: BẢNG GIÁ THỊ TRƯỜNG */}
      {subTab === 'market' && overview && (
        <section className="panel">
          <div className="panel-header" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`filter-chip${marketFilter === 'all' ? ' is-active' : ''}`}
                  onClick={() => { setMarketFilter('all'); setMarketSource(''); }}
                >
                  Tất cả ({quotes.length})
                </button>
                <button
                  type="button"
                  className={`filter-chip${marketFilter === 'gold' ? ' is-active' : ''}`}
                  onClick={() => { setMarketFilter('gold'); setMarketSource(''); }}
                >
                  Giá vàng
                </button>
                <button
                  type="button"
                  className={`filter-chip${marketFilter === 'silver' ? ' is-active' : ''}`}
                  onClick={() => { setMarketFilter('silver'); setMarketSource(''); }}
                >
                  Giá bạc
                </button>
                <button
                  type="button"
                  className={`filter-chip${marketFilter === 'world_fx' ? ' is-active' : ''}`}
                  onClick={() => { setMarketFilter('world_fx'); setMarketSource(''); }}
                >
                  Thế giới &amp; Ngoại tệ
                </button>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => openQuoteEditor()}>
                <Plus size={14} />
                <span>Thêm giá thủ công</span>
              </button>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: '1 1 210px', minWidth: 180 }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: 10,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--ink-muted)',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  type="text"
                  className="input"
                  style={{ paddingLeft: 30, paddingRight: marketSearch ? 28 : 10 }}
                  placeholder="Tìm hãng, sản phẩm, mã..."
                  value={marketSearch}
                  onChange={(e) => setMarketSearch(e.target.value)}
                />
                {marketSearch && (
                  <button
                    type="button"
                    aria-label="Xoá tìm kiếm"
                    onClick={() => setMarketSearch('')}
                    style={{
                      position: 'absolute',
                      right: 6,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--ink-muted)',
                      cursor: 'pointer',
                      padding: 2,
                    }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <select
                className="input"
                style={{ flex: '0 1 190px', minWidth: 150 }}
                value={marketSource}
                onChange={(e) => setMarketSource(e.target.value)}
                aria-label="Lọc theo nguồn"
              >
                <option value="">Tất cả nguồn ({marketSources.length})</option>
                {marketSources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>

              <select
                className="input"
                style={{ flex: '0 1 210px', minWidth: 165 }}
                value={marketSort}
                onChange={(e) => setMarketSort(e.target.value as MarketSortMode)}
                aria-label="Sắp xếp bảng giá"
              >
                <option value="default">Sắp xếp: Mặc định</option>
                <option value="buy_desc">Giá mua cao → thấp</option>
                <option value="buy_asc">Giá mua thấp → cao</option>
                <option value="sell_asc">Giá bán thấp → cao</option>
                <option value="sell_desc">Giá bán cao → thấp</option>
                <option value="spread_asc">Chênh lệch mua/bán thấp nhất</option>
              </select>
            </div>
          </div>

          <div className="panel-body">
            {(() => {
              const errored = filteredQuotes.filter((q) => q.sync_status === 'error');
              if (errored.length === 0) return null;
              return (
                <div
                  className="flat-well"
                  style={{
                    marginBottom: 12,
                    borderColor: 'var(--danger-border)',
                    background: 'var(--danger-soft)',
                    color: 'var(--danger)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: '12.5px',
                  }}
                >
                  <AlertTriangle size={16} />
                  <span>
                    Có <strong>{errored.length}</strong> hạng mục gặp lỗi khi đồng bộ nguồn:{' '}
                    {errored.slice(0, 3).map((e) => e.name).join(', ')}
                    {errored.length > 3 ? ` và ${errored.length - 3} mục khác` : ''}.
                  </span>
                </div>
              );
            })()}
            {filteredQuotes.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '24px 12px', color: 'var(--ink-secondary)' }}>
                Chưa có dữ liệu giá. Bấm <strong>Cập nhật giá ngay</strong> ở phía trên để lấy giá mới nhất hoặc thêm giá thủ công.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Sản phẩm / Tỷ giá</th>
                      <th>Đơn vị</th>
                      <th className="align-right">Giá mua</th>
                      <th className="align-right">Giá bán</th>
                      <th>Nguồn &amp; Trạng thái</th>
                      <th>Cập nhật</th>
                      <th className="align-right">Tuỳ chỉnh</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredQuotes.map((q) => (
                      <tr key={q.code}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{q.name}</div>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                            {q.code}
                          </div>
                        </td>
                        <td>{q.unit}</td>
                        <td className="align-right mono" style={{ color: 'var(--danger)', fontWeight: 600 }}>
                          {formatPriceNumber(q.buy_price, q.unit)}
                        </td>
                        <td className="align-right mono" style={{ color: 'var(--emerald-ink)', fontWeight: 600 }}>
                          <div>{formatPriceNumber(q.sell_price, q.unit)}</div>
                          {q.asset_type !== 'world' && q.buy_price > 0 && q.sell_price > q.buy_price && (
                            <div style={{ fontSize: '10.5px', color: 'var(--ink-muted)', fontWeight: 400 }}>
                              Lệch {formatPriceNumber(q.sell_price - q.buy_price, q.unit)}
                            </div>
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className={`badge ${q.is_manual ? 'badge-warning' : 'badge-neutral'}`}>
                              {q.source_name}
                            </span>
                            {q.sync_status === 'error' ? (
                              <span
                                className="badge badge-danger"
                                title={q.sync_error || 'Lỗi cập nhật hạng mục'}
                              >
                                Lỗi
                              </span>
                            ) : !q.is_manual &&
                              overview.cron_minutes > 0 &&
                              q.updated_at &&
                              Date.now() - Date.parse(q.updated_at) > overview.cron_minutes * 2 * 60_000 ? (
                              <span className="badge badge-warning" title="Dữ liệu chưa cập nhật theo chu kỳ cron">
                                Cũ
                              </span>
                            ) : (
                              <span className="badge badge-success">OK</span>
                            )}
                          </div>
                          {q.sync_status === 'error' && q.sync_error && (
                            <div style={{ fontSize: '11px', color: 'var(--danger)', marginTop: 2 }}>
                              {q.sync_error}
                            </div>
                          )}
                        </td>
                        <td style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                          {formatShortDate(q.updated_at)}
                        </td>
                        <td className="align-right">
                          <div style={{ display: 'inline-flex', gap: 4 }}>
                            <button
                              type="button"
                              className={`btn btn-sm${pinnedQuoteCodes.includes(q.code) ? ' btn-primary' : ''}`}
                              title={pinnedQuoteCodes.includes(q.code) ? 'Bỏ ghim khỏi trang Sổ' : 'Ghim ra trang Sổ (tối đa 5)'}
                              onClick={() => handleTogglePinQuote(q.code, true)}
                            >
                              <Star size={13} fill={pinnedQuoteCodes.includes(q.code) ? 'currentColor' : 'none'} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="Chỉnh sửa giá"
                              onClick={() => openQuoteEditor(q)}
                            >
                              <Edit3 size={13} />
                            </button>
                            {q.is_manual && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                title="Xóa giá thủ công"
                                onClick={() => void api.deletePreciousQuote(q.code).then(() => loadOverview())}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* SUBTAB 3: NGUỒN GIÁ & CRON */}
      {subTab === 'sources' && overview && (
        <>
          <section className="panel">
            <div className="panel-header">
              <h3 className="panel-title">Tần suất tự động cập nhật (Cron)</h3>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)', maxWidth: 520 }}>
                  Worker chạy lịch nền mỗi 5 phút và sẽ tự động đồng bộ giá vàng, bạc, ngoại tệ khi đến chu kỳ bạn chọn bên dưới (từ 5 phút đến 24 giờ, đặt <strong>0</strong> để tắt).
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="number"
                    min={0}
                    max={cronUnit === 'hours' ? 24 : 1440}
                    className="input mono"
                    style={{ width: 88, textAlign: 'right' }}
                    value={cronValue}
                    onChange={(e) => setCronValue(e.target.value)}
                    aria-label="Chu kỳ cập nhật giá"
                  />
                  <select
                    className="input"
                    style={{ width: 96 }}
                    value={cronUnit}
                    onChange={(e) => setCronUnit(e.target.value as CronUnit)}
                    aria-label="Đơn vị chu kỳ cron"
                  >
                    <option value="minutes">Phút</option>
                    <option value="hours">Giờ</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void handleSaveCron()}
                    disabled={savingCron}
                  >
                    {savingCron ? 'Đang lưu...' : 'Lưu Cron'}
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {[
                  { mins: 0, v: '0', u: 'minutes' as CronUnit, label: 'Tắt' },
                  { mins: 5, v: '5', u: 'minutes' as CronUnit, label: '5 phút' },
                  { mins: 15, v: '15', u: 'minutes' as CronUnit, label: '15 phút' },
                  { mins: 30, v: '30', u: 'minutes' as CronUnit, label: '30 phút (Mặc định)' },
                  { mins: 60, v: '1', u: 'hours' as CronUnit, label: '1 giờ' },
                  { mins: 180, v: '3', u: 'hours' as CronUnit, label: '3 giờ' },
                  { mins: 360, v: '6', u: 'hours' as CronUnit, label: '6 giờ' },
                  { mins: 1440, v: '24', u: 'hours' as CronUnit, label: '24 giờ' },
                ].map((p) => {
                  const active = toCronMinutes(cronValue, cronUnit) === p.mins;
                  return (
                    <button
                      key={p.mins}
                      type="button"
                      className={`filter-chip${active ? ' is-active' : ''}`}
                      onClick={() => {
                        setCronValue(p.v);
                        setCronUnit(p.u);
                      }}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Bell size={16} />
                <h3 className="panel-title">Thông báo biến động giá về Telegram</h3>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleTestTelegramAlert()}
                  disabled={testingTg}
                >
                  {testingTg ? 'Đang gửi...' : 'Gửi thử ngay'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void handleSaveTelegramAlert()}
                  disabled={savingTg}
                >
                  {savingTg ? 'Đang lưu...' : 'Lưu cấu hình Telegram'}
                </button>
              </div>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <label className="switch-row" style={{ cursor: 'pointer' }}>
                <div className="switch-copy">
                  <strong>Bật gửi biến động giá Vàng · Bạc · Ngoại tệ về Telegram</strong>
                  <span>Dùng Bot Token &amp; Chat ID đã cấu hình trong Cài đặt → Telegram.</span>
                </div>
                <input
                  type="checkbox"
                  checked={tgEnabled}
                  onChange={(e) => setTgEnabled(e.target.checked)}
                />
              </label>

              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Chế độ lịch gửi (giờ VN)</span>
                  <select
                    className="input"
                    value={tgScheduleMode}
                    onChange={(e) => setTgScheduleMode(e.target.value as TgScheduleMode)}
                  >
                    <option value="interval">Lặp theo chu kỳ (phút/giờ)</option>
                    <option value="hourly">Mỗi giờ lúc :phút</option>
                    <option value="daily">Mỗi ngày lúc HH:mm</option>
                    <option value="weekly">Mỗi tuần vào Thứ ... lúc HH:mm</option>
                    <option value="monthly">Mỗi tháng vào ngày ... lúc HH:mm</option>
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">Ngưỡng biến động tối thiểu (%)</span>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="50"
                    className="input mono"
                    value={tgMinChangePct}
                    onChange={(e) => setTgMinChangePct(e.target.value)}
                    title="Đặt 0 để luôn gửi bản tin theo lịch; đặt > 0 để chỉ báo khi có mã biến động đạt ngưỡng %"
                  />
                </label>
              </div>

              <div className="form-grid">
                {(tgScheduleMode === 'interval' || tgScheduleMode === 'hourly') && (
                  <>
                    <label className="field">
                      <span className="field-label">Từ giờ (giờ VN)</span>
                      <select className="input" value={tgStartHour} onChange={(e) => setTgStartHour(e.target.value)}>
                        {Array.from({ length: 24 }, (_, i) => (
                          <option key={i} value={String(i)}>
                            {String(i).padStart(2, '0')}:00
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">Đến giờ (giờ VN)</span>
                      <select className="input" value={tgEndHour} onChange={(e) => setTgEndHour(e.target.value)}>
                        {Array.from({ length: 24 }, (_, i) => (
                          <option key={i} value={String(i)}>
                            {String(i).padStart(2, '0')}:59
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}

                {tgScheduleMode === 'interval' && (
                  <label className="field">
                    <span className="field-label">Chu kỳ gửi</span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="number"
                        min={tgIntervalUnit === 'hours' ? 1 : 5}
                        max={tgIntervalUnit === 'hours' ? 24 : 1440}
                        className="input mono"
                        style={{ width: 84, textAlign: 'right' }}
                        value={tgIntervalValue}
                        onChange={(e) => setTgIntervalValue(e.target.value)}
                      />
                      <select
                        className="input"
                        value={tgIntervalUnit}
                        onChange={(e) => setTgIntervalUnit(e.target.value as CronUnit)}
                      >
                        <option value="minutes">Phút</option>
                        <option value="hours">Giờ</option>
                      </select>
                    </div>
                  </label>
                )}

                {tgScheduleMode === 'weekly' && (
                  <label className="field">
                    <span className="field-label">Ngày trong tuần</span>
                    <select className="input" value={tgWeekday} onChange={(e) => setTgWeekday(e.target.value)}>
                      <option value="1">Thứ 2</option>
                      <option value="2">Thứ 3</option>
                      <option value="3">Thứ 4</option>
                      <option value="4">Thứ 5</option>
                      <option value="5">Thứ 6</option>
                      <option value="6">Thứ 7</option>
                      <option value="0">Chủ nhật</option>
                    </select>
                  </label>
                )}

                {tgScheduleMode === 'monthly' && (
                  <label className="field">
                    <span className="field-label">Ngày trong tháng</span>
                    <select className="input" value={tgMonthday} onChange={(e) => setTgMonthday(e.target.value)}>
                      {Array.from({ length: 31 }, (_, i) => (
                        <option key={i + 1} value={String(i + 1)}>
                          Ngày {String(i + 1).padStart(2, '0')}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {(tgScheduleMode === 'daily' || tgScheduleMode === 'weekly' || tgScheduleMode === 'monthly') && (
                  <label className="field">
                    <span className="field-label">Giờ gửi (giờ VN)</span>
                    <select className="input" value={tgHour} onChange={(e) => setTgHour(e.target.value)}>
                      {Array.from({ length: 24 }, (_, i) => (
                        <option key={i} value={String(i)}>
                          {String(i).padStart(2, '0')} giờ
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {tgScheduleMode !== 'interval' && (
                  <label className="field">
                    <span className="field-label">Phút (bước 5 phút)</span>
                    <select className="input" value={tgMinute} onChange={(e) => setTgMinute(e.target.value)}>
                      {Array.from({ length: 12 }, (_, i) => i * 5).map((m) => (
                        <option key={m} value={String(m)}>
                          :{String(m).padStart(2, '0')}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div
                className="flat-well"
                style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12 }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <strong style={{ fontSize: '13.5px' }}>Chọn hạng mục &amp; sắp xếp thứ tự trong tin nhắn</strong>
                    <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                      {tgQuoteCodes.length > 0
                        ? `Đang chọn ${tgQuoteCodes.length} hạng mục theo đúng thứ tự bên dưới.`
                        : 'Đang dùng danh sách mặc định (mã đang nắm giữ + mã phổ biến). Chọn các mục bên dưới để tuỳ chỉnh.'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        const groupCodes = tgPickerQuotes.map((q) => q.code);
                        setTgQuoteCodes((prev) => Array.from(new Set([...prev, ...groupCodes])));
                      }}
                      disabled={tgPickerQuotes.length === 0}
                    >
                      + Chọn hết đang lọc
                    </button>
                    {tgQuoteCodes.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setTgQuoteCodes([])}
                      >
                        Dùng mặc định
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  {(
                    [
                      ['all', 'Tất cả'],
                      ['gold', 'Vàng'],
                      ['silver', 'Bạc'],
                      ['fx', 'Ngoại tệ'],
                      ['world', 'Thế giới'],
                    ] as const
                  ).map(([grp, label]) => (
                    <button
                      key={grp}
                      type="button"
                      className={`filter-chip${tgQuoteGroup === grp ? ' is-active' : ''}`}
                      onClick={() => setTgQuoteGroup(grp)}
                    >
                      {label}
                    </button>
                  ))}
                  <input
                    type="text"
                    className="input"
                    style={{ flex: '1 1 180px', minWidth: 150, padding: '6px 10px', fontSize: '12.5px' }}
                    placeholder="Lọc tên hạng mục..."
                    value={tgQuoteSearch}
                    onChange={(e) => setTgQuoteSearch(e.target.value)}
                  />
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))',
                    gap: 12,
                  }}
                >
                  <div
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 10,
                      padding: 8,
                      maxHeight: 260,
                      overflowY: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      background: 'var(--bg-surface)',
                    }}
                  >
                    <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--ink-secondary)', padding: '2px 4px' }}>
                      Kho hạng mục ({tgPickerQuotes.length})
                    </div>
                    {tgPickerQuotes.length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--ink-muted)', padding: 8 }}>
                        Không có hạng mục phù hợp.
                      </div>
                    ) : (
                      tgPickerQuotes.map((q) => {
                        const checked = tgQuoteCodes.includes(q.code);
                        return (
                          <label
                            key={q.code}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              padding: '5px 8px',
                              borderRadius: 8,
                              cursor: 'pointer',
                              background: checked ? 'var(--accent-soft)' : 'transparent',
                              fontSize: '12.5px',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleTgQuote(q.code)}
                              />
                              <span style={{ fontWeight: checked ? 600 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {q.name}
                              </span>
                            </div>
                            <span className="badge badge-neutral" style={{ flexShrink: 0, fontSize: '10.5px' }}>
                              {assetTypeLabel(q.asset_type)}
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>

                  <div
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 10,
                      padding: 8,
                      maxHeight: 260,
                      overflowY: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      background: 'var(--bg-surface)',
                    }}
                  >
                    <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--ink-secondary)', padding: '2px 4px' }}>
                      Thứ tự trong tin nhắn ({tgQuoteCodes.length})
                    </div>
                    {tgQuoteCodes.length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--ink-muted)', padding: 8, lineHeight: 1.45 }}>
                        Chưa chọn mục riêng. Hệ thống sẽ tự gửi các mã bạn đang giữ trong Sổ cộng với các mã phổ biến (tối đa 12 mục).
                      </div>
                    ) : (
                      tgQuoteCodes.map((code, idx) => {
                        const q = quoteMap.get(code);
                        const isDragging = dragTgIndex === idx;
                        const isDragOver = dragOverTgIndex === idx && dragTgIndex !== idx;
                        return (
                          <div
                            key={code}
                            draggable
                            onDragStart={() => setDragTgIndex(idx)}
                            onDragOver={(e) => {
                              e.preventDefault();
                              if (dragOverTgIndex !== idx) setDragOverTgIndex(idx);
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              if (dragTgIndex !== null && dragTgIndex !== idx) {
                                setTgQuoteCodes((prev) => reorderArray(prev, dragTgIndex, idx));
                              }
                              setDragTgIndex(null);
                              setDragOverTgIndex(null);
                            }}
                            onDragEnd={() => {
                              setDragTgIndex(null);
                              setDragOverTgIndex(null);
                            }}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 6,
                              padding: '5px 8px',
                              borderRadius: 8,
                              background: isDragging ? 'var(--accent-soft)' : 'var(--bg-muted)',
                              border: isDragOver ? '1px dashed var(--accent)' : '1px solid transparent',
                              opacity: isDragging ? 0.65 : 1,
                              cursor: 'grab',
                              fontSize: '12.5px',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              <GripVertical size={14} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', width: 20 }}>
                                {idx + 1}.
                              </span>
                              <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {q ? q.name : code}
                              </span>
                              {q && (
                                <span className="badge badge-neutral" style={{ flexShrink: 0, fontSize: '10px' }}>
                                  {assetTypeLabel(q.asset_type)}
                                </span>
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: 2, flexShrink: 0 }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ padding: '2px 5px' }}
                                title="Đưa lên"
                                disabled={idx === 0}
                                onClick={() => moveTgQuote(idx, -1)}
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ padding: '2px 5px' }}
                                title="Đưa xuống"
                                disabled={idx === tgQuoteCodes.length - 1}
                                onClick={() => moveTgQuote(idx, 1)}
                              >
                                <ArrowDown size={12} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ padding: '2px 5px', color: 'var(--danger)' }}
                                title="Bỏ chọn"
                                onClick={() => toggleTgQuote(code)}
                              >
                                <X size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <h3 className="panel-title">Danh sách nguồn dữ liệu giá</h3>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowSourceModal(true)}>
                <Plus size={14} />
                <span>Thêm nguồn JSON/API</span>
              </button>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {sources.map((src) => (
                <div
                  key={src.id}
                  className="flat-well"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
                >
                  <div style={{ flex: '1 1 280px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong>{src.name}</strong>
                      <span className="badge badge-neutral">{src.asset_type.toUpperCase()}</span>
                      {src.last_status === 'ok' && <span className="badge badge-success">OK</span>}
                      {src.last_status === 'error' && (
                        <span className="badge badge-danger" title={src.last_error || ''}>
                          Lỗi
                        </span>
                      )}
                    </div>
                    <div className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)', wordBreak: 'break-all', marginTop: 3 }}>
                      {src.url}
                    </div>
                    {src.last_error && (
                      <div style={{ fontSize: '11.5px', color: 'var(--danger)', marginTop: 2 }}>{src.last_error}</div>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={testingSourceId === src.id}
                      onClick={() => void handleTestSource(src.id)}
                    >
                      {testingSourceId === src.id ? 'Đang test...' : 'Test'}
                    </button>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: '12.5px' }}>
                      <input
                        type="checkbox"
                        checked={src.enabled}
                        onChange={() => void handleToggleSource(src)}
                      />
                      <span>Bật</span>
                    </label>
                    {src.source_kind === 'custom_json' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="Xóa nguồn tùy chỉnh"
                        onClick={() => void api.deletePreciousSource(src.id).then(() => loadOverview())}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      {/* MODAL: THÊM / SỬA GIAO DỊCH TÍCH LŨY */}
      {showHoldingModal && (
        <div className="modal-backdrop" onClick={() => setShowHoldingModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 480 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0 }}>{editingHolding ? 'Sửa giao dịch tích lũy' : 'Thêm giao dịch tích lũy'}</h3>
            </div>
            <form onSubmit={(e) => void handleSaveHolding(e)} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Loại tài sản</span>
                  <select
                    className="input"
                    value={hAssetType}
                    disabled={Boolean(editingHolding)}
                    onChange={(e) => {
                      const next = e.target.value as 'gold' | 'silver' | 'fx';
                      setHAssetType(next);
                      const first = quotes.find((q) => q.asset_type === next);
                      setHQuoteCode(first?.code || '');
                      setHBrandName(first?.name || '');
                      setHUnit(next === 'gold' ? 'chỉ' : next === 'silver' ? 'lượng' : 'USD');
                      if (first && first.sell_price > 0) setHUnitPrice(String(Math.round(first.sell_price)));
                    }}
                  >
                    <option value="gold">Vàng</option>
                    <option value="silver">Bạc</option>
                    <option value="fx">Ngoại tệ</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Loại giao dịch</span>
                  <select className="input" value={hAction} onChange={(e) => setHAction(e.target.value as PreciousTradeAction)}>
                    <option value="buy">Mua tích lũy</option>
                    <option value="sell">Bán chốt lời / giảm bớt</option>
                  </select>
                </label>
              </div>

              <label className="field">
                <span className="field-label">Thương hiệu / Mã đối chiếu giá</span>
                <select
                  className="input"
                  value={hQuoteCode}
                  onChange={(e) => {
                    const code = e.target.value;
                    setHQuoteCode(code);
                    const found = quoteMap.get(code);
                    if (found) {
                      setHBrandName(found.name);
                      setHUnit(found.unit === 'VND' ? found.code.replace('FX:', '') : found.unit);
                    }
                  }}
                >
                  <option value="">-- Nhập thương hiệu tùy chọn --</option>
                  {quotesForHoldingAsset.map((q) => (
                    <option key={q.code} value={q.code}>
                      {q.name} ({formatPriceNumber(q.sell_price, q.unit)})
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">Tên hiển thị</span>
                <input
                  className="input"
                  required
                  value={hBrandName}
                  onChange={(e) => setHBrandName(e.target.value)}
                  placeholder="Ví dụ: Vàng nhẫn SJC 9999"
                />
              </label>

              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Ngày giao dịch</span>
                  <input type="date" className="input" required value={hDate} onChange={(e) => setHDate(e.target.value)} />
                </label>
                <div className="form-grid">
                  <label className="field">
                    <span className="field-label">Số lượng</span>
                    <input
                      type="number"
                      step="any"
                      min="0.0001"
                      className="input mono"
                      required
                      value={hQuantity}
                      onChange={(e) => setHQuantity(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Đơn vị</span>
                    <input className="input" required value={hUnit} onChange={(e) => setHUnit(e.target.value)} />
                  </label>
                </div>
              </div>

              <label className="field">
                <span className="field-label">Đơn giá (VNĐ / {hUnit || 'đơn vị'})</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    type="number"
                    step="any"
                    min="1"
                    className="input mono"
                    required
                    value={hUnitPrice}
                    onChange={(e) => setHUnitPrice(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      const q = quoteMap.get(hQuoteCode);
                      if (!q) {
                        notify('Hãy chọn mã đối chiếu giá trước hoặc cập nhật bảng giá', 'info');
                        return;
                      }
                      const p = hAction === 'sell' ? q.buy_price || q.sell_price : q.sell_price || q.buy_price;
                      setHUnitPrice(String(Math.round(p)));
                    }}
                  >
                    Giá hiện tại
                  </button>
                </div>
              </label>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className={`filter-chip${hExtraTab === 'note' ? ' is-active' : ''}`}
                    onClick={() => setHExtraTab('note')}
                  >
                    Ghi chú
                  </button>
                  <button
                    type="button"
                    className={`filter-chip${hExtraTab === 'image' ? ' is-active' : ''}`}
                    onClick={() => setHExtraTab('image')}
                  >
                    Hình ảnh {hImageDataUrl ? '✓' : ''}
                  </button>
                </div>
                {hExtraTab === 'note' ? (
                  <textarea
                    className="textarea"
                    rows={2}
                    value={hNote}
                    onChange={(e) => setHNote(e.target.value)}
                    placeholder="Ghi chú về tích lũy, nơi mua, số hóa đơn (tùy chọn)"
                  />
                ) : (
                  <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        void compressImageFileToDataUrl(file)
                          .then((dataUrl) => setHImageDataUrl(dataUrl))
                          .catch((err) => notify(err instanceof Error ? err.message : 'Lỗi tải ảnh', 'error'));
                      }}
                    />
                    {hImageDataUrl && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <img
                          src={hImageDataUrl}
                          alt="Ảnh chứng từ"
                          style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8, border: '1px solid var(--border-subtle)' }}
                        />
                        <button type="button" className="btn btn-sm" onClick={() => setHImageDataUrl(null)}>
                          Xóa ảnh
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn" onClick={() => setShowHoldingModal(false)}>
                  Hủy
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingHolding}>
                  {savingHolding ? 'Đang lưu...' : 'Lưu'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: THÊM / SỬA GIÁ THỦ CÔNG */}
      {showQuoteModal && (
        <div className="modal-backdrop" onClick={() => setShowQuoteModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 440 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0 }}>{qCode ? 'Chỉnh sửa giá thủ công' : 'Thêm giá vàng / bạc / ngoại tệ thủ công'}</h3>
            </div>
            <form onSubmit={(e) => void handleSaveManualQuote(e)} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Nhóm</span>
                  <select className="input" value={qAssetType} onChange={(e) => setQAssetType(e.target.value as PreciousAssetType)}>
                    <option value="gold">Vàng</option>
                    <option value="silver">Bạc</option>
                    <option value="fx">Ngoại tệ</option>
                    <option value="world">Thế giới</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Đơn vị</span>
                  <input className="input" required value={qUnit} onChange={(e) => setQUnit(e.target.value)} placeholder="chỉ / lượng / VND" />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Tên sản phẩm / tỷ giá</span>
                <input className="input" required value={qName} onChange={(e) => setQName(e.target.value)} placeholder="VD: Tỷ giá USD chợ đen / Bạc Phú Quý 1 Lượng" />
              </label>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Giá mua vào</span>
                  <input type="number" step="any" min="0" className="input mono" required value={qBuy} onChange={(e) => setQBuy(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">Giá bán ra</span>
                  <input type="number" step="any" min="0" className="input mono" required value={qSell} onChange={(e) => setQSell(e.target.value)} />
                </label>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setShowQuoteModal(false)}>Hủy</button>
                <button type="submit" className="btn btn-primary" disabled={savingQuote}>
                  {savingQuote ? 'Đang lưu...' : 'Lưu'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: THÊM NGUỒN JSON/API TÙY CHỈNH */}
      {showSourceModal && (
        <div className="modal-backdrop" onClick={() => setShowSourceModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 480 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0 }}>Thêm nguồn JSON / API tùy chỉnh</h3>
            </div>
            <form onSubmit={(e) => void handleCreateSource(e)} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Tên nguồn</span>
                  <input className="input" required value={srcName} onChange={(e) => setSrcName(e.target.value)} placeholder="VD: Giá bạc Phú Quý" />
                </label>
                <label className="field">
                  <span className="field-label">Nhóm tài sản</span>
                  <select className="input" value={srcAssetType} onChange={(e) => setSrcAssetType(e.target.value as PreciousAssetType)}>
                    <option value="gold">Vàng</option>
                    <option value="silver">Bạc</option>
                    <option value="fx">Ngoại tệ</option>
                    <option value="world">Thế giới</option>
                  </select>
                </label>
              </div>
              <label className="field">
                <span className="field-label">URL API (HTTPS)</span>
                <input className="input mono" required value={srcUrl} onChange={(e) => setSrcUrl(e.target.value)} placeholder="https://example.com/api/price" />
              </label>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Tên hiển thị trên bảng giá</span>
                  <input className="input" value={srcItemName} onChange={(e) => setSrcItemName(e.target.value)} placeholder="VD: Bạc Phú Quý 1 Lượng" />
                </label>
                <label className="field">
                  <span className="field-label">Đơn vị</span>
                  <input className="input" value={srcUnit} onChange={(e) => setSrcUnit(e.target.value)} placeholder="chỉ / lượng / VND" />
                </label>
              </div>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">JSON path giá mua</span>
                  <input className="input mono" required value={srcBuyPath} onChange={(e) => setSrcBuyPath(e.target.value)} placeholder="buy hoặc data.0.buy" />
                </label>
                <label className="field">
                  <span className="field-label">JSON path giá bán</span>
                  <input className="input mono" value={srcSellPath} onChange={(e) => setSrcSellPath(e.target.value)} placeholder="sell hoặc data.0.sell" />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Hệ số quy đổi (mặc định 1; nhập 0.1 nếu API trả giá/lượng)</span>
                <input type="number" step="any" min="0.0001" className="input mono" value={srcScale} onChange={(e) => setSrcScale(e.target.value)} />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setShowSourceModal(false)}>Hủy</button>
                <button type="submit" className="btn btn-primary" disabled={savingSource}>
                  {savingSource ? 'Đang lưu...' : 'Thêm nguồn'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* MODAL: CHỌN TỐI ĐA 5 MỤC HIỂN THỊ NGOÀI TRANG SỔ */}
      {showPinModal && (
        <div className="modal-backdrop" onClick={() => setShowPinModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 680 }}>
            <div className="modal-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Chọn mục theo dõi ngoài trang Sổ ({pinnedQuoteCodes.length}/5)</h3>
              <button type="button" className="btn btn-sm" onClick={() => setShowPinModal(false)}>
                <X size={14} />
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {(
                  [
                    ['all', 'Tất cả'],
                    ['gold', 'Vàng'],
                    ['silver', 'Bạc'],
                    ['fx', 'Ngoại tệ'],
                    ['world', 'Thế giới'],
                  ] as const
                ).map(([grp, label]) => (
                  <button
                    key={grp}
                    type="button"
                    className={`filter-chip${pinGroup === grp ? ' is-active' : ''}`}
                    onClick={() => setPinGroup(grp)}
                  >
                    {label}
                  </button>
                ))}
                <input
                  type="text"
                  className="input"
                  style={{ flex: '1 1 180px', minWidth: 150, padding: '6px 10px', fontSize: '12.5px' }}
                  placeholder="Tìm tên sản phẩm, hãng..."
                  value={pinSearch}
                  onChange={(e) => setPinSearch(e.target.value)}
                />
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 10,
                    padding: 8,
                    maxHeight: 280,
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--ink-secondary)', padding: '2px 4px' }}>
                    Danh mục ({pinPickerQuotes.length})
                  </div>
                  {pinPickerQuotes.map((q) => {
                    const checked = pinnedQuoteCodes.includes(q.code);
                    return (
                      <label
                        key={q.code}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          padding: '5px 8px',
                          borderRadius: 8,
                          cursor: 'pointer',
                          background: checked ? 'var(--accent-soft)' : 'transparent',
                          fontSize: '12.5px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleTogglePinQuote(q.code, false)}
                          />
                          <span style={{ fontWeight: checked ? 600 : 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {q.name}
                          </span>
                        </div>
                        <span className="badge badge-neutral" style={{ flexShrink: 0, fontSize: '10.5px' }}>
                          {assetTypeLabel(q.asset_type)}
                        </span>
                      </label>
                    );
                  })}
                </div>

                <div
                  style={{
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 10,
                    padding: 8,
                    maxHeight: 280,
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--ink-secondary)', padding: '2px 4px' }}>
                    Kéo thả sắp xếp ({pinnedQuoteCodes.length}/5)
                  </div>
                  {pinnedQuoteCodes.length === 0 ? (
                    <div style={{ fontSize: '12px', color: 'var(--ink-muted)', padding: 8 }}>
                      Chọn tối đa 5 mục bên trái để ghim ra trang Sổ.
                    </div>
                  ) : (
                    pinnedQuoteCodes.map((code, idx) => {
                      const q = quoteMap.get(code);
                      const isDragging = dragPinIndex === idx;
                      const isDragOver = dragOverPinIndex === idx && dragPinIndex !== idx;
                      return (
                        <div
                          key={code}
                          draggable
                          onDragStart={() => setDragPinIndex(idx)}
                          onDragOver={(e) => {
                            e.preventDefault();
                            if (dragOverPinIndex !== idx) setDragOverPinIndex(idx);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            if (dragPinIndex !== null && dragPinIndex !== idx) {
                              setPinnedQuoteCodes((prev) => reorderArray(prev, dragPinIndex, idx));
                            }
                            setDragPinIndex(null);
                            setDragOverPinIndex(null);
                          }}
                          onDragEnd={() => {
                            setDragPinIndex(null);
                            setDragOverPinIndex(null);
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 6,
                            padding: '5px 8px',
                            borderRadius: 8,
                            background: isDragging ? 'var(--accent-soft)' : 'var(--bg-muted)',
                            border: isDragOver ? '1px dashed var(--accent)' : '1px solid transparent',
                            cursor: 'grab',
                            fontSize: '12.5px',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <GripVertical size={14} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} />
                            <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)', width: 18 }}>
                              {idx + 1}.
                            </span>
                            <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {q ? q.name : code}
                            </span>
                          </div>
                          <div style={{ display: 'flex', gap: 2, flexShrink: 0 }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: '2px 5px' }}
                              disabled={idx === 0}
                              onClick={() => setPinnedQuoteCodes((prev) => reorderArray(prev, idx, idx - 1))}
                            >
                              <ArrowUp size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: '2px 5px' }}
                              disabled={idx === pinnedQuoteCodes.length - 1}
                              onClick={() => setPinnedQuoteCodes((prev) => reorderArray(prev, idx, idx + 1))}
                            >
                              <ArrowDown size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: '2px 5px', color: 'var(--danger)' }}
                              onClick={() => setPinnedQuoteCodes((prev) => prev.filter((c) => c !== code))}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPinnedQuoteCodes([])}
                  disabled={pinnedQuoteCodes.length === 0}
                >
                  Xoá hết
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn" onClick={() => setShowPinModal(false)}>
                    Đóng
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={savingPins}
                    onClick={async () => {
                      await persistPinnedCodes(pinnedQuoteCodes, 'Đã lưu các mục theo dõi ngoài trang Sổ!');
                      setShowPinModal(false);
                    }}
                  >
                    {savingPins ? 'Đang lưu...' : 'Lưu hiển thị'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {previewImageUrl && (
        <div className="modal-backdrop" onClick={() => setPreviewImageUrl(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0 }}>Ảnh chứng từ / sản phẩm</h3>
            </div>
            <div className="modal-body" style={{ textAlign: 'center' }}>
              <img src={previewImageUrl} alt="Ảnh chứng từ" style={{ maxWidth: '100%', borderRadius: 10 }} />
              <div style={{ marginTop: 12 }}>
                <button type="button" className="btn" onClick={() => setPreviewImageUrl(null)}>
                  Đóng
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
