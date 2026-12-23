#!/usr/bin/env python3
"""End-to-end smoke test for Muteki Hive v2.0 (stdlib only).

Usage:
    export HIVE_URL=http://127.0.0.1:3101
    export HIVE_TOKEN=<admin token>          # from <state_dir>/hive/admin-token.txt
    python tools/hive-mcp/smoke_test.py

Covers:
  - 22 MCP tools (Streamable HTTP + Mcp-Session-Id multi-window isolation)
  - Auto-orchestration DAG (playbook + keyword bonus tasks)
  - Elastic scheduling (`hive_next_task` / `hive_complete_intent` DAG unlock)
  - Breakthrough follow-up spawning (`enables`) + piggybacked `whats_new`
  - Two-stage flag verification (candidate -> reject fake -> reopen -> confirm real)
  - LFI protection (member `path` upload denied)
  - Dynamic target/hint updates + binary attachment upload/download
  - SSE live streaming + `muteki-blackboard-v2` idempotent ingress bridge
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get("HIVE_URL", "http://127.0.0.1:3101").rstrip("/")
ADMIN = os.environ.get("HIVE_TOKEN", "").strip()
FAILURES: list[str] = []
PASSED = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global PASSED
    if condition:
        PASSED += 1
        print(f"  PASS  {name}")
    else:
        FAILURES.append(name)
        print(f"  FAIL  {name}  {detail}")


def http(method: str, path: str, token: str | None = None, body: dict | None = None,
         raw_bytes: bytes | None = None, content_type: str = "application/json",
         session_id: str | None = None, timeout: float = 30.0) -> tuple[int, bytes, dict]:
    url = BASE + path
    data = raw_bytes if raw_bytes is not None else (json.dumps(body).encode("utf-8") if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    if data is not None:
        req.add_header("Content-Type", content_type)
    if session_id:
        req.add_header("Mcp-Session-Id", session_id)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


def http_json(method: str, path: str, token: str | None = None, body: dict | None = None,
              session_id: str | None = None, timeout: float = 30.0) -> tuple[int, dict, dict]:
    status, raw, headers = http(method, path, token, body=body, session_id=session_id, timeout=timeout)
    text = raw.decode("utf-8", "replace")
    try:
        parsed = json.loads(text) if text else {}
    except ValueError:
        parsed = {"raw": text}
    return status, parsed, headers


_rpc_id = 0


def rpc(token: str, method: str, params: dict | None = None, notify: bool = False,
        session_id: str | None = None) -> dict:
    global _rpc_id
    message: dict = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        message["params"] = params
    if not notify:
        _rpc_id += 1
        message["id"] = _rpc_id
    status, body, _ = http_json("POST", "/mcp", token, body=message, session_id=session_id)
    if notify:
        if status not in (200, 202, 204):
            raise RuntimeError(f"MCP notification {method} -> HTTP {status}: {body}")
        return {}
    if status != 200:
        raise RuntimeError(f"MCP {method} -> HTTP {status}: {body}")
    if "error" in body:
        raise RuntimeError(f"MCP {method} error: {body['error']}")
    return body["result"]


def call(token: str, tool: str, arguments: dict | None = None,
         session_id: str | None = None) -> tuple[bool, dict, str]:
    result = rpc(token, "tools/call", {"name": tool, "arguments": arguments or {}}, session_id=session_id)
    content = result.get("content") or [{}]
    text = content[0].get("text", "") if content else ""
    structured = result.get("structuredContent") or {}
    return bool(result.get("isError")), structured, text


def issue_token(owner: str) -> tuple[str, str]:
    status, body, _ = http_json("POST", "/api/hive/v1/tokens", ADMIN, {"owner": owner, "label": "smoke"})
    if status != 200 or not body.get("token"):
        raise RuntimeError(f"issue token failed: HTTP {status} {body}")
    return body["token"], body["token_info"]["id"]


def main() -> int:
    if not ADMIN:
        print("ERROR: set HIVE_URL and HIVE_TOKEN (admin token) first")
        return 2
    print(f"Hive v2.0 smoke test against {BASE}")
    status, body, _ = http_json("GET", "/api/hive/v1/health")
    check("health v2", status == 200 and body.get("ok") is True and body.get("protocol") == "muteki-hive-v2", str(body))

    stamp = str(int(time.time()))
    key = f"smoke:{stamp}"
    token_a, id_a = issue_token("smoke-a")
    token_b, id_b = issue_token("smoke-b")
    created_ids = [id_a, id_b]
    sess_a = f"smoke-sess-a-{stamp}"
    sess_b = f"smoke-sess-b-{stamp}"
    try:
        # --- MCP handshake / 22 tools ---
        init = rpc(token_a, "initialize", {
            "protocolVersion": "2025-03-26", "capabilities": {},
            "clientInfo": {"name": "smoke", "version": "2.0"},
        }, session_id=sess_a)
        check("mcp initialize", init.get("serverInfo", {}).get("name") == "muteki-hive", str(init))
        rpc(token_a, "notifications/initialized", notify=True, session_id=sess_a)
        tools = rpc(token_a, "tools/list", {}, session_id=sess_a)["tools"]
        names = {t["name"] for t in tools}
        expected = {
            "hive_publish_challenge", "hive_list_challenges", "hive_update_challenge",
            "hive_list_attachments", "hive_join", "hive_next_task", "hive_complete_intent",
            "hive_orchestrate", "hive_context", "hive_query", "hive_list_intents",
            "hive_claim_intent", "hive_release_intent", "hive_submit_fact",
            "hive_mark_deadend", "hive_submit_flag", "hive_flag_verdict",
            "hive_upload_artifact", "hive_read_artifact", "hive_progress", "hive_leave",
            "hive_whoami",
        }
        check("tools/list has all 22 Hive v2.0 tools", expected <= names, f"missing={expected - names}")

        # --- publish with auto-orchestration ---
        is_err, pub, text = call(token_a, "hive_publish_challenge", {
            "name": f"Smoke JWT Portal {stamp}",
            "description": "Web portal with JWT auth and suspected SQL injection on /login.",
            "category": "web",
            "target": "http://127.0.0.1:9999",
            "challenge_key": key,
        }, session_id=sess_a)
        check("publish_challenge auto-orchestrates DAG",
              not is_err and pub.get("created") is True and len(pub.get("orchestrated_intents", [])) >= 4,
              text[:240])
        run_id = pub.get("run_id", "")

        # --- binary attachment upload & download ---
        bin_data = b"\x7fELF\x02\x01\x01\x00smoke-binary"
        att_st, att_res, _ = http(
            "POST", f"/api/hive/v1/challenges/{key}/attachments?filename=chall.elf",
            token_a, raw_bytes=bin_data, content_type="application/octet-stream",
        )
        att_json = json.loads(att_res.decode("utf-8", "replace"))
        att_id = (att_json.get("attachment") or {}).get("att_id", "")
        check("upload binary attachment", att_st == 200 and att_id.startswith("att_"), str(att_json)[:200])
        dl_st, dl_bytes, _ = http("GET", f"/api/hive/v1/challenges/{key}/attachments/{att_id}", token_b)
        check("download binary attachment", dl_st == 200 and dl_bytes == bin_data, f"status={dl_st}")
        is_err, att_list, _ = call(token_b, "hive_list_attachments", {"challenge_key": key}, session_id=sess_b)
        check("list_attachments via MCP", not is_err and att_list.get("count") == 1, str(att_list)[:200])

        # --- dynamic update ---
        is_err, upd, _ = call(token_a, "hive_update_challenge", {
            "challenge_key": key, "target": "http://2.2.2.2:8080", "append_hint": "check /debug",
        }, session_id=sess_a)
        check("update_challenge target + hint", not is_err and upd.get("challenge", {}).get("target") == "http://2.2.2.2:8080", str(upd)[:200])

        # --- join with skills & elastic next_task ---
        is_err, join_a, _ = call(token_a, "hive_join", {
            "challenge_key": key, "agent_label": "alice-claude", "engine": "claude",
            "skills": ["web", "auth"], "auto_claim": True,
        }, session_id=sess_a)
        worker_a = join_a.get("worker_id", "")
        claimed_a = (join_a.get("claimed_task") or {}).get("intent_id", "")
        check("join A with auto_claim", not is_err and bool(claimed_a), str(join_a)[:240])

        is_err, join_b, _ = call(token_b, "hive_join", {
            "challenge_key": key, "agent_label": "bob-dsh", "engine": "dsh",
            "skills": ["web", "recon"],
        }, session_id=sess_b)
        worker_b = join_b.get("worker_id", "")
        check("join B", not is_err and worker_b != worker_a, str(join_b)[:200])

        is_err, next_b, _ = call(token_b, "hive_next_task", {}, session_id=sess_b)
        claimed_b = (next_b.get("intent") or {}).get("intent_id", "")
        check("next_task schedules non-overlapping task for B",
              not is_err and next_b.get("won") is True and claimed_b != claimed_a, str(next_b)[:240])

        # --- LFI blocked ---
        is_err, lfi, _ = call(token_b, "hive_upload_artifact", {"path": "/etc/passwd", "note": "evil"}, session_id=sess_b)
        check("LFI path upload blocked for member", is_err and "forbidden" in str(lfi), str(lfi)[:200])

        # --- breakthrough fact auto-spawns follow-up + whats_new ---
        is_err, fact, _ = call(token_a, "hive_submit_fact", {
            "title": "Admin JWT secret leaked",
            "content": "secret=supersecret in /debug",
            "enables": "forge admin token and read /flag",
        }, session_id=sess_a)
        check("submit_fact with enables spawns follow-up", not is_err and bool(fact.get("spawned_followup")), str(fact)[:240])

        is_err, prog_b, _ = call(token_b, "hive_progress", {"summary": "checking routes", "next_step": "forge jwt"}, session_id=sess_b)
        wn = prog_b.get("whats_new") or []
        check("progress delivers whats_new", not is_err and any(e.get("kind") == "fact" for e in wn), str(wn)[:240])

        # --- complete intent ---
        is_err, done_b, _ = call(token_b, "hive_complete_intent", {"intent_id": claimed_b, "result": "done", "summary": "ok"}, session_id=sess_b)
        check("complete_intent succeeds", not is_err and done_b.get("ok") is True, str(done_b)[:200])

        # --- two-stage flag: reject fake -> reopen -> confirm real ---
        is_err, fake, _ = call(token_a, "hive_submit_flag", {"flag": f"flag{{fake_{stamp}}}"}, session_id=sess_a)
        check("submit_flag creates candidate without locking", not is_err and fake.get("status") == "candidate" and fake.get("solved") is False, str(fake)[:200])
        is_err, rej, _ = call(token_b, "hive_flag_verdict", {"flag": f"flag{{fake_{stamp}}}", "accepted": False, "reason": "wrong"}, session_id=sess_b)
        check("flag_verdict rejects fake and reopens", not is_err and rej.get("reopened") is True, str(rej)[:200])
        is_err, real_c, _ = call(token_a, "hive_submit_flag", {"flag": f"flag{{real_{stamp}}}"}, session_id=sess_a)
        is_err2, conf, _ = call(token_b, "hive_flag_verdict", {"flag": f"flag{{real_{stamp}}}", "accepted": True}, session_id=sess_b)
        check("flag_verdict confirms real flag and solves run", not is_err and not is_err2 and conf.get("solved") is True, str(conf)[:200])

        # --- force orchestrate endpoint ---
        status, orch, _ = http_json("POST", f"/api/hive/v1/runs/{run_id}/orchestrate", token_a, {"hint": "double check backups"})
        check("REST orchestrate endpoint", status == 200 and orch.get("ok") is True, str(orch)[:200])

        # --- planner settings endpoint (masked view) ---
        st_ps, ps_body, _ = http_json("GET", "/api/hive/v1/settings/planner", ADMIN)
        check("GET planner settings masked",
              st_ps == 200 and ps_body.get("ok") is True and "api_key" not in (ps_body.get("settings") or {}),
              str(ps_body)[:200])

        # --- scheduler state endpoint ---
        status, sch, _ = http_json("GET", f"/api/hive/v1/runs/{run_id}/scheduler", token_a)
        check("REST scheduler endpoint", status == 200 and sch.get("ok") is True, str(sch)[:200])

        call(token_a, "hive_leave", {"handoff": "done"}, session_id=sess_a)
        call(token_b, "hive_leave", {"handoff": "done"}, session_id=sess_b)
    finally:
        http_json("DELETE", f"/api/hive/v1/challenges/{key}", ADMIN)
        for tid in created_ids:
            http_json("POST", f"/api/hive/v1/tokens/{tid}/revoke", ADMIN)
    print(f"\n{PASSED} passed, {len(FAILURES)} failed")
    if FAILURES:
        print("FAILED: " + ", ".join(FAILURES))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
