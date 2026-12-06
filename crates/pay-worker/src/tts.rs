use base64::{engine::general_purpose::STANDARD, Engine};
use pay_core::vn_speech::segment_vietnamese_chunks;
use serde_json::{json, Value};
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit};

use crate::js_shims::{fetch_with_timeout, read_response_bytes_bounded};

pub const GOOGLE_CLOUD_VOICES: [&str; 4] = [
    "vi-VN-Neural2-A",
    "vi-VN-Neural2-D",
    "vi-VN-Wavenet-A",
    "vi-VN-Wavenet-B",
];

const TTS_TIMEOUT_MS: u64 = 7000;
const MAX_TTS_AUDIO_BYTES: usize = 4 * 1024 * 1024;

fn encode_uri_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

async fn fetch_google_translate_chunk(chunk: &str, speed: &str) -> Result<Vec<u8>, String> {
    let encoded = encode_uri_component(chunk);
    let urls = [
        format!(
            "https://translate.googleapis.com/translate_tts?ie=UTF-8&tl=vi&client=gtx&ttsspeed={speed}&q={encoded}"
        ),
        format!(
            "https://translate.google.com/translate_tts?ie=UTF-8&tl=vi&client=tw-ob&ttsspeed={speed}&q={encoded}"
        ),
    ];

    let mut last_status: u16 = 0;
    for target in urls {
        let headers = Headers::new();
        let _ = headers.set(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        );
        let _ = headers.set("Referer", "https://translate.google.com/");

        let mut init = RequestInit::new();
        init.with_method(Method::Get);
        init.with_headers(headers);
        let Ok(req) = Request::new_with_init(&target, &init) else {
            continue;
        };

        if let Ok(mut resp) = fetch_with_timeout(req, TTS_TIMEOUT_MS).await {
            last_status = resp.status_code();
            if (200..300).contains(&last_status) {
                if let Ok(bytes) = read_response_bytes_bounded(
                    &mut resp,
                    MAX_TTS_AUDIO_BYTES,
                    "Google TTS audio exceeded 4 MB limit",
                )
                .await
                {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
            }
        }
    }

    let suffix = if last_status > 0 {
        last_status.to_string()
    } else {
        "network".to_string()
    };
    Err(format!("Google TTS trả về lỗi ({suffix})"))
}

pub async fn synthesize_vietnamese_speech(
    text: &str,
    voice: Option<&str>,
    google_api_key: Option<&str>,
) -> Result<Vec<u8>, String> {
    let clean_text: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(800)
        .collect();
    if clean_text.is_empty() {
        return Err("Thiếu nội dung cần đọc".to_string());
    }

    let voice_name = voice.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("google-vi");
    let api_key = google_api_key.map(str::trim).filter(|s| !s.is_empty());

    if let Some(key) = api_key {
        if GOOGLE_CLOUD_VOICES.contains(&voice_name) {
            let url = format!(
                "https://texttospeech.googleapis.com/v1/text:synthesize?key={}",
                encode_uri_component(key)
            );
            let body = json!({
                "input": { "text": clean_text },
                "voice": { "languageCode": "vi-VN", "name": voice_name },
                "audioConfig": { "audioEncoding": "MP3" },
            })
            .to_string();

            let headers = Headers::new();
            let _ = headers.set("Content-Type", "application/json");
            let mut init = RequestInit::new();
            init.with_method(Method::Post);
            init.with_headers(headers);
            init.with_body(Some(JsValue::from_str(&body)));

            let req = Request::new_with_init(&url, &init).map_err(|e| e.to_string())?;
            let mut resp = fetch_with_timeout(req, TTS_TIMEOUT_MS).await?;
            let status = resp.status_code();
            if !(200..300).contains(&status) {
                return Err(format!("Google Cloud TTS lỗi HTTP {status}"));
            }
            let bytes = read_response_bytes_bounded(
                &mut resp,
                MAX_TTS_AUDIO_BYTES,
                "Google Cloud TTS response exceeded 4 MB limit",
            )
            .await?;
            let json_val: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "Google Cloud TTS trả về JSON không hợp lệ".to_string())?;
            let audio_b64 = json_val
                .get("audioContent")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Google Cloud TTS không trả về dữ liệu âm thanh".to_string())?;
            return STANDARD
                .decode(audio_b64.as_bytes())
                .map_err(|_| "Google Cloud TTS audioContent base64 không hợp lệ".to_string());
        }
    }

    let speed = if voice_name == "google-vi-slow" {
        "0.24"
    } else {
        "1"
    };
    let chunks = segment_vietnamese_chunks(&clean_text, 180);
    let mut audio_out = Vec::new();
    for chunk in chunks {
        let part = fetch_google_translate_chunk(&chunk, speed).await?;
        audio_out.extend_from_slice(&part);
    }
    Ok(audio_out)
}
