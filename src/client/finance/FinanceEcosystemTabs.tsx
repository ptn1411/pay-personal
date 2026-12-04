import React, { useCallback, useEffect, useState } from 'react';
import { Bot, Download, Lock, Plus, Send, ShieldCheck, Trash2, UserPlus, Users } from 'lucide-react';
import {
  FINANCE_PLAN_LIMITS,
  formatCurrencyAmount,
  type BillRecord,
  type FamilyGroupRecord,
  type FinanceAssistantReply,
  type FinanceCategoryKind,
  type FinanceCategoryRecord,
  type FinanceLocale,
  type FinancePlanTier,
  type FinanceRuleRecord,
  type FinanceUserProfile,
  type FinancialAccountRecord,
  type SavingsGoalRecord,
} from '../../shared/finance-types';
import { CopyButton, useToast } from '../components/Toast';
import { financeApi } from '../finance-api';

export function FinanceFamilySection({
  accounts,
  currency,
  locale,
  onMutated,
}: {
  accounts: FinancialAccountRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [groups, setGroups] = useState<FamilyGroupRecord[]>([]);
  const [sharedAccounts, setSharedAccounts] = useState<FinancialAccountRecord[]>([]);
  const [sharedBills, setSharedBills] = useState<BillRecord[]>([]);
  const [sharedGoals, setSharedGoals] = useState<SavingsGoalRecord[]>([]);
  const [groupName, setGroupName] = useState('');
  const [fundInit, setFundInit] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const load = useCallback(async () => {
    try {
      const res = await financeApi.getFamily();
      setGroups(res.data.groups);
      setSharedAccounts(res.data.shared_accounts);
      setSharedBills(res.data.shared_bills);
      setSharedGoals(res.data.shared_goals);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được nhóm gia đình', 'error');
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    try {
      await financeApi.createFamilyGroup({
        name: groupName.trim(),
        shared_fund_balance: Number(fundInit.replace(/\D/g, '') || 0),
      });
      setGroupName('');
      setFundInit('');
      notify('Đã tạo nhóm tài chính gia đình');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tạo được nhóm gia đình', 'error');
    }
  };

  const handleJoinCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteCode.trim()) return;
    try {
      await financeApi.joinOrInviteFamily({ invite_code: inviteCode.trim() });
      setInviteCode('');
      notify('Đã tham gia nhóm gia đình');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Mã mời không hợp lệ', 'error');
    }
  };

  const shareAccountToFamily = async (accountId: string, gid: string) => {
    try {
      await financeApi.updateAccount(accountId, { family_group_id: gid });
      notify('Đã chia sẻ tài khoản này vào quỹ chung gia đình');
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể chia sẻ tài khoản', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="flat-well" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Lock size={16} aria-hidden="true" />
        <span style={{ fontSize: '13px' }}>
          <strong>Chế độ riêng tư nghiêm ngặt:</strong> Tài khoản, số dư và giao dịch cá nhân của từng thành viên được ẩn hoàn toàn khỏi nhau, trừ những mục bạn chủ động gắn vào nhóm chung.
        </span>
      </div>

      <div className="form-grid">
        <section className="panel">
          <div className="panel-header">
            <h2>Tạo nhóm tài chính gia đình</h2>
          </div>
          <div className="panel-body">
            <form onSubmit={(e) => void handleCreateGroup(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="field">
                <span className="field-label">Tên nhóm gia đình</span>
                <input className="input" placeholder="VD: Gia đình nhỏ Nam & Lan" value={groupName} onChange={(e) => setGroupName(e.target.value)} required />
              </label>
              <label className="field">
                <span className="field-label">Quỹ chung khởi tạo (VND)</span>
                <input className="input mono" inputMode="numeric" placeholder="0" value={fundInit} onChange={(e) => setFundInit(e.target.value.replace(/\D/g, ''))} />
              </label>
              <button type="submit" className="btn btn-primary btn-sm">
                <Users size={14} />
                <span>Tạo nhóm gia đình</span>
              </button>
            </form>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Tham gia bằng mã mời</h2>
          </div>
          <div className="panel-body">
            <form onSubmit={(e) => void handleJoinCode(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="field">
                <span className="field-label">Nhập mã mời gia đình</span>
                <input className="input mono" placeholder="VD: FAM-A1B2C3" value={inviteCode} onChange={(e) => setInviteCode(e.target.value.toUpperCase())} required />
              </label>
              <button type="submit" className="btn btn-sm">
                <UserPlus size={14} />
                <span>Tham gia nhóm</span>
              </button>
            </form>
          </div>
        </section>
      </div>

      {groups.map((grp) => (
        <section key={grp.id} className="panel">
          <div className="panel-header">
            <div>
              <h2>{grp.name}</h2>
              <p className="panel-sub">Quỹ chung: {fmt(grp.shared_fund_balance)} · {grp.members.length} thành viên</p>
            </div>
            <CopyButton value={grp.invite_code} label={`Mã mời: ${grp.invite_code}`} />
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="chip-group">
              {grp.members.map((m) => (
                <span key={m.id} className="badge badge-neutral">
                  {m.display_name} ({m.role}) · {m.status === 'active' ? 'Đang tham gia' : 'Đã mời'}
                </span>
              ))}
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                className="input"
                style={{ maxWidth: 260 }}
                type="email"
                placeholder="Email thành viên muốn mời..."
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  if (!inviteEmail.trim()) return;
                  void financeApi.joinOrInviteFamily({ family_group_id: grp.id, invite_email: inviteEmail.trim() }).then(() => {
                    setInviteEmail('');
                    notify('Đã thêm lời mời thành viên');
                    void load();
                  });
                }}
              >
                Mời vào nhóm
              </button>
            </div>

            {accounts.filter((a) => !a.family_group_id).length > 0 && (
              <div className="flat-well" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '12.5px' }}>Chia sẻ một tài khoản vào quỹ chung:</span>
                {accounts
                  .filter((a) => !a.family_group_id)
                  .slice(0, 4)
                  .map((a) => (
                    <button key={a.id} type="button" className="btn btn-sm" onClick={() => void shareAccountToFamily(a.id, grp.id)}>
                      + {a.name}
                    </button>
                  ))}
              </div>
            )}

            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Đang chia sẻ trong nhóm: <strong>{sharedAccounts.length} tài khoản</strong>,{' '}
              <strong>{sharedBills.length} hóa đơn</strong>, <strong>{sharedGoals.length} mục tiêu chung</strong>.
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}

const STARTER_QUESTIONS = [
  'Tháng này tôi đã tiêu bao nhiêu?',
  'Tôi tiêu nhiều nhất vào danh mục nào?',
  'So với tháng trước tôi chi nhiều hơn bao nhiêu?',
  'Tôi có thể tiết kiệm bao nhiêu mỗi tháng?',
  'Những hóa đơn nào sắp đến hạn?',
  'Bao lâu nữa tôi đạt mục tiêu tiết kiệm?',
];

export function FinanceAssistantSection() {
  const { notify } = useToast();
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [messages, setMessages] = useState<Array<{ role: 'user' | 'assistant'; text: string; reply?: FinanceAssistantReply }>>([]);

  const submitQuestion = async (rawQ: string) => {
    const q = rawQ.trim();
    if (!q || asking) return;
    setMessages((prev) => [...prev, { role: 'user', text: q }]);
    setQuestion('');
    setAsking(true);
    try {
      const res = await financeApi.askAssistant(q);
      setMessages((prev) => [...prev, { role: 'assistant', text: res.data.answer, reply: res.data }]);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Trợ lý AI không phản hồi được', 'error');
    } finally {
      setAsking(false);
    }
  };

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Bot size={18} aria-hidden="true" />
            <span>Trợ lý Tài chính AI (Quyền chỉ đọc dữ liệu tổng hợp)</span>
          </h2>
          <p className="panel-sub">
            AI chỉ truy vấn qua công cụ giới hạn quyền đọc số liệu tổng hợp của bạn — không tự sửa giao dịch và không gửi toàn bộ lịch sử thô ra ngoài.
          </p>
        </div>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="chip-group">
          {STARTER_QUESTIONS.map((q) => (
            <button key={q} type="button" className="filter-chip" onClick={() => void submitQuestion(q)}>
              {q}
            </button>
          ))}
        </div>

        <div className="pf-chat-feed">
          {messages.length === 0 ? (
            <div style={{ color: 'var(--ink-muted)', fontSize: '13px', padding: 8 }}>
              Chọn một câu hỏi gợi ý ở trên hoặc tự gõ câu hỏi về thu chi, ngân sách, hóa đơn hay mục tiêu tiết kiệm của bạn.
            </div>
          ) : (
            messages.map((m, idx) => (
              <div key={idx} className={`pf-chat-msg ${m.role === 'user' ? 'is-user' : 'is-assistant'}`}>
                <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{m.text}</div>
                {m.reply && (
                  <div className="chip-group" style={{ marginTop: 8 }}>
                    {m.reply.highlights.map((h) => (
                      <span key={h.label} className="badge badge-neutral mono">
                        {h.label}: {h.value}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitQuestion(question);
          }}
          style={{ display: 'flex', gap: 8 }}
        >
          <input
            className="input"
            placeholder="Hỏi trợ lý tài chính cá nhân..."
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={asking || !question.trim()}>
            <Send size={14} />
            <span>{asking ? 'Đang hỏi...' : 'Gửi'}</span>
          </button>
        </form>
      </div>
    </section>
  );
}

export function FinanceSettingsSection({
  profile,
  categories,
  rules,
  onMutated,
}: {
  profile: FinanceUserProfile;
  categories: FinanceCategoryRecord[];
  rules: FinanceRuleRecord[];
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [locale, setLocale] = useState<FinanceLocale>(profile.locale);
  const [catName, setCatName] = useState('');
  const [catKind, setCatKind] = useState<FinanceCategoryKind>('expense');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleCatId, setRuleCatId] = useState(categories[0]?.id || '');

  // Optional standalone multi-user login/register panel
  const [authMode, setAuthMode] = useState<'login' | 'register'>('register');
  const [authEmail, setAuthEmail] = useState('');
  const [authPass, setAuthPass] = useState('');
  const [authName, setAuthName] = useState('');

  const handlePlanSwitch = async (tier: FinancePlanTier) => {
    try {
      await financeApi.updateProfile({ plan_tier: tier });
      notify(`Đã chuyển sang gói ${FINANCE_PLAN_LIMITS[tier].name}`);
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không đổi được gói', 'error');
    }
  };

  const handleLocaleChange = async (nextLocale: FinanceLocale) => {
    setLocale(nextLocale);
    try {
      await financeApi.updateProfile({ locale: nextLocale });
      notify(nextLocale === 'en' ? 'Switched language to English' : 'Đã chuyển sang Tiếng Việt');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi đổi ngôn ngữ', 'error');
    }
  };

  const handleExportBackup = async () => {
    try {
      const res = await financeApi.exportBackup();
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pay-finance-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      notify('Đã tải tệp sao lưu toàn bộ dữ liệu tài chính');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xuất sao lưu', 'error');
    }
  };

  const handleMultiUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (authMode === 'register') {
        await financeApi.register({ email: authEmail, password: authPass, display_name: authName || undefined });
        notify('Đã đăng ký và chuyển sang tài khoản Pay Finance mới');
      } else {
        await financeApi.login({ email: authEmail, password: authPass });
        notify('Đã đăng nhập tài khoản Pay Finance');
      }
      setAuthEmail('');
      setAuthPass('');
      setAuthName('');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xác thực thất bại', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Language & Preferences */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Tùy chọn cá nhân &amp; Ngôn ngữ</h2>
            <p className="panel-sub">Đang đăng nhập: <strong>{profile.display_name}</strong> ({profile.email})</p>
          </div>
          <div className="segmented">
            <button type="button" className={locale === 'vi' ? 'is-active' : ''} onClick={() => void handleLocaleChange('vi')}>
              Tiếng Việt
            </button>
            <button type="button" className={locale === 'en' ? 'is-active' : ''} onClick={() => void handleLocaleChange('en')}>
              English
            </button>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {(
            [
              ['new_income', 'Thông báo thu nhập mới'],
              ['budget_exceeded', 'Cảnh báo vượt ngân sách (50/80/100%)'],
              ['bill_due', 'Nhắc hóa đơn sắp đến hạn'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="filter-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(profile.notification_prefs[key])}
                onChange={(e) => {
                  void financeApi
                    .updateProfile({
                      notification_prefs: { [key]: e.target.checked },
                    })
                    .then(() => onMutated());
                }}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </section>

      {/* Subscription Tiers */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Gói dịch vụ Pay Finance (Kiểm soát giới hạn ở Backend)</h2>
            <p className="panel-sub">Chọn gói để trải nghiệm và kiểm tra cơ chế phân quyền theo gói dịch vụ.</p>
          </div>
          <span className="badge badge-brand">Gói hiện tại: {FINANCE_PLAN_LIMITS[profile.plan_tier].name}</span>
        </div>
        <div className="panel-body">
          <div className="pf-kpi-strip">
            {(['free', 'plus', 'pro', 'family'] as const).map((tier) => {
              const p = FINANCE_PLAN_LIMITS[tier];
              const active = profile.plan_tier === tier;
              return (
                <div key={tier} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8, justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{p.name}</strong>
                      <span className="mono">{p.priceVnd === 0 ? '0 đ' : `${formatCurrencyAmount(p.priceVnd)}/tháng`}</span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: 6 }}>
                      {tier === 'free' && 'Tối đa 2 TK · Nhập tay · Ngân sách cơ bản'}
                      {tier === 'plus' && 'Không giới hạn TK · CSV · Hóa đơn · Mục tiêu'}
                      {tier === 'pro' && 'Đồng bộ tự động · AI Assistant · Nợ & Tài sản'}
                      {tier === 'family' && 'Toàn bộ Pro + Nhóm gia đình & Quỹ chung'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={active ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                    onClick={() => void handlePlanSwitch(tier)}
                    disabled={active}
                  >
                    {active ? 'Đang sử dụng' : `Chọn gói ${p.name}`}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Custom Categories & Smart Rules */}
      <section className="panel">
        <div className="panel-header">
          <h2>Danh mục &amp; Quy tắc tự động phân loại</h2>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!catName.trim()) return;
              void financeApi.createCategory({ name: catName.trim(), kind: catKind }).then(() => {
                setCatName('');
                notify('Đã thêm danh mục mới');
                onMutated();
              });
            }}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
          >
            <input className="input" style={{ maxWidth: 240 }} placeholder="Tên danh mục mới..." value={catName} onChange={(e) => setCatName(e.target.value)} />
            <select className="select" style={{ width: 'auto' }} value={catKind} onChange={(e) => setCatKind(e.target.value as FinanceCategoryKind)}>
              <option value="expense">Chi tiêu</option>
              <option value="income">Thu nhập</option>
            </select>
            <button type="submit" className="btn btn-sm btn-primary">
              <Plus size={13} />
              <span>Thêm danh mục</span>
            </button>
          </form>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const cid = ruleCatId || categories[0]?.id;
              if (!rulePattern.trim() || !cid) return;
              void financeApi.createRule({ name: rulePattern.trim(), pattern: rulePattern.trim(), category_id: cid }).then(() => {
                setRulePattern('');
                notify('Đã thêm quy tắc tự phân loại');
                onMutated();
              });
            }}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
          >
            <input className="input" style={{ maxWidth: 240 }} placeholder="Từ khóa nhận diện (VD: GRABFOOD)" value={rulePattern} onChange={(e) => setRulePattern(e.target.value)} />
            <select className="select" style={{ width: 'auto' }} value={ruleCatId || categories[0]?.id || ''} onChange={(e) => setRuleCatId(e.target.value)}>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn-sm">
              Thêm quy tắc
            </button>
          </form>

          {rules.length > 0 && (
            <div className="chip-group">
              {rules.map((r) => (
                <span key={r.id} className="badge badge-neutral" style={{ gap: 6 }}>
                  "{r.pattern}" ({r.hit_count} lần)
                  <button
                    type="button"
                    style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: 0 }}
                    onClick={() => void financeApi.deleteRule(r.id).then(onMutated)}
                    aria-label="Xóa quy tắc"
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Multi-User Account Switching & Privacy Controls */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldCheck size={17} aria-hidden="true" />
              <span>Quyền riêng tư, Sao lưu &amp; Tài khoản đa người dùng</span>
            </h2>
            <p className="panel-sub">Tải toàn bộ dữ liệu dưới dạng JSON, chuyển sang tài khoản khác hoặc xóa sạch dữ liệu cá nhân.</p>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" onClick={() => void handleExportBackup()}>
              <Download size={14} />
              <span>Xuất bản sao lưu JSON</span>
            </button>
            <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
              <span>Khôi phục từ tệp JSON</span>
              <input
                type="file"
                accept=".json,application/json"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  void f
                    .text()
                    .then((txt) => financeApi.restoreBackup(JSON.parse(txt) as Record<string, unknown>))
                    .then((res) => {
                      notify(
                        `Đã khôi phục: ${res.data.restored_accounts} tài khoản, ${res.data.restored_transactions} giao dịch.`,
                      );
                      onMutated();
                    })
                    .catch((err) => {
                      notify(err instanceof Error ? err.message : 'Tệp sao lưu JSON không hợp lệ', 'error');
                    });
                }}
              />
            </label>
            <button
              type="button"
              className="btn btn-sm"
              style={{ color: 'var(--danger)' }}
              onClick={() => {
                void financeApi.deletePrivacyAccount().then(() => {
                  notify('Đã xóa sạch dữ liệu tài chính cá nhân của bạn');
                  onMutated();
                });
              }}
            >
              <Trash2 size={14} />
              <span>Xóa toàn bộ dữ liệu cá nhân</span>
            </button>
          </div>

          <form onSubmit={(e) => void handleMultiUserSubmit(e)} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '13.5px' }}>Chuyển / Tạo tài khoản cá nhân độc lập</strong>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className={`filter-chip${authMode === 'register' ? ' is-active' : ''}`} onClick={() => setAuthMode('register')}>
                  Đăng ký mới
                </button>
                <button type="button" className={`filter-chip${authMode === 'login' ? ' is-active' : ''}`} onClick={() => setAuthMode('login')}>
                  Đăng nhập user
                </button>
                {profile.id !== 'usr_owner' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void financeApi.logout().then(() => { notify('Đã quay lại hồ sơ Chủ shop'); onMutated(); })}
                  >
                    Quay lại Chủ shop
                  </button>
                )}
              </div>
            </div>
            <div className="form-grid">
              <input className="input" type="email" placeholder="Email" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} required />
              <input className="input" type="password" placeholder="Mật khẩu (>= 8 ký tự)" value={authPass} onChange={(e) => setAuthPass(e.target.value)} required />
              {authMode === 'register' && (
                <input className="input" placeholder="Tên hiển thị" value={authName} onChange={(e) => setAuthName(e.target.value)} />
              )}
              <button type="submit" className="btn btn-primary btn-sm">
                {authMode === 'register' ? 'Tạo tài khoản riêng' : 'Đăng nhập'}
              </button>
            </div>
          </form>
        </div>
      </section>
    </div>
  );
}
