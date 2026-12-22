//! Hive Gateway REST API + SSE under `/api/hive/v1/...`.
//!
//! These routes carry their own Bearer authentication (`hive_tokens`) and bypass the
//! Web session gate, so remote teammates (and `blackboard.py` in remote mode) can reach
//! the Hive over plain HTTP/HTTPS without a VPN.

use super::*;
use crate::AppState;
use axum::{
    Json,
    extract::{Path, Query, State},
    http::HeaderMap,
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
};
use futures_util::stream;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

type QueryMap = HashMap<String, String>;

fn args_from_query(query: &QueryMap) -> Value {
    let mut map = serde_json::Map::new();
    for (key, value) in query {
        if matches!(key.as_str(), "token" | "worker_id" | "access_token") {
            continue;
        }
        map.insert(key.clone(), json!(value));
    }
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// Health / identity / tokens
// ---------------------------------------------------------------------------

pub async fn health() -> Json<Value> {
    Json(json!({
        "ok": true,
        "name": "muteki-hive",
        "protocol": PROTOCOL,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

pub async fn me(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    Ok(Json(ops::whoami(&state, &auth)))
}

pub async fn list_tokens(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    auth.require("admin")?;
    let tokens = tokens::list(&state)?;
    Ok(Json(json!({"ok": true, "tokens": tokens, "count": tokens.len()})))
}

pub async fn issue_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    auth.require("admin")?;
    let owner = ops::arg_string(&body, "owner");
    let label = ops::arg_string(&body, "label");
    let perms: Vec<String> = body["perms"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let expires_at = ops::arg_f64(&body, "expires_days")
        .filter(|days| *days > 0.0)
        .map(|days| now_secs() + days * 86_400.0);
    let (doc, plaintext) = tokens::issue(&state, &owner, &label, &perms, expires_at)?;
    Ok(Json(json!({
        "ok": true,
        "token": plaintext,
        "token_info": doc,
        "note": "store this token now; only its hash is kept on the server",
    })))
}

pub async fn revoke_token(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    auth.require("admin")?;
    let revoked = tokens::revoke(&state, &id)?;
    Ok(Json(json!({"ok": revoked, "id": id})))
}

// ---------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------

pub async fn list_challenges(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<QueryMap>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    let args = args_from_query(&query);
    Ok(Json(ops::list_challenges(&state, &auth, &args)?))
}

pub async fn publish_challenge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    Ok(Json(ops::publish_challenge(&state, &auth, &body)?))
}

pub async fn get_challenge(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    Ok(Json(ops::get_challenge_detail(&state, &auth, &key)?))
}

pub async fn run_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(run): Path<String>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    Ok(Json(ops::run_summary(&state, &auth, &run)?))
}

pub async fn run_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(run): Path<String>,
    Query(query): Query<QueryMap>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    auth.require("read")?;
    let challenge = ops::challenge_for_run(&state, &run)?;
    let run_doc = ops::get_run(&state, &run)?;
    let worker_id = query
        .get("worker_id")
        .cloned()
        .or_else(|| auth.worker_id.clone())
        .unwrap_or_default();
    let graph = crate::runs::graph::SharedGraph::open(&state, &run)
        .map_err(|e| HiveError::internal(format!("open blackboard: {e}")))?;
    let text = ops::render_context(&state, &challenge, &run_doc, &graph, &worker_id);
    Ok(Json(json!({"ok": true, "run_id": run, "text": text})))
}

// ---------------------------------------------------------------------------
// SSE: fact / dead-end / flag / progress / participant events
// ---------------------------------------------------------------------------

pub async fn run_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(run): Path<String>,
    Query(query): Query<QueryMap>,
) -> Result<Response, HiveError> {
    let auth = if let Some(token) = query.get("token").filter(|t| !t.is_empty()) {
        tokens::authenticate(&state, token).ok_or_else(|| HiveError::unauthorized("invalid Hive token"))?
    } else {
        authenticate_headers(&state, &headers)?
    };
    auth.require("read")?;
    if state.store.get(COLL_RUN_INDEX, &run).ok().flatten().is_none() {
        return Err(HiveError::not_found(format!("run '{run}' is not a Hive challenge run")));
    }
    let after = query
        .get("after")
        .and_then(|v| v.parse::<u64>().ok())
        .or_else(|| {
            headers
                .get("last-event-id")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok())
        })
        .unwrap_or(0);
    // Subscribe before replay so nothing is lost between snapshot and live stream.
    let receiver = state.hive.subscribe();
    let replay = state.hive.replay(&run, after);
    let pending: VecDeque<Value> = replay.into_iter().collect();
    let interval = tokio::time::interval(Duration::from_secs(15));
    let target = run.clone();

    struct StreamState {
        rx: tokio::sync::broadcast::Receiver<Value>,
        pending: VecDeque<Value>,
        interval: tokio::time::Interval,
        last_id: u64,
        run_id: String,
    }
    let initial = StreamState {
        rx: receiver,
        pending,
        interval,
        last_id: after,
        run_id: target,
    };
    let stream = stream::unfold(initial, |mut st| async move {
        loop {
            if let Some(event) = st.pending.pop_front() {
                if let Some(id) = event["id"].as_u64() {
                    st.last_id = st.last_id.max(id);
                }
                let frame = sse_frame(&event);
                return Some((Ok::<Event, Infallible>(frame), st));
            }
            tokio::select! {
                received = st.rx.recv() => {
                    match received {
                        Ok(event) => {
                            if event["run_id"].as_str() != Some(st.run_id.as_str()) {
                                continue;
                            }
                            if let Some(id) = event["id"].as_u64() {
                                if id <= st.last_id {
                                    continue;
                                }
                                st.last_id = id;
                            }
                            let frame = sse_frame(&event);
                            return Some((Ok(frame), st));
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
                    }
                }
                _ = st.interval.tick() => {
                    return Some((Ok(Event::default().comment("keepalive")), st));
                }
            }
        }
    });
    let sse = Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)));
    Ok(sse.into_response())
}

fn sse_frame(event: &Value) -> Event {
    let id = event["id"].as_u64().unwrap_or(0);
    let kind = event["kind"].as_str().unwrap_or("message");
    let data = serde_json::to_string(event).unwrap_or_else(|_| "{}".to_owned());
    Event::default().id(id.to_string()).event(kind).data(data)
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

pub async fn read_artifact(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((run, id)): Path<(String, String)>,
    Query(query): Query<QueryMap>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    if let Some(meta) = state
        .store
        .get(COLL_ARTIFACTS, &id)
        .map_err(|e| HiveError::internal(e.to_string()))?
        && meta["run_id"].as_str() != Some(run.as_str())
    {
        return Err(HiveError::not_found(format!("artifact '{id}' not found in run {run}")));
    }
    let args = args_from_query(&query);
    let mut args = args;
    args["id"] = json!(id);
    Ok(Json(ops::read_artifact(&state, &auth, &args)?))
}

// ---------------------------------------------------------------------------
// Blackboard ingress bridge (muteki-blackboard-v2 over HTTP)
// ---------------------------------------------------------------------------

pub async fn ingress(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((run, worker)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, HiveError> {
    let auth = authenticate_headers(&state, &headers)?;
    Ok(Json(apply_ingress(&state, &auth, &run, &worker, &body)?))
}

pub fn apply_ingress(
    state: &Arc<AppState>,
    auth: &HiveAuth,
    run_id: &str,
    worker_id: &str,
    body: &Value,
) -> Result<Value, HiveError> {
    let request_id = ops::arg_str(body, "request_id")
        .map(str::to_owned)
        .unwrap_or_else(|| format!("br-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
    let operation = ops::arg_string(body, "operation");
    let protocol = body["protocol"].as_str().unwrap_or("");
    if protocol != "muteki-blackboard-v2" {
        return Ok(json!({
            "request_id": request_id,
            "ok": false,
            "code": "hive.protocol_invalid",
            "error": "expected protocol=muteki-blackboard-v2",
        }));
    }
    if operation.is_empty() {
        return Ok(json!({
            "request_id": request_id,
            "ok": false,
            "code": "hive.operation_required",
            "error": "operation is required",
        }));
    }
    // The caller must own the worker (personal token bound by hive_join) or be an admin.
    let participant = state
        .store
        .get(COLL_PARTICIPANTS, worker_id)
        .map_err(|e| HiveError::internal(e.to_string()))?;
    let Some(participant) = participant else {
        return Ok(json!({
            "request_id": request_id,
            "ok": false,
            "code": "hive.unknown_worker",
            "error": format!("worker '{worker_id}' is not attached; call hive_join first"),
        }));
    };
    if participant["run_id"].as_str() != Some(run_id) {
        return Ok(json!({
            "request_id": request_id,
            "ok": false,
            "code": "hive.worker_run_mismatch",
            "error": format!("worker '{worker_id}' belongs to another run"),
        }));
    }
    if !auth.has("admin") && auth.worker_id.as_deref() != Some(worker_id) {
        return Err(HiveError::forbidden(format!(
            "token '{}' is not bound to worker '{worker_id}': call hive_join with this token first",
            auth.owner
        )));
    }

    // request_id idempotency: replay the stored receipt for retries.
    let receipt_key = format!("{run_id}:{worker_id}:{request_id}");
    if let Ok(Some(previous)) = state.store.get(COLL_INGRESS_RECEIPTS, &receipt_key) {
        return Ok(previous);
    }

    let mut synthetic = auth.clone();
    synthetic.worker_id = Some(worker_id.to_owned());
    synthetic.run_id = Some(run_id.to_owned());
    synthetic.challenge_key = participant["challenge_key"].as_str().map(str::to_owned);

    let outcome: Result<Value, HiveError> = match operation.as_str() {
        "submit_fact" | "fact" => {
            let args = json!({
                "title": body["title"],
                "content": body["content"].as_str().or_else(|| body["fact"].as_str()).or_else(|| body["text"].as_str()).unwrap_or(""),
                "evidence_artifact": body["evidence_artifact_id"].as_str().or_else(|| body["evidence"].as_str()).unwrap_or(""),
                "supersedes": body["supersedes"],
                "enables": body["enables"],
            });
            ops::submit_fact(state, &synthetic, &args)
        }
        "dead_end" | "mark_deadend" => {
            let args = json!({
                "reason": body["reason"],
                "tested": body["tested_scope"],
                "observed": body["observed_result"],
            });
            ops::mark_deadend(state, &synthetic, &args)
        }
        "submit_flag" => {
            let args = json!({"flag": body["flag"]});
            ops::submit_flag(state, &synthetic, &args)
        }
        "claim_intent" => {
            let args = json!({"intent_id": body["intent_id"]});
            ops::claim_intent(state, &synthetic, &args)
        }
        "release_intent" => {
            let args = json!({"intent_id": body["intent_id"], "reason": body["reason"]});
            ops::release_intent(state, &synthetic, &args)
        }
        "context" => {
            let args = json!({});
            ops::context(state, &synthetic, &args).map(|value| {
                json!({"ok": true, "content": value["text"].as_str().unwrap_or("")})
            })
        }
        "board_query" => {
            let payload = body.get("payload").filter(|v| v.is_object()).unwrap_or(body);
            let args = json!({
                "id": payload.get("id").cloned().unwrap_or(Value::Null),
                "type": payload.get("type").cloned().unwrap_or(Value::Null),
                "search": payload.get("search").cloned().unwrap_or(Value::Null),
                "cursor": payload.get("cursor").cloned().unwrap_or(Value::Null),
                "limit": payload.get("limit").cloned().unwrap_or(Value::Null),
            });
            ops::query(state, &synthetic, &args).map(|value| {
                json!({"ok": true, "content": value.to_string()})
            })
        }
        "read_artifact" => {
            let args = json!({"id": body["artifact_id"]});
            ops::read_artifact(state, &synthetic, &args).map(|value| {
                json!({"ok": true, "content": value["content"].as_str().unwrap_or("")})
            })
        }
        "commit_step" => Ok(json!({
            "ok": true,
            "message": "STEP_COMMITTED（Hive 附着 worker 的事实/死路在提交时即已发布）",
        })),
        "save_poc" => {
            let path = ops::arg_string(body, "path");
            let note = format!(
                "{} {}",
                ops::arg_string(body, "note"),
                ops::arg_string(body, "entry_command")
            );
            let args = json!({"path": path, "note": note.trim()});
            ops::upload_artifact(state, &synthetic, &args).map(|value| {
                json!({
                    "ok": true,
                    "message": format!("SAVED {}", value["artifact_id"].as_str().unwrap_or("")),
                    "artifact_id": value["artifact_id"],
                })
            })
        }
        "need_input" => {
            let need = ops::arg_string(body, "need");
            if need.is_empty() {
                Ok(json!({"ok": false, "code": "hive.need_required", "error": "need is required"}))
            } else {
                let request = crate::runs::record_hitl_request(state, run_id, worker_id, &need);
                state.hive.publish(
                    run_id,
                    "need_input",
                    json!({"worker_id": worker_id, "need": need, "request_id": request}),
                );
                Ok(json!({"ok": true, "message": "OPERATOR_REQUESTED"}))
            }
        }
        "platform_verdict" => {
            let flag = ops::arg_string(body, "flag");
            let verdicts = crate::runs::graph::SharedGraph::open(state, run_id)
                .map(|graph| graph.platform_verdicts())
                .unwrap_or_default();
            let verdict = verdicts
                .iter()
                .rev()
                .find(|row| flag.is_empty() || row["flag"].as_str() == Some(flag.as_str()))
                .cloned();
            Ok(json!({
                "ok": true,
                "status": verdict.as_ref().and_then(|row| row["status"].as_str()).unwrap_or("pending"),
                "verdict": verdict,
            }))
        }
        other => Ok(json!({
            "ok": false,
            "code": "hive.unsupported_operation",
            "error": format!("operation '{other}' is not supported by the Hive ingress bridge"),
        })),
    };

    let response = match outcome {
        Ok(mut value) => {
            value["request_id"] = json!(request_id);
            if value.get("ok").is_none() {
                value["ok"] = json!(true);
            }
            value
        }
        Err(error) => json!({
            "request_id": request_id,
            "ok": false,
            "code": error.code,
            "error": error.message,
            "detail": error.detail,
        }),
    };
    let _ = state
        .store
        .put(COLL_INGRESS_RECEIPTS, &receipt_key, &response);
    Ok(response)
}
