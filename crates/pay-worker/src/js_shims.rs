use futures_util::future::{select, Either};
use futures_util::StreamExt;
use js_sys::futures::JsFuture;
use js_sys::{Array, ArrayBuffer, Object, Reflect, Uint8Array};
use pay_core::db::epoch_ms_to_iso;
use pay_core::push_security::encode_base64url;
use std::pin::pin;
use std::time::Duration;
use wasm_bindgen::{JsCast, JsValue};

pub fn now_ms() -> i64 {
    js_sys::Date::now() as i64
}

pub fn now_sec() -> i64 {
    (js_sys::Date::now() / 1000.0).floor() as i64
}

pub fn now_iso() -> String {
    epoch_ms_to_iso(now_ms())
}

pub fn fill_random_bytes(buf: &mut [u8]) {
    if buf.is_empty() {
        return;
    }
    let global: web_sys::WorkerGlobalScope = js_sys::global().unchecked_into();
    if let Ok(crypto) = global.crypto() {
        let _ = crypto.get_random_values_with_u8_array(buf);
    }
}

pub fn get_edge_cache() -> Option<worker::Cache> {
    let global = js_sys::global();
    let caches = js_sys::Reflect::get(&global, &"caches".into()).ok()?;
    if caches.is_undefined() || caches.is_null() {
        return None;
    }
    Some(worker::Cache::default())
}

pub async fn fetch_with_timeout(
    req: worker::Request,
    timeout_ms: u64,
) -> Result<worker::Response, String> {
    let ac = worker::AbortController::default();
    let sig = ac.signal();
    let fetcher = worker::Fetch::Request(req);
    let fetch_fut = pin!(fetcher.send_with_signal(&sig));
    let delay_fut = pin!(worker::Delay::from(Duration::from_millis(timeout_ms)));
    match select(fetch_fut, delay_fut).await {
        Either::Left((res, _)) => res.map_err(|e| e.to_string()),
        Either::Right((_, _)) => {
            ac.abort();
            Err("Request timeout".to_string())
        }
    }
}

pub async fn read_response_bytes_bounded(
    resp: &mut worker::Response,
    max_bytes: usize,
    error_message: &str,
) -> Result<Vec<u8>, String> {
    if let Ok(Some(cl)) = resp.headers().get("content-length") {
        if let Ok(declared) = cl.trim().parse::<usize>() {
            if declared > max_bytes {
                return Err(error_message.to_string());
            }
        }
    }
    if let Ok(mut stream) = resp.stream() {
        let mut out = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            if out.len() + chunk.len() > max_bytes {
                return Err(error_message.to_string());
            }
            out.extend_from_slice(&chunk);
        }
        return Ok(out);
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > max_bytes {
        return Err(error_message.to_string());
    }
    Ok(bytes)
}

/// Reads at most `max_bytes` from a response stream without erroring if the upstream body is larger.
pub async fn read_response_text_truncated(
    resp: &mut worker::Response,
    max_bytes: usize,
) -> String {
    if let Ok(mut stream) = resp.stream() {
        let mut out = Vec::new();
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else {
                break;
            };
            let remaining = max_bytes.saturating_sub(out.len());
            if remaining == 0 {
                break;
            }
            if chunk.len() >= remaining {
                out.extend_from_slice(&chunk[..remaining]);
                break;
            }
            out.extend_from_slice(&chunk);
        }
        return String::from_utf8_lossy(&out).into_owned();
    }
    let text = resp.text().await.unwrap_or_default();
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

fn subtle_crypto() -> Result<web_sys::SubtleCrypto, String> {
    let global: web_sys::WorkerGlobalScope = js_sys::global().unchecked_into();
    let crypto = global
        .crypto()
        .map_err(|e| format!("crypto unavailable: {e:?}"))?;
    Ok(crypto.subtle())
}

fn js_err(ctx: &str, e: JsValue) -> String {
    format!("{ctx}: {e:?}")
}

fn js_obj_set(obj: &Object, key: &str, val: &JsValue) -> Result<(), String> {
    Reflect::set(obj, &JsValue::from_str(key), val)
        .map(|_| ())
        .map_err(|e| js_err("Reflect::set", e))
}

fn u8_to_js_obj(bytes: &[u8]) -> Object {
    Uint8Array::from(bytes).unchecked_into::<Object>()
}

pub async fn generate_ecdsa_p256_vapid_keypair() -> Result<(String, String), String> {
    let subtle = subtle_crypto()?;
    let alg = Object::new();
    js_obj_set(&alg, "name", &"ECDSA".into())?;
    js_obj_set(&alg, "namedCurve", &"P-256".into())?;
    let usages = Array::of2(&"sign".into(), &"verify".into());

    let pair_js = JsFuture::from(
        subtle
            .generate_key_with_object(&alg, true, &usages)
            .map_err(|e| js_err("generateKey", e))?,
    )
    .await
    .map_err(|e| js_err("generateKey await", e))?;

    let pub_key: web_sys::CryptoKey = Reflect::get(&pair_js, &"publicKey".into())
        .map_err(|e| js_err("publicKey", e))?
        .dyn_into()
        .map_err(|e| js_err("publicKey cast", e))?;
    let priv_key: web_sys::CryptoKey = Reflect::get(&pair_js, &"privateKey".into())
        .map_err(|e| js_err("privateKey", e))?
        .dyn_into()
        .map_err(|e| js_err("privateKey cast", e))?;

    let raw_pub_ab: ArrayBuffer = JsFuture::from(
        subtle
            .export_key("raw", &pub_key)
            .map_err(|e| js_err("exportKey raw", e))?,
    )
    .await
    .map_err(|e| js_err("exportKey raw await", e))?
    .dyn_into()
    .map_err(|e| js_err("exportKey raw cast", e))?;
    let raw_pub_bytes = Uint8Array::new(&raw_pub_ab).to_vec();

    let jwk_priv_js = JsFuture::from(
        subtle
            .export_key("jwk", &priv_key)
            .map_err(|e| js_err("exportKey jwk", e))?,
    )
    .await
    .map_err(|e| js_err("exportKey jwk await", e))?;
    let jwk_str = js_sys::JSON::stringify(&jwk_priv_js)
        .map_err(|e| js_err("JSON.stringify jwk", e))?
        .as_string()
        .ok_or_else(|| "Failed to stringify JWK".to_string())?;

    Ok((encode_base64url(&raw_pub_bytes), jwk_str))
}

pub async fn sign_ecdsa_p256_jwt(
    private_jwk_json: &str,
    signing_input: &str,
) -> Result<String, String> {
    let subtle = subtle_crypto()?;
    let jwk_val =
        js_sys::JSON::parse(private_jwk_json).map_err(|e| js_err("JSON.parse jwk", e))?;
    let jwk_obj: Object = jwk_val
        .dyn_into()
        .map_err(|e| js_err("jwk not object", e))?;

    let import_alg = Object::new();
    js_obj_set(&import_alg, "name", &"ECDSA".into())?;
    js_obj_set(&import_alg, "namedCurve", &"P-256".into())?;
    let usages = Array::of1(&"sign".into());

    let priv_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_object("jwk", &jwk_obj, &import_alg, false, &usages)
            .map_err(|e| js_err("importKey ecdsa", e))?,
    )
    .await
    .map_err(|e| js_err("importKey ecdsa await", e))?
    .dyn_into()
    .map_err(|e| js_err("importKey ecdsa cast", e))?;

    let sign_alg = Object::new();
    js_obj_set(&sign_alg, "name", &"ECDSA".into())?;
    js_obj_set(&sign_alg, "hash", &"SHA-256".into())?;

    let sig_ab: ArrayBuffer = JsFuture::from(
        subtle
            .sign_with_object_and_u8_array(&sign_alg, &priv_key, signing_input.as_bytes())
            .map_err(|e| js_err("sign ecdsa", e))?,
    )
    .await
    .map_err(|e| js_err("sign ecdsa await", e))?
    .dyn_into()
    .map_err(|e| js_err("sign ecdsa cast", e))?;

    let sig_bytes = Uint8Array::new(&sig_ab).to_vec();
    Ok(encode_base64url(&sig_bytes))
}

pub async fn encrypt_web_push_aes128gcm(
    plaintext: &[u8],
    ua_public_bytes: &[u8],
    auth_secret_bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let subtle = subtle_crypto()?;

    let ecdh_alg = Object::new();
    js_obj_set(&ecdh_alg, "name", &"ECDH".into())?;
    js_obj_set(&ecdh_alg, "namedCurve", &"P-256".into())?;

    let ua_pub_obj = u8_to_js_obj(ua_public_bytes);
    let empty_usages = Array::new();
    let ua_public_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_object("raw", &ua_pub_obj, &ecdh_alg, false, &empty_usages)
            .map_err(|e| js_err("import ua pub", e))?,
    )
    .await
    .map_err(|e| js_err("import ua pub await", e))?
    .dyn_into()
    .map_err(|e| js_err("import ua pub cast", e))?;

    let derive_usages = Array::of1(&"deriveBits".into());
    let as_pair_js = JsFuture::from(
        subtle
            .generate_key_with_object(&ecdh_alg, true, &derive_usages)
            .map_err(|e| js_err("gen ecdh", e))?,
    )
    .await
    .map_err(|e| js_err("gen ecdh await", e))?;

    let as_pub_key: web_sys::CryptoKey = Reflect::get(&as_pair_js, &"publicKey".into())
        .map_err(|e| js_err("as publicKey", e))?
        .dyn_into()
        .map_err(|e| js_err("as publicKey cast", e))?;
    let as_priv_key: web_sys::CryptoKey = Reflect::get(&as_pair_js, &"privateKey".into())
        .map_err(|e| js_err("as privateKey", e))?
        .dyn_into()
        .map_err(|e| js_err("as privateKey cast", e))?;

    let as_pub_ab: ArrayBuffer = JsFuture::from(
        subtle
            .export_key("raw", &as_pub_key)
            .map_err(|e| js_err("export as pub", e))?,
    )
    .await
    .map_err(|e| js_err("export as pub await", e))?
    .dyn_into()
    .map_err(|e| js_err("export as pub cast", e))?;
    let as_public_bytes = Uint8Array::new(&as_pub_ab).to_vec();

    let ecdh_derive_alg = Object::new();
    js_obj_set(&ecdh_derive_alg, "name", &"ECDH".into())?;
    js_obj_set(&ecdh_derive_alg, "public", &ua_public_key)?;
    let ecdh_secret_ab: ArrayBuffer = JsFuture::from(
        subtle
            .derive_bits_with_object(&ecdh_derive_alg, &as_priv_key, 256)
            .map_err(|e| js_err("derive ecdh", e))?,
    )
    .await
    .map_err(|e| js_err("derive ecdh await", e))?
    .dyn_into()
    .map_err(|e| js_err("derive ecdh cast", e))?;
    let ecdh_secret = Uint8Array::new(&ecdh_secret_ab).to_vec();

    let mut salt = [0u8; 16];
    fill_random_bytes(&mut salt);

    let mut key_info = Vec::with_capacity(14 + ua_public_bytes.len() + as_public_bytes.len());
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(ua_public_bytes);
    key_info.extend_from_slice(&as_public_bytes);

    let ecdh_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_str(
                "raw",
                &u8_to_js_obj(&ecdh_secret),
                "HKDF",
                false,
                &derive_usages,
            )
            .map_err(|e| js_err("import hkdf ecdh", e))?,
    )
    .await
    .map_err(|e| js_err("import hkdf ecdh await", e))?
    .dyn_into()
    .map_err(|e| js_err("import hkdf ecdh cast", e))?;

    let hkdf_ikm_alg = Object::new();
    js_obj_set(&hkdf_ikm_alg, "name", &"HKDF".into())?;
    js_obj_set(&hkdf_ikm_alg, "hash", &"SHA-256".into())?;
    js_obj_set(&hkdf_ikm_alg, "salt", &Uint8Array::from(auth_secret_bytes))?;
    js_obj_set(&hkdf_ikm_alg, "info", &Uint8Array::from(key_info.as_slice()))?;

    let ikm_ab: ArrayBuffer = JsFuture::from(
        subtle
            .derive_bits_with_object(&hkdf_ikm_alg, &ecdh_key, 256)
            .map_err(|e| js_err("derive ikm", e))?,
    )
    .await
    .map_err(|e| js_err("derive ikm await", e))?
    .dyn_into()
    .map_err(|e| js_err("derive ikm cast", e))?;
    let ikm = Uint8Array::new(&ikm_ab).to_vec();

    let prk_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_str("raw", &u8_to_js_obj(&ikm), "HKDF", false, &derive_usages)
            .map_err(|e| js_err("import hkdf prk", e))?,
    )
    .await
    .map_err(|e| js_err("import hkdf prk await", e))?
    .dyn_into()
    .map_err(|e| js_err("import hkdf prk cast", e))?;

    let salt_u8 = Uint8Array::from(salt.as_slice());

    let hkdf_cek_alg = Object::new();
    js_obj_set(&hkdf_cek_alg, "name", &"HKDF".into())?;
    js_obj_set(&hkdf_cek_alg, "hash", &"SHA-256".into())?;
    js_obj_set(&hkdf_cek_alg, "salt", &salt_u8)?;
    js_obj_set(
        &hkdf_cek_alg,
        "info",
        &Uint8Array::from(&b"Content-Encoding: aes128gcm\0"[..]),
    )?;
    let cek_ab: ArrayBuffer = JsFuture::from(
        subtle
            .derive_bits_with_object(&hkdf_cek_alg, &prk_key, 128)
            .map_err(|e| js_err("derive cek", e))?,
    )
    .await
    .map_err(|e| js_err("derive cek await", e))?
    .dyn_into()
    .map_err(|e| js_err("derive cek cast", e))?;
    let cek_bytes = Uint8Array::new(&cek_ab).to_vec();

    let hkdf_nonce_alg = Object::new();
    js_obj_set(&hkdf_nonce_alg, "name", &"HKDF".into())?;
    js_obj_set(&hkdf_nonce_alg, "hash", &"SHA-256".into())?;
    js_obj_set(&hkdf_nonce_alg, "salt", &salt_u8)?;
    js_obj_set(
        &hkdf_nonce_alg,
        "info",
        &Uint8Array::from(&b"Content-Encoding: nonce\0"[..]),
    )?;
    let nonce_ab: ArrayBuffer = JsFuture::from(
        subtle
            .derive_bits_with_object(&hkdf_nonce_alg, &prk_key, 96)
            .map_err(|e| js_err("derive nonce", e))?,
    )
    .await
    .map_err(|e| js_err("derive nonce await", e))?
    .dyn_into()
    .map_err(|e| js_err("derive nonce cast", e))?;
    let nonce_bytes = Uint8Array::new(&nonce_ab).to_vec();

    let encrypt_usages = Array::of1(&"encrypt".into());
    let cek_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_str(
                "raw",
                &u8_to_js_obj(&cek_bytes),
                "AES-GCM",
                false,
                &encrypt_usages,
            )
            .map_err(|e| js_err("import aes-gcm", e))?,
    )
    .await
    .map_err(|e| js_err("import aes-gcm await", e))?
    .dyn_into()
    .map_err(|e| js_err("import aes-gcm cast", e))?;

    let aes_alg = Object::new();
    js_obj_set(&aes_alg, "name", &"AES-GCM".into())?;
    js_obj_set(&aes_alg, "iv", &Uint8Array::from(nonce_bytes.as_slice()))?;
    js_obj_set(&aes_alg, "tagLength", &JsValue::from_f64(128.0))?;

    let mut padded_record = Vec::with_capacity(plaintext.len() + 1);
    padded_record.extend_from_slice(plaintext);
    padded_record.push(0x02);

    let cipher_ab: ArrayBuffer = JsFuture::from(
        subtle
            .encrypt_with_object_and_u8_array(&aes_alg, &cek_key, &padded_record)
            .map_err(|e| js_err("aes-gcm encrypt", e))?,
    )
    .await
    .map_err(|e| js_err("aes-gcm encrypt await", e))?
    .dyn_into()
    .map_err(|e| js_err("aes-gcm encrypt cast", e))?;
    let ciphertext = Uint8Array::new(&cipher_ab).to_vec();

    let mut out = Vec::with_capacity(16 + 4 + 1 + as_public_bytes.len() + ciphertext.len());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&4096u32.to_be_bytes());
    out.push(as_public_bytes.len() as u8);
    out.extend_from_slice(&as_public_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub async fn verify_rs256_jwk_signature(
    jwk: &serde_json::Value,
    signed_bytes: &[u8],
    sig_bytes: &[u8],
) -> Result<bool, String> {
    let subtle = subtle_crypto()?;
    let jwk_str = serde_json::to_string(jwk).map_err(|e| e.to_string())?;
    let jwk_val = js_sys::JSON::parse(&jwk_str).map_err(|e| js_err("JSON.parse jwk", e))?;
    let jwk_obj: Object = jwk_val
        .dyn_into()
        .map_err(|e| js_err("jwk not object", e))?;

    let import_alg = Object::new();
    js_obj_set(&import_alg, "name", &"RSASSA-PKCS1-v1_5".into())?;
    js_obj_set(&import_alg, "hash", &"SHA-256".into())?;
    let usages = Array::of1(&"verify".into());

    let crypto_key: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_object("jwk", &jwk_obj, &import_alg, false, &usages)
            .map_err(|e| js_err("import rsa jwk", e))?,
    )
    .await
    .map_err(|e| js_err("import rsa jwk await", e))?
    .dyn_into()
    .map_err(|e| js_err("import rsa jwk cast", e))?;

    let res = JsFuture::from(
        subtle
            .verify_with_str_and_u8_array_and_u8_array(
                "RSASSA-PKCS1-v1_5",
                &crypto_key,
                sig_bytes,
                signed_bytes,
            )
            .map_err(|e| js_err("verify rsa", e))?,
    )
    .await
    .map_err(|e| js_err("verify rsa await", e))?;

    Ok(res.as_bool().unwrap_or(false))
}

pub async fn run_workers_ai_json(
    env: &worker::Env,
    model: &str,
    input: &serde_json::Value,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
    let ai_val = Reflect::get(env.as_ref(), &"AI".into())
        .map_err(|e| js_err("AI binding lookup", e))?;
    if ai_val.is_undefined() || ai_val.is_null() {
        return Err("Workers AI binding chưa khả dụng ở môi trường hiện tại".to_string());
    }
    let run_prop = Reflect::get(&ai_val, &"run".into())
        .map_err(|e| js_err("AI.run lookup", e))?;
    let run_fn: js_sys::Function = run_prop
        .dyn_into()
        .map_err(|_| "AI.run is not a function".to_string())?;

    let input_str = serde_json::to_string(input).map_err(|e| e.to_string())?;
    let input_js = js_sys::JSON::parse(&input_str).map_err(|e| js_err("JSON.parse ai input", e))?;
    let args = Array::of2(&JsValue::from_str(model), &input_js);

    let promise_val = run_fn
        .apply(&ai_val, &args)
        .map_err(|e| js_err("AI.run call", e))?;
    let promise: js_sys::Promise = promise_val
        .dyn_into()
        .map_err(|_| "AI.run did not return a Promise".to_string())?;

    let ai_fut = pin!(JsFuture::from(promise));
    let delay_fut = pin!(worker::Delay::from(Duration::from_millis(timeout_ms)));
    let out_js = match select(ai_fut, delay_fut).await {
        Either::Left((res, _)) => res.map_err(|e| js_err("Workers AI", e))?,
        Either::Right((_, _)) => return Err(format!("Workers AI timeout after {timeout_ms}ms")),
    };

    if let Some(s) = out_js.as_string() {
        return Ok(serde_json::Value::String(s));
    }
    let json_str = js_sys::JSON::stringify(&out_js)
        .map_err(|e| js_err("JSON.stringify ai output", e))?
        .as_string()
        .unwrap_or_else(|| "null".to_string());
    serde_json::from_str::<serde_json::Value>(&json_str).map_err(|e| e.to_string())
}

pub async fn pbkdf2_sha256_webcrypto(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
) -> Result<[u8; 32], String> {
    let subtle = subtle_crypto()?;
    let import_alg = Object::new();
    js_obj_set(&import_alg, "name", &"PBKDF2".into())?;
    let usages = Array::of1(&"deriveBits".into());
    let key_material: web_sys::CryptoKey = JsFuture::from(
        subtle
            .import_key_with_object("raw", &u8_to_js_obj(password), &import_alg, false, &usages)
            .map_err(|e| js_err("importKey pbkdf2", e))?,
    )
    .await
    .map_err(|e| js_err("importKey pbkdf2 await", e))?
    .dyn_into()
    .map_err(|e| js_err("importKey pbkdf2 cast", e))?;

    let derive_alg = Object::new();
    js_obj_set(&derive_alg, "name", &"PBKDF2".into())?;
    js_obj_set(&derive_alg, "hash", &"SHA-256".into())?;
    js_obj_set(&derive_alg, "salt", &Uint8Array::from(salt).into())?;
    js_obj_set(&derive_alg, "iterations", &JsValue::from_f64(f64::from(iterations)))?;

    let bits_ab: ArrayBuffer = JsFuture::from(
        subtle
            .derive_bits_with_object(&derive_alg, &key_material, 256)
            .map_err(|e| js_err("deriveBits pbkdf2", e))?,
    )
    .await
    .map_err(|e| js_err("deriveBits pbkdf2 await", e))?
    .dyn_into()
    .map_err(|e| js_err("deriveBits pbkdf2 cast", e))?;

    let vec = Uint8Array::new(&bits_ab).to_vec();
    let arr: [u8; 32] = vec
        .try_into()
        .map_err(|_| "PBKDF2 derived buffer length mismatch".to_string())?;
    Ok(arr)
}

pub async fn verify_admin_password_input_fast(
    supplied: &str,
    secrets: &pay_core::db::RuntimeSecrets,
) -> bool {
    if supplied.is_empty() {
        return false;
    }
    if secrets.password_source == pay_core::types::AdminPasswordSource::Custom {
        if let Some(stored) = secrets.admin_password_hash.as_deref() {
            if let Some((iterations, salt, expected_hex)) =
                pay_core::crypto::parse_pbkdf2_stored_hash(stored)
            {
                if let Ok(derived) =
                    pbkdf2_sha256_webcrypto(supplied.as_bytes(), &salt, iterations).await
                {
                    let computed_hex = hex::encode(derived);
                    return pay_core::crypto::timing_safe_equal_str(&computed_hex, &expected_hex);
                }
            }
            return pay_core::crypto::verify_password_pbkdf2(supplied, stored);
        }
    }
    pay_core::db::verify_admin_password_input(supplied, secrets)
}

pub async fn hash_password_pbkdf2_webcrypto(
    password: &str,
    iterations: u32,
) -> Result<String, String> {
    if password.is_empty() {
        return Err("Password must not be empty".to_string());
    }
    if !(pay_core::crypto::PBKDF2_MIN_ITERATIONS..=pay_core::crypto::PBKDF2_MAX_ITERATIONS)
        .contains(&iterations)
    {
        return Err(format!(
            "PBKDF2 iterations must be between {} and {}",
            pay_core::crypto::PBKDF2_MIN_ITERATIONS,
            pay_core::crypto::PBKDF2_MAX_ITERATIONS
        ));
    }
    let mut salt = [0u8; 16];
    fill_random_bytes(&mut salt);
    if let Ok(derived) = pbkdf2_sha256_webcrypto(password.as_bytes(), &salt, iterations).await {
        return Ok(format!(
            "pbkdf2${iterations}${}${}",
            hex::encode(salt),
            hex::encode(derived)
        ));
    }
    pay_core::crypto::hash_password_pbkdf2(password, iterations, &mut fill_random_bytes)
}
