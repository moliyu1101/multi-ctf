import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { apply as applyPlugin } from "../index.js";
import {
  loadConfig,
  normalizeUrl,
  sanitizeConfig,
  saveConfig,
} from "../lib/config.js";
import { createHiveClient } from "../lib/hive-client.js";
import { buildHiveSystemPrompt } from "../lib/prompt.js";
import { HIVE_TOOL_DEFS } from "../lib/tools.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-muteki-hive-test-"));
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolve(text ? JSON.parse(text) : {});
    });
  });
}

describe("lib/config.js", () => {
  test("normalizeUrl strips /mcp, /hive and trailing slashes", () => {
    assert.equal(normalizeUrl("https://example.com/"), "https://example.com");
    assert.equal(normalizeUrl("https://example.com/mcp"), "https://example.com");
    assert.equal(normalizeUrl("https://example.com/hive/"), "https://example.com");
    assert.equal(normalizeUrl("  http://127.0.0.1:3101/mcp/  "), "http://127.0.0.1:3101");
    assert.equal(normalizeUrl(""), "");
    assert.throws(() => normalizeUrl("ftp://example.com"));
  });

  test("saveConfig persists atomically, preserves token on partial update, supports clearToken and redaction", () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "muteki-hive.json");
      const saved = saveConfig(
        {
          url: "https://hive.example.com/mcp",
          token: "mh_1234567890abcdef",
          agentLabel: "alice-dsh",
          skills: ["web", "REV", "web"],
        },
        { configPath, env: {} },
      );
      assert.equal(saved.url, "https://hive.example.com");
      assert.equal(saved.token, "mh_1234567890abcdef");
      assert.deepEqual(saved.skills, ["web", "rev"]);

      // Partial update with blank token preserves existing secret
      const updated = saveConfig(
        { agentLabel: "alice-2", token: "" },
        { configPath, env: {} },
      );
      assert.equal(updated.agentLabel, "alice-2");
      assert.equal(updated.token, "mh_1234567890abcdef");

      const safe = sanitizeConfig(updated);
      assert.equal(safe.tokenSet, true);
      assert.equal("token" in safe, false);
      assert.equal(safe.tokenPreview, "mh_123...cdef");

      const cleared = saveConfig({ clearToken: true }, { configPath, env: {} });
      assert.equal(cleared.token, "");
      assert.equal(sanitizeConfig(cleared).tokenSet, false);

      // Env fallback when file values are blank
      const withEnv = loadConfig({
        configPath: path.join(dir, "missing.json"),
        env: { HIVE_URL: "https://env.example.com/hive", HIVE_TOKEN: "mh_envtoken123" },
      });
      assert.equal(withEnv.url, "https://env.example.com");
      assert.equal(withEnv.token, "mh_envtoken123");

      // File url wins while blank file token falls back to env token
      const partialEnv = loadConfig({
        configPath,
        env: { HIVE_URL: "https://env.example.com/hive", HIVE_TOKEN: "mh_envtoken123" },
      });
      assert.equal(partialEnv.url, "https://hive.example.com");
      assert.equal(partialEnv.token, "mh_envtoken123");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lib/prompt.js", () => {
  test("returns empty string when disabled or unconfigured and has no double braces when active", () => {
    assert.equal(buildHiveSystemPrompt({ enabled: false, url: "https://a", token: "mh_1", autoInjectPrompt: true }), "");
    assert.equal(buildHiveSystemPrompt({ enabled: true, url: "https://a", token: "", autoInjectPrompt: true }), "");
    const active = buildHiveSystemPrompt({
      enabled: true,
      url: "https://a",
      token: "mh_1",
      autoInjectPrompt: true,
      agentLabel: "txy-dsh",
      skills: ["web", "pwn"],
    });
    assert.match(active, /untrusted_blackboard_data/);
    assert.match(active, /txy-dsh/);
    assert.equal(active.includes("{{"), false);
    assert.equal(active.includes("}}"), false);
  });
});

describe("lib/hive-client.js & index.js integration", () => {
  let server;
  let baseUrl;
  const seenSessions = new Set();
  const seenJoinArgs = [];
  const challenges = [
    {
      challenge_key: "web:ez-ssti",
      run_id: "run_01",
      name: "ez-ssti",
      category: "web",
      status: "active",
      target: "http://10.0.0.1:8080",
      online_count: 2,
    },
  ];

  before(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const send = (code, data, extraHeaders = {}) => {
        res.writeHead(code, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(data));
      };

      if (url.pathname === "/api/hive/v1/health") {
        return send(200, { ok: true, status: "ok" });
      }
      if (url.pathname === "/api/hive/v1/me") {
        if (req.headers.authorization !== "Bearer mh_valid_token") {
          return send(401, { error: "unauthorized" });
        }
        return send(200, { owner: "txy", role: "admin", label: "txy-test" });
      }
      if (url.pathname === "/api/hive/v1/challenges" && req.method === "GET") {
        return send(200, { challenges });
      }
      if (url.pathname === "/api/hive/v1/challenges" && req.method === "POST") {
        const body = await readJson(req);
        const created = {
          challenge_key: `key:${body.name}`,
          run_id: "run_new",
          ...body,
          status: "active",
        };
        challenges.push(created);
        return send(200, { ok: true, challenge: created });
      }
      if (url.pathname === "/api/hive/v1/runs/run_01/summary") {
        return send(200, {
          participants: [{ agent_label: "bee-1", engine: "dsh", status: "online" }],
          intents: [{ intent_id: "intent_1", direction: "Recon", status: "open" }],
          facts: [],
          dead_ends: [],
        });
      }
      if (url.pathname === "/api/hive/v1/challenges/web%3Aez-ssti/attachments") {
        return send(200, { attachments: [{ filename: "app.py", size: 1234 }] });
      }
      if (url.pathname === "/api/hive/v1/runs/run_01/orchestrate" && req.method === "POST") {
        return send(200, { ok: true, added: 1 });
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        if (req.headers.authorization !== "Bearer mh_valid_token") {
          return send(401, { error: "unauthorized" });
        }
        const sid = req.headers["mcp-session-id"];
        const rpc = await readJson(req);
        if (rpc.method === "initialize") {
          return send(
            200,
            {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "muteki-hive", version: "2.1.0" },
              },
            },
            { "mcp-session-id": sid },
          );
        }
        if (rpc.method === "notifications/initialized") {
          res.writeHead(204);
          return res.end();
        }
        if (rpc.method === "tools/list") {
          return send(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: HIVE_TOOL_DEFS.map((t) => ({ name: t.name })) },
          });
        }
        if (rpc.method === "tools/call") {
          seenSessions.add(sid);
          const { name, arguments: args } = rpc.params;
          if (name === "hive_join") {
            seenJoinArgs.push(args);
            return send(200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                isError: false,
                structuredContent: {
                  ok: true,
                  tool: name,
                  sessionId: sid,
                  challenge_key: args.challenge_key,
                  challenge_name: "ez-ssti",
                  run_id: "run_01",
                  worker_id: "w_01",
                  intent: {
                    intent_id: "intent_1",
                    direction: "Check SSTI on /search",
                    reclaim_count: 1,
                    relay_handoff: "Found Jinja2 reflection on ?q=",
                  },
                  args,
                },
                content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }],
              },
            });
          }
          return send(200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              isError: false,
              structuredContent: { ok: true, tool: name, sessionId: sid, args },
              content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }],
            },
          });
        }
      }
      return send(404, { error: "not found" });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test("client isolates Mcp-Session-Id per session, enriches hive_join, and diagnoses server", async () => {
    const client = createHiveClient(() => ({
      enabled: true,
      url: baseUrl,
      token: "mh_valid_token",
      agentLabel: "txy-dsh",
      skills: ["web", "pwn"],
      timeoutMs: 5000,
    }), { hostname: "testbox" });

    const diag = await client.diagnose();
    assert.equal(diag.ok, true);
    assert.equal(diag.mcp.toolCount, 22);
    assert.equal(diag.me.owner, "txy");

    const r1 = await client.callTool("hive_join", { challenge_key: "web:ez-ssti" }, "tab-1");
    const r2 = await client.callTool("hive_join", { challenge_key: "web:ez-ssti" }, "tab-2");
    assert.notEqual(r1.sessionId, r2.sessionId);
    assert.equal(seenSessions.size >= 2, true);
    assert.equal(seenJoinArgs[0].engine, "dsh");
    assert.equal(seenJoinArgs[0].agent_label, "txy-dsh");
    assert.deepEqual(seenJoinArgs[0].skills, ["web", "pwn"]);

    const unconfigured = createHiveClient(() => ({ enabled: true, url: "", token: "", configPath: "/x" }));
    const who = await unconfigured.callTool("hive_whoami", {}, "tab-1");
    assert.equal(who.configured, false);
    await assert.rejects(() => unconfigured.callTool("hive_list_challenges", {}, "tab-1"));
  });

  test("index.js registers 22 tools, prompt section, CSRF-protected auto-join/leave routes, and disposes cleanly", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "muteki-hive.json");
    const tools = new Map();
    const sections = new Map();
    const routes = new Map();
    const cleanups = [];
    const dispatchedPrompts = [];
    const dispatchedFollowups = [];
    let useController = true;

    const mockCtx = {
      tools: {
        register(tool) {
          tools.set(tool.name, tool);
          return () => tools.delete(tool.name);
        },
      },
      get(serviceName) {
        if (serviceName === "systemPrompt") {
          return {
            section(def) {
              sections.set(def.name, def);
              return () => sections.delete(def.name);
            },
          };
        }
        if (serviceName === "webServer") {
          return {
            register(def) {
              routes.set(def.path, def.handler);
              return () => routes.delete(def.path);
            },
          };
        }
        if (serviceName === "sessionController" && useController) {
          return {
            async prompt(req, signal) {
              assert.ok(signal instanceof AbortSignal);
              dispatchedPrompts.push(req);
              return { accepted: true };
            },
          };
        }
        if (serviceName === "agents") {
          return {
            get(sid) {
              return {
                id: sid,
                followup(msg) {
                  dispatchedFollowups.push({ sid, msg });
                },
              };
            },
          };
        }
        return undefined;
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === "function") cleanups.push(dispose);
      },
      inject() {},
    };

    try {
      applyPlugin(mockCtx, { configPath, env: {} });
      assert.equal(tools.size, 22);
      assert.equal(sections.has("muteki-hive:collaboration"), true);
      assert.equal(sections.get("muteki-hive:collaboration").text(), "");
      assert.equal(routes.has("/muteki-hive/csrf"), true);
      assert.equal(routes.has("/muteki-hive/state"), true);
      assert.equal(routes.has("/muteki-hive/config"), true);

      // Start an ephemeral adapter serving the registered web routes
      const uiServer = http.createServer((req, res) => {
        const handler = routes.get(new URL(req.url, "http://127.0.0.1").pathname);
        if (!handler) {
          res.writeHead(404);
          return res.end("not found");
        }
        return handler(req, res);
      });
      await new Promise((resolve) => uiServer.listen(0, "127.0.0.1", resolve));
      const uiBase = `http://127.0.0.1:${uiServer.address().port}`;

      try {
        // CSRF required on POST
        const noCsrf = await fetch(`${uiBase}/muteki-hive/config`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: baseUrl }),
        });
        assert.equal(noCsrf.status, 403);

        const csrfRes = await fetch(`${uiBase}/muteki-hive/csrf`).then((r) => r.json());
        assert.equal(csrfRes.ok, true);
        const csrf = csrfRes.token;

        const saveRes = await fetch(`${uiBase}/muteki-hive/config`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({ url: baseUrl, token: "mh_valid_token", agentLabel: "txy-dsh" }),
        }).then((r) => r.json());
        assert.equal(saveRes.ok, true);
        assert.equal(saveRes.diag.ok, true);
        assert.equal("token" in saveRes.config, false);

        // System prompt should now activate dynamically
        assert.match(sections.get("muteki-hive:collaboration").text(), /Muteki Hive/);

        const stateRes = await fetch(`${uiBase}/muteki-hive/state`).then((r) => r.json());
        assert.equal(stateRes.status, "connected");
        assert.equal(stateRes.challenges.length >= 1, true);

        const detailRes = await fetch(`${uiBase}/muteki-hive/challenge-detail`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({ runId: "run_01", challengeKey: "web:ez-ssti" }),
        }).then((r) => r.json());
        assert.equal(detailRes.ok, true);
        assert.equal(detailRes.attachments.length, 1);

        const pubRes = await fetch(`${uiBase}/muteki-hive/publish`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({ name: "demo-pwn", category: "pwn", description: "stack overflow" }),
        }).then((r) => r.json());
        assert.equal(pubRes.ok, true);

        // One-click auto-join via sessionController.prompt
        const joinRes = await fetch(`${uiBase}/muteki-hive/join`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({
            sessionId: "sess-alpha",
            challengeKey: "web:ez-ssti",
            challengeName: "ez-ssti",
            autoClaim: true,
            autoStart: true,
          }),
        }).then((r) => r.json());
        assert.equal(joinRes.ok, true);
        assert.equal(joinRes.dispatched, true);
        assert.equal(joinRes.dispatchMethod, "sessionController");
        assert.equal(dispatchedPrompts.length, 1);
        assert.equal(dispatchedPrompts[0].sessionId, "sess-alpha");
        assert.match(dispatchedPrompts[0].content[0].text, /不要.*hive_join/);
        assert.match(dispatchedPrompts[0].content[0].text, /relay_handoff/);
        assert.equal(joinRes.binding.challengeKey, "web:ez-ssti");
        assert.equal(joinRes.binding.intent.intentId, "intent_1");

        // State endpoint reflects binding for that exact session only
        const stAlpha = await fetch(`${uiBase}/muteki-hive/state?sessionId=sess-alpha`).then((r) => r.json());
        const stBeta = await fetch(`${uiBase}/muteki-hive/state?sessionId=sess-beta`).then((r) => r.json());
        assert.equal(stAlpha.binding.challengeKey, "web:ez-ssti");
        assert.equal(stBeta.binding, null);

        // Leave clears binding
        const leaveRes = await fetch(`${uiBase}/muteki-hive/leave`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({ sessionId: "sess-alpha" }),
        }).then((r) => r.json());
        assert.equal(leaveRes.ok, true);
        const stAlphaAfter = await fetch(`${uiBase}/muteki-hive/state?sessionId=sess-alpha`).then((r) => r.json());
        assert.equal(stAlphaAfter.binding, null);

        // Fallback dispatch via agent.followup when sessionController is absent
        useController = false;
        const joinFallback = await fetch(`${uiBase}/muteki-hive/join`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({
            sessionId: "sess-beta",
            challengeKey: "web:ez-ssti",
            autoStart: true,
          }),
        }).then((r) => r.json());
        assert.equal(joinFallback.ok, true);
        assert.equal(joinFallback.dispatched, true);
        assert.equal(joinFallback.dispatchMethod, "agent.followup");
        assert.equal(dispatchedFollowups.length, 1);
        assert.equal(dispatchedFollowups[0].sid, "sess-beta");

        // Direct tool execution through registered Cordis tool
        const who = await tools.get("hive_whoami").execute({}, { session: { id: "win-a" } });
        assert.equal(who.ok, true);
        assert.equal(who.tool, "hive_whoami");
      } finally {
        await new Promise((resolve) => uiServer.close(resolve));
      }

      // Disposal cleans up all tools, sections, and routes
      for (const fn of cleanups) fn();
      assert.equal(tools.size, 0);
      assert.equal(sections.size, 0);
      assert.equal(routes.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
