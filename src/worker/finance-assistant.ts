import {
  formatCurrencyAmount,
  type FinanceAssistantReply,
  type FinanceDashboardSummary,
  type FinanceLocale,
} from '../shared/finance-types';
import type { Env } from './env';

/**
 * Read-only AI Financial Assistant: queries pre-aggregated metrics strictly scoped to the user
 * (never mutates balances/transactions and never forwards raw bank account numbers to LLMs).
 */
export async function answerFinanceQuestion(params: {
  question: string;
  dashboard: FinanceDashboardSummary;
  locale?: FinanceLocale;
  ai?: Env['AI'];
  aiModel?: string;
}): Promise<FinanceAssistantReply> {
  const q = String(params.question || '').trim();
  const locale: FinanceLocale = params.locale === 'en' ? 'en' : 'vi';
  const d = params.dashboard;
  const fmt = (val: number) => formatCurrencyAmount(val, d.profile.currency, locale);

  const qLower = q
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase();

  const toolsInvoked: string[] = ['get_monthly_summary'];
  const topCategories = d.cashflow.category_breakdown.slice(0, 3);
  const unpaidBills = d.upcoming_bills.filter((b) => b.status !== 'paid');
  const activeGoals = d.goals.filter((g) => g.status === 'active');

  const highlights: Array<{ label: string; value: string }> = [
    { label: locale === 'en' ? 'Net Worth' : 'Tài sản ròng', value: fmt(d.net_worth) },
    { label: locale === 'en' ? 'Monthly Income' : 'Thu nhập kỳ này', value: fmt(d.period_income) },
    { label: locale === 'en' ? 'Monthly Expense' : 'Chi tiêu kỳ này', value: fmt(d.period_expense) },
    { label: locale === 'en' ? 'Savings Rate' : 'Tỷ lệ tiết kiệm', value: `${d.savings_rate_pct}%` },
  ];

  let draftAnswer = '';

  if (/danh muc|category|tieu nhieu nhat|spent most|breakdown/.test(qLower)) {
    toolsInvoked.push('get_category_ranking');
    if (topCategories.length === 0) {
      draftAnswer =
        locale === 'en'
          ? 'There are no recorded expenses in this period yet.'
          : 'Trong kỳ này bạn chưa có khoản chi tiêu nào được ghi nhận.';
    } else {
      const top = topCategories[0];
      const list = topCategories.map((c, idx) => `${idx + 1}. ${c.category_name}: ${fmt(c.amount)} (${c.percentage}%)`).join('\n');
      draftAnswer =
        locale === 'en'
          ? `Your highest spending category is ${top.category_name} at ${fmt(top.amount)} (${top.percentage}% of total expenses).\n\nTop categories:\n${list}`
          : `Danh mục bạn chi nhiều nhất là **${top.category_name}** với **${fmt(top.amount)}** (chiếm ${top.percentage}% tổng chi tiêu).\n\nChi tiết top danh mục:\n${list}`;
    }
  } else if (/so voi|thang truoc|tang|giam|last month|compare/.test(qLower)) {
    toolsInvoked.push('get_period_comparison');
    const prev = d.cashflow.previous_period;
    const diff = d.period_expense - prev.expense;
    const absDiff = Math.abs(diff);
    draftAnswer =
      locale === 'en'
        ? `This period you spent ${fmt(d.period_expense)} vs ${fmt(prev.expense)} in the previous period (${diff >= 0 ? `+${fmt(absDiff)}` : `-${fmt(absDiff)}`} / ${prev.expense_change_pct}%).`
        : diff > 0
          ? `So với kỳ trước (${fmt(prev.expense)}), kỳ này bạn đang chi **nhiều hơn ${fmt(absDiff)}** (+${prev.expense_change_pct}%), tổng chi ${fmt(d.period_expense)}.`
          : diff < 0
            ? `So với kỳ trước (${fmt(prev.expense)}), kỳ này bạn đã chi **ít hơn ${fmt(absDiff)}** (${prev.expense_change_pct}%), tổng chi ${fmt(d.period_expense)}.`
            : `Chi tiêu kỳ này (${fmt(d.period_expense)}) ngang bằng với kỳ trước.`;
  } else if (/hoa don|den han|bill|due|nhac han/.test(qLower)) {
    toolsInvoked.push('get_upcoming_obligations');
    if (unpaidBills.length === 0) {
      draftAnswer =
        locale === 'en'
          ? 'You have no pending or overdue bills right now.'
          : 'Hiện tại bạn không có hóa đơn nào chưa thanh toán hoặc sắp đến hạn.';
    } else {
      const totalDue = unpaidBills.reduce((s, b) => s + b.expected_amount, 0);
      const lines = unpaidBills
        .slice(0, 6)
        .map((b) => `- ${b.name}: ${fmt(b.expected_amount)} (hạn ${b.due_date}${b.status === 'overdue' ? ' — QUÁ HẠN' : ''})`)
        .join('\n');
      draftAnswer =
        locale === 'en'
          ? `You have ${unpaidBills.length} unpaid bill(s) totaling ${fmt(totalDue)}:\n${lines}`
          : `Bạn có **${unpaidBills.length} hóa đơn** chưa thanh toán với tổng dự kiến **${fmt(totalDue)}**:\n${lines}`;
    }
  } else if (/muc tieu|tiet kiem|bao lau|saving|goal/.test(qLower)) {
    toolsInvoked.push('get_goals_and_savings_capacity');
    const monthlyCapacity = Math.max(0, d.net_cashflow);
    if (activeGoals.length === 0) {
      draftAnswer =
        locale === 'en'
          ? `Your current net cash flow is ${fmt(monthlyCapacity)} (${d.savings_rate_pct}% savings rate). Create a Savings Goal to track completion dates.`
          : `Dòng tiền ròng hiện tại của bạn là **${fmt(monthlyCapacity)}** (tỷ lệ tiết kiệm ${d.savings_rate_pct}%). Hãy tạo thêm Mục tiêu tiết kiệm để hệ thống tính số tháng hoàn thành.`;
    } else {
      const g = activeGoals[0];
      const estMonths =
        monthlyCapacity > 0 ? Math.ceil(g.remaining_amount / monthlyCapacity) : g.months_remaining;
      draftAnswer =
        locale === 'en'
          ? `With current monthly savings capacity of ${fmt(monthlyCapacity)}, goal "${g.name}" (${g.progress_pct}% funded, ${fmt(g.remaining_amount)} remaining) needs about ${estMonths} month(s), or ${fmt(g.required_monthly_saving)}/month to hit ${g.target_date}.`
          : `Dựa trên dòng tiền dư kỳ này (**${fmt(monthlyCapacity)}/tháng**), mục tiêu **${g.name}** (đã đạt ${g.progress_pct}%, còn thiếu ${fmt(g.remaining_amount)}) cần tiết kiệm khoảng **${fmt(g.required_monthly_saving)}/tháng** để kịp hạn ${g.target_date} (ước tính ${estMonths} tháng với tốc độ hiện tại).`;
    }
  } else if (/no |vay|net worth|tai san/.test(qLower)) {
    toolsInvoked.push('get_net_worth_and_debts');
    draftAnswer =
      locale === 'en'
        ? `Total Assets: ${fmt(d.total_assets)}, Receivables: ${fmt(d.total_receivables)}, Total Debts: ${fmt(d.total_debts)}, Net Worth: ${fmt(d.net_worth)}.`
        : `Tổng tài sản của bạn là **${fmt(d.total_assets)}** (cộng phải thu ${fmt(d.total_receivables)}), tổng dư nợ **${fmt(d.total_debts)}** → **Tài sản ròng: ${fmt(d.net_worth)}**.`;
  } else {
    const topStr =
      topCategories.length > 0
        ? `Chi nhiều nhất: ${topCategories[0].category_name} (${fmt(topCategories[0].amount)}).`
        : 'Chưa có chi tiêu phân loại.';
    draftAnswer =
      locale === 'en'
        ? `Summary for this period: Income ${fmt(d.period_income)}, Expenses ${fmt(d.period_expense)}, Net Cash Flow ${fmt(d.net_cashflow)}, Savings Rate ${d.savings_rate_pct}%. Projected end-of-month balance: ${fmt(d.projected_eom_balance)}.`
        : `Tóm tắt kỳ này: Thu nhập **${fmt(d.period_income)}**, Chi tiêu **${fmt(d.period_expense)}**, Dòng tiền ròng **${fmt(d.net_cashflow)}** (tỷ lệ tiết kiệm ${d.savings_rate_pct}%). ${topStr} Dự báo số dư cuối tháng: **${fmt(d.projected_eom_balance)}**.`;
  }

  // Optional Workers AI concise advisory phrasing (only receives pre-aggregated anonymized summary)
  if (params.ai && q.length >= 4) {
    try {
      const model = params.aiModel || '@cf/meta/llama-3.1-8b-instruct-fp8';
      const prompt = `Bạn là trợ lý tài chính cá nhân Pay Finance (chỉ đọc dữ liệu tổng hợp, KHÔNG tự thực hiện giao dịch). Hãy trả lời câu hỏi "${q}" bằng ${locale === 'en' ? 'tiếng Anh' : 'tiếng Việt'} ngắn gọn, chính xác dựa trên số liệu thực tế sau (không bịa số):\n${draftAnswer}\nĐưa thêm 1 gợi ý quản lý tài chính ngắn gọn, thực tế.`;
      const aiRes = (await params.ai.run(model as Parameters<NonNullable<Env['AI']>['run']>[0], {
        messages: [
          {
            role: 'system',
            content: 'Trợ lý tài chính cá nhân chính xác, không bịa đặt số liệu, không khuyến khích chia sẻ mật khẩu ngân hàng.',
          },
          { role: 'user', content: prompt },
        ],
        max_tokens: 260,
        temperature: 0.2,
      })) as { response?: string };
      const text = typeof aiRes?.response === 'string' ? aiRes.response.trim() : '';
      if (text.length >= 20) {
        return {
          answer: text,
          used_ai: true,
          tools_invoked: toolsInvoked,
          highlights,
        };
      }
    } catch {
      // Deterministic exact answer already prepared above
    }
  }

  return {
    answer: draftAnswer,
    used_ai: false,
    tools_invoked: toolsInvoked,
    highlights,
  };
}
