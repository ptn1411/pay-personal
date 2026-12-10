import { parseHexRgb, type RgbColor } from '../shared/halftone';
import type { DailyBarBucket, PieSlice } from '../shared/report-charts';
import { encodeRgbPng } from './qr-png';

const W = 640;
const H = 360;

const BG_OUTER: RgbColor = [241, 245, 249];
const BG_CARD: RgbColor = [255, 255, 255];
const BORDER_CARD: RgbColor = [226, 232, 240];
const GRID_LINE: RgbColor = [226, 232, 240];
const INK_PRIMARY: RgbColor = [15, 23, 42];
const INK_SECONDARY: RgbColor = [71, 85, 105];
const INK_MUTED: RgbColor = [148, 163, 184];
const GREEN_BAR: RgbColor = [16, 185, 129];
const RED_BAR: RgbColor = [239, 68, 68];

// Compact 5x7 bitmap font (each row is 5 bits, MSB = left)
const FONT_5X7: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '!': [4, 4, 4, 4, 4, 0, 4],
  '%': [24, 25, 2, 4, 8, 19, 3],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '+': [0, 4, 4, 31, 4, 4, 0],
  ',': [0, 0, 0, 0, 0, 4, 8],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 0, 4],
  '/': [1, 2, 2, 4, 8, 8, 16],
  ':': [0, 4, 4, 0, 4, 4, 0],
  '|': [4, 4, 4, 4, 4, 4, 4],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 6, 8, 16, 31],
  '3': [31, 2, 4, 6, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 17, 25, 21, 19, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  a: [0, 0, 14, 1, 15, 17, 15],
  b: [16, 16, 22, 25, 17, 17, 30],
  c: [0, 0, 14, 16, 16, 17, 14],
  d: [1, 1, 13, 19, 17, 17, 15],
  e: [0, 0, 14, 17, 31, 16, 14],
  f: [6, 9, 8, 28, 8, 8, 8],
  g: [0, 15, 17, 17, 15, 1, 14],
  h: [16, 16, 22, 25, 17, 17, 17],
  i: [4, 0, 12, 4, 4, 4, 14],
  j: [2, 0, 6, 2, 2, 18, 12],
  k: [16, 16, 18, 20, 24, 20, 18],
  l: [12, 4, 4, 4, 4, 4, 14],
  m: [0, 0, 26, 21, 21, 21, 17],
  n: [0, 0, 22, 25, 17, 17, 17],
  o: [0, 0, 14, 17, 17, 17, 14],
  p: [0, 0, 30, 17, 30, 16, 16],
  q: [0, 0, 15, 17, 15, 1, 1],
  r: [0, 0, 22, 25, 16, 16, 16],
  s: [0, 0, 14, 16, 14, 1, 30],
  t: [8, 8, 28, 8, 8, 9, 6],
  u: [0, 0, 17, 17, 17, 19, 13],
  v: [0, 0, 17, 17, 17, 10, 4],
  w: [0, 0, 17, 17, 21, 21, 10],
  x: [0, 0, 17, 10, 4, 10, 17],
  y: [0, 0, 17, 17, 15, 1, 14],
  z: [0, 0, 31, 2, 4, 8, 31],
};

function foldToAscii(input: string): string {
  return (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/₫/g, 'd');
}

function truncateText(input: string, maxChars: number): string {
  const s = foldToAscii(input).trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 2))}..`;
}

function formatVndAscii(amount: number): string {
  const abs = Math.round(Math.abs(amount));
  const formatted = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${formatted} d`;
}

function formatCompactAscii(amount: number): string {
  const abs = Math.abs(amount);
  if (abs <= 0) return '0';
  if (abs >= 1_000_000_000) return `${(abs / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1_000_000) return `${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1_000) return `${Math.round(abs / 1_000)}k`;
  return String(Math.round(abs));
}

function createCanvas(): Uint8Array {
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    const p = i * 3;
    rgb[p] = BG_OUTER[0];
    rgb[p + 1] = BG_OUTER[1];
    rgb[p + 2] = BG_OUTER[2];
  }
  fillRoundedRect(rgb, 16, 16, W - 32, H - 32, 16, BG_CARD);
  strokeRect(rgb, 16, 16, W - 32, H - 32, BORDER_CARD);
  return rgb;
}

function setPixel(rgb: Uint8Array, x: number, y: number, c: RgbColor): void {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const p = (y * W + x) * 3;
  rgb[p] = c[0];
  rgb[p + 1] = c[1];
  rgb[p + 2] = c[2];
}

function fillRect(rgb: Uint8Array, x: number, y: number, w: number, h: number, c: RgbColor): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(W, Math.ceil(x + w));
  const y1 = Math.min(H, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const p = (py * W + px) * 3;
      rgb[p] = c[0];
      rgb[p + 1] = c[1];
      rgb[p + 2] = c[2];
    }
  }
}

function strokeRect(rgb: Uint8Array, x: number, y: number, w: number, h: number, c: RgbColor): void {
  fillRect(rgb, x, y, w, 1, c);
  fillRect(rgb, x, y + h - 1, w, 1, c);
  fillRect(rgb, x, y, 1, h, c);
  fillRect(rgb, x + w - 1, y, 1, h, c);
}

function fillRoundedRect(
  rgb: Uint8Array,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  c: RgbColor,
): void {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.ceil(x + w);
  const y1 = Math.ceil(y + h);
  const r2 = r * r;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      let dx = 0;
      let dy = 0;
      if (px < x0 + r && py < y0 + r) {
        dx = x0 + r - px;
        dy = y0 + r - py;
      } else if (px >= x1 - r && py < y0 + r) {
        dx = px - (x1 - r - 1);
        dy = y0 + r - py;
      } else if (px < x0 + r && py >= y1 - r) {
        dx = x0 + r - px;
        dy = py - (y1 - r - 1);
      } else if (px >= x1 - r && py >= y1 - r) {
        dx = px - (x1 - r - 1);
        dy = py - (y1 - r - 1);
      }
      if (dx * dx + dy * dy <= r2) {
        setPixel(rgb, px, py, c);
      }
    }
  }
}

function drawText(
  rgb: Uint8Array,
  rawText: string,
  x: number,
  y: number,
  scale: number,
  color: RgbColor,
  align: 'left' | 'center' | 'right' = 'left',
): void {
  const text = foldToAscii(rawText);
  const charAdvance = 6 * scale;
  const totalW = Math.max(0, text.length * charAdvance - scale);
  let cursorX = Math.round(x);
  if (align === 'center') cursorX = Math.round(x - totalW / 2);
  else if (align === 'right') cursorX = Math.round(x - totalW);
  const startY = Math.round(y);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const glyph = FONT_5X7[ch] || FONT_5X7[' '];
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) !== 0) {
          fillRect(rgb, cursorX + col * scale, startY + row * scale, scale, scale, color);
        }
      }
    }
    cursorX += charAdvance;
  }
}

export function renderPieChartPng(input: {
  title: string;
  subtitle: string;
  totalLabel: string;
  slices: PieSlice[];
}): Uint8Array {
  const rgb = createCanvas();

  // Header
  drawText(rgb, truncateText(input.title, 34), 32, 28, 2, INK_PRIMARY, 'left');
  drawText(rgb, truncateText(input.subtitle, 52), 32, 50, 2, INK_SECONDARY, 'left');
  fillRect(rgb, 32, 74, W - 64, 1, BORDER_CARD);

  if (input.slices.length === 0) {
    drawText(rgb, 'Chua co du lieu giao dich trong ky nay', W / 2, H / 2 - 8, 2, INK_MUTED, 'center');
    return encodeRgbPng(rgb, W, H, 1);
  }

  const cx = 160;
  const cy = 216;
  const rOuter = 104;
  const rInner = 52;
  const rOuter2 = rOuter * rOuter;
  const rInner2 = rInner * rInner;

  const totalVal = input.slices.reduce((acc, s) => acc + s.value, 0) || 1;
  const segments: Array<{ start: number; end: number; color: RgbColor }> = [];
  let cursor = -Math.PI / 2;
  for (const slice of input.slices) {
    const sweep = (slice.value / totalVal) * Math.PI * 2;
    segments.push({
      start: cursor,
      end: cursor + sweep,
      color: (parseHexRgb(slice.color) || [37, 99, 235]),
    });
    cursor += sweep;
  }

  for (let py = cy - rOuter - 2; py <= cy + rOuter + 2; py++) {
    for (let px = cx - rOuter - 2; px <= cx + rOuter + 2; px++) {
      const dx = px - cx;
      const dy = py - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > rOuter2 || d2 < rInner2) continue;

      let angle = Math.atan2(dy, dx);
      if (angle < -Math.PI / 2) angle += Math.PI * 2;

      for (const seg of segments) {
        if (angle >= seg.start && angle <= seg.end) {
          const p = (py * W + px) * 3;
          // Thin white separator between slices if >1 slice
          if (segments.length > 1 && d2 > (rInner + 2) * (rInner + 2)) {
            const dist = Math.sqrt(d2);
            const angDistStart = Math.abs(angle - seg.start) * dist;
            const angDistEnd = Math.abs(seg.end - angle) * dist;
            if (angDistStart < 1.2 || angDistEnd < 1.2) {
              rgb[p] = BG_CARD[0];
              rgb[p + 1] = BG_CARD[1];
              rgb[p + 2] = BG_CARD[2];
              break;
            }
          }
          rgb[p] = seg.color[0];
          rgb[p + 1] = seg.color[1];
          rgb[p + 2] = seg.color[2];
          break;
        }
      }
    }
  }

  // Center total inside donut
  drawText(rgb, 'TONG', cx, cy - 14, 1, INK_MUTED, 'center');
  drawText(rgb, truncateText(input.totalLabel, 12), cx, cy + 2, 1, INK_PRIMARY, 'center');

  // Right-side legend
  const legendX = 296;
  let legendY = 92;
  const rowStep = 36;
  for (const slice of input.slices.slice(0, 7)) {
    const c = (parseHexRgb(slice.color) || [37, 99, 235]);
    fillRoundedRect(rgb, legendX, legendY + 2, 12, 12, 3, c);
    drawText(rgb, truncateText(slice.label, 20), legendX + 18, legendY + 2, 2, INK_PRIMARY, 'left');
    const rightText = `${slice.percent.toFixed(1).replace(/\.0$/, '')}%`;
    drawText(rgb, rightText, W - 32, legendY + 2, 2, INK_PRIMARY, 'right');
    const subLine = `${formatVndAscii(slice.value)} (${slice.count} GD)`;
    drawText(rgb, subLine, legendX + 18, legendY + 19, 1, INK_SECONDARY, 'left');
    legendY += rowStep;
  }

  return encodeRgbPng(rgb, W, H, 1);
}

export function renderBarChartPng(input: {
  title: string;
  subtitle: string;
  creditTotal: number;
  debitTotal: number;
  bars: DailyBarBucket[];
}): Uint8Array {
  const rgb = createCanvas();

  drawText(rgb, truncateText(input.title, 32), 32, 28, 2, INK_PRIMARY, 'left');
  drawText(rgb, truncateText(input.subtitle, 44), 32, 50, 2, INK_SECONDARY, 'left');

  // Summary pills top-right
  drawText(rgb, `Thu: +${formatCompactAscii(input.creditTotal)}`, W - 32, 28, 2, GREEN_BAR, 'right');
  drawText(rgb, `Chi: -${formatCompactAscii(input.debitTotal)}`, W - 32, 50, 2, RED_BAR, 'right');

  fillRect(rgb, 32, 74, W - 64, 1, BORDER_CARD);

  if (input.bars.length === 0) {
    drawText(rgb, 'Chua co du lieu giao dich trong ky nay', W / 2, H / 2 - 8, 2, INK_MUTED, 'center');
    return encodeRgbPng(rgb, W, H, 1);
  }

  const plotLeft = 78;
  const plotRight = W - 34;
  const plotTop = 94;
  const plotBottom = 304;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const maxVal = Math.max(
    1000,
    ...input.bars.map((b) => Math.max(b.credit, b.debit)),
  );

  // Horizontal gridlines (0%, 50%, 100%)
  for (const frac of [0, 0.5, 1]) {
    const gy = Math.round(plotBottom - frac * plotH);
    fillRect(rgb, plotLeft, gy, plotW, 1, GRID_LINE);
    drawText(rgb, formatCompactAscii(maxVal * frac), plotLeft - 10, gy - 6, 2, INK_MUTED, 'right');
  }

  const n = input.bars.length;
  const colW = plotW / n;
  const barW = Math.max(3, Math.min(18, Math.floor((colW * 0.72) / 2)));
  const gap = Math.max(1, Math.min(4, Math.floor(barW * 0.25)));
  const labelStride = n <= 10 ? 1 : n <= 20 ? 2 : 4;

  for (let i = 0; i < n; i++) {
    const bar = input.bars[i];
    const cx = plotLeft + colW * i + colW / 2;
    const creditH = bar.credit > 0 ? Math.max(4, Math.round((bar.credit / maxVal) * plotH)) : 2;
    const debitH = bar.debit > 0 ? Math.max(4, Math.round((bar.debit / maxVal) * plotH)) : 2;

    fillRect(rgb, cx - barW - gap / 2, plotBottom - creditH, barW, creditH, bar.credit > 0 ? GREEN_BAR : BORDER_CARD);
    fillRect(rgb, cx + gap / 2, plotBottom - debitH, barW, debitH, bar.debit > 0 ? RED_BAR : BORDER_CARD);

    if (i % labelStride === 0 || i === n - 1) {
      drawText(rgb, bar.label, cx, plotBottom + 10, 1, INK_SECONDARY, 'center');
    }
  }

  // Bottom legend
  fillRoundedRect(rgb, plotLeft, 330, 10, 10, 2, GREEN_BAR);
  drawText(rgb, `Thu (+${formatVndAscii(input.creditTotal)})`, plotLeft + 16, 329, 2, INK_SECONDARY, 'left');
  fillRoundedRect(rgb, plotLeft + 265, 330, 10, 10, 2, RED_BAR);
  drawText(rgb, `Chi (-${formatVndAscii(input.debitTotal)})`, plotLeft + 281, 329, 2, INK_SECONDARY, 'left');

  return encodeRgbPng(rgb, W, H, 1);
}
