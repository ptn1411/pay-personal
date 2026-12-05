export interface VietQRBank {
  code: string;
  bin: string;
  shortName: string;
  name: string;
  logo: string;
  aliases?: string[];
}

export const VIETQR_BANKS: readonly VietQRBank[] = [
  { code: 'VCB', bin: '970436', shortName: 'Vietcombank', name: 'Ngân hàng TMCP Ngoại Thương Việt Nam', logo: 'https://cdn.vietqr.io/img/VCB.png', aliases: ['VIETCOMBANK'] },
  { code: 'MB', bin: '970422', shortName: 'MBBank', name: 'Ngân hàng TMCP Quân đội', logo: 'https://cdn.vietqr.io/img/MB.png', aliases: ['MBBANK', 'MB BANK'] },
  { code: 'TCB', bin: '970407', shortName: 'Techcombank', name: 'Ngân hàng TMCP Kỹ thương Việt Nam', logo: 'https://cdn.vietqr.io/img/TCB.png', aliases: ['TECHCOMBANK'] },
  { code: 'ACB', bin: '970416', shortName: 'ACB', name: 'Ngân hàng TMCP Á Châu', logo: 'https://cdn.vietqr.io/img/ACB.png', aliases: ['A CHAU', 'Á CHÂU'] },
  { code: 'ICB', bin: '970415', shortName: 'VietinBank', name: 'Ngân hàng TMCP Công thương Việt Nam', logo: 'https://cdn.vietqr.io/img/ICB.png', aliases: ['VTB', 'CTG', 'VIETINBANK'] },
  { code: 'BIDV', bin: '970418', shortName: 'BIDV', name: 'Ngân hàng TMCP Đầu tư và Phát triển Việt Nam', logo: 'https://cdn.vietqr.io/img/BIDV.png' },
  { code: 'TPB', bin: '970423', shortName: 'TPBank', name: 'Ngân hàng TMCP Tiên Phong', logo: 'https://cdn.vietqr.io/img/TPB.png', aliases: ['TPBANK'] },
  { code: 'VPB', bin: '970432', shortName: 'VPBank', name: 'Ngân hàng TMCP Việt Nam Thịnh Vượng', logo: 'https://cdn.vietqr.io/img/VPB.png', aliases: ['VPBANK'] },
  { code: 'CAKE', bin: '546034', shortName: 'CAKE', name: 'Ngân hàng số CAKE by VPBank', logo: 'https://cdn.vietqr.io/img/CAKE.png', aliases: ['CAKE BANK', 'CAKE BY VPBANK'] },
  { code: 'TIMO', bin: '963388', shortName: 'Timo', name: 'Ngân hàng số Timo by BVBank', logo: 'https://vietqr.net/portal-service/resources/icons/TIMO.png', aliases: ['TIMO BANK', 'TIMO DIGITAL BANK', 'TIMO BY BVBANK'] },
  { code: 'STB', bin: '970403', shortName: 'Sacombank', name: 'Ngân hàng TMCP Sài Gòn Thương Tín', logo: 'https://cdn.vietqr.io/img/STB.png', aliases: ['SACOMBANK'] },
  { code: 'VIB', bin: '970441', shortName: 'VIB', name: 'Ngân hàng TMCP Quốc tế Việt Nam', logo: 'https://cdn.vietqr.io/img/VIB.png' },
  { code: 'MSB', bin: '970426', shortName: 'MSB', name: 'Ngân hàng TMCP Hàng Hải Việt Nam', logo: 'https://cdn.vietqr.io/img/MSB.png' },
  { code: 'HDB', bin: '970437', shortName: 'HDBank', name: 'Ngân hàng TMCP Phát triển TP.HCM', logo: 'https://cdn.vietqr.io/img/HDB.png', aliases: ['HDBANK'] },
  { code: 'SHB', bin: '970443', shortName: 'SHB', name: 'Ngân hàng TMCP Sài Gòn - Hà Nội', logo: 'https://cdn.vietqr.io/img/SHB.png' },
  { code: 'VBA', bin: '970405', shortName: 'Agribank', name: 'Ngân hàng NN & PTNT Việt Nam', logo: 'https://cdn.vietqr.io/img/VBA.png', aliases: ['AGRIBANK', 'AGRIB'] },
  { code: 'OCB', bin: '970448', shortName: 'OCB', name: 'Ngân hàng TMCP Phương Đông', logo: 'https://cdn.vietqr.io/img/OCB.png' },
  { code: 'LPB', bin: '970449', shortName: 'LPBank', name: 'Ngân hàng TMCP Lộc Phát Việt Nam', logo: 'https://cdn.vietqr.io/img/LPB.png', aliases: ['LPBANK', 'LIENVIETPOSTBANK'] },
  { code: 'SEAB', bin: '970440', shortName: 'SeABank', name: 'Ngân hàng TMCP Đông Nam Á', logo: 'https://cdn.vietqr.io/img/SEAB.png', aliases: ['SEABANK'] },
  { code: 'EIB', bin: '970431', shortName: 'Eximbank', name: 'Ngân hàng TMCP Xuất Nhập khẩu Việt Nam', logo: 'https://cdn.vietqr.io/img/EIB.png', aliases: ['EXIMBANK', 'EXB'] },
  { code: 'ABB', bin: '970425', shortName: 'ABBANK', name: 'Ngân hàng TMCP An Bình', logo: 'https://cdn.vietqr.io/img/ABB.png', aliases: ['ABBANK'] },
  { code: 'BAB', bin: '970409', shortName: 'BacABank', name: 'Ngân hàng TMCP Bắc Á', logo: 'https://cdn.vietqr.io/img/BAB.png', aliases: ['BACABANK'] },
  { code: 'NAB', bin: '970428', shortName: 'NamABank', name: 'Ngân hàng TMCP Nam Á', logo: 'https://cdn.vietqr.io/img/NAB.png', aliases: ['NAMABANK'] },
  { code: 'NCB', bin: '970419', shortName: 'NCB', name: 'Ngân hàng TMCP Quốc Dân', logo: 'https://cdn.vietqr.io/img/NCB.png' },
  { code: 'PVCB', bin: '970412', shortName: 'PVcomBank', name: 'Ngân hàng TMCP Đại Chúng Việt Nam', logo: 'https://cdn.vietqr.io/img/PVCB.png', aliases: ['PVCOMBANK'] },
  { code: 'VCCB', bin: '970454', shortName: 'BVBank', name: 'Ngân hàng TMCP Bản Việt', logo: 'https://cdn.vietqr.io/img/VCCB.png', aliases: ['BVBANK', 'VIETCAPITALBANK'] },
  { code: 'VAB', bin: '970427', shortName: 'VietABank', name: 'Ngân hàng TMCP Việt Á', logo: 'https://cdn.vietqr.io/img/VAB.png', aliases: ['VIETABANK'] },
  { code: 'VIETBANK', bin: '970433', shortName: 'VietBank', name: 'Ngân hàng TMCP Việt Nam Thương Tín', logo: 'https://cdn.vietqr.io/img/VIETBANK.png' },
  { code: 'KLB', bin: '970452', shortName: 'KienLongBank', name: 'Ngân hàng TMCP Kiên Long', logo: 'https://cdn.vietqr.io/img/KLB.png', aliases: ['KIENLONGBANK'] },
  { code: 'BVB', bin: '970438', shortName: 'BaoVietBank', name: 'Ngân hàng TMCP Bảo Việt', logo: 'https://cdn.vietqr.io/img/BVB.png', aliases: ['BAOVIETBANK'] },
  { code: 'SGICB', bin: '970400', shortName: 'SaigonBank', name: 'Ngân hàng TMCP Sài Gòn Công Thương', logo: 'https://cdn.vietqr.io/img/SGICB.png', aliases: ['SAIGONBANK'] },
  { code: 'SCB', bin: '970429', shortName: 'SCB', name: 'Ngân hàng TMCP Sài Gòn', logo: 'https://cdn.vietqr.io/img/SCB.png' },
  { code: 'SHBVN', bin: '970424', shortName: 'ShinhanBank', name: 'Ngân hàng TNHH MTV Shinhan Việt Nam', logo: 'https://cdn.vietqr.io/img/SHBVN.png', aliases: ['SHINHAN', 'SHINHANBANK'] },
  { code: 'UBANK', bin: '546035', shortName: 'Ubank', name: 'Ngân hàng số Ubank by VPBank', logo: 'https://cdn.vietqr.io/img/UBANK.png' },
  { code: 'VIKKI', bin: '970406', shortName: 'Vikki', name: 'Ngân hàng TNHH MTV Số Vikki', logo: 'https://cdn.vietqr.io/img/Vikki.png' },
  { code: 'WVN', bin: '970457', shortName: 'Woori', name: 'Ngân hàng TNHH MTV Woori Việt Nam', logo: 'https://cdn.vietqr.io/img/WVN.png', aliases: ['WOORIBANK'] },
  { code: 'PGB', bin: '970430', shortName: 'PGBank', name: 'Ngân hàng TMCP Thịnh vượng và Phát triển', logo: 'https://cdn.vietqr.io/img/PGB.png', aliases: ['PGBANK'] },
  { code: 'MOMO', bin: '971025', shortName: 'MoMo', name: 'Ví điện tử MoMo', logo: 'https://cdn.vietqr.io/img/momo.png' },
  { code: 'VTLMONEY', bin: '971005', shortName: 'ViettelMoney', name: 'Viettel Money', logo: 'https://cdn.vietqr.io/img/VIETTELMONEY.png' },
  { code: 'VNPTMONEY', bin: '971011', shortName: 'VNPTMoney', name: 'VNPT Money', logo: 'https://cdn.vietqr.io/img/VNPTMONEY.png' },
] as const;

export const DEFAULT_AUTHORIZED_EMAIL_SENDERS: readonly string[] = [
  'mailalert@acb.com.vn',
  'no-reply@cake.vn',
  'support@timo.vn',
  'notify@timo.vn',
  'vcbdigibank@vietcombank.com.vn',
  'ebanking@tpb.com.vn',
  'tpbank@tpb.com.vn',
  'ebanking@mbbank.com.vn',
  'customercare@vpbank.com.vn',
  'vpbankonline@vpb.com.vn',
  'techcombank@techcombank.com.vn',
  'bidvsmartbanking@bidv.com.vn',
];

export function findBank(query: string | null | undefined): VietQRBank | undefined {
  if (!query) return undefined;
  const q = query.trim();
  if (!q) return undefined;
  const upper = q.toUpperCase();
  return VIETQR_BANKS.find(
    (b) =>
      b.code.toUpperCase() === upper ||
      b.bin === q ||
      b.shortName.toUpperCase() === upper ||
      b.name.toUpperCase() === upper ||
      b.aliases?.some((a) => a.toUpperCase() === upper),
  );
}
