import { normalizeBackupUrl } from "./config.js";
import { isTranscriptFilename } from "./attachments.js";

function formatBackupDescription(challenge) {
  const parts = [];
  const desc = String(challenge?.description || "").trim();
  if (desc) parts.push(desc);
  const meta = [];
  if (challenge?.target) meta.push(`靶机地址：${challenge.target}`);
  if (challenge?.flag_format) meta.push(`Flag 格式：${challenge.flag_format}`);
  if (challenge?.challenge_key) meta.push(`Hive Key：${challenge.challenge_key}`);
  if (meta.length > 0) {
    if (parts.length > 0) parts.push("");
    parts.push(meta.join("\n"));
  }
  return parts.join("\n");
}

function mapCategory(raw) {
  const c = String(raw || "").trim().toLowerCase();
  if (!c) return "未分类";
  const table = {
    web: "Web",
    pwn: "Pwn",
    rev: "Reverse",
    reverse: "Reverse",
    crypto: "Crypto",
    misc: "Misc",
    forensics: "Forensics",
  };
  return table[c] || String(raw).trim();
}

export function createCcbBackupClient(getConfig, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  let cachedToken = "";
  let cachedFingerprint = "";

  function resolveBackup(override = null) {
    const base = (typeof getConfig === "function" ? getConfig()?.backup : null) || {};
    const urlRaw = override?.url !== undefined ? override.url : base.url;
    const url = urlRaw ? normalizeBackupUrl(urlRaw) : "";
    const username = String(override?.username !== undefined ? override.username : (base.username || "")).trim();
    const password =
      override?.password !== undefined && override.password !== ""
        ? String(override.password)
        : String(base.password || "");
    const enabled = override?.enabled !== undefined ? Boolean(override.enabled) : Boolean(base.enabled);
    const autoSync = override?.autoSync !== undefined ? Boolean(override.autoSync) : base.autoSync !== false;
    return { enabled, autoSync, url, username, password };
  }

  async function login(cfg) {
    if (!cfg.url) throw new Error("尚未配置 CCB 备份平台地址");
    if (!cfg.username || !cfg.password) throw new Error("尚未配置 CCB 备份平台账号或密码");

    const fp = `${cfg.url}|${cfg.username}|${cfg.password}`;
    if (cachedToken && cachedFingerprint === fp) {
      return cachedToken;
    }

    const res = await fetchImpl(`${cfg.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username: cfg.username, password: cfg.password }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch {}
    if (!res.ok || !data?.token) {
      throw new Error(`CCB 登录失败（HTTP ${res.status}）：${data?.error || text.slice(0, 120) || res.statusText}`);
    }
    cachedToken = String(data.token);
    cachedFingerprint = fp;
    return cachedToken;
  }

  async function authedRequest(cfg, method, apiPath, { body, raw, contentType, timeoutMs = 20000 } = {}) {
    let token = await login(cfg);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
      const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
      if (raw !== undefined) {
        headers["content-type"] = contentType || "application/octet-stream";
        init.body = raw;
      } else if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await fetchImpl(`${cfg.url}${apiPath}`, init);
      if (res.status === 401 && attempt === 0) {
        cachedToken = "";
        token = await login(cfg);
        continue;
      }
      const text = await res.text();
      let data = {};
      try { data = JSON.parse(text); } catch {}
      if (!res.ok) {
        throw new Error(`CCB ${method} ${apiPath} 失败（HTTP ${res.status}）：${data?.error || text.slice(0, 150)}`);
      }
      return data;
    }
    throw new Error("CCB 请求失败：认证重试后仍被拒绝");
  }

  async function testConnection(overrideBackup = null) {
    const started = Date.now();
    try {
      const cfg = resolveBackup(overrideBackup);
      if (!cfg.url) return { ok: false, latencyMs: Date.now() - started, error: "尚未填写 CCB 平台地址" };
      if (!cfg.username || !cfg.password) {
        return { ok: false, latencyMs: Date.now() - started, error: "尚未填写 CCB 账号或密码" };
      }
      cachedToken = "";
      await login(cfg);
      const [meRes, chRes] = await Promise.all([
        authedRequest(cfg, "GET", "/api/auth/me", { timeoutMs: 8000 }),
        authedRequest(cfg, "GET", "/api/challenges", { timeoutMs: 8000 }),
      ]);
      const user = meRes?.user || meRes || {};
      const challenges = Array.isArray(chRes?.challenges) ? chRes.challenges : [];
      return {
        ok: true,
        latencyMs: Date.now() - started,
        username: String(user.username || cfg.username),
        role: String(user.role || "member"),
        challengeCount: challenges.length,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function syncChallenge({ challenge, attachments = [], downloadBytes, overrideBackup = null }) {
    const cfg = resolveBackup(overrideBackup);
    if (!cfg.url || !cfg.username || !cfg.password) {
      throw new Error("CCB 备份平台未配置完整（请检查 URL / 账号 / 密码）");
    }
    const name = String(challenge?.name || challenge?.challenge_key || "").trim();
    if (!name) throw new Error("题目名称为空，无法备份到 CCB");

    const category = mapCategory(challenge?.category);
    const description = formatBackupDescription(challenge);

    const listRes = await authedRequest(cfg, "GET", "/api/challenges");
    const existingList = Array.isArray(listRes?.challenges) ? listRes.challenges : [];
    const keyMarker = challenge?.challenge_key ? `Hive Key：${challenge.challenge_key}` : "";
    const existing = existingList.find((item) => {
      if (String(item?.name || "").trim() === name) return true;
      if (keyMarker && String(item?.description || "").includes(keyMarker)) return true;
      return false;
    });

    let ccbChallengeId;
    let created = false;
    let existingAtts = [];

    if (existing && existing.id !== undefined) {
      ccbChallengeId = existing.id;
      existingAtts = Array.isArray(existing.attachments) ? existing.attachments : [];
      await authedRequest(cfg, "PATCH", `/api/admin/challenges/${encodeURIComponent(ccbChallengeId)}`, {
        body: { name, category, description },
      });
    } else {
      const createdRes = await authedRequest(cfg, "POST", "/api/admin/challenges", {
        body: { name, category, description },
      });
      ccbChallengeId = createdRes?.challenge?.id ?? createdRes?.id;
      if (ccbChallengeId === undefined || ccbChallengeId === null) {
        const refreshed = await authedRequest(cfg, "GET", "/api/challenges");
        const found = (refreshed?.challenges || []).find((item) => String(item?.name || "").trim() === name);
        ccbChallengeId = found?.id;
        existingAtts = Array.isArray(found?.attachments) ? found.attachments : [];
      }
      created = true;
    }

    if (ccbChallengeId === undefined || ccbChallengeId === null) {
      throw new Error("CCB 创建题目后未能获取题目 ID");
    }

    const uploaded = [];
    const skipped = [];

    for (const att of Array.isArray(attachments) ? attachments : []) {
      const filename = String(att?.filename || att?.name || "").trim();
      if (!filename || isTranscriptFilename(filename)) continue;
      const expectedSize = Number(att?.size || 0);
      const alreadyThere = existingAtts.some(
        (ea) =>
          String(ea?.filename || "") === filename &&
          (!expectedSize || Number(ea?.size || 0) === expectedSize),
      );
      if (alreadyThere) {
        skipped.push(filename);
        continue;
      }

      let bytes = att?.bytes ?? null;
      if (!bytes && typeof downloadBytes === "function") {
        const dl = await downloadBytes(att);
        bytes = dl?.bytes ?? dl;
      }
      if (!bytes) continue;

      await authedRequest(
        cfg,
        "POST",
        `/api/admin/challenges/${encodeURIComponent(ccbChallengeId)}/attachments?filename=${encodeURIComponent(filename)}`,
        { raw: bytes, contentType: "application/octet-stream", timeoutMs: 60000 },
      );
      uploaded.push(filename);
    }

    return {
      ok: true,
      ccbChallengeId,
      name,
      created,
      uploaded,
      skipped,
    };
  }

  return {
    testConnection,
    syncChallenge,
    isEnabledAndReady() {
      const cfg = resolveBackup();
      return Boolean(cfg.enabled && cfg.autoSync && cfg.url && cfg.username && cfg.password);
    },
  };
}
