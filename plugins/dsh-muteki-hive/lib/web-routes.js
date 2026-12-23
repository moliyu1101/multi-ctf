import crypto from "node:crypto";
import { saveConfig, sanitizeConfig } from "./config.js";

const PLUGIN_VERSION = "2.1.0";
const MAX_BODY_BYTES = 512 * 1024;
const ROUTE_PREFIX = "/muteki-hive";

function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]" || hostname === "::1") return true;
  const parts = String(hostname || "").split(".");
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  );
}

export function isTrustedRequest(req) {
  const host = typeof req?.headers?.host === "string" ? req.headers.host : "";
  if (!host) return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false;

  const origin = req?.headers?.origin;
  if (typeof origin === "string" && origin !== "null") {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host !== hostUrl.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function sendJson(res, statusCode, payload) {
  try {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch {
    // connection closed
  }
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        try {
          req.destroy();
        } catch {
          // ignore
        }
        reject(new Error("请求体过大"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error("JSON 格式无效"));
      }
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function extractChallengesList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.challenges)) return payload.challenges;
  if (payload && Array.isArray(payload.items)) return payload.items;
  return [];
}

export function registerHiveWebRoutes(ctx, deps) {
  const { getConfig, setConfig, client, configOpts = {} } = deps;
  let webServer;
  try {
    webServer = ctx.get("webServer");
  } catch {
    webServer = undefined;
  }
  if (!webServer || typeof webServer.register !== "function") {
    return false;
  }

  const csrfToken = crypto.randomBytes(24).toString("hex");

  function checkPostAuth(req, res) {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method not allowed" });
      return false;
    }
    if (!isTrustedRequest(req)) {
      sendJson(res, 403, { ok: false, error: "forbidden origin" });
      return false;
    }
    const token = String(req?.headers?.["x-dsh-csrf"] ?? "");
    if (!token || token !== csrfToken) {
      sendJson(res, 403, { ok: false, error: "invalid csrf token" });
      return false;
    }
    return true;
  }

  async function handleCsrf(req, res) {
    if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
    if (!isTrustedRequest(req)) return sendJson(res, 403, { ok: false, error: "forbidden origin" });
    return sendJson(res, 200, { ok: true, token: csrfToken });
  }

  async function handleState(req, res) {
    if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
    if (!isTrustedRequest(req)) return sendJson(res, 403, { ok: false, error: "forbidden origin" });
    const cfg = getConfig();
    const safeCfg = sanitizeConfig(cfg);
    if (!cfg.enabled) {
      return sendJson(res, 200, {
        ok: true,
        version: PLUGIN_VERSION,
        status: "disabled",
        config: safeCfg,
        me: null,
        challenges: [],
      });
    }
    if (!cfg.url || !cfg.token) {
      return sendJson(res, 200, {
        ok: true,
        version: PLUGIN_VERSION,
        status: "unconfigured",
        config: safeCfg,
        me: null,
        challenges: [],
      });
    }

    try {
      const [meRes, chRes] = await Promise.all([
        client.me(null, 6000),
        client.listChallenges("all", 6000),
      ]);
      return sendJson(res, 200, {
        ok: true,
        version: PLUGIN_VERSION,
        status: "connected",
        config: safeCfg,
        me: meRes,
        challenges: extractChallengesList(chRes),
      });
    } catch (err) {
      return sendJson(res, 200, {
        ok: true,
        version: PLUGIN_VERSION,
        status: "offline",
        error: err instanceof Error ? err.message : String(err),
        config: safeCfg,
        me: null,
        challenges: [],
      });
    }
  }

  async function handleConfig(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const saved = saveConfig(body, configOpts);
      if (typeof setConfig === "function") setConfig(saved);
      client.resetSessions();
      const diag =
        saved.enabled && saved.url && saved.token
          ? await client.diagnose(null)
          : { ok: false, skipped: true, reason: !saved.enabled ? "disabled" : "unconfigured" };
      return sendJson(res, 200, {
        ok: true,
        config: sanitizeConfig(saved),
        diag,
      });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleTest(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const hasOverride = body.url !== undefined || (typeof body.token === "string" && body.token.trim() !== "");
      const diag = await client.diagnose(hasOverride ? body : null);
      return sendJson(res, 200, { ok: Boolean(diag.ok), diag });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handlePublish(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const name = String(body.name ?? "").trim();
      const description = String(body.description ?? "").trim();
      if (!name || !description) {
        return sendJson(res, 400, { ok: false, error: "题目名称和描述不能为空" });
      }
      const payload = {
        name,
        description,
        category: String(body.category || "misc").trim().toLowerCase(),
        target: String(body.target || "").trim(),
        flag_format: String(body.flag_format || "").trim(),
        orchestrate_mode: String(body.orchestrate_mode || "auto").trim(),
      };
      if (body.orchestrate_hint) payload.orchestrate_hint = String(body.orchestrate_hint).trim();
      if (body.expected_flags !== undefined) payload.expected_flags = Number(body.expected_flags) || 1;
      if (body.auto_solve_on_flag !== undefined) payload.auto_solve_on_flag = Boolean(body.auto_solve_on_flag);
      const created = await client.publishChallenge(payload);
      return sendJson(res, 200, { ok: true, result: created });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleChallengeDetail(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const runId = String(body.runId ?? "").trim();
      const challengeKey = String(body.challengeKey ?? "").trim();
      if (!runId && !challengeKey) {
        return sendJson(res, 400, { ok: false, error: "缺少 runId 或 challengeKey" });
      }
      const [summary, attachments] = await Promise.all([
        runId ? client.getRunSummary(runId) : Promise.resolve(null),
        challengeKey
          ? client.listAttachments(challengeKey).catch(() => ({ attachments: [] }))
          : Promise.resolve({ attachments: [] }),
      ]);
      const attachmentList = Array.isArray(attachments)
        ? attachments
        : Array.isArray(attachments?.attachments)
          ? attachments.attachments
          : [];
      return sendJson(res, 200, { ok: true, summary, attachments: attachmentList });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleOrchestrate(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const runId = String(body.runId ?? "").trim();
      if (!runId) return sendJson(res, 400, { ok: false, error: "缺少 runId" });
      const payload = {};
      if (body.hint) payload.hint = String(body.hint).trim();
      if (body.model) payload.model = String(body.model).trim();
      const result = await client.orchestrateRun(runId, payload);
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function handleDeleteChallenge(req, res) {
    if (!checkPostAuth(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const challengeKey = String(body.challengeKey ?? "").trim();
      if (!challengeKey) return sendJson(res, 400, { ok: false, error: "缺少 challengeKey" });
      const result = await client.deleteChallenge(challengeKey);
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const routes = [
    ["csrf", handleCsrf],
    ["state", handleState],
    ["config", handleConfig],
    ["test", handleTest],
    ["publish", handlePublish],
    ["challenge-detail", handleChallengeDetail],
    ["orchestrate", handleOrchestrate],
    ["delete-challenge", handleDeleteChallenge],
  ];

  for (const [slug, handler] of routes) {
    const fullPath = `${ROUTE_PREFIX}/${slug}`;
    ctx.effect(
      () => webServer.register({ kind: "exact", path: fullPath, handler }),
      `dsh-muteki-hive: route ${fullPath}`,
    );
  }
  return true;
}
