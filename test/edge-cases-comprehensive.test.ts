import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileBuilderPreviewRegex,
  compileTemplateToRegex,
  parseFlexibleAmount,
  parseFlexibleDateTime,
  runUniversalParserEngine,
  sanitizeUniversalParserRuleInput,
} from '../src/shared/universal-parser';
import type { UniversalParserConfig } from '../src/shared/types';
import { synthesizeVietnameseSpeech } from '../src/worker/tts';

describe('Universal Parser and Vietnamese TTS parity', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('compiles human-readable templates, handles builder field extractors, and parses flexible numbers & datetimes', () => {
    // 1. Template validation errors
    expect(compileTemplateToRegex('')).toMatchObject({ ok: false });
    expect(compileTemplateToRegex('x'.repeat(769))).toMatchObject({ ok: false });
    expect(compileTemplateToRegex('TK {badField} {amount}')).toMatchObject({
      ok: false,
      error: 'Biến template {badField} không hợp lệ',
    });
    expect(compileTemplateToRegex('{*} literal text')).toMatchObject({ ok: false });

    // 2. Template compilation & mid-line vs end-of-line {description}
    const tplMid = compileTemplateToRegex('PAY {*} AMT {amount} ND {description} END');
    expect(tplMid.ok).toBe(true);
    const tplEnd = compileTemplateToRegex('PAY AMT {amount} ND {description}');
    expect(tplEnd.ok).toBe(true);
    const midRes = new RegExp(tplMid.pattern, 'im').exec('PAY extra info AMT +125,000 ND DH2026 END');
    expect(midRes?.groups).toMatchObject({ amount: '+125,000', description: 'DH2026' });

    // 3. Rule Builder extraction across amount, digits, token, datetime, line
    const builderCheck = sanitizeUniversalParserRuleInput(
      {
        name: 'Builder Multi-field',
        mode: 'builder',
        builder_fields: [
          { field: 'account', prefix: 'TK:', suffix: '', kind: 'digits', required: false },
          { field: 'amount', prefix: 'So tien:', suffix: 'VND', kind: 'amount', required: true },
          { field: 'balance', prefix: 'So du:', suffix: 'VND', kind: 'amount', required: false },
          { field: 'transactionId', prefix: 'Ma GD:', suffix: '', kind: 'token', required: false },
          { field: 'occurredAt', prefix: 'Luc:', suffix: '', kind: 'datetime', required: false },
          { field: 'description', prefix: 'ND:', suffix: '', kind: 'line', required: false },
        ],
        sources: ['*'],
        required_fields: ['amount', 'transactionId'],
      },
      undefined,
      'default',
      '2026-12-09T10:00:00Z',
    );
    expect(builderCheck.error).toBeUndefined();
    const cfg: UniversalParserConfig = {
      schema_version: 1,
      builtin_fallback_enabled: false,
      rules: [builderCheck.rule!],
      saved_samples: [],
    };
    const builderHit = runUniversalParserEngine({
      payload: {
        message: 'TK: 10203040\nSo tien: +450.000 VND\nSo du: 5.450.000 VND\nMa GD: FT998877\nLuc: 09/12/2026 14:30:00\nND: Thanh toan DH7711',
      },
      config: cfg,
    });
    expect(builderHit.matched).toBe(true);
    expect(builderHit.normalized).toMatchObject({
      amount: 450000,
      direction: 'IN',
      account: '10203040',
      balance: 5450000,
      transactionId: 'FT998877',
      occurredAt: '2026-12-09T14:30:00+07:00',
      description: 'Thanh toan DH7711',
    });

    // Verify compileBuilderPreviewRegex anchors empty-suffix line fields & stops before non-empty suffixes
    const previewEmptySuf = compileBuilderPreviewRegex([
      { field: 'description', prefix: 'ND:', suffix: '', kind: 'line', required: true },
    ]);
    expect(new RegExp(previewEmptySuf, 'im').exec('ND: Thanh toan DH7711\nNext: line')?.groups?.description).toBe(
      'Thanh toan DH7711',
    );
    const previewWithSuf = compileBuilderPreviewRegex([
      { field: 'description', prefix: 'ND:', suffix: 'END', kind: 'line', required: true },
    ]);
    expect(new RegExp(previewWithSuf, 'im').exec('ND: Thanh toan DH7711 END tail')?.groups?.description).toBe(
      'Thanh toan DH7711',
    );

    // Missing required field ('transactionId') logs validation_errors & fails cleanly
    const builderMissingReq = runUniversalParserEngine({
      payload: { message: 'TK: 10203040\nSo tien: +450.000 VND\nND: no tx id' },
      config: cfg,
    });
    expect(builderMissingReq.matched).toBe(false);
    expect(builderMissingReq.rule_traces[0]?.validation_errors.length).toBeGreaterThan(0);

    // 4. Flexible amount & datetime normalization edge cases
    expect(parseFlexibleAmount('2.500.000')).toEqual({ amount: 2500000, directionHint: null });
    expect(parseFlexibleAmount('1,250.75')).toEqual({ amount: 1250.75, directionHint: null });
    expect(parseFlexibleAmount('1.250,50')).toEqual({ amount: 1250.5, directionHint: null });
    expect(parseFlexibleAmount('-85,000')).toEqual({ amount: 85000, directionHint: 'OUT' });
    expect(parseFlexibleAmount('Ghi nợ 50.000 VND')).toEqual({ amount: 50000, directionHint: 'OUT' });
    expect(parseFlexibleAmount('Ghi có 50.000 VND')).toEqual({ amount: 50000, directionHint: 'IN' });
    expect(parseFlexibleAmount('0')).toEqual({ amount: null, directionHint: null });
    expect(parseFlexibleAmount('not-a-number')).toEqual({ amount: null, directionHint: null });

    expect(parseFlexibleDateTime('2026-12-09T08:15:30')).toBe('2026-12-09T08:15:30+07:00');
    expect(parseFlexibleDateTime('09/12/26;08:15')).toBe('2026-12-09T08:15:00+07:00');
    expect(parseFlexibleDateTime('08:15:09 09/12/2026')).toBe('2026-12-09T08:15:09+07:00');
    expect(parseFlexibleDateTime('091226-08:15:09')).toBe('2026-12-09T08:15:09+07:00');
    expect(parseFlexibleDateTime('35/13/2026 08:15')).toBeNull();
    expect(parseFlexibleDateTime('')).toBeNull();
  });

  it('handles Vietnamese TTS chunking, mirror failover, Cloud Neural2 base64 MP3, and bounded 2MB/4MB caps', async () => {
    await expect(synthesizeVietnameseSpeech({ text: '   ' })).rejects.toThrow('Thiếu nội dung cần đọc');

    // 1. Multi-chunk Google Translate mirror failover with slow speed
    const seenUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.includes('translate.googleapis.com')) {
        return new Response('mirror busy', { status: 503 });
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200 });
    }) as typeof fetch;

    const longViText =
      'Đã nhận hai trăm năm mươi nghìn đồng từ khách hàng Nguyễn Văn A cho đơn hàng D H một không hai bốn. ' +
      'Cửa hàng xin chân thành cảm ơn quý khách đã thanh toán qua hệ thống chuyển khoản nhanh Napas hai bốn bảy.';
    const audio = await synthesizeVietnameseSpeech({ text: longViText, voice: 'google-vi-slow' });
    expect(seenUrls.length).toBeGreaterThanOrEqual(4); // >=2 chunks * 2 mirrors
    expect(seenUrls.some((u) => u.includes('ttsspeed=0.24'))).toBe(true);
    expect(audio.byteLength).toBeGreaterThanOrEqual(6);

    // 2. Oversized >2MB Translate TTS chunk triggers bounded abort -> throws error
    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 512));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    await expect(synthesizeVietnameseSpeech({ text: 'Xin chào' })).rejects.toThrow('Google TTS trả về lỗi');

    // 3. Google Cloud Neural2 voice with base64 audioContent + error/size guards
    const sampleMp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    const b64 = btoa(String.fromCharCode(...sampleMp3));
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ audioContent: b64 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    const cloudBytes = await synthesizeVietnameseSpeech({
      text: 'Nhận 100k',
      voice: 'vi-VN-Neural2-A',
      googleApiKey: 'gcp-key-test',
    });
    expect(Array.from(cloudBytes)).toEqual(Array.from(sampleMp3));

    globalThis.fetch = vi.fn(async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('Google Cloud TTS lỗi HTTP 403');

    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('không trả về dữ liệu âm thanh');

    globalThis.fetch = vi.fn(async () => {
      const hugeStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 256));
          controller.close();
        },
      });
      return new Response(hugeStream, { status: 200 });
    }) as typeof fetch;
    await expect(
      synthesizeVietnameseSpeech({ text: 'Nhận 100k', voice: 'vi-VN-Neural2-A', googleApiKey: 'gcp-key-test' }),
    ).rejects.toThrow('vượt quá giới hạn 4MB');
  });
});
