import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Plus, Star, Trash2 } from 'lucide-react';
import { VIETQR_BANKS } from '../../shared/banks';
import type { BankAccountRecord } from '../../shared/types';
import { normalizeAccountNumber } from '../../shared/vietqr';
import { api } from '../api';
import { useToast } from './Toast';

interface BankAccountsPanelProps {
  refreshTrigger?: number;
  onChanged?: () => void;
}

export function BankAccountsPanel({ refreshTrigger = 0, onChanged }: BankAccountsPanelProps) {
  const [accounts, setAccounts] = useState<BankAccountRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [newBankCode, setNewBankCode] = useState('VCB');
  const [newCustomBankCode, setNewCustomBankCode] = useState('');
  const [newCustomBankName, setNewCustomBankName] = useState('');
  const [newAccNum, setNewAccNum] = useState('');
  const [newHolder, setNewHolder] = useState('');
  const [newAccPrefix, setNewAccPrefix] = useState('DH');
  const [newAccAliases, setNewAccAliases] = useState('');
  const [newAccType, setNewAccType] = useState<'bank' | 'credit_card' | 'ewallet'>('bank');
  const [newCreditLimit, setNewCreditLimit] = useState('');
  const [newStmtDay, setNewStmtDay] = useState('25');
  const [newDueDay, setNewDueDay] = useState('10');
  const [newCashbackRate, setNewCashbackRate] = useState('');
  const [newCashbackCap, setNewCashbackCap] = useState('');
  const [newMakeDefault, setNewMakeDefault] = useState(true);
  const [savingAcc, setSavingAcc] = useState(false);
  const [confirmDelId, setConfirmDelId] = useState<number | null>(null);
  const [deleteAccWithTx, setDeleteAccWithTx] = useState(false);
  const [editingAliasAccId, setEditingAliasAccId] = useState<number | null>(null);
  const [editingAliasInput, setEditingAliasInput] = useState('');
  const [savingAliasId, setSavingAliasId] = useState<number | null>(null);
  const { notify } = useToast();

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listBankAccounts();
      setAccounts(res.data || []);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được danh sách tài khoản', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts, refreshTrigger]);

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanAccNum = normalizeAccountNumber(newAccNum);
    const resolvedCode =
      newBankCode === '__CUSTOM__'
        ? newCustomBankCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '')
        : newBankCode;
    const resolvedName =
      newBankCode === '__CUSTOM__' ? newCustomBankName.trim() || resolvedCode : undefined;
    if (!resolvedCode || !cleanAccNum || !newHolder.trim()) {
      notify('Vui lòng nhập mã ngân hàng / ví, số tài khoản và tên chủ tài khoản', 'error');
      return;
    }
    setSavingAcc(true);
    try {
      const cleanPrefix = newAccPrefix.trim().toUpperCase() || 'DH';
      const res = await api.createBankAccount({
        bank_code: resolvedCode,
        bank_name: resolvedName,
        account_number: cleanAccNum,
        account_holder: newHolder.trim().toUpperCase(),
        default_prefix: cleanPrefix,
        aliases: newAccAliases,
        account_type: newAccType,
        credit_limit: newAccType === 'credit_card' ? Math.max(0, Number(newCreditLimit.replace(/[^\d]/g, '') || 0)) : 0,
        statement_day: newAccType === 'credit_card' ? Number(newStmtDay || 25) : null,
        payment_due_day: newAccType === 'credit_card' ? Number(newDueDay || 10) : null,
        cashback_rate_pct: newAccType === 'credit_card' ? Math.max(0, Number(newCashbackRate || 0)) : 0,
        cashback_cap_monthly: newAccType === 'credit_card' ? Math.max(0, Number(newCashbackCap.replace(/[^\d]/g, '') || 0)) : 0,
        is_default: accounts.length === 0 || newMakeDefault,
      });
      setAccounts(res.data);
      setNewAccNum('');
      setNewCustomBankCode('');
      setNewCustomBankName('');
      setNewHolder('');
      setNewAccAliases('');
      setNewAccType('bank');
      setNewCreditLimit('');
      setNewStmtDay('25');
      setNewDueDay('10');
      setNewCashbackRate('');
      setNewCashbackCap('');
      onChanged?.();
      notify('Đã thêm tài khoản ngân hàng mới');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Thêm tài khoản thất bại', 'error');
    } finally {
      setSavingAcc(false);
    }
  };

  const handleSetDefaultAcc = async (id: number) => {
    try {
      const res = await api.setDefaultBankAccount(id);
      setAccounts(res.data);
      onChanged?.();
      notify('Đã đổi tài khoản mặc định');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật thất bại', 'error');
    }
  };

  const handleSaveAliases = async (id: number) => {
    setSavingAliasId(id);
    try {
      const res = await api.updateBankAccount(id, { aliases: editingAliasInput });
      setAccounts(res.data);
      setEditingAliasAccId(null);
      onChanged?.();
      notify('Đã cập nhật alias cho tài khoản ngân hàng');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật alias thất bại', 'error');
    } finally {
      setSavingAliasId(null);
    }
  };

  const handleDeleteAcc = async (id: number) => {
    try {
      const res = await api.deleteBankAccount(id, deleteAccWithTx);
      const delCount = res.data?.deleted_transactions || 0;
      setConfirmDelId(null);
      setDeleteAccWithTx(false);
      const refreshed = await api.listBankAccounts();
      setAccounts(refreshed.data);
      onChanged?.();
      notify(
        deleteAccWithTx
          ? `Đã xoá tài khoản và ${delCount} giao dịch liên quan`
          : 'Đã xoá tài khoản khỏi danh bạ (giữ nguyên giao dịch)',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xoá tài khoản thất bại', 'error');
    }
  };

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2>Tài khoản ngân hàng nhận tiền (Dùng chung toàn hệ thống)</h2>
          <p className="panel-sub">
            Thiết lập 1 lần tại đây. Màn hình QR Quầy, Link thanh toán, Tạo mã VietQR và In hoá đơn sẽ tự chọn tài khoản mặc định mà không cần nhập lại.
          </p>
        </div>
        <span className="badge badge-neutral mono">{accounts.length} tài khoản</span>
      </div>

      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {loading && accounts.length === 0 ? (
          <div style={{ fontSize: '13px', color: 'var(--ink-muted)' }}>Đang tải danh sách tài khoản...</div>
        ) : accounts.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {accounts.map((a) => {
              const isDefault = Boolean(a.is_default) || (accounts.every((x) => !x.is_default) && accounts[0]?.id === a.id);
              return (
                <div
                  key={a.id}
                  className="flat-well"
                  style={{
                    padding: '11px 14px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    flexWrap: 'wrap',
                    border: isDefault ? '1px solid var(--brand)' : undefined,
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                      <strong>{a.bank_name}</strong>
                      <span className="mono" style={{ fontSize: '13.5px', fontWeight: 600 }}>
                        {a.account_number}
                      </span>
                      <span className="badge badge-brand mono">{a.default_prefix}*</span>
                      {a.account_type === 'credit_card' && <span className="badge badge-warning">Thẻ tín dụng</span>}
                      {a.account_type === 'ewallet' && <span className="badge badge-neutral">Ví điện tử</span>}
                      {isDefault && (
                        <span className="badge badge-success">
                          <CheckCircle2 size={11} aria-hidden="true" />
                          <span>Mặc định</span>
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '12.5px', color: 'var(--ink-muted)', marginTop: 3 }}>
                      Chủ TK: <strong>{a.account_holder}</strong>
                    </div>
                    {editingAliasAccId === a.id ? (
                      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                        <input
                          className="input"
                          style={{ minWidth: 220, flex: 1, fontSize: '12.5px', padding: '5px 9px' }}
                          placeholder="VD: Vi chinh, Quy chung, Chi tieu"
                          value={editingAliasInput}
                          onChange={(e) => setEditingAliasInput(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={savingAliasId === a.id}
                          onClick={() => void handleSaveAliases(a.id)}
                        >
                          {savingAliasId === a.id ? 'Đang lưu...' : 'Lưu alias'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setEditingAliasAccId(null)}
                        >
                          Huỷ
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 5, flexWrap: 'wrap' }}>
                        {a.aliases && a.aliases.length > 0 ? (
                          a.aliases.map((al) => (
                            <span key={al} className="badge badge-neutral" style={{ fontSize: '11.5px' }}>
                              Alias: {al}
                            </span>
                          ))
                        ) : (
                          <span style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>Chưa gắn alias</span>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{ padding: '2px 7px', fontSize: '11.5px' }}
                          onClick={() => {
                            setEditingAliasAccId(a.id);
                            setEditingAliasInput((a.aliases || []).join(', '));
                          }}
                        >
                          Sửa alias
                        </button>
                      </div>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    {!isDefault && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleSetDefaultAcc(a.id)}
                      >
                        <Star size={13} aria-hidden="true" />
                        <span>Đặt mặc định</span>
                      </button>
                    )}
                    {confirmDelId !== a.id ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          setDeleteAccWithTx(false);
                          setConfirmDelId(a.id);
                        }}
                        aria-label={`Xoá tài khoản ${a.account_number}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    ) : (
                      <>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                          <input
                            type="checkbox"
                            checked={deleteAccWithTx}
                            onChange={(e) => setDeleteAccWithTx(e.target.checked)}
                          />
                          <span>Xoá cả GD liên quan</span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => void handleDeleteAcc(a.id)}
                        >
                          Xoá?
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setConfirmDelId(null);
                            setDeleteAccWithTx(false);
                          }}
                        >
                          Huỷ
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--r-md)',
              background: 'var(--warning-bg)',
              color: 'var(--warning)',
              fontSize: '13px',
            }}
          >
            Chưa có tài khoản ngân hàng nào. Thêm ít nhất 1 tài khoản bên dưới để dùng tính năng QR Quầy và Link thanh toán.
          </div>
        )}

        <form onSubmit={handleAddAccount} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: '13.5px', fontWeight: 600 }}>Thêm tài khoản ngân hàng / ví mới</div>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Ngân hàng / Ví</span>
              <select
                className="select"
                value={newBankCode}
                onChange={(e) => setNewBankCode(e.target.value)}
              >
                {VIETQR_BANKS.map((b) => (
                  <option key={b.code} value={b.code}>
                    {b.shortName} ({b.code})
                  </option>
                ))}
                <option value="__CUSTOM__">+ Nhập ngân hàng / ví khác...</option>
              </select>
            </label>
            {newBankCode === '__CUSTOM__' && (
              <>
                <label className="field">
                  <span className="field-label">Mã ngân hàng / ví</span>
                  <input
                    className="input mono"
                    placeholder="VD: MOMO, ZALOPAY, FE_CREDIT"
                    value={newCustomBankCode}
                    onChange={(e) => setNewCustomBankCode(e.target.value.toUpperCase())}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Tên hiển thị</span>
                  <input
                    className="input"
                    placeholder="VD: Ví MoMo, ZaloPay"
                    value={newCustomBankName}
                    onChange={(e) => setNewCustomBankName(e.target.value)}
                  />
                </label>
              </>
            )}
            <label className="field">
              <span className="field-label">Số tài khoản / 4 số cuối</span>
              <input
                className="input mono"
                placeholder="Nhập số tài khoản..."
                value={newAccNum}
                onChange={(e) => setNewAccNum(e.target.value)}
                required
              />
            </label>
          </div>

          <div className="form-grid">
            <label className="field">
              <span className="field-label">Tên chủ tài khoản (viết hoa không dấu)</span>
              <input
                className="input"
                placeholder="NGUYEN VAN A"
                value={newHolder}
                onChange={(e) => setNewHolder(e.target.value.toUpperCase())}
                required
              />
            </label>
            <label className="field">
              <span className="field-label">Tiền tố mã đơn cho TK này</span>
              <input
                className="input mono"
                placeholder="DH"
                value={newAccPrefix}
                onChange={(e) => setNewAccPrefix(e.target.value.toUpperCase())}
                maxLength={12}
              />
            </label>
            <label className="field">
              <span className="field-label">Loại tài khoản</span>
              <select
                className="select"
                value={newAccType}
                onChange={(e) => setNewAccType(e.target.value as 'bank' | 'credit_card' | 'ewallet')}
              >
                <option value="bank">Tài khoản ngân hàng</option>
                <option value="credit_card">Thẻ tín dụng</option>
                <option value="ewallet">Ví điện tử</option>
              </select>
            </label>
          </div>

          {newAccType === 'credit_card' && (
            <div className="form-grid">
              <label className="field">
                <span className="field-label">Hạn mức thẻ (VNĐ)</span>
                <input
                  className="input mono"
                  type="number"
                  min="0"
                  step="100000"
                  placeholder="VD: 50000000"
                  value={newCreditLimit}
                  onChange={(e) => setNewCreditLimit(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Ngày chốt sao kê (1–31)</span>
                <input
                  className="input mono"
                  type="number"
                  min="1"
                  max="31"
                  value={newStmtDay}
                  onChange={(e) => setNewStmtDay(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Ngày hạn thanh toán (1–31)</span>
                <input
                  className="input mono"
                  type="number"
                  min="1"
                  max="31"
                  value={newDueDay}
                  onChange={(e) => setNewDueDay(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Hoàn tiền mặc định (%)</span>
                <input
                  className="input mono"
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  placeholder="VD: 1.5"
                  value={newCashbackRate}
                  onChange={(e) => setNewCashbackRate(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Trần hoàn tiền / kỳ (VNĐ, 0 = không giới hạn)</span>
                <input
                  className="input mono"
                  type="number"
                  min="0"
                  step="50000"
                  placeholder="VD: 300000"
                  value={newCashbackCap}
                  onChange={(e) => setNewCashbackCap(e.target.value)}
                />
              </label>
            </div>
          )}

          <label className="field">
            <span className="field-label">Alias / Tên gọi tắt (cách nhau bằng dấu phẩy — tự map khi thông báo hoặc ghi nhanh dùng chữ)</span>
            <input
              className="input"
              placeholder="VD: Vi chinh, Quy chung, Chi tieu"
              value={newAccAliases}
              onChange={(e) => setNewAccAliases(e.target.value)}
            />
          </label>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '13px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={accounts.length === 0 || newMakeDefault}
                onChange={(e) => setNewMakeDefault(e.target.checked)}
              />
              <span>Đặt làm tài khoản mặc định ngay khi thêm</span>
            </label>
            <button type="submit" className="btn btn-primary" disabled={savingAcc}>
              <Plus size={14} aria-hidden="true" />
              <span>{savingAcc ? 'Đang lưu...' : 'Thêm tài khoản ngân hàng'}</span>
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
