import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SKILLS = ["web", "pwn", "rev", "crypto", "misc"];
export const AVAILABLE_SKILLS = ["web", "pwn", "rev", "crypto", "misc", "forensics"];

export const VALID_PRIORITY_STRATEGIES = [
  "least_bees",
  "unassigned_first",
  "oldest",
  "newest",
];

export const DEFAULT_AUTOPILOT_CONFIG = Object.freeze({
  enabled: false,
  paused: false,
  maxConcurrent: 2,
  maxBeesPerChallenge: 0,
  priorityStrategy: "least_bees",
  categories: [],
  pollIntervalSec: 12,
  skipPendingFlag: true,
  nodeId: "",
});

export const DEFAULT_BACKUP_CONFIG = Object.freeze({
  enabled: false,
  url: "",
  username: "",
  password: "",
  autoSync: true,
});

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  url: "",
  token: "",
  agentLabel: "",
  skills: DEFAULT_SKILLS,
  autoInjectPrompt: true,
  autoStopOnSolved: true,
  notifyOnCandidateFlag: true,
  autoUploadTranscript: true,
  autoSaveLocalBundleOnSolved: true,
  autoEnableAgentTeam: true,
  timeoutMs: 30000,
  backup: DEFAULT_BACKUP_CONFIG,
  autopilot: DEFAULT_AUTOPILOT_CONFIG,
});

function defaultNodeId() {
  const raw = String(os.hostname() || "local")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `dsh-${raw || "local"}`;
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeStrategy(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return VALID_PRIORITY_STRATEGIES.includes(s) ? s : DEFAULT_AUTOPILOT_CONFIG.priorityStrategy;
}

function normalizeNodeId(raw) {
  const s = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return s || defaultNodeId();
}

function normalizeAutopilot(primary, fallback) {
  const p = primary && typeof primary === "object" ? primary : {};
  const f = fallback && typeof fallback === "object" ? fallback : {};
  const rawCats = p.categories !== undefined ? p.categories : f.categories;
  const categories = Array.isArray(rawCats) || typeof rawCats === "string"
    ? normalizeSkills(rawCats)
    : [];
  return {
    enabled:
      typeof p.enabled === "boolean"
        ? p.enabled
        : typeof f.enabled === "boolean"
          ? f.enabled
          : DEFAULT_AUTOPILOT_CONFIG.enabled,
    paused:
      typeof p.paused === "boolean"
        ? p.paused
        : typeof f.paused === "boolean"
          ? f.paused
          : DEFAULT_AUTOPILOT_CONFIG.paused,
    maxConcurrent: clampInt(
      p.maxConcurrent ?? f.maxConcurrent,
      1,
      10,
      DEFAULT_AUTOPILOT_CONFIG.maxConcurrent,
    ),
    maxBeesPerChallenge: clampInt(
      p.maxBeesPerChallenge ?? f.maxBeesPerChallenge,
      0,
      32,
      DEFAULT_AUTOPILOT_CONFIG.maxBeesPerChallenge,
    ),
    priorityStrategy: normalizeStrategy(p.priorityStrategy ?? f.priorityStrategy),
    categories,
    pollIntervalSec: clampInt(
      p.pollIntervalSec ?? f.pollIntervalSec,
      5,
      120,
      DEFAULT_AUTOPILOT_CONFIG.pollIntervalSec,
    ),
    skipPendingFlag:
      typeof p.skipPendingFlag === "boolean"
        ? p.skipPendingFlag
        : typeof f.skipPendingFlag === "boolean"
          ? f.skipPendingFlag
          : DEFAULT_AUTOPILOT_CONFIG.skipPendingFlag,
    nodeId: normalizeNodeId(p.nodeId || f.nodeId || ""),
  };
}

export function resolveDshHome(override) {
  const raw = override || process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.resolve(raw);
}

export function resolveConfigPath(opts = {}) {
  if (opts.configPath) return path.resolve(opts.configPath);
  return path.join(resolveDshHome(opts.dshHome), "muteki-hive.json");
}

export function normalizeUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let cleaned = trimmed.replace(/\/+$/, "");
  // Strip accidental /mcp or /hive suffixes so users can paste any console/MCP URL.
  cleaned = cleaned.replace(/\/(mcp|hive)$/i, "").replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`无效的 Hive 服务地址: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Hive 服务地址必须以 http:// 或 https:// 开头");
  }
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/+$/, "");
}

export function normalizeBackupUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`无效的 CCB 备份平台地址: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("CCB 备份平台地址必须以 http:// 或 https:// 开头");
  }
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/+$/, "");
}

function safeNormalizeBackupUrl(raw) {
  try {
    return normalizeBackupUrl(raw);
  } catch {
    return "";
  }
}

export function normalizeSkills(skills) {
  if (Array.isArray(skills)) {
    const out = [];
    const seen = new Set();
    for (const item of skills) {
      const s = String(item ?? "").trim().toLowerCase();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s.slice(0, 32));
    }
    return out;
  }
  if (typeof skills === "string") {
    return normalizeSkills(skills.split(/[,，\s]+/));
  }
  return [...DEFAULT_SKILLS];
}

export function clampTimeoutMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.timeoutMs;
  return Math.max(3000, Math.min(180000, Math.round(n)));
}

export function maskToken(token) {
  const s = String(token ?? "").trim();
  if (!s) return "";
  if (s.length <= 10) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function readRawJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const content = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function safeNormalizeUrl(raw) {
  try {
    return normalizeUrl(raw);
  } catch {
    return "";
  }
}

export function loadConfig(opts = {}) {
  const configPath = resolveConfigPath(opts);
  const env = opts.env ?? process.env;
  const fileData = readRawJson(configPath);
  const overrides = opts.defaults && typeof opts.defaults === "object" ? opts.defaults : {};

  const rawUrl =
    fileData.url ||
    overrides.url ||
    env.HIVE_URL ||
    env.MUTEKI_HIVE_URL ||
    "";
  const rawToken =
    fileData.token ||
    overrides.token ||
    env.HIVE_TOKEN ||
    env.MUTEKI_HIVE_TOKEN ||
    "";

  const enabled =
    typeof fileData.enabled === "boolean"
      ? fileData.enabled
      : typeof overrides.enabled === "boolean"
        ? overrides.enabled
        : DEFAULT_CONFIG.enabled;

  const autoInjectPrompt =
    typeof fileData.autoInjectPrompt === "boolean"
      ? fileData.autoInjectPrompt
      : typeof overrides.autoInjectPrompt === "boolean"
        ? overrides.autoInjectPrompt
        : DEFAULT_CONFIG.autoInjectPrompt;

  const autoStopOnSolved =
    typeof fileData.autoStopOnSolved === "boolean"
      ? fileData.autoStopOnSolved
      : typeof overrides.autoStopOnSolved === "boolean"
        ? overrides.autoStopOnSolved
        : DEFAULT_CONFIG.autoStopOnSolved;

  const notifyOnCandidateFlag =
    typeof fileData.notifyOnCandidateFlag === "boolean"
      ? fileData.notifyOnCandidateFlag
      : typeof overrides.notifyOnCandidateFlag === "boolean"
        ? overrides.notifyOnCandidateFlag
        : DEFAULT_CONFIG.notifyOnCandidateFlag;

  const autoUploadTranscript =
    typeof fileData.autoUploadTranscript === "boolean"
      ? fileData.autoUploadTranscript
      : typeof overrides.autoUploadTranscript === "boolean"
        ? overrides.autoUploadTranscript
        : DEFAULT_CONFIG.autoUploadTranscript;

  const autoSaveLocalBundleOnSolved =
    typeof fileData.autoSaveLocalBundleOnSolved === "boolean"
      ? fileData.autoSaveLocalBundleOnSolved
      : typeof overrides.autoSaveLocalBundleOnSolved === "boolean"
        ? overrides.autoSaveLocalBundleOnSolved
        : DEFAULT_CONFIG.autoSaveLocalBundleOnSolved;

  const autoEnableAgentTeam =
    typeof fileData.autoEnableAgentTeam === "boolean"
      ? fileData.autoEnableAgentTeam
      : typeof overrides.autoEnableAgentTeam === "boolean"
        ? overrides.autoEnableAgentTeam
        : DEFAULT_CONFIG.autoEnableAgentTeam;

  const agentLabel = String(
    fileData.agentLabel ?? overrides.agentLabel ?? env.HIVE_AGENT_LABEL ?? "",
  ).trim().slice(0, 64);

  const skills =
    fileData.skills !== undefined
      ? normalizeSkills(fileData.skills)
      : overrides.skills !== undefined
        ? normalizeSkills(overrides.skills)
        : [...DEFAULT_SKILLS];

  const timeoutMs = clampTimeoutMs(
    fileData.timeoutMs ?? overrides.timeoutMs ?? DEFAULT_CONFIG.timeoutMs,
  );

  const fileBackup = fileData.backup && typeof fileData.backup === "object" ? fileData.backup : {};
  const ovBackup = overrides.backup && typeof overrides.backup === "object" ? overrides.backup : {};
  const backup = {
    enabled:
      typeof fileBackup.enabled === "boolean"
        ? fileBackup.enabled
        : typeof ovBackup.enabled === "boolean"
          ? ovBackup.enabled
          : DEFAULT_BACKUP_CONFIG.enabled,
    url: safeNormalizeBackupUrl(fileBackup.url || ovBackup.url || env.CCB_BACKUP_URL || ""),
    username: String(fileBackup.username ?? ovBackup.username ?? env.CCB_BACKUP_USER ?? "").trim(),
    password: String(fileBackup.password ?? ovBackup.password ?? env.CCB_BACKUP_PASS ?? ""),
    autoSync:
      typeof fileBackup.autoSync === "boolean"
        ? fileBackup.autoSync
        : typeof ovBackup.autoSync === "boolean"
          ? ovBackup.autoSync
          : DEFAULT_BACKUP_CONFIG.autoSync,
  };

  const autopilot = normalizeAutopilot(fileData.autopilot, overrides.autopilot);

  return {
    enabled,
    url: safeNormalizeUrl(rawUrl),
    token: String(rawToken ?? "").trim(),
    agentLabel,
    skills,
    autoInjectPrompt,
    autoStopOnSolved,
    notifyOnCandidateFlag,
    autoUploadTranscript,
    autoSaveLocalBundleOnSolved,
    autoEnableAgentTeam,
    timeoutMs,
    backup,
    autopilot,
    configPath,
    configuredFromEnv: {
      url: !fileData.url && Boolean(env.HIVE_URL || env.MUTEKI_HIVE_URL),
      token: !fileData.token && Boolean(env.HIVE_TOKEN || env.MUTEKI_HIVE_TOKEN),
    },
  };
}

export function saveConfig(patch = {}, opts = {}) {
  const configPath = resolveConfigPath(opts);
  const existing = readRawJson(configPath);

  const next = {
    enabled:
      typeof existing.enabled === "boolean" ? existing.enabled : DEFAULT_CONFIG.enabled,
    url: typeof existing.url === "string" ? safeNormalizeUrl(existing.url) : "",
    token: typeof existing.token === "string" ? existing.token.trim() : "",
    agentLabel: typeof existing.agentLabel === "string" ? existing.agentLabel.trim() : "",
    skills:
      existing.skills !== undefined ? normalizeSkills(existing.skills) : [...DEFAULT_SKILLS],
    autoInjectPrompt:
      typeof existing.autoInjectPrompt === "boolean"
        ? existing.autoInjectPrompt
        : DEFAULT_CONFIG.autoInjectPrompt,
    autoStopOnSolved:
      typeof existing.autoStopOnSolved === "boolean"
        ? existing.autoStopOnSolved
        : DEFAULT_CONFIG.autoStopOnSolved,
    notifyOnCandidateFlag:
      typeof existing.notifyOnCandidateFlag === "boolean"
        ? existing.notifyOnCandidateFlag
        : DEFAULT_CONFIG.notifyOnCandidateFlag,
    autoUploadTranscript:
      typeof existing.autoUploadTranscript === "boolean"
        ? existing.autoUploadTranscript
        : DEFAULT_CONFIG.autoUploadTranscript,
    autoSaveLocalBundleOnSolved:
      typeof existing.autoSaveLocalBundleOnSolved === "boolean"
        ? existing.autoSaveLocalBundleOnSolved
        : DEFAULT_CONFIG.autoSaveLocalBundleOnSolved,
    autoEnableAgentTeam:
      typeof existing.autoEnableAgentTeam === "boolean"
        ? existing.autoEnableAgentTeam
        : DEFAULT_CONFIG.autoEnableAgentTeam,
    timeoutMs: clampTimeoutMs(existing.timeoutMs ?? DEFAULT_CONFIG.timeoutMs),
    backup: {
      enabled:
        typeof existing.backup?.enabled === "boolean"
          ? existing.backup.enabled
          : DEFAULT_BACKUP_CONFIG.enabled,
      url: typeof existing.backup?.url === "string" ? safeNormalizeBackupUrl(existing.backup.url) : "",
      username: typeof existing.backup?.username === "string" ? existing.backup.username.trim() : "",
      password: typeof existing.backup?.password === "string" ? existing.backup.password : "",
      autoSync:
        typeof existing.backup?.autoSync === "boolean"
          ? existing.backup.autoSync
          : DEFAULT_BACKUP_CONFIG.autoSync,
    },
    autopilot: normalizeAutopilot(existing.autopilot, DEFAULT_AUTOPILOT_CONFIG),
  };

  if (typeof patch.enabled === "boolean") {
    next.enabled = patch.enabled;
  }
  if (patch.url !== undefined) {
    next.url = normalizeUrl(patch.url);
  }
  if (patch.clearToken === true) {
    next.token = "";
  } else if (typeof patch.token === "string" && patch.token.trim() !== "") {
    next.token = patch.token.trim();
  }
  if (patch.agentLabel !== undefined) {
    next.agentLabel = String(patch.agentLabel ?? "").trim().slice(0, 64);
  }
  if (patch.skills !== undefined) {
    next.skills = normalizeSkills(patch.skills);
  }
  if (typeof patch.autoInjectPrompt === "boolean") {
    next.autoInjectPrompt = patch.autoInjectPrompt;
  }
  if (typeof patch.autoStopOnSolved === "boolean") {
    next.autoStopOnSolved = patch.autoStopOnSolved;
  }
  if (typeof patch.notifyOnCandidateFlag === "boolean") {
    next.notifyOnCandidateFlag = patch.notifyOnCandidateFlag;
  }
  if (typeof patch.autoUploadTranscript === "boolean") {
    next.autoUploadTranscript = patch.autoUploadTranscript;
  }
  if (typeof patch.autoSaveLocalBundleOnSolved === "boolean") {
    next.autoSaveLocalBundleOnSolved = patch.autoSaveLocalBundleOnSolved;
  }
  if (typeof patch.autoEnableAgentTeam === "boolean") {
    next.autoEnableAgentTeam = patch.autoEnableAgentTeam;
  }
  if (patch.timeoutMs !== undefined) {
    next.timeoutMs = clampTimeoutMs(patch.timeoutMs);
  }
  if (patch.backup && typeof patch.backup === "object") {
    const bp = patch.backup;
    if (typeof bp.enabled === "boolean") next.backup.enabled = bp.enabled;
    if (bp.url !== undefined) next.backup.url = normalizeBackupUrl(bp.url);
    if (bp.username !== undefined) next.backup.username = String(bp.username ?? "").trim();
    if (bp.clearPassword === true) {
      next.backup.password = "";
    } else if (typeof bp.password === "string" && bp.password !== "") {
      next.backup.password = bp.password;
    }
    if (typeof bp.autoSync === "boolean") next.backup.autoSync = bp.autoSync;
  }
  if (patch.autopilot && typeof patch.autopilot === "object") {
    next.autopilot = normalizeAutopilot(patch.autopilot, next.autopilot);
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Windows ACLs may ignore POSIX chmod
  }
  fs.renameSync(tmpPath, configPath);
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Windows ACLs may ignore POSIX chmod
  }

  return loadConfig(opts);
}

export function sanitizeConfig(cfg) {
  const safe = cfg && typeof cfg === "object" ? cfg : DEFAULT_CONFIG;
  return {
    enabled: Boolean(safe.enabled),
    url: String(safe.url ?? ""),
    tokenSet: Boolean(safe.token),
    tokenPreview: maskToken(safe.token),
    agentLabel: String(safe.agentLabel ?? ""),
    skills: normalizeSkills(safe.skills),
    autoInjectPrompt: Boolean(safe.autoInjectPrompt),
    autoStopOnSolved: safe.autoStopOnSolved !== false,
    notifyOnCandidateFlag: safe.notifyOnCandidateFlag !== false,
    autoUploadTranscript: safe.autoUploadTranscript !== false,
    autoSaveLocalBundleOnSolved: safe.autoSaveLocalBundleOnSolved !== false,
    autoEnableAgentTeam: safe.autoEnableAgentTeam !== false,
    timeoutMs: clampTimeoutMs(safe.timeoutMs),
    backup: {
      enabled: Boolean(safe.backup?.enabled),
      url: String(safe.backup?.url ?? ""),
      username: String(safe.backup?.username ?? ""),
      passwordSet: Boolean(safe.backup?.password),
      autoSync: safe.backup?.autoSync !== false,
    },
    autopilot: normalizeAutopilot(safe.autopilot, DEFAULT_AUTOPILOT_CONFIG),
    configPath: String(safe.configPath ?? ""),
  };
}
