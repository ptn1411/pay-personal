use pay_core::db::RuntimeEnvConfig;
use pay_core::types::EdgeCapabilities;
use std::sync::{Arc, OnceLock};
use worker::{D1Database, Env, Fetcher};

#[derive(Clone)]
pub struct AppEnv {
    pub raw: Env,
    pub ctx: Option<Arc<worker::Context>>,
    cfg_cache: Arc<OnceLock<RuntimeEnvConfig>>,
}

impl AppEnv {
    pub fn new(raw: Env) -> Self {
        Self {
            raw,
            ctx: None,
            cfg_cache: Arc::new(OnceLock::new()),
        }
    }

    pub fn d1(&self) -> Result<D1Database, worker::Error> {
        self.raw.d1("DB")
    }

    pub fn assets(&self) -> Option<Fetcher> {
        self.raw.assets("ASSETS").ok()
    }

    pub fn ai_bound(&self) -> bool {
        js_sys::Reflect::get(self.raw.as_ref(), &"AI".into())
            .is_ok_and(|v| !v.is_undefined() && !v.is_null())
    }

    pub fn realtime_bound(&self) -> bool {
        js_sys::Reflect::get(self.raw.as_ref(), &"REALTIME_HUB".into())
            .is_ok_and(|v| !v.is_undefined() && !v.is_null())
    }

    pub fn str_opt(&self, key: &str) -> Option<String> {
        let val = js_sys::Reflect::get(self.raw.as_ref(), &key.into()).ok()?;
        let s = val.as_string()?;
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    pub fn app_title(&self) -> String {
        self.str_opt("APP_TITLE")
            .unwrap_or_else(|| "Pay Personal".to_string())
    }

    pub fn allow_local_webhooks(&self) -> bool {
        self.str_opt("ALLOW_LOCAL_WEBHOOKS")
            .is_some_and(|v| v == "true")
    }

    pub fn named_staff_enabled(&self) -> bool {
        self.str_opt("STAFF_ACCOUNTS_ENABLED").as_deref() == Some("true")
    }

    pub fn bank_ingress_config(&self) -> RuntimeEnvConfig {
        let mut config = self.runtime_env_config();
        config.staff_ingress = self.named_staff_enabled();
        config
    }

    pub fn runtime_env_config(&self) -> RuntimeEnvConfig {
        self.cfg_cache
            .get_or_init(|| RuntimeEnvConfig {
                ingest_origin: None,
                staff_ingress: false,
                admin_password: self.str_opt("ADMIN_PASSWORD").unwrap_or_default(),
                session_secret: self.str_opt("SESSION_SECRET").unwrap_or_default(),
                ingest_secret: self.str_opt("INGEST_SECRET").unwrap_or_default(),
                allow_local_webhooks: self.allow_local_webhooks(),
                google_client_id: self.str_opt("GOOGLE_CLIENT_ID").unwrap_or_default(),
                admin_allowed_emails: self.str_opt("ADMIN_ALLOWED_EMAILS").unwrap_or_default(),
            })
            .clone()
    }

    pub fn edge_capabilities(&self) -> EdgeCapabilities {
        EdgeCapabilities {
            ai_bound: self.ai_bound(),
            realtime_bound: self.realtime_bound(),
            turnstile_configured: self.str_opt("TURNSTILE_SITE_KEY").is_some()
                && self.str_opt("TURNSTILE_SECRET_KEY").is_some(),
            access_configured: self.str_opt("CF_ACCESS_TEAM_DOMAIN").is_some()
                && self.str_opt("CF_ACCESS_AUD").is_some(),
            google_tts_configured: self.str_opt("GOOGLE_TTS_API_KEY").is_some(),
            smart_placement: true,
        }
    }
}
