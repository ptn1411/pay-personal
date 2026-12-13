import { segmentVietnameseChunks } from '../shared/vn-speech';
import { readResponseBytesBounded } from './catalog-fetcher';

const MAX_TTS_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TTS_JSON_BYTES = 4 * 1024 * 1024;

const GOOGLE_CLOUD_VOICES = new Set([
  'vi-VN-Neural2-A',
  'vi-VN-Neural2-D',
  'vi-VN-Wavenet-A',
  'vi-VN-Wavenet-B',
]);

export function splitVietnameseTtsChunks(text: string, maxLen = 180): string[] {
  return segmentVietnameseChunks(text, maxLen);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function fetchGoogleTranslateChunk(chunk: string, speed: string): Promise<Uint8Array> {
  const encoded = encodeURIComponent(chunk);
  const urls = [
    `https://translate.googleapis.com/translate_tts?ie=UTF-8&tl=vi&client=gtx&ttsspeed=${speed}&q=${encoded}`,
    `https://translate.google.com/translate_tts?ie=UTF-8&tl=vi&client=tw-ob&ttsspeed=${speed}&q=${encoded}`,
  ];

  let lastStatus = 0;
  for (const url of urls) {
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Referer: 'https://translate.google.com/',
        },
        signal: AbortSignal.timeout(7000),
      });
      lastStatus = resp.status;
      if (resp.ok) {
        const bytes = await readResponseBytesBounded(
          resp,
          MAX_TTS_CHUNK_BYTES,
          'Google TTS chunk vượt quá giới hạn 2MB',
        );
        if (bytes.byteLength > 0) {
          return bytes;
        }
      }
    } catch {
      // try next mirror
    }
  }
  throw new Error(`Google TTS trả về lỗi (${lastStatus || 'network'})`);
}

export async function synthesizeVietnameseSpeech(params: {
  text: string;
  voice?: string;
  googleApiKey?: string;
}): Promise<Uint8Array> {
  const cleanText = params.text.replace(/\s+/g, ' ').trim().slice(0, 800);
  if (!cleanText) {
    throw new Error('Thiếu nội dung cần đọc');
  }

  const voice = (params.voice || 'google-vi').trim();
  const apiKey = params.googleApiKey?.trim();

  if (apiKey && GOOGLE_CLOUD_VOICES.has(voice)) {
    const resp = await fetch(
      `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: { text: cleanText },
          voice: { languageCode: 'vi-VN', name: voice },
          audioConfig: { audioEncoding: 'MP3' },
        }),
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!resp.ok) {
      throw new Error(`Google Cloud TTS lỗi HTTP ${resp.status}`);
    }
    const rawBytes = await readResponseBytesBounded(
      resp,
      MAX_TTS_JSON_BYTES,
      'Google Cloud TTS phản hồi vượt quá giới hạn 4MB',
    );
    const json = JSON.parse(new TextDecoder().decode(rawBytes)) as { audioContent?: string };
    if (!json.audioContent) {
      throw new Error('Google Cloud TTS không trả về dữ liệu âm thanh');
    }
    return base64ToBytes(json.audioContent);
  }

  const speed = voice === 'google-vi-slow' ? '0.24' : '1';
  const chunks = splitVietnameseTtsChunks(cleanText, 180);
  const audioParts: Uint8Array[] = [];
  for (const chunk of chunks) {
    audioParts.push(await fetchGoogleTranslateChunk(chunk, speed));
  }
  return concatBytes(audioParts);
}
