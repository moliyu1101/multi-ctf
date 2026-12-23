//! Personal Hive Bearer tokens. Only the SHA-256 of a token is stored; the plaintext is
//! shown once when issued (CLI or admin API).

use super::*;
use crate::AppState;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub const ADMIN_TOKEN_ID: &str = "tok_admin";
pub const ALL_PERMS: [&str; 4] = ["publish", "join", "submit", "read"];

pub fn hash_token(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

/// Length-aware constant-time byte comparison (token hashes).
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 24];
    if getrandom::getrandom(&mut bytes).is_err() {
        let fallback = uuid::Uuid::new_v4();
        let raw = fallback.as_bytes().to_vec();
        return format!("mh_{}", URL_SAFE_NO_PAD.encode(raw));
    }
    format!("mh_{}", URL_SAFE_NO_PAD.encode(bytes))
}

/// Normalise requested permissions. `admin` implies everything; unknown entries are dropped.
pub fn normalize_perms(perms: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in perms {
        let p = raw.trim().to_ascii_lowercase();
        if p.is_empty() {
            continue;
        }
        if p == "admin" || p == "*" {
            return vec!["admin".to_owned()];
        }
        if ALL_PERMS.contains(&p.as_str()) && !out.contains(&p) {
            out.push(p);
        }
    }
    if out.is_empty() {
        out = ALL_PERMS.iter().map(|p| (*p).to_owned()).collect();
    }
    out
}

fn public_doc(doc: &Value) -> Value {
    let mut out = doc.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.remove("token_hash");
    }
    out
}

pub fn state_dir(state: &AppState) -> PathBuf {
    crate::native_chat::state_dir(state)
}

/// Create a new token and persist its hash. Returns `(public_doc, plaintext)`.
pub fn issue(
    state: &AppState,
    owner: &str,
    label: &str,
    perms: &[String],
    expires_at: Option<f64>,
) -> Result<(Value, String), HiveError> {
    let owner = owner.trim();
    if owner.is_empty() {
        return Err(HiveError::bad("hive.token_owner_required", "owner must not be empty"));
    }
    let perms = normalize_perms(perms);
    let plaintext = random_token();
    let id = format!("tok_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    let doc = json!({
        "id": id,
        "scope": if perms.iter().any(|p| p == "admin") { "admin" } else { "personal" },
        "owner": owner,
        "label": label.trim(),
        "perms": perms,
        "created_at": now_secs(),
        "expires_at": expires_at,
        "revoked": false,
        "token_hash": hash_token(&plaintext),
        "worker_id": Value::Null,
        "run_id": Value::Null,
        "challenge_key": Value::Null,
        "last_used_at": Value::Null,
    });
    state
        .store
        .put(COLL_TOKENS, &id, &doc)
        .map_err(|e| HiveError::internal(format!("store hive token: {e}")))?;
    Ok((public_doc(&doc), plaintext))
}

pub fn list(state: &AppState) -> Result<Vec<Value>, HiveError> {
    let mut docs = state
        .store
        .list(COLL_TOKENS)
        .map_err(|e| HiveError::internal(format!("list hive tokens: {e}")))?;
    docs.sort_by(|a, b| {
        a["created_at"]
            .as_f64()
            .unwrap_or(0.0)
            .partial_cmp(&b["created_at"].as_f64().unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(docs.iter().map(public_doc).collect())
}

pub fn revoke(state: &AppState, id: &str) -> Result<bool, HiveError> {
    let Some(mut doc) = state
        .store
        .get(COLL_TOKENS, id)
        .map_err(|e| HiveError::internal(e.to_string()))?
    else {
        return Ok(false);
    };
    doc["revoked"] = json!(true);
    doc["revoked_at"] = json!(now_secs());
    state
        .store
        .put(COLL_TOKENS, id, &doc)
        .map_err(|e| HiveError::internal(e.to_string()))?;
    Ok(true)
}

/// Resolve a plaintext token to its auth context. Updates `last_used_at` lazily.
pub fn authenticate(state: &AppState, token: &str) -> Option<HiveAuth> {
    if token.len() < 16 {
        return None;
    }
    let candidate = hash_token(token);
    let entries = state.store.entries(COLL_TOKENS).ok()?;
    let now = now_secs();
    for (id, doc) in entries {
        if doc["revoked"] == true {
            continue;
        }
        if doc["expires_at"]
            .as_f64()
            .is_some_and(|expires| expires > 0.0 && expires < now)
        {
            continue;
        }
        let stored = doc["token_hash"].as_str().unwrap_or("");
        if !constant_time_eq(stored.as_bytes(), candidate.as_bytes()) {
            continue;
        }
        let perms: Vec<String> = doc["perms"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let text = |key: &str| {
            doc.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        let auth = HiveAuth {
            token_id: doc["id"].as_str().unwrap_or(id.as_str()).to_owned(),
            owner: doc["owner"].as_str().unwrap_or("unknown").to_owned(),
            perms,
            worker_id: text("worker_id"),
            run_id: text("run_id"),
            challenge_key: text("challenge_key"),
            session_id: None,
        };
        // Lazy touch: avoid a write on every single tool call.
        let last_used = doc["last_used_at"].as_f64().unwrap_or(0.0);
        if now - last_used > 120.0
            && let Ok(Some(mut fresh)) = state.store.get(COLL_TOKENS, &auth.token_id)
        {
            fresh["last_used_at"] = json!(now);
            let _ = state.store.put(COLL_TOKENS, &auth.token_id, &fresh);
        }
        return Some(auth);
    }
    None
}

/// Bind a token to the attached worker created by `hive_join`.
pub fn bind(
    state: &AppState,
    token_id: &str,
    worker_id: Option<&str>,
    run_id: Option<&str>,
    challenge_key: Option<&str>,
) -> Result<(), HiveError> {
    let Some(mut doc) = state
        .store
        .get(COLL_TOKENS, token_id)
        .map_err(|e| HiveError::internal(e.to_string()))?
    else {
        return Ok(());
    };
    doc["worker_id"] = json!(worker_id);
    doc["run_id"] = json!(run_id);
    doc["challenge_key"] = json!(challenge_key);
    state
        .store
        .put(COLL_TOKENS, token_id, &doc)
        .map_err(|e| HiveError::internal(e.to_string()))
}

fn has_active_admin(state: &AppState) -> bool {
    let now = now_secs();
    state
        .store
        .list(COLL_TOKENS)
        .unwrap_or_default()
        .iter()
        .any(|doc| {
            doc["revoked"] != true
                && doc["perms"]
                    .as_array()
                    .is_some_and(|perms| perms.iter().any(|p| p == "admin"))
                && !doc["expires_at"].as_f64().is_some_and(|expires| expires > 0.0 && expires < now)
        })
}

fn store_admin(state: &AppState, token: &str) -> Result<(), String> {
    let existing = state
        .store
        .get(COLL_TOKENS, ADMIN_TOKEN_ID)
        .map_err(|e| e.to_string())?;
    let doc = json!({
        "id": ADMIN_TOKEN_ID,
        "scope": "admin",
        "owner": "admin",
        "label": "bootstrap admin",
        "perms": ["admin"],
        "created_at": existing
            .as_ref()
            .and_then(|d| d["created_at"].as_f64())
            .unwrap_or_else(now_secs),
        "expires_at": Value::Null,
        "revoked": false,
        "token_hash": hash_token(token),
        "worker_id": Value::Null,
        "run_id": Value::Null,
        "challenge_key": Value::Null,
        "last_used_at": Value::Null,
    });
    state
        .store
        .put(COLL_TOKENS, ADMIN_TOKEN_ID, &doc)
        .map_err(|e| e.to_string())
}

pub fn admin_token_path(state: &AppState) -> PathBuf {
    state_dir(state).join("hive").join("admin-token.txt")
}

/// Ensure there is a usable admin token at boot.
///
/// Priority: `MUTEKI_HIVE_TOKEN` env -> existing `hive/admin-token.txt` -> any active admin
/// token in the store -> generate a fresh one and write it to `<state_dir>/hive/admin-token.txt`.
pub fn ensure_bootstrap(state: &AppState) {
    if let Ok(raw) = std::env::var("MUTEKI_HIVE_TOKEN") {
        let token = raw.trim();
        if !token.is_empty() {
            if authenticate(state, token).is_none() {
                if let Err(error) = store_admin(state, token) {
                    tracing::warn!(%error, "Hive: could not persist MUTEKI_HIVE_TOKEN");
                }
            }
            return;
        }
    }
    let path = admin_token_path(state);
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let token = raw.trim();
        if !token.is_empty() && authenticate(state, token).is_some() {
            return;
        }
    }
    if has_active_admin(state) {
        return;
    }
    let token = random_token();
    if let Err(error) = store_admin(state, &token) {
        tracing::warn!(%error, "Hive: could not persist bootstrap admin token");
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
        let _ = crate::private_files::ensure_dir_mode(parent, 0o700);
    }
    if std::fs::write(&path, format!("{token}\n")).is_ok() {
        let _ = crate::private_files::ensure_file_mode(&path, 0o600);
        tracing::info!(path = %path.display(), "Hive admin token written");
    } else {
        tracing::info!("Hive admin token generated (could not write token file)");
    }
}
