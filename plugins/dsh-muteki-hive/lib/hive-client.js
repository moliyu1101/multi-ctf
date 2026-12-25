import os from "node:os";
import { clampTimeoutMs, normalizeUrl } from "./config.js";

const PLUGIN_VERSION = "2.6.0";
const MCP_PROTOCOL_VERSION = "2025-03-26";
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function safeSessionSegment(raw) {
  const s = String(raw ?? "default").trim() || "default";
  return s.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
}

function makeDefaultSessionId(sessionKey, hostPrefix) {
  return `dsh-${hostPrefix}-${safeSessionSegment(sessionKey)}`;
}

function isRetryableNetworkError(err) {
  if (!err) return false;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("socket")
  );
}

async function readResponseJson(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    // Handle SSE-framed JSON-RPC responses just in case a proxy emits event-stream
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length > 0) {
      try {
        return JSON.parse(dataLines[dataLines.length - 1]);
      } catch {
        // fall through
      }
    }
    return { _raw: text };
  }
}

function formatHttpError(res, body, label) {
  const detail =
    (body && body.error && (body.error.message || body.error.code || String(body.error))) ||
    (body && typeof body.message === "string" && body.message) ||
    (body && typeof body._raw === "string" && body._raw.slice(0, 200)) ||
    res.statusText ||
    "request failed";
  if (res.status === 401 || res.status === 403) {
    return new Error(`Hive 鉴权失败（HTTP ${res.status}）：${detail}。请检查 Bearer Token 是否正确或已过期。`);
  }
  return new Error(`Hive ${label} 失败（HTTP ${res.status}）：${detail}`);
}

export function createHiveClient(getConfig, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const hostPrefix = safeSessionSegment(opts.hostname ?? os.hostname()).slice(0, 16);
  const onBindingChange = typeof opts.onBindingChange === "function" ? opts.onBindingChange : null;
  const onToolResult = typeof opts.onToolResult === "function" ? opts.onToolResult : null;
  const sessionIds = new Map();
  const sessionBindings = new Map();
  const initializedSessions = new Set();
  const initPromises = new Map();
  let lastCredFingerprint = "";
  let rpcCounter = 0;

  function emitBinding(type, sessionKey, binding) {
    if (!onBindingChange) return;
    try {
      onBindingChange({ type, sessionKey, binding });
    } catch {
      // never break tool execution on watcher error
    }
  }

  function syncFingerprint(cfg) {
    const fp = `${cfg.url || ""}|${cfg.token || ""}`;
    if (fp !== lastCredFingerprint) {
      initializedSessions.clear();
      initPromises.clear();
      sessionIds.clear();
      sessionBindings.clear();
      lastCredFingerprint = fp;
    }
  }

  function extractIntentInfo(res) {
    const intent = res?.intent || res?.claimed_intent || res?.task || null;
    if (!intent || typeof intent !== "object") return null;
    return {
      intentId: String(intent.intent_id || intent.id || ""),
      direction: String(intent.direction || intent.goal || ""),
      reclaimCount: Number(intent.reclaim_count || 0),
      relayHandoff: String(intent.relay_handoff || ""),
    };
  }

  function recordBindingFromTool(toolName, args, result, sessionKey) {
    const key = safeSessionSegment(sessionKey);
    if (!result || typeof result !== "object") return;
    if (toolName === "hive_join") {
      const ch = result.challenge && typeof result.challenge === "object" ? result.challenge : {};
      const run = result.run && typeof result.run === "object" ? result.run : {};
      const p = result.participant && typeof result.participant === "object" ? result.participant : {};
      const challengeKey = String(
        result.challenge_key || ch.challenge_key || args?.challenge_key || "",
      );
      if (!challengeKey) return;
      const nextBinding = {
        sessionKey: key,
        mcpSessionId: sessionIdOf(key),
        challengeKey,
        challengeName: String(result.challenge_name || ch.name || challengeKey),
        runId: String(result.run_id || run.run_id || ch.run_id || ""),
        workerId: String(result.worker_id || p.worker_id || ""),
        intent: extractIntentInfo(result),
        joinedAt: Date.now(),
        solved: false,
      };
      sessionBindings.set(key, nextBinding);
      emitBinding("joined", key, nextBinding);
      return;
    }
    if (toolName === "hive_next_task" || toolName === "hive_claim_intent") {
      const existing = sessionBindings.get(key);
      const intent = extractIntentInfo(result);
      if (existing && intent && intent.intentId) {
        sessionBindings.set(key, { ...existing, intent });
      }
      return;
    }
    if (toolName === "hive_leave") {
      sessionBindings.delete(key);
      emitBinding("left", key, null);
    }
  }

  function resolveConfig(override = null) {
    const base = typeof getConfig === "function" ? getConfig() : {};
    if (!override) {
      syncFingerprint(base);
      return base;
    }
    const url = override.url !== undefined ? normalizeUrl(override.url) : base.url;
    const token =
      typeof override.token === "string" && override.token.trim() !== ""
        ? override.token.trim()
        : base.token;
    return {
      ...base,
      url,
      token,
      timeoutMs: clampTimeoutMs(override.timeoutMs ?? base.timeoutMs),
    };
  }

  function assertReady(cfg, { allowDisabled = false } = {}) {
    if (!allowDisabled && !cfg.enabled) {
      throw new Error("Muteki Hive 插件当前已禁用，请在「Muteki Hive」面板中开启。");
    }
    if (!cfg.url) {
      throw new Error("尚未配置 Hive 服务地址，请打开侧栏「Muteki Hive -> 连接设置」填写 URL 与 Token。");
    }
    if (!cfg.token) {
      throw new Error("尚未配置 Hive Bearer Token，请打开侧栏「Muteki Hive -> 连接设置」填写 mh_* Token。");
    }
  }

  function sessionIdOf(sessionKey) {
    const key = safeSessionSegment(sessionKey);
    let sid = sessionIds.get(key);
    if (!sid) {
      sid = makeDefaultSessionId(key, hostPrefix);
      sessionIds.set(key, sid);
    }
    return sid;
  }

  async function fetchWithRetry(url, init, timeoutMs) {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(clampTimeoutMs(timeoutMs)),
        });
        if (attempt === 0 && RETRYABLE_STATUSES.has(res.status)) {
          await res.text().catch(() => "");
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && isRetryableNetworkError(err)) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error("fetch failed");
  }

  async function restRequest(method, apiPath, { body, auth = true, timeoutMs, overrideConfig } = {}) {
    const cfg = resolveConfig(overrideConfig);
    if (!cfg.url) {
      throw new Error("尚未配置 Hive 服务地址。");
    }
    if (auth && !cfg.token) {
      throw new Error("尚未配置 Hive Bearer Token。");
    }
    const headers = { accept: "application/json" };
    if (auth && cfg.token) {
      headers.authorization = `Bearer ${cfg.token}`;
    }
    const init = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchWithRetry(`${cfg.url}${apiPath}`, init, timeoutMs ?? cfg.timeoutMs);
    const data = await readResponseJson(res);
    if (!res.ok) {
      throw formatHttpError(res, data, `${method} ${apiPath}`);
    }
    return data;
  }

  async function callMcpRpc(sessionKey, method, params = {}, { isNotification = false, overrideConfig, timeoutMs } = {}) {
    const cfg = resolveConfig(overrideConfig);
    assertReady(cfg, { allowDisabled: Boolean(overrideConfig) });

    const useOverride = Boolean(overrideConfig);
    const sid = useOverride
      ? makeDefaultSessionId(`diag-${Date.now()}`, hostPrefix)
      : sessionIdOf(sessionKey);

    const payload = {
      jsonrpc: "2.0",
      method,
      params,
    };
    if (!isNotification) {
      rpcCounter += 1;
      payload.id = rpcCounter;
    }

    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${cfg.token}`,
      "mcp-session-id": sid,
    };

    const res = await fetchWithRetry(
      `${cfg.url}/mcp`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
      timeoutMs ?? cfg.timeoutMs,
    );

    const returnedSid = res.headers?.get?.("mcp-session-id");
    if (!useOverride && returnedSid && returnedSid.trim()) {
      sessionIds.set(safeSessionSegment(sessionKey), returnedSid.trim());
    }

    if (isNotification && (res.status === 202 || res.status === 204)) {
      return null;
    }

    const data = await readResponseJson(res);
    if (!res.ok) {
      throw formatHttpError(res, data, `MCP ${method}`);
    }
    if (isNotification) return null;
    if (data && data.error) {
      const code = data.error.code ?? "rpc_error";
      const message = data.error.message ?? String(data.error);
      throw new Error(`Hive MCP 错误 [${code}]: ${message}`);
    }
    return data ? data.result : null;
  }

  async function ensureInitialized(sessionKey) {
    const key = safeSessionSegment(sessionKey);
    const cfg = resolveConfig();
    assertReady(cfg);
    if (initializedSessions.has(key)) return;
    if (initPromises.has(key)) {
      return initPromises.get(key);
    }
    const promise = (async () => {
      try {
        await callMcpRpc(key, "initialize", {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "dsh-muteki-hive", version: PLUGIN_VERSION },
        });
        await callMcpRpc(key, "notifications/initialized", {}, { isNotification: true }).catch(() => null);
        initializedSessions.add(key);
      } finally {
        initPromises.delete(key);
      }
    })();
    initPromises.set(key, promise);
    return promise;
  }

  function enrichJoinArgs(args, cfg) {
    const out = { ...(args && typeof args === "object" ? args : {}) };
    if (!out.engine) out.engine = "dsh";
    if (!out.agent_label && cfg.agentLabel) out.agent_label = cfg.agentLabel;
    if ((!Array.isArray(out.skills) || out.skills.length === 0) && Array.isArray(cfg.skills) && cfg.skills.length > 0) {
      out.skills = [...cfg.skills];
    }
    if (!out.node) {
      try {
        out.node = os.hostname();
      } catch {
        // ignore hostname failure
      }
    }
    return out;
  }

  async function callTool(toolName, args = {}, sessionKey = "default") {
    const cfg = resolveConfig();
    if (!cfg.enabled) {
      return {
        ok: false,
        disabled: true,
        error: "Muteki Hive 插件当前已禁用，请在「Muteki Hive」面板开启。",
      };
    }
    if (!cfg.url || !cfg.token) {
      if (toolName === "hive_whoami") {
        return {
          ok: false,
          configured: false,
          url: cfg.url || "",
          tokenSet: Boolean(cfg.token),
          configPath: cfg.configPath,
          hint: "请打开 DSH 侧栏「Muteki Hive -> 连接设置」配置 Hive 服务 URL 和 mh_* Token。",
        };
      }
      assertReady(cfg);
    }

    const key = safeSessionSegment(sessionKey);
    await ensureInitialized(key);
    const preparedArgs = toolName === "hive_join" ? enrichJoinArgs(args, cfg) : (args ?? {});
    const result = await callMcpRpc(key, "tools/call", {
      name: toolName,
      arguments: preparedArgs,
    });

    if (result && result.isError) {
      const errText =
        (Array.isArray(result.content) && result.content[0] && result.content[0].text) ||
        JSON.stringify(result.structuredContent ?? result);
      throw new Error(String(errText));
    }

    let parsedResult;
    if (result && result.structuredContent !== undefined && result.structuredContent !== null) {
      parsedResult = result.structuredContent;
    } else {
      const text = Array.isArray(result?.content) ? result.content.find((c) => c?.type === "text")?.text : undefined;
      if (typeof text === "string") {
        try {
          parsedResult = JSON.parse(text);
        } catch {
          parsedResult = { ok: true, text };
        }
      } else {
        parsedResult = result ?? { ok: true };
      }
    }

    recordBindingFromTool(toolName, preparedArgs, parsedResult, key);
    if (onToolResult) {
      try {
        onToolResult({
          toolName,
          args: preparedArgs,
          result: parsedResult,
          sessionKey: key,
          binding: sessionBindings.get(key) ?? null,
        });
      } catch {
        // never break tool execution on hook error
      }
    }
    return parsedResult;
  }

  async function health(overrideConfig, timeoutMs = 8000) {
    return restRequest("GET", "/api/hive/v1/health", { auth: false, overrideConfig, timeoutMs });
  }

  async function me(overrideConfig, timeoutMs = 8000) {
    return restRequest("GET", "/api/hive/v1/me", { auth: true, overrideConfig, timeoutMs });
  }

  async function listChallenges(status, timeoutMs = 10000) {
    const qs = status && status !== "all" ? `?status=${encodeURIComponent(status)}` : "";
    return restRequest("GET", `/api/hive/v1/challenges${qs}`, { auth: true, timeoutMs });
  }

  async function getRunSummary(runId, timeoutMs = 10000) {
    return restRequest("GET", `/api/hive/v1/runs/${encodeURIComponent(runId)}/summary`, {
      auth: true,
      timeoutMs,
    });
  }

  async function listAttachments(challengeKey, timeoutMs = 10000) {
    return restRequest(
      "GET",
      `/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}/attachments`,
      { auth: true, timeoutMs },
    );
  }

  async function getChallengeDetail(challengeKey, timeoutMs = 10000) {
    return restRequest("GET", `/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}`, {
      auth: true,
      timeoutMs,
    });
  }

  async function downloadAttachmentBytes(challengeKey, attId, timeoutMs = 60000) {
    const cfg = resolveConfig();
    assertReady(cfg);
    const url = `${cfg.url}/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}/attachments/${encodeURIComponent(attId)}`;
    const res = await fetchWithRetry(
      url,
      {
        method: "GET",
        headers: { authorization: `Bearer ${cfg.token}` },
      },
      timeoutMs,
    );
    if (!res.ok) {
      const data = await readResponseJson(res).catch(() => ({}));
      throw formatHttpError(res, data, `GET attachment (${attId})`);
    }
    const ab = await res.arrayBuffer();
    return {
      bytes: Buffer.from(ab),
      contentType: res.headers?.get?.("content-type") || "application/octet-stream",
    };
  }

  function filenameFromDisposition(disposition, fallback) {
    const raw = String(disposition || "");
    const m = /filename="([^"]+)"/i.exec(raw);
    return m ? m[1] : fallback;
  }

  async function downloadChallengeExport(challengeKey, format = "zip", timeoutMs = 60000) {
    const cfg = resolveConfig();
    assertReady(cfg);
    const fmt = String(format || "zip").toLowerCase();
    const url = `${cfg.url}/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}/export?format=${encodeURIComponent(fmt)}`;
    const res = await fetchWithRetry(
      url,
      { method: "GET", headers: { authorization: `Bearer ${cfg.token}` } },
      timeoutMs,
    );
    if (!res.ok) {
      const data = await readResponseJson(res).catch(() => ({}));
      throw formatHttpError(res, data, `GET challenge export (${challengeKey})`);
    }
    const ab = await res.arrayBuffer();
    const fallbackExt = fmt === "jsonl" ? "reasoning.jsonl" : fmt === "md" ? "evidence.md" : fmt === "json" ? "archive.json" : "evidence-bundle.zip";
    return {
      bytes: Buffer.from(ab),
      contentType: res.headers?.get?.("content-type") || "application/octet-stream",
      filename: filenameFromDisposition(
        res.headers?.get?.("content-disposition"),
        `challenge-${fallbackExt}`,
      ),
    };
  }

  async function downloadBatchExport(status = "solved", timeoutMs = 120000) {
    const cfg = resolveConfig();
    assertReady(cfg);
    const st = String(status || "solved").toLowerCase();
    const url = `${cfg.url}/api/hive/v1/export/batch?status=${encodeURIComponent(st)}`;
    const res = await fetchWithRetry(
      url,
      { method: "GET", headers: { authorization: `Bearer ${cfg.token}` } },
      timeoutMs,
    );
    if (!res.ok) {
      const data = await readResponseJson(res).catch(() => ({}));
      throw formatHttpError(res, data, `GET batch export (${st})`);
    }
    const ab = await res.arrayBuffer();
    return {
      bytes: Buffer.from(ab),
      contentType: res.headers?.get?.("content-type") || "application/zip",
      filename: filenameFromDisposition(
        res.headers?.get?.("content-disposition"),
        `muteki-hive-${st}-logs.zip`,
      ),
    };
  }

  async function uploadAttachment(
    challengeKey,
    filename,
    content,
    contentType = "text/markdown; charset=utf-8",
    timeoutMs = 20000,
  ) {
    const cfg = resolveConfig();
    assertReady(cfg);
    const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const url = `${cfg.url}/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}/attachments?filename=${encodeURIComponent(filename)}`;
    const res = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${cfg.token}`,
          "content-type": contentType,
          accept: "application/json",
        },
        body,
      },
      timeoutMs,
    );
    const data = await readResponseJson(res);
    if (!res.ok) {
      throw formatHttpError(res, data, `POST attachments (${filename})`);
    }
    return data;
  }

  async function publishChallenge(payload, timeoutMs = 20000) {
    return restRequest("POST", "/api/hive/v1/challenges", {
      auth: true,
      body: payload,
      timeoutMs,
    });
  }

  async function orchestrateRun(runId, payload = {}, timeoutMs = 45000) {
    return restRequest("POST", `/api/hive/v1/runs/${encodeURIComponent(runId)}/orchestrate`, {
      auth: true,
      body: payload,
      timeoutMs,
    });
  }

  async function deleteChallenge(challengeKey, timeoutMs = 15000) {
    return restRequest("DELETE", `/api/hive/v1/challenges/${encodeURIComponent(challengeKey)}`, {
      auth: true,
      timeoutMs,
    });
  }

  async function pollEvents(runId, afterId = 0, timeoutMs = 6000) {
    const after = Math.max(0, Math.floor(Number(afterId) || 0));
    return restRequest(
      "GET",
      `/api/hive/v1/runs/${encodeURIComponent(runId)}/events/poll?after=${after}`,
      { auth: true, timeoutMs },
    );
  }

  async function sendDirective(runId, payload = {}, timeoutMs = 10000) {
    return restRequest("POST", `/api/hive/v1/runs/${encodeURIComponent(runId)}/directive`, {
      auth: true,
      body: payload,
      timeoutMs,
    });
  }

  async function autopilotHeartbeat(payload = {}, timeoutMs = 8000) {
    return restRequest("POST", "/api/hive/v1/autopilot/heartbeat", {
      auth: true,
      body: payload,
      timeoutMs,
    });
  }

  async function listAutopilotNodes(timeoutMs = 8000) {
    return restRequest("GET", "/api/hive/v1/autopilot/nodes", {
      auth: true,
      timeoutMs,
    });
  }

  async function controlAutopilotNode(nodeId, payload = {}, timeoutMs = 8000) {
    return restRequest(
      "POST",
      `/api/hive/v1/autopilot/nodes/${encodeURIComponent(nodeId)}/control`,
      { auth: true, body: payload, timeoutMs },
    );
  }

  async function openEventsStream(runId, afterId = 0, signal) {
    const cfg = resolveConfig();
    assertReady(cfg);
    const after = Math.max(0, Math.floor(Number(afterId) || 0));
    return fetchImpl(
      `${cfg.url}/api/hive/v1/runs/${encodeURIComponent(runId)}/events?after=${after}`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${cfg.token}`,
          accept: "text/event-stream",
        },
        signal,
      },
    );
  }

  function markBindingSolved(sessionKey, flag) {
    const key = safeSessionSegment(sessionKey);
    const existing = sessionBindings.get(key);
    if (!existing) return;
    sessionBindings.set(key, { ...existing, solved: true, confirmedFlag: String(flag || "") });
  }

  async function diagnose(overrideConfig = null) {
    const started = Date.now();
    let cfg;
    try {
      cfg = resolveConfig(overrideConfig);
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!cfg.url) {
      return { ok: false, latencyMs: Date.now() - started, error: "尚未配置 Hive 服务地址" };
    }
    if (!cfg.token) {
      return { ok: false, latencyMs: Date.now() - started, error: "尚未配置 Bearer Token" };
    }

    try {
      const [healthRes, meRes] = await Promise.all([
        health(overrideConfig, 8000),
        me(overrideConfig, 8000),
      ]);

      const initRes = await callMcpRpc(
        "diag",
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "dsh-muteki-hive", version: PLUGIN_VERSION },
        },
        { overrideConfig, timeoutMs: 10000 },
      );
      const listRes = await callMcpRpc("diag", "tools/list", {}, { overrideConfig, timeoutMs: 10000 });
      const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
      const serverInfo = initRes?.serverInfo ?? {};

      return {
        ok: true,
        latencyMs: Date.now() - started,
        health: healthRes,
        me: meRes,
        mcp: {
          ok: true,
          toolCount: tools.length,
          serverName: serverInfo.name ?? "muteki-hive",
          serverVersion: serverInfo.version ?? "",
          protocolVersion: initRes?.protocolVersion ?? MCP_PROTOCOL_VERSION,
        },
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function resetSessions() {
    initializedSessions.clear();
    initPromises.clear();
    sessionIds.clear();
    sessionBindings.clear();
    emitBinding("reset", null, null);
  }

  function getSessionBinding(sessionKey) {
    if (!sessionKey) return null;
    return sessionBindings.get(safeSessionSegment(sessionKey)) ?? null;
  }

  function listSessionBindings() {
    return [...sessionBindings.values()];
  }

  return {
    callTool,
    callMcpRpc,
    ensureInitialized,
    health,
    me,
    listChallenges,
    getRunSummary,
    getChallengeDetail,
    listAttachments,
    downloadAttachmentBytes,
    downloadChallengeExport,
    downloadBatchExport,
    uploadAttachment,
    publishChallenge,
    orchestrateRun,
    deleteChallenge,
    pollEvents,
    sendDirective,
    autopilotHeartbeat,
    listAutopilotNodes,
    controlAutopilotNode,
    openEventsStream,
    markBindingSolved,
    diagnose,
    resetSessions,
    getSessionId: sessionIdOf,
    getSessionBinding,
    listSessionBindings,
  };
}
