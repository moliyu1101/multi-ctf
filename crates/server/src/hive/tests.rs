//! Unit tests for the Hive layer (no HTTP server needed: drives `ops` / `tokens` / `mcp`
//! against a temporary SQLite store and the real SharedGraph).

use super::*;
use crate::AppState;
use crate::store::Store;
use serde_json::json;
use std::sync::Arc;

fn test_state() -> (tempfile::TempDir, Arc<AppState>) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::open(dir.path().join("muteki.sqlite")).expect("open store");
    (dir, Arc::new(AppState::new(store)))
}

fn issue_auth(state: &Arc<AppState>, owner: &str, perms: &[&str]) -> (HiveAuth, String) {
    let perms: Vec<String> = perms.iter().map(|p| (*p).to_owned()).collect();
    let (_doc, plaintext) = tokens::issue(state, owner, "test", &perms, None).expect("issue token");
    let auth = tokens::authenticate(state, &plaintext).expect("authenticate");
    (auth, plaintext)
}

fn publish(state: &Arc<AppState>, auth: &HiveAuth, key: &str) -> Value {
    ops::publish_challenge(
        state,
        auth,
        &json!({
            "name": "Test Web Challenge",
            "description": "Find the SQL injection on /login and recover the flag.",
            "category": "web",
            "target": "http://127.0.0.1:9999",
            "challenge_key": key,
        }),
    )
    .expect("publish")
}

fn rebind(state: &Arc<AppState>, auth: &mut HiveAuth, plaintext: &str) {
    *auth = tokens::authenticate(state, plaintext).expect("re-authenticate");
}

#[test]
fn full_manual_collaboration_flow() {
    let (_dir, state) = test_state();
    let (token_a, _id_a) = {
        let (doc, plaintext) = tokens::issue(&state, "alice", "test", &[], None).unwrap();
        (plaintext, doc["id"].as_str().unwrap().to_owned())
    };
    let (token_b, _id_b) = {
        let (doc, plaintext) = tokens::issue(&state, "bob", "test", &[], None).unwrap();
        (plaintext, doc["id"].as_str().unwrap().to_owned())
    };
    let mut auth_a = tokens::authenticate(&state, &token_a).unwrap();
    let mut auth_b = tokens::authenticate(&state, &token_b).unwrap();

    // publish is idempotent for the same challenge_key
    let published = publish(&state, &auth_a, "manual:test-web");
    assert_eq!(published["created"], true);
    let run_id = published["run_id"].as_str().unwrap().to_owned();
    let again = publish(&state, &auth_a, "manual:test-web");
    assert_eq!(again["existing"], true);
    assert_eq!(again["run_id"], run_id);

    // both teammates join
    let join_a = ops::join(&state, &auth_a, &json!({"challenge_key": "manual:test-web", "agent_label": "alice-claude", "engine": "claude"})).unwrap();
    let worker_a = join_a["worker_id"].as_str().unwrap().to_owned();
    assert!(worker_a.starts_with("w_att_"));
    assert!(join_a["context"].as_str().unwrap().contains("SQL injection"));
    rebind(&state, &mut auth_a, &token_a);
    assert_eq!(auth_a.worker_id.as_deref(), Some(worker_a.as_str()));
    let join_b = ops::join(&state, &auth_b, &json!({"challenge_key": "manual:test-web", "agent_label": "bob-dsh", "engine": "dsh"})).unwrap();
    let worker_b = join_b["worker_id"].as_str().unwrap().to_owned();
    assert_ne!(worker_a, worker_b);
    rebind(&state, &mut auth_b, &token_b);

    // re-join with the same token reuses the worker
    let rejoin = ops::join(&state, &auth_a, &json!({"challenge_key": "manual:test-web"})).unwrap();
    assert_eq!(rejoin["worker_id"], worker_a);
    assert_eq!(rejoin["rejoined"], true);

    // lease: A claims a new direction
    let claim_a = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "SQLi on /login", "coverage_key": "web:sqli:/login"})).unwrap();
    assert_eq!(claim_a["won"], true);
    assert_eq!(claim_a["intent_id"], "intent_1");

    // B cannot take the same coverage_key or A's intent; holder is reported
    let clash = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "login sqli again", "coverage_key": "web:sqli:/login"})).unwrap();
    assert_eq!(clash["won"], false);
    assert_eq!(clash["held_by"]["worker_id"], worker_a);
    let steal = ops::claim_intent(&state, &auth_b, &json!({"intent_id": "intent_1"})).unwrap();
    assert_eq!(steal["won"], false);
    assert_eq!(steal["held_by"]["worker_id"], worker_a);

    // A renews; B claims a different direction
    let renew = ops::claim_intent(&state, &auth_a, &json!({"intent_id": "intent_1"})).unwrap();
    assert_eq!(renew["won"], true);
    let claim_b = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "XSS in search", "coverage_key": "web:xss:/search"})).unwrap();
    assert_eq!(claim_b["won"], true);
    assert_eq!(claim_b["intent_id"], "intent_2");

    // artifact + fact + dead-end + progress
    let art = ops::upload_artifact(&state, &auth_a, &json!({"content": "sqlmap dumped users table", "note": "sqlmap output"})).unwrap();
    let artifact_id = art["artifact_id"].as_str().unwrap().to_owned();
    let read = ops::read_artifact(&state, &auth_b, &json!({"id": artifact_id, "offset": 0, "length": 7})).unwrap();
    assert_eq!(read["content"], "sqlmap ");
    assert_eq!(read["truncated"], true);

    let fact = ops::submit_fact(&state, &auth_a, &json!({
        "title": "Login injectable via username",
        "content": "user=admin' -- bypasses password check",
        "evidence_artifact": artifact_id,
        "enables": "dump the flags table",
    })).unwrap();
    assert_eq!(fact["fact_id"], "fact_001");
    let fact_seq = fact["fact_seq"].as_i64().unwrap();
    let dup = ops::submit_fact(&state, &auth_a, &json!({
        "title": "Login injectable via username",
        "content": "user=admin' -- bypasses password check",
    })).unwrap();
    assert_eq!(dup["fact_seq"], fact_seq);

    let dead = ops::mark_deadend(&state, &auth_b, &json!({"reason": "No SSTI in search", "tested": "{{7*7}}", "observed": "literal text"})).unwrap();
    assert_eq!(dead["ok"], true);
    assert_eq!(dead["duplicate"], false);
    let dead2 = ops::mark_deadend(&state, &auth_b, &json!({"reason": "No SSTI in search", "tested": "{{7*7}}", "observed": "literal text"})).unwrap();
    assert_eq!(dead2["duplicate"], true);

    ops::progress(&state, &auth_a, &json!({"summary": "confirmed SQLi", "next_step": "dump flags"})).unwrap();

    // context + query
    let ctx = ops::context(&state, &auth_b, &json!({})).unwrap();
    let text = ctx["text"].as_str().unwrap();
    assert!(text.contains("Login injectable via username"), "{text}");
    assert!(text.contains("No SSTI in search"), "{text}");
    assert!(text.contains("confirmed SQLi"), "{text}");
    assert!(text.contains("alice-claude"), "{text}");
    assert!(text.contains("intent_1"), "{text}");
    let facts = ops::query(&state, &auth_b, &json!({"type": "fact"})).unwrap();
    assert_eq!(facts["items"].as_array().unwrap().len(), 1);
    assert_eq!(facts["items"][0]["id"], "fact_001");
    let one = ops::query(&state, &auth_b, &json!({"id": "fact_001"})).unwrap();
    assert_eq!(one["item"]["fact_seq"], fact_seq);

    // supersede retires the old fact and keeps the new one
    let fact2 = ops::submit_fact(&state, &auth_b, &json!({
        "title": "Correction: password check bypassed via comment",
        "content": "user=admin' -- works because the trailing quote comments out the password predicate",
        "supersedes": "fact_001",
    })).unwrap();
    assert_eq!(fact2["fact_id"], "fact_002");
    assert_eq!(fact2["superseded"].as_array().unwrap().len(), 1);
    let facts = ops::query(&state, &auth_b, &json!({"type": "fact"})).unwrap();
    assert_eq!(facts["items"].as_array().unwrap().len(), 1);
    assert_eq!(facts["items"][0]["id"], "fact_002");

    // flags: solved once, duplicate ignored
    let flag = ops::submit_flag(&state, &auth_a, &json!({"flag": "flag{test}"})).unwrap();
    assert_eq!(flag["solved"], true);
    assert_eq!(flag["duplicate"], false);
    let flag_dup = ops::submit_flag(&state, &auth_b, &json!({"flag": "flag{test}"})).unwrap();
    assert_eq!(flag_dup["duplicate"], true);
    let run = ops::get_run(&state, &run_id).unwrap();
    assert_eq!(run["solved"], true);
    assert_eq!(run["status"], "solved");
    let closed = ops::join(&state, &auth_b, &json!({"challenge_key": "manual:test-web"}));
    assert!(closed.is_err());
    assert_eq!(closed.unwrap_err().code, "hive.challenge_closed");

    // leave releases leases
    let left = ops::leave(&state, &auth_b, &json!({"handoff": "XSS direction still open"})).unwrap();
    assert_eq!(left["released_intents"], json!(["intent_2"]));
    assert!(auth_b.worker_id.is_some(), "auth snapshot is independent of token store");
}

#[test]
fn lease_expiry_and_release_allow_reclaim() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);
    let published = publish(&state, &auth_a, "manual:lease");
    let lease_run = published["run_id"].as_str().unwrap().to_owned();
    ops::join(&state, &auth_a, &json!({"challenge_key": "manual:lease"})).unwrap();
    ops::join(&state, &auth_b, &json!({"challenge_key": "manual:lease"})).unwrap();
    rebind(&state, &mut auth_a, &token_a);
    rebind(&state, &mut auth_b, &token_b);
    let claim = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "fmt string in name", "coverage_key": "pwn:fmt:name"})).unwrap();
    assert_eq!(claim["won"], true);
    // Expire A's lease behind the scenes; B's claim sweeps it and wins.
    let key = format!("{lease_run}:intent_1");
    let mut lease = state.store.get(COLL_LEASES, &key).unwrap().unwrap();
    lease["lease_expires_at"] = json!(now_secs() - 10.0);
    state.store.put(COLL_LEASES, &key, &lease).unwrap();
    let reclaim = ops::claim_intent(&state, &auth_b, &json!({"intent_id": "intent_1"})).unwrap();
    assert_eq!(reclaim["won"], true);
    assert_eq!(reclaim["holder"], auth_b.worker_id.clone().unwrap());
    // Holder releases explicitly.
    let released = ops::release_intent(&state, &auth_b, &json!({"intent_id": "intent_1", "reason": "done"})).unwrap();
    assert_eq!(released["released"], true);
    let reclaim_a = ops::claim_intent(&state, &auth_a, &json!({"intent_id": "intent_1"})).unwrap();
    assert_eq!(reclaim_a["won"], true);
}

#[test]
fn leases_are_scoped_per_run() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);
    let p1 = publish(&state, &auth_a, "manual:run1");
    ops::join(&state, &auth_a, &json!({"challenge_key": "manual:run1"})).unwrap();
    rebind(&state, &mut auth_a, &token_a);
    let c1 = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "SQLi", "coverage_key": "web:sqli"})).unwrap();
    assert_eq!(c1["won"], true);
    assert_eq!(c1["intent_id"], "intent_1");

    // A second, independent challenge reuses intent_1 without colliding with run 1's lease.
    let p2 = publish(&state, &auth_b, "manual:run2");
    assert_ne!(p1["run_id"], p2["run_id"]);
    ops::join(&state, &auth_b, &json!({"challenge_key": "manual:run2"})).unwrap();
    rebind(&state, &mut auth_b, &token_b);
    let c2 = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "SQLi", "coverage_key": "web:sqli"})).unwrap();
    assert_eq!(c2["won"], true, "{c2}");
    assert_eq!(c2["intent_id"], "intent_1");

    // Run 1's lease is untouched and still held by alice.
    let listed = ops::list_intents(&state, &auth_a, &json!({})).unwrap();
    assert_eq!(listed["intents"][0]["holder"], auth_a.worker_id.clone().unwrap());
    assert_eq!(listed["intents"][0]["leased"], true);
}

#[test]
fn tokens_permissions_expiry_and_revocation() {
    let (_dir, state) = test_state();
    let perms = vec!["read".to_owned()];
    let (doc, plaintext) = tokens::issue(&state, "reader", "", &perms, None).unwrap();
    let auth = tokens::authenticate(&state, &plaintext).unwrap();
    assert!(auth.require("read").is_ok());
    assert_eq!(auth.require("submit").unwrap_err().code, "hive.forbidden");
    // expired token is rejected
    let (expired_doc, expired_plain) = tokens::issue(&state, "old", "", &[], Some(now_secs() - 5.0)).unwrap();
    assert!(tokens::authenticate(&state, &expired_plain).is_none());
    assert_eq!(expired_doc["owner"], "old");
    // revoked token is rejected
    assert!(tokens::revoke(&state, doc["id"].as_str().unwrap()).unwrap());
    assert!(tokens::authenticate(&state, &plaintext).is_none());
    // publish requires the publish permission
    let publish_err = ops::publish_challenge(&state, &auth, &json!({"name": "x", "description": "y"})).unwrap_err();
    assert_eq!(publish_err.code, "hive.forbidden");
}

#[test]
fn ingress_bridge_is_idempotent_and_token_bound() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (auth_b, _) = issue_auth(&state, "bob", &[]);
    publish(&state, &auth_a, "manual:ingress");
    let join = ops::join(&state, &auth_a, &json!({"challenge_key": "manual:ingress"})).unwrap();
    let worker = join["worker_id"].as_str().unwrap().to_owned();
    let run_id = join["run_id"].as_str().unwrap().to_owned();
    rebind(&state, &mut auth_a, &token_a);
    let body = json!({
        "protocol": "muteki-blackboard-v2",
        "request_id": "br-fixed-1",
        "operation": "submit_fact",
        "worker_id": worker,
        "execution_generation": 1,
        "title": "Ingress fact",
        "content": "submitted over HTTP ingress",
    });
    let first = gateway::apply_ingress(&state, &auth_a, &run_id, &worker, &body).unwrap();
    assert_eq!(first["ok"], true);
    assert_eq!(first["fact_id"], "fact_001");
    let second = gateway::apply_ingress(&state, &auth_a, &run_id, &worker, &body).unwrap();
    assert_eq!(first, second, "request_id replay must return the stored receipt");
    let ctx = gateway::apply_ingress(&state, &auth_a, &run_id, &worker, &json!({
        "protocol": "muteki-blackboard-v2", "request_id": "br-ctx-1", "operation": "context",
        "worker_id": worker, "execution_generation": 1,
    })).unwrap();
    assert!(ctx["content"].as_str().unwrap().contains("Ingress fact"));
    let denied = gateway::apply_ingress(&state, &auth_b, &run_id, &worker, &json!({
        "protocol": "muteki-blackboard-v2", "request_id": "br-deny-1", "operation": "context",
        "worker_id": worker, "execution_generation": 1,
    }));
    assert_eq!(denied.unwrap_err().code, "hive.forbidden");
    let bad_proto = gateway::apply_ingress(&state, &auth_a, &run_id, &worker, &json!({"protocol": "nope", "operation": "context"})).unwrap();
    assert_eq!(bad_proto["ok"], false);
}

#[test]
fn mcp_catalogue_exposes_every_tool() {
    let tools = mcp::tool_defs();
    assert_eq!(tools.len(), 16);
    for tool in &tools {
        assert!(tool["name"].as_str().is_some_and(|n| n.starts_with("hive_")));
        assert!(tool["description"].as_str().is_some_and(|d| !d.is_empty()));
        assert_eq!(tool["inputSchema"]["type"], "object");
    }
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in ["hive_publish_challenge", "hive_list_challenges", "hive_join", "hive_claim_intent", "hive_submit_flag"] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }
}
