import os from "node:os";
import { saveConfig } from "./config.js";

function priorityWeight(p) {
  switch (String(p || "normal").toLowerCase()) {
    case "urgent":
    case "critical":
    case "p0":
      return 3;
    case "high":
    case "p1":
      return 2;
    case "low":
    case "p3":
      return 0;
    default:
      return 1;
  }
}

export function rankCandidateChallenges(challenges, opts = {}) {
  const {
    categories = [],
    maxBeesPerChallenge = 0,
    skipPendingFlag = true,
    priorityStrategy = "least_bees",
    excludeKeys = new Set(),
    pinnedKeys = [],
  } = opts;

  const exclude = excludeKeys instanceof Set ? excludeKeys : new Set(excludeKeys || []);
  const catSet = new Set(
    (Array.isArray(categories) ? categories : [])
      .map((s) => String(s || "").trim().toLowerCase())
      .filter(Boolean),
  );
  const pinnedOrder = new Map();
  if (Array.isArray(pinnedKeys)) {
    pinnedKeys.forEach((k, idx) => {
      if (k && !pinnedOrder.has(k)) pinnedOrder.set(k, idx);
    });
  }

  const list = (Array.isArray(challenges) ? challenges : []).filter((c) => {
    if (!c || c.status !== "active") return false;
    if (c.auto_dispatch === false) return false;
    const key = String(c.challenge_key || "").trim();
    if (!key || exclude.has(key)) return false;
    if (skipPendingFlag && Array.isArray(c.candidate_flags) && c.candidate_flags.length > 0) {
      return false;
    }
    if (catSet.size > 0) {
      const cat = String(c.category || "misc").trim().toLowerCase();
      if (!catSet.has(cat)) return false;
    }
    const online = Number(c.online_participants ?? c.online_count ?? 0);
    if (maxBeesPerChallenge > 0 && online >= maxBeesPerChallenge) {
      return false;
    }
    return true;
  });

  list.sort((a, b) => {
    const ka = String(a.challenge_key || "");
    const kb = String(b.challenge_key || "");
    const paPin = pinnedOrder.has(ka) ? pinnedOrder.get(ka) : Number.POSITIVE_INFINITY;
    const pbPin = pinnedOrder.has(kb) ? pinnedOrder.get(kb) : Number.POSITIVE_INFINITY;
    if (paPin !== pbPin) return paPin - pbPin;

    const pw = priorityWeight(b.priority) - priorityWeight(a.priority);
    if (pw !== 0) return pw;

    const oa = Number(a.online_participants ?? a.online_count ?? 0);
    const ob = Number(b.online_participants ?? b.online_count ?? 0);
    const ca = Number(a.created_at ?? 0);
    const cb = Number(b.created_at ?? 0);

    switch (priorityStrategy) {
      case "unassigned_first": {
        const ua = oa === 0 ? 0 : 1;
        const ub = ob === 0 ? 0 : 1;
        if (ua !== ub) return ua - ub;
        return ca - cb;
      }
      case "oldest":
        return ca - cb;
      case "newest":
        return cb - ca;
      default:
        if (oa !== ob) return oa - ob;
        return ca - cb;
    }
  });

  return list;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t && typeof t.unref === "function") t.unref();
  });
}

export function createAutopilotEngine({
  client,
  getConfig,
  setConfig,
  startChallengeSession,
  configOpts = {},
  bootDelayMs = 3000,
  launchDelayMs = 1000,
  debounceMs = 300,
  hostname = os.hostname(),
}) {
  const activeSlots = new Map();
  let pinnedKeys = [];
  const skippedKeys = new Set();
  const failures = new Map();
  let appliedControlVersion = 0;
  let lastQueue = [];
  let lastChallenges = [];
  let lastTickAt = 0;
  let lastAction = "";
  let lastError = null;
  let heartbeatUnsupported = false;
  let ticking = false;
  let disposed = false;
  let timer = null;
  let bootTimer = null;
  let debounceTimer = null;
  let currentPollSec = 12;

  function cfgOf() {
    const cfg = typeof getConfig === "function" ? getConfig() : {};
    return {
      root: cfg,
      ap: cfg?.autopilot || {
        enabled: false,
        paused: false,
        maxConcurrent: 2,
        maxBeesPerChallenge: 0,
        priorityStrategy: "least_bees",
        categories: [],
        pollIntervalSec: 12,
        skipPendingFlag: true,
        nodeId: `dsh-${String(hostname || "local").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-")}`,
      },
    };
  }

  function applyPinnedOrder(list) {
    if (!pinnedKeys.length) return list;
    const pinnedIdx = new Map();
    pinnedKeys.forEach((k, i) => pinnedIdx.set(k, i));
    return [...list].sort((a, b) => {
      const ia = pinnedIdx.has(a.challenge_key) ? pinnedIdx.get(a.challenge_key) : Number.POSITIVE_INFINITY;
      const ib = pinnedIdx.has(b.challenge_key) ? pinnedIdx.get(b.challenge_key) : Number.POSITIVE_INFINITY;
      return ia - ib;
    });
  }

  function clearTimers() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function scheduleInterval() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (disposed) return;
    const { root, ap } = cfgOf();
    if (!root.enabled || !root.url || !root.token || !ap.enabled) return;
    currentPollSec = Math.max(5, Math.min(120, Number(ap.pollIntervalSec || 12)));
    timer = setInterval(() => {
      reconcileAndTick({ force: false }).catch(() => {});
    }, currentPollSec * 1000);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function scheduleDebouncedTick() {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      reconcileAndTick({ force: false }).catch(() => {});
    }, Math.max(0, debounceMs));
    if (debounceTimer && typeof debounceTimer.unref === "function") debounceTimer.unref();
  }

  function reconcileBindings(challenges) {
    const challengeByKey = new Map();
    for (const c of challenges) {
      if (c && c.challenge_key) challengeByKey.set(String(c.challenge_key), c);
    }
    const bindings = typeof client.listSessionBindings === "function" ? client.listSessionBindings() : [];
    const boundKeys = new Set();

    for (const b of bindings) {
      const ck = String(b?.challengeKey || "").trim();
      if (!ck || b.solved) continue;
      boundKeys.add(ck);
      if (!activeSlots.has(ck)) {
        activeSlots.set(ck, {
          challengeKey: ck,
          challengeName: String(b.challengeName || challengeByKey.get(ck)?.name || ck),
          runId: String(b.runId || challengeByKey.get(ck)?.run_id || ""),
          sessionId: String(b.sessionKey || ""),
          workDir: "",
          startedAt: Number(b.joinedAt || Date.now()),
          source: "manual",
        });
      }
    }

    for (const [ck, slot] of [...activeSlots.entries()]) {
      const ch = challengeByKey.get(ck);
      const challengeClosed = !ch || ch.status !== "active" || ch.solved === true;
      const bindingMissing = slot.source === "manual" ? !boundKeys.has(ck) : (bindings.length >= 0 && !boundKeys.has(ck) && Date.now() - slot.startedAt > 15000);
      if (challengeClosed || bindingMissing) {
        activeSlots.delete(ck);
      }
    }
  }

  function buildExcludeSet(now) {
    const exclude = new Set([...activeSlots.keys(), ...skippedKeys]);
    for (const [k, f] of failures.entries()) {
      if (now < f.retryAfter) exclude.add(k);
    }
    return exclude;
  }

  async function reconcileAndTick({ force = false } = {}) {
    if (ticking || disposed) return getStatus();
    const { root } = cfgOf();
    let ap = cfgOf().ap;
    if (!root.enabled || !root.url || !root.token) {
      lastError = null;
      return getStatus();
    }
    if (!force && !ap.enabled && activeSlots.size === 0) {
      return getStatus();
    }

    ticking = true;
    try {
      const chRes = await client.listChallenges("all", 8000);
      const challenges = Array.isArray(chRes?.challenges) ? chRes.challenges : [];
      lastChallenges = challenges;
      reconcileBindings(challenges);

      const now = Date.now();
      const exclude = buildExcludeSet(now);
      let queue = rankCandidateChallenges(challenges, {
        categories: ap.categories,
        maxBeesPerChallenge: ap.maxBeesPerChallenge,
        skipPendingFlag: ap.skipPendingFlag,
        priorityStrategy: ap.priorityStrategy,
        excludeKeys: exclude,
        pinnedKeys,
      });

      // Heartbeat with server (graceful 404 fallback for older servers)
      if (!heartbeatUnsupported && typeof client.autopilotHeartbeat === "function") {
        try {
          const hb = await client.autopilotHeartbeat({
            node_id: ap.nodeId,
            label: root.agentLabel || ap.nodeId,
            engine: "dsh",
            host: hostname,
            enabled: Boolean(ap.enabled),
            paused: Boolean(ap.paused),
            max_concurrent: Number(ap.maxConcurrent || 2),
            max_bees_per_challenge: Number(ap.maxBeesPerChallenge || 0),
            priority_strategy: ap.priorityStrategy,
            categories: ap.categories,
            skip_pending_flag: ap.skipPendingFlag !== false,
            applied_control_version: appliedControlVersion,
            active_challenges: [...activeSlots.values()].map((s) => ({
              challenge_key: s.challengeKey,
              challenge_name: s.challengeName,
              run_id: s.runId,
              session_id: s.sessionId,
              started_at: s.startedAt / 1000,
              source: s.source,
            })),
            exclude_keys: [...exclude],
            queued_preview: queue.slice(0, 8).map((c) => c.challenge_key),
            last_action: lastAction,
          });
          if (hb?.remote_control && Number(hb.remote_control.version || 0) > appliedControlVersion) {
            const rc = hb.remote_control;
            const patch = {};
            if (typeof rc.paused === "boolean") patch.paused = rc.paused;
            if (Number.isFinite(Number(rc.max_concurrent))) {
              patch.maxConcurrent = Math.max(1, Math.min(10, Math.round(Number(rc.max_concurrent))));
            }
            appliedControlVersion = Number(rc.version);
            if (Object.keys(patch).length > 0) {
              const saved = saveConfig({ autopilot: patch }, configOpts);
              if (typeof setConfig === "function") setConfig(saved);
              ap = saved.autopilot;
              lastAction = `收到平台调度指令 v${appliedControlVersion}`;
            }
          }
          if (Array.isArray(hb?.recommended_queue)) {
            const filtered = hb.recommended_queue.filter((c) => {
              const ck = String(c?.challenge_key || "");
              return ck && !exclude.has(ck);
            });
            queue = applyPinnedOrder(filtered);
          }
        } catch (err) {
          const msg = String(err?.message || err);
          if (msg.includes("404") || msg.toLowerCase().includes("not found")) {
            heartbeatUnsupported = true;
          } else {
            lastError = msg;
          }
        }
      }

      lastQueue = queue;
      lastTickAt = Date.now();
      lastError = null;

      if (ap.enabled && !ap.paused && typeof startChallengeSession === "function") {
        const limit = Math.max(1, Math.min(10, Number(ap.maxConcurrent || 2)));
        for (const ch of queue) {
          if (disposed || activeSlots.size >= limit) break;
          const ck = String(ch?.challenge_key || "").trim();
          const name = String(ch?.name || ck);
          if (!ck || activeSlots.has(ck)) continue;
          try {
            const started = await startChallengeSession({
              challengeKey: ck,
              challengeName: name,
              autoClaim: true,
              source: "auto",
            });
            activeSlots.set(ck, {
              challengeKey: ck,
              challengeName: name,
              runId: String(started?.binding?.runId || ch.run_id || ""),
              sessionId: String(started?.sessionId || ""),
              workDir: String(started?.workDir || ""),
              startedAt: Date.now(),
              source: "auto",
            });
            pinnedKeys = pinnedKeys.filter((k) => k !== ck);
            failures.delete(ck);
            lastAction = `自动开解：${name}`;
            if (launchDelayMs > 0 && activeSlots.size < limit) {
              await sleep(launchDelayMs);
            }
          } catch (err) {
            const prev = failures.get(ck) || { count: 0 };
            const count = prev.count + 1;
            const backoffMs = Math.min(300000, count * 30000);
            const msg = err instanceof Error ? err.message : String(err);
            failures.set(ck, { count, retryAfter: Date.now() + backoffMs, lastError: msg });
            lastAction = `启动失败：${name}`;
            lastError = msg;
          }
        }
        // Refresh queue snapshot after launches
        const postExclude = buildExcludeSet(Date.now());
        lastQueue = lastQueue.filter((c) => !postExclude.has(String(c?.challenge_key || "")));
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      ticking = false;
    }
    return getStatus();
  }

  function start() {
    clearTimers();
    if (disposed) return;
    const { root, ap } = cfgOf();
    if (!root.enabled || !root.url || !root.token || !ap.enabled) return;
    scheduleInterval();
    if (bootDelayMs <= 0) {
      reconcileAndTick({ force: false }).catch(() => {});
    } else {
      bootTimer = setTimeout(() => {
        bootTimer = null;
        reconcileAndTick({ force: false }).catch(() => {});
      }, bootDelayMs);
      if (bootTimer && typeof bootTimer.unref === "function") bootTimer.unref();
    }
  }

  function stop() {
    clearTimers();
  }

  function dispose() {
    disposed = true;
    clearTimers();
  }

  function onConfigSaved(saved) {
    heartbeatUnsupported = false;
    if (saved?.autopilot?.enabled) {
      scheduleInterval();
      scheduleDebouncedTick();
    } else {
      stop();
    }
  }

  function notifyJoined(sessionKey, binding) {
    const ck = String(binding?.challengeKey || "").trim();
    if (!ck) return;
    if (!activeSlots.has(ck)) {
      activeSlots.set(ck, {
        challengeKey: ck,
        challengeName: String(binding.challengeName || ck),
        runId: String(binding.runId || ""),
        sessionId: String(sessionKey || ""),
        workDir: "",
        startedAt: Number(binding.joinedAt || Date.now()),
        source: "manual",
      });
    }
  }

  function notifyLeft(sessionKey) {
    let removed = false;
    for (const [ck, slot] of [...activeSlots.entries()]) {
      if (slot.sessionId === sessionKey) {
        activeSlots.delete(ck);
        lastAction = `会话离开释放槽位：${slot.challengeName}`;
        removed = true;
      }
    }
    const { ap } = cfgOf();
    if (removed && ap.enabled && !ap.paused) {
      scheduleDebouncedTick();
    }
  }

  function notifySlotEnded(sessionKey, reason, binding) {
    const targetKey = String(binding?.challengeKey || "").trim();
    let endedName = targetKey;
    for (const [ck, slot] of [...activeSlots.entries()]) {
      if (slot.sessionId === sessionKey || (targetKey && ck === targetKey)) {
        endedName = slot.challengeName || ck;
        activeSlots.delete(ck);
      }
    }
    if (reason === "directive_stop" && targetKey) {
      skippedKeys.add(targetKey);
      lastAction = `平台停机释放并跳过：${endedName}`;
    } else if (reason === "solved") {
      lastAction = `题目解出释放槽位：${endedName}`;
    }
    const { ap } = cfgOf();
    if (ap.enabled && !ap.paused) {
      scheduleDebouncedTick();
    }
  }

  function updateSettings(patch = {}) {
    const saved = saveConfig({ autopilot: patch }, configOpts);
    if (typeof setConfig === "function") setConfig(saved);
    onConfigSaved(saved);
    if (saved.autopilot.enabled && !saved.autopilot.paused) {
      return reconcileAndTick({ force: true });
    }
    return Promise.resolve(getStatus());
  }

  function queueAction(action, challengeKey) {
    const ck = String(challengeKey || "").trim();
    const act = String(action || "").trim().toLowerCase();
    if (act === "clear_skips") {
      skippedKeys.clear();
      failures.clear();
      lastAction = "已清空跳过与冷却列表";
    } else if (!ck) {
      throw new Error("缺少 challengeKey");
    } else if (act === "pin") {
      skippedKeys.delete(ck);
      failures.delete(ck);
      pinnedKeys = [ck, ...pinnedKeys.filter((k) => k !== ck)];
      lastAction = `已插队：${ck}`;
    } else if (act === "unpin") {
      pinnedKeys = pinnedKeys.filter((k) => k !== ck);
    } else if (act === "skip") {
      skippedKeys.add(ck);
      pinnedKeys = pinnedKeys.filter((k) => k !== ck);
      lastAction = `已跳过：${ck}`;
    } else if (act === "unskip") {
      skippedKeys.delete(ck);
      failures.delete(ck);
      lastAction = `已恢复入队：${ck}`;
    } else {
      throw new Error(`未知队列操作：${act}`);
    }
    // Recompute local queue immediately for snappy UI response
    const { ap } = cfgOf();
    if (lastChallenges.length > 0) {
      const exclude = buildExcludeSet(Date.now());
      lastQueue = rankCandidateChallenges(lastChallenges, {
        categories: ap.categories,
        maxBeesPerChallenge: ap.maxBeesPerChallenge,
        skipPendingFlag: ap.skipPendingFlag,
        priorityStrategy: ap.priorityStrategy,
        excludeKeys: exclude,
        pinnedKeys,
      });
    } else {
      lastQueue = applyPinnedOrder(lastQueue.filter((c) => !skippedKeys.has(c.challenge_key)));
    }
    if (ap.enabled && !ap.paused && (act === "pin" || act === "unskip" || act === "clear_skips")) {
      scheduleDebouncedTick();
    }
    return getStatus();
  }

  function getStatus() {
    const { ap } = cfgOf();
    const nameMap = new Map();
    for (const c of lastChallenges) {
      if (c && c.challenge_key) nameMap.set(c.challenge_key, c.name || c.challenge_key);
    }
    return {
      enabled: Boolean(ap.enabled),
      paused: Boolean(ap.paused),
      maxConcurrent: Number(ap.maxConcurrent || 2),
      maxBeesPerChallenge: Number(ap.maxBeesPerChallenge || 0),
      priorityStrategy: ap.priorityStrategy,
      categories: Array.isArray(ap.categories) ? [...ap.categories] : [],
      pollIntervalSec: Number(ap.pollIntervalSec || 12),
      skipPendingFlag: ap.skipPendingFlag !== false,
      nodeId: ap.nodeId,
      activeSlots: [...activeSlots.values()],
      queue: lastQueue.map((c, idx) => ({
        position: idx + 1,
        challenge_key: c.challenge_key,
        name: c.name || c.challenge_key,
        category: c.category || "misc",
        priority: c.priority || "normal",
        online_participants: Number(c.online_participants ?? 0),
        pinned: pinnedKeys.includes(c.challenge_key),
      })),
      skipped: [...skippedKeys].map((ck) => ({
        challenge_key: ck,
        name: nameMap.get(ck) || ck,
      })),
      failures: [...failures.entries()].map(([ck, f]) => ({
        challenge_key: ck,
        name: nameMap.get(ck) || ck,
        count: f.count,
        retryAfter: f.retryAfter,
        lastError: f.lastError,
      })),
      lastTickAt,
      lastAction,
      lastError,
      remoteControlVersion: appliedControlVersion,
      heartbeatSupported: !heartbeatUnsupported,
    };
  }

  return {
    start,
    stop,
    dispose,
    onConfigSaved,
    reconcileAndTick,
    notifyJoined,
    notifyLeft,
    notifySlotEnded,
    updateSettings,
    queueAction,
    getStatus,
  };
}
