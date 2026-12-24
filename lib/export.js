import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDshHome } from "./config.js";

const MAX_TOOL_TEXT_CHARS = 32768;

function serviceOf(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

function asArray(events) {
  if (Array.isArray(events)) return events;
  if (events && typeof events[Symbol.iterator] === "function") {
    try {
      return [...events];
    } catch {
      return [];
    }
  }
  return [];
}

function clipText(value, max = MAX_TOOL_TEXT_CHARS) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n... [truncated ${s.length - max} chars]`;
}

function flattenContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") out.push(block);
    else if (block.type === "text" && typeof block.text === "string") out.push(block.text);
    else if (block.type === "image") out.push("[image]");
    else if (block.type === "file") out.push(`[file: ${block.name || block.filename || "attachment"}]`);
  }
  return out.join("\n").trim();
}

function fmtLocalTime(ts) {
  if (!ts) return "";
  const ms = ts > 1e12 ? ts : ts * 1000;
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
  } catch {
    return new Date(ms).toISOString();
  }
}

function sanitizeFilenameSegment(raw) {
  const s = String(raw || "challenge")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (s || "challenge").slice(0, 64);
}

export async function readSessionLog(ctx, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) {
    return { sessionId: "", header: null, cwd: "", events: [] };
  }

  const store = serviceOf(ctx, "sessions");
  const live = store?.get?.(sid);
  if (live?.snapshotEvents) {
    return {
      sessionId: sid,
      header: live.header ?? null,
      cwd: String(live.header?.cwd || ""),
      events: asArray(live.snapshotEvents()),
    };
  }

  const controller = serviceOf(ctx, "sessionController");
  if (typeof controller?.inspect === "function") {
    try {
      const inspected = await controller.inspect(sid);
      return {
        sessionId: sid,
        header: inspected?.meta ?? inspected?.header ?? null,
        cwd: String(inspected?.meta?.cwd || inspected?.header?.cwd || ""),
        events: asArray(inspected?.events),
      };
    } catch {
      // fall through
    }
  }

  const query = serviceOf(ctx, "sessionQuery");
  if (typeof query?.observeSession === "function") {
    const observed = await query.observeSession(sid, { projectionMode: "none" });
    try {
      return {
        sessionId: sid,
        header: observed?.header ?? null,
        cwd: String(observed?.header?.cwd || ""),
        events: asArray(observed?.events),
      };
    } finally {
      try { observed?.[Symbol.dispose]?.(); } catch {}
    }
  }

  return { sessionId: sid, header: null, cwd: "", events: [] };
}

export function normalizeSessionEvents(events) {
  const list = asArray(events);
  const timeline = [];
  let title = "";
  const callNames = new Map();

  for (const ev of list) {
    if (!ev || typeof ev !== "object") continue;
    const type = ev.type;
    const ts = ev.time ?? ev.ts ?? ev.createdAt ?? null;
    const data = ev.data || {};

    if (type === "session/title" && typeof data.title === "string") {
      title = data.title.trim();
      continue;
    }

    if (type === "user/message") {
      const kind = data.source?.kind;
      if (kind && kind !== "user") continue;
      const text = flattenContent(data.content);
      if (!text) continue;
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "user",
        text: clipText(text),
      });
      continue;
    }

    if (type === "assistant/message") {
      const msg = data.message || data;
      const text = flattenContent(msg.content);
      if (!text) continue;
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "assistant",
        text: clipText(text),
      });
      continue;
    }

    if (type === "tool/call") {
      const callId = String(data.callId || "");
      const name = String(data.name || "tool");
      if (callId) callNames.set(callId, name);
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "tool_call",
        name,
        call_id: callId,
        arguments: clipText(data.arguments ?? ""),
      });
      continue;
    }

    if (type === "tool/result") {
      const msg = data.message || {};
      const callId = String(msg.toolCallId || msg.source?.callId || "");
      const name = callNames.get(callId) || String(data.name || "tool");
      const text = flattenContent(msg.content);
      const isError = Boolean(
        data.error ||
          (Array.isArray(msg.content) && msg.content.some((b) => b && b.isError === true)),
      );
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "tool_result",
        name,
        call_id: callId,
        is_error: isError,
        output: clipText(text || (data.error ? JSON.stringify(data.error) : "")),
      });
    }
  }

  return { title, timeline };
}

export function buildEvidenceBundle({ sessionId, sessionLog, binding, summary, challengeKey }) {
  const ch = summary?.challenge || {};
  const run = summary?.run || {};
  const { title, timeline } = normalizeSessionEvents(sessionLog?.events || []);
  const name = String(ch.name || binding?.challengeName || title || challengeKey || "untitled-challenge");
  const key = String(ch.challenge_key || binding?.challengeKey || challengeKey || "");
  const exportedAt = new Date().toISOString();

  const body = {
    schema: "muteki-hive-evidence-v1",
    exported_at: exportedAt,
    exported_at_local: fmtLocalTime(Date.now()),
    host: os.hostname(),
    challenge: {
      name,
      challenge_key: key,
      run_id: String(run.run_id || binding?.runId || ""),
      category: String(ch.category || ""),
      target: String(ch.target || ""),
      status: String(run.status || ch.status || ""),
      solved: Boolean(run.solved || binding?.solved),
      confirmed_flags: Array.isArray(run.confirmed_flags) ? run.confirmed_flags : [],
      candidate_flags: Array.isArray(run.candidate_flags) ? run.candidate_flags : [],
      created_at_local: ch.created_at ? fmtLocalTime(ch.created_at) : "",
      solved_at_local: ch.solved_at ? fmtLocalTime(ch.solved_at) : "",
    },
    local_session: {
      session_id: String(sessionId || sessionLog?.sessionId || ""),
      title,
      cwd: String(sessionLog?.cwd || ""),
      event_count: timeline.length,
    },
    hive_blackboard: {
      participants: Array.isArray(summary?.participants) ? summary.participants : [],
      facts: Array.isArray(summary?.facts) ? summary.facts : [],
      dead_ends: Array.isArray(summary?.dead_ends) ? summary.dead_ends : [],
      intents: Array.isArray(summary?.intents) ? summary.intents : [],
      attachments: Array.isArray(summary?.attachments) ? summary.attachments : [],
      directives: Array.isArray(summary?.directives) ? summary.directives : [],
    },
    conversation: timeline,
  };

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(body), "utf8")
    .digest("hex");

  return {
    ...body,
    integrity: { algorithm: "sha256", digest },
    suggested_basename: `${sanitizeFilenameSegment(name)}-${new Date().toISOString().slice(0, 10)}`,
  };
}

export function renderEvidenceMarkdown(bundle) {
  const c = bundle.challenge || {};
  const s = bundle.local_session || {};
  const hb = bundle.hive_blackboard || {};
  const lines = [
    `# CTF 解题证据记录：${c.name || "未命名题目"}`,
    "",
    "## 元数据",
    "",
    "| 字段 | 值 |",
    "| --- | --- |",
    `| 题目名称 | ${c.name || "-"} |`,
    `| challenge_key | \`${c.challenge_key || "-"}\` |`,
    `| run_id | \`${c.run_id || "-"}\` |`,
    `| 类别 / 状态 | ${c.category || "-"} / ${c.status || "-"} |`,
    `| 目标地址 | \`${c.target || "-"}\` |`,
    `| 已确认 Flag | ${(c.confirmed_flags || []).map((f) => `\`${f}\``).join(", ") || "（暂无）"} |`,
    `| 开题 / 解出时间 | ${c.created_at_local || "-"} / ${c.solved_at_local || "-"} |`,
    `| DSH 会话 ID | \`${s.session_id || "-"}\` |`,
    `| 本地工作目录 | \`${s.cwd || "-"}\` |`,
    `| 导出时间 / 主机 | ${bundle.exported_at_local} / \`${bundle.host}\` |`,
    `| 完整性摘要 (SHA256) | \`${bundle.integrity?.digest || "-"}\` |`,
    "",
  ];

  if (hb.participants?.length) {
    lines.push("## 协同终端与交接", "");
    for (const p of hb.participants) {
      lines.push(`- **${p.agent_label || p.worker_id}** (\`${p.engine || "ext"}\`, ${p.node || "-"}, 状态: ${p.status || "-"})`);
      if (p.handoff) lines.push(`  - 交接: ${p.handoff}`);
    }
    lines.push("");
  }

  if (hb.facts?.length) {
    lines.push("## Hive 共享黑板事实链", "");
    for (const f of hb.facts) {
      lines.push(`### ${f.fact_id || f.id || "fact"}: ${f.title || ""}`);
      if (f.content) lines.push("", f.content);
      lines.push("");
    }
  }

  if (hb.dead_ends?.length) {
    lines.push("## 已排除死路", "");
    for (const d of hb.dead_ends) {
      lines.push(`- ${d.reason || d.tested || JSON.stringify(d)}`);
    }
    lines.push("");
  }

  if (hb.directives?.length) {
    lines.push("## 平台双向指令记录", "");
    for (const d of hb.directives) {
      lines.push(`- [${d.action || "message"}] ${d.from || "captain"} → ${d.target_label || d.target_worker_id || "全体"}: ${d.message || ""}`);
    }
    lines.push("");
  }

  lines.push(`## 本地 DSH 对话与工具执行记录（共 ${bundle.conversation?.length || 0} 条）`, "");
  if (!bundle.conversation?.length) {
    lines.push("（当前会话暂无可导出的本地消息事件；以上为 Hive 黑板证据记录。）", "");
  } else {
    for (const item of bundle.conversation) {
      const stamp = item.time_local ? ` \`${item.time_local}\`` : "";
      if (item.role === "user") {
        lines.push(`### 👤 用户${stamp}`, "", item.text, "");
      } else if (item.role === "assistant") {
        lines.push(`### 🤖 智能体${stamp}`, "", item.text, "");
      } else if (item.role === "tool_call") {
        lines.push(`<details><summary>🔧 调用工具 <code>${item.name}</code>${stamp}</summary>`, "", "```json", item.arguments, "```", "", "</details>", "");
      } else if (item.role === "tool_result") {
        const icon = item.is_error ? "❌" : "📎";
        lines.push(`<details><summary>${icon} 工具返回 <code>${item.name}</code>${stamp}</summary>`, "", "```text", item.output, "```", "", "</details>", "");
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function saveEvidenceToDisk({ filename, content, dshHome }) {
  const safeName = path.basename(String(filename || "muteki-hive-evidence.md"));
  const dir = path.join(resolveDshHome(dshHome), "muteki-hive-exports");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, safeName);
  fs.writeFileSync(target, content, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
  return { path: target, filename: safeName, bytes, sha256 };
}
