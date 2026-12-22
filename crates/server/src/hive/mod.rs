//! Muteki Hive: the multi-agent collaborative solving layer on top of Runs.
//!
//! See `muteki-hive-design.md` (Tier 1 / manual-first):
//! - `tokens`: personal Bearer tokens (admin / member) stored hashed in the KV store.
//! - `ops`: challenge publishing (one challenge -> one active Run), attached workers
//!   ("external" participants), intent leases with `coverage_key` de-duplication and
//!   direct SharedGraph writes for facts / dead-ends / flags / artifacts.
//! - `gateway`: REST + SSE under `/api/hive/v1/...` (own Bearer auth, bypasses the
//!   Web session gate so remote teammates can connect without a VPN).
//! - `mcp`: MCP Streamable HTTP endpoint at `/mcp`.
//! - `console`: a tiny read-only dashboard at `/hive`.
//!
//! Hive is the single source of truth: every fact, dead-end, flag, intent lease and
//! participant lives in the same SQLite store / SharedGraph the Web UI already reads.

pub mod cli;
pub mod console;
pub mod gateway;
pub mod mcp;
pub mod ops;
pub mod tokens;

#[cfg(test)]
mod tests;

use crate::AppState;
use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const PROTOCOL: &str = "muteki-hive-v1";

/// KV collections (see design doc §7). All of them live in the existing `documents` table.
pub const COLL_CHALLENGES: &str = "hive_challenges";
pub const COLL_RUN_INDEX: &str = "hive_runs";
pub const COLL_PARTICIPANTS: &str = "hive_participants";
pub const COLL_LEASES: &str = "hive_intent_leases";
pub const COLL_ARTIFACTS: &str = "hive_artifacts";
pub const COLL_TOKENS: &str = "hive_tokens";
pub const COLL_INGRESS_RECEIPTS: &str = "hive_ingress_receipts";

/// An attached worker that has not called any Hive tool for this long is treated as gone.
pub const PARTICIPANT_TTL_SECS: f64 = 600.0;
/// Default intent lease TTL; renew by calling `hive_claim_intent` again (design §5.4).
pub const LEASE_TTL_SECS: f64 = 900.0;
pub const MAX_PARTICIPANTS_PER_RUN: usize = 12;
const RECENT_EVENTS_CAP: usize = 1024;

pub fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Process-local Hive runtime: event fan-out for SSE plus the lease critical section.
pub struct Hive {
    events: tokio::sync::broadcast::Sender<Value>,
    recent: Mutex<VecDeque<Value>>,
    next_event_id: AtomicU64,
    lease_lock: Mutex<()>,
}

impl Default for Hive {
    fn default() -> Self {
        let (events, _) = tokio::sync::broadcast::channel(2048);
        Self {
            events,
            recent: Mutex::new(VecDeque::new()),
            next_event_id: AtomicU64::new(0),
            lease_lock: Mutex::new(()),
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

    /// Events after `after_id` (inclusive filter on id) for one Run, oldest first.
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
        self.lease_lock.lock().unwrap_or_else(|poison| poison.into_inner())
    }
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
    /// The Run / worker this token is currently bound to (set by `hive_join`).
    pub worker_id: Option<String>,
    pub run_id: Option<String>,
    pub challenge_key: Option<String>,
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
    pub fn to_json(&self) -> Value {
        json!({
            "token_id": self.token_id,
            "owner": self.owner,
            "perms": self.perms,
            "worker_id": self.worker_id,
            "run_id": self.run_id,
            "challenge_key": self.challenge_key,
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
    if let Some(raw) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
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
    tokens::authenticate(state, &token).ok_or_else(|| {
        HiveError::unauthorized("invalid, revoked or expired Hive token")
    })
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
            "/api/hive/v1/challenges",
            get(gateway::list_challenges).post(gateway::publish_challenge),
        )
        .route("/api/hive/v1/challenges/{key}", get(gateway::get_challenge))
        .route("/api/hive/v1/runs/{run}/summary", get(gateway::run_summary))
        .route("/api/hive/v1/runs/{run}/context", get(gateway::run_context))
        .route("/api/hive/v1/runs/{run}/events", get(gateway::run_events))
        .route(
            "/api/hive/v1/runs/{run}/workers/{worker}/ingress",
            post(gateway::ingress),
        )
        .route(
            "/api/hive/v1/runs/{run}/artifacts/{id}",
            get(gateway::read_artifact),
        )
        .route("/mcp", post(mcp::handle).get(mcp::info))
        .route("/hive", get(console::page))
        .route("/hive/", get(console::page))
        // Artifact uploads and large facts travel through JSON bodies; raise axum's 2 MB default.
        .layer(axum::extract::DefaultBodyLimit::max(8 * 1024 * 1024))
}
