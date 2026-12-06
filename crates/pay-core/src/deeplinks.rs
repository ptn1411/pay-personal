use crate::banks::{find_bank, VIETQR_BANKS};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BankAppDeeplinkSpec {
    pub app_id: &'static str,
    pub app_name: &'static str,
    pub bank_name: &'static str,
    pub bank_code: &'static str,
    pub ios_scheme: Option<&'static str>,
    pub android_intent_host: &'static str,
    pub android_scheme: &'static str,
    pub android_package: &'static str,
    pub autofill: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo: Option<&'static str>,
}

pub const BANK_APP_DEEPLINKS: &[BankAppDeeplinkSpec] = &[
    BankAppDeeplinkSpec {
        app_id: "mb",
        app_name: "MB Bank",
        bank_name: "Ngân hàng TMCP Quân đội",
        bank_code: "MB",
        ios_scheme: Some("mbbank://"),
        android_intent_host: "",
        android_scheme: "mbbank",
        android_package: "com.mbmobile",
        autofill: true,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vcb",
        app_name: "VCB Digibank",
        bank_name: "Ngân hàng TMCP Ngoại Thương Việt Nam",
        bank_code: "VCB",
        ios_scheme: Some("vietcombankmobile://"),
        android_intent_host: "",
        android_scheme: "vietcombankmobile",
        android_package: "com.VCB",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "tcb",
        app_name: "Techcombank Mobile",
        bank_name: "Ngân hàng TMCP Kỹ thương Việt Nam",
        bank_code: "TCB",
        ios_scheme: Some("tcb://"),
        android_intent_host: "applink",
        android_scheme: "tcb",
        android_package: "vn.com.techcombank.bb.app",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "bidv",
        app_name: "BIDV SmartBanking",
        bank_name: "Ngân hàng TMCP Đầu tư và Phát triển Việt Nam",
        bank_code: "BIDV",
        ios_scheme: Some("bidv.smartbanking.partner://"),
        android_intent_host: "payment",
        android_scheme: "bidv.smartbanking.partner",
        android_package: "com.vnpay.bidv",
        autofill: true,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "tpb",
        app_name: "TPBank Mobile",
        bank_name: "Ngân hàng TMCP Tiên Phong",
        bank_code: "TPB",
        ios_scheme: Some("hydro://"),
        android_intent_host: "onboarding",
        android_scheme: "hydro",
        android_package: "com.tpb.mb.gprsandroid",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "icb",
        app_name: "VietinBank iPay",
        bank_name: "Ngân hàng TMCP Công thương Việt Nam",
        bank_code: "ICB",
        ios_scheme: Some("vietinbankipay://"),
        android_intent_host: "",
        android_scheme: "vietinbankipay",
        android_package: "com.vietinbank.ipay",
        autofill: true,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vpb",
        app_name: "VPBank NEO",
        bank_name: "Ngân hàng TMCP Việt Nam Thịnh Vượng",
        bank_code: "VPB",
        ios_scheme: Some("vpbankneo://"),
        android_intent_host: "",
        android_scheme: "vpbankneo",
        android_package: "com.vnpay.vpbankonline",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "acb",
        app_name: "ACB ONE",
        bank_name: "Ngân hàng TMCP Á Châu",
        bank_code: "ACB",
        ios_scheme: Some("acbone://"),
        android_intent_host: "",
        android_scheme: "acbone",
        android_package: "mobile.acb.com.vn",
        autofill: true,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vba",
        app_name: "Agribank Plus",
        bank_name: "Ngân hàng NN & PTNT Việt Nam",
        bank_code: "VBA",
        ios_scheme: Some("agribankmobile://"),
        android_intent_host: "",
        android_scheme: "agribankmobile",
        android_package: "com.vnpay.Agribank3g",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vib-2",
        app_name: "MyVIB",
        bank_name: "Ngân hàng TMCP Quốc tế Việt Nam",
        bank_code: "VIB",
        ios_scheme: Some("myvib2://"),
        android_intent_host: "myvib2.com.vn/data",
        android_scheme: "myvib2",
        android_package: "com.vib.myvib2",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "ocb",
        app_name: "OCB OMNI",
        bank_name: "Ngân hàng TMCP Phương Đông",
        bank_code: "OCB",
        ios_scheme: Some("newomni-app://"),
        android_intent_host: "",
        android_scheme: "newomni-app",
        android_package: "vn.com.ocb.awe",
        autofill: true,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vib",
        app_name: "MyVIB (Android cũ)",
        bank_name: "Ngân hàng TMCP Quốc tế Việt Nam",
        bank_code: "VIB",
        ios_scheme: Some("myvib2://"),
        android_intent_host: "vib.com.vn/data",
        android_scheme: "myvib",
        android_package: "com.vib.myvib2",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "shb",
        app_name: "SHB SAHA",
        bank_name: "Ngân hàng TMCP Sài Gòn - Hà Nội",
        bank_code: "SHB",
        ios_scheme: Some("shbmobile://"),
        android_intent_host: "",
        android_scheme: "shbmobile",
        android_package: "vn.shb.saha.mbanking",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "lpb",
        app_name: "LPBank",
        bank_name: "Ngân hàng TMCP Lộc Phát Việt Nam",
        bank_code: "LPB",
        ios_scheme: Some("lv24h://"),
        android_intent_host: "",
        android_scheme: "lv24h",
        android_package: "vn.com.lpb.lienviet24h",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "seab",
        app_name: "SeAMobile",
        bank_name: "Ngân hàng TMCP Đông Nam Á",
        bank_code: "SEAB",
        ios_scheme: Some("seamobile://"),
        android_intent_host: "app",
        android_scheme: "seamobile",
        android_package: "vn.com.seabank.mb1",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "scb",
        app_name: "SCB Mobile Banking",
        bank_name: "Ngân hàng TMCP Sài Gòn",
        bank_code: "SCB",
        ios_scheme: Some("scbmobilebanking://"),
        android_intent_host: "",
        android_scheme: "scbmobilebanking",
        android_package: "com.vnpay.SCB",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "cake",
        app_name: "CAKE by VPBank",
        bank_name: "Ngân hàng số CAKE by VPBank",
        bank_code: "CAKE",
        ios_scheme: Some("cake.vn://"),
        android_intent_host: "",
        android_scheme: "cake.vn",
        android_package: "xyz.be.cake",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "hdb",
        app_name: "HDBank",
        bank_name: "Ngân hàng TMCP Phát triển TP.HCM",
        bank_code: "HDB",
        ios_scheme: Some("hdbankmobile://"),
        android_intent_host: "",
        android_scheme: "hdbankmobile",
        android_package: "com.vnpay.hdbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "timo",
        app_name: "Timo by BVBank",
        bank_name: "Ngân hàng số Timo by BVBank",
        bank_code: "TIMO",
        ios_scheme: Some("plus://"),
        android_intent_host: "",
        android_scheme: "plus",
        android_package: "io.lifestyle.plus",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "shbvn",
        app_name: "Shinhan SOL Vietnam",
        bank_name: "Ngân hàng TNHH MTV Shinhan Việt Nam",
        bank_code: "SHBVN",
        ios_scheme: Some("shinhanglbvnbank://"),
        android_intent_host: "",
        android_scheme: "shinhanglbvnbank",
        android_package: "com.shinhan.global.vn.bank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "nab",
        app_name: "Nam A Bank Open Banking",
        bank_name: "Ngân hàng TMCP Nam Á",
        bank_code: "NAB",
        ios_scheme: None,
        android_intent_host: "nab/softotp",
        android_scheme: "deeplinkapp",
        android_package: "ops.namabank.com.vn",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "abb",
        app_name: "ABBank",
        bank_name: "Ngân hàng TMCP An Bình",
        bank_code: "ABB",
        ios_scheme: Some("abbankmobile://"),
        android_intent_host: "",
        android_scheme: "abbankmobile",
        android_package: "vn.abbank.retail",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "eib",
        app_name: "Eximbank EDigi",
        bank_name: "Ngân hàng TMCP Xuất Nhập khẩu Việt Nam",
        bank_code: "EIB",
        ios_scheme: Some("eximbankmobile://"),
        android_intent_host: "",
        android_scheme: "eximbankmobile",
        android_package: "com.vnpay.EximBankOmni",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "coopbank",
        app_name: "Co-opBank Mobile Banking",
        bank_name: "Ngân hàng Hợp tác xã Việt Nam",
        bank_code: "COOPBANK",
        ios_scheme: Some("coopbankmobile://"),
        android_intent_host: "",
        android_scheme: "coopbankmobile",
        android_package: "com.vnpay.coopbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "pvcb",
        app_name: "PVConnect",
        bank_name: "Ngân hàng TMCP Đại Chúng Việt Nam",
        bank_code: "PVCB",
        ios_scheme: Some("pvcombankapp://"),
        android_intent_host: "",
        android_scheme: "pvcombankapp",
        android_package: "com.pvcombank.retail",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "wvn",
        app_name: "Woori WON Vietnam",
        bank_name: "Ngân hàng TNHH MTV Woori Việt Nam",
        bank_code: "WVN",
        ios_scheme: Some("wvbs://"),
        android_intent_host: "",
        android_scheme: "wvbs",
        android_package: "vn.com.woori.smart",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "klb",
        app_name: "KienlongBank Plus",
        bank_name: "Ngân hàng TMCP Kiên Long",
        bank_code: "KLB",
        ios_scheme: Some("kienlongbankmobilebanking://"),
        android_intent_host: "ksbank.co",
        android_scheme: "ksbank",
        android_package: "com.sunshine.ksbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "bvb",
        app_name: "BAOVIET Smart",
        bank_name: "Ngân hàng TMCP Bảo Việt",
        bank_code: "BVB",
        ios_scheme: Some("baovietmobile://"),
        android_intent_host: "",
        android_scheme: "baovietmobile",
        android_package: "com.vnpay.bvbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "vab",
        app_name: "Vietbank Digital Plus",
        bank_name: "Ngân hàng TMCP Việt Á",
        bank_code: "VAB",
        ios_scheme: Some("vabmobilebanking://"),
        android_intent_host: "",
        android_scheme: "vabmobilebanking",
        android_package: "com.vn.vietbankomni",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "ncb",
        app_name: "NCB iziMobile",
        bank_name: "Ngân hàng TMCP Quốc Dân",
        bank_code: "NCB",
        ios_scheme: Some("ncbizimobile://"),
        android_intent_host: "",
        android_scheme: "ncbizimobile",
        android_package: "com.ncb.bank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "acb-biz",
        app_name: "ACB ONE Biz",
        bank_name: "Ngân hàng TMCP Á Châu",
        bank_code: "ACB",
        ios_scheme: Some("abaapp://"),
        android_intent_host: "",
        android_scheme: "abaapp",
        android_package: "com.acb.acbb.prod",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "oceanbank",
        app_name: "Ocean Bank Mobile Banking",
        bank_name: "Ngân hàng Thương mại TNHH MTV Đại Dương",
        bank_code: "OCEANBANK",
        ios_scheme: Some("oceanbankmobilebanking://"),
        android_intent_host: "",
        android_scheme: "oceanbankmobilebanking",
        android_package: "com.aci.ocean.mobile",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "pbvn",
        app_name: "PB engage VN",
        bank_name: "Ngân hàng TNHH MTV Public Việt Nam",
        bank_code: "PBVN",
        ios_scheme: Some("publicbankmobile://"),
        android_intent_host: "",
        android_scheme: "publicbankmobile",
        android_package: "com.vnpay.publicbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "sgicb",
        app_name: "SAIGONBANK Smart Banking",
        bank_name: "Ngân hàng TMCP Sài Gòn Công Thương",
        bank_code: "SGICB",
        ios_scheme: Some("saigonbankmobilebanking://"),
        android_intent_host: "",
        android_scheme: "Sgbmobile",
        android_package: "com.vnpay.sgbank",
        autofill: false,
        logo: None,
    },
    BankAppDeeplinkSpec {
        app_id: "cimb",
        app_name: "OCTO by CIMB Vietnam",
        bank_name: "Ngân hàng TNHH MTV CIMB Việt Nam",
        bank_code: "CIMB",
        ios_scheme: Some("cimb://"),
        android_intent_host: "",
        android_scheme: "cimb",
        android_package: "vn.cimbbank.octo",
        autofill: false,
        logo: None,
    },
];

pub fn get_bank_app_logo(spec: &BankAppDeeplinkSpec) -> String {
    if let Some(logo) = spec.logo {
        return logo.to_string();
    }
    let upper = spec.bank_code.to_uppercase();
    if let Some(bank) = VIETQR_BANKS.iter().find(|b| b.code.to_uppercase() == upper) {
        return bank.logo.to_string();
    }
    format!("https://cdn.vietqr.io/img/{}.png", spec.bank_code)
}

pub fn find_bank_deeplink(app_id: Option<&str>) -> Option<&'static BankAppDeeplinkSpec> {
    let clean = app_id?.trim().to_lowercase();
    if clean.is_empty() {
        return None;
    }
    if let Some(direct) = BANK_APP_DEEPLINKS.iter().find(|s| s.app_id == clean) {
        return Some(direct);
    }
    if let Some(bank) = find_bank(Some(&clean)) {
        let code_upper = bank.code.to_uppercase();
        return BANK_APP_DEEPLINKS
            .iter()
            .find(|s| s.bank_code.to_uppercase() == code_upper);
    }
    None
}

pub fn build_android_intent_uri(spec: &BankAppDeeplinkSpec, fallback_url: &str) -> String {
    let fb: String = url::form_urlencoded::byte_serialize(fallback_url.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    format!(
        "intent://{}#Intent;scheme={};package={};S.browser_fallback_url={};end",
        spec.android_intent_host, spec.android_scheme, spec.android_package, fb
    )
}

pub fn build_ios_launch_uri(spec: &BankAppDeeplinkSpec) -> Option<&'static str> {
    spec.ios_scheme
}

pub fn get_ordered_bank_deeplinks(preferred_ids: &[Option<&str>]) -> Vec<&'static BankAppDeeplinkSpec> {
    let mut pinned: Vec<&'static BankAppDeeplinkSpec> = Vec::new();
    let mut seen: Vec<&'static str> = Vec::new();
    for &raw in preferred_ids {
        if let Some(spec) = find_bank_deeplink(raw) {
            if !seen.contains(&spec.app_id) {
                pinned.push(spec);
                seen.push(spec.app_id);
            }
        }
    }
    for spec in BANK_APP_DEEPLINKS {
        if !seen.contains(&spec.app_id) {
            pinned.push(spec);
        }
    }
    pinned
}
