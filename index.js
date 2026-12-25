import { createAutopilotEngine } from "./lib/autopilot.js";
import { createCcbBackupClient } from "./lib/ccb-backup.js";
import { loadConfig } from "./lib/config.js";
import { createHiveClient } from "./lib/hive-client.js";
import { buildHiveSystemPrompt } from "./lib/prompt.js";
import { createRealtimeBridge } from "./lib/realtime.js";
import { registerHiveTools } from "./lib/tools.js";
import {
  cancelSession,
  createChallengeStarter,
  dispatchSessionMessage,
  registerHiveWebRoutes,
  uploadSessionTranscript,
} from "./lib/web-routes.js";

export const name = "dsh-muteki-hive";
export const inject = ["tools"];

export function apply(ctx, config = {}) {
  const configOpts = {
    ...(config && typeof config === "object" ? config : {}),
  };
  const loadOpts = {
    ...(configOpts.dshHome ? { dshHome: configOpts.dshHome } : {}),
    ...(configOpts.configPath ? { configPath: configOpts.configPath } : {}),
    ...(configOpts.env ? { env: configOpts.env } : {}),
    defaults: configOpts,
  };

  let currentConfig = loadConfig(loadOpts);
  const getConfig = () => {
    currentConfig = loadConfig(loadOpts);
    return currentConfig;
  };
  const setConfig = (next) => {
    currentConfig = next;
  };

  let realtime = null;
  let autopilot = null;
  const syncStatusMap = new Map();
  const syncLocks = new Map();
  const syncRetryDelayMs =
    typeof configOpts.syncRetryDelayMs === "number" ? configOpts.syncRetryDelayMs : 2000;
  const flagSubmitSyncDelayMs =
    typeof configOpts.flagSubmitSyncDelayMs === "number" ? configOpts.flagSubmitSyncDelayMs : 1500;

  function getSyncStatus(sessionKey) {
    if (!sessionKey) return null;
    return syncStatusMap.get(String(sessionKey)) ?? null;
  }

  async function syncSessionLogs(sessionKey, binding, reason = "manual") {
    const sid = String(sessionKey || "").trim();
    const effKey = String(binding?.challengeKey || "").trim();
    if (!sid || !effKey) return null;

    const lock = syncLocks.get(sid);
    if (lock && lock.inFlight) {
      lock.pendingReason = reason;
      lock.pendingBinding = binding || lock.pendingBinding;
      return lock.promise;
    }

    const runSync = async (curBinding, curReason) => {
      syncStatusMap.set(sid, {
        ...(syncStatusMap.get(sid) || {}),
        status: "syncing",
        reason: curReason,
        at: Date.now(),
        error: null,
      });
      const cfg = getConfig();
      const saveLocal =
        cfg.autoSaveLocalBundleOnSolved !== false &&
        (curReason === "flag_confirmed" || curReason === "flag_submitted");
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const res = await uploadSessionTranscript({
            ctx,
            client,
            getConfig,
            sessionId: sid,
            runId: curBinding?.runId,
            challengeKey: curBinding?.challengeKey,
            includeSubagents: true,
            includeSystem: true,
            dshHome: loadOpts.dshHome,
            saveLocalBundle: saveLocal,
          });
          const statusDoc = {
            status: "synced",
            reason: curReason,
            at: Date.now(),
            filename: res.filename,
            jsonlFilename: res.jsonlFilename,
            reasoningBlocks: res.reasoningBlocks,
            subagentCount: res.subagentCount,
            totalTokens: res.totalTokens,
            localDir: res.localBundle?.dir || "",
            integrity: res.integrity,
            error: null,
          };
          syncStatusMap.set(sid, statusDoc);
          return res;
        } catch (err) {
          lastErr = err;
          if (attempt < 2 && syncRetryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, syncRetryDelayMs * (attempt + 1)));
          }
        }
      }
      const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr || "sync failed");
      syncStatusMap.set(sid, {
        ...(syncStatusMap.get(sid) || {}),
        status: "error",
        reason: curReason,
        at: Date.now(),
        error: errMsg,
      });
      throw lastErr || new Error(errMsg);
    };

    const entry = { inFlight: true, pendingReason: null, pendingBinding: binding, promise: null };
    syncLocks.set(sid, entry);
    entry.promise = (async () => {
      let curReason = reason;
      let curBinding = binding;
      let lastRes = null;
      try {
        while (true) {
          entry.pendingReason = null;
          lastRes = await runSync(curBinding, curReason);
          if (!entry.pendingReason) break;
          curReason = entry.pendingReason;
          curBinding = entry.pendingBinding || curBinding;
        }
        return lastRes;
      } finally {
        entry.inFlight = false;
        syncLocks.delete(sid);
      }
    })();
    return entry.promise;
  }

  const client = createHiveClient(getConfig, {
    fetchImpl: configOpts.fetchImpl,
    hostname: configOpts.hostname,
    onBindingChange({ type, sessionKey, binding }) {
      if (realtime) {
        if (type === "joined" && sessionKey && binding) {
          realtime.watchSession(sessionKey, binding);
        } else if (type === "left" && sessionKey) {
          realtime.unwatchSession(sessionKey);
        } else if (type === "reset") {
          realtime.disposeAll();
        }
      }
      if (autopilot) {
        if (type === "joined" && sessionKey && binding) {
          autopilot.notifyJoined(sessionKey, binding);
        } else if (type === "left" && sessionKey) {
          autopilot.notifyLeft(sessionKey);
        }
      }
    },
    onToolResult({ toolName, result, sessionKey, binding }) {
      const cfg = getConfig();
      if (cfg.autoUploadTranscript === false || !binding?.challengeKey) return;
      if (toolName === "hive_submit_flag" && result && result.ok !== false) {
        const trigger = () => syncSessionLogs(sessionKey, binding, "flag_submitted").catch(() => null);
        if (flagSubmitSyncDelayMs <= 0) trigger();
        else {
          const t = setTimeout(trigger, flagSubmitSyncDelayMs);
          if (t && typeof t.unref === "function") t.unref();
        }
      } else if (toolName === "hive_flag_verdict" && result && result.solved === true) {
        syncSessionLogs(sessionKey, binding, "flag_confirmed").catch(() => null);
      }
    },
  });

  const ccbBackup = createCcbBackupClient(getConfig, {
    fetchImpl: configOpts.ccbFetchImpl ?? configOpts.fetchImpl,
  });

  const starter = createChallengeStarter({
    ctx,
    client,
    ccbBackup,
    configOpts: {
      ...(loadOpts.dshHome ? { dshHome: loadOpts.dshHome } : {}),
      ...(loadOpts.configPath ? { configPath: loadOpts.configPath } : {}),
      ...(loadOpts.env ? { env: loadOpts.env } : {}),
    },
  });

  autopilot = createAutopilotEngine({
    client,
    getConfig,
    setConfig,
    startChallengeSession: configOpts.startChallengeSession || starter.startChallengeSession,
    configOpts: {
      ...(loadOpts.dshHome ? { dshHome: loadOpts.dshHome } : {}),
      ...(loadOpts.configPath ? { configPath: loadOpts.configPath } : {}),
      ...(loadOpts.env ? { env: loadOpts.env } : {}),
    },
    ...(typeof configOpts.autopilotBootDelayMs === "number" ? { bootDelayMs: configOpts.autopilotBootDelayMs } : {}),
    ...(typeof configOpts.autopilotLaunchDelayMs === "number" ? { launchDelayMs: configOpts.autopilotLaunchDelayMs } : {}),
    ...(configOpts.hostname ? { hostname: configOpts.hostname } : {}),
  });

  realtime = createRealtimeBridge({
    ctx,
    client,
    getConfig,
    dispatchMessage: dispatchSessionMessage,
    cancelSession,
    onSolvedTranscriptSync: (sessionKey, binding, reason) =>
      syncSessionLogs(sessionKey, binding, reason || "flag_confirmed"),
    onSlotEnded: (sessionKey, reason, binding) => {
      if (autopilot) autopilot.notifySlotEnded(sessionKey, reason, binding);
    },
    ...(typeof configOpts.pollIntervalMs === "number" ? { pollIntervalMs: configOpts.pollIntervalMs } : {}),
    ...(typeof configOpts.enableSse === "boolean" ? { enableSse: configOpts.enableSse } : {}),
    ...(typeof configOpts.stopDelayMs === "number" ? { stopDelayMs: configOpts.stopDelayMs } : {}),
    ...(typeof configOpts.postStopSyncDelayMs === "number" ? { postStopSyncDelayMs: configOpts.postStopSyncDelayMs } : {}),
  });

  // 1. Register all 22 native hive_* tools
  const toolDisposers = registerHiveTools(ctx, client, getConfig);
  ctx.effect(() => () => {
    if (autopilot) autopilot.dispose();
    if (realtime) realtime.disposeAll();
    client.resetSessions();
    while (toolDisposers.length > 0) {
      const dispose = toolDisposers.pop();
      try {
        dispose();
      } catch {
        // ignore individual disposal errors
      }
    }
  }, "dsh-muteki-hive: tools");

  autopilot.start();

  // 2. Lazily bind systemPrompt so collaboration rules auto-inject when connected
  let promptRegistered = false;
  const ensurePrompt = () => {
    if (promptRegistered) return true;
    let systemPrompt;
    try {
      systemPrompt = ctx.get("systemPrompt");
    } catch {
      systemPrompt = undefined;
    }
    if (!systemPrompt || typeof systemPrompt.section !== "function") return false;
    promptRegistered = true;
    ctx.effect(
      () =>
        systemPrompt.section({
          name: "muteki-hive:collaboration",
          order: 620,
          text: () => buildHiveSystemPrompt(getConfig()),
        }),
      "dsh-muteki-hive: systemPrompt",
    );
    return true;
  };

  ensurePrompt();
  if (!promptRegistered && typeof ctx.inject === "function") {
    try {
      ctx.inject(["systemPrompt"], () => {
        ensurePrompt();
      });
    } catch {
      // ignore if host subset omits inject
    }
  }

  // 3. Lazily bind webServer for the Desktop/Web UI panel routes
  let routesRegistered = false;
  const ensureRoutes = () => {
    if (routesRegistered) return true;
    const ok = registerHiveWebRoutes(ctx, {
      getConfig,
      setConfig,
      client,
      realtime,
      autopilot,
      starter,
      ccbBackup,
      getSyncStatus,
      syncSessionLogs,
      configOpts: {
        ...(loadOpts.dshHome ? { dshHome: loadOpts.dshHome } : {}),
        ...(loadOpts.configPath ? { configPath: loadOpts.configPath } : {}),
        ...(loadOpts.env ? { env: loadOpts.env } : {}),
      },
    });
    if (ok) routesRegistered = true;
    return ok;
  };

  ensureRoutes();
  if (!routesRegistered && typeof ctx.inject === "function") {
    try {
      ctx.inject(["webServer"], () => {
        ensureRoutes();
      });
    } catch {
      // ignore if host subset omits inject
    }
  }
}
