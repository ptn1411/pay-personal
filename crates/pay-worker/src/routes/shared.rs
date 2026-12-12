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
    let (code, data): (u16, Value) = serde_json::from_str(&output).ok()?;
    Some((StatusCode::from_u16(code).ok()?, data))
}
