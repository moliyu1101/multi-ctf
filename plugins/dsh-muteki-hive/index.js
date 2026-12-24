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
    onSolvedTranscriptSync: (sessionKey, binding) =>
      uploadSessionTranscript({
        ctx,
        client,
        getConfig,
        sessionId: sessionKey,
        runId: binding?.runId,
        challengeKey: binding?.challengeKey,
      }).catch(() => null),
    onSlotEnded: (sessionKey, reason, binding) => {
      if (autopilot) autopilot.notifySlotEnded(sessionKey, reason, binding);
    },
    ...(typeof configOpts.pollIntervalMs === "number" ? { pollIntervalMs: configOpts.pollIntervalMs } : {}),
    ...(typeof configOpts.enableSse === "boolean" ? { enableSse: configOpts.enableSse } : {}),
    ...(typeof configOpts.stopDelayMs === "number" ? { stopDelayMs: configOpts.stopDelayMs } : {}),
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
