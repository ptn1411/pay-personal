import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  Menu,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  DEFAULT_MOBILE_QUICK_NAV,
  MAX_MOBILE_QUICK_NAV_ALIAS_LEN,
  MAX_MOBILE_QUICK_NAV_ITEMS,
  MOBILE_QUICK_NAV_OPTIONS,
  moveMobileQuickNavItem,
  normalizeMobileQuickNav,
  resolveMobileQuickNavLabel,
  type MobileQuickNavItem,
  type MobileQuickNavTabId,
} from '../../shared/mobile-quick-nav';
import { api } from '../api';
import { useToast } from './Toast';

interface MobileQuickNavModalProps {
  open: boolean;
  items: MobileQuickNavItem[];
  onClose: () => void;
  onSaved: (next: MobileQuickNavItem[]) => void;
}

export function MobileQuickNavModal({ open, items, onClose, onSaved }: MobileQuickNavModalProps) {
  const { notify } = useToast();
  const [draft, setDraft] = useState<MobileQuickNavItem[]>(() => normalizeMobileQuickNav(items));
  const [saving, setSaving] = useState(false);
  const [draggedId, setDraggedId] = useState<MobileQuickNavTabId | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(normalizeMobileQuickNav(items));
    }
  }, [open, items]);

  if (!open) return null;

  const selectedIds = new Set(draft.map((i) => i.id));
  const availableOptions = MOBILE_QUICK_NAV_OPTIONS.filter((o) => !selectedIds.has(o.id));
  const canAddMore = draft.length < MAX_MOBILE_QUICK_NAV_ITEMS;

  const handleSave = async () => {
    const clean = normalizeMobileQuickNav(draft);
    setSaving(true);
    try {
      try {
        window.localStorage.setItem('pp_mobile_quick_nav', JSON.stringify(clean));
      } catch {
        // ignore
      }
      await api.updateSettings({ mobile_quick_nav: clean });
      onSaved(clean);
      onClose();
      notify('Đã lưu thanh điều hướng nhanh (đồng bộ đa thiết bị)');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể lưu thanh điều hướng nhanh', 'error');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 540 }}>
        <div className="modal-header">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <SlidersHorizontal size={16} aria-hidden="true" />
            <span>Tuỳ chỉnh thanh nhanh bên dưới</span>
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={saving}
            onClick={onClose}
            aria-label="Đóng"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.45 }}>
            Chọn tối đa <strong>{MAX_MOBILE_QUICK_NAV_ITEMS} chức năng</strong> hiển thị ở thanh đáy điện thoại (nút <strong>Menu</strong> luôn được giữ ở cuối). Bạn có thể kéo thả hoặc bấm ▲ / ▼ để sắp xếp và đặt tên hiển thị ngắn gọn.
          </div>

          {/* Live Preview */}
          <div
            className="flat-well"
            style={{
              padding: '8px 10px',
              display: 'grid',
              gridTemplateColumns: `repeat(${draft.length + 1}, minmax(0, 1fr))`,
              gap: 4,
              textAlign: 'center',
              background: 'var(--bg-surface)',
            }}
            aria-label="Xem trước thanh điều hướng nhanh"
          >
            {draft.map((item) => (
              <div
                key={item.id}
                style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  color: 'var(--brand-ink)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  padding: '4px 2px',
                  borderRadius: 6,
                  background: 'var(--brand-soft)',
                }}
              >
                {resolveMobileQuickNavLabel(item)}
              </div>
            ))}
            <div
              style={{
                fontSize: '11px',
                fontWeight: 600,
                color: 'var(--ink-muted)',
                padding: '4px 2px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 3,
              }}
            >
              <Menu size={11} aria-hidden="true" />
              <span>Menu</span>
            </div>
          </div>

          {/* Selected items list */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
              Đang hiển thị ({draft.length}/{MAX_MOBILE_QUICK_NAV_ITEMS})
            </div>
            {draft.map((item, idx) => {
              const opt = MOBILE_QUICK_NAV_OPTIONS.find((o) => o.id === item.id);
              if (!opt) return null;
              return (
                <div
                  key={item.id}
                  draggable
                  onDragStart={() => setDraggedId(item.id)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (!draggedId || draggedId === item.id) return;
                    const fromIdx = draft.findIndex((x) => x.id === draggedId);
                    const toIdx = draft.findIndex((x) => x.id === item.id);
                    if (fromIdx >= 0 && toIdx >= 0) {
                      setDraft((prev) => moveMobileQuickNavItem(prev, fromIdx, toIdx));
                    }
                    setDraggedId(null);
                  }}
                  onDragEnd={() => setDraggedId(null)}
                  className="flat-well"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '8px 10px',
                    cursor: 'grab',
                    flexWrap: 'wrap',
                    borderColor: draggedId === item.id ? 'var(--brand-border)' : undefined,
                  }}
                >
                  <GripVertical size={14} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} aria-hidden="true" />
                  <div style={{ flex: '1 1 130px', minWidth: 0 }}>
                    <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
                      {idx + 1}. {opt.fullLabel}
                    </div>
                  </div>
                  <input
                    type="text"
                    className="input"
                    maxLength={MAX_MOBILE_QUICK_NAV_ALIAS_LEN}
                    placeholder={opt.defaultAlias}
                    value={item.alias || ''}
                    aria-label={`Tên rút gọn cho ${opt.fullLabel}`}
                    style={{
                      width: 120,
                      padding: '4px 8px',
                      minHeight: 30,
                      fontSize: '13px',
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraft((prev) =>
                        prev.map((x) => (x.id === item.id ? { ...x, alias: val } : x)),
                      );
                    }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '4px 6px' }}
                      disabled={idx === 0}
                      title="Đưa lên"
                      onClick={() => setDraft((prev) => moveMobileQuickNavItem(prev, idx, idx - 1))}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '4px 6px' }}
                      disabled={idx === draft.length - 1}
                      title="Đưa xuống"
                      onClick={() => setDraft((prev) => moveMobileQuickNavItem(prev, idx, idx + 1))}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '4px 6px', color: 'var(--danger)' }}
                      disabled={draft.length <= 1}
                      title={draft.length <= 1 ? 'Cần giữ ít nhất 1 mục' : 'Bỏ khỏi thanh nhanh'}
                      onClick={() => setDraft((prev) => prev.filter((x) => x.id !== item.id))}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Available options to add */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--ink-primary)' }}>
              Thêm chức năng khác
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {availableOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="btn btn-sm"
                  disabled={!canAddMore}
                  onClick={() => {
                    if (!canAddMore) return;
                    setDraft((prev) => [...prev, { id: opt.id }]);
                  }}
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>{opt.fullLabel}</span>
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={() => setDraft(DEFAULT_MOBILE_QUICK_NAV.map((i) => ({ ...i })))}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>Mặc định</span>
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn btn-sm" disabled={saving} onClick={onClose}>
                Huỷ
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={saving || draft.length === 0}
                onClick={() => void handleSave()}
              >
                <Check size={14} aria-hidden="true" />
                <span>{saving ? 'Đang lưu...' : 'Lưu thanh nhanh'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
