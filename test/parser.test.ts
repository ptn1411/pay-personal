import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { shouldInvokeAiFallback } from '../src/worker/ai-classifier';
import notices from './fixtures/bank-notices.json';
import { matchWebhookRule } from '../src/worker/dispatcher';
import type { WebhookRule } from '../src/shared/types';
import {
  parseBankEmail,
  parseBankNotification,
  splitNotificationBatch,
  extractForwardConfirmation,
  isExplicitNonTransactionNotice,
  extractOrderId,
} from '../src/worker/parser';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Unified Bank Email & Notification Parser', () => {
  it('parses Cake by VPBank .eml fixture accurately', async () => {
    const emlPath = path.resolve(__dirname, './fixtures/cake.eml');
    const raw = fs.readFileSync(emlPath);
    const mime = await new PostalMime().parse(raw);

    const result = parseBankEmail({
      from: mime.from?.address || '',
      subject: mime.subject || '',
      text: mime.text || '',
      html: mime.html || '',
    });

    expect(result.is_transaction).toBe(true);
    expect(result.bank_code).toBe('CAKE');
    expect(result.amount).toBe(5000);
    expect(result.transaction_type).toBe('credit');
    expect(result.account_number).toBe('0901234567');
    expect(result.sender_name).toBe('NGUYEN VAN A');
    expect(result.reference_code).toBe('490700001');
    expect(result.transaction_date).toBe('2026-08-31T23:15:51+07:00');
    expect(result.description).toBe('Chuyen khoan ca nhan');
    expect(result.order_id).toBeNull();
  });

  it('parses ACB HTML-only .eml fixture accurately via PostalMime', async () => {
    const emlPath = path.resolve(__dirname, './fixtures/acb.eml');
    const raw = fs.readFileSync(emlPath);
    const mime = await new PostalMime().parse(raw);

    const result = parseBankEmail({
      from: mime.from?.address || '',
      subject: mime.subject || '',
      text: mime.text || '',
      html: mime.html || '',
    });

    expect(result.is_transaction).toBe(true);
    expect(result.bank_code).toBe('ACB');
    expect(result.amount).toBe(10000);
    expect(result.balance_after).toBe(50000);
    expect(result.transaction_type).toBe('credit');
    expect(result.account_number).toBe('10203040');
    expect(result.sender_name).toBe('TRAN THI B');
    expect(result.reference_code).toBe('6259TESTREF00001');
    expect(result.transaction_date).toBe('2026-09-16T20:50:34+07:00');
    // Plain transfer with no order code must NOT mistake GD reference for merchant order_id
    expect(result.order_id).toBeNull();
  });

  it('parses Cake outgoing DEBIT emails keeping Cake owner account_number instead of recipient alias', () => {
    const debitHtml = `<table>
      <tr><td>Tài khoản chuyển</td><td>0901234567 - Tài khoản thanh toán</td></tr>
      <tr><td>Tài khoản nhận</td><td>VQRQDEMO0001</td></tr>
      <tr><td>Tên người nhận</td><td>LE VAN C</td></tr>
      <tr><td>Ngân hàng nhận</td><td>MBBank</td></tr>
      <tr><td>Loại giao dịch</td><td>Chuyển tiền ngoài CAKE</td></tr>
      <tr><td>Mã giao dịch</td><td>530300001</td></tr>
      <tr><td>Ngày giờ giao dịch</td><td>21/11/2026, 07:46:06</td></tr>
      <tr><td>Số tiền</td><td>-36.000 đ</td></tr>
      <tr><td>Phí giao dịch</td><td>0 đ</td></tr>
      <tr><td>Nội dung giao dịch</td><td>DYQKGEBZX</td></tr>
    </table>`;

    const res = parseBankEmail({
      from: 'no-reply@cake.vn',
      subject: '[CAKE] Thông báo giao dịch thành công',
      html: debitHtml,
    });

    expect(res.is_transaction).toBe(true);
    expect(res.bank_code).toBe('CAKE');
    expect(res.transaction_type).toBe('debit');
    expect(res.amount).toBe(36000);
    expect(res.account_number).toBe('0901234567');
    expect(res.sender_account).toBe('VQRQDEMO0001');
    expect(res.reference_code).toBe('530300001');
    expect(res.transaction_date).toBe('2026-11-21T07:46:06+07:00');
  });

  it('parses Cake interest payment email with single-digit amount and ISO date', () => {
    const interestHtml = `<table>
      <tr><td>Tài khoản</td><td>0901234567 - Tài khoản thanh toán</td></tr>
      <tr><td>Loại giao dịch</td><td>Trả lãi tài khoản thanh toán</td></tr>
      <tr><td>Mã giao dịch</td><td>520900001</td></tr>
      <tr><td>Ngày giờ giao dịch</td><td>2026-11-01 11:46:55</td></tr>
      <tr><td>Số tiền</td><td>+7 đ</td></tr>
      <tr><td>Nội dung giao dịch</td><td>Trả lãi tài khoản thanh toán</td></tr>
    </table>`;

    const res = parseBankEmail({
      from: 'no-reply@cake.vn',
      subject: 'Trả lãi tài khoản thanh toán',
      html: interestHtml,
    });

    expect(res.is_transaction).toBe(true);
    expect(res.bank_code).toBe('CAKE');
    expect(res.transaction_type).toBe('credit');
    expect(res.amount).toBe(7);
    expect(res.account_number).toBe('0901234567');
    expect(res.reference_code).toBe('520900001');
    expect(res.transaction_date).toBe('2026-11-01T11:46:55+07:00');
    expect(res.order_id).toBeNull();
  });

  it('extracts merchant order codes cleanly across interbank wrappers (MBVCB, ZP, O5, FT, IBFT, QR)', () => {
    const sampleDescriptions: Array<[string, string | null]> = [
      [
        'MBVCB.12345678901.6307BFTVGLFQJZ74.ORD247ZDD82VFGUU.CT tu 1012345678 NGUYEN VAN A toi 0901234567 TRAN THI B tai CAKE',
        'ORD247ZDD82VFGUU',
      ],
      ['ORD247KMEEBDJBKQ FT26324030740000', 'ORD247KMEEBDJBKQ'],
      ['ZP262880979081 PAY247ZID6479EIW', 'PAY247ZID6479EIW'],
      ['O5CH7KQFIG3E DH247570BH0BRO5', 'DH247570BH0BRO5'],
      ['IBFT SHOP2471ODW0JGU9I', 'SHOP2471ODW0JGU9I'],
      ['QR - INV247HHJBOGYE5O', 'INV247HHJBOGYE5O'],
      ['ORDER999888', 'ORDER999888'],
      ['NGUYEN VAN A chuyen tien', null],
      ['Chuyen khoan tu Cake', null],
      ['NAP SHOP', null],
    ];

    for (const [desc, expectedOrder] of sampleDescriptions) {
      expect(extractOrderId(desc)).toBe(expectedOrder);
    }
  });

  it('parses ACB balance alert email with GD reference and order code', () => {
    const result = parseBankEmail({
      from: 'mailalert@acb.com.vn',
      subject: 'ACB - Dich vu bao so du tu dong',
      text: 'Kính gửi Quý khách hàng. ACB trân trọng thông báo tài khoản 10203040 của Quý khách đã thay đổi số dư như sau: Số dư mới của tài khoản trên là: 50,000.00 VND tính đến 16/09/2026. Giao dịch mới nhất:Ghi có +10,000.00 VND. Nội dung giao dịch: TRAN THI B CHUYEN TIEN DH8899 GD 6259TESTREF00001 160926-20:50:34.',
      customPrefixes: ['DH'],
    });

    expect(result.is_transaction).toBe(true);
    expect(result.bank_code).toBe('ACB');
    expect(result.amount).toBe(10000);
    expect(result.transaction_type).toBe('credit');
    expect(result.account_number).toBe('10203040');
    expect(result.order_id).toBe('DH8899');
    expect(result.reference_code).toBe('6259TESTREF00001');
    expect(result.balance_after).toBe(50000);
  });

  it('parses ACB debit email (Ghi nợ) and rejects +84 phone numbers from inflating amount', () => {
    const debitAcb = parseBankEmail({
      from: 'mailalert@acb.com.vn',
      subject: 'ACB-Dich vu bao so du tu dong',
      text: 'ACB trân trọng thông báo tài khoản 10203040 đã thay đổi số dư. Số dư mới của tài khoản trên là: 40,000.00 VND. Giao dịch mới nhất:Ghi nợ -10,000.00 VND. Nội dung giao dịch: CHUYEN TIEN DEN +84988888888 GD 99887766AABB 261126-09:15:00.',
    });
    expect(debitAcb.is_transaction).toBe(true);
    expect(debitAcb.transaction_type).toBe('debit');
    expect(debitAcb.amount).toBe(10000);

    const phoneSms = parseBankNotification({
      sender: 'ACB',
      text: 'So dien thoai +84988888888 chuyen tien thanh toan 50.000 VND ND: DH10',
    });
    expect(phoneSms.amount).toBe(50000);
    expect(phoneSms.order_id).toBe('DH10');
  });

  it('parses Timo HTML email notification', () => {
    const timoHtml = `
      <div class="template__body">
        <p><span class="customer-name">Nguyen Van A</span> thân mến,</p>
        <p>Tài khoản Spend Account vừa tăng 125.000 VND vào 17/09/2026 07:30. Số dư hiện tại: 525.000 VND.</p>
        <p>Mô tả: ORD-20260917-8899 FT26253904002496.</p>
      </div>
    `;
    const result = parseBankEmail({
      from: 'support@timo.vn',
      subject: 'Thông báo biến động số dư Timo',
      html: timoHtml,
    });

    expect(result.is_transaction).toBe(true);
    expect(result.bank_code).toBe('TIMO');
    expect(result.amount).toBe(125000);
    expect(result.transaction_type).toBe('credit');
    expect(result.order_id).toBe('ORD-20260917-8899');
    expect(result.reference_code).toBe('FT26253904002496');
    expect(result.balance_after).toBe(525000);
  });

  it('parses generic SMS / app notifications across major VN banks without cross-bank hijacking', () => {
    const vcbWithCakeWord = parseBankNotification({
      sender: 'Vietcombank',
      text: 'VCB: So du TK 0071001234567 +250,000VND. ND: Mua banh sinh nhat cake ORD5566',
      customPrefixes: ['ORD'],
    });
    expect(vcbWithCakeWord.bank_code).toBe('VCB');
    expect(vcbWithCakeWord.amount).toBe(250000);
    expect(vcbWithCakeWord.order_id).toBe('ORD5566');

    const mbWithAcbWord = parseBankNotification({
      sender: 'MBBank',
      text: 'TK 0123456789|GD: +1,500,000VND 26/11/26 15:00|SD: 12,000,000VND|ND: Cafe can ACB DH202699',
      customPrefixes: ['DH'],
    });
    expect(mbWithAcbWord.bank_code).toBe('MB');
    expect(mbWithAcbWord.amount).toBe(1500000);
    expect(mbWithAcbWord.order_id).toBe('DH202699');
  });

  it('rejects marketing / promotional emails and empty Cake security probes', () => {
    const promo = parseBankEmail({
      from: 'newsletter@timo.vn',
      subject: 'Khám phá ưu đãi thẻ tín dụng mới tại Timo',
      text: 'Chào bạn, hãy mở thẻ tín dụng ngay hôm nay để nhận ưu đãi hoàn tiền lên đến 1.000.000 VND khi chi tiêu!',
    });
    expect(promo.is_transaction).toBe(false);

    const securityProbe = parseBankEmail({
      from: 'noreply@cake.vn',
      subject: 'Test Security',
      text: 'Test',
    });
    expect(securityProbe.is_transaction).toBe(false);
  });

  it('detects both legacy mail.google.com and mail-settings.google.com Gmail confirmation links', () => {
    const sampleConfirm = extractForwardConfirmation(
      'Nhóm Gmail <forwarding-noreply@google.com>',
      'Gmail Xác nhận chuyển tiếp – Nhận thư từ demo.user@gmail.com',
      'demo.user@gmail.com đã yêu cầu tự động chuyển tiếp thư đến địa chỉ email của bạn. Vui lòng nhấp vào đường liên kết bên dưới: https://mail-settings.google.com/mail/vf-sample-token-12345',
    );
    expect(sampleConfirm.isConfirmation).toBe(true);
    expect(sampleConfirm.requestedBy).toBe('demo.user@gmail.com');
    expect(sampleConfirm.confirmationLink).toBe(
      'https://mail-settings.google.com/mail/vf-sample-token-12345',
    );
  });

  it('parses iPhone Agribank and TPBank push notifications with glued lines and masked accounts', () => {
    const agribankOut = parseBankNotification({
      sender: 'Webhook',
      text: 'Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: -20,000VND. Nội dung giao dịch: 777186-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 56,056VND',
    });
    expect(agribankOut.is_transaction).toBe(true);
    expect(agribankOut.bank_code).toBe('VBA');
    expect(agribankOut.bank_name).toBe('Agribank');
    expect(agribankOut.transaction_type).toBe('debit');
    expect(agribankOut.amount).toBe(20000);
    expect(agribankOut.account_number).toBe('1900123456789');
    expect(agribankOut.balance_after).toBe(56056);
    expect(agribankOut.transaction_date).toBe('2026-11-26T21:00:00+07:00');
    expect(agribankOut.reference_code).toBe('777186');
    expect(agribankOut.description).toBe('777186-TPB;1234567890;NGUYEN VAN A chuyen tien');
    expect(agribankOut.order_id).toBeNull();

    const tpbankIn = parseBankNotification({
      sender: 'Webhook',
      text: '(TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDSD KHA DUNG: 83.049VNDND: TPB;1234567890;NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011',
    });
    expect(tpbankIn.is_transaction).toBe(true);
    expect(tpbankIn.bank_code).toBe('TPB');
    expect(tpbankIn.bank_name).toBe('TPBank');
    expect(tpbankIn.transaction_type).toBe('credit');
    expect(tpbankIn.amount).toBe(20000);
    expect(tpbankIn.account_number).toBe('xxxx4567890');
    expect(tpbankIn.balance_after).toBe(83049);
    expect(tpbankIn.transaction_date).toBe('2026-11-26T21:00:00+07:00');
    expect(tpbankIn.reference_code).toBe('667ITC1260000011');
    expect(tpbankIn.description).toBe('TPB;1234567890;NGUYEN VAN A chuyen tien');
    expect(tpbankIn.order_id).toBeNull();

    const tpbankOrder = parseBankNotification({
      sender: 'Webhook',
      text: '(TPBank): 26/11/26;21:05TK: xxxx4567890PS:+150.000VNDSD: 233.049VNDSD KHA DUNG: 233.049VNDND: DH202699 thanh toan donSO GD: 667ITC1260000099',
      customPrefixes: ['DH'],
    });
    expect(tpbankOrder.amount).toBe(150000);
    expect(tpbankOrder.order_id).toBe('DH202699');
    expect(tpbankOrder.reference_code).toBe('667ITC1260000099');
    expect(tpbankOrder.description).toBe('DH202699 thanh toan don');

    const agribankIn = parseBankNotification({
      sender: 'Webhook',
      text: 'Agribank thông báoAgribank: 20:59 26/11/2026 Tài khoản 1900123456789: +20,000VND. Nội dung giao dịch: NGUYEN VAN A chuyen tien. Số dư cuối: 76,056VND',
    });
    expect(agribankIn.is_transaction).toBe(true);
    expect(agribankIn.bank_code).toBe('VBA');
    expect(agribankIn.transaction_type).toBe('credit');
    expect(agribankIn.amount).toBe(20000);
    expect(agribankIn.balance_after).toBe(76056);
    expect(agribankIn.transaction_date).toBe('2026-11-26T20:59:00+07:00');
    expect(agribankIn.description).toBe('NGUYEN VAN A chuyen tien');
  });

  it('splits concatenated iPhone notification blobs into distinct bank notification segments', () => {
    const rawIphoneBlob =
      'Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: -20,000VND. Nội dung giao dịch: 777186-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 56,056VND (TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDSD KHA DUNG: 83.049VNDND: TPB;1234567890;NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011Agribank thông báoAgribank: 20:59 26/11/2026 Tài khoản 1900123456789: +20,000VND. Nội dung giao dịch: NGUYEN VAN A chuyen tien. Số dư cuối: 76,056VNDAgribank thông báoAgribank: 20:56 26/11/2026 Tài khoản 1900123456789: -10,000VND. Nội dung giao dịch: 978591-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 66,056VND';

    const parts = splitNotificationBatch(rawIphoneBlob);
    expect(parts).toHaveLength(4);
    expect(parts[0]).toContain('Agribank: 21:00');
    expect(parts[1]).toContain('(TPBank): 26/11/26;21:00');
    expect(parts[2]).toContain('Agribank: 20:59');
    expect(parts[3]).toContain('Agribank: 20:56');
  });

  it('rejects MoMo bill-due reminders, payment requests, promos, and failed payments as non-transactions', () => {
    const momoBillReminder = parseBankNotification({
      sender: 'Iphone',
      text: 'Hóa đơn đã đến kỳ thanh toán Hóa đơn CTĐL Lâm Đồng (mã hóa đơn PC13EE0307424) tháng này của bạn là 284.416đ, giảm 20% so với tháng trước. Nếu chưa thanh toán, chạm để thanh toán ngay nhé!',
    });
    expect(momoBillReminder.is_transaction).toBe(false);
    expect(momoBillReminder.amount).toBe(0);

    const nonTransactions = [
      {
        sender: 'MoMo',
        text: 'Hoa don dien thang 12 cua ban la 350.000d. Han thanh toan 15/12/2026',
      },
      {
        sender: 'Iphone',
        text: 'Hóa đơn CTĐL Lâm Đồng tháng 12: 284.416đ',
      },
      {
        sender: 'MoMo',
        text: 'NGUYEN VAN A gửi yêu cầu chuyển tiền 150.000đ cho bạn',
      },
      {
        sender: 'MoMo',
        text: 'MoMo: Tặng bạn thẻ quà 50.000đ khi thanh toán hóa đơn điện',
      },
      {
        sender: 'MoMo',
        text: 'MoMo: Giao dịch thanh toán 284.416đ thất bại do không đủ số dư',
      },
    ];

    for (const sample of nonTransactions) {
      const parsed = parseBankNotification(sample);
      expect(parsed.is_transaction).toBe(false);
    }
  });

  it('parses real MoMo incoming credits and completed outgoing bill payments accurately', () => {
    const momoIn = parseBankNotification({
      sender: 'Iphone',
      text: 'MoMo: Bạn vừa nhận được 200.000đ từ NGUYEN VAN A. Lời nhắn: DH1024 thanh toan',
    });
    expect(momoIn.is_transaction).toBe(true);
    expect(momoIn.bank_code).toBe('MOMO');
    expect(momoIn.transaction_type).toBe('credit');
    expect(momoIn.amount).toBe(200000);
    expect(momoIn.order_id).toBe('DH1024');
    expect(momoIn.description).toBe('DH1024 thanh toan');

    const momoInWithBillWordNote = parseBankNotification({
      sender: 'MoMo',
      text: 'Bạn vừa nhận được 284.416đ từ NGUYEN VAN A. Lời nhắn: thanh toan hoa don thang nay',
    });
    expect(momoInWithBillWordNote.is_transaction).toBe(true);
    expect(momoInWithBillWordNote.transaction_type).toBe('credit');
    expect(momoInWithBillWordNote.amount).toBe(284416);

    const momoOutPaid = parseBankNotification({
      sender: 'Iphone',
      text: 'MoMo: Thanh toán thành công 284.416đ cho Hóa đơn CTĐL Lâm Đồng (mã hóa đơn PC13EE0307424)',
    });
    expect(momoOutPaid.is_transaction).toBe(true);
    expect(momoOutPaid.bank_code).toBe('MOMO');
    expect(momoOutPaid.transaction_type).toBe('debit');
    expect(momoOutPaid.amount).toBe(284416);
  });

  it('rejects TPBank Visa Debit cashback promos and card marketing notices while preserving real card spend & cashback credits', () => {
    const tpbankPromo = parseBankNotification({
      sender: 'TPBank',
      text: 'HOÀN 10% siêu thị, ẩm thực Xài thẻ TPBank Visa Debit mỗi ngày để được hoàn 10% - TỐI ĐA 130.000đ/ tháng khi chi tiêu siêu thị và nhà hàng trên toàn quốc nha! Khám phá ngay!',
    });
    expect(tpbankPromo.is_transaction).toBe(false);
    expect(tpbankPromo.amount).toBe(0);

    const siblingPromos = [
      {
        sender: 'VIB',
        text: 'Chi tiêu thẻ VIB Mastercard Debit hoàn tiền tối đa 500.000đ/kỳ sao kê. Đăng ký ngay!',
      },
      {
        sender: 'VPBank',
        text: 'Giảm 50.000đ cho đơn từ 200.000đ khi quét thẻ Visa Credit tại nhà hàng. Tham gia ngay!',
      },
      {
        sender: 'TPBank',
        text: 'Chuyển tiền quốc tế phí chỉ từ 50.000đ, hạn mức tối đa 130.000đ/ tháng với thẻ TPBank Visa Debit',
      },
    ];
    for (const sample of siblingPromos) {
      const parsed = parseBankNotification(sample);
      expect(parsed.is_transaction).toBe(false);
      expect(parsed.amount).toBe(0);
    }

    const realTpbankDebit = parseBankNotification({
      sender: 'TPBank',
      text: '(TPBank): 05/12/26;11:18 TK: xxxx6888 PS:-130.000VND SD: 5.000.000VND ND: Sieu thi Winmart',
    });
    expect(realTpbankDebit.is_transaction).toBe(true);
    expect(realTpbankDebit.bank_code).toBe('TPB');
    expect(realTpbankDebit.transaction_type).toBe('debit');
    expect(realTpbankDebit.amount).toBe(130000);
    expect(realTpbankDebit.balance_after).toBe(5000000);

    const realVisaDebitSpend = parseBankNotification({
      sender: 'TPBank',
      text: 'Giao dịch thẻ TPBank Visa Debit thành công: -130.000 VND tại Co.opmart. SD khả dụng: 2.000.000 VND',
    });
    expect(realVisaDebitSpend.is_transaction).toBe(true);
    expect(realVisaDebitSpend.transaction_type).toBe('debit');
    expect(realVisaDebitSpend.amount).toBe(130000);
    expect(realVisaDebitSpend.balance_after).toBe(2000000);

    const realUnsignedVisaCreditSpend = parseBankNotification({
      sender: 'TPBank',
      text: 'Thanh toán thành công 130.000 VND bằng thẻ Visa Credit tại Co.opmart',
    });
    expect(realUnsignedVisaCreditSpend.is_transaction).toBe(true);
    expect(realUnsignedVisaCreditSpend.transaction_type).toBe('debit');
    expect(realUnsignedVisaCreditSpend.amount).toBe(130000);

    const realCashbackCredit = parseBankNotification({
      sender: 'TPBank',
      text: 'TPBank: Tài khoản xxxx6888 vừa nhận hoàn tiền +130.000đ chương trình Visa Debit. SD: 5.130.000đ',
    });
    expect(realCashbackCredit.is_transaction).toBe(true);
    expect(realCashbackCredit.transaction_type).toBe('credit');
    expect(realCashbackCredit.amount).toBe(130000);
    expect(realCashbackCredit.balance_after).toBe(5130000);

    const realTransferWithPromoNote = parseBankNotification({
      sender: 'TPBank',
      text: '(TPBank): 05/12/26;11:20 TK: xxxx6888 PS:+130.000VND SD: 5.130.000VND ND: hoan 10% tien an trua',
    });
    expect(realTransferWithPromoNote.is_transaction).toBe(true);
    expect(realTransferWithPromoNote.transaction_type).toBe('credit');
    expect(realTransferWithPromoNote.amount).toBe(130000);
  });

  it('parses VietinBank push & Vietcombank Digibank NFD push with TK VCB account, Ref Napas envelope, and DH1001 order_id', () => {
    const vtb = parseBankNotification({
      sender: 'Vietinbank',
      subject: 'Vietinbank',
      text: 'Tin biến động số dư\nThời gian: 01/12/2026 09:00\nTài khoản: 102000123456\nGiao dịch: +100,000 VND\nSố dư hiện tại: 1,500,000 VND\nNội dung: 244DEMO0001 NGUYEN VAN A chuyen tien',
    });
    expect(vtb.is_transaction).toBe(true);
    expect(vtb.bank_code).toBe('ICB');
    expect(vtb.bank_name).toBe('VietinBank');
    expect(vtb.amount).toBe(100000);
    expect(vtb.account_number).toBe('102000123456');
    expect(vtb.balance_after).toBe(1500000);
    expect(vtb.transaction_date).toBe('2026-12-01T09:00:00+07:00');
    expect(vtb.description).toBe('244DEMO0001 NGUYEN VAN A chuyen tien');

    // Exact NFD string emitted by Android Notification Listener for Vietcombank Digibank:
    const vcbMessageNfd =
      'Thông báo VCB\nSố dư TK VCB 0071000123456 +150,000 VND lu\u0301c 01-12-2026 09:05:00. Sô\u0301 dư 2,500,000 VND. Ref 9900VCBDEMO01.DH1001.20261201.090500.19001234567.NGUYEN VAN B.970426';
    const vcb = parseBankNotification({
      sender: 'Vietcombank',
      subject: 'Vietcombank',
      text: vcbMessageNfd,
      customPrefixes: ['DH', 'ORD', 'PAY'],
    });
    expect(vcb.is_transaction).toBe(true);
    expect(vcb.bank_code).toBe('VCB');
    expect(vcb.bank_name).toBe('Vietcombank');
    expect(vcb.transaction_type).toBe('credit');
    expect(vcb.amount).toBe(150000);
    expect(vcb.account_number).toBe('0071000123456');
    expect(vcb.balance_after).toBe(2500000);
    expect(vcb.transaction_date).toBe('2026-12-01T09:05:00+07:00');
    expect(vcb.reference_code).toBe('9900VCBDEMO01');
    expect(vcb.order_id).toBe('DH1001');
    expect(vcb.description).toBe('DH1001');
    expect(vcb.sender_account).toBe('19001234567');
    expect(vcb.sender_name).toBe('NGUYEN VAN B');
    expect(vcb.sender_bank).toBe('MSB');

    // Direct extractOrderId call on raw VCB NFD text also recovers DH1001 cleanly
    expect(extractOrderId(vcbMessageNfd, ['DH'])).toBe('DH1001');

    // Variant: VCB Ref with free-text payment description instead of Napas 6-dot suffix
    const vcbFreeRef = parseBankNotification({
      sender: 'Vietcombank',
      text: 'Số dư TK VCB 0071001234567 +50,000 VND lúc 01-12-2026 09:10:00. Số dư 1,250,000 VND. Ref 02009704369988.DH1002 thanh toan don',
      customPrefixes: ['DH'],
    });
    expect(vcbFreeRef.account_number).toBe('0071001234567');
    expect(vcbFreeRef.reference_code).toBe('02009704369988');
    expect(vcbFreeRef.order_id).toBe('DH1002');
    expect(vcbFreeRef.description).toBe('DH1002 thanh toan don');

    // Variant: VCB Ref with MBVCB wrapper
    const vcbMbvcbRef = parseBankNotification({
      sender: 'Vietcombank',
      text: 'Số dư TK VCB 0071000123456 +200,000 VND lúc 01-12-2026 09:15:00. Số dư 2,700,000 VND. Ref MBVCB.12345678901.6307BFTVGLFQJZ74.DH1003.CT tu 1012345678 NGUYEN VAN A toi 0071000123456',
      customPrefixes: ['DH'],
    });
    expect(vcbMbvcbRef.reference_code).toBe('6307BFTVGLFQJZ74');
    expect(vcbMbvcbRef.order_id).toBe('DH1003');

    // splitNotificationBatch splits concatenated VCB + VietinBank headers cleanly
    const batch = splitNotificationBatch(
      `${vcbMessageNfd}\nTin biến động số dư\nThời gian: 01/12/2026 09:00\nTài khoản: 102000123456\nGiao dịch: +100,000 VND`,
    );
    expect(batch).toHaveLength(2);
    expect(batch[0]).toContain('Thông báo VCB');
    expect(batch[1]).toContain('Tin biến động số dư');
  });

  it('parses Android notification alerts (CAKE BANK credits/debits without currency suffix, ₫ symbol, middle-masked 10****99 & webhook matcher)', () => {
    // Sample 1: Top alert with U+20AB (₫), middle-masked account 10****99, and unlabeled trailing note line
    const topAlert = parseBankNotification({
      sender: 'Ngân hàng',
      subject: '+ 100,000 ₫',
      text: '+ 100,000 ₫\nTài khoản: 10****99\nSố dư: 500,000 ₫\nthanh toan demo',
    });
    expect(topAlert.is_transaction).toBe(true);
    expect(topAlert.transaction_type).toBe('credit');
    expect(topAlert.amount).toBe(100000);
    expect(topAlert.account_number).toBe('10****99');
    expect(topAlert.balance_after).toBe(500000);
    expect(topAlert.description).toBe('thanh toan demo');

    // Unsigned U+20AB (₫) amount with transaction context
    const unsignedDong = parseBankNotification({
      sender: 'Cake',
      text: 'Bạn vừa nhận được 75.000 ₫. Nội dung: DH7788 thanh toan',
    });
    expect(unsignedDong.is_transaction).toBe(true);
    expect(unsignedDong.amount).toBe(75000);
    expect(unsignedDong.order_id).toBe('DH7788');

    // Sample 2: CAKE BANK debit missing currency after amount + pot name + counterparty bank in note
    const cakeDebit1 = parseBankNotification({
      sender: 'CAKE BANK',
      subject: 'Thông báo biến động số dư',
      text: 'Số dư tài khoản Quỹ chi tiêu vừa giảm 20.000 . Nội dung: chuyển tiền tới VPBank. Số dư hiện tại của tài khoản Quỹ chi tiêu là 1.000.000 đ',
    });
    expect(cakeDebit1.is_transaction).toBe(true);
    expect(cakeDebit1.bank_code).toBe('CAKE');
    expect(cakeDebit1.transaction_type).toBe('debit');
    expect(cakeDebit1.amount).toBe(20000);
    expect(cakeDebit1.account_number).toBe('Quỹ chi tiêu');
    expect(cakeDebit1.balance_after).toBe(1000000);
    expect(cakeDebit1.description).toBe('chuyển tiền tới VPBank');

    // Sample 3: CAKE BANK credit with pot name + counterparty bank in note
    const cakeCredit1 = parseBankNotification({
      sender: 'CAKE BANK',
      subject: 'Thông báo biến động số dư',
      text: 'Số dư tài khoản Quỹ vận hành vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản Quỹ vận hành là 2.000.000 đ',
    });
    expect(cakeCredit1.is_transaction).toBe(true);
    expect(cakeCredit1.bank_code).toBe('CAKE');
    expect(cakeCredit1.transaction_type).toBe('credit');
    expect(cakeCredit1.amount).toBe(50000);
    expect(cakeCredit1.account_number).toBe('Quỹ vận hành');
    expect(cakeCredit1.balance_after).toBe(2000000);
    expect(cakeCredit1.description).toBe('nhận tiền từ VPBank');

    // Sample 4: CAKE BANK debit 100.000 without currency unit
    const cakeDebit2 = parseBankNotification({
      sender: 'CAKE BANK',
      subject: 'Thông báo biến động số dư',
      text: 'Số dư tài khoản Quỹ chi tiêu vừa giảm 100.000 . Nội dung: chuyển tiền Chuyen khoan tu Cake. Số dư hiện tại của tài khoản Quỹ chi tiêu là 900.000 đ',
    });
    expect(cakeDebit2.bank_code).toBe('CAKE');
    expect(cakeDebit2.transaction_type).toBe('debit');
    expect(cakeDebit2.amount).toBe(100000);
    expect(cakeDebit2.account_number).toBe('Quỹ chi tiêu');
    expect(cakeDebit2.balance_after).toBe(900000);
    expect(cakeDebit2.description).toBe('chuyển tiền Chuyen khoan tu Cake');

    // Sample 5: CAKE BANK "của bạn" generic account keeps account_number null (not "của bạn")
    const cakeCreditOwn = parseBankNotification({
      sender: 'CAKE BANK',
      subject: 'Thông báo biến động số dư',
      text: 'Số dư tài khoản của bạn vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản thanh toán là 500.000 đ',
    });
    expect(cakeCreditOwn.bank_code).toBe('CAKE');
    expect(cakeCreditOwn.transaction_type).toBe('credit');
    expect(cakeCreditOwn.amount).toBe(50000);
    expect(cakeCreditOwn.account_number).toBeNull();
    expect(cakeCreditOwn.balance_after).toBe(500000);
    expect(cakeCreditOwn.description).toBe('nhận tiền từ VPBank');

    // Sample 6: CAKE BANK debit 200.000 on pot "Quỹ dự phòng"
    const cakeDebit3 = parseBankNotification({
      sender: 'CAKE BANK',
      subject: 'Thông báo biến động số dư',
      text: 'Số dư tài khoản Quỹ dự phòng vừa giảm 200.000 . Nội dung: chuyển tiền tới VPBank. Số dư hiện tại của tài khoản Quỹ dự phòng là 3.000.000 đ',
    });
    expect(cakeDebit3.bank_code).toBe('CAKE');
    expect(cakeDebit3.transaction_type).toBe('debit');
    expect(cakeDebit3.amount).toBe(200000);
    expect(cakeDebit3.account_number).toBe('Quỹ dự phòng');
    expect(cakeDebit3.balance_after).toBe(3000000);
    expect(cakeDebit3.description).toBe('chuyển tiền tới VPBank');

    // Batch splitting for concatenated Cake push notifications
    const cakeBatch = splitNotificationBatch(
      'Thông báo biến động số dư Số dư tài khoản Quỹ chi tiêu vừa giảm 20.000 . Số dư hiện tại của tài khoản Quỹ chi tiêu là 1.000.000 đ Thông báo biến động số dư Số dư tài khoản Quỹ vận hành vừa tăng 50.000 đ. Số dư hiện tại của tài khoản Quỹ vận hành là 2.000.000 đ',
    );
    expect(cakeBatch).toHaveLength(2);

    // Webhook filter_account matcher supports middle-masked accounts like 10****99
    const rule: WebhookRule = {
      id: 1,
      name: 'Filter 10000099',
      url: 'https://example.com/hook',
      http_method: 'POST',
      payload_format: 'default',
      custom_template: null,
      extra_headers: null,
      auth_type: 'none',
      auth_header: null,
      auth_token: null,
      filter_type: 'credit',
      filter_account: '10000099',
      filter_banks: [],
      code_prefixes: [],
      only_with_code: false,
      min_amount: 0,
      is_active: true,
      created_at: '2026-12-01T00:00:00Z',
    };
    const matchRes = matchWebhookRule(rule, {
      id: 1,
      order_id: null,
      reference_code: null,
      amount: 100000,
      bank_code: 'OTHER',
      bank_name: 'Ngân hàng',
      account_number: '10****99',
      sender_name: null,
      transaction_type: 'credit',
      transaction_date: '2026-12-01T02:00:00Z',
      description: 'thanh toan demo',
      balance_after: 500000,
      source: 'webhook',
      webhook_status: 'pending',
      raw_data: null,
      created_at: '2026-12-01T02:00:00Z',
    });
    expect(matchRes.matches).toBe(true);
  });

  it('parses ACB SMS/push TK(VND) notifications with CK/GD descriptions, digits after GD:, unformatted integers, and debit sign', () => {
    const m1 = parseBankNotification({
      sender: 'ACB',
      text: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C',
    });
    expect(m1.is_transaction).toBe(true);
    expect(m1.bank_code).toBe('ACB');
    expect(m1.account_number).toBe('10203040');
    expect(m1.amount).toBe(250000);
    expect(m1.transaction_type).toBe('credit');
    expect(m1.balance_after).toBe(15250000);
    expect(m1.transaction_date).toBe('2026-12-03T09:15:00+07:00');
    expect(m1.description).toBe(
      'CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C',
    );
    expect(m1.sender_name).toBe('CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET');
    expect(m1.reference_code).toBe('990011223344');
    expect(m1.order_id).toBe('AUTO1A2B3C');

    const m2 = parseBankNotification({
      sender: 'ACB',
      text: 'ACB: TK 10203040(VND) + 250,000 luc 18:30 02/12/2026. So du 15,000,000. GD: AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45',
    });
    expect(m2.is_transaction).toBe(true);
    expect(m2.bank_code).toBe('ACB');
    expect(m2.account_number).toBe('10203040');
    expect(m2.amount).toBe(250000);
    expect(m2.transaction_type).toBe('credit');
    expect(m2.balance_after).toBe(15000000);
    expect(m2.transaction_date).toBe('2026-12-02T18:30:45+07:00');
    expect(m2.description).toBe('AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45');
    expect(m2.reference_code).toBe('1122IBT9xYZ000AB');
    expect(m2.order_id).toBe('AUTO9F8E7D6C5B');
    expect(m2.sender_name).toBeNull();

    // Adversarial: digits immediately after GD: must never hijack amount
    const advDigits = parseBankNotification({
      sender: 'Kiểm tra trực tiếp',
      subject: 'Kiểm tra trực tiếp',
      text: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: 990011223344-09001112223-AUTO1A2B3C',
    });
    expect(advDigits.bank_code).toBe('ACB');
    expect(advDigits.amount).toBe(250000);
    expect(advDigits.reference_code).toBe('990011223344');
    expect(advDigits.order_id).toBe('AUTO1A2B3C');

    // Adversarial: unformatted integer amount without commas
    const advUnformatted = parseBankNotification({
      sender: 'MacroDroid',
      text: 'ACB: TK 10203040(VND) + 250000 luc 09:15 03/12/2026. So du 15,250,000. GD: DH1024',
    });
    expect(advUnformatted.bank_code).toBe('ACB');
    expect(advUnformatted.amount).toBe(250000);
    expect(advUnformatted.order_id).toBe('DH1024');

    // Adversarial: outgoing debit must keep - 150,000 and ignore +999,000 in GD content
    const advDebit = parseBankNotification({
      sender: 'ACB',
      text: 'ACB: TK 10203040(VND) - 150,000 luc 09:15 03/12/2026. So du 15,100,000. GD: CHUYEN KHOAN +999,000 VND',
    });
    expect(advDebit.is_transaction).toBe(true);
    expect(advDebit.transaction_type).toBe('debit');
    expect(advDebit.amount).toBe(150000);
  });

  it('parses real-world ACB TK(VND) notifications with and without dots after date/balance, MacroDroid prefix, and generic fallback', () => {
    const expectedDesc = '160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27';

    // Variant A: user exact message (with dot after date)
    const acbWithDot = parseBankNotification({
      sender: 'Thông báo điện thoại',
      text: 'ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27',
    });
    expect(acbWithDot.is_transaction).toBe(true);
    expect(acbWithDot.bank_code).toBe('ACB');
    expect(acbWithDot.account_number).toBe('26420041');
    expect(acbWithDot.amount).toBe(360000);
    expect(acbWithDot.transaction_type).toBe('credit');
    expect(acbWithDot.balance_after).toBe(43914325);
    expect(acbWithDot.transaction_date).toBe('2026-12-08T20:57:27+07:00');
    expect(acbWithDot.description).toBe(expectedDesc);
    expect(acbWithDot.reference_code).toBe('6342BIDVELQ4BYZI');
    expect(acbWithDot.order_id).toBe('AUTO8B3A8C4886');
    expect(acbWithDot.sender_name).toBeNull();

    // Variant B: screenshot notification (NO period after 08/12/2026)
    const acbNoDotAfterDate = parseBankNotification({
      sender: 'Thông báo điện thoại',
      text: 'ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27',
    });
    expect(acbNoDotAfterDate.is_transaction).toBe(true);
    expect(acbNoDotAfterDate.bank_code).toBe('ACB');
    expect(acbNoDotAfterDate.account_number).toBe('26420041');
    expect(acbNoDotAfterDate.amount).toBe(360000);
    expect(acbNoDotAfterDate.transaction_type).toBe('credit');
    expect(acbNoDotAfterDate.balance_after).toBe(43914325);
    expect(acbNoDotAfterDate.transaction_date).toBe('2026-12-08T20:57:27+07:00');
    expect(acbNoDotAfterDate.description).toBe(expectedDesc);
    expect(acbNoDotAfterDate.reference_code).toBe('6342BIDVELQ4BYZI');
    expect(acbNoDotAfterDate.order_id).toBe('AUTO8B3A8C4886');
    expect(acbNoDotAfterDate.sender_name).toBeNull();

    // Variant C: no period after date AND no period before GD: AND "VND" inside GD description
    const acbNoDotBeforeGd = parseBankNotification({
      sender: 'Thông báo điện thoại',
      text: 'ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325 GD: 160925989257 THANH TOAN 360000 VND AUTO8B3A8C4886',
    });
    expect(acbNoDotBeforeGd.is_transaction).toBe(true);
    expect(acbNoDotBeforeGd.bank_code).toBe('ACB');
    expect(acbNoDotBeforeGd.amount).toBe(360000);
    expect(acbNoDotBeforeGd.balance_after).toBe(43914325);
    expect(acbNoDotBeforeGd.transaction_date).toBe('2026-12-08T20:57:00+07:00');
    expect(acbNoDotBeforeGd.description).toBe('160925989257 THANH TOAN 360000 VND AUTO8B3A8C4886');
    expect(acbNoDotBeforeGd.order_id).toBe('AUTO8B3A8C4886');
    expect(acbNoDotBeforeGd.sender_name).toBeNull();

    // Variant D: MacroDroid multiline title before ACB: TK ... (without (VND))
    const acbMacroDroid = parseBankNotification({
      sender: 'MacroDroid',
      text: `Thông báo biến động số dư\nACB: TK 26420041 + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: ${expectedDesc}`,
    });
    expect(acbMacroDroid.is_transaction).toBe(true);
    expect(acbMacroDroid.bank_code).toBe('ACB');
    expect(acbMacroDroid.amount).toBe(360000);
    expect(acbMacroDroid.account_number).toBe('26420041');
    expect(acbMacroDroid.order_id).toBe('AUTO8B3A8C4886');
    expect(acbMacroDroid.reference_code).toBe('6342BIDVELQ4BYZI');
    expect(acbMacroDroid.sender_name).toBeNull();

    // Generic parser defense-in-depth (no ACB anywhere)
    const genericNoAcb = parseBankNotification({
      sender: 'Thông báo điện thoại',
      text: 'TK 26420041 + 360,000 luc 20:57 08/12/2026 So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886',
    });
    expect(genericNoAcb.is_transaction).toBe(true);
    expect(genericNoAcb.amount).toBe(360000);
    expect(genericNoAcb.balance_after).toBe(43914325);
    expect(genericNoAcb.order_id).toBe('AUTO8B3A8C4886');
    expect(extractOrderId(expectedDesc)).toBe('AUTO8B3A8C4886');
  });
});

describe('Card payments and AI fallback gating', () => {
  it.each(notices)('parses $sender notice without AI — $text', ({ sender, subject, text, expected }) => {
    const parsed = parseBankNotification({ sender, subject, text });
    expect(parsed).toMatchObject(expected);
    expect(isExplicitNonTransactionNotice(subject || '', text)).toBe(!expected.is_transaction);
    expect(shouldInvokeAiFallback(parsed, subject || '', text)).toBe(false);
  });

  it('does not parse a reference as a card payment', () => {
    const parsed = parseBankNotification({ sender: 'HSBC', text: 'Mã giao dịch VND123456' });
    expect(parsed.is_transaction).toBe(false);
    expect(parsed.order_id).toBeNull();
  });

  it('keeps an explicitly configured X_ merchant prefix', () => {
    expect(extractOrderId('XXXX6789 X_99881', ['X_'])).toBe('X_99881');
  });

  it.each(['X9999', 'XXXX6789', 'xx1234', '1234XXXX6789', '****6789', 'VND1234000', 'USD1234', 'HSBC1234'])(
    'ignores %s as an order token and AI hint', (token) => {
      expect(extractOrderId(token)).toBeNull();
      expect(extractOrderId('LOTTE', [], token)).toBeNull();
      expect(extractOrderId(`${token} SHOP1234`, [], token)).toBe('SHOP1234');
    },
  );

  it('sends unfamiliar amounts and payment formats to AI but skips bare brand names', () => {
    const empty = parseBankNotification({ sender: '', text: '' });
    for (const cue of ['VND1234000', '+100,000', 'Payment received 50000', 'ZaloPay 123000']) {
      expect(shouldInvokeAiFallback(empty, '', cue)).toBe(true);
    }
    expect(shouldInvokeAiFallback(empty, '', 'Welcome to ZaloPay')).toBe(false);
  });
});
