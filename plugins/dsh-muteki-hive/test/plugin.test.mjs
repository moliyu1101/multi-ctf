import crypto from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, before, describe, test } from "node:test";

import { apply as applyPlugin } from "../index.js";
import { createAutopilotEngine, rankCandidateChallenges } from "../lib/autopilot.js";
import {
  isTranscriptFilename,
  pullChallengeAttachments,
  safeFilename,
  splitAttachments,
} from "../lib/attachments.js";
import { createCcbBackupClient } from "../lib/ccb-backup.js";
import {
  loadConfig,
  normalizeBackupUrl,
  normalizeUrl,
  sanitizeConfig,
  saveConfig,
} from "../lib/config.js";
import {
  buildEvidenceBundle,
  decompressMultiFrameZstd,
  normalizeSessionEvents,
  renderEvidenceJsonl,
  renderEvidenceMarkdown,
  saveEvidenceBundleToDisk,
} from "../lib/export.js";
import { createHiveClient } from "../lib/hive-client.js";
import { buildHiveSystemPrompt } from "../lib/prompt.js";
import { createRealtimeBridge } from "../lib/realtime.js";
import { HIVE_TOOL_DEFS } from "../lib/tools.js";
import { createChallengeStarter, enableSessionAgentTeam } from "../lib/web-routes.js";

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

      // Backup config preserves password on partial update and redacts in sanitizeConfig
      assert.equal(normalizeBackupUrl("http://ccb.local/ccb/"), "http://ccb.local/ccb");
      const withBackup = saveConfig(
        { backup: { enabled: true, url: "http://ccb.local/ccb/", username: "admin", password: "secret-password", autoSync: true } },
        { configPath, env: {} },
      );
      assert.equal(withBackup.backup.password, "secret-password");
      const updBackup = saveConfig(
        { backup: { username: "admin2", password: "" } },
        { configPath, env: {} },
      );
      assert.equal(updBackup.backup.username, "admin2");
      assert.equal(updBackup.backup.password, "secret-password");
      const safeBackup = sanitizeConfig(updBackup);
      assert.equal(safeBackup.backup.passwordSet, true);
      assert.equal("password" in safeBackup.backup, false);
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
          challenge: {
            challenge_key: "web:ez-ssti",
            name: "ez-ssti",
            category: "web",
            target: "http://10.0.0.1:8080",
            status: "solved",
          },
          run: {
            run_id: "run_01",
            status: "solved",
            solved: true,
            confirmed_flags: ["flag{demo-solved}"],
            candidate_flags: [],
          },
          participants: [{ agent_label: "bee-1", engine: "dsh", status: "online" }],
          intents: [{ intent_id: "intent_1", direction: "Recon", status: "open" }],
          facts: [{ fact_id: "fact_001", title: "SSTI confirmed", content: "{{7*7}} => 49" }],
          dead_ends: [],
          directives: [],
        });
      }
      if (url.pathname === "/api/hive/v1/runs/run_01/events/poll") {
        return send(200, {
          ok: true,
          run_id: "run_01",
          status: "active",
          solved: false,
          confirmed_flags: [],
          candidate_flags: [],
          latest_id: 0,
          events: [],
        });
      }
      if (url.pathname === "/api/hive/v1/runs/run_01/directive" && req.method === "POST") {
        const body = await readJson(req);
        return send(200, {
          ok: true,
          directive: { directive_id: "dir_1", run_id: "run_01", from: "txy", ...body },
        });
      }
      if (url.pathname === "/api/hive/v1/challenges/web%3Aez-ssti/attachments" && req.method === "GET") {
        return send(200, { attachments: [{ filename: "app.py", size: 1234 }] });
      }
      if (url.pathname === "/api/hive/v1/challenges/web%3Aez-ssti/attachments" && req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const filename = url.searchParams.get("filename") || "transcript.md";
        return send(200, { ok: true, id: "att_tx_1", filename, size: bodyText.length });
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

        // Upload transcript to Hive platform attachments
        const upRes = await fetch(`${uiBase}/muteki-hive/upload-transcript`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
          body: JSON.stringify({
            sessionId: "sess-alpha",
            runId: "run_01",
            challengeKey: "web:ez-ssti",
          }),
        }).then((r) => r.json());
        assert.equal(upRes.ok, true);
        assert.match(upRes.filename, /^transcript-.*\.md$/);
        assert.equal(upRes.attachment.id, "att_tx_1");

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

  test("realtime bridge auto-cancels on solved/stop, honors targeted directives, and deduplicates", async () => {
    const cancelled = [];
    const dispatched = [];
    const markedSolved = [];
    const mockClient = {
      pollEvents: async () => ({ ok: true, events: [], latest_id: 0, solved: false }),
      markBindingSolved: (sid, flag) => markedSolved.push({ sid, flag }),
    };

    const bridge = createRealtimeBridge({
      ctx: {},
      client: mockClient,
      getConfig: () => ({ autoStopOnSolved: true, notifyOnCandidateFlag: true, agentLabel: "txy-dsh" }),
      dispatchMessage: async (_ctx, sid, text) => dispatched.push({ sid, text }),
      cancelSession: async (_ctx, sid) => cancelled.push(sid),
      enableSse: false,
      pollIntervalMs: 60000,
      stopDelayMs: 0,
    });

    try {
      bridge.watchSession("sess-1", {
        runId: "run_01",
        challengeKey: "web:ez-ssti",
        challengeName: "ez-ssti",
        workerId: "w_txy",
      });

      // Directive targeting a different worker must be ignored.
      await bridge.handleEventForTest("sess-1", {
        id: 10,
        kind: "platform_directive",
        data: { directive_id: "d_other", action: "stop", target_worker_id: "w_mac", message: "stop mac only" },
      });
      assert.equal(cancelled.length, 0);

      // Targeted steer cancels & dispatches steer message.
      await bridge.handleEventForTest("sess-1", {
        id: 11,
        kind: "platform_directive",
        data: { directive_id: "d_steer", action: "steer", target_worker_id: "w_txy", from: "captain", message: "check diffpatch" },
      });
      assert.equal(cancelled.length, 1);
      assert.match(dispatched[0].text, /转向指令.*check diffpatch/);

      // Broadcast flag_confirmed(solved=true) cancels & notifies once (deduped on repeat).
      await bridge.handleEventForTest("sess-1", {
        id: 12,
        kind: "flag_confirmed",
        data: { flag: "flag{abc}", solved: true },
      });
      await bridge.handleEventForTest("sess-1", {
        id: 13,
        kind: "flag_confirmed",
        data: { flag: "flag{abc}", solved: true },
      });
      assert.equal(cancelled.length, 2);
      assert.equal(markedSolved.length, 1);
      assert.equal(markedSolved[0].flag, "flag{abc}");
      assert.match(dispatched[1].text, /flag\{abc\}.*已自动中断/);
      assert.equal(bridge.getNotifications("sess-1").length, 2);
    } finally {
      bridge.disposeAll();
    }
  });

  test("export module builds complete Markdown/JSON evidence with SHA256 digest", () => {
    const bundle = buildEvidenceBundle({
      sessionId: "sess-ev",
      challengeKey: "web:ez-ssti",
      binding: { challengeKey: "web:ez-ssti", challengeName: "ez-ssti", runId: "run_01", solved: true },
      summary: {
        challenge: { name: "ez-ssti", challenge_key: "web:ez-ssti", category: "web", target: "http://10.0.0.1:8080" },
        run: { run_id: "run_01", status: "solved", solved: true, confirmed_flags: ["flag{ev-ok}"] },
        participants: [{ agent_label: "txy-dsh", engine: "dsh", node: "win", status: "left", handoff: "done" }],
        facts: [{ fact_id: "fact_001", title: "RCE ok", content: "cat /flag -> flag{ev-ok}" }],
        dead_ends: [{ reason: "SQLi not present" }],
        directives: [{ action: "stop", from: "captain", message: "solved stop" }],
      },
      sessionLog: {
        sessionId: "sess-ev",
        cwd: "C:\\ctf\\ez-ssti",
        events: [
          { type: "session/title", data: { title: "ez-ssti solve" } },
          { type: "user/message", seq: 1, time: 1798081543000, data: { source: { kind: "user" }, content: [{ type: "text", text: "Solve ez-ssti" }] } },
          { type: "tool/call", seq: 2, time: 1798081550000, data: { callId: "c1", name: "bash", arguments: "{\"cmd\":\"curl http://10.0.0.1:8080\"}" } },
          { type: "tool/result", seq: 3, time: 1798081552000, data: { message: { toolCallId: "c1", content: [{ type: "text", text: "flag{ev-ok}" }] } } },
          { type: "assistant/message", seq: 4, time: 1798081555000, data: { message: { content: [{ type: "text", text: "Got flag{ev-ok}" }] } } },
        ],
      },
    });

    assert.equal(bundle.conversation.length, 4);
    assert.match(bundle.integrity.digest, /^[0-9a-f]{64}$/);
    const md = renderEvidenceMarkdown(bundle);
    assert.match(md, /# CTF 完整模型推理与解题证据日志：ez-ssti/);
    assert.match(md, /flag\{ev-ok\}/);
    assert.match(md, /RCE ok/);
    assert.match(md, /SQLi not present/);
    assert.match(md, /平台双向指令记录/);
    assert.match(md, /完整性摘要 \(SHA256\)/);
  });

  test("attachments manager filters transcripts, sanitizes filenames, and dedupes by sha256", async () => {
    const dir = makeTempDir();
    try {
      assert.equal(safeFilename("../../evil\\pwn:bin"), "pwn_bin");
      const { challengeAttachments, transcriptAttachments } = splitAttachments([
        { id: "a1", filename: "vuln.elf" },
        { id: "a2", filename: "transcript-txy-1234.md" },
      ]);
      assert.equal(challengeAttachments.length, 1);
      assert.equal(transcriptAttachments.length, 1);

      const payload = Buffer.from("ELF-FAKE-BINARY");
      const sha = crypto.createHash("sha256").update(payload).digest("hex");
      let downloads = 0;
      const mockClient = {
        downloadAttachmentBytes: async () => {
          downloads += 1;
          return { bytes: payload, contentType: "application/octet-stream" };
        },
      };

      const first = await pullChallengeAttachments({
        client: mockClient,
        challengeKey: "pwn:demo",
        targetDir: dir,
        attachments: [
          { id: "a1", filename: "../vuln.elf", sha256: sha },
          { id: "a2", filename: "transcript-txy-1234.md" },
        ],
      });
      assert.equal(first.files.length, 1);
      assert.equal(first.files[0].filename, "vuln.elf");
      assert.equal(first.files[0].skipped, false);
      assert.equal(downloads, 1);

      // Second pull skips download when SHA256 matches
      const second = await pullChallengeAttachments({
        client: mockClient,
        challengeKey: "pwn:demo",
        targetDir: dir,
        attachments: [{ id: "a1", filename: "vuln.elf", sha256: sha }],
      });
      assert.equal(second.files[0].skipped, true);
      assert.equal(downloads, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ccb backup client logs in, creates/updates challenge, and uploads attachments without duplicating", async () => {
    const ccbChallenges = [];
    const uploadedFiles = [];
    const ccbServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const send = (code, data) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (u.pathname === "/ccb/api/auth/login" && req.method === "POST") {
        const b = await readJson(req);
        if (b.username !== "admin" || b.password !== "pw") return send(401, { error: "bad creds" });
        return send(200, { token: "ccb_tok_1", user: { username: "admin", role: "admin" } });
      }
      if (req.headers.authorization !== "Bearer ccb_tok_1") return send(401, { error: "unauthorized" });
      if (u.pathname === "/ccb/api/auth/me") return send(200, { user: { username: "admin", role: "admin" } });
      if (u.pathname === "/ccb/api/challenges" && req.method === "GET") return send(200, { challenges: ccbChallenges });
      if (u.pathname === "/ccb/api/admin/challenges" && req.method === "POST") {
        const b = await readJson(req);
        const doc = { id: ccbChallenges.length + 1, ...b, attachments: [] };
        ccbChallenges.push(doc);
        return send(200, { challenge: doc });
      }
      if (u.pathname.match(/^\/ccb\/api\/admin\/challenges\/\d+$/) && req.method === "PATCH") {
        const id = Number(u.pathname.split("/").pop());
        const b = await readJson(req);
        const found = ccbChallenges.find((c) => c.id === id);
        Object.assign(found, b);
        return send(200, { challenge: found });
      }
      if (u.pathname.match(/^\/ccb\/api\/admin\/challenges\/\d+\/attachments$/) && req.method === "POST") {
        const id = Number(u.pathname.split("/")[5]);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const buf = Buffer.concat(chunks);
        const fname = u.searchParams.get("filename");
        const found = ccbChallenges.find((c) => c.id === id);
        found.attachments.push({ id: found.attachments.length + 1, filename: fname, size: buf.length });
        uploadedFiles.push({ id, filename: fname, size: buf.length });
        return send(200, { ok: true });
      }
      return send(404, { error: "not found" });
    });
    await new Promise((r) => ccbServer.listen(0, "127.0.0.1", r));
    const ccbUrl = `http://127.0.0.1:${ccbServer.address().port}/ccb`;
    try {
      const ccb = createCcbBackupClient(() => ({
        backup: { enabled: true, autoSync: true, url: ccbUrl, username: "admin", password: "pw" },
      }));
      const diag = await ccb.testConnection();
      assert.equal(diag.ok, true);
      assert.equal(diag.role, "admin");

      const r1 = await ccb.syncChallenge({
        challenge: { name: "ez-pwn", category: "pwn", description: "stack", target: "1.2.3.4:9999", challenge_key: "pwn:1" },
        attachments: [
          { id: "a1", filename: "pwn", size: 4, bytes: Buffer.from("TEST") },
          { id: "a2", filename: "transcript-txy.md", size: 10, bytes: Buffer.from("0123456789") },
        ],
      });
      assert.equal(r1.created, true);
      assert.deepEqual(r1.uploaded, ["pwn"]);
      assert.equal(uploadedFiles.length, 1);

      // Syncing again updates challenge and skips already-uploaded attachment
      const r2 = await ccb.syncChallenge({
        challenge: { name: "ez-pwn", category: "pwn", description: "stack v2", challenge_key: "pwn:1" },
        attachments: [{ id: "a1", filename: "pwn", size: 4, bytes: Buffer.from("TEST") }],
      });
      assert.equal(r2.created, false);
      assert.deepEqual(r2.uploaded, []);
      assert.deepEqual(r2.skipped, ["pwn"]);
    } finally {
      await new Promise((r) => ccbServer.close(r));
    }
  });
});

describe("lib/autopilot.js", () => {
  test("config persists and clamps autopilot settings", () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "muteki-hive.json");
      const saved = saveConfig(
        {
          autopilot: {
            enabled: true,
            maxConcurrent: 99,
            maxBeesPerChallenge: -5,
            priorityStrategy: "invalid_mode",
            pollIntervalSec: 1,
            categories: ["Web", "PWN", "web"],
            skipPendingFlag: false,
            nodeId: "my node 01",
          },
        },
        { configPath, env: {} },
      );
      assert.equal(saved.autopilot.enabled, true);
      assert.equal(saved.autopilot.maxConcurrent, 10);
      assert.equal(saved.autopilot.maxBeesPerChallenge, 0);
      assert.equal(saved.autopilot.priorityStrategy, "least_bees");
      assert.equal(saved.autopilot.pollIntervalSec, 5);
      assert.deepEqual(saved.autopilot.categories, ["web", "pwn"]);
      assert.equal(saved.autopilot.skipPendingFlag, false);
      assert.equal(saved.autopilot.nodeId, "my-node-01");

      const safe = sanitizeConfig(saved);
      assert.equal(safe.autopilot.enabled, true);
      assert.equal(safe.autopilot.maxConcurrent, 10);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rankCandidateChallenges sorts by priority, strategy, and filters accurately", () => {
    const challenges = [
      { challenge_key: "c1", status: "active", category: "web", priority: "normal", online_participants: 2, created_at: 10 },
      { challenge_key: "c2", status: "active", category: "pwn", priority: "urgent", online_participants: 1, created_at: 20 },
      { challenge_key: "c3", status: "active", category: "web", priority: "high", online_participants: 0, created_at: 30 },
      { challenge_key: "c4", status: "active", category: "web", priority: "urgent", auto_dispatch: false, online_participants: 0, created_at: 5 },
      { challenge_key: "c5", status: "active", category: "web", priority: "high", candidate_flags: ["flag{x}"], online_participants: 0, created_at: 1 },
      { challenge_key: "c6", status: "solved", category: "web", priority: "urgent", online_participants: 0, created_at: 1 },
      { challenge_key: "c7", status: "active", category: "misc", priority: "normal", online_participants: 0, created_at: 40 },
    ];
    const ranked = rankCandidateChallenges(challenges, {
      skipPendingFlag: true,
      priorityStrategy: "least_bees",
    });
    assert.deepEqual(
      ranked.map((c) => c.challenge_key),
      ["c2", "c3", "c7", "c1"],
    );

    const capped = rankCandidateChallenges(challenges, {
      skipPendingFlag: true,
      maxBeesPerChallenge: 2,
      categories: ["web", "pwn"],
    });
    assert.deepEqual(
      capped.map((c) => c.challenge_key),
      ["c2", "c3"],
    );

    const pinned = rankCandidateChallenges(challenges, {
      skipPendingFlag: true,
      pinnedKeys: ["c1"],
    });
    assert.equal(pinned[0].challenge_key, "c1");
  });

  test("autopilot enforces concurrency limit, queues remainder, auto-dequeues on solve/stop, backs off failures, and applies remote_control", async () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "muteki-hive.json");
      let cfg = saveConfig(
        {
          url: "https://hive.example.com",
          token: "mh_test_autopilot_token",
          autopilot: { enabled: true, maxConcurrent: 2, pollIntervalSec: 60 },
        },
        { configPath, env: {} },
      );

      let challenges = [
        { challenge_key: "q1", run_id: "r1", name: "Q1", status: "active", category: "web", priority: "urgent", online_participants: 0, created_at: 1 },
        { challenge_key: "q2", run_id: "r2", name: "Q2", status: "active", category: "pwn", priority: "high", online_participants: 0, created_at: 2 },
        { challenge_key: "q3", run_id: "r3", name: "Q3", status: "active", category: "rev", priority: "normal", online_participants: 0, created_at: 3 },
        { challenge_key: "q4", run_id: "r4", name: "Q4", status: "active", category: "misc", priority: "normal", online_participants: 0, created_at: 4 },
      ];
      let remoteControl = { version: 0, paused: null, max_concurrent: null };
      const launched = [];
      let failKey = "q3";
      const bindings = new Map();

      const fakeClient = {
        listChallenges: async () => ({ challenges }),
        listSessionBindings: () => [...bindings.values()],
        autopilotHeartbeat: async (payload) => ({
          ok: true,
          remote_control: remoteControl,
          recommended_queue: rankCandidateChallenges(challenges, {
            excludeKeys: new Set(payload.exclude_keys || []),
            skipPendingFlag: payload.skip_pending_flag,
            priorityStrategy: payload.priority_strategy,
          }),
        }),
      };

      const engine = createAutopilotEngine({
        client: fakeClient,
        getConfig: () => cfg,
        setConfig: (next) => { cfg = next; },
        configOpts: { configPath, env: {} },
        bootDelayMs: 0,
        launchDelayMs: 0,
        debounceMs: 0,
        startChallengeSession: async ({ challengeKey, challengeName }) => {
          if (challengeKey === failKey) {
            throw new Error("boom launch fail");
          }
          const sessionId = `sess-${challengeKey}`;
          launched.push(challengeKey);
          const b = { sessionKey: sessionId, challengeKey, challengeName, runId: `r-${challengeKey}`, joinedAt: Date.now() };
          bindings.set(sessionId, b);
          return { ok: true, sessionId, workDir: dir, binding: b };
        },
      });

      const st1 = await engine.reconcileAndTick({ force: true });
      assert.deepEqual(launched, ["q1", "q2"]);
      assert.equal(st1.activeSlots.length, 2);
      assert.equal(st1.queue.length, 2);
      assert.deepEqual(st1.queue.map((q) => q.challenge_key), ["q3", "q4"]);

      // Solve q1 -> slot frees, q3 fails and backs off, q4 auto-dequeues!
      challenges = challenges.map((c) => (c.challenge_key === "q1" ? { ...c, status: "solved", solved: true } : c));
      bindings.delete("sess-q1");
      engine.notifySlotEnded("sess-q1", "solved", { challengeKey: "q1" });
      await new Promise((r) => setTimeout(r, 30));
      const st2 = await engine.reconcileAndTick({ force: true });
      assert.deepEqual(launched, ["q1", "q2", "q4"]);
      assert.equal(st2.activeSlots.length, 2);
      assert.equal(st2.failures.length, 1);
      assert.equal(st2.failures[0].challenge_key, "q3");

      // Queue action: skip q3, unskip q3
      const stSkip = engine.queueAction("skip", "q3");
      assert.equal(stSkip.skipped.some((s) => s.challenge_key === "q3"), true);
      const stUnskip = engine.queueAction("unskip", "q3");
      assert.equal(stUnskip.skipped.length, 0);
      assert.equal(stUnskip.failures.length, 0);

      // Directive stop marks q2 skipped so it won't auto-rejoin; q3 succeeds now that failKey is cleared
      failKey = "";
      bindings.delete("sess-q2");
      engine.notifySlotEnded("sess-q2", "directive_stop", { challengeKey: "q2" });
      await new Promise((r) => setTimeout(r, 30));
      const st3 = await engine.reconcileAndTick({ force: true });
      assert.equal(st3.skipped.some((s) => s.challenge_key === "q2"), true);
      assert.deepEqual(launched, ["q1", "q2", "q4", "q3"]);

      // Server remote_control pauses node and changes maxConcurrent to 3
      remoteControl = { version: 1, paused: true, max_concurrent: 3 };
      const st4 = await engine.reconcileAndTick({ force: true });
      assert.equal(st4.paused, true);
      assert.equal(st4.maxConcurrent, 3);
      assert.equal(st4.remoteControlVersion, 1);
      assert.equal(cfg.autopilot.paused, true);
      assert.equal(cfg.autopilot.maxConcurrent, 3);

      engine.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lossless reasoning log export v2.5", () => {
  test("isTranscriptFilename classifies reasoning-log-*.jsonl and transcript-*.md", () => {
    assert.equal(isTranscriptFilename("reasoning-log-txy-dsh-abcd1234.jsonl"), true);
    assert.equal(isTranscriptFilename("reasoning-log-node.json"), true);
    assert.equal(isTranscriptFilename("transcript-txy-dsh.md"), true);
    assert.equal(isTranscriptFilename("challenge.zip"), false);
    assert.equal(isTranscriptFilename("pwn"), false);
  });

  test("decompressMultiFrameZstd decodes concatenated zstd frames", () => {
    if (typeof zlib.zstdCompressSync !== "function") return;
    const f1 = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"s1"}\n'));
    const f2 = zlib.zstdCompressSync(Buffer.from('{"type":"user/message","seq":1}\n'));
    const decoded = decompressMultiFrameZstd(Buffer.concat([f1, f2]));
    const lines = decoded.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, "s1");
    assert.equal(lines[1].seq, 1);
  });

  test("normalize, render JSONL/MD and save bundle preserve full reasoning, >40KB tool output, subagents and SHA256 integrity", () => {
    const hugeOut = "X".repeat(42000);
    const parentEvents = [
      { type: "session", id: "p1", cwd: "/work", agentPreset: "ctf-solver" },
      { type: "request/header", seq: 1, data: { header: { config: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "max", maxTokens: 32768 }, tools: [{ name: "shell" }] } } },
      { type: "request/context", seq: 2, data: { provider: "deepseek-account", model: "deepseek-flash", contextWindow: 1048576 } },
      { type: "system/message", seq: 3, data: { message: { role: "system", content: [{ type: "text", text: "SYS_SECRET_GUIDELINE" }] } } },
      { type: "turn/start", seq: 4, data: { turn: 1 } },
      { type: "step/start", seq: 5, data: { turn: 1, step: 1 } },
      { type: "user/message", seq: 6, data: { source: { kind: "user" }, content: [{ type: "text", text: "Solve Gitea diffpatch" }] } },
      {
        type: "assistant/message",
        seq: 7,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheWriteTokens: 0, totalTokens: 1700 },
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "DEEP_COT_REASONING_STEP_1" },
              { type: "tool-call", id: "call_1", name: "shell", arguments: '{"cmd":"curl target"}' },
            ],
          },
        },
      },
      { type: "tool/call", seq: 8, data: { turn: 1, step: 1, callId: "call_1", name: "shell", arguments: '{"cmd":"curl target"}' } },
      { type: "tool/result", seq: 9, data: { turn: 1, step: 1, message: { toolCallId: "call_1", isError: false, content: [{ type: "text", text: hugeOut }] } } },
      { type: "subagent/catalog", seq: 10, data: { childId: "c1", label: "solver#1", name: "agent-1", mode: "continuable" } },
    ];
    const childEvents = [
      { type: "session", id: "c1", parentSession: "p1", origin: "subagent" },
      {
        type: "assistant/message",
        seq: 1,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 400 },
          message: { role: "assistant", content: [{ type: "reasoning", text: "CHILD_SUBAGENT_COT" }, { type: "text", text: "Found flag!" }] },
        },
      },
    ];

    const norm = normalizeSessionEvents(parentEvents, { truncate: false });
    assert.equal(norm.modelInfo.model, "deepseek-flash");
    assert.equal(norm.modelInfo.reasoningEffort, "max");
    assert.equal(norm.usageSummary.reasoningBlocks, 1);
    assert.equal(norm.usageSummary.totalTokens, 1700);
    const asst = norm.timeline.find((t) => t.role === "assistant");
    assert.equal(asst.reasoning, "DEEP_COT_REASONING_STEP_1");
    assert.equal(asst.tool_calls.length, 1);
    const tr = norm.timeline.find((t) => t.role === "tool_result");
    assert.equal(tr.output.length, 42000);

    const bundle = buildEvidenceBundle({
      sessionId: "p1",
      sessionLog: {
        sessionId: "p1",
        cwd: "/work",
        source: "disk",
        events: parentEvents,
        subagents: [{ sessionId: "c1", parentSessionId: "p1", label: "solver#1", name: "agent-1", mode: "continuable", cwd: "/work", events: childEvents, subagents: [] }],
      },
      summary: { challenge: { name: "Gitea", challenge_key: "web:gitea" }, run: { run_id: "r1", solved: true, confirmed_flags: ["flag{ok}"] } },
      includeSubagents: true,
      includeSystem: true,
      includeRawEvents: true,
    });

    assert.equal(bundle.usage_summary.total_including_subagents.totalTokens, 2100);
    assert.equal(bundle.usage_summary.total_including_subagents.reasoningBlocks, 2);

    const jsonl = renderEvidenceJsonl(bundle, { includeSystem: true, includeSubagents: true });
    const lines = jsonl.trim().split("\n");
    const parsed = lines.map((l) => JSON.parse(l));
    const integrity = parsed[parsed.length - 1];
    assert.equal(integrity.type, "hive/integrity");
    const bodyText = `${lines.slice(0, -1).join("\n")}\n`;
    const expectedSha = crypto.createHash("sha256").update(bodyText, "utf8").digest("hex");
    assert.equal(integrity.sha256, expectedSha);
    assert.equal(jsonl.includes("DEEP_COT_REASONING_STEP_1"), true);
    assert.equal(jsonl.includes("CHILD_SUBAGENT_COT"), true);
    assert.equal(jsonl.includes(hugeOut), true);

    const md = renderEvidenceMarkdown(bundle, { includeSystem: true, includeSubagents: true });
    assert.equal(md.includes("DEEP_COT_REASONING_STEP_1"), true);
    assert.equal(md.includes("CHILD_SUBAGENT_COT"), true);
    assert.equal(md.includes("SYS_SECRET_GUIDELINE"), true);
    assert.equal(md.includes("2100"), true);
    assert.equal(md.includes(hugeOut), true);

    const dir = makeTempDir();
    try {
      const saved = saveEvidenceBundleToDisk({ bundle, dshHome: dir, includeSystem: true, includeSubagents: true });
      assert.equal(saved.files.length, 4);
      const sumContent = fs.readFileSync(path.join(saved.dir, "SHA256SUMS.txt"), "utf8");
      for (const f of saved.files.slice(0, 3)) {
        assert.equal(sumContent.includes(`${f.sha256}  ${f.filename}`), true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v2.6 auto-sync order (cancel -> flush -> sync), hive_submit_flag hook, and att_id compatibility", async () => {
    // 1. realtime bridge cancels BEFORE syncing logs and also syncs on directive_stop
    const order = [];
    const fakeClient = {
      markBindingSolved: () => {},
      pollEvents: async () => ({ events: [], latest_id: 0 }),
      openEventsStream: async () => ({ ok: false, status: 500 }),
    };
    const bridge = createRealtimeBridge({
      ctx: { get: () => undefined },
      client: fakeClient,
      getConfig: () => ({ autoStopOnSolved: true, autoUploadTranscript: true, notifyOnCandidateFlag: true }),
      dispatchMessage: async (_ctx, _sid, text) => {
        order.push(text.includes("停机指令") ? "dispatch_stop" : "dispatch_solved");
      },
      cancelSession: async () => {
        order.push("cancel");
      },
      onSolvedTranscriptSync: async (_sid, _b, reason) => {
        order.push(`sync:${reason}`);
        return { ok: true, reasoningBlocks: 3, subagentCount: 1, totalTokens: 1200 };
      },
      onSlotEnded: (_sid, reason) => {
        order.push(`ended:${reason}`);
      },
      pollIntervalMs: 60000,
      enableSse: false,
      stopDelayMs: 0,
      postStopSyncDelayMs: 0,
    });
    bridge.watchSession("s-order", { runId: "r-1", challengeKey: "web:1", challengeName: "Test", workerId: "w1" });
    await bridge.handleEventForTest("s-order", { id: 1, kind: "flag_confirmed", data: { flag: "flag{ok}", solved: true } });
    assert.deepEqual(order, ["cancel", "dispatch_solved", "sync:flag_confirmed", "ended:solved"]);
    await bridge.handleEventForTest("s-order", { id: 2, kind: "platform_directive", data: { directive_id: "d1", action: "stop", message: "halt" } });
    assert.deepEqual(order.slice(4), ["cancel", "dispatch_stop", "sync:directive_stop", "ended:directive_stop"]);
    bridge.disposeAll();

    // 2. onToolResult fires after hive_submit_flag and delivers binding
    const seenHooks = [];
    const client = createHiveClient(
      () => ({ enabled: true, url: "http://127.0.0.1:19999", token: "mh_x" }),
      {
        onToolResult: (ev) => seenHooks.push(ev),
        fetchImpl: async (_url, init) => {
          const reqBody = JSON.parse(init.body);
          let result = { structuredContent: { ok: true } };
          if (reqBody.method === "initialize") result = { serverInfo: { name: "mock" }, protocolVersion: "2025-03-26" };
          else if (reqBody.params?.name === "hive_join") {
            result = { structuredContent: { challenge_key: "web:hook", run_id: "r-hook", worker_id: "w-hook" } };
          } else if (reqBody.params?.name === "hive_submit_flag") {
            result = { structuredContent: { ok: true, status: "candidate" } };
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: reqBody.id ?? 1, result }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );
    await client.callTool("hive_join", { challenge_key: "web:hook" }, "sess-hook");
    await client.callTool("hive_submit_flag", { flag: "flag{hook}" }, "sess-hook");
    assert.equal(seenHooks.some((h) => h.toolName === "hive_submit_flag" && h.binding?.challengeKey === "web:hook"), true);

    // 3. pullChallengeAttachments supports server `att_id` field (without `id`)
    const dir = makeTempDir();
    try {
      const bin = Buffer.from("ELF_DATA");
      const sha = crypto.createHash("sha256").update(bin).digest("hex");
      const pulled = await pullChallengeAttachments({
        client: {
          downloadAttachmentBytes: async (_ck, attId) => {
            assert.equal(attId, "att_abc12345");
            return { bytes: bin, contentType: "application/octet-stream" };
          },
        },
        challengeKey: "pwn:1",
        targetDir: dir,
        attachments: [{ att_id: "att_abc12345", filename: "vuln", size: bin.length, sha256: sha }],
      });
      assert.equal(pulled.files.length, 1);
      assert.equal(pulled.files[0].id, "att_abc12345");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.7 default Agent Team & bulletproof CCB sync", () => {
  test("autoEnableAgentTeam defaults to true, persists false, and sanitizes cleanly", () => {
    const dir = makeTempDir();
    try {
      const configPath = path.join(dir, "muteki-hive.json");
      const def = loadConfig({ configPath, env: {} });
      assert.equal(def.autoEnableAgentTeam, true);
      assert.equal(sanitizeConfig(def).autoEnableAgentTeam, true);

      const saved = saveConfig({ autoEnableAgentTeam: false }, { configPath, env: {} });
      assert.equal(saved.autoEnableAgentTeam, false);
      assert.equal(sanitizeConfig(saved).autoEnableAgentTeam, false);

      const reloaded = loadConfig({ configPath, env: {} });
      assert.equal(reloaded.autoEnableAgentTeam, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startChallengeSession enables agentTeams.setEnabled(agent, true) before prompt, supports fallback, and respects opt-out", async () => {
    const dir = makeTempDir();
    try {
      const order = [];
      const fakeAgent = { id: "s-new-1", session: { header: { id: "s-new-1" }, append: () => {} } };
      const ctx = {
        get(name) {
          if (name === "sessionController") {
            return {
              create: async () => {
                order.push("create");
                return { sessionId: "s-new-1" };
              },
              rename: async () => {
                order.push("rename");
              },
              prompt: async () => {
                order.push("prompt");
              },
            };
          }
          if (name === "agents") {
            return { get: (id) => (id === "s-new-1" ? fakeAgent : undefined) };
          }
          if (name === "agentTeams") {
            return {
              setEnabled: async (agent, enabled) => {
                assert.equal(agent, fakeAgent);
                assert.equal(enabled, true);
                order.push("agentTeams.setEnabled");
              },
            };
          }
          return undefined;
        },
      };
      const fakeClient = {
        listAttachments: async () => ({ attachments: [] }),
        callTool: async () => ({ challenge_key: "web:t1", run_id: "r1", intent: { intent_id: "i1", direction: "solve" } }),
        getSessionBinding: () => ({ challengeKey: "web:t1", runId: "r1" }),
      };

      const starter = createChallengeStarter({
        ctx,
        client: fakeClient,
        getConfig: () => ({ autoEnableAgentTeam: true }),
        configOpts: { dshHome: dir },
      });
      const res = await starter.startChallengeSession({ challengeKey: "web:t1", challengeName: "TeamTest" });
      assert.equal(res.agentTeamEnabled, true);
      assert.equal(res.agentTeamMethod, "agentTeams.setEnabled");
      assert.deepEqual(order, ["create", "rename", "agentTeams.setEnabled", "prompt"]);

      // Fallback to session.append("team/mode", { enabled: true }) for cold session
      const appended = [];
      let flushed = false;
      const coldCtx = {
        get(name) {
          if (name === "sessions") {
            return {
              get: (id) => (id === "s-cold" ? { header: { id: "s-cold" }, append: (t, d) => appended.push({ t, d }) } : undefined),
              flush: async () => { flushed = true; },
            };
          }
          return undefined;
        },
      };
      const coldRes = await enableSessionAgentTeam(coldCtx, "s-cold");
      assert.equal(coldRes.enabled, true);
      assert.equal(coldRes.method, "session.append");
      assert.deepEqual(appended, [{ t: "team/mode", d: { enabled: true } }]);
      assert.equal(flushed, true);

      // Opt-out via autoEnableAgentTeam: false
      const optOrder = [];
      const optStarter = createChallengeStarter({
        ctx: {
          get(name) {
            if (name === "sessionController") {
              return {
                create: async () => ({ sessionId: "s-opt" }),
                rename: async () => {},
                prompt: async () => { optOrder.push("prompt"); },
              };
            }
            if (name === "agents") return { get: () => fakeAgent };
            if (name === "agentTeams") return { setEnabled: async () => { optOrder.push("team"); } };
            return undefined;
          },
        },
        client: fakeClient,
        getConfig: () => ({ autoEnableAgentTeam: false }),
        configOpts: { dshHome: dir },
      });
      const optRes = await optStarter.startChallengeSession({ challengeKey: "web:t2", challengeName: "OptOut" });
      assert.equal(optRes.agentTeamEnabled, false);
      assert.deepEqual(optOrder, ["prompt"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("plugin wires join Agent Team, MCP hive_publish_challenge CCB sync, and backup-ccb-all reconciliation", async () => {
    const dir = makeTempDir();
    const disposers = [];
    const routes = new Map();
    const tools = new Map();
    const teamCalls = [];
    const ccbChallenges = [];
    let ccbShouldFail = false;

    const fakeAgent = { id: "s-join-1", session: { header: { id: "s-join-1" }, append: () => {} } };
    const ctx = {
      tools: {
        register: (def) => {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      effect: (fn) => {
        const d = fn();
        if (typeof d === "function") disposers.push(d);
      },
      get(name) {
        if (name === "tools") return ctx.tools;
        if (name === "webServer") {
          return {
            register: ({ path: p, handler }) => {
              routes.set(p, handler);
              return () => routes.delete(p);
            },
          };
        }
        if (name === "agents") return { get: (id) => (id === "s-join-1" ? fakeAgent : undefined) };
        if (name === "agentTeams") {
          return {
            setEnabled: async (agent, enabled) => {
              teamCalls.push({ id: agent.id, enabled });
            },
          };
        }
        if (name === "sessionController") {
          return { prompt: async () => {} };
        }
        return undefined;
      },
    };

    const configPath = path.join(dir, "muteki-hive.json");
    saveConfig(
      {
        enabled: true,
        url: "http://hive.local",
        token: "mh_test_tok",
        autoEnableAgentTeam: true,
        backup: {
          enabled: true,
          autoSync: true,
          url: "http://ccb.local/ccb",
          username: "admin",
          password: "secret",
        },
      },
      { configPath, env: {} },
    );

    let hiveList = [
      { challenge_key: "manual:ext1", name: "FlowiseAI", category: "web", target: "http://t:1", flag_format: "flag{...}", status: "active", binary_attachments: 0 },
    ];
    let ccbPostCount = 0;

    const hiveFetch = async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.endsWith("/api/hive/v1/me")) {
        return new Response(JSON.stringify({ token: { owner: "txy", role: "admin" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/api/hive/v1/challenges")) {
        return new Response(JSON.stringify({ challenges: hiveList }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/api/hive/v1/challenges/manual:ext1/attachments")) {
        return new Response(JSON.stringify({ attachments: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/api/hive/v1/challenges/manual:ext1")) {
        return new Response(JSON.stringify({ challenge: { ...hiveList[0], description: "FULL_DESC_FROM_DETAIL" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/api/hive/v1/challenges/manual:mcp1/attachments")) {
        return new Response(JSON.stringify({ attachments: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/api/hive/v1/challenges/manual:mcp1")) {
        return new Response(JSON.stringify({ challenge: { challenge_key: "manual:mcp1", name: "McpPub", category: "web", description: "MCP_DESC" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/mcp")) {
        const body = JSON.parse(init.body);
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "hive" } } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        if (body.params?.name === "hive_publish_challenge") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true, challenge_key: "manual:mcp1", name: "McpPub", category: "web", description: "MCP_DESC" } } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (body.params?.name === "hive_join") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true, challenge_key: "manual:ext1", run_id: "r-ext1", worker_id: "w1" } } }), { status: 200, headers: { "content-type": "application/json" } });
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const ccbFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "ccb_tok" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (ccbShouldFail) {
        return new Response(JSON.stringify({ error: "ccb_down" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/api/challenges") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ challenges: ccbChallenges }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.endsWith("/api/admin/challenges") && init?.method === "POST") {
        ccbPostCount += 1;
        const b = JSON.parse(init.body);
        const doc = { id: ccbChallenges.length + 1, ...b, attachments: [] };
        ccbChallenges.push(doc);
        return new Response(JSON.stringify({ challenge: doc }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/api/admin/challenges/") && init?.method === "PATCH") {
        const b = JSON.parse(init.body);
        const id = Number(u.split("/").pop());
        const found = ccbChallenges.find((c) => c.id === id);
        if (found) Object.assign(found, b);
        return new Response(JSON.stringify({ challenge: found || b }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };

    applyPlugin(ctx, {
      dshHome: dir,
      configPath,
      env: {},
      fetchImpl: hiveFetch,
      ccbFetchImpl: ccbFetch,
      enableSse: false,
      pollIntervalMs: 60000,
      ccbReconcileIntervalMs: 0,
      ccbBootDelayMs: 0,
      autopilotBootDelayMs: 60000,
    });

    async function callRoute(method, routePath, bodyObj = null, headers = {}) {
      const handler = routes.get(routePath);
      assert.ok(handler, `route ${routePath} should exist`);
      const req = new (await import("node:events")).EventEmitter();
      req.method = method;
      req.url = routePath;
      req.headers = { host: "127.0.0.1:3000", ...headers };
      let status = 200;
      let raw = "";
      const res = {
        writeHead: (s) => { status = s; },
        end: (chunk) => { raw += String(chunk || ""); },
      };
      const p = handler(req, res);
      if (bodyObj !== null) req.emit("data", Buffer.from(JSON.stringify(bodyObj), "utf8"));
      req.emit("end");
      await p;
      return { status, json: JSON.parse(raw || "{}") };
    }

    try {
      const csrfRes = await callRoute("GET", "/muteki-hive/csrf");
      const csrfHeaders = { "x-dsh-csrf": csrfRes.json.token };

      // 1. POST /muteki-hive/join enables Agent Team by default
      const joinRes = await callRoute("POST", "/muteki-hive/join", { sessionId: "s-join-1", challengeKey: "manual:ext1", autoStart: true }, csrfHeaders);
      assert.equal(joinRes.status, 200);
      assert.equal(joinRes.json.agentTeamEnabled, true);
      assert.deepEqual(teamCalls, [{ id: "s-join-1", enabled: true }]);

      // 2. MCP hive_publish_challenge triggers CCB backup even with no session binding
      const pubTool = tools.get("hive_publish_challenge");
      assert.ok(pubTool);
      await pubTool.execute({ name: "McpPub", category: "web", description: "MCP_DESC" }, { sessionId: "fresh-unbound" });
      for (let i = 0; i < 20 && !ccbChallenges.some((c) => c.name === "McpPub"); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(ccbChallenges.some((c) => c.name === "McpPub" && c.description.includes("MCP_DESC")), true, `got: ${JSON.stringify(ccbChallenges)}`);

      // 3. backup-ccb-all fetches missing description via getChallengeDetail and deduplicates on repeated state polls
      const syncAll = await callRoute("POST", "/muteki-hive/backup-ccb-all", {}, csrfHeaders);
      assert.equal(syncAll.status, 200);
      assert.equal(syncAll.json.ok, true);
      assert.equal(syncAll.json.synced, 1);
      const flowise = ccbChallenges.find((c) => c.name === "FlowiseAI");
      assert.ok(flowise);
      assert.equal(flowise.description.includes("FULL_DESC_FROM_DETAIL"), true);

      // Repeating state check should NOT trigger duplicate POST for unchanged FlowiseAI
      const beforeCount = ccbPostCount;
      const stateRes = await callRoute("GET", "/muteki-hive/state");
      assert.equal(stateRes.json.version, "2.7.0");
      assert.equal(stateRes.json.config.autoEnableAgentTeam, true);
      assert.equal(stateRes.json.ccbSync.status, "ok");
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(ccbPostCount, beforeCount);

      // 4. Errors are recorded in state.ccbSync.lastError
      ccbShouldFail = true;
      const failRes = await callRoute("POST", "/muteki-hive/backup-ccb-all", {}, csrfHeaders);
      assert.equal(failRes.json.ok, false);
      assert.equal(failRes.json.failed, 1);
      const stateAfterFail = await callRoute("GET", "/muteki-hive/state");
      assert.equal(stateAfterFail.json.ccbSync.status, "error");
      assert.equal(stateAfterFail.json.ccbSync.lastError.includes("ccb_down"), true);
    } finally {
      while (disposers.length > 0) disposers.pop()();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
