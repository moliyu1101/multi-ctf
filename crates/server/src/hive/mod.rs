//! Muteki Hive: the multi-agent collaborative solving layer on top of Runs.
//!
//! v2.0 (elastic auto-orchestration + manual-first MCP + hardened VPS deployment):
//! - `tokens`: personal Bearer tokens (admin / member) stored hashed in the KV store.
//! - `orchestrator`: category playbooks + keyword DAG decomposition, optional LLM planner,
//!   capability-aware scoring dispatcher, breakthrough follow-up derivation, and the
//!   background offline-detection / lease-reclamation watchdog.
//! - `ops`: challenge publishing (one challenge -> one active Run), session-scoped attached
//!   workers, two-stage flag verification (`candidate` -> `confirmed`/`rejected`), dynamic
//!   target/hint updates, binary attachments, safe artifact uploads (LFI-hardened),
//!   piggybacked `whats_new` incremental sync, and direct SharedGraph writes.
//! - `gateway`: REST + SSE + attachment + `muteki-blackboard-v2` ingress bridge under
//!   `/api/hive/v1/...` (own Bearer auth, bypasses the Web session gate).
//! - `mcp`: MCP Streamable HTTP endpoint at `/mcp` (22 tools, `Mcp-Session-Id` binding).
//! - `console`: tactical control dashboard at `/hive` (no build step, zero external assets).

pub mod cli;
pub mod console;
pub mod gateway;
pub mod mcp;
pub mod ops;
pub mod orchestrator;
pub mod settings;
pub mod tokens;

#[cfg(test)]
mod tests;

use crate::AppState;
use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const PROTOCOL: &str = "muteki-hive-v2";

/// KV collections (all stored in the existing SQLite `documents` table).
pub const COLL_CHALLENGES: &str = "hive_challenges";
pub const COLL_RUN_INDEX: &str = "hive_runs";
pub const COLL_PARTICIPANTS: &str = "hive_participants";
pub const COLL_LEASES: &str = "hive_intent_leases";
pub const COLL_ARTIFACTS: &str = "hive_artifacts";
pub const COLL_ATTACHMENTS: &str = "hive_attachments";
pub const COLL_SESSIONS: &str = "hive_sessions";
pub const COLL_INTENT_META: &str = "hive_intent_meta";
pub const COLL_SETTINGS: &str = "hive_settings";
pub const COLL_TOKENS: &str = "hive_tokens";
pub const COLL_INGRESS_RECEIPTS: &str = "hive_ingress_receipts";
pub const COLL_DIRECTIVES: &str = "hive_directives";
pub const COLL_AUTOPILOT_NODES: &str = "hive_autopilot_nodes";

/// Default seconds without a tool call before a worker is marked offline and its leases reclaimed.
pub const DEFAULT_OFFLINE_SECS: f64 = 300.0;
/// Seconds without a heartbeat before an auto-pilot node is considered offline.
pub const AUTOPILOT_NODE_TTL_SECS: f64 = 90.0;
/// An attached worker that has not called any Hive tool for this long is considered offline.
pub const PARTICIPANT_TTL_SECS: f64 = 600.0;
/// Default intent lease TTL; renew by calling `hive_claim_intent` again.
pub const LEASE_TTL_SECS: f64 = 900.0;
/// Session binding TTL for `Mcp-Session-Id` records.
pub const SESSION_TTL_SECS: f64 = 86_400.0;
/// Watchdog tick cadence.
pub const WATCHDOG_INTERVAL_SECS: u64 = 15;
/// Maximum concurrently online attached workers on one Run.
pub const MAX_PARTICIPANTS_PER_RUN: usize = 12;
const RECENT_EVENTS_CAP: usize = 2048;

pub fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Configurable offline timeout (defaults to `DEFAULT_OFFLINE_SECS`, min 15s).
pub fn offline_secs() -> f64 {
    std::env::var("MUTEKI_HIVE_OFFLINE_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 15.0)
        .unwrap_or(DEFAULT_OFFLINE_SECS)
}

/// Live offline timeout honoring hot-updated SQLite planner settings.
pub fn offline_secs_for(state: &AppState) -> f64 {
    settings::load_planner(state)
        .map(|cfg| cfg.offline_secs.clamp(15.0, 3600.0))
        .unwrap_or_else(offline_secs)
}

/// Process-local Hive runtime: SSE event fan-out, lease critical section, and watchdog guard.
pub struct Hive {
    events: tokio::sync::broadcast::Sender<Value>,
    recent: Mutex<VecDeque<Value>>,
    next_event_id: AtomicU64,
    lease_lock: Mutex<()>,
    watchdog_started: AtomicBool,
}

impl Default for Hive {
    fn default() -> Self {
        let (events, _) = tokio::sync::broadcast::channel(2048);
        Self {
            events,
            recent: Mutex::new(VecDeque::new()),
            next_event_id: AtomicU64::new(0),
            lease_lock: Mutex::new(()),
            watchdog_started: AtomicBool::new(false),
        }
    }
}

impl Hive {
    /// Publish one run-scoped Hive event. Returns the stored envelope `{id, run_id, kind, ts, data}`.
    pub fn publish(&self, run_id: &str, kind: &str, data: Value) -> Value {
        let id = self.next_event_id.fetch_add(1, Ordering::SeqCst) + 1;
        let event = json!({
            "id": id,
            "run_id": run_id,
            "kind": kind,
            "ts": now_secs(),
            "data": data,
        });
        if let Ok(mut recent) = self.recent.lock() {
            if recent.len() >= RECENT_EVENTS_CAP {
                recent.pop_front();
            }
            recent.push_back(event.clone());
        }
        let _ = self.events.send(event.clone());
        event
    }

    /// Current highest in-memory event id (for initializing a new worker's cursor).
    pub fn latest_event_id(&self) -> u64 {
        self.next_event_id.load(Ordering::SeqCst)
    }

    /// Events strictly after `after_id` for one Run, oldest first.
    pub fn replay(&self, run_id: &str, after_id: u64) -> Vec<Value> {
        let Ok(recent) = self.recent.lock() else {
            return Vec::new();
        };
        recent
            .iter()
            .filter(|event| {
                event["run_id"].as_str() == Some(run_id)
                    && event["id"].as_u64().is_some_and(|id| id > after_id)
            })
            .cloned()
            .collect()
    }

    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    pub fn lock_leases(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lease_lock
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

/// Start the background watchdog that marks silent workers offline and reclaims their leases.
/// Safe to call multiple times; only the first call spawns the task.
pub fn spawn_watchdog(state: Arc<AppState>, handle: tokio::runtime::Handle) {
    if state.hive.watchdog_started.swap(true, Ordering::SeqCst) {
        return;
    }
    handle.spawn(async move {
        let mut ticker =
            tokio::time::interval(std::time::Duration::from_secs(WATCHDOG_INTERVAL_SECS));
        // Skip the immediate initial tick so server startup stays snappy.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let st = state.clone();
            let _ = tokio::task::spawn_blocking(move || {
                orchestrator::watchdog_tick(&st);
            })
            .await;
        }
    });
}

/// Hive paths carry their own Bearer authentication and must bypass the Web session gate.
pub fn gateway_path(path: &str) -> bool {
    path == "/api/hive/v1" || path.starts_with("/api/hive/v1/")
}

/// Authenticated caller of a Hive endpoint or MCP tool.
#[derive(Clone, Debug)]
pub struct HiveAuth {
    pub token_id: String,
    pub owner: String,
    pub perms: Vec<String>,
    /// Legacy token-level binding (fallback when no `Mcp-Session-Id` is present).
    pub worker_id: Option<String>,
    pub run_id: Option<String>,
    pub challenge_key: Option<String>,
    /// Optional MCP session identifier (`Mcp-Session-Id` header) for multi-window isolation.
    pub session_id: Option<String>,
}

impl HiveAuth {
    pub fn has(&self, perm: &str) -> bool {
        self.perms.iter().any(|p| p == "admin" || p == perm)
    }
    pub fn require(&self, perm: &str) -> Result<(), HiveError> {
        if self.has(perm) {
            Ok(())
        } else {
            Err(HiveError::forbidden(format!(
                "token '{}' lacks the '{perm}' permission",
                self.owner
            )))
        }
    }
    pub fn with_session(mut self, session_id: Option<String>) -> Self {
        if session_id.as_deref().is_some_and(|s| !s.trim().is_empty()) {
            self.session_id = session_id.map(|s| s.trim().to_owned());
        }
        self
    }
    pub fn to_json(&self) -> Value {
        json!({
            "token_id": self.token_id,
            "owner": self.owner,
            "perms": self.perms,
            "worker_id": self.worker_id,
            "run_id": self.run_id,
            "challenge_key": self.challenge_key,
            "session_id": self.session_id,
        })
    }
}

#[derive(Debug, Clone)]
pub struct HiveError {
    pub code: String,
    pub message: String,
    pub status: StatusCode,
    pub detail: Value,
}

impl HiveError {
    pub fn new(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            status,
            detail: Value::Null,
        }
    }
    pub fn bad(code: &str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "hive.unauthorized", message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "hive.forbidden", message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "hive.not_found", message)
    }
    pub fn conflict(code: &str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "hive.internal", message)
    }
    pub fn with_detail(mut self, detail: Value) -> Self {
        self.detail = detail;
        self
    }
    pub fn to_json(&self) -> Value {
        json!({
            "ok": false,
            "error": {
                "code": self.code,
                "message": self.message,
                "detail": self.detail,
            }
        })
    }
}

impl std::fmt::Display for HiveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl IntoResponse for HiveError {
    fn into_response(self) -> Response {
        (self.status, axum::Json(self.to_json())).into_response()
    }
}

/// Extract a Bearer token from `Authorization: Bearer ...` or `X-Hive-Token`.
pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    if let Some(raw) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let raw = raw.trim();
        if raw.len() > 7 && raw[..7].eq_ignore_ascii_case("bearer ") {
            let token = raw[7..].trim();
            if !token.is_empty() {
                return Some(token.to_owned());
            }
        }
    }
    headers
        .get("x-hive-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

/// Extract optional `Mcp-Session-Id` header.
pub fn header_session_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

/// Authenticate a request against the Hive token store.
pub fn authenticate_headers(
    state: &Arc<AppState>,
    headers: &HeaderMap,
) -> Result<HiveAuth, HiveError> {
    let token = bearer_token(headers).ok_or_else(|| {
        HiveError::unauthorized(
            "missing Hive token: send `Authorization: Bearer <token>` (issue one with `muteki-server hive-token issue`)",
        )
    })?;
    let auth = tokens::authenticate(state, &token)
        .ok_or_else(|| HiveError::unauthorized("invalid, revoked or expired Hive token"))?;
    Ok(auth.with_session(header_session_id(headers)))
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/hive/v1/health", get(gateway::health))
        .route("/api/hive/v1/me", get(gateway::me))
        .route(
            "/api/hive/v1/tokens",
            get(gateway::list_tokens).post(gateway::issue_token),
        )
        .route("/api/hive/v1/tokens/{id}/revoke", post(gateway::revoke_token))
        .route(
            "/api/hive/v1/settings/planner",
            get(gateway::get_planner_settings).post(gateway::save_planner_settings),
        )
        .route(
            "/api/hive/v1/settings/planner/test",
            post(gateway::test_planner_settings),
        )
        .route(
            "/api/hive/v1/challenges",
            get(gateway::list_challenges).post(gateway::publish_challenge),
        )
        .route(
            "/api/hive/v1/challenges/{key}",
            get(gateway::get_challenge).delete(gateway::delete_challenge),
        )
        .route(
            "/api/hive/v1/challenges/{key}/update",
            post(gateway::update_challenge),
        )
        .route(
            "/api/hive/v1/challenges/{key}/attachments",
            get(gateway::list_attachments).post(gateway::upload_attachment),
        )
        .route(
            "/api/hive/v1/challenges/{key}/attachments/{att_id}",
            get(gateway::download_attachment),
        )
        .route(
            "/api/hive/v1/challenges/{key}/export",
            get(gateway::export_challenge),
        )
        .route("/api/hive/v1/export/batch", get(gateway::export_batch))
        .route("/api/hive/v1/runs/{run}/summary", get(gateway::run_summary))
        .route("/api/hive/v1/runs/{run}/context", get(gateway::run_context))
        .route("/api/hive/v1/runs/{run}/events", get(gateway::run_events))
        .route("/api/hive/v1/runs/{run}/events/poll", get(gateway::poll_events))
        .route("/api/hive/v1/runs/{run}/directive", post(gateway::send_directive))
        .route(
            "/api/hive/v1/runs/{run}/flags/verdict",
            post(gateway::flag_verdict),
        )
        .route(
            "/api/hive/v1/runs/{run}/orchestrate",
            post(gateway::orchestrate),
        )
        .route(
            "/api/hive/v1/runs/{run}/intents",
            post(gateway::propose_intent),
        )
        .route(
            "/api/hive/v1/runs/{run}/intents/{intent_id}/reclaim",
            post(gateway::reclaim_intent),
        )
        .route(
            "/api/hive/v1/runs/{run}/scheduler",
            get(gateway::scheduler_state),
        )
        .route(
            "/api/hive/v1/runs/{run}/workers/{worker}/ingress",
            post(gateway::ingress),
        )
        .route(
            "/api/hive/v1/runs/{run}/artifacts/{id}",
            get(gateway::read_artifact),
        )
        .route(
            "/api/hive/v1/autopilot/heartbeat",
            post(gateway::autopilot_heartbeat),
        )
        .route(
            "/api/hive/v1/autopilot/nodes",
            get(gateway::list_autopilot_nodes),
        )
        .route(
            "/api/hive/v1/autopilot/nodes/{node_id}/control",
            post(gateway::control_autopilot_node),
        )
        .route(
            "/api/hive/v1/autopilot/nodes/{node_id}",
            delete(gateway::delete_autopilot_node),
        )
        .route(
            "/api/hive/v1/autopilot/runner.mjs",
            get(gateway::download_autopilot_runner),
        )
        .route("/mcp", post(mcp::handle).get(mcp::info))
        .route("/hive", get(console::page))
        .route("/hive/", get(console::page))
        // Allow up to 64 MB bodies so binary CTF attachments (up to 50 MB) can be uploaded directly.
        .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024))
}
