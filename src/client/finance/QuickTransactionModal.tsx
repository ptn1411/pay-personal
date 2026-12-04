import React, { useMemo, useState } from 'react';
import { ArrowLeftRight, ImagePlus, PlusCircle, X } from 'lucide-react';
import type { FinanceCategoryRecord, FinanceTxType, FinancialAccountRecord } from '../../shared/finance-types';
import { getSmartVndSuggestions } from '../../shared/vietqr';
import { useToast } from '../components/Toast';
import { financeApi } from '../finance-api';

async function compressImageToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Không đọc được ảnh hóa đơn'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Tệp không phải hình ảnh hợp lệ'));
      img.onload = () => {
        const maxSide = 900;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('Trình duyệt không hỗ trợ xử lý ảnh'));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export function QuickTransactionModal({
  open,
  accounts,
  categories,
  onClose,
  onSaved,
}: {
  open: boolean;
  accounts: FinancialAccountRecord[];
  categories: FinanceCategoryRecord[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { notify } = useToast();
  const [txType, setTxType] = useState<FinanceTxType>('expense');
  const [accountId, setAccountId] = useState(accounts[0]?.id || '');
  const [toAccountId, setToAccountId] = useState(accounts[1]?.id || accounts[0]?.id || '');
  const [amountRaw, setAmountRaw] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [description, setDescription] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [notes, setNotes] = useState('');
  const [attachment, setAttachment] = useState<{ file_name: string; mime_type: string; data_url: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedAccId = accountId || accounts[0]?.id || '';
  const selectedToAccId =
    toAccountId && toAccountId !== selectedAccId
      ? toAccountId
      : accounts.find((a) => a.id !== selectedAccId)?.id || '';

  const filteredCats = useMemo(
    () => categories.filter((c) => c.kind === (txType === 'income' ? 'income' : 'expense')),
    [categories, txType],
  );

  const vndSuggestions = useMemo(() => getSmartVndSuggestions(Number(amountRaw) || 0), [amountRaw]);

  if (!open) return null;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const dataUrl = await compressImageToDataUrl(f);
      setAttachment({ file_name: f.name, mime_type: 'image/jpeg', data_url: dataUrl });
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi tải ảnh hóa đơn', 'error');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(amountRaw.replace(/\D/g, ''));
    if (!selectedAccId) {
      notify('Vui lòng tạo ít nhất 1 tài khoản trước khi ghi giao dịch', 'error');
      return;
    }
    if (!amount || amount <= 0) {
      notify('Vui lòng nhập số tiền hợp lệ (> 0)', 'error');
      return;
    }
    if (txType === 'transfer' && (!selectedToAccId || selectedToAccId === selectedAccId)) {
      notify('Chuyển khoản nội bộ cần ít nhất 2 tài khoản khác nhau', 'error');
      return;
    }

    setSaving(true);
    try {
      const res = await financeApi.createTransaction({
        account_id: selectedAccId,
        to_account_id: txType === 'transfer' ? selectedToAccId : undefined,
        amount,
        tx_type: txType,
        category_id: txType === 'transfer' ? undefined : categoryId || undefined,
        description: description.trim() || undefined,
        counterparty: counterparty.trim() || undefined,
        notes: notes.trim() || undefined,
        attachment,
      });
      notify(res.data.duplicate ? 'Giao dịch trùng khớp đã được bỏ qua' : 'Đã ghi nhận giao dịch mới');
      setAmountRaw('');
      setDescription('');
      setCounterparty('');
      setNotes('');
      setAttachment(null);
      onSaved();
      onClose();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể lưu giao dịch', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pf-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="pf-quick-tx-title">
      <div className="pf-modal-card">
        <div className="pf-modal-head">
          <h2 id="pf-quick-tx-title" style={{ margin: 0, fontSize: '17px', display: 'flex', alignItems: 'center', gap: 8 }}>
            <PlusCircle size={18} aria-hidden="true" />
            <span>Ghi thu chi / Chuyển nội bộ</span>
          </h2>
          <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Đóng">
            <X size={15} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="segmented" role="tablist" aria-label="Loại giao dịch">
            {(
              [
                ['expense', 'Chi tiêu'],
                ['income', 'Thu nhập'],
                ['transfer', 'Chuyển nội bộ'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={txType === k}
                className={txType === k ? 'is-active' : ''}
                onClick={() => {
                  setTxType(k);
                  setCategoryId('');
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="form-grid">
            <label className="field">
              <span className="field-label">{txType === 'transfer' ? 'Từ tài khoản' : 'Tài khoản'}</span>
              <select className="select" value={selectedAccId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>

            {txType === 'transfer' ? (
              <label className="field">
                <span className="field-label">Đến tài khoản</span>
                <select className="select" value={selectedToAccId} onChange={(e) => setToAccountId(e.target.value)}>
                  {accounts
                    .filter((a) => a.id !== selectedAccId)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <label className="field">
                <span className="field-label">Danh mục (bỏ trống = tự phân loại)</span>
                <select className="select" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                  <option value="">Tự nhận diện thông minh</option>
                  {filteredCats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {txType === 'transfer' && (
            <div className="flat-well" style={{ fontSize: '12.5px', display: 'flex', alignItems: 'center', gap: 8 }}>
              <ArrowLeftRight size={15} aria-hidden="true" />
              <span>Chuyển tiền nội bộ chỉ cập nhật số dư giữa 2 tài khoản của bạn, không tính vào thu nhập hay chi tiêu.</span>
            </div>
          )}

          <label className="field">
            <span className="field-label">Số tiền (VND)</span>
            <input
              className="input mono"
              inputMode="numeric"
              placeholder="VD: 50000"
              value={amountRaw}
              onChange={(e) => setAmountRaw(e.target.value.replace(/\D/g, ''))}
              required
            />
          </label>

          {vndSuggestions.length > 0 && (
            <div className="chip-group">
              {vndSuggestions.slice(0, 4).map((val) => (
                <button
                  key={val}
                  type="button"
                  className="filter-chip mono"
                  onClick={() => setAmountRaw(String(val))}
                >
                  {new Intl.NumberFormat('vi-VN').format(val)} đ
                </button>
              ))}
            </div>
          )}

          <div className="form-grid">
            <label className="field">
              <span className="field-label">Nội dung giao dịch</span>
              <input
                className="input"
                placeholder="VD: Cà phê sáng Highlands"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            {txType !== 'transfer' && (
              <label className="field">
                <span className="field-label">Đối tượng / Quán</span>
                <input
                  className="input"
                  placeholder="VD: Highlands, Grab, Công ty ABC"
                  value={counterparty}
                  onChange={(e) => setCounterparty(e.target.value)}
                />
              </label>
            )}
          </div>

          <div className="form-grid">
            <label className="field">
              <span className="field-label">Ghi chú (tuỳ chọn)</span>
              <input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Ảnh hóa đơn đính kèm</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                  <ImagePlus size={14} aria-hidden="true" />
                  <span>{attachment ? attachment.file_name.slice(0, 18) : 'Chọn ảnh'}</span>
                  <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void handleFileChange(e)} />
                </label>
                {attachment && (
                  <button type="button" className="link-btn" onClick={() => setAttachment(null)}>
                    Xóa ảnh
                  </button>
                )}
              </div>
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, paddingTop: 6 }}>
            <button type="button" className="btn" onClick={onClose}>
              Hủy
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Đang lưu...' : 'Lưu giao dịch'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
