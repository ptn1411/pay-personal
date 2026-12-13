import type {
  BankAccountRecord,
  ReceiptDividerStyle,
  ReceiptFontStyle,
  ReceiptStyleConfig,
  ReceiptTemplateId,
  TransactionRecord,
} from '../shared/types';
import { sanitizeReceiptLogoDataUrl } from '../shared/catalog';
import { formatVND } from '../shared/vietqr';
import { amountToVietnameseWords } from '../shared/vn-speech';

export function receiptAccountLabel(account: string): string {
  return `•••• ${account.slice(-4)}`;
}

export interface ReceiptTemplateMeta {
  id: ReceiptTemplateId;
  name: string;
  shapeLabel: string;
  desc: string;
  defaultAccent: string;
  defaultFont: ReceiptFontStyle;
  defaultDivider: ReceiptDividerStyle;
  defaultAlign: 'center' | 'left';
  isDark?: boolean;
}

export const RECEIPT_TEMPLATES: readonly ReceiptTemplateMeta[] = [
  {
    id: 'classic_thermal',
    name: 'Bill Nhiệt Răng Cưa',
    shapeLabel: 'Răng cưa trên & dưới',
    desc: 'Quán ăn, tạp hoá, siêu thị mini',
    defaultAccent: '#0f172a',
    defaultFont: 'mono',
    defaultDivider: 'dashed',
    defaultAlign: 'center',
  },
  {
    id: 'modern_card',
    name: 'Thẻ Bo Tròn Hiện Đại',
    shapeLabel: 'Thẻ bo tròn đầu màu',
    desc: 'Shop online, gửi ảnh qua Zalo',
    defaultAccent: '#1d4ed8',
    defaultFont: 'sans',
    defaultDivider: 'dashed',
    defaultAlign: 'center',
  },
  {
    id: 'ticket_stub',
    name: 'Cuống Vé Đục Lỗ',
    shapeLabel: 'Khoét tròn 2 bên cuống vé',
    desc: 'Cà phê, trà bánh, vé dịch vụ',
    defaultAccent: '#047857',
    defaultFont: 'sans',
    defaultDivider: 'dashed',
    defaultAlign: 'center',
  },
  {
    id: 'vintage_stamp',
    name: 'Tem Thư Cổ Điển',
    shapeLabel: 'Viền tem lượn sóng',
    desc: 'Tiệm bánh, thủ công, phong cách retro',
    defaultAccent: '#92400e',
    defaultFont: 'serif',
    defaultDivider: 'ornament',
    defaultAlign: 'center',
  },
  {
    id: 'luxury_frame',
    name: 'Khung Vát 8 Cạnh',
    shapeLabel: 'Vát 4 góc & khung đôi',
    desc: 'Spa, salon tóc, mỹ phẩm, boutique',
    defaultAccent: '#7c2d12',
    defaultFont: 'serif',
    defaultDivider: 'double',
    defaultAlign: 'center',
  },
  {
    id: 'minimal_nordic',
    name: 'Tối Giản Thanh Dọc',
    shapeLabel: 'Nẹp màu dọc bên trái',
    desc: 'Studio, phụ kiện, phong cách gọn sạch',
    defaultAccent: '#0f172a',
    defaultFont: 'sans',
    defaultDivider: 'solid',
    defaultAlign: 'left',
  },
  {
    id: 'bold_street',
    name: 'Cá Tính Viền Đậm',
    shapeLabel: 'Viền dày & bóng đổ cứng',
    desc: 'Local brand, barber, thời trang trẻ',
    defaultAccent: '#111827',
    defaultFont: 'mono',
    defaultDivider: 'solid',
    defaultAlign: 'left',
  },
  {
    id: 'corporate_invoice',
    name: 'Phiếu Thu Chuyên Nghiệp',
    shapeLabel: 'Đầu 2 cột & dòng kẻ sọc',
    desc: 'Điện máy, phòng khám, công ty dịch vụ',
    defaultAccent: '#1e40af',
    defaultFont: 'sans',
    defaultDivider: 'solid',
    defaultAlign: 'left',
  },
  {
    id: 'pastel_ribbon',
    name: 'Vòm Mềm Dễ Thương',
    shapeLabel: 'Đầu vòm cong mềm mại',
    desc: 'Trà sữa, tiệm hoa, quà tặng',
    defaultAccent: '#be185d',
    defaultFont: 'sans',
    defaultDivider: 'dotted',
    defaultAlign: 'center',
  },
  {
    id: 'dark_vip',
    name: 'Thẻ Đen Ánh Kim VIP',
    shapeLabel: 'Thẻ nền tối viền vàng đồng',
    desc: 'Nhà hàng, lounge, dịch vụ cao cấp',
    defaultAccent: '#d97706',
    defaultFont: 'sans',
    defaultDivider: 'solid',
    defaultAlign: 'center',
    isDark: true,
  },
];

export const RECEIPT_ACCENT_SWATCHES = [
  { label: 'Xanh dương', hex: '#1d4ed8' },
  { label: 'Đen than', hex: '#0f172a' },
  { label: 'Xanh ngọc', hex: '#047857' },
  { label: 'Hồng mâm xôi', hex: '#be185d' },
  { label: 'Nâu hổ phách', hex: '#92400e' },
  { label: 'Vàng đồng VIP', hex: '#d97706' },
  { label: 'Tím hoàng gia', hex: '#6d28d9' },
  { label: 'Đỏ son', hex: '#b91c1c' },
] as const;

export const PRESET_LOGO_EMBLEMS = [
  { key: 'coffee', label: 'Cà phê / Đồ uống' },
  { key: 'food', label: 'Quán ăn / Bếp' },
  { key: 'fashion', label: 'Thời trang / Shop' },
  { key: 'spa', label: 'Spa / Làm đẹp' },
  { key: 'mart', label: 'Siêu thị / Tạp hoá' },
  { key: 'flower', label: 'Hoa / Quà tặng' },
  { key: 'tech', label: 'Công nghệ / Điện tử' },
  { key: 'pharmacy', label: 'Nhà thuốc / Y tế' },
  { key: 'star', label: 'Thương hiệu Sao' },
  { key: 'monogram', label: 'Chữ đầu tên Shop' },
] as const;

export function getReceiptTemplateMeta(id: ReceiptTemplateId): ReceiptTemplateMeta {
  return RECEIPT_TEMPLATES.find((t) => t.id === id) || RECEIPT_TEMPLATES[0];
}

export function resolveEffectiveStyle(style: ReceiptStyleConfig): {
  meta: ReceiptTemplateMeta;
  align: 'center' | 'left';
  divider: ReceiptDividerStyle;
} {
  const meta = getReceiptTemplateMeta(style.template);
  const align = style.header_align === 'auto' ? meta.defaultAlign : style.header_align;
  const divider = style.divider_style === 'auto' ? meta.defaultDivider : style.divider_style;
  return { meta, align, divider };
}

function getShopMonogram(shopName: string): string {
  const words = String(shopName || 'PS')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
  }
  return (words[0] || 'PS').slice(0, 2).toUpperCase();
}

/** Generates a crisp 192x192 PNG data URL emblem for any of the 10 built-in shop icons. */
export function generatePresetLogoPngDataUrl(
  presetKey: string,
  accentColor: string,
  shopName: string,
): string {
  const size = 192;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const color = /^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : '#1d4ed8';

  // Background rounded badge with subtle double ring
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(0, 0, size, size, 42);
  ctx.fill();

  ctx.strokeStyle = 'rgba(255,255,255,0.38)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(10, 10, size - 20, size - 20, 34);
  ctx.stroke();

  ctx.strokeStyle = '#ffffff';
  ctx.fillStyle = '#ffffff';
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const cx = size / 2;
  const cy = size / 2;

  switch (presetKey) {
    case 'coffee': {
      // Cup body
      ctx.beginPath();
      ctx.roundRect(52, 74, 72, 62, [6, 6, 26, 26]);
      ctx.stroke();
      // Handle
      ctx.beginPath();
      ctx.arc(130, 100, 16, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
      // Saucer
      ctx.beginPath();
      ctx.moveTo(42, 148);
      ctx.lineTo(138, 148);
      ctx.stroke();
      // Steam lines
      for (const sx of [72, 90, 108]) {
        ctx.beginPath();
        ctx.moveTo(sx, 58);
        ctx.quadraticCurveTo(sx - 6, 46, sx + 2, 34);
        ctx.stroke();
      }
      break;
    }
    case 'food': {
      // Cloche dome + tray
      ctx.beginPath();
      ctx.arc(cx, 114, 48, Math.PI, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(38, 128);
      ctx.lineTo(154, 128);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, 60, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(56, 146);
      ctx.lineTo(136, 146);
      ctx.stroke();
      break;
    }
    case 'fashion': {
      // Shopping bag
      ctx.beginPath();
      ctx.roundRect(48, 70, 96, 82, 12);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, 70, 24, Math.PI, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(74, 104);
      ctx.lineTo(118, 104);
      ctx.stroke();
      break;
    }
    case 'spa': {
      // 3-petal lotus emblem
      ctx.beginPath();
      ctx.ellipse(cx, 92, 18, 42, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(cx - 24, 106, 14, 34, -0.55, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(cx + 24, 106, 14, 34, 0.55, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(54, 148);
      ctx.lineTo(138, 148);
      ctx.stroke();
      break;
    }
    case 'mart': {
      // Store awning & counter
      ctx.beginPath();
      ctx.roundRect(44, 82, 104, 68, 10);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(36, 78);
      ctx.lineTo(54, 48);
      ctx.lineTo(138, 48);
      ctx.lineTo(156, 78);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(78, 108, 36, 42, 4);
      ctx.stroke();
      break;
    }
    case 'flower': {
      // Blossom 6 petals + stem
      for (let i = 0; i < 6; i += 1) {
        const angle = (i * Math.PI) / 3;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(angle) * 26, 80 + Math.sin(angle) * 26, 14, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(cx, 80, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(cx, 118);
      ctx.lineTo(cx, 154);
      ctx.stroke();
      break;
    }
    case 'tech': {
      // Hexagon chip / spark
      ctx.beginPath();
      for (let i = 0; i < 6; i += 1) {
        const a = (i * Math.PI) / 3 - Math.PI / 6;
        const px = cx + Math.cos(a) * 50;
        const py = cy + Math.sin(a) * 50;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx + 4, 66);
      ctx.lineTo(cx - 14, 98);
      ctx.lineTo(cx + 6, 98);
      ctx.lineTo(cx - 4, 128);
      ctx.lineTo(cx + 18, 92);
      ctx.lineTo(cx - 2, 92);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'pharmacy': {
      // Medical shield / cross
      ctx.beginPath();
      ctx.roundRect(44, 44, 104, 104, 24);
      ctx.stroke();
      ctx.fillRect(cx - 11, 64, 22, 64);
      ctx.fillRect(64, cy - 11, 64, 22);
      break;
    }
    case 'star': {
      ctx.beginPath();
      for (let i = 0; i < 10; i += 1) {
        const r = i % 2 === 0 ? 52 : 22;
        const a = (i * Math.PI) / 5 - Math.PI / 2;
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
    default: {
      // Shop initials monogram
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '800 68px "Be Vietnam Pro", system-ui, sans-serif';
      ctx.fillText(getShopMonogram(shopName), cx, cy + 4);
      break;
    }
  }

  return canvas.toDataURL('image/png');
}

/** Downscales any uploaded File or data URI to <= 220px safe PNG/WebP data URL for D1 storage. */
export async function downscaleImageToLogoDataUrl(source: File | string, maxDim = 220): Promise<string> {
  const dataUri =
    typeof source === 'string'
      ? source
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Không đọc được tệp ảnh'));
          reader.readAsDataURL(source);
        });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Tệp vừa chọn không phải hình ảnh hợp lệ'));
    el.src = dataUri;
  });

  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const targetW = Math.max(24, Math.round((img.width || maxDim) * scale));
  const targetH = Math.max(24, Math.round((img.height || maxDim) * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Trình duyệt không hỗ trợ xử lý ảnh');
  ctx.drawImage(img, 0, 0, targetW, targetH);

  let out = canvas.toDataURL('image/png');
  if (out.length > 120_000) {
    out = canvas.toDataURL('image/webp', 0.84);
  }
  const clean = sanitizeReceiptLogoDataUrl(out);
  if (!clean) {
    throw new Error('Ảnh quá lớn sau khi nén, vui lòng chọn ảnh nhẹ hơn');
  }
  return clean;
}

export interface StyledReceiptRenderInput {
  mode: 'transaction' | 'custom';
  paperSize: 'k58' | 'k80' | 'a5';
  appTitle: string;
  shop: {
    shopName: string;
    address: string;
    phone: string;
    footerNote: string;
  };
  style: ReceiptStyleConfig;
  logoDataUrl: string;
  activeTx: TransactionRecord | null;
  txFormattedDt: { date: string; time: string } | null;
  billNumber: string;
  nowFormattedDt: { date: string; time: string };
  customerName: string;
  items: Array<{ id: string; name: string; qty: number; price: number }>;
  subtotal: number;
  discount: number;
  grandTotal: number;
  includeQrOnBill: boolean;
  chosenAccount: BankAccountRecord | null;
  billQrDataUrl: string;
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = w;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function resolveCanvasFontFamily(fontStyle: ReceiptFontStyle): { body: string; mono: string } {
  const mono = '"JetBrains Mono", monospace';
  if (fontStyle === 'mono') return { body: mono, mono };
  if (fontStyle === 'serif') return { body: 'Georgia, "Times New Roman", serif', mono };
  return { body: '"Be Vietnam Pro", system-ui, sans-serif', mono };
}

function loadImgOptional(src: string): Promise<HTMLImageElement | null> {
  if (!src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function buildChamferPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, c: number) {
  ctx.beginPath();
  ctx.moveTo(x + c, y);
  ctx.lineTo(x + w - c, y);
  ctx.lineTo(x + w, y + c);
  ctx.lineTo(x + w, y + h - c);
  ctx.lineTo(x + w - c, y + h);
  ctx.lineTo(x + c, y + h);
  ctx.lineTo(x, y + h - c);
  ctx.lineTo(x, y + c);
  ctx.closePath();
}

function buildZigzagReceiptPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  toothW = 14,
  toothH = 7,
) {
  const count = Math.max(8, Math.floor(w / toothW));
  const step = w / count;
  ctx.beginPath();
  ctx.moveTo(x, y + toothH);
  for (let i = 0; i < count; i += 1) {
    ctx.lineTo(x + (i + 0.5) * step, y);
    ctx.lineTo(x + (i + 1) * step, y + toothH);
  }
  ctx.lineTo(x + w, y + h - toothH);
  for (let i = count - 1; i >= 0; i -= 1) {
    ctx.lineTo(x + (i + 0.5) * step, y + h);
    ctx.lineTo(x + i * step, y + h - toothH);
  }
  ctx.closePath();
}

/** Renders the active receipt template, logo, shape silhouette, and QR onto a high-contrast PNG Blob. */
export async function renderStyledReceiptBlob(input: StyledReceiptRenderInput): Promise<Blob> {
  const { mode, paperSize, shop, style, activeTx, txFormattedDt, billNumber, nowFormattedDt, customerName, items } =
    input;
  if (mode === 'transaction' && !activeTx) {
    throw new Error('Chưa chọn giao dịch để xuất ảnh');
  }

  const { meta, align, divider } = resolveEffectiveStyle(style);
  const accent = style.accent_color || meta.defaultAccent;
  const isDark = Boolean(meta.isDark);
  const fonts = resolveCanvasFontFamily(style.font_style);

  const outerPad = 24;
  const cardW = paperSize === 'k58' ? 540 : paperSize === 'a5' ? 820 : 640;
  const canvasW = cardW + outerPad * 2;
  const padX = paperSize === 'k58' ? 28 : 42;
  const contentW = cardW - padX * 2;

  const [logoImg, qrImg] = await Promise.all([
    style.show_logo ? loadImgOptional(input.logoDataUrl) : Promise.resolve(null),
    mode === 'custom' && input.includeQrOnBill && input.chosenAccount && input.billQrDataUrl
      ? loadImgOptional(input.billQrDataUrl)
      : Promise.resolve(null),
  ]);

  // Measure dynamic text height accurately before allocating final canvas
  const mCanvas = document.createElement('canvas');
  mCanvas.width = canvasW;
  mCanvas.height = 100;
  const mctx = mCanvas.getContext('2d');
  if (!mctx) throw new Error('Trình duyệt không hỗ trợ tạo ảnh');

  const shopNameText = shop.shopName || input.appTitle;
  mctx.font = `500 17px ${fonts.body}`;
  const addrLines = shop.address ? wrapCanvasText(mctx, shop.address, contentW) : [];
  const taglineLines = style.custom_tagline ? wrapCanvasText(mctx, style.custom_tagline, contentW) : [];
  const footerLines = wrapCanvasText(mctx, shop.footerNote || 'Cảm ơn Quý khách!', contentW);
  const txDescLines =
    mode === 'transaction' && activeTx?.description
      ? wrapCanvasText(mctx, `Nội dung: ${activeTx.description}`, contentW)
      : [];
  const amountVal = mode === 'transaction' ? activeTx?.amount || 0 : input.grandTotal;
  const totalWordsLines = wrapCanvasText(mctx, `(${amountToVietnameseWords(amountVal)})`, contentW - 28);

  const logoDrawSize = logoImg ? Math.round(style.logo_size * 1.45) : 0;
  const headerTopExtra =
    meta.id === 'modern_card' || meta.id === 'pastel_ribbon'
      ? 36
      : meta.id === 'classic_thermal' || meta.id === 'vintage_stamp'
        ? 34
        : 28;
  const headerHeight =
    headerTopExtra +
    (logoDrawSize > 0 ? logoDrawSize + 14 : 0) +
    36 +
    taglineLines.length * 22 +
    addrLines.length * 23 +
    (shop.phone ? 24 : 0) +
    22;

  let bodyHeight = 0;
  if (mode === 'transaction' && activeTx) {
    bodyHeight =
      260 +
      totalWordsLines.length * 22 +
      (txDescLines.length > 0 ? txDescLines.length * 23 + 26 : 0);
  } else {
    bodyHeight =
      180 +
      items.length * 52 +
      (input.discount > 0 ? 30 : 0) +
      100 +
      totalWordsLines.length * 22 +
      (qrImg ? 286 : 0);
  }
  const stampBonus = style.stamp_label ? 30 : 0;
  const cardH = Math.max(540, headerHeight + bodyHeight + stampBonus + footerLines.length * 24 + 54);
  const canvasH = cardH + outerPad * 2 + (meta.id === 'bold_street' ? 8 : 0);

  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Trình duyệt không hỗ trợ tạo ảnh');

  // Outer studio canvas background so shaped edges stand out when downloaded
  ctx.fillStyle = isDark ? '#0f172a' : '#e2e8f0';
  ctx.fillRect(0, 0, canvasW, canvasH);

  const cx = outerPad;
  const cy = outerPad;
  const bgCard =
    meta.id === 'dark_vip'
      ? '#111827'
      : meta.id === 'vintage_stamp'
        ? '#fdfaf3'
        : meta.id === 'luxury_frame'
          ? '#fafaf9'
          : '#ffffff';
  const fgPrimary = isDark ? '#f8fafc' : '#0f172a';
  const fgSecondary = isDark ? '#cbd5e1' : '#475569';
  const fgDivider = isDark ? 'rgba(255,255,255,0.22)' : '#cbd5e1';

  // Perforation vertical coordinate for ticket_stub (right above total/QR)
  const ticketPerfY = cy + cardH - (qrImg ? 350 : 120);

  // 1. Card Silhouette & Border
  ctx.save();
  if (meta.id === 'bold_street') {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(cx + 8, cy + 8, cardW, cardH);
    ctx.fillStyle = bgCard;
    ctx.fillRect(cx, cy, cardW, cardH);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 4;
    ctx.strokeRect(cx, cy, cardW, cardH);
    ctx.beginPath();
    ctx.rect(cx, cy, cardW, cardH);
    ctx.clip();
  } else if (meta.id === 'classic_thermal') {
    buildZigzagReceiptPath(ctx, cx, cy, cardW, cardH, 16, 8);
    ctx.fillStyle = bgCard;
    ctx.fill();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.clip();
  } else if (meta.id === 'luxury_frame') {
    buildChamferPath(ctx, cx, cy, cardW, cardH, 20);
    ctx.fillStyle = bgCard;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.clip();
    buildChamferPath(ctx, cx + 10, cy + 10, cardW - 20, cardH - 20, 14);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1;
    ctx.stroke();
  } else if (meta.id === 'vintage_stamp') {
    ctx.fillStyle = bgCard;
    ctx.fillRect(cx, cy, cardW, cardH);
    // Scalloped stamp cutouts along top & bottom edges
    ctx.fillStyle = '#e2e8f0';
    for (let sx = cx + 14; sx < cx + cardW - 8; sx += 22) {
      ctx.beginPath();
      ctx.arc(sx, cy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, cy + cardH, 7, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(cx + 12, cy + 14, cardW - 24, cardH - 28);
    ctx.strokeStyle = 'rgba(146, 64, 14, 0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 17, cy + 19, cardW - 34, cardH - 38);
  } else if (meta.id === 'modern_card' || meta.id === 'pastel_ribbon' || meta.id === 'ticket_stub' || meta.id === 'dark_vip') {
    ctx.beginPath();
    ctx.roundRect(cx, cy, cardW, cardH, meta.id === 'ticket_stub' ? 18 : 24);
    ctx.fillStyle = bgCard;
    ctx.fill();
    ctx.strokeStyle = meta.id === 'dark_vip' ? accent : '#cbd5e1';
    ctx.lineWidth = meta.id === 'dark_vip' ? 2 : 1.5;
    ctx.stroke();
    ctx.clip();
  } else {
    ctx.beginPath();
    ctx.roundRect(cx, cy, cardW, cardH, 6);
    ctx.fillStyle = bgCard;
    ctx.fill();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.clip();
  }

  // Inner accent structures
  if (meta.id === 'minimal_nordic') {
    ctx.fillStyle = accent;
    ctx.fillRect(cx, cy, 10, cardH);
  } else if (meta.id === 'corporate_invoice') {
    ctx.fillStyle = accent;
    ctx.fillRect(cx, cy, cardW, 10);
  } else if (meta.id === 'dark_vip') {
    ctx.strokeStyle = 'rgba(217, 119, 6, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(cx + 10, cy + 10, cardW - 20, cardH - 20, 16);
    ctx.stroke();
  } else if (meta.id === 'modern_card') {
    ctx.fillStyle = accent;
    ctx.fillRect(cx, cy, cardW, headerHeight);
  } else if (meta.id === 'pastel_ribbon') {
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + cardW, cy);
    ctx.lineTo(cx + cardW, cy + headerHeight - 18);
    ctx.quadraticCurveTo(cx + cardW / 2, cy + headerHeight + 22, cx, cy + headerHeight - 18);
    ctx.closePath();
    ctx.fill();
  } else if (meta.id === 'bold_street') {
    ctx.fillStyle = accent;
    ctx.fillRect(cx, cy, cardW, headerHeight);
  }

  // 2. Header Content
  const headerColored = meta.id === 'modern_card' || meta.id === 'pastel_ribbon' || meta.id === 'bold_street';
  const hFg = headerColored ? '#ffffff' : fgPrimary;
  const hSubFg = headerColored ? 'rgba(255,255,255,0.88)' : fgSecondary;
  const hX = align === 'left' ? cx + padX + (meta.id === 'minimal_nordic' ? 8 : 0) : cx + cardW / 2;

  let y = cy + (meta.id === 'classic_thermal' || meta.id === 'vintage_stamp' ? 36 : 30);

  if (logoImg && logoDrawSize > 0) {
    const lx = align === 'left' ? hX : cx + cardW / 2 - logoDrawSize / 2;
    ctx.save();
    ctx.beginPath();
    if (style.logo_shape === 'circle') {
      ctx.arc(lx + logoDrawSize / 2, y + logoDrawSize / 2, logoDrawSize / 2, 0, Math.PI * 2);
    } else if (style.logo_shape === 'rounded') {
      ctx.roundRect(lx, y, logoDrawSize, logoDrawSize, 14);
    } else {
      ctx.rect(lx, y, logoDrawSize, logoDrawSize);
    }
    ctx.clip();
    ctx.drawImage(logoImg, lx, y, logoDrawSize, logoDrawSize);
    ctx.restore();
    if (headerColored) {
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (style.logo_shape === 'circle') {
        ctx.arc(lx + logoDrawSize / 2, y + logoDrawSize / 2, logoDrawSize / 2, 0, Math.PI * 2);
      } else if (style.logo_shape === 'rounded') {
        ctx.roundRect(lx, y, logoDrawSize, logoDrawSize, 14);
      } else {
        ctx.rect(lx, y, logoDrawSize, logoDrawSize);
      }
      ctx.stroke();
    }
    y += logoDrawSize + 14;
  }

  ctx.textAlign = align;
  ctx.fillStyle = hFg;
  ctx.font = `800 25px ${fonts.body}`;
  ctx.fillText(shopNameText.toUpperCase(), hX, y + 20);
  y += 30;

  if (taglineLines.length > 0) {
    ctx.fillStyle = headerColored ? '#ffffff' : accent;
    ctx.font = `600 16px ${fonts.body}`;
    for (const tl of taglineLines) {
      ctx.fillText(tl, hX, y + 14);
      y += 22;
    }
  }
  if (addrLines.length > 0) {
    ctx.fillStyle = hSubFg;
    ctx.font = `500 16px ${fonts.body}`;
    for (const al of addrLines) {
      ctx.fillText(al, hX, y + 14);
      y += 22;
    }
  }
  if (shop.phone) {
    ctx.fillStyle = hSubFg;
    ctx.font = `500 16px ${fonts.mono}`;
    ctx.fillText(`ĐT: ${shop.phone}`, hX, y + 14);
    y += 24;
  }

  y = Math.max(y + 18, cy + headerHeight + 16);

  const drawDivider = (kind: ReceiptDividerStyle = divider) => {
    ctx.save();
    if (kind === 'ornament') {
      ctx.strokeStyle = fgDivider;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx + padX, y);
      ctx.lineTo(cx + cardW / 2 - 20, y);
      ctx.moveTo(cx + cardW / 2 + 20, y);
      ctx.lineTo(cx + cardW - padX, y);
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = accent;
      ctx.font = `700 16px ${fonts.body}`;
      ctx.fillText('❖', cx + cardW / 2, y + 5);
    } else if (kind === 'double') {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx + padX, y - 2);
      ctx.lineTo(cx + cardW - padX, y - 2);
      ctx.moveTo(cx + padX, y + 3);
      ctx.lineTo(cx + cardW - padX, y + 3);
      ctx.stroke();
    } else {
      ctx.strokeStyle = fgDivider;
      ctx.lineWidth = 2;
      if (kind === 'dashed') ctx.setLineDash([7, 5]);
      if (kind === 'dotted') ctx.setLineDash([2, 5]);
      ctx.beginPath();
      ctx.moveTo(cx + padX, y);
      ctx.lineTo(cx + cardW - padX, y);
      ctx.stroke();
    }
    ctx.restore();
    y += 22;
  };

  const drawKv = (label: string, val: string, bold = false, mono = false) => {
    ctx.textAlign = 'left';
    ctx.fillStyle = fgSecondary;
    ctx.font = `500 17px ${fonts.body}`;
    ctx.fillText(label, cx + padX, y);

    ctx.textAlign = 'right';
    ctx.fillStyle = fgPrimary;
    ctx.font = `${bold ? '700' : '500'} 17px ${mono ? fonts.mono : fonts.body}`;
    ctx.fillText(val, cx + cardW - padX, y);
    y += 27;
  };

  if (!headerColored) drawDivider();

  const drawStampIfPresent = (stampX: number, stampY: number) => {
    if (!style.stamp_label) return;
    ctx.save();
    ctx.translate(stampX, stampY);
    ctx.rotate(-0.14);
    ctx.font = `800 15px ${fonts.mono}`;
    const tw = Math.max(110, ctx.measureText(style.stamp_label).width + 26);
    const stampColor = style.stamp_label.includes('CHỜ') ? '#d97706' : isDark ? '#fbbf24' : '#059669';
    ctx.strokeStyle = stampColor;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(-tw / 2, -16, tw, 32);
    ctx.lineWidth = 1;
    ctx.strokeRect(-tw / 2 + 3, -13, tw - 6, 26);
    ctx.fillStyle = stampColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(style.stamp_label, 0, 1);
    ctx.restore();
  };

  if (mode === 'transaction' && activeTx) {
    ctx.textAlign = 'center';
    ctx.fillStyle = isDark ? accent : fgPrimary;
    ctx.font = `800 20px ${fonts.body}`;
    ctx.fillText('PHIẾU XÁC NHẬN THANH TOÁN', cx + cardW / 2, y);
    y += 30;

    drawKv('Số phiếu:', `#${activeTx.id}`, true, true);
    drawKv('Thời gian:', `${txFormattedDt?.date || ''} ${txFormattedDt?.time || ''}`.trim(), false, true);
    drawKv('Ngân hàng:', activeTx.bank_name, true, false);
    if (activeTx.account_number) drawKv('Số TK:', receiptAccountLabel(activeTx.account_number), false, true);
    if (activeTx.order_id) drawKv('Mã đơn:', activeTx.order_id, true, true);
    if (activeTx.reference_code) drawKv('Mã tham chiếu:', activeTx.reference_code, false, true);
    if (activeTx.sender_name) drawKv('Người gửi:', activeTx.sender_name, false, false);

    y += 4;
    drawDivider();

    const boxH = 88 + totalWordsLines.length * 22;
    ctx.fillStyle = isDark ? 'rgba(217,119,6,0.12)' : '#f0fdf4';
    ctx.strokeStyle = isDark ? accent : '#86efac';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(cx + padX, y, contentW, boxH, 10);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = isDark ? accent : '#166534';
    ctx.font = `700 15px ${fonts.body}`;
    ctx.fillText(activeTx.transaction_type === 'debit' ? 'SỐ TIỀN ĐÃ CHI' : 'ĐÃ THANH TOÁN', cx + cardW / 2, y + 26);
    ctx.fillStyle = fgPrimary;
    ctx.font = `800 30px ${fonts.mono}`;
    ctx.fillText(formatVND(activeTx.amount), cx + cardW / 2, y + 64);
    ctx.fillStyle = fgSecondary;
    ctx.font = `500 15px ${fonts.body}`;
    let wy = y + 90;
    for (const wl of totalWordsLines) {
      ctx.fillText(wl, cx + cardW / 2, wy);
      wy += 22;
    }
    drawStampIfPresent(cx + cardW - padX - 66, y + 20);
    y += boxH + 20;

    if (txDescLines.length > 0) {
      drawDivider();
      ctx.textAlign = 'left';
      ctx.fillStyle = fgSecondary;
      ctx.font = `500 16px ${fonts.body}`;
      for (const dl of txDescLines) {
        ctx.fillText(dl, cx + padX, y);
        y += 22;
      }
    }
  } else {
    ctx.textAlign = 'center';
    ctx.fillStyle = isDark ? accent : fgPrimary;
    ctx.font = `800 20px ${fonts.body}`;
    ctx.fillText('HOÁ ĐƠN THANH TOÁN', cx + cardW / 2, y);
    y += 30;

    drawKv('Số HĐ:', billNumber, true, true);
    drawKv('Ngày:', `${nowFormattedDt.date} ${nowFormattedDt.time}`, false, true);
    if (customerName.trim()) drawKv('Khách hàng:', customerName.trim(), false, false);

    y += 4;
    drawDivider();

    // Item table header
    ctx.fillStyle = fgSecondary;
    ctx.font = `700 15px ${fonts.body}`;
    ctx.textAlign = 'left';
    ctx.fillText('Tên hàng', cx + padX, y);
    ctx.textAlign = 'center';
    ctx.fillText('SL', cx + padX + contentW * 0.64, y);
    ctx.textAlign = 'right';
    ctx.fillText('T.Tiền', cx + cardW - padX, y);
    y += 10;
    ctx.strokeStyle = fgDivider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx + padX, y);
    ctx.lineTo(cx + cardW - padX, y);
    ctx.stroke();
    y += 24;

    items.forEach((it, idx) => {
      if (meta.id === 'corporate_invoice' && idx % 2 === 1) {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(cx + padX - 4, y - 16, contentW + 8, 44);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = fgPrimary;
      ctx.font = `600 17px ${fonts.body}`;
      ctx.fillText((it.name || '—').slice(0, 32), cx + padX, y);

      ctx.textAlign = 'center';
      ctx.font = `600 17px ${fonts.mono}`;
      ctx.fillText(String(it.qty), cx + padX + contentW * 0.64, y);

      ctx.textAlign = 'right';
      ctx.fillText(formatVND(it.qty * it.price), cx + cardW - padX, y);
      y += 21;

      ctx.textAlign = 'left';
      ctx.fillStyle = fgSecondary;
      ctx.font = `500 14px ${fonts.mono}`;
      ctx.fillText(formatVND(it.price), cx + padX, y);
      y += 26;
    });

    y += 4;
    drawDivider();
    drawKv('Tạm tính:', formatVND(input.subtotal), false, true);
    if (input.discount > 0) drawKv('Giảm giá:', `-${formatVND(input.discount)}`, false, true);

    const boxH = 88 + totalWordsLines.length * 22;
    ctx.fillStyle = isDark ? 'rgba(255,255,255,0.05)' : meta.id === 'pastel_ribbon' ? '#fdf2f8' : '#f8fafc';
    ctx.strokeStyle = isDark || meta.id === 'bold_street' ? accent : fgDivider;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(cx + padX, y, contentW, boxH, meta.id === 'pastel_ribbon' || meta.id === 'modern_card' ? 16 : 8);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = fgSecondary;
    ctx.font = `700 15px ${fonts.body}`;
    ctx.fillText('TỔNG CỘNG', cx + cardW / 2, y + 26);
    ctx.fillStyle = isDark ? accent : meta.id === 'pastel_ribbon' || meta.id === 'modern_card' ? accent : '#0b6b43';
    ctx.font = `800 30px ${fonts.mono}`;
    ctx.fillText(formatVND(input.grandTotal), cx + cardW / 2, y + 64);
    ctx.fillStyle = fgSecondary;
    ctx.font = `500 15px ${fonts.body}`;
    let wy = y + 90;
    for (const wl of totalWordsLines) {
      ctx.fillText(wl, cx + cardW / 2, wy);
      wy += 22;
    }
    drawStampIfPresent(cx + cardW - padX - 66, y + 20);
    y += boxH + 22;

    if (qrImg && input.chosenAccount) {
      drawDivider();
      const qrSize = 196;
      const qrX = cx + cardW / 2 - qrSize / 2;
      if (isDark) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.roundRect(qrX - 10, y - 4, qrSize + 20, qrSize + 20, 12);
        ctx.fill();
        ctx.drawImage(qrImg, qrX, y + 6, qrSize, qrSize);
        y += qrSize + 30;
      } else {
        ctx.drawImage(qrImg, qrX, y, qrSize, qrSize);
        y += qrSize + 22;
      }
      ctx.textAlign = 'center';
      ctx.fillStyle = fgSecondary;
      ctx.font = `600 15px ${fonts.body}`;
      ctx.fillText(`${input.chosenAccount.bank_name} · ${receiptAccountLabel(input.chosenAccount.account_number)}`, cx + cardW / 2, y);
      y += 22;
      ctx.fillStyle = fgPrimary;
      ctx.font = `700 15px ${fonts.mono}`;
      ctx.fillText(`Nội dung CK: ${billNumber}`, cx + cardW / 2, y);
      y += 24;
    }
  }

  drawDivider();
  ctx.textAlign = 'center';
  ctx.fillStyle = fgSecondary;
  ctx.font = `600 15px ${fonts.body}`;
  for (const fl of footerLines) {
    ctx.fillText(fl, cx + cardW / 2, y);
    y += 21;
  }

  ctx.restore();

  // Ticket stub side semicircular punch-out holes (drawn after restore so holes bite cleanly out of card edges)
  if (meta.id === 'ticket_stub') {
    const holeY = Math.min(cy + cardH - 50, Math.max(cy + headerHeight + 80, ticketPerfY));
    ctx.fillStyle = '#e2e8f0';
    ctx.beginPath();
    ctx.arc(cx, holeY, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + cardW, holeY, 13, 0, Math.PI * 2);
    ctx.fill();
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Không thể xuất dữ liệu ảnh PNG');
  return blob;
}
