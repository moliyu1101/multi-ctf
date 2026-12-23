//! Dynamic LLM planner & scheduler settings persisted in SQLite (`hive_settings`).
//!
//! Supports multiple providers and both wire formats:
//! - `openai`: OpenAI-compatible `/chat/completions` (DeepSeek, OpenAI, OpenRouter, Ollama, custom)
//! - `anthropic`: Anthropic-compatible `/messages` (Claude official & compatible relays)
//!
//! API keys are kept server-side and always masked in `public_view()`. Leaving `api_key`
//! blank on save preserves the previously stored key unless `clear_api_key: true` is sent.

use super::*;
use crate::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

pub const PLANNER_KEY: &str = "planner";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlannerConfig {
    pub enabled: bool,
    pub provider: String,
    pub api_format: String,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    pub temperature: f64,
    pub timeout_secs: u64,
    pub auto_orchestrate_on_publish: bool,
    pub auto_replan_on_breakthrough: bool,
    pub offline_secs: f64,
}

impl Default for PlannerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "deepseek".to_owned(),
            api_format: "openai".to_owned(),
            base_url: "https://api.deepseek.com/v1".to_owned(),
            model: "deepseek-chat".to_owned(),
            api_key: String::new(),
            temperature: 0.2,
            timeout_secs: 60,
            auto_orchestrate_on_publish: true,
            auto_replan_on_breakthrough: true,
            offline_secs: offline_secs(),
        }
    }
}

pub fn presets() -> Value {
    json!([
        {
            "id": "deepseek",
            "label": "DeepSeek",
            "api_format": "openai",
            "base_url": "https://api.deepseek.com/v1",
            "models": ["deepseek-chat", "deepseek-reasoner"]
        },
        {
            "id": "openai",
            "label": "OpenAI",
            "api_format": "openai",
            "base_url": "https://api.openai.com/v1",
            "models": ["gpt-4.1", "gpt-4.1-mini", "o3-mini"]
        },
        {
            "id": "anthropic",
            "label": "Anthropic",
            "api_format": "anthropic",
            "base_url": "https://api.anthropic.com/v1",
            "models": ["claude-sonnet-4-20250514", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"]
        },
        {
            "id": "openrouter",
            "label": "OpenRouter",
            "api_format": "openai",
            "base_url": "https://openrouter.ai/api/v1",
            "models": ["deepseek/deepseek-r1", "anthropic/claude-sonnet-4", "openai/gpt-4.1"]
        },
        {
            "id": "ollama",
            "label": "Ollama (本地)",
            "api_format": "openai",
            "base_url": "http://127.0.0.1:11434/v1",
            "models": ["qwen2.5-coder:32b", "deepseek-r1:14b"]
        },
        {
            "id": "custom",
            "label": "自定义兼容",
            "api_format": "openai",
            "base_url": "",
            "models": []
        }
    ])
}

pub fn mask_secret(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        return "****".to_owned();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{head}***{tail}")
}

/// Load persisted settings from SQLite, returning defaults when unset.
pub fn load_planner(state: &AppState) -> Option<PlannerConfig> {
    let doc = state.store.get(COLL_SETTINGS, PLANNER_KEY).ok().flatten()?;
    serde_json::from_value::<PlannerConfig>(doc).ok()
}

/// Effective planner config: SQLite settings first, then env fallback (`MUTEKI_HIVE_PLANNER_*`).
/// Returns `(config, source)` where source is `"store"`, `"env"`, or `"default"`.
pub fn effective_planner(state: &AppState) -> (PlannerConfig, &'static str) {
    if let Some(cfg) = load_planner(state) {
        return (cfg, "store");
    }
    let env_url = std::env::var("MUTEKI_HIVE_PLANNER_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let env_model = std::env::var("MUTEKI_HIVE_PLANNER_MODEL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let env_key = std::env::var("MUTEKI_HIVE_PLANNER_KEY")
        .ok()
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    if let (Some(base_url), Some(model)) = (env_url, env_model) {
        let cfg = PlannerConfig {
            enabled: true,
            provider: "env".to_owned(),
            api_format: "openai".to_owned(),
            base_url,
            model,
            api_key: env_key,
            ..PlannerConfig::default()
        };
        return (cfg, "env");
    }
    (PlannerConfig::default(), "default")
}

/// Whether LLM dynamic orchestration is currently configured and enabled.
pub fn is_planner_ready(cfg: &PlannerConfig) -> bool {
    cfg.enabled && !cfg.base_url.trim().is_empty() && !cfg.model.trim().is_empty()
}

/// Masked public view safe to return to the console UI (never leaks plaintext `api_key`).
pub fn public_view(state: &AppState) -> Value {
    let (cfg, source) = effective_planner(state);
    json!({
        "ok": true,
        "source": source,
        "ready": is_planner_ready(&cfg),
        "settings": {
            "enabled": cfg.enabled,
            "provider": cfg.provider,
            "api_format": cfg.api_format,
            "base_url": cfg.base_url,
            "model": cfg.model,
            "has_api_key": !cfg.api_key.trim().is_empty(),
            "api_key_masked": mask_secret(&cfg.api_key),
            "temperature": cfg.temperature,
            "timeout_secs": cfg.timeout_secs,
            "auto_orchestrate_on_publish": cfg.auto_orchestrate_on_publish,
            "auto_replan_on_breakthrough": cfg.auto_replan_on_breakthrough,
            "offline_secs": cfg.offline_secs,
        },
        "presets": presets(),
    })
}

fn apply_patch(mut cfg: PlannerConfig, body: &Value) -> Result<PlannerConfig, HiveError> {
    if let Some(enabled) = ops::arg_bool(body, "enabled") {
        cfg.enabled = enabled;
    }
    if let Some(provider) = ops::arg_str(body, "provider") {
        cfg.provider = provider.to_ascii_lowercase();
    }
    if let Some(fmt) = ops::arg_str(body, "api_format") {
        let lower = fmt.to_ascii_lowercase();
        if !matches!(lower.as_str(), "openai" | "anthropic") {
            return Err(HiveError::bad(
                "hive.settings_invalid",
                "api_format must be 'openai' or 'anthropic'",
            ));
        }
        cfg.api_format = lower;
    }
    if let Some(base_url) = body.get("base_url").and_then(Value::as_str) {
        let trimmed = base_url.trim().trim_end_matches('/').to_owned();
        if !trimmed.is_empty()
            && !(trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        {
            return Err(HiveError::bad(
                "hive.settings_invalid",
                "base_url must start with http:// or https://",
            ));
        }
        cfg.base_url = trimmed;
    }
    if let Some(model) = body.get("model").and_then(Value::as_str) {
        cfg.model = model.trim().to_owned();
    }
    if ops::arg_bool(body, "clear_api_key").unwrap_or(false) {
        cfg.api_key.clear();
    } else if let Some(key) = body.get("api_key").and_then(Value::as_str) {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            cfg.api_key = trimmed.to_owned();
        }
    }
    if let Some(temp) = ops::arg_f64(body, "temperature") {
        cfg.temperature = temp.clamp(0.0, 2.0);
    }
    if let Some(timeout) = ops::arg_f64(body, "timeout_secs") {
        cfg.timeout_secs = (timeout as u64).clamp(10, 300);
    }
    if let Some(b) = ops::arg_bool(body, "auto_orchestrate_on_publish") {
        cfg.auto_orchestrate_on_publish = b;
    }
    if let Some(b) = ops::arg_bool(body, "auto_replan_on_breakthrough") {
        cfg.auto_replan_on_breakthrough = b;
    }
    if let Some(off) = ops::arg_f64(body, "offline_secs") {
        cfg.offline_secs = off.clamp(15.0, 3600.0);
    }
    Ok(cfg)
}

pub fn save_planner(
    state: &Arc<AppState>,
    auth: &HiveAuth,
    body: &Value,
) -> Result<Value, HiveError> {
    auth.require("admin")?;
    let (current, _) = effective_planner(state);
    let next = apply_patch(current, body)?;
    let val = serde_json::to_value(&next).map_err(|e| HiveError::internal(e.to_string()))?;
    state
        .store
        .put(COLL_SETTINGS, PLANNER_KEY, &val)
        .map_err(|e| HiveError::internal(e.to_string()))?;
    Ok(public_view(state))
}

fn openai_endpoint(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_owned()
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    }
}

fn anthropic_endpoint(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/messages") {
        base.to_owned()
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    }
}

/// Strip `<think>...</think>` blocks and markdown fences, then extract a JSON array.
pub fn extract_json_array(raw: &str) -> Option<Vec<Value>> {
    let mut text = raw.to_owned();
    // Strip reasoning model <think>...</think> blocks.
    while let Some(start) = text.find("<think>") {
        if let Some(end) = text[start..].find("</think>") {
            text.replace_range(start..start + end + "</think>".len(), "");
        } else {
            text.truncate(start);
            break;
        }
    }
    let trimmed = text
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
        return Some(arr);
    }
    // Fallback: locate the outermost `[` ... `]` span.
    let first = trimmed.find('[')?;
    let last = trimmed.rfind(']')?;
    if last <= first {
        return None;
    }
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&trimmed[first..=last]) {
        return Some(arr);
    }
    None
}

/// Call the configured LLM planner (supports OpenAI-compatible and Anthropic Messages APIs).
pub async fn call_llm(
    cfg: &PlannerConfig,
    system: &str,
    user: &str,
) -> Result<String, String> {
    if cfg.base_url.trim().is_empty() {
        return Err("planner base_url is empty".to_owned());
    }
    if cfg.model.trim().is_empty() {
        return Err("planner model is empty".to_owned());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(cfg.timeout_secs.clamp(10, 300)))
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;

    if cfg.api_format == "anthropic" {
        let endpoint = anthropic_endpoint(&cfg.base_url);
        let mut req = client
            .post(&endpoint)
            .header("anthropic-version", "2023-06-01")
            .json(&json!({
                "model": cfg.model,
                "max_tokens": 2048,
                "temperature": cfg.temperature,
                "system": system,
                "messages": [{"role": "user", "content": user}],
            }));
        if !cfg.api_key.trim().is_empty() {
            req = req.header("x-api-key", cfg.api_key.trim());
        }
        let resp = req.send().await.map_err(|e| format!("request failed: {e}"))?;
        let status = resp.status();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("invalid JSON from {endpoint}: {e}"))?;
        if !status.is_success() {
            let msg = body["error"]["message"]
                .as_str()
                .unwrap_or("upstream error");
            return Err(format!("HTTP {status}: {msg}"));
        }
        let text = body["content"]
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|item| item["type"] == "text")
                    .and_then(|item| item["text"].as_str())
            })
            .ok_or_else(|| "anthropic response missing content[].text".to_owned())?;
        return Ok(text.to_owned());
    }

    // OpenAI-compatible `/chat/completions`
    let endpoint = openai_endpoint(&cfg.base_url);
    let mut payload = json!({
        "model": cfg.model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
    });
    // o-series / reasoner models may reject custom temperature on some providers.
    let lower_model = cfg.model.to_ascii_lowercase();
    if !lower_model.starts_with("o1")
        && !lower_model.starts_with("o3")
        && !lower_model.contains("reasoner")
    {
        payload["temperature"] = json!(cfg.temperature);
    }
    let mut req = client.post(&endpoint).json(&payload);
    if !cfg.api_key.trim().is_empty() {
        req = req.bearer_auth(cfg.api_key.trim());
    }
    let resp = req.send().await.map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("invalid JSON from {endpoint}: {e}"))?;
    if !status.is_success() {
        let msg = body["error"]["message"]
            .as_str()
            .or_else(|| body["message"].as_str())
            .unwrap_or("upstream error");
        return Err(format!("HTTP {status}: {msg}"));
    }
    let text = body["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| "response missing choices[0].message.content".to_owned())?;
    Ok(text.to_owned())
}

/// Live connectivity & latency test using saved config or unsaved form overrides.
pub async fn test_planner(
    state: Arc<AppState>,
    auth: HiveAuth,
    body: Value,
) -> Result<Value, HiveError> {
    auth.require("admin")?;
    let (current, _) = effective_planner(&state);
    let mut cfg = apply_patch(current, &body)?;
    cfg.timeout_secs = cfg.timeout_secs.min(30);
    let start = Instant::now();
    match call_llm(
        &cfg,
        "Reply with the single word OK.",
        "ping",
    )
    .await
    {
        Ok(reply) => {
            let preview: String = reply.trim().chars().take(120).collect();
            Ok(json!({
                "ok": true,
                "latency_ms": start.elapsed().as_millis() as u64,
                "provider": cfg.provider,
                "api_format": cfg.api_format,
                "model": cfg.model,
                "reply_preview": preview,
            }))
        }
        Err(err) => Ok(json!({
            "ok": false,
            "latency_ms": start.elapsed().as_millis() as u64,
            "provider": cfg.provider,
            "api_format": cfg.api_format,
            "model": cfg.model,
            "error": err,
        })),
    }
}
