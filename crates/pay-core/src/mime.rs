use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MimeHeader {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ParsedMimeEmail {
    pub headers: Vec<MimeHeader>,
    pub from_address: String,
    pub from_name: String,
    pub to_addresses: Vec<String>,
    pub subject: String,
    pub message_id: String,
    pub text: String,
    pub html: String,
}

impl ParsedMimeEmail {
    /// Returns the first header matching `name` (case-insensitive), preserving header order
    /// so the outermost `Authentication-Results` header is returned first.
    pub fn header_first(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|h| h.key.eq_ignore_ascii_case(name))
            .map(|h| h.value.as_str())
    }
}

const WIN1252_80_9F: [char; 32] = [
    '\u{20AC}', '\u{FFFD}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{FFFD}', '\u{017D}', '\u{FFFD}',
    '\u{FFFD}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{FFFD}', '\u{017E}', '\u{0178}',
];

/// Zero-table charset decoding: UTF-8 direct, clean ISO-8859-1 / Windows-1252 fallback.
pub fn decode_bytes_with_charset(bytes: &[u8], charset: Option<&str>) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let cs = charset.unwrap_or("").trim().to_ascii_lowercase();
    let force_single_byte = matches!(
        cs.as_str(),
        "iso-8859-1"
            | "latin1"
            | "latin-1"
            | "windows-1252"
            | "cp1252"
            | "us-ascii"
            | "ascii"
    );
    if !force_single_byte {
        if let Ok(s) = std::str::from_utf8(bytes) {
            return s.to_string();
        }
    }
    if cs == "iso-8859-1" || cs == "latin1" || cs == "latin-1" {
        return bytes.iter().map(|&b| char::from(b)).collect();
    }
    // Windows-1252 fallback (also handles unlabeled or mislabeled single-byte parts cleanly)
    bytes
        .iter()
        .map(|&b| {
            if (0x80..=0x9F).contains(&b) {
                WIN1252_80_9F[(b - 0x80) as usize]
            } else {
                char::from(b)
            }
        })
        .collect()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn decode_quoted_printable(input: &[u8], q_encoding: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let b = input[i];
        if q_encoding && b == b'_' {
            out.push(b' ');
            i += 1;
            continue;
        }
        if b == b'=' {
            if i + 1 < input.len() && input[i + 1] == b'\r' {
                if i + 2 < input.len() && input[i + 2] == b'\n' {
                    i += 3;
                    continue;
                }
                i += 2;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len() {
                if let (Some(hi), Some(lo)) = (hex_val(input[i + 1]), hex_val(input[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(b);
        i += 1;
    }
    out
}

pub fn decode_base64_lenient(input: &[u8]) -> Vec<u8> {
    let clean: Vec<u8> = input
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() {
        return Vec::new();
    }
    if let Ok(v) = STANDARD.decode(&clean) {
        return v;
    }
    let no_pad = clean
        .iter()
        .copied()
        .take_while(|&b| b != b'=')
        .collect::<Vec<_>>();
    STANDARD_NO_PAD.decode(&no_pad).unwrap_or_default()
}

/// Decodes RFC 2047 encoded words `=?charset?Q|B?...?=` while removing linear whitespace
/// between consecutive encoded-words per RFC 2047 §6.2.
pub fn decode_rfc2047(input: &str) -> String {
    if !input.contains("=?") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut prev_was_encoded = false;

    while let Some(start) = rest.find("=?") {
        let between = &rest[..start];
        let after_prefix = &rest[start + 2..];
        let mut parsed_word: Option<(String, &str)> = None;
        if let Some((charset, after_cs)) = after_prefix.split_once('?') {
            if !charset.is_empty()
                && !charset.contains(char::is_whitespace)
                && after_cs.len() >= 2
                && after_cs.as_bytes()[1] == b'?'
            {
                let enc_char = after_cs.as_bytes()[0].to_ascii_uppercase();
                let payload_and_rest = &after_cs[2..];
                if let Some(end_idx) = payload_and_rest.find("?=") {
                    let encoded_text = &payload_and_rest[..end_idx];
                    if !encoded_text.contains(char::is_whitespace)
                        && (enc_char == b'B' || enc_char == b'Q')
                    {
                        let decoded_bytes = if enc_char == b'B' {
                            decode_base64_lenient(encoded_text.as_bytes())
                        } else {
                            decode_quoted_printable(encoded_text.as_bytes(), true)
                        };
                        parsed_word = Some((
                            decode_bytes_with_charset(&decoded_bytes, Some(charset)),
                            &payload_and_rest[end_idx + 2..],
                        ));
                    }
                }
            }
        }
        if let Some((decoded_word, next_rest)) = parsed_word {
            if !(prev_was_encoded
                && between
                    .bytes()
                    .all(|b| b == b' ' || b == b'\t' || b == b'\r' || b == b'\n'))
            {
                out.push_str(between);
            }
            out.push_str(&decoded_word);
            rest = next_rest;
            prev_was_encoded = true;
            continue;
        }
        // Not a valid encoded word; preserve preceding whitespace/text and emit "=?" literally
        out.push_str(between);
        out.push_str("=?");
        rest = after_prefix;
        prev_was_encoded = false;
    }

    out.push_str(rest);
    out
}

fn split_header_and_body(raw: &[u8]) -> (&[u8], &[u8]) {
    if raw.starts_with(b"\r\n") {
        return (&[], &raw[2..]);
    }
    if raw.starts_with(b"\n") {
        return (&[], &raw[1..]);
    }
    let mut i = 0;
    while i < raw.len() {
        if i + 3 < raw.len() && &raw[i..i + 4] == b"\r\n\r\n" {
            return (&raw[..i], &raw[i + 4..]);
        }
        if i + 2 < raw.len() && (&raw[i..i + 3] == b"\n\r\n" || &raw[i..i + 3] == b"\r\n\n") {
            return (&raw[..i], &raw[i + 3..]);
        }
        if i + 1 < raw.len() && &raw[i..i + 2] == b"\n\n" {
            return (&raw[..i], &raw[i + 2..]);
        }
        i += 1;
    }
    (raw, &[])
}

fn parse_headers_preserving_order(header_bytes: &[u8]) -> Vec<MimeHeader> {
    let raw_str = decode_bytes_with_charset(header_bytes, None);
    let mut unfolded: Vec<String> = Vec::new();
    for raw_line in raw_str.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            if let Some(last) = unfolded.last_mut() {
                last.push(' ');
                last.push_str(line.trim_start_matches([' ', '\t']));
            }
        } else {
            unfolded.push(line.to_string());
        }
    }

    let mut headers = Vec::with_capacity(unfolded.len());
    for line in unfolded {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            if !key.is_empty() {
                headers.push(MimeHeader {
                    key: key.to_string(),
                    value: v.trim().to_string(),
                });
            }
        }
    }
    headers
}

#[derive(Debug, Clone, Default)]
struct ContentTypeInfo {
    media_type: String,
    boundary: Option<String>,
    charset: Option<String>,
}

fn parse_content_type(raw: Option<&str>) -> ContentTypeInfo {
    let Some(s) = raw else {
        return ContentTypeInfo {
            media_type: "text/plain".to_string(),
            boundary: None,
            charset: None,
        };
    };
    // Split on ';' respecting double quotes
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0;
    let mut in_quotes = false;
    let bytes = s.as_bytes();
    for i in 0..bytes.len() {
        match bytes[i] {
            b'"' if i == 0 || bytes[i - 1] != b'\\' => in_quotes = !in_quotes,
            b';' if !in_quotes => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&s[start..]);

    let media_type = parts
        .first()
        .map(|p| p.trim().to_ascii_lowercase())
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "text/plain".to_string());

    let mut boundary = None;
    let mut charset = None;
    for param in parts.iter().skip(1) {
        if let Some((k, v)) = param.split_once('=') {
            let key = k.trim().to_ascii_lowercase();
            let mut val = v.trim();
            if val.starts_with('"') && val.ends_with('"') && val.len() >= 2 {
                val = &val[1..val.len() - 1];
            }
            if key == "boundary" && !val.is_empty() {
                boundary = Some(val.to_string());
            } else if key == "charset" && !val.is_empty() {
                charset = Some(val.to_string());
            }
        }
    }

    ContentTypeInfo {
        media_type,
        boundary,
        charset,
    }
}

fn extract_address_and_name(raw_header: &str) -> (String, String) {
    let decoded = decode_rfc2047(raw_header);
    let trimmed = decoded.trim();
    if let (Some(lt), Some(gt)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if lt < gt {
            let addr = trimmed[lt + 1..gt].trim().to_string();
            let mut name = trimmed[..lt].trim();
            if name.starts_with('"') && name.ends_with('"') && name.len() >= 2 {
                name = &name[1..name.len() - 1];
            }
            return (addr, name.trim().to_string());
        }
    }
    // Bare address
    let addr = trimmed
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .find(|tok| tok.contains('@'))
        .unwrap_or(trimmed)
        .trim()
        .to_string();
    (addr, String::new())
}

fn extract_to_addresses(raw_header: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_quotes = false;
    let mut start = 0;
    let bytes = raw_header.as_bytes();
    for i in 0..bytes.len() {
        match bytes[i] {
            b'"' if i == 0 || bytes[i - 1] != b'\\' => in_quotes = !in_quotes,
            b',' if !in_quotes => {
                let (addr, _) = extract_address_and_name(&raw_header[start..i]);
                if addr.contains('@') {
                    out.push(addr);
                }
                start = i + 1;
            }
            _ => {}
        }
    }
    let (addr, _) = extract_address_and_name(&raw_header[start..]);
    if addr.contains('@') {
        out.push(addr);
    }
    out
}

fn split_multipart_parts<'a>(body: &'a [u8], boundary: &str) -> Vec<&'a [u8]> {
    let marker = format!("--{boundary}");
    let marker_bytes = marker.as_bytes();
    let end_marker = format!("--{boundary}--");
    let end_marker_bytes = end_marker.as_bytes();

    // Scan line by line keeping byte slices
    let mut parts = Vec::new();
    let mut current_start: Option<usize> = None;
    let mut pos = 0;
    while pos <= body.len() {
        let line_end = body[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| pos + rel)
            .unwrap_or(body.len());
        let line_without_cr = if line_end > pos && body[line_end - 1] == b'\r' {
            &body[pos..line_end - 1]
        } else {
            &body[pos..line_end]
        };

        let is_end = line_without_cr == end_marker_bytes
            || (line_without_cr.starts_with(end_marker_bytes)
                && line_without_cr[end_marker_bytes.len()..]
                    .iter()
                    .all(|b| b.is_ascii_whitespace()));
        let is_boundary = !is_end
            && (line_without_cr == marker_bytes
                || (line_without_cr.starts_with(marker_bytes)
                    && line_without_cr[marker_bytes.len()..]
                        .iter()
                        .all(|b| b.is_ascii_whitespace())));

        if is_boundary || is_end {
            if let Some(st) = current_start {
                // Trim single trailing CRLF or LF belonging to the boundary delimiter line
                let mut end = pos;
                if end > st && body[end - 1] == b'\n' {
                    end -= 1;
                    if end > st && body[end - 1] == b'\r' {
                        end -= 1;
                    }
                }
                parts.push(&body[st..end]);
            }
            if is_end || line_end >= body.len() {
                break;
            }
            current_start = Some(line_end + 1);
        }

        if line_end >= body.len() {
            break;
        }
        pos = line_end + 1;
    }

    parts
}

fn walk_mime_entity(
    headers: &[MimeHeader],
    body: &[u8],
    text_out: &mut Option<String>,
    html_out: &mut Option<String>,
    depth: usize,
) {
    if depth > 16 {
        return;
    }
    let ct_raw = headers
        .iter()
        .find(|h| h.key.eq_ignore_ascii_case("content-type"))
        .map(|h| h.value.as_str());
    let ct = parse_content_type(ct_raw);

    if ct.media_type.starts_with("multipart/") {
        if let Some(boundary) = ct.boundary {
            for part_bytes in split_multipart_parts(body, &boundary) {
                let (part_hdr_bytes, part_body_bytes) = split_header_and_body(part_bytes);
                let part_headers = parse_headers_preserving_order(part_hdr_bytes);
                walk_mime_entity(&part_headers, part_body_bytes, text_out, html_out, depth + 1);
                if text_out.is_some() && html_out.is_some() {
                    break;
                }
            }
        }
        return;
    }

    let cte = headers
        .iter()
        .find(|h| h.key.eq_ignore_ascii_case("content-transfer-encoding"))
        .map(|h| h.value.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let decoded_bytes = match cte.as_str() {
        "base64" => decode_base64_lenient(body),
        "quoted-printable" => decode_quoted_printable(body, false),
        _ => body.to_vec(),
    };

    if ct.media_type == "text/plain" && text_out.is_none() {
        *text_out = Some(decode_bytes_with_charset(
            &decoded_bytes,
            ct.charset.as_deref(),
        ));
    } else if ct.media_type == "text/html" && html_out.is_none() {
        *html_out = Some(decode_bytes_with_charset(
            &decoded_bytes,
            ct.charset.as_deref(),
        ));
    }
}

pub fn parse_mime_email(raw: &[u8]) -> ParsedMimeEmail {
    let (hdr_bytes, body_bytes) = split_header_and_body(raw);
    let headers = parse_headers_preserving_order(hdr_bytes);

    let first = |k: &str| -> String {
        headers
            .iter()
            .find(|h| h.key.eq_ignore_ascii_case(k))
            .map(|h| h.value.clone())
            .unwrap_or_default()
    };

    let (from_address, from_name) = extract_address_and_name(&first("from"));
    let to_addresses = extract_to_addresses(&first("to"));
    let subject = decode_rfc2047(&first("subject"));
    let message_id = first("message-id");

    let mut text_out = None;
    let mut html_out = None;
    walk_mime_entity(&headers, body_bytes, &mut text_out, &mut html_out, 0);

    ParsedMimeEmail {
        headers,
        from_address,
        from_name,
        to_addresses,
        subject,
        message_id,
        text: text_out.unwrap_or_default(),
        html: html_out.unwrap_or_default(),
    }
}
