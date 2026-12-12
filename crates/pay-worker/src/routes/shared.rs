use http::StatusCode;
use js_sys::{futures::JsFuture, Function, Promise, Reflect};
use serde_json::Value;
use wasm_bindgen::JsCast;

/// Call a request-scoped module supplied by rust-entry.js, after routing in Axum.
pub(super) async fn invoke(
    env: &worker::Env,
    binding: &str,
    input: &Value,
) -> Option<(StatusCode, Value)> {
    invoke_json(env, binding, input).await
}

// RawValue preserves the field order used to hash a backup on the JS side.
pub(super) async fn invoke_json<T: serde::de::DeserializeOwned>(
    env: &worker::Env,
    binding: &str,
    input: &Value,
) -> Option<(StatusCode, T)> {
    let callback = Reflect::get(env.as_ref(), &binding.into())
        .ok()?
        .dyn_into::<Function>()
        .ok()?;
    let promise = callback
        .call1(&wasm_bindgen::JsValue::NULL, &input.to_string().into())
        .ok()?
        .dyn_into::<Promise>()
        .ok()?;
    let output = JsFuture::from(promise).await.ok()?.as_string()?;
    let (code, data): (u16, T) = serde_json::from_str(&output).ok()?;
    Some((StatusCode::from_u16(code).ok()?, data))
}
