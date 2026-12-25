//! Unit tests for the Hive v2.0 layer (security hardening, auto-orchestration,
//! fault-tolerant watchdog/reclamation, capability-aware scheduling, two-stage flags,
//! session isolation, dynamic updates, attachments, and `whats_new`).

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
            "description": "Find the SQL injection on /login and bypass JWT auth to recover the flag.",
            "category": "web",
            "target": "http://127.0.0.1:9999",
            "challenge_key": key,
            "auto_orchestrate": false,
        }),
    )
    .expect("publish")
}

fn rebind(state: &Arc<AppState>, auth: &mut HiveAuth, plaintext: &str) {
    let sid = auth.session_id.clone();
    *auth = tokens::authenticate(state, plaintext).expect("re-authenticate");
    auth.session_id = sid;
}

#[test]
fn full_manual_collaboration_flow_with_two_stage_flags() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);

    let published = publish(&state, &auth_a, "manual:test-web");
    assert_eq!(published["created"], true);
    let run_id = published["run_id"].as_str().unwrap().to_owned();
    let again = publish(&state, &auth_a, "manual:test-web");
    assert_eq!(again["existing"], true);
    assert_eq!(again["run_id"], run_id);

    let join_a = ops::join(
        &state,
        &auth_a,
        &json!({"challenge_key": "manual:test-web", "agent_label": "alice-claude", "engine": "claude", "skills": ["web", "exploit"]}),
    )
    .unwrap();
    let worker_a = join_a["worker_id"].as_str().unwrap().to_owned();
    assert!(worker_a.starts_with("w_att_"));
    assert!(join_a["context"].as_str().unwrap().contains("<untrusted_blackboard_data>"));
    rebind(&state, &mut auth_a, &token_a);

    let join_b = ops::join(
        &state,
        &auth_b,
        &json!({"challenge_key": "manual:test-web", "agent_label": "bob-dsh", "engine": "dsh", "skills": ["web", "auth"]}),
    )
    .unwrap();
    let worker_b = join_b["worker_id"].as_str().unwrap().to_owned();
    assert_ne!(worker_a, worker_b);
    rebind(&state, &mut auth_b, &token_b);

    // Re-join reuses worker
    let rejoin = ops::join(&state, &auth_a, &json!({"challenge_key": "manual:test-web"})).unwrap();
    assert_eq!(rejoin["worker_id"], worker_a);
    assert_eq!(rejoin["rejoined"], true);

    // Lease conflict detection
    let claim_a = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "SQLi on /login", "coverage_key": "web:sqli:/login"})).unwrap();
    assert_eq!(claim_a["won"], true);
    let clash = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "login sqli again", "coverage_key": "web:sqli:/login"})).unwrap();
    assert_eq!(clash["won"], false);
    assert_eq!(clash["held_by"]["worker_id"], worker_a);

    // B claims another direction
    let claim_b = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "XSS in search", "coverage_key": "web:xss:/search"})).unwrap();
    assert_eq!(claim_b["won"], true);

    // Artifact + fact with breakthrough `enables` auto-spawns a follow-up task
    let art = ops::upload_artifact(&state, &auth_a, &json!({"content": "sqlmap dumped users table", "note": "sqlmap output"})).unwrap();
    let artifact_id = art["artifact_id"].as_str().unwrap().to_owned();
    let read = ops::read_artifact(&state, &auth_b, &json!({"id": artifact_id, "offset": 0, "length": 7})).unwrap();
    assert_eq!(read["content"], "sqlmap ");
    assert_eq!(read["truncated"], true);

    let fact = ops::submit_fact(
        &state,
        &auth_a,
        &json!({
            "title": "Login injectable via username",
            "content": "user=admin' -- bypasses password check",
            "evidence_artifact": artifact_id,
            "enables": "dump the flags table from sqlite",
        }),
    )
    .unwrap();
    assert_eq!(fact["fact_id"], "fact_001");
    assert!(fact["spawned_followup"].is_object(), "breakthrough enables must auto-spawn follow-up intent");

    // `whats_new` delivers A's fact & follow-up task to B automatically
    let dead = ops::mark_deadend(&state, &auth_b, &json!({"reason": "No SSTI in search", "tested": "{{7*7}}", "observed": "literal text"})).unwrap();
    assert_eq!(dead["ok"], true);
    let wn = dead["whats_new"].as_array().unwrap();
    assert!(wn.iter().any(|e| e["kind"] == "fact"), "B should receive A's fact in whats_new: {wn:?}");

    // Two-stage flag verification: fake flag does NOT lock the challenge!
    let fake = ops::submit_flag(&state, &auth_a, &json!({"flag": "flag{fake_hallucination}"})).unwrap();
    assert_eq!(fake["status"], "candidate");
    assert_eq!(fake["solved"], false);
    let run_still_open = ops::get_run(&state, &run_id).unwrap();
    assert_eq!(run_still_open["solved"], false);
    assert_eq!(run_still_open["status"], "running");

    // Reject false positive -> recorded as dead end, cannot resubmit same fake flag
    let rej = ops::flag_verdict(
        &state,
        &auth_b,
        &json!({"flag": "flag{fake_hallucination}", "accepted": false, "reason": "wrong on scoreboard"}),
        None,
    )
    .unwrap();
    assert_eq!(rej["accepted"], false);
    assert_eq!(rej["reopened"], true);
    let resub = ops::submit_flag(&state, &auth_a, &json!({"flag": "flag{fake_hallucination}"}));
    assert_eq!(resub.unwrap_err().code, "hive.flag_rejected_previously");

    // Real flag submitted -> confirmed -> solves & closes run
    let real_cand = ops::submit_flag(&state, &auth_a, &json!({"flag": "flag{real_win}"})).unwrap();
    assert_eq!(real_cand["status"], "candidate");
    let confirmed = ops::flag_verdict(
        &state,
        &auth_a,
        &json!({"flag": "flag{real_win}", "accepted": true}),
        None,
    )
    .unwrap();
    assert_eq!(confirmed["solved"], true);
    let run = ops::get_run(&state, &run_id).unwrap();
    assert_eq!(run["solved"], true);
    assert_eq!(run["status"], "solved");
    let closed = ops::join(&state, &auth_b, &json!({"challenge_key": "manual:test-web"}));
    assert_eq!(closed.unwrap_err().code, "hive.challenge_closed");
}

#[test]
fn auto_orchestrate_dag_and_capability_scheduling() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);

    // Publish with auto_orchestrate = true (default) and keywords (sql injection + jwt)
    let published = ops::publish_challenge(
        &state,
        &auth_a,
        &json!({
            "name": "JWT Portal",
            "description": "Web portal with JWT auth and suspected SQL injection.",
            "category": "web",
            "target": "http://127.0.0.1:8080",
            "challenge_key": "auto:jwt-portal",
        }),
    )
    .unwrap();
    let run_id = published["run_id"].as_str().unwrap().to_owned();
    let created = published["orchestrated_intents"].as_array().unwrap();
    assert!(created.len() >= 5, "should create playbook + keyword bonus tasks: {created:?}");

    // Join with skills and auto_claim
    let join_a = ops::join(
        &state,
        &auth_a,
        &json!({"challenge_key": "auto:jwt-portal", "engine": "claude", "skills": ["web", "auth"], "auto_claim": true}),
    )
    .unwrap();
    rebind(&state, &mut auth_a, &token_a);
    let claimed_id = join_a["claimed_task"]["intent_id"].as_str().unwrap().to_owned();
    assert!(!claimed_id.is_empty(), "auto_claim should assign a top-scoring task");

    // Completing intent_1 (recon) unlocks downstream injection task
    ops::join(&state, &auth_b, &json!({"challenge_key": "auto:jwt-portal", "engine": "codex", "skills": ["web", "recon"]})).unwrap();
    rebind(&state, &mut auth_b, &token_b);
    let sch_before = orchestrator::scheduler_state(&state, &run_id).unwrap();
    assert!(sch_before["blocked_by_dag"].as_u64().unwrap() >= 1, "DAG should block dependent tasks initially: {sch_before}");

    if claimed_id != "intent_1" {
        let _ = ops::claim_intent(&state, &auth_b, &json!({"intent_id": "intent_1"})).unwrap();
        let done = orchestrator::complete_intent(&state, &auth_b, &json!({"intent_id": "intent_1", "result": "done", "summary": "enumerated routes"})).unwrap();
        assert!(!done["unlocked_intents"].as_array().unwrap().is_empty(), "completing intent_1 should unlock injection task");
    } else {
        let done = orchestrator::complete_intent(&state, &auth_a, &json!({"intent_id": "intent_1", "result": "done", "summary": "enumerated routes"})).unwrap();
        assert!(!done["unlocked_intents"].as_array().unwrap().is_empty(), "completing intent_1 should unlock injection task");
    }
}

#[test]
fn watchdog_reclaims_offline_worker_and_supports_relay_and_reconnect() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);
    let published = publish(&state, &auth_a, "manual:watchdog");
    let run_id = published["run_id"].as_str().unwrap().to_owned();

    let ja = ops::join(&state, &auth_a, &json!({"challenge_key": "manual:watchdog", "agent_label": "alice-claude", "engine": "claude"})).unwrap();
    let wid_a = ja["worker_id"].as_str().unwrap().to_owned();
    rebind(&state, &mut auth_a, &token_a);
    let _jb = ops::join(&state, &auth_b, &json!({"challenge_key": "manual:watchdog", "agent_label": "bob-codex", "engine": "codex"})).unwrap();
    rebind(&state, &mut auth_b, &token_b);

    let claimed = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "deep heap analysis", "coverage_key": "pwn:heap"})).unwrap();
    let iid = claimed["intent_id"].as_str().unwrap().to_owned();
    ops::progress(&state, &auth_a, &json!({"summary": "found UAF in delete()", "next_step": "leak libc base"})).unwrap();

    // Simulate Alice going silent past offline threshold
    let mut pa = state.store.get(COLL_PARTICIPANTS, &wid_a).unwrap().unwrap();
    pa["last_seen"] = json!(now_secs() - offline_secs() - 60.0);
    state.store.put(COLL_PARTICIPANTS, &wid_a, &pa).unwrap();

    // Watchdog marks Alice offline and reclaims her lease with handoff context
    orchestrator::watchdog_tick(&state);
    let pa_after = state.store.get(COLL_PARTICIPANTS, &wid_a).unwrap().unwrap();
    assert_eq!(pa_after["status"], "offline");

    // Bob calls hive_next_task -> immediately wins the reclaimed task with Alice's relay handoff!
    let relay = orchestrator::next_task(&state, &auth_b, &json!({})).unwrap();
    assert_eq!(relay["won"], true);
    assert_eq!(relay["intent"]["intent_id"], iid);
    assert_eq!(relay["intent"]["reclaim_count"], 1);
    let handoff = relay["intent"]["relay_handoff"].as_str().unwrap();
    assert!(handoff.contains("found UAF in delete()"), "{handoff}");

    // Alice reconnects later -> auto-resurrected seamlessly without re-joining
    let prog = ops::progress(&state, &auth_a, &json!({"summary": "back online", "next_step": "check board"})).unwrap();
    assert_eq!(prog["ok"], true);
    let pa_revived = state.store.get(COLL_PARTICIPANTS, &wid_a).unwrap().unwrap();
    assert_eq!(pa_revived["status"], "active");
    let _ = run_id;
}

#[test]
fn lfi_path_upload_blocked_for_members() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "member", &["publish", "join", "submit", "read"]);
    publish(&state, &auth_a, "manual:lfi");
    ops::join(&state, &auth_a, &json!({"challenge_key": "manual:lfi"})).unwrap();
    rebind(&state, &mut auth_a, &token_a);

    let err = ops::upload_artifact(&state, &auth_a, &json!({"path": "/etc/passwd", "note": "evil"})).unwrap_err();
    assert_eq!(err.code, "hive.forbidden");

    let (mut admin_auth, admin_tok) = issue_auth(&state, "admin", &["admin"]);
    ops::join(&state, &admin_auth, &json!({"challenge_key": "manual:lfi"})).unwrap();
    rebind(&state, &mut admin_auth, &admin_tok);
    let err2 = ops::upload_artifact(&state, &admin_auth, &json!({"path": "../secret.txt"})).unwrap_err();
    assert_eq!(err2.code, "hive.forbidden");
}

#[test]
fn mcp_sessions_isolate_multiple_windows_and_switch_cleans_up() {
    let (_dir, state) = test_state();
    let (base_auth, token) = issue_auth(&state, "multi", &[]);
    publish(&state, &base_auth, "manual:c1");
    publish(&state, &base_auth, "manual:c2");

    let mut win1 = tokens::authenticate(&state, &token).unwrap().with_session(Some("sess-win-1".into()));
    let mut win2 = tokens::authenticate(&state, &token).unwrap().with_session(Some("sess-win-2".into()));

    let j1 = ops::join(&state, &win1, &json!({"challenge_key": "manual:c1", "agent_label": "win1"})).unwrap();
    let j2 = ops::join(&state, &win2, &json!({"challenge_key": "manual:c2", "agent_label": "win2"})).unwrap();
    assert_ne!(j1["worker_id"], j2["worker_id"]);
    rebind(&state, &mut win1, &token);
    rebind(&state, &mut win2, &token);

    // Writing a fact in window 1 lands ONLY on challenge c1, window 2 ONLY on c2
    ops::submit_fact(&state, &win1, &json!({"title": "Fact C1", "content": "belongs to c1"})).unwrap();
    ops::submit_fact(&state, &win2, &json!({"title": "Fact C2", "content": "belongs to c2"})).unwrap();
    let ctx1 = ops::context(&state, &win1, &json!({})).unwrap();
    let ctx2 = ops::context(&state, &win2, &json!({})).unwrap();
    assert!(ctx1["text"].as_str().unwrap().contains("Fact C1"));
    assert!(!ctx1["text"].as_str().unwrap().contains("Fact C2"));
    assert!(ctx2["text"].as_str().unwrap().contains("Fact C2"));
    assert!(!ctx2["text"].as_str().unwrap().contains("Fact C1"));

    // Window 1 switches to c2 -> old worker on c1 is marked switched
    ops::join(&state, &win1, &json!({"challenge_key": "manual:c2"})).unwrap();
    let old_w1 = state.store.get(COLL_PARTICIPANTS, j1["worker_id"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(old_w1["status"], "switched");
}

#[test]
fn dynamic_update_and_binary_attachments_work() {
    let (_dir, state) = test_state();
    let (auth, _tok) = issue_auth(&state, "cap", &[]);
    publish(&state, &auth, "manual:dyn");

    let upd = ops::update_challenge(
        &state,
        &auth,
        &json!({"challenge_key": "manual:dyn", "target": "http://5.6.7.8:1234", "append_hint": "check robots.txt"}),
    )
    .unwrap();
    assert_eq!(upd["challenge"]["target"], "http://5.6.7.8:1234");
    assert!(upd["challenge"]["description"].as_str().unwrap().contains("check robots.txt"));

    let raw_bin: Vec<u8> = vec![0x7f, b'E', b'L', b'F', 0x02, 0x01, 0x01, 0x00];
    let saved = ops::save_attachment(&state, &auth, "manual:dyn", "../evil/chall.elf", "application/octet-stream", &raw_bin).unwrap();
    let att_id = saved["attachment"]["att_id"].as_str().unwrap().to_owned();
    assert_eq!(saved["attachment"]["filename"], "chall.elf");

    let listed = ops::list_attachments(&state, &auth, &json!({"challenge_key": "manual:dyn"})).unwrap();
    assert_eq!(listed["count"], 1);
    let (fname, _ct, bytes) = ops::load_attachment_bytes(&state, &auth, "manual:dyn", &att_id).unwrap();
    assert_eq!(fname, "chall.elf");
    assert_eq!(bytes, raw_bin);
}

#[test]
fn leases_are_scoped_per_run() {
    let (_dir, state) = test_state();
    let (mut auth_a, token_a) = issue_auth(&state, "alice", &[]);
    let (mut auth_b, token_b) = issue_auth(&state, "bob", &[]);
    publish(&state, &auth_a, "manual:run1");
    ops::join(&state, &auth_a, &json!({"challenge_key": "manual:run1"})).unwrap();
    rebind(&state, &mut auth_a, &token_a);
    let c1 = ops::claim_intent(&state, &auth_a, &json!({"new_direction": "SQLi", "coverage_key": "web:sqli"})).unwrap();
    assert_eq!(c1["won"], true);

    publish(&state, &auth_b, "manual:run2");
    ops::join(&state, &auth_b, &json!({"challenge_key": "manual:run2"})).unwrap();
    rebind(&state, &mut auth_b, &token_b);
    let c2 = ops::claim_intent(&state, &auth_b, &json!({"new_direction": "SQLi", "coverage_key": "web:sqli"})).unwrap();
    assert_eq!(c2["won"], true, "{c2}");
}

#[test]
fn tokens_permissions_expiry_and_revocation() {
    let (_dir, state) = test_state();
    let perms = vec!["read".to_owned()];
    let (doc, plaintext) = tokens::issue(&state, "reader", "", &perms, None).unwrap();
    let auth = tokens::authenticate(&state, &plaintext).unwrap();
    assert!(auth.require("read").is_ok());
    assert_eq!(auth.require("submit").unwrap_err().code, "hive.forbidden");
    let (_expired_doc, expired_plain) = tokens::issue(&state, "old", "", &[], Some(now_secs() - 5.0)).unwrap();
    assert!(tokens::authenticate(&state, &expired_plain).is_none());
    assert!(tokens::revoke(&state, doc["id"].as_str().unwrap()).unwrap());
    assert!(tokens::authenticate(&state, &plaintext).is_none());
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
    let second = gateway::apply_ingress(&state, &auth_a, &run_id, &worker, &body).unwrap();
    assert_eq!(first, second, "request_id replay must return the stored receipt");
    let denied = gateway::apply_ingress(&state, &auth_b, &run_id, &worker, &json!({
        "protocol": "muteki-blackboard-v2", "request_id": "br-deny-1", "operation": "context",
        "worker_id": worker, "execution_generation": 1,
    }));
    assert_eq!(denied.unwrap_err().code, "hive.forbidden");
}

#[test]
fn mcp_catalogue_exposes_all_22_tools() {
    let tools = mcp::tool_defs();
    assert_eq!(tools.len(), 22);
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    for expected in [
        "hive_publish_challenge",
        "hive_list_challenges",
        "hive_update_challenge",
        "hive_list_attachments",
        "hive_join",
        "hive_next_task",
        "hive_complete_intent",
        "hive_orchestrate",
        "hive_flag_verdict",
        "hive_submit_flag",
    ] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }
}

#[test]
fn planner_settings_persist_mask_and_extract_json() {
    let (_dir, state) = test_state();
    let (admin, _) = issue_auth(&state, "admin", &["admin"]);
    let (member, _) = issue_auth(&state, "bob", &["publish", "join", "submit", "read"]);

    // Non-admin cannot modify planner settings.
    let denied = settings::save_planner(&state, &member, &json!({"enabled": true}));
    assert_eq!(denied.unwrap_err().code, "hive.forbidden");

    // Save config with secret key & custom offline timeout.
    let saved = settings::save_planner(
        &state,
        &admin,
        &json!({
            "enabled": true,
            "provider": "deepseek",
            "api_format": "openai",
            "base_url": "https://api.deepseek.com/v1",
            "model": "deepseek-reasoner",
            "api_key": "sk-1234567890abcdef",
            "offline_secs": 120,
        }),
    )
    .unwrap();
    assert_eq!(saved["ready"], true);
    assert_eq!(saved["settings"]["has_api_key"], true);
    assert_eq!(saved["settings"]["api_key_masked"], "sk-1***cdef");
    assert!(saved["settings"].get("api_key").is_none(), "plaintext key must never leak");
    assert_eq!(offline_secs_for(&state), 120.0);

    // Updating another field with blank api_key preserves the stored secret.
    settings::save_planner(&state, &admin, &json!({"model": "deepseek-chat", "api_key": ""})).unwrap();
    let (eff, src) = settings::effective_planner(&state);
    assert_eq!(src, "store");
    assert_eq!(eff.api_key, "sk-1234567890abcdef");
    assert_eq!(eff.model, "deepseek-chat");

    // Extract JSON array from reasoning model <think>...</think> + markdown fences.
    let raw = "<think>let me analyze this carefully...</think>\n```json\n[{\"goal\":\"check jwt\",\"priority\":\"high\"}]\n```";
    let parsed = settings::extract_json_array(raw).unwrap();
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0]["goal"], "check jwt");
}

#[test]
fn publish_options_max_participants_and_delete_challenge() {
    let (_dir, state) = test_state();
    let (admin, _) = issue_auth(&state, "admin", &["admin"]);
    let (a, _) = issue_auth(&state, "alice", &[]);
    let (b, _) = issue_auth(&state, "bob", &[]);

    let pub_res = ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "Limited Room",
            "description": "Only 1 concurrent worker allowed.",
            "category": "misc",
            "challenge_key": "manual:limited",
            "orchestrate_mode": "none",
            "max_participants": 1,
        }),
    )
    .unwrap();
    assert_eq!(pub_res["orchestrated_intents"].as_array().unwrap().len(), 0);
    assert_eq!(pub_res["max_participants"], 1);

    ops::join(&state, &a, &json!({"challenge_key": "manual:limited"})).unwrap();
    let full = ops::join(&state, &b, &json!({"challenge_key": "manual:limited"}));
    assert_eq!(full.unwrap_err().code, "hive.run_full");

    // Member cannot delete; admin can.
    assert_eq!(ops::delete_challenge(&state, &a, "manual:limited").unwrap_err().code, "hive.forbidden");
    let del = ops::delete_challenge(&state, &admin, "manual:limited").unwrap();
    assert_eq!(del["deleted"], true);
    assert!(ops::get_challenge(&state, "manual:limited").is_err());
}

#[test]
fn platform_directive_persists_replays_and_flag_verdict_emits_solved() {
    let (_dir, state) = test_state();
    let (admin, _) = issue_auth(&state, "captain", &["admin"]);
    let (member, _) = issue_auth(&state, "txy", &["publish", "join", "submit", "read"]);
    let pub_res = publish(&state, &admin, "manual:dir-test");
    let run_id = pub_res["run_id"].as_str().unwrap().to_owned();
    let join = ops::join(&state, &member, &json!({"challenge_key": "manual:dir-test", "agent_label": "txy-dsh"})).unwrap();
    let worker_id = join["worker_id"].as_str().unwrap().to_owned();

    // Send targeted steer directive & broadcast stop directive.
    let d1 = ops::send_directive(
        &state,
        &admin,
        &run_id,
        &json!({
            "action": "steer",
            "message": "Switch to diffpatch API",
            "target_worker_id": worker_id,
        }),
    )
    .unwrap();
    assert_eq!(d1["ok"], true);
    assert_eq!(d1["directive"]["action"], "steer");
    assert_eq!(d1["directive"]["target_worker_id"], worker_id);

    let d2 = ops::send_directive(&state, &admin, &run_id, &json!({"action": "stop"})).unwrap();
    assert_eq!(d2["directive"]["action"], "stop");
    assert!(!d2["directive"]["message"].as_str().unwrap().is_empty());

    let replay = state.hive.replay(&run_id, 0);
    assert!(replay.iter().any(|ev| ev["kind"] == "platform_directive" && ev["data"]["action"] == "steer"));
    assert!(replay.iter().any(|ev| ev["kind"] == "platform_directive" && ev["data"]["action"] == "stop"));

    let sum = ops::run_summary(&state, &admin, &run_id).unwrap();
    assert_eq!(sum["directives"].as_array().unwrap().len(), 2);
    assert!(sum["latest_event_id"].as_u64().unwrap() >= 2);

    // Flag verdict emits flag_confirmed with solved=true.
    let after_id = state.hive.latest_event_id();
    let v = ops::flag_verdict(
        &state,
        &admin,
        &json!({"flag": "flag{bidirectional-ok}", "accepted": true}),
        Some(&run_id),
    )
    .unwrap();
    assert_eq!(v["solved"], true);
    let post = state.hive.replay(&run_id, after_id);
    assert!(post.iter().any(|ev| ev["kind"] == "flag_confirmed" && ev["data"]["solved"] == true));
}

#[test]
fn autopilot_heartbeat_queue_ranking_and_remote_control() {
    let (_dir, state) = test_state();
    let (admin, _) = issue_auth(&state, "captain", &["admin"]);
    let (alice, _) = issue_auth(&state, "alice", &["publish", "join", "submit", "read"]);
    let (bob, _) = issue_auth(&state, "bob", &["publish", "join", "submit", "read"]);

    // Publish challenges with different priorities, auto_dispatch, and categories.
    ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "Normal Old Web",
            "description": "d",
            "category": "web",
            "challenge_key": "ap:web-normal",
            "orchestrate_mode": "none",
            "priority": "normal",
        }),
    )
    .unwrap();
    ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "High Pwn",
            "description": "d",
            "category": "pwn",
            "challenge_key": "ap:pwn-high",
            "orchestrate_mode": "none",
            "priority": "high",
        }),
    )
    .unwrap();
    ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "Urgent Rev",
            "description": "d",
            "category": "rev",
            "challenge_key": "ap:rev-urgent",
            "orchestrate_mode": "none",
            "priority": "urgent",
        }),
    )
    .unwrap();
    ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "Manual Only",
            "description": "d",
            "category": "misc",
            "challenge_key": "ap:manual-only",
            "orchestrate_mode": "none",
            "priority": "urgent",
            "auto_dispatch": false,
        }),
    )
    .unwrap();
    let pending_pub = ops::publish_challenge(
        &state,
        &admin,
        &json!({
            "name": "Pending Flag Web",
            "description": "d",
            "category": "web",
            "challenge_key": "ap:web-pending",
            "orchestrate_mode": "none",
            "priority": "high",
        }),
    )
    .unwrap();
    let pending_run = pending_pub["run_id"].as_str().unwrap().to_owned();
    let mut pr = ops::get_run(&state, &pending_run).unwrap();
    pr["candidate_flags"] = json!(["flag{maybe}"]);
    state.store.put("runs", &pending_run, &pr).unwrap();

    // Join one bee on ap:pwn-high to verify max_bees_per_challenge=1 filters it out.
    ops::join(&state, &bob, &json!({"challenge_key": "ap:pwn-high"})).unwrap();

    // Alice heartbeats with skip_pending_flag=true
    let hb = ops::autopilot_heartbeat(
        &state,
        &alice,
        &json!({
            "node_id": "dsh-alice-pc",
            "label": "alice-pc",
            "engine": "dsh",
            "max_concurrent": 2,
            "priority_strategy": "least_bees",
            "skip_pending_flag": true,
            "active_challenges": [],
        }),
    )
    .unwrap();
    let queue_keys: Vec<&str> = hb["recommended_queue"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["challenge_key"].as_str())
        .collect();
    assert_eq!(queue_keys, vec!["ap:rev-urgent", "ap:pwn-high", "ap:web-normal"]);
    assert_eq!(hb["free_slots"], 2);

    // Filter max_bees_per_challenge=1 excludes ap:pwn-high
    let hb_cap = ops::autopilot_heartbeat(
        &state,
        &alice,
        &json!({
            "node_id": "dsh-alice-pc",
            "max_concurrent": 2,
            "max_bees_per_challenge": 1,
            "skip_pending_flag": true,
            "exclude_keys": ["ap:rev-urgent"],
        }),
    )
    .unwrap();
    let cap_keys: Vec<&str> = hb_cap["recommended_queue"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["challenge_key"].as_str())
        .collect();
    assert_eq!(cap_keys, vec!["ap:web-normal"]);

    // Strategy newest vs least_bees when priorities match
    let hb_newest = ops::autopilot_heartbeat(
        &state,
        &alice,
        &json!({
            "node_id": "dsh-alice-pc",
            "priority_strategy": "newest",
            "skip_pending_flag": false,
        }),
    )
    .unwrap();
    let newest_keys: Vec<&str> = hb_newest["recommended_queue"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["challenge_key"].as_str())
        .collect();
    assert_eq!(newest_keys[0], "ap:rev-urgent");
    assert_eq!(newest_keys[1], "ap:web-pending");
    assert_eq!(newest_keys[2], "ap:pwn-high");

    // Non-owner member cannot control alice's node.
    assert_eq!(
        ops::control_autopilot_node(&state, &bob, "dsh-alice-pc", &json!({"paused": true}))
            .unwrap_err()
            .code,
        "hive.forbidden"
    );
    // Admin can remotely pause and change max_concurrent.
    let ctrl = ops::control_autopilot_node(
        &state,
        &admin,
        "dsh-alice-pc",
        &json!({"paused": true, "max_concurrent": 4}),
    )
    .unwrap();
    assert_eq!(ctrl["node"]["desired_version"], 1);
    let hb2 = ops::autopilot_heartbeat(
        &state,
        &alice,
        &json!({"node_id": "dsh-alice-pc", "applied_control_version": 0}),
    )
    .unwrap();
    assert_eq!(hb2["remote_control"]["version"], 1);
    assert_eq!(hb2["remote_control"]["paused"], true);
    assert_eq!(hb2["remote_control"]["max_concurrent"], 4);

    // Listing nodes returns cluster summary.
    let list = ops::list_autopilot_nodes(&state, &bob).unwrap();
    assert_eq!(list["summary"]["online_nodes"], 1);
    assert_eq!(list["summary"]["total_nodes"], 1);
    assert_eq!(list["summary"]["active_challenges_count"], 5);

    // Owner can update auto_dispatch via update_challenge.
    ops::update_challenge(
        &state,
        &admin,
        &json!({"challenge_key": "ap:manual-only", "auto_dispatch": true, "priority": "low"}),
    )
    .unwrap();
    let hb3 = ops::autopilot_heartbeat(&state, &alice, &json!({"node_id": "dsh-alice-pc"})).unwrap();
    assert!(
        hb3["recommended_queue"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["challenge_key"] == "ap:manual-only" && r["priority"] == "low")
    );

    // Non-owner cannot delete; owner can delete.
    assert_eq!(
        ops::delete_autopilot_node(&state, &bob, "dsh-alice-pc")
            .unwrap_err()
            .code,
        "hive.forbidden"
    );
    let del = ops::delete_autopilot_node(&state, &alice, "dsh-alice-pc").unwrap();
    assert_eq!(del["deleted"], true);
}

#[test]
fn log_upsert_and_one_click_zip_and_batch_export() {
    let (_dir, state) = test_state();
    let (admin, _) = issue_auth(&state, "captain", &["admin"]);
    let (member, _) = issue_auth(&state, "txy", &["publish", "join", "submit", "read"]);
    let pub_res = publish(&state, &admin, "manual:export-zip-test");
    let run_id = pub_res["run_id"].as_str().unwrap().to_owned();

    // Upload the same reasoning JSONL twice -> upsert replaces old snapshot, no duplicate.
    let v1 = br#"{"type":"session","id":"s1","note":"old"}"#;
    let r1 = ops::save_attachment(
        &state,
        &member,
        "manual:export-zip-test",
        "reasoning-log-txy-1234.jsonl",
        "application/x-ndjson",
        v1,
    )
    .unwrap();
    assert_eq!(r1["replaced"], false);
    assert_eq!(r1["attachment"]["id"], r1["attachment"]["att_id"]);

    let v2 = b"{\"type\":\"session\",\"id\":\"s1\",\"note\":\"latest\"}\n{\"type\":\"assistant/message\",\"reasoning\":\"DEEP_COT\"}\n";
    let r2 = ops::save_attachment(
        &state,
        &member,
        "manual:export-zip-test",
        "reasoning-log-txy-1234.jsonl",
        "application/x-ndjson",
        v2,
    )
    .unwrap();
    assert_eq!(r2["replaced"], true);

    ops::save_attachment(
        &state,
        &member,
        "manual:export-zip-test",
        "transcript-txy-1234.md",
        "text/markdown",
        b"# Full Conversation\nGot the flag via diffpatch!\n",
    )
    .unwrap();

    // challenge_row exposes accurate log counts.
    let list = ops::list_challenges(&state, &admin, &json!({"status": "all"})).unwrap();
    let row = list["challenges"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["challenge_key"] == "manual:export-zip-test")
        .unwrap();
    assert_eq!(row["log_count"], 2);
    assert_eq!(row["jsonl_log_count"], 1);
    assert_eq!(row["attachments"], 2);

    // Merged JSONL export parses line-by-line and passes trailing SHA256 integrity.
    let (_, ct, jsonl_bytes) =
        ops::export_challenge(&state, &admin, "manual:export-zip-test", "jsonl").unwrap();
    assert!(ct.contains("ndjson"));
    let jsonl_text = String::from_utf8(jsonl_bytes).unwrap();
    assert!(jsonl_text.contains("DEEP_COT"));
    assert!(!jsonl_text.contains("\"note\":\"old\""));
    let lines: Vec<&str> = jsonl_text.trim().lines().collect();
    let last: Value = serde_json::from_str(lines.last().unwrap()).unwrap();
    assert_eq!(last["type"], "hive/integrity");
    use sha2::Digest;
    let body = format!("{}\n", lines[..lines.len() - 1].join("\n"));
    let expected_sha = format!("{:x}", sha2::Sha256::digest(body.as_bytes()));
    assert_eq!(last["sha256"], expected_sha);

    // Single-challenge ZIP bundle contains merged files, raw logs, and SHA256SUMS.txt.
    let (_, zip_ct, zip_bytes) =
        ops::export_challenge(&state, &admin, "manual:export-zip-test", "zip").unwrap();
    assert_eq!(zip_ct, "application/zip");
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).unwrap();
    let names: Vec<String> = (0..archive.len())
        .map(|i| archive.by_index(i).unwrap().name().to_owned())
        .collect();
    assert!(names.contains(&"00-merged-reasoning.jsonl".to_owned()));
    assert!(names.contains(&"01-merged-conversation.md".to_owned()));
    assert!(names.contains(&"02-archive.json".to_owned()));
    assert!(names.contains(&"raw/reasoning-log-txy-1234.jsonl".to_owned()));
    assert!(names.contains(&"raw/transcript-txy-1234.md".to_owned()));
    assert!(names.contains(&"SHA256SUMS.txt".to_owned()));

    // Mark solved and test batch export ZIP.
    ops::flag_verdict(
        &state,
        &admin,
        &json!({"flag": "flag{export-zip-ok}", "accepted": true}),
        Some(&run_id),
    )
    .unwrap();
    let (_, batch_bytes) = ops::export_batch_zip(&state, &admin, "solved").unwrap();
    let mut batch = zip::ZipArchive::new(std::io::Cursor::new(batch_bytes)).unwrap();
    let bnames: Vec<String> = (0..batch.len())
        .map(|i| batch.by_index(i).unwrap().name().to_owned())
        .collect();
    assert!(bnames.contains(&"INDEX.md".to_owned()));
    assert!(bnames.contains(&"SHA256SUMS.txt".to_owned()));
    assert!(bnames.iter().any(|n| n.ends_with("/00-merged-reasoning.jsonl")));
}
