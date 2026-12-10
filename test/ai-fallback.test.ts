import { describe, expect, it } from 'vitest';
import { classifyWithWorkersAi, shouldInvokeAiFallback } from '../src/worker/ai-classifier';
import type { ParsedTransactionResult } from '../src/shared/types';

const emptyRegexResult: ParsedTransactionResult = {
  is_transaction: false,
  amount: 0,
  bank_code: 'OTHER',
  bank_name: 'Unknown',
  account_number: null,
  sender_name: null,
  transaction_type: 'credit',
  transaction_date: '2026-12-08T10:00:00.000Z',
  description: null,
  reference_code: null,
  order_id: null,
  balance_after: null,
};

describe('AI fallback & transaction extraction', () => {
  it('invokes AI when regex fails on novel bank/amount formats', () => {
    expect(
      shouldInvokeAiFallback(
        emptyRegexResult,
        'Biến động tài khoản',
        'VPBank thông báo TK 123456 +500,000 DH1024',
      ),
    ).toBe(true);

    expect(
      shouldInvokeAiFallback(
        emptyRegexResult,
        '',
        'Bạn vừa nhận 1.5tr từ khách hàng qua MoMo',
      ),
    ).toBe(true);
  });

  it('skips AI on explicit OTP/promo notices', () => {
    expect(
      shouldInvokeAiFallback(
        emptyRegexResult,
        'Mã OTP xác thực',
        'Ma OTP cua quy khach la 482910. Khong chia se cho bat ky ai.',
      ),
    ).toBe(false);
  });

  it('extracts transaction amount from formatted/shorthand AI output when regex fails', async () => {
    const mockAi = {
      async run() {
        return {
          response: JSON.stringify({
            is_transaction: true,
            transaction_type: 'credit',
            amount: '1.5tr',
            bank_code: 'VPB',
            bank_name: 'VPBank',
            account_number: '123456',
            order_id: 'DH1024',
            reference_code: 'FT261208',
            sender_name: 'NGUYEN VAN A',
            description: 'Thanh toan don hang DH1024',
            reason: 'Completed credit transfer',
          }),
        };
      },
    } as unknown as Ai;

    const out = await classifyWithWorkersAi({
      ai: mockAi,
      sender: 'VPBank',
      subject: 'Thông báo',
      text: 'TK 123456 vừa nhận 1.5tr thanh toán DH1024',
      customPrefixes: ['DH'],
      fallback: emptyRegexResult,
    });

    expect(out.usedAi).toBe(true);
    expect(out.result.is_transaction).toBe(true);
    expect(out.result.amount).toBe(1_500_000);
    expect(out.result.bank_code).toBe('VPB');
    expect(out.result.order_id).toBe('DH1024');
  });
});

import { parseBankNotification } from '../src/worker/parser';

describe('HSBC credit card notifications', () => {
  it('parses HSBC credit card prefix-VND debit transactions with synthetic fixtures', () => {
    const t1 = parseBankNotification({
      sender: 'HSBC Vietnam',
      subject: 'Giao dịch thẻ tín dụng',
      text: 'Thẻ tín dụng X9999 đã thực hiện giao dịch VND1,234,000 tại Demo Merchant  Ha ngày 01/01/2026. Dư nợ hiện tại trên thẻ là VND5,000,000 và hạn mức khả dụng là VND45,000,000',
    });
    expect(t1.is_transaction).toBe(true);
    expect(t1.transaction_type).toBe('debit');
    expect(t1.amount).toBe(1_234_000);
    expect(t1.bank_code).toBe('HSBC');
    expect(t1.account_number).toBe('X9999');
    expect(t1.description).toBe('Demo Merchant');
    expect(t1.order_id).toBeNull();
    expect(t1.transaction_date).toContain('2026-01-01');

    const t2 = parseBankNotification({
      sender: 'HSBC Vietnam',
      subject: 'Giao dịch thẻ tín dụng',
      text: 'Thẻ tín dụng X9999 đã thực hiện giao dịch VND250,000 tại Sample Shop     HA ngày 02/01/2026. Dư nợ hiện tại trên thẻ là VND5,250,000 và hạn mức khả dụng là VND44,750,000',
    });
    expect(t2.is_transaction).toBe(true);
    expect(t2.transaction_type).toBe('debit');
    expect(t2.amount).toBe(250_000);
    expect(t2.bank_code).toBe('HSBC');
    expect(t2.account_number).toBe('X9999');
    expect(t2.description).toBe('Sample Shop');
    expect(t2.order_id).toBeNull();
    expect(t2.transaction_date).toContain('2026-01-02');
  });
});
