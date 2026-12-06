use crate::types::{HalftoneColorMode, HalftoneDitherMethod, HalftonePreset};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;

pub type RgbColor = [u8; 3];

pub const CANONICAL_HALFTONE_GRID_W: u32 = 135;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HalftoneRenderParams {
    pub dither: HalftoneDitherMethod,
    pub contrast: f64,
    pub brightness: f64,
    pub color_mode: HalftoneColorMode,
    pub fg_color: RgbColor,
    pub bg_color: RgbColor,
}

pub const DEFAULT_HALFTONE_PARAMS: HalftoneRenderParams = HalftoneRenderParams {
    dither: HalftoneDitherMethod::Floyd,
    contrast: 1.25,
    brightness: 0.0,
    color_mode: HalftoneColorMode::Custom,
    fg_color: [15, 23, 42],
    bg_color: [255, 255, 255],
};

pub fn normalize_dither_method(raw: Option<&str>) -> HalftoneDitherMethod {
    match raw.unwrap_or("").trim().to_lowercase().as_str() {
        "atkinson" | "atk" => HalftoneDitherMethod::Atkinson,
        "bayer" | "bayer4" | "ordered" => HalftoneDitherMethod::Bayer,
        "threshold" | "thresh" | "binary" => HalftoneDitherMethod::Threshold,
        _ => HalftoneDitherMethod::Floyd,
    }
}

pub fn normalize_color_mode(raw: Option<&str>) -> HalftoneColorMode {
    match raw.unwrap_or("").trim().to_lowercase().as_str() {
        "bank" | "brand" | "auto" => HalftoneColorMode::Bank,
        "photo" | "image" | "rgb" | "multicolor" => HalftoneColorMode::Photo,
        _ => HalftoneColorMode::Custom,
    }
}

pub fn parse_hex_rgb(hex: Option<&str>) -> Option<RgbColor> {
    let raw = hex?.trim();
    let clean = raw.strip_prefix('#').unwrap_or(raw);
    if clean.len() == 6 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let r = u8::from_str_radix(&clean[0..2], 16).ok()?;
        let g = u8::from_str_radix(&clean[2..4], 16).ok()?;
        let b = u8::from_str_radix(&clean[4..6], 16).ok()?;
        return Some([r, g, b]);
    }
    if clean.len() == 3 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let r = u8::from_str_radix(&clean[0..1], 16).ok()? * 17;
        let g = u8::from_str_radix(&clean[1..2], 16).ok()? * 17;
        let b = u8::from_str_radix(&clean[2..3], 16).ok()? * 17;
        return Some([r, g, b]);
    }
    None
}

pub fn format_hex_rgb(rgb: RgbColor) -> String {
    format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2])
}

/// Clamps foreground luminance (Y <= 120) so banking QR scanners keep 100% decode reliability.
pub fn clamp_dark_rgb(rgb: RgbColor) -> RgbColor {
    let [r, g, b] = rgb;
    let luma = 0.299 * (r as f64) + 0.587 * (g as f64) + 0.114 * (b as f64);
    let max_luma = 120.0;
    if luma > max_luma && luma > 1.0 {
        let factor = max_luma / luma;
        [
            ((r as f64) * factor).round() as u8,
            ((g as f64) * factor).round() as u8,
            ((b as f64) * factor).round() as u8,
        ]
    } else {
        [r, g, b]
    }
}

pub fn get_bank_brand_rgb(bank_code: Option<&str>) -> RgbColor {
    match bank_code.unwrap_or("").trim().to_uppercase().as_str() {
        "MB" | "MBB" => [20, 30, 210],
        "VCB" => [0, 108, 60],
        "TCB" => [200, 16, 46],
        "BIDV" => [0, 82, 155],
        "ICB" => [0, 100, 178],
        "TPB" => [106, 27, 154],
        "VPB" => [0, 148, 68],
        "ACB" => [0, 90, 170],
        "VBA" => [164, 29, 36],
        "VIB" => [0, 92, 185],
        "OCB" => [0, 130, 68],
        "STB" => [0, 98, 172],
        "MSB" => [232, 92, 13],
        "SHB" => [230, 96, 0],
        "LPB" => [204, 120, 0],
        "HDB" => [200, 16, 46],
        "SEAB" => [190, 22, 34],
        "TIMO" => [96, 38, 158],
        "CAKE" => [219, 39, 119],
        "MOMO" => [165, 0, 100],
        _ => [15, 23, 42],
    }
}

/// Alignment pattern center coordinates for QR version (1..=40).
pub fn alignment_pattern_centers(version: usize) -> Vec<usize> {
    if version < 2 {
        return Vec::new();
    }
    let count = (version / 7 + 2).min(7);
    let size = version * 4 + 17;
    let first = 6usize;
    let last = size - 7;
    if count == 2 {
        return vec![first, last];
    }
    let mut coords = vec![0usize; count];
    coords[0] = first;
    let span = last - first;
    let step = (span.div_ceil(count - 1) + 1) & !1;
    for (i, slot) in coords.iter_mut().enumerate().take(count - 1).skip(1) {
        *slot = last - (count - 1 - i) * step;
    }
    coords[count - 1] = last;
    coords
}

/// Returns true if module `(x, y)` belongs to Finder Patterns, Separators, Dark Module, or Alignment Patterns.
pub fn is_protected_qr_module(
    x: usize,
    y: usize,
    size: usize,
    centers: Option<&[usize]>,
) -> bool {
    if ((x < 8 || x + 8 >= size) && y < 8) || (x < 8 && y + 8 >= size) {
        return true;
    }
    if x == 8 && y + 8 == size {
        return true;
    }
    let owned;
    let c = match centers {
        Some(slice) => slice,
        None => {
            owned = alignment_pattern_centers(size.saturating_sub(17) / 4);
            &owned
        }
    };
    for &cy in c {
        for &cx in c {
            if ((cx < 8 || cx + 8 >= size) && cy < 8) || (cx < 8 && cy + 8 >= size) {
                continue;
            }
            if x >= cx.saturating_sub(2) && x <= cx + 2 && y >= cy.saturating_sub(2) && y <= cy + 2
            {
                return true;
            }
        }
    }
    false
}

pub fn bytes_to_base64(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

fn is_valid_base64_body(b64: &str) -> bool {
    if b64.is_empty() || !b64.len().is_multiple_of(4) {
        return false;
    }
    let bytes = b64.as_bytes();
    let pad_start = bytes.iter().position(|&b| b == b'=').unwrap_or(bytes.len());
    let pad_len = bytes.len() - pad_start;
    if pad_len > 2 || pad_start == 0 {
        return false;
    }
    bytes[..pad_start]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/')
        && bytes[pad_start..].iter().all(|&b| b == b'=')
}

fn base64_to_bytes(b64: &str) -> Vec<u8> {
    let clean = b64.trim();
    if !is_valid_base64_body(clean) {
        return Vec::new();
    }
    BASE64.decode(clean).unwrap_or_default()
}

pub fn pack_dark_bits(bits: &[bool]) -> String {
    let byte_len = bits.len().div_ceil(8);
    let mut bytes = vec![0u8; byte_len];
    for (i, &bit) in bits.iter().enumerate() {
        if bit {
            bytes[i >> 3] |= 1 << (7 - (i & 7));
        }
    }
    format!("b64:{}", bytes_to_base64(&bytes))
}

pub fn unpack_dark_bits(encoded: &str, expected_len: usize) -> Vec<bool> {
    let clean = encoded.trim();
    let bytes = if let Some(b64) = clean.strip_prefix("b64:") {
        base64_to_bytes(b64)
    } else {
        let hex_len = clean.len() / 2;
        let mut out = Vec::with_capacity(hex_len);
        for i in 0..hex_len {
            let byte = clean
                .get(i * 2..i * 2 + 2)
                .and_then(|s| u8::from_str_radix(s, 16).ok())
                .unwrap_or(0);
            out.push(byte);
        }
        out
    };

    let mut bits = vec![false; expected_len];
    for (i, slot) in bits.iter_mut().enumerate() {
        let b_idx = i >> 3;
        if b_idx < bytes.len() {
            *slot = (bytes[b_idx] & (1 << (7 - (i & 7)))) != 0;
        }
    }
    bits
}

pub fn pack_rgb_grid(rgb: &[RgbColor]) -> String {
    let mut bytes = Vec::with_capacity(rgb.len() * 3);
    for c in rgb {
        bytes.push(c[0]);
        bytes.push(c[1]);
        bytes.push(c[2]);
    }
    format!("b64:{}", bytes_to_base64(&bytes))
}

pub fn unpack_rgb_grid(encoded: Option<&str>, expected_len: usize) -> Option<Vec<RgbColor>> {
    let clean = encoded?.trim();
    let b64 = clean.strip_prefix("b64:")?;
    let bytes = base64_to_bytes(b64);
    if bytes.len() < expected_len.saturating_mul(3) {
        return None;
    }
    let mut out = Vec::with_capacity(expected_len);
    for i in 0..expected_len {
        out.push([bytes[i * 3], bytes[i * 3 + 1], bytes[i * 3 + 2]]);
    }
    Some(out)
}

pub fn dither_rgba_to_halftone(
    rgba: &[u8],
    grid_w: usize,
    dither: HalftoneDitherMethod,
    contrast: f64,
    brightness: f64,
) -> Vec<bool> {
    let contrast = contrast.clamp(0.2, 3.0);
    let brightness = brightness.clamp(-0.8, 0.8);
    let total = grid_w * grid_w;
    let mut luma = vec![0.0f32; total];

    for (i, slot) in luma.iter_mut().enumerate() {
        let base = i * 4;
        if base + 2 >= rgba.len() {
            break;
        }
        let alpha = (*rgba.get(base + 3).unwrap_or(&255) as f64) / 255.0;
        let r = (rgba[base] as f64) * alpha + 255.0 * (1.0 - alpha);
        let g = (rgba[base + 1] as f64) * alpha + 255.0 * (1.0 - alpha);
        let b = (rgba[base + 2] as f64) * alpha + 255.0 * (1.0 - alpha);
        let raw = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
        *slot = ((raw - 0.5) * contrast + 0.5 + brightness).clamp(0.0, 1.0) as f32;
    }

    let mut dark = vec![false; total];

    match dither {
        HalftoneDitherMethod::Threshold => {
            for (i, &v) in luma.iter().enumerate() {
                dark[i] = v < 0.5;
            }
            dark
        }
        HalftoneDitherMethod::Bayer => {
            const BAYER: [[f32; 4]; 4] = [
                [0.0, 8.0, 2.0, 10.0],
                [12.0, 4.0, 14.0, 6.0],
                [3.0, 11.0, 1.0, 9.0],
                [15.0, 7.0, 13.0, 5.0],
            ];
            for y in 0..grid_w {
                for x in 0..grid_w {
                    let threshold = (BAYER[y & 3][x & 3] + 0.5) / 16.0;
                    dark[y * grid_w + x] = luma[y * grid_w + x] < threshold;
                }
            }
            dark
        }
        HalftoneDitherMethod::Atkinson => {
            const OFFSETS: [(isize, isize); 6] = [(1, 0), (2, 0), (-1, 1), (0, 1), (1, 1), (0, 2)];
            for y in 0..grid_w {
                for x in 0..grid_w {
                    let idx = y * grid_w + x;
                    let old = luma[idx];
                    let next = if old < 0.5 { 0.0f32 } else { 1.0f32 };
                    dark[idx] = next == 0.0;
                    let err = (old - next) / 8.0;
                    for &(dx, dy) in &OFFSETS {
                        let nx = (x as isize) + dx;
                        let ny = (y as isize) + dy;
                        if nx >= 0 && nx < (grid_w as isize) && ny >= 0 && ny < (grid_w as isize) {
                            let n_idx = (ny as usize) * grid_w + (nx as usize);
                            luma[n_idx] = (luma[n_idx] + err).clamp(0.0, 1.0);
                        }
                    }
                }
            }
            dark
        }
        HalftoneDitherMethod::Floyd => {
            for y in 0..grid_w {
                let serpentine = y % 2 == 1;
                let dir: isize = if serpentine { -1 } else { 1 };
                for step in 0..grid_w {
                    let x = if serpentine { grid_w - 1 - step } else { step };
                    let idx = y * grid_w + x;
                    let old = luma[idx];
                    let next = if old < 0.5 { 0.0f32 } else { 1.0f32 };
                    dark[idx] = next == 0.0;
                    let err = old - next;
                    let neighbors: [(isize, isize, f32); 4] = [
                        (dir, 0, 7.0 / 16.0),
                        (-dir, 1, 3.0 / 16.0),
                        (0, 1, 5.0 / 16.0),
                        (dir, 1, 1.0 / 16.0),
                    ];
                    for &(dx, dy, weight) in &neighbors {
                        let nx = (x as isize) + dx;
                        let ny = (y as isize) + dy;
                        if nx >= 0 && nx < (grid_w as isize) && ny >= 0 && ny < (grid_w as isize) {
                            let n_idx = (ny as usize) * grid_w + (nx as usize);
                            luma[n_idx] = (luma[n_idx] + err * weight).clamp(0.0, 1.0);
                        }
                    }
                }
            }
            dark
        }
    }
}

pub fn build_default_halftone_art_grid(
    grid_w: usize,
    dither: HalftoneDitherMethod,
    contrast: f64,
    brightness: f64,
) -> Vec<bool> {
    let mut rgba = vec![0u8; grid_w * grid_w * 4];
    let center = (grid_w as f64) / 2.0;
    let max_r = center * 1.15;
    for y in 0..grid_w {
        for x in 0..grid_w {
            let dx = (x as f64) - center;
            let dy = (y as f64) - center;
            let dist = (dx * dx + dy * dy).sqrt() / max_r;
            let wave = (dist * std::f64::consts::PI * 5.5).cos() * 0.22 + (1.0 - dist * 0.6);
            let v = wave.clamp(0.12, 0.92);
            let idx = (y * grid_w + x) * 4;
            rgba[idx] = (v * 225.0).round() as u8;
            rgba[idx + 1] = ((v * 242.0).round() as u16).min(255) as u8;
            rgba[idx + 2] = ((v * 255.0).round() as u16).min(255) as u8;
            rgba[idx + 3] = 255;
        }
    }
    dither_rgba_to_halftone(&rgba, grid_w, dither, contrast, brightness)
}

pub fn sanitize_halftone_preset(raw: &serde_json::Value, fallback_created_at: &str) -> Option<HalftonePreset> {
    let obj = raw.as_object()?;
    let raw_id = obj
        .get("preset_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let preset_id: String = raw_id
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(48)
        .collect();
    let bits_pack = obj
        .get("bits_pack")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let raw_grid_w = obj
        .get("grid_w")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n != 0.0)
        .map(|n| n.floor() as i64)
        .unwrap_or(CANONICAL_HALFTONE_GRID_W as i64);
    let grid_w = raw_grid_w.clamp(63, 270) as u32;

    let valid_bits_pack = if let Some(b64) = bits_pack.strip_prefix("b64:") {
        is_valid_base64_body(b64)
    } else {
        !bits_pack.is_empty()
            && bits_pack.len().is_multiple_of(2)
            && bits_pack.bytes().all(|b| b.is_ascii_hexdigit())
    };
    if preset_id.is_empty() || !valid_bits_pack || bits_pack.len() > 65536 {
        return None;
    }

    let raw_rgb_pack = obj
        .get("rgb_pack")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let rgb_pack = if !raw_rgb_pack.is_empty()
        && raw_rgb_pack.len() <= 300_000
        && raw_rgb_pack
            .strip_prefix("b64:")
            .is_some_and(is_valid_base64_body)
    {
        Some(raw_rgb_pack.to_string())
    } else {
        None
    };

    let parsed_fg = obj.get("fg").and_then(|v| v.as_str()).and_then(|s| parse_hex_rgb(Some(s)));
    let parsed_bg = obj.get("bg").and_then(|v| v.as_str()).and_then(|s| parse_hex_rgb(Some(s)));

    let name_raw = obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(&preset_id)
        .trim();
    let name: String = if name_raw.is_empty() {
        preset_id.clone()
    } else {
        let s: String = name_raw.chars().take(60).collect();
        if s.is_empty() { preset_id.clone() } else { s }
    };

    let contrast_raw = obj.get("contrast").and_then(|v| v.as_f64()).unwrap_or(1.25);
    let contrast = if contrast_raw.is_finite() && contrast_raw != 0.0 {
        contrast_raw.clamp(0.2, 3.0)
    } else {
        1.25
    };
    let brightness_raw = obj.get("brightness").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let brightness = if brightness_raw.is_finite() {
        brightness_raw.clamp(-0.8, 0.8)
    } else {
        0.0
    };

    let created_at = obj
        .get("created_at")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_created_at)
        .to_string();

    Some(HalftonePreset {
        preset_id,
        name,
        grid_w,
        dither: normalize_dither_method(obj.get("dither").and_then(|v| v.as_str())),
        contrast,
        brightness,
        color_mode: normalize_color_mode(obj.get("color_mode").and_then(|v| v.as_str())),
        fg: parsed_fg.map(format_hex_rgb).unwrap_or_else(|| "#0f172a".to_string()),
        bg: parsed_bg.map(format_hex_rgb).unwrap_or_else(|| "#ffffff".to_string()),
        bits_pack,
        rgb_pack,
        created_at,
    })
}
