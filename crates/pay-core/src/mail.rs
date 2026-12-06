use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const STORED_MAIL_PAYLOAD_LIMIT: usize = 15_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredMail {
    pub from: String,
    pub to: String,
    pub subject: String,
    pub text: String,
    pub text_truncated: bool,
    pub message_id: Option<String>,
    pub confirmation_code: Option<String>,
    pub confirmation_link: Option<String>,
    pub requested_by: Option<String>,
}

pub struct BuildStoredMailInput<'a> {
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub subject: Option<&'a str>,
    pub text: Option<&'a str>,
    pub message_id: Option<&'a str>,
    pub extra: Option<&'a Map<String, Value>>,
}

fn truncate_str_chars(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub fn build_stored_mail_payload(input: BuildStoredMailInput<'_>) -> String {
    let full_text = input.text.unwrap_or("").replace('\0', "");
    let mut text: &str = &full_text;

    let pack = |body: &str, is_truncated: bool| -> String {
        let mut obj = Map::new();
        obj.insert("kind".to_string(), Value::String("email".to_string()));
        obj.insert(
            "from".to_string(),
            Value::String(input.from.unwrap_or("").to_string()),
        );
        obj.insert(
            "to".to_string(),
            Value::String(input.to.unwrap_or("").to_string()),
        );
        obj.insert(
            "subject".to_string(),
            Value::String(input.subject.unwrap_or("").to_string()),
        );
        obj.insert("text".to_string(), Value::String(body.to_string()));
        obj.insert("text_truncated".to_string(), Value::Bool(is_truncated));
        obj.insert(
            "message_id".to_string(),
            match input.message_id {
                Some(m) if !m.is_empty() => Value::String(m.to_string()),
                _ => Value::Null,
            },
        );
        if let Some(extra) = input.extra {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        Value::Object(obj).to_string()
    };

    let mut payload = pack(text, false);
    let mut guard = 0;
    while payload.len() > STORED_MAIL_PAYLOAD_LIMIT && !text.is_empty() && guard < 8 {
        let ratio = (STORED_MAIL_PAYLOAD_LIMIT as f64 / payload.len() as f64 * 0.9).min(0.75);
        let mut next_len = ((text.len() as f64) * ratio).floor() as usize;
        if next_len >= text.len() {
            next_len = text.len().saturating_sub(1);
        }
        text = truncate_str_chars(text, next_len);
        payload = pack(text, true);
        guard += 1;
    }
    if payload.len() > STORED_MAIL_PAYLOAD_LIMIT {
        payload = pack("", true);
    }
    payload
}

fn as_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

pub fn parse_stored_mail(payload_json: Option<&str>) -> Option<StoredMail> {
    let raw_str = payload_json?.trim();
    if raw_str.is_empty() {
        return None;
    }
    let parsed: Value = serde_json::from_str(raw_str).ok()?;
    let obj = parsed.as_object()?;
    let from = as_str(obj.get("from"));
    let to = as_str(obj.get("to"));
    let subject = as_str(obj.get("subject"));
    let text = {
        let t = as_str(obj.get("text"));
        if !t.is_empty() {
            t
        } else {
            as_str(obj.get("body"))
        }
    };
    let kind = as_str(obj.get("kind"));
    let looks_like_mail = kind == "email"
        || from.contains('@')
        || to.contains('@')
        || (!text.is_empty() && (!subject.is_empty() || !from.is_empty()));
    if !looks_like_mail {
        return None;
    }

    let message_id = {
        let m1 = as_str(obj.get("message_id"));
        if !m1.is_empty() {
            Some(m1)
        } else {
            let m2 = as_str(obj.get("messageId"));
            if !m2.is_empty() {
                Some(m2)
            } else {
                None
            }
        }
    };
    let confirmation_code = {
        let c1 = as_str(obj.get("confirmationCode"));
        if !c1.is_empty() {
            Some(c1)
        } else {
            let c2 = as_str(obj.get("confirmation_code"));
            if !c2.is_empty() {
                Some(c2)
            } else {
                None
            }
        }
    };
    let confirmation_link = {
        let l1 = as_str(obj.get("confirmationLink"));
        if !l1.is_empty() {
            Some(l1)
        } else {
            let l2 = as_str(obj.get("confirmation_link"));
            if !l2.is_empty() {
                Some(l2)
            } else {
                None
            }
        }
    };
    let requested_by = {
        let r1 = as_str(obj.get("requestedBy"));
        if !r1.is_empty() {
            Some(r1)
        } else {
            let r2 = as_str(obj.get("requested_by"));
            if !r2.is_empty() {
                Some(r2)
            } else {
                None
            }
        }
    };

    Some(StoredMail {
        from,
        to,
        subject,
        text,
        text_truncated: obj.get("text_truncated").and_then(|v| v.as_bool()) == Some(true),
        message_id,
        confirmation_code,
        confirmation_link,
        requested_by,
    })
}
