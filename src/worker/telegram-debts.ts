import { toVnDateKey } from '../shared/report-charts';
import { renderPieChartPng, formatCompactAscii } from './chart-png';
import { getTransactionDetail } from './db';
import { addDebtPayment, createDebt, deleteDebt, exportDebtsCsv, getDebtById, listDebts, updateDebt, DebtError } from './debts';
import { escapeHtml } from './dispatcher';
import { parseMoney } from './telegram-input';

const vnd = new Intl.NumberFormat('vi-VN');
const formatVND = (n: number) => vnd.format(n) + '₫';

type DebtBotFilter = 'active' | 'lend' | 'borrow' | 'overdue';

async function buildDebtListMessage(
  db: D1Database,
  filter: DebtBotFilter = 'active',
): Promise<{ text: string; reply_markup: unknown }> {
  const { items, summary } = await listDebts(db, {
    direction: filter === 'lend' || filter === 'borrow' ? filter : undefined,
    status: filter === 'overdue' ? 'overdue' : 'active',
  });
  const lines = [
    '📒 <b>QUẢN LÝ SỔ VAY / NỢ</b>',
    '',
    `↗️ Đang cho vay (Phải thu): <b>${formatVND(summary.total_lend_remaining)}</b> (${summary.open_lend_count} khoản)`,
    `↙️ Đang đi vay (Phải trả): <b>${formatVND(summary.total_borrow_remaining)}</b> (${summary.open_borrow_count} khoản)`,
    `⚖️ Cân đối ròng: <b>${summary.net_balance >= 0 ? '+' : ''}${formatVND(summary.net_balance)}</b>`,
    `⏰ Quá hạn: <b>${summary.overdue_count}</b> · Sắp hạn (7 ngày): <b>${summary.due_soon_count}</b>`,
  ];

  const shown = items.slice(0, 6);
  if (shown.length > 0) {
    lines.push('', '<b>Danh sách (bấm nút bên dưới để thao tác):</b>');
    for (const d of shown) {
      const icon = d.direction === 'lend' ? '↗️' : '↙️';
      const due = d.due_date ? ` · Hạn ${d.due_date}` : '';
      const warn = d.is_overdue ? ' ⚠️<i>Quá hạn</i>' : d.is_due_soon ? ' ⏳<i>Sắp hạn</i>' : '';
      lines.push(`${icon} <code>#${d.id}</code> <b>${escapeHtml(d.counterparty_name.slice(0, 50))}</b> — ${escapeHtml(d.title.slice(0, 90))}: <b>${formatVND(d.remaining_amount)}</b>${due}${warn}`);
    }
    if (items.length > 6) {
      lines.push(`<i>...và ${items.length - 6} khoản khác.</i>`);
    }
  } else {
    lines.push('', '<i>Không có khoản vay/nợ nào khớp bộ lọc.</i>');
  }

  const itemRows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < shown.length; i += 2) {
    const row = shown.slice(i, i + 2).map((d) => ({
      text: `${d.direction === 'lend' ? '↗️' : '↙️'} #${d.id} ${d.counterparty_name.slice(0, 12)}`,
      callback_data: `debt:view:${d.id}`,
    }));
    itemRows.push(row);
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: filter === 'active' ? '✅ Đang mở' : 'Đang mở', callback_data: 'debt:list:active' },
      { text: filter === 'lend' ? '✅ Cho vay' : 'Cho vay', callback_data: 'debt:list:lend' },
      { text: filter === 'borrow' ? '✅ Đi vay' : 'Đi vay', callback_data: 'debt:list:borrow' },
      { text: filter === 'overdue' ? '✅ Quá hạn' : 'Quá hạn', callback_data: 'debt:list:overdue' },
    ],
    ...itemRows,
    [
      { text: '➕ Tạo khoản mới', callback_data: 'debt:new' },
      { text: '📊 Biểu đồ', callback_data: 'debt:chart' },
      { text: '📤 Xuất CSV', callback_data: 'debt:csv' },
    ],
  ];

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

async function buildDebtDetailMessage(
  db: D1Database,
  debtId: number,
): Promise<{ text: string; reply_markup: unknown } | null> {
  const d = await getDebtById(db, debtId);
  if (!d) return null;

  const statusText: Record<string, string> = {
    open: d.is_overdue ? '⚠️ Quá hạn' : d.is_due_soon ? '⏳ Sắp đến hạn' : 'Đang mở',
    partial: d.is_overdue ? '⚠️ Trả 1 phần (Quá hạn)' : '🔄 Trả 1 phần',
    settled: '✅ Đã tất toán',
    cancelled: '🚫 Đã huỷ',
  };

  const lines = [
    `${d.direction === 'lend' ? '↗️ <b>CHO VAY (PHẢI THU)</b>' : '↙️ <b>ĐI VAY (PHẢI TRẢ)</b>'} <code>#${d.id}</code>`,
    `👤 Đối tác: <b>${escapeHtml(d.counterparty_name.slice(0, 50))}</b>${d.counterparty_phone ? ` (${escapeHtml(d.counterparty_phone)})` : ''}`,
    `📝 Nội dung: ${escapeHtml(d.title.slice(0, 90))}`,
    `💵 Tiền gốc: <b>${formatVND(d.principal_amount)}</b>`,
    `✅ Đã ${d.direction === 'lend' ? 'thu' : 'trả'}: <b>${formatVND(d.paid_amount)}</b>`,
    `⏳ Còn lại: <b>${formatVND(d.remaining_amount)}</b>`,
    `📌 Trạng thái: <b>${statusText[d.status] || d.status}</b>`,
    `📅 Ngày lập: <code>${d.started_at}</code>${d.due_date ? ` · Hạn trả: <code>${d.due_date}</code>` : ''}`,
  ];
  if (d.interest_rate > 0) lines.push(`📈 Lãi suất: <b>${d.interest_rate}%/năm</b>`);
  if (d.note) lines.push(`🗒️ Ghi chú: <i>${escapeHtml(d.note.slice(0, 160))}</i>`);

  if (d.payments && d.payments.length > 0) {
    lines.push('', '<b>Lịch sử thanh toán gần đây:</b>');
    for (const pm of d.payments.slice(0, 5)) {
      lines.push(`• <code>${pm.paid_at}</code>: <b>${formatVND(pm.amount)}</b>${pm.note ? ` (${escapeHtml(pm.note.slice(0, 80))})` : ''}`);
    }
  }

  const isActive = d.status === 'open' || d.status === 'partial';
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (isActive) {
    rows.push([
      { text: '✅ Tất toán (+Sổ GD)', callback_data: `debt:settle_tx:${d.id}` },
      { text: '💵 Nhập trả/thu', callback_data: `debt:pay:${d.id}` },
    ]);
    rows.push([
      { text: '✅ Tất toán (chỉ sổ nợ)', callback_data: `debt:settle:${d.id}` },
    ]);
  }
  rows.push([
    { text: d.status === 'cancelled' ? '♻️ Mở lại' : '🚫 Huỷ khoản', callback_data: `debt:${d.status === 'cancelled' ? 'reopen' : 'cancel'}:${d.id}` },
    { text: '🗑️ Xóa khoản', callback_data: `debt:del:${d.id}` },
  ]);
  rows.push([
    { text: '⬅️ Danh sách Vay/Nợ', callback_data: 'debt:list:active' },
  ]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

async function buildDebtChartPayload(db: D1Database): Promise<{ png: Uint8Array; caption: string }> {
  const { summary } = await listDebts(db);
  const slices = [
    { label: 'Phải thu (Cho vay)', value: summary.total_lend_remaining, count: summary.open_lend_count, color: '#10b981' },
    { label: 'Phải trả (Đi vay)', value: summary.total_borrow_remaining, count: summary.open_borrow_count, color: '#ef4444' },
  ].filter((s) => s.value > 0);

  const total = slices.reduce((acc, s) => acc + s.value, 0) || 1;
  const normalizedSlices = slices.map((s) => ({
    ...s,
    percent: Math.round((s.value / total) * 100),
  }));

  const png = renderPieChartPng({
    title: 'TONG QUAN CONG NO VAY / CHO VAY',
    subtitle: `Phai thu: ${formatVND(summary.total_lend_remaining)} | Phai tra: ${formatVND(summary.total_borrow_remaining)}`,
    totalLabel: formatCompactAscii(slices.length ? total : 0),
    slices: normalizedSlices,
  });

  const caption = [
    '📊 <b>BIỂU ĐỒ BÁO CÁO VAY / NỢ</b>',
    `↗️ Phải thu: <b>${formatVND(summary.total_lend_remaining)}</b>`,
    `↙️ Phải trả: <b>${formatVND(summary.total_borrow_remaining)}</b>`,
    `⚖️ Cân đối ròng: <b>${summary.net_balance >= 0 ? '+' : ''}${formatVND(summary.net_balance)}</b>`,
    `⏰ Quá hạn: <b>${summary.overdue_count}</b> · Đã tất toán: <b>${summary.settled_count}</b>`,
  ].join('\n');

  return { png, caption };
}

interface DebtChat {
  send: (text: string, rows?: {text: string; callback_data: string}[][]) => Promise<unknown>;
  html: (message: {text: string; reply_markup: unknown}) => Promise<unknown>;
  prompt: (action: string, label: string) => Promise<unknown>;
  file: (data: string | Uint8Array, name: string, caption: string) => Promise<unknown>;
}

export async function handleDebtCommand(db: D1Database, cmd: string, args: string, chat: DebtChat) {
  const missing = () => chat.send('Không tìm thấy khoản vay. Dùng /no để tải lại.');
  const detail = async (id: number) => {
    const data = await buildDebtDetailMessage(db, id);
    return data ? chat.html(data) : missing();
  };
  const [, action, param, extra] = cmd.split(':');
  const id = Number(param);
  try {
    if (cmd === '/no' && /^\d+$/.test(args)) return await detail(Number(args));
    if (cmd === '/no' || action === 'list') {
      const filter = param || args;
      return await chat.html(await buildDebtListMessage(db,
        filter === 'lend' || filter === 'borrow' || filter === 'overdue' ? filter : 'active'));
    }
    if (action === 'chart') {
      const { png, caption } = await buildDebtChartPayload(db);
      return await chat.file(png, 'cong-no.png', caption.replace(/<\/?b>/g, ''));
    }
    if (action === 'csv') return await chat.file(await exportDebtsCsv(db), 'cong-no.csv', 'Sổ vay nợ');
    if (action === 'new') {
      if (!args) return chat.prompt(cmd, 'Nhập cho_vay | An | 1,5tr | Học phí hoặc di_vay | Hà | 500k | Tiền nhà');
      const [kind, party, price, title] = args.split('|').map(s => s.trim());
      const dir = kind.toLowerCase().replace(/\s+/g, '_');
      const borrow = ['di_vay', 'đi_vay', 'borrow'].includes(dir);
      if (!borrow && !['cho_vay', 'lend'].includes(dir)) return chat.send('Chọn cho_vay hoặc di_vay.');
      if (price?.startsWith('-')) return chat.send('Nhập số tiền dương.');
      const debt = await createDebt(db, {
        direction: borrow ? 'borrow' : 'lend', counterparty_name: party, principal_amount: parseMoney(price || ''),
        title: title || (borrow ? 'Đi vay' : 'Cho vay'),
      });
      return await detail(debt.id);
    }
    if (!Number.isSafeInteger(id) || id <= 0) return missing();
    if (action === 'tx' || action === 'origin' || action === 'attach') {
      const tx = await getTransactionDetail(db, id);
      if (!tx) return chat.send('Không tìm thấy giao dịch.');
      const debit = tx.transaction_type === 'debit';
      const date = toVnDateKey(tx.transaction_date);
      if (action === 'origin') {
        const created = await createDebt(db, {
          direction: debit ? 'lend' : 'borrow', counterparty_name: tx.sender_name || `Đối tác GD #${id}`,
          principal_amount: tx.amount, title: tx.description || `Giao dịch #${id}`,
          started_at: date, linked_transaction_id: id,
        });
        return await detail(created.id);
      }
      if (action === 'attach') {
        const linked = await addDebtPayment(db, Number(extra), {
          amount: tx.amount, paid_at: date, linked_transaction_id: id, note: `Giao dịch #${id}`,
        });
        return linked ? await detail(linked.id) : missing();
      }
      const { items } = await listDebts(db, { status: 'active', direction: debit ? 'borrow' : 'lend' });
      return chat.send(`Gắn giao dịch #${id} · ${formatVND(tx.amount)}`, [
        [{ text: debit ? 'Tạo khoản cho vay' : 'Tạo khoản đi vay', callback_data: `debt:origin:${id}` }],
        ...items.filter(d => d.remaining_amount >= tx.amount && d.started_at <= date).slice(0, 8).map(d => [{
          text: `Thanh toán #${d.id} · ${d.counterparty_name.slice(0, 20)}`, callback_data: `debt:attach:${id}:${d.id}`,
        }]),
      ]);
    }
    if (action === 'pay') {
      if (!args) return chat.prompt(cmd, 'Nhập số tiền và ghi chú, ví dụ 500k | Tiền mặt. Lần trả này sẽ ghi vào sổ giao dịch.');
      const [price, note] = args.split('|').map(s => s.trim());
      if (price.startsWith('-')) return chat.send('Nhập số tiền dương.');
      await addDebtPayment(db, id, { amount: parseMoney(price), note, create_transaction: true });
    } else if (action === 'settle' || action === 'settle_tx') {
      const debt = await getDebtById(db, id);
      if (!debt) return missing();
      await addDebtPayment(db, id, { amount: debt.remaining_amount, create_transaction: action === 'settle_tx' });
    } else if (action === 'cancel' || action === 'reopen') {
      await updateDebt(db, id, { status: action === 'cancel' ? 'cancelled' : 'open' });
    } else if (action === 'del') {
      return chat.send(`Xóa khoản #${id} cùng lịch sử và giao dịch tự tạo?`, [[
        { text: 'Xác nhận xóa', callback_data: `debt:delete:${id}` },
        { text: 'Giữ lại', callback_data: `debt:view:${id}` },
      ]]);
    } else if (action === 'delete') {
      return await deleteDebt(db, id) ? chat.send(`Đã xóa khoản #${id}.`) : missing();
    }
    return await detail(id);
  } catch (err) {
    if (err instanceof DebtError) return chat.send(err.message);
    throw err;
  }
}
