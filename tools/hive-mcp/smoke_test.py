#!/usr/bin/env python3
"""End-to-end smoke test for Muteki Hive (stdlib only).

Usage:
    export HIVE_URL=http://127.0.0.1:3101
    export HIVE_TOKEN=<admin token>          # from <state_dir>/hive/admin-token.txt
    python tools/hive-mcp/smoke_test.py

The script drives the real MCP endpoint (/mcp) and REST gateway exactly like teammates
would: publish a challenge, list it, join with two tokens, claim conflicting leases,
share facts / dead-ends / progress / flags / artifacts, consume SSE, and exercise the
blackboard ingress bridge (including request_id idempotency).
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
         timeout: float = 30.0) -> tuple[int, dict, dict]:
    url = BASE + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw else {}), dict(resp.headers)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {"raw": raw}
        return exc.code, parsed, dict(exc.headers)


_rpc_id = 0


def rpc(token: str, method: str, params: dict | None = None, notify: bool = False) -> dict:
    global _rpc_id
    message: dict = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        message["params"] = params
    if not notify:
        _rpc_id += 1
        message["id"] = _rpc_id
    status, body, _ = http("POST", "/mcp", token, message)
    if notify:
        if status not in (200, 202, 204):
            raise RuntimeError(f"MCP notification {method} -> HTTP {status}: {body}")
        return {}
    if status != 200:
        raise RuntimeError(f"MCP {method} -> HTTP {status}: {body}")
    if "error" in body:
        raise RuntimeError(f"MCP {method} error: {body['error']}")
    return body["result"]


def call(token: str, tool: str, arguments: dict | None = None) -> tuple[bool, dict, str]:
    result = rpc(token, "tools/call", {"name": tool, "arguments": arguments or {}})
    content = result.get("content") or [{}]
    text = content[0].get("text", "") if content else ""
    structured = result.get("structuredContent") or {}
    return bool(result.get("isError")), structured, text


def issue_token(owner: str) -> tuple[str, str]:
    status, body, _ = http("POST", "/api/hive/v1/tokens", ADMIN, {"owner": owner, "label": "smoke"})
    if status != 200 or not body.get("token"):
        raise RuntimeError(f"issue token failed: HTTP {status} {body}")
    return body["token"], body["token_info"]["id"]


def main() -> int:
    if not ADMIN:
        print("ERROR: set HIVE_URL and HIVE_TOKEN (admin token) first")
        return 2
    print(f"Hive smoke test against {BASE}")
    status, body, _ = http("GET", "/api/hive/v1/health")
    check("health", status == 200 and body.get("ok") is True, str(body))

    stamp = str(int(time.time()))
    key = f"smoke:{stamp}"
    token_a, id_a = issue_token("smoke-a")
    token_b, id_b = issue_token("smoke-b")
    created_ids = [id_a, id_b]
    try:
        # --- MCP handshake / tools ---
        init = rpc(token_a, "initialize", {
            "protocolVersion": "2025-03-26", "capabilities": {},
            "clientInfo": {"name": "smoke", "version": "1.0"},
        })
        check("mcp initialize", init.get("serverInfo", {}).get("name") == "muteki-hive", str(init))
        rpc(token_a, "notifications/initialized", notify=True)
        tools = rpc(token_a, "tools/list", {})["tools"]
        names = {t["name"] for t in tools}
        expected = {
            "hive_publish_challenge", "hive_list_challenges", "hive_join", "hive_context",
            "hive_query", "hive_list_intents", "hive_claim_intent", "hive_release_intent",
            "hive_submit_fact", "hive_mark_deadend", "hive_submit_flag",
            "hive_upload_artifact", "hive_read_artifact", "hive_progress", "hive_leave",
            "hive_whoami",
        }
        check("tools/list has 16 Hive tools", expected <= names, f"missing={expected - names}")

        # --- publish (idempotent) ---
        is_err, pub, text = call(token_a, "hive_publish_challenge", {
            "name": f"Smoke Challenge {stamp}",
            "description": "A smoke-test web challenge about SQL injection on /login.",
            "category": "web",
            "target": "http://127.0.0.1:9999",
            "challenge_key": key,
        })
        check("publish_challenge", not is_err and pub.get("created") is True, text)
        run_id = pub.get("run_id", "")
        is_err, pub2, _ = call(token_a, "hive_publish_challenge", {
            "name": f"Smoke Challenge {stamp}",
            "description": "A smoke-test web challenge about SQL injection on /login.",
            "challenge_key": key,
        })
        check("publish is idempotent (same active run)", not is_err and pub2.get("existing") is True and pub2.get("run_id") == run_id, str(pub2))

        # --- list / join ---
        is_err, listing, _ = call(token_b, "hive_list_challenges", {"status": "active"})
        row = next((c for c in listing.get("challenges", []) if c.get("challenge_key") == key), None)
        check("list_challenges sees the new active challenge", not is_err and row is not None, str(listing)[:200])
        is_err, join_a, text = call(token_a, "hive_join", {"challenge_key": key, "agent_label": "alice-claude", "engine": "claude"})
        check("join A", not is_err and join_a.get("worker_id", "").startswith("w_att_"), text[:200])
        worker_a = join_a.get("worker_id", "")
        check("join A returns briefing + context + rules", "SQL injection" in join_a.get("briefing", {}).get("description", "") and "Hive 黑板上下文" in join_a.get("context", "") and len(join_a.get("rules", [])) == 7)
        is_err, join_b, text = call(token_b, "hive_join", {"challenge_key": key, "agent_label": "bob-dsh", "engine": "dsh"})
        check("join B", not is_err and join_b.get("worker_id", "").startswith("w_att_") and join_b.get("worker_id") != worker_a, text[:200])
        worker_b = join_b.get("worker_id", "")
        is_err, join_a2, _ = call(token_a, "hive_join", {"challenge_key": key})
        check("re-join with same token reuses worker", not is_err and join_a2.get("worker_id") == worker_a and join_a2.get("rejoined") is True, str(join_a2)[:160])

        # --- intents / leases ---
        is_err, claim_a, _ = call(token_a, "hive_claim_intent", {"new_direction": "SQLi on /login username parameter", "coverage_key": "web:sqli:/login"})
        check("claim new direction (A wins)", not is_err and claim_a.get("won") is True and claim_a.get("intent_id") == "intent_1", str(claim_a))
        is_err, claim_b_same_cov, _ = call(token_b, "hive_claim_intent", {"new_direction": "Try SQLi on login form", "coverage_key": "web:sqli:/login"})
        held = (claim_b_same_cov.get("held_by") or {}).get("worker_id")
        check("same coverage_key rejected with holder", not is_err and claim_b_same_cov.get("won") is False and held == worker_a, str(claim_b_same_cov))
        is_err, claim_b_direct, _ = call(token_b, "hive_claim_intent", {"intent_id": "intent_1"})
        check("claiming A's intent rejected with holder", not is_err and claim_b_direct.get("won") is False and (claim_b_direct.get("held_by") or {}).get("worker_id") == worker_a, str(claim_b_direct))
        is_err, renew_a, _ = call(token_a, "hive_claim_intent", {"intent_id": "intent_1"})
        check("re-claim by holder renews lease", not is_err and renew_a.get("won") is True, str(renew_a))
        is_err, claim_b2, _ = call(token_b, "hive_claim_intent", {"new_direction": "XSS in search page", "coverage_key": "web:xss:/search"})
        check("B claims a different direction", not is_err and claim_b2.get("won") is True and claim_b2.get("intent_id") == "intent_2", str(claim_b2))
        is_err, intents_b, _ = call(token_b, "hive_list_intents", {})
        mine = [i["intent_id"] for i in intents_b.get("intents", []) if i.get("mine")]
        check("list_intents shows holders and mine", not is_err and mine == ["intent_2"] and len(intents_b.get("intents", [])) == 2, str(intents_b)[:300])

        # --- artifacts / facts / dead-ends / progress ---
        is_err, art, text = call(token_a, "hive_upload_artifact", {"content": "sqlmap -u http://127.0.0.1:9999/login --data 'user=admin' --dump\n-> dumped users table", "note": "sqlmap output"})
        check("upload_artifact", not is_err and art.get("artifact_id", "").startswith("art_"), text[:200])
        artifact_id = art.get("artifact_id", "")
        is_err, read, text = call(token_b, "hive_read_artifact", {"id": artifact_id, "offset": 0, "length": 20})
        check("read_artifact slice", not is_err and read.get("content", "").startswith("sqlmap -u") and read.get("truncated") is True, str(read)[:200])
        is_err, fact, text = call(token_a, "hive_submit_fact", {
            "title": "Login form is injectable via username",
            "content": "user=admin' -- bypasses the password check; sqlmap dumped the users table.",
            "evidence_artifact": artifact_id,
            "enables": "dump flags table with sqlmap --tables",
        })
        check("submit_fact", not is_err and fact.get("fact_seq", 0) > 0 and fact.get("fact_id") == "fact_001", text[:200])
        is_err, fact_dup, _ = call(token_a, "hive_submit_fact", {
            "title": "Login form is injectable via username",
            "content": "user=admin' -- bypasses the password check; sqlmap dumped the users table.",
        })
        check("duplicate fact deduplicated", not is_err and fact_dup.get("fact_seq") == fact.get("fact_seq"), str(fact_dup)[:200])
        is_err, dead, text = call(token_b, "hive_mark_deadend", {"reason": "No SSTI in the search parameter", "tested": "{{7*7}} and ${7*7} in q=", "observed": "literal text reflected, no evaluation"})
        check("mark_deadend", not is_err and dead.get("seq", 0) > 0, text[:200])
        is_err, prog, _ = call(token_a, "hive_progress", {"summary": "Confirmed SQLi on /login, dumped users", "next_step": "Dump flags table"})
        check("progress", not is_err and prog.get("worker_id") == worker_a, str(prog)[:200])

        # --- context / query ---
        is_err, ctx, text = call(token_b, "hive_context", {})
        ctx_text = ctx.get("text", "")
        check("context includes fact, dead-end, progress, lease holder",
              not is_err and "Login form is injectable" in ctx_text and "No SSTI in the search parameter" in ctx_text
              and "Confirmed SQLi on /login" in ctx_text and "intent_1" in ctx_text and "alice-claude" in ctx_text,
              ctx_text[:400])
        is_err, q_facts, _ = call(token_b, "hive_query", {"type": "fact"})
        check("query facts", not is_err and len(q_facts.get("items", [])) == 1 and q_facts["items"][0]["id"] == "fact_001", str(q_facts)[:200])
        is_err, q_one, _ = call(token_b, "hive_query", {"id": "fact_001"})
        check("query by id", not is_err and q_one.get("item", {}).get("fact_seq") == fact.get("fact_seq"), str(q_one)[:200])
        is_err, q_search, _ = call(token_b, "hive_query", {"type": "event", "search": "sql", "limit": 5})
        check("query events with search", not is_err and q_search.get("total", 0) >= 1, str(q_search)[:200])

        # --- SSE: subscribe, then trigger a progress event from B and read it ---
        sse_url = f"{BASE}/api/hive/v1/runs/{run_id}/events?token={token_b}&after=0"
        sse_kinds: list[str] = []
        sse_ok = False
        try:
            req = urllib.request.Request(sse_url, headers={"Accept": "text/event-stream"})
            with urllib.request.urlopen(req, timeout=10) as stream:
                call(token_b, "hive_progress", {"summary": "testing SSE stream", "next_step": "none"})
                deadline = time.time() + 8
                while time.time() < deadline:
                    line = stream.readline().decode("utf-8", "replace").strip()
                    if line.startswith("event:"):
                        sse_kinds.append(line.split(":", 1)[1].strip())
                        if "progress" in sse_kinds:
                            sse_ok = True
                            break
        except Exception as exc:  # noqa: BLE001
            print(f"  (sse read stopped: {exc})")
        check("SSE streams events (fact/dead_end/progress)", sse_ok and "fact" in sse_kinds, f"kinds={sse_kinds}")

        # --- flags ---
        flag = f"flag{{smoke_{stamp}}}"
        is_err, flag_res, text = call(token_a, "hive_submit_flag", {"flag": flag})
        check("submit_flag solves the run", not is_err and flag_res.get("solved") is True and flag_res.get("duplicate") is False, text[:200])
        is_err, flag_dup, _ = call(token_b, "hive_submit_flag", {"flag": flag})
        check("duplicate flag not double counted", not is_err and flag_dup.get("duplicate") is True, str(flag_dup)[:200])
        is_err, listing2, _ = call(token_a, "hive_list_challenges", {"status": "solved"})
        solved_row = next((c for c in listing2.get("challenges", []) if c.get("challenge_key") == key), None)
        check("challenge listed as solved with flag", solved_row is not None and flag in solved_row.get("flags", []), str(listing2)[:200])
        is_err, join_closed, _ = call(token_b, "hive_join", {"challenge_key": key})
        check("joining a closed challenge is refused", is_err, str(join_closed)[:160])

        # --- leave / release ---
        is_err, leave_b, _ = call(token_b, "hive_leave", {"handoff": "XSS direction still open"})
        check("leave releases leases", not is_err and "intent_2" in leave_b.get("released_intents", []), str(leave_b)[:200])
        is_err, leave_a, _ = call(token_a, "hive_leave", {"handoff": "flag submitted"})
        check("leave A", not is_err and "intent_1" in leave_a.get("released_intents", []), str(leave_a)[:200])

        # --- REST summary + ingress bridge (blackboard.py remote mode) ---
        status, summary, _ = http("GET", f"/api/hive/v1/runs/{run_id}/summary", token_b)
        check("REST run summary", status == 200 and summary.get("run", {}).get("solved") is True
              and len(summary.get("facts", [])) == 1 and len(summary.get("participants", [])) == 2, str(summary)[:200])

        is_err, join_a3, _ = call(token_a, "hive_join", {"challenge_key": key})
        # challenge is closed now -> expected refusal; ingress needs an active run, so publish a fresh one for ingress
        is_err, pub3, _ = call(token_a, "hive_publish_challenge", {
            "name": f"Smoke Ingress {stamp}", "description": "ingress bridge test", "challenge_key": f"smoke-ing:{stamp}",
        })
        run3 = pub3.get("run_id", "")
        is_err, join3, _ = call(token_a, "hive_join", {"challenge_key": f"smoke-ing:{stamp}"})
        worker3 = join3.get("worker_id", "")
        ingress_body = {
            "protocol": "muteki-blackboard-v2", "request_id": f"br-smoke-{stamp}",
            "operation": "submit_fact", "worker_id": worker3, "execution_generation": 1,
            "title": "Ingress fact", "content": "fact submitted through the HTTP ingress bridge",
        }
        status, ing1, _ = http("POST", f"/api/hive/v1/runs/{run3}/workers/{worker3}/ingress", token_a, ingress_body)
        status2, ing2, _ = http("POST", f"/api/hive/v1/runs/{run3}/workers/{worker3}/ingress", token_a, ingress_body)
        check("ingress submit_fact ok + idempotent replay",
              status == 200 and ing1.get("ok") is True and ing1.get("fact_id") == "fact_001" and ing1 == ing2,
              f"{ing1} / {ing2}")
        status, ing_ctx, _ = http("POST", f"/api/hive/v1/runs/{run3}/workers/{worker3}/ingress", token_a, {
            "protocol": "muteki-blackboard-v2", "request_id": f"br-smoke-ctx-{stamp}",
            "operation": "context", "worker_id": worker3, "execution_generation": 1,
        })
        check("ingress context returns blackboard text", status == 200 and ing_ctx.get("ok") is True and "Ingress fact" in ing_ctx.get("content", ""), str(ing_ctx)[:200])
        status, ing_denied, _ = http("POST", f"/api/hive/v1/runs/{run3}/workers/{worker3}/ingress", token_b, {
            "protocol": "muteki-blackboard-v2", "request_id": f"br-smoke-deny-{stamp}",
            "operation": "context", "worker_id": worker3, "execution_generation": 1,
        })
        check("ingress rejects a token bound to another worker", status == 403, f"{status} {ing_denied}")
        call(token_a, "hive_leave", {"handoff": "done"})

        # --- auth ---
        status, _, _ = http("GET", "/api/hive/v1/challenges")
        check("missing token -> 401", status == 401, str(status))
        status, _, _ = http("GET", "/api/hive/v1/challenges", "mh_invalid_token_000000000000")
        check("invalid token -> 401", status == 401, str(status))
        status, me, _ = http("GET", "/api/hive/v1/me", token_a)
        check("me shows owner", status == 200 and me.get("token", {}).get("owner") == "smoke-a", str(me)[:200])
    finally:
        for tid in created_ids:
            http("POST", f"/api/hive/v1/tokens/{tid}/revoke", ADMIN)
    print(f"\n{PASSED} passed, {len(FAILURES)} failed")
    if FAILURES:
        print("FAILED: " + ", ".join(FAILURES))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
