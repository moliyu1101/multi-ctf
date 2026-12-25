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

function extractChallengesList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.challenges)) return payload.challenges;
  if (payload && Array.isArray(payload.items)) return payload.items;
  return [];
}

function challengeCcbSignature(ch) {
  const attCount = Number(ch?.binary_attachments ?? ch?.attachments ?? 0);
  return JSON.stringify([
    String(ch?.name || ""),
    String(ch?.category || ""),
    String(ch?.target || ""),
    String(ch?.flag_format || ""),
    Number.isFinite(attCount) ? attCount : 0,
  ]);
}

function backupFingerprintOf(cfg) {
  const b = cfg?.backup || {};
  return `${Boolean(b.enabled)}|${Boolean(b.autoSync)}|${String(b.url || "")}|${String(b.username || "")}`;
}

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
  let ccbBackup = null;
  let starter = null;
  let disposed = false;
  const syncStatusMap = new Map();
  const syncLocks = new Map();
  const ccbSyncedSignatures = new Map();
  const ccbFailedAt = new Map();
  let lastBackupFp = "";
  let ccbReconcilePromise = null;
  let ccbTimer = null;
  let ccbBootTimer = null;
  let ccbDebounceTimer = null;
  const ccbSyncState = {
    status: "idle",
    lastSyncAt: 0,
    syncedCount: 0,
    failedCount: 0,
    lastError: null,
    lastSyncedName: "",
  };
  const ccbReconcileIntervalMs =
    typeof configOpts.ccbReconcileIntervalMs === "number" ? configOpts.ccbReconcileIntervalMs : 30000;
  const ccbBootDelayMs =
    typeof configOpts.ccbBootDelayMs === "number" ? configOpts.ccbBootDelayMs : 4000;
  const ccbFailureCooldownMs =
    typeof configOpts.ccbFailureCooldownMs === "number" ? configOpts.ccbFailureCooldownMs : 30000;
  const syncRetryDelayMs =
    typeof configOpts.syncRetryDelayMs === "number" ? configOpts.syncRetryDelayMs : 2000;
  const flagSubmitSyncDelayMs =
    typeof configOpts.flagSubmitSyncDelayMs === "number" ? configOpts.flagSubmitSyncDelayMs : 1500;

  function ensureCcbFingerprint(cfg) {
    const fp = backupFingerprintOf(cfg);
    if (fp !== lastBackupFp) {
      ccbSyncedSignatures.clear();
      ccbFailedAt.clear();
      lastBackupFp = fp;
    }
  }

  function recordCcbSyncResult(res) {
    if (!res || res.skipped) return;
    const key = String(res.challengeKey || res.challenge?.challenge_key || "").trim();
    if (res.ok) {
      ccbSyncState.status = "ok";
      ccbSyncState.lastSyncAt = Date.now();
      ccbSyncState.syncedCount += 1;
      ccbSyncState.lastError = null;
      ccbSyncState.lastSyncedName = String(res.name || res.challenge?.name || key);
      if (key) {
        ccbFailedAt.delete(key);
        if (res.challenge && res.challenge.name !== undefined) {
          ccbSyncedSignatures.set(key, challengeCcbSignature(res.challenge));
        }
      }
    } else {
      ccbSyncState.status = "error";
      ccbSyncState.lastSyncAt = Date.now();
      ccbSyncState.failedCount += 1;
      ccbSyncState.lastError = String(res.error || "CCB 同步失败");
      if (key) ccbFailedAt.set(key, Date.now());
    }
  }

  function getCcbSyncStatus() {
    return { ...ccbSyncState, trackedCount: ccbSyncedSignatures.size };
  }

  function syncAllChallengesToCcb({ force = false, challenges: supplied = null } = {}) {
    if (ccbReconcilePromise) return ccbReconcilePromise;
    const cfg = getConfig();
    ensureCcbFingerprint(cfg);
    if (!cfg.enabled || !cfg.url || !cfg.token || !ccbBackup || !starter) {
      return Promise.resolve({
        ok: false,
        skipped: true,
        reason: "hive_unconfigured",
        total: 0,
        synced: 0,
        skippedCount: 0,
        failed: 0,
        errors: [],
        state: getCcbSyncStatus(),
      });
    }
    if (!force && !ccbBackup.isEnabledAndReady()) {
      return Promise.resolve({
        ok: true,
        skipped: true,
        reason: "backup_disabled",
        total: 0,
        synced: 0,
        skippedCount: 0,
        failed: 0,
        errors: [],
        state: getCcbSyncStatus(),
      });
    }

    ccbReconcilePromise = (async () => {
      const list = Array.isArray(supplied)
        ? supplied
        : extractChallengesList(await client.listChallenges("all", 10000));
      let synced = 0;
      let skipped = 0;
      let failed = 0;
      const errors = [];
      const now = Date.now();
      for (const ch of list) {
        if (disposed) break;
        const key = String(ch?.challenge_key || "").trim();
        if (!key) {
          skipped += 1;
          continue;
        }
        const sig = challengeCcbSignature(ch);
        if (!force && ccbSyncedSignatures.get(key) === sig) {
          skipped += 1;
          continue;
        }
        const lastFail = ccbFailedAt.get(key) || 0;
        if (!force && lastFail && now - lastFail < ccbFailureCooldownMs) {
          skipped += 1;
          continue;
        }
        try {
          await starter.backupChallengeToCcb({ challenge: ch, challengeKey: key, force });
          ccbSyncedSignatures.set(key, sig);
          ccbFailedAt.delete(key);
          synced += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failed += 1;
          errors.push({ challengeKey: key, name: ch?.name || key, error: msg });
        }
      }
      if (synced > 0 && failed === 0) {
        ccbSyncState.status = "ok";
        ccbSyncState.lastError = null;
      } else if (failed > 0) {
        ccbSyncState.status = "error";
        ccbSyncState.lastError = errors[0]?.error || "CCB 同步失败";
      }
      return {
        ok: failed === 0,
        total: list.length,
        synced,
        skipped,
        failed,
        errors,
        state: getCcbSyncStatus(),
      };
    })().finally(() => {
      ccbReconcilePromise = null;
    });
    return ccbReconcilePromise;
  }

  function notifyChallengesObserved(challenges) {
    if (disposed || !ccbBackup || !ccbBackup.isEnabledAndReady()) return;
    if (!Array.isArray(challenges) || challenges.length === 0) return;
    const cfg = getConfig();
    ensureCcbFingerprint(cfg);
    const now = Date.now();
    const hasNew = challenges.some((ch) => {
      const key = String(ch?.challenge_key || "").trim();
      if (!key) return false;
      const sig = challengeCcbSignature(ch);
      if (ccbSyncedSignatures.get(key) === sig) return false;
      const lastFail = ccbFailedAt.get(key) || 0;
      return !lastFail || now - lastFail >= ccbFailureCooldownMs;
    });
    if (!hasNew || ccbReconcilePromise || ccbDebounceTimer) return;
    ccbDebounceTimer = setTimeout(() => {
      ccbDebounceTimer = null;
      syncAllChallengesToCcb({ force: false, challenges }).catch(() => null);
    }, 300);
    if (ccbDebounceTimer && typeof ccbDebounceTimer.unref === "function") ccbDebounceTimer.unref();
  }

  function clearCcbTimers() {
    if (ccbTimer) {
      clearInterval(ccbTimer);
      ccbTimer = null;
    }
    if (ccbBootTimer) {
      clearTimeout(ccbBootTimer);
      ccbBootTimer = null;
    }
    if (ccbDebounceTimer) {
      clearTimeout(ccbDebounceTimer);
      ccbDebounceTimer = null;
    }
  }

  function startCcbReconciler() {
    clearCcbTimers();
    if (disposed || ccbReconcileIntervalMs <= 0) return;
    if (!ccbBackup || !ccbBackup.isEnabledAndReady()) return;
    const runTick = () => {
      if (disposed || !ccbBackup || !ccbBackup.isEnabledAndReady()) return;
      syncAllChallengesToCcb({ force: false }).catch(() => null);
    };
    if (ccbBootDelayMs <= 0) {
      runTick();
    } else {
      ccbBootTimer = setTimeout(() => {
        ccbBootTimer = null;
        runTick();
      }, ccbBootDelayMs);
      if (ccbBootTimer && typeof ccbBootTimer.unref === "function") ccbBootTimer.unref();
    }
    ccbTimer = setInterval(runTick, ccbReconcileIntervalMs);
    if (ccbTimer && typeof ccbTimer.unref === "function") ccbTimer.unref();
  }

  function onBackupConfigSaved(saved) {
    ensureCcbFingerprint(saved);
    startCcbReconciler();
  }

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
    onToolResult({ toolName, args, result, sessionKey, binding }) {
      const cfg = getConfig();
      if (toolName === "hive_publish_challenge" && result && result.ok !== false && ccbBackup?.isEnabledAndReady()) {
        const chObj = result.challenge && typeof result.challenge === "object" ? result.challenge : result;
        const chKey = String(chObj?.challenge_key || result?.challenge_key || "").trim();
        starter
          ?.backupChallengeToCcb({
            challenge: { ...(args && typeof args === "object" ? args : {}), ...chObj },
            challengeKey: chKey,
          })
          .catch(() => null);
      } else if (toolName === "hive_upload_attachment" && result && result.ok !== false && ccbBackup?.isEnabledAndReady()) {
        const chKey = String(args?.challenge_key || binding?.challengeKey || "").trim();
        if (chKey) {
          ccbSyncedSignatures.delete(chKey);
          starter?.backupChallengeToCcb({ challengeKey: chKey }).catch(() => null);
        }
      }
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

  ccbBackup = createCcbBackupClient(getConfig, {
    fetchImpl: configOpts.ccbFetchImpl ?? configOpts.fetchImpl,
  });

  starter = createChallengeStarter({
    ctx,
    client,
    ccbBackup,
    getConfig,
    onCcbSyncResult: recordCcbSyncResult,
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
    disposed = true;
    clearCcbTimers();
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
  startCcbReconciler();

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
      syncAllChallengesToCcb,
      getCcbSyncStatus,
      notifyChallengesObserved,
      onCcbSyncResult: recordCcbSyncResult,
      onBackupConfigSaved,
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
