import { deflateSync } from 'node:zlib';
import QRCode from 'qrcode';
import {
  alignmentPatternCenters,
  buildDefaultHalftoneArtGrid,
  CANONICAL_HALFTONE_GRID_W,
  clampDarkRgb,
  DEFAULT_HALFTONE_PARAMS,
  getBankBrandRgb,
  isProtectedQrModule,
  normalizeColorMode,
  normalizeDitherMethod,
  parseHexRgb,
  type RgbColor,
  unpackDarkBits,
  unpackRgbGrid,
} from '../shared/halftone';
import type { HalftonePreset, QrStudioTemplate } from '../shared/types';
import { formatVND } from '../shared/vietqr';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crcVal = crc32(chunk.subarray(4, 8 + data.length));
  writeU32BE(chunk, 8 + data.length, crcVal);
  return chunk;
}

/** Encodes a compact 24-bit Truecolor PNG with PNG Up filter (type 2) + Zlib compression. */
export function encodeRgbPng(rgb: Uint8Array, width: number, height: number, deflateLevel = 4): Uint8Array {
  const rowBytes = width * 3;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (1 + rowBytes);
    const rowIn = y * rowBytes;
    if (y === 0) {
      raw[rowOut] = 0;
      raw.set(rgb.subarray(rowIn, rowIn + rowBytes), rowOut + 1);
    } else {
      raw[rowOut] = 2; // Up filter
      const prevIn = (y - 1) * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        raw[rowOut + 1 + i] = (rgb[rowIn + i] - rgb[prevIn + i]) & 0xff;
      }
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB truecolor
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: deflateLevel });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = makeChunk('IHDR', ihdr);
  const idatChunk = makeChunk('IDAT', compressed);
  const iendChunk = makeChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let pos = 0;
  out.set(sig, pos);
  pos += sig.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}

// Crisp 5x7 ASCII bitmap glyphs for PNG header/footer/badge labels without external font dependencies.
const FONT_5X7: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
  ',': ['00000', '00000', '00000', '00000', '00100', '00100', '01000'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
};

function asciiUpper(raw: string, maxLen: number): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toUpperCase()
    .replace(/[^A-Z0-9 .,:\/_+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

class RgbCanvas {
  readonly data: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
    bg: RgbColor = [255, 255, 255],
  ) {
    this.data = new Uint8Array(width * height * 3);
    this.fillRect(0, 0, width, height, bg);
  }

  setPixel(x: number, y: number, color: RgbColor): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 3;
    this.data[idx] = color[0];
    this.data[idx + 1] = color[1];
    this.data[idx + 2] = color[2];
  }

  fillRect(x: number, y: number, w: number, h: number, color: RgbColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    if (x0 >= x1 || y0 >= y1) return;

    const spanW = x1 - x0;
    const spanBytes = spanW * 3;
    const rowBytes = this.width * 3;
    const [r, g, b] = color;

    // Fast path: full-width grayscale fill -> single native TypedArray.fill
    if (x0 === 0 && spanW === this.width && r === g && g === b) {
      this.data.fill(r, y0 * rowBytes, y1 * rowBytes);
      return;
    }

    // Fill first row once, then copyWithin across subsequent rows
    const firstRowStart = y0 * rowBytes + x0 * 3;
    if (r === g && g === b) {
      this.data.fill(r, firstRowStart, firstRowStart + spanBytes);
    } else {
      for (let i = 0; i < spanBytes; i += 3) {
        this.data[firstRowStart + i] = r;
        this.data[firstRowStart + i + 1] = g;
        this.data[firstRowStart + i + 2] = b;
      }
    }

    const firstRowEnd = firstRowStart + spanBytes;
    for (let py = y0 + 1; py < y1; py++) {
      this.data.copyWithin(py * rowBytes + x0 * 3, firstRowStart, firstRowEnd);
    }
  }

  fillRoundedRect(x: number, y: number, w: number, h: number, radius: number, color: RgbColor): void {
    const r = Math.min(radius, w / 2, h / 2);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.floor(x + w);
    const y1 = Math.floor(y + h);
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        let inside = true;
        if (px < x0 + r && py < y0 + r) {
          inside = (px - (x0 + r)) ** 2 + (py - (y0 + r)) ** 2 <= r * r;
        } else if (px >= x1 - r && py < y0 + r) {
          inside = (px - (x1 - r - 1)) ** 2 + (py - (y0 + r)) ** 2 <= r * r;
        } else if (px < x0 + r && py >= y1 - r) {
          inside = (px - (x0 + r)) ** 2 + (py - (y1 - r - 1)) ** 2 <= r * r;
        } else if (px >= x1 - r && py >= y1 - r) {
          inside = (px - (x1 - r - 1)) ** 2 + (py - (y1 - r - 1)) ** 2 <= r * r;
        }
        if (inside) this.setPixel(px, py, color);
      }
    }
  }

  drawTextCentered(centerX: number, topY: number, text: string, scale: number, color: RgbColor): void {
    const clean = asciiUpper(text, 44);
    if (!clean) return;
    const glyphW = 5 * scale;
    const gap = Math.max(1, scale);
    const totalW = clean.length * glyphW + (clean.length - 1) * gap;
    let curX = Math.round(centerX - totalW / 2);
    for (let i = 0; i < clean.length; i++) {
      const rows = FONT_5X7[clean[i]] || FONT_5X7[' '];
      for (let ry = 0; ry < 7; ry++) {
        const line = rows[ry];
        for (let rx = 0; rx < 5; rx++) {
          if (line[rx] === '1') {
            this.fillRect(curX + rx * scale, topY + ry * scale, scale, scale, color);
          }
        }
      }
      curX += glyphW + gap;
    }
  }
}

export interface RenderVietQrPngOptions {
  payload: string;
  template?: QrStudioTemplate;
  bankCode: string;
  bankShortName?: string;
  accountNumber: string;
  accountHolder?: string;
  amount?: number;
  addInfo?: string;
  shopName?: string;
  badge?: string;
  dither?: string;
  contrast?: number;
  brightness?: number;
  colorMode?: string;
  fgColor?: string;
  bgColor?: string;
  preset?: HalftonePreset | null;
}

function drawCenterBadge(
  canvas: RgbCanvas,
  qrX: number,
  qrY: number,
  qrSize: number,
  badgeText: string,
  accent: RgbColor,
): void {
  const clean = asciiUpper(badgeText, 10);
  if (!clean) return;
  const maxBoxW = Math.floor(qrSize * 0.24);
  const scale = clean.length <= 4 ? 3 : 2;
  const textW = clean.length * (5 * scale) + Math.max(0, clean.length - 1) * scale;
  const boxW = Math.min(maxBoxW, Math.max(textW + 18, Math.floor(qrSize * 0.16)));
  const boxH = 7 * scale + 16;
  const bx = Math.round(qrX + (qrSize - boxW) / 2);
  const by = Math.round(qrY + (qrSize - boxH) / 2);
  canvas.fillRoundedRect(bx - 3, by - 3, boxW + 6, boxH + 6, 9, [255, 255, 255]);
  canvas.fillRoundedRect(bx, by, boxW, boxH, 7, accent);
  canvas.drawTextCentered(qrX + qrSize / 2, by + Math.round((boxH - 7 * scale) / 2), clean, scale, [255, 255, 255]);
}

function spaceAccount(acc: string): string {
  const clean = acc.trim();
  if (!/^\d+$/.test(clean)) return clean;
  return clean.replace(/(.{4})/g, '$1 ').trim();
}

const QR_PNG_CACHE_MAX = 64;
const qrPngCache = new Map<string, Uint8Array>();

function buildQrPngCacheKey(
  opts: RenderVietQrPngOptions,
  template: QrStudioTemplate,
  safeAddInfo: string,
  safeBadge: string,
): string {
  const p = opts.preset;
  const presetKey = p ? `${p.preset_id}:${p.created_at}:${p.bits_pack.slice(0, 24)}` : '';
  return JSON.stringify([
    opts.payload,
    template,
    opts.bankCode,
    opts.bankShortName || '',
    opts.accountNumber,
    opts.accountHolder || '',
    opts.amount ?? 0,
    safeAddInfo,
    opts.shopName || '',
    safeBadge,
    opts.dither || '',
    opts.contrast ?? '',
    opts.brightness ?? '',
    opts.colorMode || '',
    opts.fgColor || '',
    opts.bgColor || '',
    presetKey,
  ]);
}

function cacheQrPng(cacheKey: string, png: Uint8Array): Uint8Array {
  if (qrPngCache.size >= QR_PNG_CACHE_MAX) {
    const oldestKey = qrPngCache.keys().next().value;
    if (oldestKey !== undefined) qrPngCache.delete(oldestKey);
  }
  qrPngCache.set(cacheKey, png);
  return png.slice();
}

export function renderVietQrPng(opts: RenderVietQrPngOptions): Uint8Array {
  const template: QrStudioTemplate = opts.template || 'sepay';
  const safeAddInfo = typeof opts.addInfo === 'string' ? opts.addInfo.trim().slice(0, 80) : '';
  const badgeClean = typeof opts.badge === 'string' ? opts.badge.trim().slice(0, 12) : '';
  const cacheKey = buildQrPngCacheKey(opts, template, safeAddInfo, badgeClean);
  const cached = qrPngCache.get(cacheKey);
  if (cached) {
    qrPngCache.delete(cacheKey);
    qrPngCache.set(cacheKey, cached);
    return cached.slice();
  }

  const qr = QRCode.create(opts.payload, { errorCorrectionLevel: 'H' });
  const n = qr.modules.size;
  const data = qr.modules.data;
  const brand = getBankBrandRgb(opts.bankCode);
  const showDefaultBadge = badgeClean.toLowerCase() !== 'none';
  const resolvedBadge = badgeClean && badgeClean.toLowerCase() !== 'auto' && badgeClean.toLowerCase() !== 'none'
    ? badgeClean
    : template === 'halftone' || template === 'qronly'
      ? ''
      : 'VIETQR';

  if (template === 'halftone') {
    const preset = opts.preset || null;
    const dither = normalizeDitherMethod(opts.dither || preset?.dither || DEFAULT_HALFTONE_PARAMS.dither);
    const colorMode = normalizeColorMode(opts.colorMode || preset?.color_mode || 'custom');
    const parsedFg = parseHexRgb(opts.fgColor || preset?.fg);
    const parsedBg = parseHexRgb(opts.bgColor || preset?.bg);
    const bg: RgbColor = parsedBg ?? [255, 255, 255];
    const baseFg: RgbColor =
      colorMode === 'bank'
        ? clampDarkRgb(brand)
        : clampDarkRgb(parsedFg ?? [15, 23, 42]);

    const sub = 3;
    const subW = n * sub;
    const subPx = 4; // 4 px per sub-pixel -> 12 px per QR module
    const modPx = sub * subPx;
    const quiet = 3 * modPx;
    const qrPx = n * modPx + quiet * 2;
    const hasFooter = Boolean(opts.accountNumber);
    const footerH = hasFooter ? 104 : 0;
    const canvas = new RgbCanvas(qrPx, qrPx + footerH, bg);

    const gridW = preset ? preset.grid_w : CANONICAL_HALFTONE_GRID_W;
    const darkGrid = preset
      ? unpackDarkBits(preset.bits_pack, gridW * gridW)
      : buildDefaultHalftoneArtGrid(gridW, {
          dither,
          contrast: opts.contrast ?? 1.25,
          brightness: opts.brightness ?? 0,
        });
    const rgbGrid =
      preset && colorMode === 'photo' && preset.rgb_pack
        ? unpackRgbGrid(preset.rgb_pack, gridW * gridW)
        : undefined;

    const version = Math.floor(Math.max(0, n - 17) / 4);
    const centers = alignmentPatternCenters(version);

    for (let my = 0; my < n; my++) {
      for (let mx = 0; mx < n; mx++) {
        const qrDark = Boolean(data[my * n + mx]);
        const protectedMod = isProtectedQrModule(mx, my, n, centers);
        for (let sy = 0; sy < sub; sy++) {
          const gy = my * sub + sy;
          const srcY = gridW === subW ? gy : Math.min(gridW - 1, Math.floor((gy * gridW) / subW));
          for (let sx = 0; sx < sub; sx++) {
            const gx = mx * sub + sx;
            const srcX = gridW === subW ? gx : Math.min(gridW - 1, Math.floor((gx * gridW) / subW));
            const srcIdx = srcY * gridW + srcX;
            const isDark = protectedMod || (sx === 1 && sy === 1) ? qrDark : Boolean(darkGrid[srcIdx]);
            if (isDark) {
              const col = protectedMod ? baseFg : rgbGrid?.[srcIdx] ?? baseFg;
              canvas.fillRect(quiet + mx * modPx + sx * subPx, quiet + my * modPx + sy * subPx, subPx, subPx, col);
            }
          }
        }
      }
    }

    if (showDefaultBadge && resolvedBadge) {
      drawCenterBadge(canvas, quiet, quiet, n * modPx, resolvedBadge, baseFg);
    }

    if (hasFooter) {
      canvas.fillRect(24, qrPx, canvas.width - 48, 2, [226, 232, 240]);
      canvas.drawTextCentered(
        canvas.width / 2,
        qrPx + 14,
        `${(opts.bankShortName || opts.bankCode).toUpperCase()} - ${spaceAccount(opts.accountNumber)}`,
        2,
        baseFg,
      );
      if (opts.amount && opts.amount > 0) {
        canvas.drawTextCentered(
          canvas.width / 2,
          qrPx + 42,
          asciiUpper(formatVND(opts.amount), 36),
          2,
          [11, 107, 67],
        );
      }
      if (safeAddInfo) {
        canvas.drawTextCentered(canvas.width / 2, qrPx + 70, safeAddInfo, 2, [71, 85, 105]);
      }
    }

    return cacheQrPng(cacheKey, encodeRgbPng(canvas.data, canvas.width, canvas.height, 1));
  }

  // Standard sharp geometric templates: qronly | compact | sepay | standee
  // Enforce >= 4-module ISO/IEC 18004 quiet zone around QR so strict banking apps (CAKE, VCB, etc.) scan reliably.
  const modPx = template === 'qronly' ? 10 : 9;
  const quietPx = modPx * 4;
  const qrSize = n * modPx;
  const padX = template === 'qronly' ? quietPx : 42;
  const topBannerH = template === 'qronly' ? 0 : template === 'compact' ? 54 : template === 'standee' ? 92 : 76;
  const qrTop = template === 'qronly' ? quietPx : topBannerH + quietPx;
  const footerH = template === 'qronly' ? quietPx : template === 'compact' ? 92 : template === 'standee' ? 164 : 140;

  const canvasW = qrSize + padX * 2;
  const canvasH = qrTop + qrSize + footerH;
  const outerBg: RgbColor = template === 'standee' ? [241, 245, 249] : [255, 255, 255];
  const canvas = new RgbCanvas(canvasW, canvasH, outerBg);

  if (template === 'standee') {
    canvas.fillRoundedRect(10, 10, canvasW - 20, canvasH - 20, 20, [255, 255, 255]);
    canvas.fillRoundedRect(10, 10, canvasW - 20, topBannerH, 16, brand);
    canvas.fillRect(10, 26, canvasW - 20, topBannerH - 16, brand);
    canvas.drawTextCentered(canvasW / 2, 24, opts.shopName || 'QUET MA THANH TOAN', 2, [255, 255, 255]);
    canvas.drawTextCentered(
      canvasW / 2,
      54,
      `${(opts.bankShortName || opts.bankCode).toUpperCase()} VIETQR 24/7`,
      2,
      [226, 232, 240],
    );
  } else if (template === 'sepay') {
    canvas.fillRect(0, 0, canvasW, topBannerH, brand);
    canvas.drawTextCentered(
      canvasW / 2,
      18,
      `${(opts.bankShortName || opts.bankCode).toUpperCase()} - VIETQR PRO`,
      2,
      [255, 255, 255],
    );
    if (opts.shopName) {
      canvas.drawTextCentered(canvasW / 2, 46, opts.shopName, 2, [219, 234, 254]);
    }
  } else if (template === 'compact') {
    canvas.fillRect(0, 0, canvasW, 6, brand);
    canvas.drawTextCentered(
      canvasW / 2,
      20,
      `${(opts.bankShortName || opts.bankCode).toUpperCase()} - ${spaceAccount(opts.accountNumber)}`,
      2,
      [15, 23, 42],
    );
  }

  // Draw crisp dark QR modules (deep navy #0b1426 for high scanner contrast, unified with Web QR)
  const moduleDark: RgbColor = template === 'qronly' ? [11, 20, 38] : [15, 23, 42];
  const rectPadX = Math.min(quietPx, padX - (template === 'standee' ? 12 : 0));
  canvas.fillRect(padX - rectPadX, qrTop - quietPx, qrSize + rectPadX * 2, qrSize + quietPx * 2, [255, 255, 255]);
  for (let my = 0; my < n; my++) {
    for (let mx = 0; mx < n; mx++) {
      if (data[my * n + mx]) {
        canvas.fillRect(padX + mx * modPx, qrTop + my * modPx, modPx, modPx, moduleDark);
      }
    }
  }

  if (showDefaultBadge && resolvedBadge) {
    drawCenterBadge(canvas, padX, qrTop, qrSize, resolvedBadge, brand);
  }

  if (template !== 'qronly') {
    let fy = qrTop + qrSize + quietPx;
    if (opts.accountHolder && template !== 'compact') {
      canvas.drawTextCentered(canvasW / 2, fy, opts.accountHolder, 2, [15, 23, 42]);
      fy += 26;
    }
    if (template !== 'compact') {
      canvas.drawTextCentered(canvasW / 2, fy, `STK: ${spaceAccount(opts.accountNumber)}`, 2, brand);
      fy += 26;
    }
    if (opts.amount && opts.amount > 0) {
      canvas.drawTextCentered(canvasW / 2, fy, asciiUpper(formatVND(opts.amount), 36), 2, [11, 107, 67]);
      fy += 26;
    }
    if (safeAddInfo) {
      canvas.drawTextCentered(canvasW / 2, fy, `ND: ${safeAddInfo}`, 2, [71, 85, 105]);
    }
  }

  return cacheQrPng(cacheKey, encodeRgbPng(canvas.data, canvas.width, canvas.height, 1));
}
