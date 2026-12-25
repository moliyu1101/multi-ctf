const DEFAULT_POLL_MS = 4000;
const MAX_NOTIFICATIONS = 30;

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t && typeof t.unref === "function") t.unref();
  });
}

function parseSseFrames(buffer) {
  const frames = [];
  let rest = buffer;
  while (true) {
    const match = /\r?\n\r?\n/.exec(rest);
    if (!match) break;
    const rawBlock = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    let id = null;
    let event = "message";
    const dataLines = [];
    for (const line of rawBlock.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      const idx = line.indexOf(":");
      const field = idx === -1 ? line : line.slice(0, idx);
      const value = idx === -1 ? "" : line.slice(idx + 1).replace(/^ /, "");
      if (field === "id") id = Number(value);
      else if (field === "event") event = value.trim() || "message";
      else if (field === "data") dataLines.push(value);
    }
    if (dataLines.length > 0) {
      let parsed = null;
      try {
        parsed = JSON.parse(dataLines.join("\n"));
      } catch {
        parsed = { raw: dataLines.join("\n") };
      }
      frames.push({
        id: Number.isFinite(id) ? id : (Number.isFinite(parsed?.id) ? parsed.id : 0),
        kind: parsed?.kind || event,
        ts: parsed?.ts || Date.now() / 1000,
        data: parsed?.data ?? parsed,
      });
    }
  }
  return { frames, rest };
}

function isTargetMatch(data, binding, cfg) {
  if (!data || typeof data !== "object") return true;
  const targetWid = String(data.target_worker_id || "").trim();
  const targetLabel = String(data.target_label || "").trim();
  if (targetWid && binding?.workerId && targetWid !== binding.workerId) return false;
  if (targetLabel) {
    const myLabel = String(cfg?.agentLabel || "").trim();
    if (myLabel && targetLabel !== myLabel && targetLabel !== binding?.workerId) return false;
  }
  return true;
}

export function createRealtimeBridge({
  ctx,
  client,
  getConfig,
  dispatchMessage,
  cancelSession,
  onSolvedTranscriptSync,
  onSlotEnded,
  pollIntervalMs = DEFAULT_POLL_MS,
  enableSse = true,
  stopDelayMs = 150,
  postStopSyncDelayMs = 1200,
}) {
  const watchers = new Map();
  const notifications = new Map();
  let disposed = false;

  function pushNotification(sessionKey, item) {
    let list = notifications.get(sessionKey);
    if (!list) {
      list = [];
      notifications.set(sessionKey, list);
    }
    list.unshift({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      ...item,
    });
    if (list.length > MAX_NOTIFICATIONS) {
      list.length = MAX_NOTIFICATIONS;
    }
  }

  async function safeCancel(sessionKey) {
    if (typeof cancelSession !== "function") return;
    try {
      await cancelSession(ctx, sessionKey);
    } catch {
      // ignore cancel errors
    }
  }

  async function safeDispatch(sessionKey, text) {
    if (typeof dispatchMessage !== "function") return;
    try {
      await dispatchMessage(ctx, sessionKey, text);
    } catch {
      // ignore dispatch errors
    }
  }

  async function handleEvent(sessionKey, w, ev) {
    if (!ev || w.stopped || disposed) return;
    const evId = Number(ev.id || 0);
    if (evId > 0) {
      if (w.seenIds.has(evId)) return;
      w.seenIds.add(evId);
      if (evId > w.lastEventId) w.lastEventId = evId;
    }

    const cfg = typeof getConfig === "function" ? getConfig() : {};
    const binding = w.binding;
    const kind = String(ev.kind || "");
    const data = ev.data || {};
    const chName = binding.challengeName || binding.challengeKey;

    if (kind === "flag_confirmed") {
      const flag = String(data.flag || "");
      const solved = data.solved === true;
      const dedupeKey = `confirmed:${flag}:${solved ? "1" : "0"}`;
      if (w.seenFlags.has(dedupeKey)) return;
      w.seenFlags.add(dedupeKey);

      if (solved) {
        if (w.solvedNotified) return;
        w.solvedNotified = true;
        if (typeof client.markBindingSolved === "function") {
          client.markBindingSolved(sessionKey, flag);
        }
        binding.solved = true;
        binding.confirmedFlag = flag;

        const alertText = `题目「${chName}」已确认解出${flag ? `：${flag}` : ""}`;
        pushNotification(sessionKey, {
          kind: "solved",
          title: "题目已解出（自动停机）",
          message: alertText,
          flag,
        });

        if (cfg.autoStopOnSolved !== false) {
          await safeCancel(sessionKey);
          if (stopDelayMs > 0) await sleep(stopDelayMs);
          await safeDispatch(
            sessionKey,
            `🛑 [Muteki Hive 平台实时通知] ${alertText}！已自动中断当前解题任务，避免重复消耗。请仅用一句话确认收工，不要再调用任何工具。`,
          );
        } else {
          await safeDispatch(
            sessionKey,
            `✅ [Muteki Hive 平台实时通知] ${alertText}！请尽快收尾并调用 hive_leave 释放租约。`,
          );
        }
        if (cfg.autoUploadTranscript !== false && typeof onSolvedTranscriptSync === "function") {
          if (postStopSyncDelayMs > 0) await sleep(postStopSyncDelayMs);
          try {
            const syncRes = await onSolvedTranscriptSync(sessionKey, binding, "flag_confirmed");
            if (syncRes && syncRes.ok) {
              pushNotification(sessionKey, {
                kind: "log_synced",
                title: "已自动同步完整推理日志与对话",
                message: `${syncRes.reasoningBlocks || 0} 个推理块 / ${syncRes.subagentCount || 0} 个子智能体 / ${syncRes.totalTokens || 0} tokens`,
              });
            }
          } catch (err) {
            pushNotification(sessionKey, {
              kind: "log_sync_error",
              title: "自动同步推理日志失败",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (typeof onSlotEnded === "function") {
          Promise.resolve(onSlotEnded(sessionKey, "solved", binding)).catch(() => {});
        }
      }
      return;
    }

    if (kind === "platform_directive") {
      if (!isTargetMatch(data, binding, cfg)) return;
      const dirId = String(data.directive_id || evId || "");
      if (dirId && w.seenDirectives.has(dirId)) return;
      if (dirId) w.seenDirectives.add(dirId);

      const action = String(data.action || "message").toLowerCase();
      const from = String(data.from || "平台队长");
      const msg = String(data.message || "").trim();

      pushNotification(sessionKey, {
        kind: `directive_${action}`,
        title: action === "stop" ? "平台下达停机指令" : action === "steer" ? "平台下达转向指令" : "平台消息",
        message: `${from}: ${msg}`,
      });

      if (action === "stop") {
        await safeCancel(sessionKey);
        if (stopDelayMs > 0) await sleep(stopDelayMs);
        await safeDispatch(
          sessionKey,
          `🛑 [Muteki Hive 平台停机指令] 来自 ${from}：${msg || "立即停止当前解题任务"}。已自动中断当前执行，请仅用一句话确认收工，不要再调用任何工具。`,
        );
        if (cfg.autoUploadTranscript !== false && typeof onSolvedTranscriptSync === "function") {
          if (postStopSyncDelayMs > 0) await sleep(postStopSyncDelayMs);
          try {
            await onSolvedTranscriptSync(sessionKey, binding, "directive_stop");
          } catch {
            // ignore sync error on stop
          }
        }
        if (typeof onSlotEnded === "function") {
          Promise.resolve(onSlotEnded(sessionKey, "directive_stop", binding)).catch(() => {});
        }
      } else if (action === "steer") {
        await safeCancel(sessionKey);
        if (stopDelayMs > 0) await sleep(stopDelayMs);
        await safeDispatch(
          sessionKey,
          `🧭 [Muteki Hive 平台转向指令] 来自 ${from}：${msg}`,
        );
      } else {
        await safeDispatch(
          sessionKey,
          `💬 [Muteki Hive 平台消息] 来自 ${from}：${msg}`,
        );
      }
      return;
    }

    if (kind === "flag_candidate") {
      if (cfg.notifyOnCandidateFlag === false) return;
      if (data.worker_id && binding.workerId && data.worker_id === binding.workerId) return;
      const flag = String(data.flag || "");
      const dedupeKey = `cand:${flag}`;
      if (!flag || w.seenFlags.has(dedupeKey)) return;
      w.seenFlags.add(dedupeKey);
      const who = String(data.agent_label || data.worker_id || "队友");
      pushNotification(sessionKey, {
        kind: "flag_candidate",
        title: "队友提交了候选 Flag",
        message: `${who} 提交候选 ${flag}（待平台验证）`,
        flag,
      });
      await safeDispatch(
        sessionKey,
        `🚩 [Muteki Hive 实时通知] 队友 ${who} 已提交候选 Flag：\`${flag}\`（待平台确认）。请注意避让重复取旗，可通过 hive_context 查看进展。`,
      );
      return;
    }

    if (kind === "flag_rejected") {
      const flag = String(data.flag || "");
      const reason = String(data.reason || "假 Flag");
      const dedupeKey = `rej:${flag}:${reason}`;
      if (w.seenFlags.has(dedupeKey)) return;
      w.seenFlags.add(dedupeKey);
      w.solvedNotified = false;
      pushNotification(sessionKey, {
        kind: "flag_rejected",
        title: "假 Flag 已驳回，题目重开",
        message: `${flag} (${reason})`,
        flag,
      });
      await safeDispatch(
        sessionKey,
        `⚠️ [Muteki Hive 假 Flag 驳回] \`${flag}\` 已被判定为假 Flag（${reason}），题目已重开，请继续排查其他方向！`,
      );
      return;
    }

    if (kind === "challenge_updated") {
      const summary = String(data.summary || "题目信息已更新");
      pushNotification(sessionKey, {
        kind: "challenge_updated",
        title: "题目动态更新",
        message: summary,
      });
      await safeDispatch(
        sessionKey,
        `📢 [Muteki Hive 题目更新] ${summary}。请调用 hive_context() 读取最新靶机地址与提示。`,
      );
    }
  }

  async function pollOnce(sessionKey, w) {
    if (w.stopped || disposed) return;
    try {
      if (!w.pollUnsupported && typeof client.pollEvents === "function") {
        const res = await client.pollEvents(w.binding.runId, w.lastEventId, 6000);
        w.connected = true;
        w.channel = w.sseConnected ? "sse+poll" : "poll";
        w.lastPollAt = Date.now();
        const events = Array.isArray(res?.events) ? res.events : [];
        for (const ev of events) {
          await handleEvent(sessionKey, w, ev);
        }
        if (Number(res?.latest_id || 0) > w.lastEventId) {
          w.lastEventId = Number(res.latest_id);
        }
        if (res?.solved === true && !w.solvedNotified) {
          const flags = Array.isArray(res.confirmed_flags) ? res.confirmed_flags : [];
          await handleEvent(sessionKey, w, {
            id: 0,
            kind: "flag_confirmed",
            data: { flag: flags[flags.length - 1] || "", solved: true },
          });
        }
        return;
      }
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes("404") || msg.toLowerCase().includes("not found")) {
        w.pollUnsupported = true;
      } else {
        w.connected = false;
        w.lastError = msg;
        return;
      }
    }

    // Fallback for older Hive servers without /events/poll
    try {
      const sum = await client.getRunSummary(w.binding.runId, 6000);
      w.connected = true;
      w.channel = w.sseConnected ? "sse+summary" : "summary";
      w.lastPollAt = Date.now();
      const run = sum?.run || {};
      const confirmed = Array.isArray(run.confirmed_flags) ? run.confirmed_flags : [];
      const candidates = Array.isArray(run.candidate_flags) ? run.candidate_flags : [];
      if (run.solved === true && !w.solvedNotified) {
        await handleEvent(sessionKey, w, {
          id: 0,
          kind: "flag_confirmed",
          data: { flag: confirmed[confirmed.length - 1] || "", solved: true },
        });
      }
      for (const flag of candidates) {
        await handleEvent(sessionKey, w, {
          id: 0,
          kind: "flag_candidate",
          data: { flag, agent_label: "队友" },
        });
      }
      const directives = Array.isArray(sum?.directives) ? sum.directives : [];
      for (const d of directives) {
        await handleEvent(sessionKey, w, {
          id: 0,
          kind: "platform_directive",
          data: d,
        });
      }
    } catch (err) {
      w.connected = false;
      w.lastError = String(err?.message || err);
    }
  }

  async function runSseLoop(sessionKey, w) {
    let backoff = 1500;
    while (!w.stopped && !disposed) {
      const ac = new AbortController();
      w.abortController = ac;
      try {
        const res = await client.openEventsStream(w.binding.runId, w.lastEventId, ac.signal);
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        w.sseConnected = true;
        w.connected = true;
        w.channel = "sse+poll";
        backoff = 1500;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!w.stopped && !disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.rest;
          for (const frame of parsed.frames) {
            await handleEvent(sessionKey, w, frame);
          }
        }
      } catch {
        // Silent reconnect; safety-net poll keeps delivery alive.
      } finally {
        w.sseConnected = false;
        w.abortController = null;
      }
      if (w.stopped || disposed) break;
      await sleep(backoff);
      backoff = Math.min(10000, backoff * 2);
    }
  }

  function unwatchSession(sessionKey) {
    const existing = watchers.get(sessionKey);
    if (!existing) return;
    existing.stopped = true;
    if (existing.pollTimer) {
      clearInterval(existing.pollTimer);
      existing.pollTimer = null;
    }
    if (existing.abortController) {
      try { existing.abortController.abort(); } catch {}
      existing.abortController = null;
    }
    watchers.delete(sessionKey);
  }

  function watchSession(sessionKey, binding) {
    if (disposed || !sessionKey || !binding || !binding.runId) return;
    const prev = watchers.get(sessionKey);
    if (prev && prev.binding.runId === binding.runId && !prev.stopped) {
      prev.binding = { ...prev.binding, ...binding };
      return;
    }
    unwatchSession(sessionKey);

    const w = {
      binding: { ...binding },
      stopped: false,
      connected: false,
      sseConnected: false,
      channel: "connecting",
      lastEventId: 0,
      lastPollAt: 0,
      lastError: null,
      solvedNotified: Boolean(binding.solved),
      pollUnsupported: false,
      seenIds: new Set(),
      seenFlags: new Set(),
      seenDirectives: new Set(),
      abortController: null,
      pollTimer: null,
    };
    watchers.set(sessionKey, w);

    // Prime baseline poll immediately, then keep polling as safety net.
    pollOnce(sessionKey, w);
    w.pollTimer = setInterval(() => {
      pollOnce(sessionKey, w);
    }, Math.max(500, pollIntervalMs));
    if (w.pollTimer && typeof w.pollTimer.unref === "function") w.pollTimer.unref();

    if (enableSse && typeof client.openEventsStream === "function") {
      runSseLoop(sessionKey, w).catch(() => {});
    }
  }

  function disposeAll() {
    disposed = true;
    for (const key of [...watchers.keys()]) {
      unwatchSession(key);
    }
  }

  function getWatcherStatus(sessionKey) {
    const w = watchers.get(sessionKey);
    if (!w) {
      return { active: false, connected: false, channel: "idle", lastEventId: 0, lastError: null };
    }
    return {
      active: !w.stopped,
      connected: Boolean(w.connected),
      channel: w.channel,
      lastEventId: w.lastEventId,
      lastPollAt: w.lastPollAt,
      lastError: w.lastError,
      solvedNotified: w.solvedNotified,
    };
  }

  function getNotifications(sessionKey) {
    return notifications.get(sessionKey) ? [...notifications.get(sessionKey)] : [];
  }

  return {
    watchSession,
    unwatchSession,
    disposeAll,
    getWatcherStatus,
    getNotifications,
    pollOnceForTest: async (sessionKey) => {
      const w = watchers.get(sessionKey);
      if (w) await pollOnce(sessionKey, w);
    },
    handleEventForTest: async (sessionKey, ev) => {
      const w = watchers.get(sessionKey);
      if (w) await handleEvent(sessionKey, w, ev);
    },
  };
}
