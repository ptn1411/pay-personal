use crate::halftone::{
    alignment_pattern_centers, build_default_halftone_art_grid, clamp_dark_rgb,
    get_bank_brand_rgb, is_protected_qr_module, normalize_color_mode, normalize_dither_method,
    parse_hex_rgb, unpack_dark_bits, unpack_rgb_grid, RgbColor, CANONICAL_HALFTONE_GRID_W,
    DEFAULT_HALFTONE_PARAMS,
};
use crate::types::{HalftonePreset, QrStudioTemplate};
use crate::vietqr::format_vnd;
use miniz_oxide::deflate::compress_to_vec_zlib;
use qrcode::{Color, EcLevel, QrCode};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use unicode_normalization::UnicodeNormalization;

const QR_PNG_CACHE_MAX: usize = 64;

struct LruPngCache {
    order: VecDeque<String>,
    map: HashMap<String, Vec<u8>>,
}

impl LruPngCache {
    fn new() -> Self {
        Self {
            order: VecDeque::with_capacity(QR_PNG_CACHE_MAX),
            map: HashMap::with_capacity(QR_PNG_CACHE_MAX),
        }
    }

    fn get(&mut self, key: &str) -> Option<Vec<u8>> {
        let val = self.map.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(val)
    }

    fn insert(&mut self, key: String, val: Vec<u8>) {
        if self.map.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        } else if self.map.len() >= QR_PNG_CACHE_MAX {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
}

static QR_PNG_CACHE: Mutex<Option<LruPngCache>> = Mutex::new(None);

fn make_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = Vec::with_capacity(12 + data.len());
    chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
    chunk.extend_from_slice(chunk_type);
    chunk.extend_from_slice(data);
    let crc = crc32fast::hash(&chunk[4..]);
    chunk.extend_from_slice(&crc.to_be_bytes());
    chunk
}

/// Encodes a compact 24-bit Truecolor PNG with PNG Up filter (type 2) + Zlib level 4 compression.
pub fn encode_rgb_png(rgb: &[u8], width: usize, height: usize) -> Vec<u8> {
    let row_bytes = width * 3;
    let mut raw = vec![0u8; height * (1 + row_bytes)];
    for y in 0..height {
        let row_out = y * (1 + row_bytes);
        let row_in = y * row_bytes;
        if y == 0 {
            raw[row_out] = 0;
            raw[row_out + 1..row_out + 1 + row_bytes].copy_from_slice(&rgb[row_in..row_in + row_bytes]);
        } else {
            raw[row_out] = 2; // Up filter
            let prev_in = (y - 1) * row_bytes;
            for i in 0..row_bytes {
                raw[row_out + 1 + i] = rgb[row_in + i].wrapping_sub(rgb[prev_in + i]);
            }
        }
    }

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB truecolor
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    // ponytail: zlib level 2 cuts WASM PNG deflate CPU ~2.5x vs level 4 (<10ms CF Free budget) for ~3% larger QR PNG; upgrade to SIMD deflate if wasm32-simd128 is enabled globally.
    let compressed = compress_to_vec_zlib(&raw, 2);
    let sig: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
    let ihdr_chunk = make_chunk(b"IHDR", &ihdr);
    let idat_chunk = make_chunk(b"IDAT", &compressed);
    let iend_chunk = make_chunk(b"IEND", &[]);

    let mut out =
        Vec::with_capacity(sig.len() + ihdr_chunk.len() + idat_chunk.len() + iend_chunk.len());
    out.extend_from_slice(&sig);
    out.extend_from_slice(&ihdr_chunk);
    out.extend_from_slice(&idat_chunk);
    out.extend_from_slice(&iend_chunk);
    out
}

fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        'A' => [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'B' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
        'C' => [0b01111, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b01111],
        'D' => [0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110],
        'E' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
        'F' => [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
        'G' => [0b01111, 0b10000, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
        'H' => [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
        'I' => [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        'J' => [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
        'K' => [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
        'L' => [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
        'M' => [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
        'N' => [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
        'O' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'P' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
        'Q' => [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
        'R' => [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
        'S' => [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
        'T' => [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
        'U' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
        'V' => [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
        'W' => [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
        'X' => [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
        'Y' => [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
        'Z' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
        '-' => [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100],
        ',' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00100, 0b00100, 0b01000],
        ':' => [0b00000, 0b00100, 0b00100, 0b00000, 0b00100, 0b00100, 0b00000],
        '/' => [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
        '_' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
        '₫' => [0b00010, 0b00111, 0b00010, 0b01110, 0b10010, 0b01110, 0b11111],
        '+' => [0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000],
        _ => [0; 7],
    }
}

pub fn ascii_upper(raw: &str, max_len: usize) -> String {
    let mapped: String = raw
        .nfd()
        .filter(|&c| !('\u{0300}'..='\u{036f}').contains(&c))
        .map(|c| match c {
            'đ' | 'Đ' => 'D',
            other => other,
        })
        .collect::<String>()
        .to_uppercase()
        .chars()
        .map(|c| {
            if c.is_ascii_uppercase()
                || c.is_ascii_digit()
                || matches!(c, '₫' | ' ' | '.' | ',' | ':' | '/' | '_' | '+' | '-')
            {
                c
            } else {
                ' '
            }
        })
        .collect();

    mapped
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_len)
        .collect()
}

struct RgbCanvas {
    width: usize,
    height: usize,
    data: Vec<u8>,
}

impl RgbCanvas {
    fn new(width: usize, height: usize, bg: RgbColor) -> Self {
        let mut c = Self {
            width,
            height,
            data: vec![0u8; width * height * 3],
        };
        c.fill_rect(0, 0, width as isize, height as isize, bg);
        c
    }

    fn set_pixel(&mut self, x: isize, y: isize, color: RgbColor) {
        if x < 0 || x >= (self.width as isize) || y < 0 || y >= (self.height as isize) {
            return;
        }
        let idx = ((y as usize) * self.width + (x as usize)) * 3;
        self.data[idx] = color[0];
        self.data[idx + 1] = color[1];
        self.data[idx + 2] = color[2];
    }

    fn fill_rect(&mut self, x: isize, y: isize, w: isize, h: isize, color: RgbColor) {
        let x0 = x.max(0) as usize;
        let y0 = y.max(0) as usize;
        let x1 = (x + w).min(self.width as isize).max(0) as usize;
        let y1 = (y + h).min(self.height as isize).max(0) as usize;
        if x0 >= x1 || y0 >= y1 {
            return;
        }
        let span_w = x1 - x0;
        let span_bytes = span_w * 3;
        let row_bytes = self.width * 3;
        let [r, g, b] = color;

        if x0 == 0 && span_w == self.width && r == g && g == b {
            self.data[y0 * row_bytes..y1 * row_bytes].fill(r);
            return;
        }

        let first_start = y0 * row_bytes + x0 * 3;
        if r == g && g == b {
            self.data[first_start..first_start + span_bytes].fill(r);
        } else {
            for chunk in self.data[first_start..first_start + span_bytes].chunks_exact_mut(3) {
                chunk[0] = r;
                chunk[1] = g;
                chunk[2] = b;
            }
        }

        let first_end = first_start + span_bytes;
        for py in (y0 + 1)..y1 {
            let dst = py * row_bytes + x0 * 3;
            self.data.copy_within(first_start..first_end, dst);
        }
    }

    fn fill_rounded_rect(
        &mut self,
        x: isize,
        y: isize,
        w: isize,
        h: isize,
        radius: f64,
        color: RgbColor,
    ) {
        let r = radius.min((w as f64) / 2.0).min((h as f64) / 2.0);
        let r_sq = r * r;
        let x0 = x;
        let y0 = y;
        let x1 = x + w;
        let y1 = y + h;
        let xf0 = x0 as f64;
        let yf0 = y0 as f64;
        let xf1 = x1 as f64;
        let yf1 = y1 as f64;

        for py in y0..y1 {
            let pyf = py as f64;
            for px in x0..x1 {
                let pxf = px as f64;
                let inside = if pxf < xf0 + r && pyf < yf0 + r {
                    (pxf - (xf0 + r)).powi(2) + (pyf - (yf0 + r)).powi(2) <= r_sq
                } else if pxf >= xf1 - r && pyf < yf0 + r {
                    (pxf - (xf1 - r - 1.0)).powi(2) + (pyf - (yf0 + r)).powi(2) <= r_sq
                } else if pxf < xf0 + r && pyf >= yf1 - r {
                    (pxf - (xf0 + r)).powi(2) + (pyf - (yf1 - r - 1.0)).powi(2) <= r_sq
                } else if pxf >= xf1 - r && pyf >= yf1 - r {
                    (pxf - (xf1 - r - 1.0)).powi(2) + (pyf - (yf1 - r - 1.0)).powi(2) <= r_sq
                } else {
                    true
                };
                if inside {
                    self.set_pixel(px, py, color);
                }
            }
        }
    }

    fn draw_text_centered(
        &mut self,
        center_x: f64,
        top_y: isize,
        text: &str,
        scale: isize,
        color: RgbColor,
    ) {
        let clean = ascii_upper(text, 44);
        if clean.is_empty() {
            return;
        }
        let len = clean.chars().count() as isize;
        let glyph_w = 5 * scale;
        let gap = scale.max(1);
        let total_w = len * glyph_w + (len - 1) * gap;
        let mut cur_x = (center_x - (total_w as f64) / 2.0).round() as isize;
        for ch in clean.chars() {
            let rows = glyph_5x7(ch);
            for (ry, &bits) in rows.iter().enumerate() {
                for rx in 0..5 {
                    if (bits & (1 << (4 - rx))) != 0 {
                        self.fill_rect(
                            cur_x + (rx as isize) * scale,
                            top_y + (ry as isize) * scale,
                            scale,
                            scale,
                            color,
                        );
                    }
                }
            }
            cur_x += glyph_w + gap;
        }
    }
}

fn draw_center_badge(
    canvas: &mut RgbCanvas,
    qr_x: isize,
    qr_y: isize,
    qr_size: isize,
    badge_text: &str,
    accent: RgbColor,
) {
    let clean = ascii_upper(badge_text, 10);
    if clean.is_empty() {
        return;
    }
    let len = clean.chars().count() as isize;
    let max_box_w = ((qr_size as f64) * 0.24).floor() as isize;
    let scale = if len <= 4 { 3 } else { 2 };
    let text_w = len * (5 * scale) + (len - 1).max(0) * scale;
    let box_w = max_box_w.min((text_w + 18).max(((qr_size as f64) * 0.16).floor() as isize));
    let box_h = 7 * scale + 16;
    let bx = (qr_x as f64 + ((qr_size - box_w) as f64) / 2.0).round() as isize;
    let by = (qr_y as f64 + ((qr_size - box_h) as f64) / 2.0).round() as isize;
    canvas.fill_rounded_rect(bx - 3, by - 3, box_w + 6, box_h + 6, 9.0, [255, 255, 255]);
    canvas.fill_rounded_rect(bx, by, box_w, box_h, 7.0, accent);
    let text_y = by + ((box_h - 7 * scale) as f64 / 2.0).round() as isize;
    canvas.draw_text_centered(qr_x as f64 + (qr_size as f64) / 2.0, text_y, &clean, scale, [255, 255, 255]);
}

fn space_account(acc: &str) -> String {
    let clean = acc.trim();
    if clean.is_empty() || !clean.bytes().all(|b| b.is_ascii_digit()) {
        return clean.to_string();
    }
    let mut out = String::with_capacity(clean.len() + clean.len() / 4);
    for (i, ch) in clean.chars().enumerate() {
        if i > 0 && i % 4 == 0 {
            out.push(' ');
        }
        out.push(ch);
    }
    out
}

pub struct RenderVietQrPngOptions<'a> {
    pub payload: &'a str,
    pub template: QrStudioTemplate,
    pub bank_code: &'a str,
    pub bank_short_name: Option<&'a str>,
    pub account_number: &'a str,
    pub account_holder: Option<&'a str>,
    pub amount: Option<i64>,
    pub add_info: Option<&'a str>,
    pub shop_name: Option<&'a str>,
    pub badge: Option<&'a str>,
    pub dither: Option<&'a str>,
    pub contrast: Option<f64>,
    pub brightness: Option<f64>,
    pub color_mode: Option<&'a str>,
    pub fg_color: Option<&'a str>,
    pub bg_color: Option<&'a str>,
    pub preset: Option<&'a HalftonePreset>,
}

fn build_cache_key(opts: &RenderVietQrPngOptions<'_>, safe_add_info: &str, safe_badge: &str) -> String {
    let preset_key = opts
        .preset
        .map(|p| {
            let prefix: String = p.bits_pack.chars().take(24).collect();
            format!("{}:{}:{}", p.preset_id, p.created_at, prefix)
        })
        .unwrap_or_default();
    let tpl_str = match opts.template {
        QrStudioTemplate::Sepay => "sepay",
        QrStudioTemplate::Standee => "standee",
        QrStudioTemplate::Compact => "compact",
        QrStudioTemplate::Qronly => "qronly",
        QrStudioTemplate::Halftone => "halftone",
    };
    serde_json::json!([
        opts.payload,
        tpl_str,
        opts.bank_code,
        opts.bank_short_name.unwrap_or(""),
        opts.account_number,
        opts.account_holder.unwrap_or(""),
        opts.amount.unwrap_or(0),
        safe_add_info,
        opts.shop_name.unwrap_or(""),
        safe_badge,
        opts.dither.unwrap_or(""),
        opts.contrast,
        opts.brightness,
        opts.color_mode.unwrap_or(""),
        opts.fg_color.unwrap_or(""),
        opts.bg_color.unwrap_or(""),
        preset_key,
    ])
    .to_string()
}

pub fn render_vietqr_png(opts: &RenderVietQrPngOptions<'_>) -> Result<Vec<u8>, String> {
    let safe_add_info: String = opts
        .add_info
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    let badge_clean: String = opts
        .badge
        .unwrap_or("")
        .trim()
        .chars()
        .take(12)
        .collect();
    let cache_key = build_cache_key(opts, &safe_add_info, &badge_clean);

    if let Ok(mut guard) = QR_PNG_CACHE.lock() {
        let cache = guard.get_or_insert_with(LruPngCache::new);
        if let Some(hit) = cache.get(&cache_key) {
            return Ok(hit);
        }
    }

    let qr = QrCode::with_error_correction_level(opts.payload.as_bytes(), EcLevel::H)
        .map_err(|e| format!("QR encode error: {e}"))?;
    let n = qr.width();
    let brand = get_bank_brand_rgb(Some(opts.bank_code));
    let badge_lower = badge_clean.to_lowercase();
    let show_default_badge = badge_lower != "none";
    let resolved_badge: &str = if !badge_clean.is_empty() && badge_lower != "auto" && badge_lower != "none" {
        &badge_clean
    } else if opts.template == QrStudioTemplate::Halftone {
        ""
    } else {
        "VIETQR"
    };

    let png = if opts.template == QrStudioTemplate::Halftone {
        let preset = opts.preset;
        let dither = normalize_dither_method(
            opts.dither
                .filter(|s| !s.is_empty())
                .or_else(|| preset.map(|p| match p.dither {
                    crate::types::HalftoneDitherMethod::Floyd => "floyd",
                    crate::types::HalftoneDitherMethod::Atkinson => "atkinson",
                    crate::types::HalftoneDitherMethod::Bayer => "bayer",
                    crate::types::HalftoneDitherMethod::Threshold => "threshold",
                }))
                .or(Some("floyd")),
        );
        let color_mode = normalize_color_mode(
            opts.color_mode
                .filter(|s| !s.is_empty())
                .or_else(|| preset.map(|p| match p.color_mode {
                    crate::types::HalftoneColorMode::Custom => "custom",
                    crate::types::HalftoneColorMode::Bank => "bank",
                    crate::types::HalftoneColorMode::Photo => "photo",
                }))
                .or(Some("custom")),
        );
        let parsed_fg = parse_hex_rgb(opts.fg_color.filter(|s| !s.is_empty()).or_else(|| preset.map(|p| p.fg.as_str())));
        let parsed_bg = parse_hex_rgb(opts.bg_color.filter(|s| !s.is_empty()).or_else(|| preset.map(|p| p.bg.as_str())));
        let bg = parsed_bg.unwrap_or([255, 255, 255]);
        let base_fg = match color_mode {
            crate::types::HalftoneColorMode::Bank => clamp_dark_rgb(brand),
            _ => clamp_dark_rgb(parsed_fg.unwrap_or([15, 23, 42])),
        };

        let sub = 3usize;
        let sub_w = n * sub;
        let sub_px = 4usize;
        let mod_px = sub * sub_px;
        let quiet = 3 * mod_px;
        let qr_px = n * mod_px + quiet * 2;
        let has_footer = !opts.account_number.is_empty();
        let footer_h = if has_footer { 104 } else { 0 };
        let mut canvas = RgbCanvas::new(qr_px, qr_px + footer_h, bg);

        let grid_w = preset
            .map(|p| p.grid_w as usize)
            .unwrap_or(CANONICAL_HALFTONE_GRID_W as usize);
        let dark_grid = if let Some(p) = preset {
            unpack_dark_bits(&p.bits_pack, grid_w * grid_w)
        } else {
            build_default_halftone_art_grid(
                grid_w,
                dither,
                opts.contrast.unwrap_or(DEFAULT_HALFTONE_PARAMS.contrast),
                opts.brightness.unwrap_or(DEFAULT_HALFTONE_PARAMS.brightness),
            )
        };
        let rgb_grid = if color_mode == crate::types::HalftoneColorMode::Photo {
            preset.and_then(|p| unpack_rgb_grid(p.rgb_pack.as_deref(), grid_w * grid_w))
        } else {
            None
        };

        let version = n.saturating_sub(17) / 4;
        let centers = alignment_pattern_centers(version);

        for my in 0..n {
            for mx in 0..n {
                let qr_dark = qr[(mx, my)] == Color::Dark;
                let protected_mod = is_protected_qr_module(mx, my, n, Some(&centers));
                for sy in 0..sub {
                    let gy = my * sub + sy;
                    let src_y = if grid_w == sub_w {
                        gy
                    } else {
                        ((gy * grid_w) / sub_w).min(grid_w - 1)
                    };
                    for sx in 0..sub {
                        let gx = mx * sub + sx;
                        let src_x = if grid_w == sub_w {
                            gx
                        } else {
                            ((gx * grid_w) / sub_w).min(grid_w - 1)
                        };
                        let src_idx = src_y * grid_w + src_x;
                        let is_dark = if protected_mod || (sx == 1 && sy == 1) {
                            qr_dark
                        } else {
                            dark_grid[src_idx]
                        };
                        if is_dark {
                            let col = if protected_mod {
                                base_fg
                            } else {
                                rgb_grid
                                    .as_ref()
                                    .and_then(|g| g.get(src_idx).copied())
                                    .unwrap_or(base_fg)
                            };
                            canvas.fill_rect(
                                (quiet + mx * mod_px + sx * sub_px) as isize,
                                (quiet + my * mod_px + sy * sub_px) as isize,
                                sub_px as isize,
                                sub_px as isize,
                                col,
                            );
                        }
                    }
                }
            }
        }

        if show_default_badge && !resolved_badge.is_empty() {
            draw_center_badge(
                &mut canvas,
                quiet as isize,
                quiet as isize,
                (n * mod_px) as isize,
                resolved_badge,
                base_fg,
            );
        }

        if has_footer {
            canvas.fill_rect(24, qr_px as isize, (canvas.width - 48) as isize, 2, [226, 232, 240]);
            let bank_title = opts
                .bank_short_name
                .filter(|s| !s.is_empty())
                .unwrap_or(opts.bank_code)
                .to_uppercase();
            canvas.draw_text_centered(
                (canvas.width as f64) / 2.0,
                (qr_px + 14) as isize,
                &format!("{bank_title} - {}", space_account(opts.account_number)),
                2,
                base_fg,
            );
            if let Some(amt) = opts.amount.filter(|&a| a > 0) {
                canvas.draw_text_centered(
                    (canvas.width as f64) / 2.0,
                    (qr_px + 42) as isize,
                    &ascii_upper(&format_vnd(amt as f64), 36),
                    2,
                    [11, 107, 67],
                );
            }
            if !safe_add_info.is_empty() {
                canvas.draw_text_centered(
                    (canvas.width as f64) / 2.0,
                    (qr_px + 70) as isize,
                    &safe_add_info,
                    2,
                    [71, 85, 105],
                );
            }
        }

        encode_rgb_png(&canvas.data, canvas.width, canvas.height)
    } else {
        let mod_px = if opts.template == QrStudioTemplate::Qronly {
            10usize
        } else {
            9usize
        };
        let qr_size = n * mod_px;
        let pad_x = if opts.template == QrStudioTemplate::Qronly {
            28usize
        } else {
            42usize
        };
        let top_banner_h = match opts.template {
            QrStudioTemplate::Qronly => 0usize,
            QrStudioTemplate::Compact => 54,
            QrStudioTemplate::Standee => 92,
            _ => 76,
        };
        let qr_top = if opts.template == QrStudioTemplate::Qronly {
            28usize
        } else {
            top_banner_h + 28
        };
        let footer_h = match opts.template {
            QrStudioTemplate::Qronly => 28usize,
            QrStudioTemplate::Compact => 76,
            QrStudioTemplate::Standee => 148,
            _ => 124,
        };

        let canvas_w = qr_size + pad_x * 2;
        let canvas_h = qr_top + qr_size + footer_h;
        let outer_bg: RgbColor = if opts.template == QrStudioTemplate::Standee {
            [241, 245, 249]
        } else {
            [255, 255, 255]
        };
        let mut canvas = RgbCanvas::new(canvas_w, canvas_h, outer_bg);

        let bank_title = opts
            .bank_short_name
            .filter(|s| !s.is_empty())
            .unwrap_or(opts.bank_code)
            .to_uppercase();

        match opts.template {
            QrStudioTemplate::Standee => {
                canvas.fill_rounded_rect(
                    10,
                    10,
                    (canvas_w - 20) as isize,
                    (canvas_h - 20) as isize,
                    20.0,
                    [255, 255, 255],
                );
                canvas.fill_rounded_rect(
                    10,
                    10,
                    (canvas_w - 20) as isize,
                    top_banner_h as isize,
                    16.0,
                    brand,
                );
                canvas.fill_rect(
                    10,
                    26,
                    (canvas_w - 20) as isize,
                    (top_banner_h - 16) as isize,
                    brand,
                );
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    24,
                    opts.shop_name.filter(|s| !s.is_empty()).unwrap_or("QUET MA THANH TOAN"),
                    2,
                    [255, 255, 255],
                );
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    54,
                    &format!("{bank_title} VIETQR 24/7"),
                    2,
                    [226, 232, 240],
                );
            }
            QrStudioTemplate::Sepay => {
                canvas.fill_rect(0, 0, canvas_w as isize, top_banner_h as isize, brand);
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    18,
                    &format!("{bank_title} - VIETQR PRO"),
                    2,
                    [255, 255, 255],
                );
                if let Some(shop) = opts.shop_name.filter(|s| !s.is_empty()) {
                    canvas.draw_text_centered((canvas_w as f64) / 2.0, 46, shop, 2, [219, 234, 254]);
                }
            }
            QrStudioTemplate::Compact => {
                canvas.fill_rect(0, 0, canvas_w as isize, 6, brand);
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    20,
                    &format!("{bank_title} - {}", space_account(opts.account_number)),
                    2,
                    [15, 23, 42],
                );
            }
            QrStudioTemplate::Qronly | QrStudioTemplate::Halftone => {}
        }

        let module_dark: RgbColor = if opts.template == QrStudioTemplate::Qronly {
            [11, 20, 38]
        } else {
            [15, 23, 42]
        };
        canvas.fill_rect(
            (pad_x - 10) as isize,
            (qr_top - 10) as isize,
            (qr_size + 20) as isize,
            (qr_size + 20) as isize,
            [255, 255, 255],
        );
        for my in 0..n {
            for mx in 0..n {
                if qr[(mx, my)] == Color::Dark {
                    canvas.fill_rect(
                        (pad_x + mx * mod_px) as isize,
                        (qr_top + my * mod_px) as isize,
                        mod_px as isize,
                        mod_px as isize,
                        module_dark,
                    );
                }
            }
        }

        if show_default_badge && !resolved_badge.is_empty() {
            draw_center_badge(
                &mut canvas,
                pad_x as isize,
                qr_top as isize,
                qr_size as isize,
                resolved_badge,
                brand,
            );
        }

        if opts.template != QrStudioTemplate::Qronly {
            let mut fy = (qr_top + qr_size + 20) as isize;
            if opts.template != QrStudioTemplate::Compact {
                if let Some(holder) = opts.account_holder.filter(|s| !s.is_empty()) {
                    canvas.draw_text_centered((canvas_w as f64) / 2.0, fy, holder, 2, [15, 23, 42]);
                    fy += 26;
                }
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    fy,
                    &format!("STK: {}", space_account(opts.account_number)),
                    2,
                    brand,
                );
                fy += 26;
            }
            if let Some(amt) = opts.amount.filter(|&a| a > 0) {
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    fy,
                    &ascii_upper(&format_vnd(amt as f64), 36),
                    2,
                    [11, 107, 67],
                );
                fy += 26;
            }
            if !safe_add_info.is_empty() {
                canvas.draw_text_centered(
                    (canvas_w as f64) / 2.0,
                    fy,
                    &format!("ND: {safe_add_info}"),
                    2,
                    [71, 85, 105],
                );
            }
        }

        encode_rgb_png(&canvas.data, canvas.width, canvas.height)
    };

    if let Ok(mut guard) = QR_PNG_CACHE.lock() {
        let cache = guard.get_or_insert_with(LruPngCache::new);
        cache.insert(cache_key, png.clone());
    }

    Ok(png)
}

/// Renders an SVG string for `/api/qr/img` (`margin = 1`, `width = 320`, `#0b1426` / `#ffffff`, ECC H).
pub fn render_vietqr_svg(payload: &str) -> Result<String, String> {
    let qr = QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::H)
        .map_err(|e| format!("QR encode error: {e}"))?;
    let n = qr.width();
    let margin = 1usize;
    let total = n + margin * 2;
    let mut path_data = String::with_capacity(n * n * 4);
    for my in 0..n {
        let mut mx = 0;
        while mx < n {
            if qr[(mx, my)] == Color::Dark {
                let start_x = mx;
                while mx < n && qr[(mx, my)] == Color::Dark {
                    mx += 1;
                }
                let run_w = mx - start_x;
                use std::fmt::Write;
                let _ = write!(
                    path_data,
                    "M{} {}h{}v1h-{}z",
                    start_x + margin,
                    my + margin,
                    run_w,
                    run_w
                );
            } else {
                mx += 1;
            }
        }
    }
    Ok(format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" width="320" height="320" shape-rendering="crispEdges"><path fill="#ffffff" d="M0 0h{total}v{total}H0z"/><path fill="#0b1426" d="{path_data}"/></svg>"##
    ))
}
