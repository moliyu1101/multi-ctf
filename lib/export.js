import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { resolveDshHome } from "./config.js";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_SUBAGENT_DEPTH = 4;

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

function formatTextValue(value, { truncate = false, maxChars = 0 } = {}) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (truncate && maxChars > 0 && s.length > maxChars) {
    return `${s.slice(0, maxChars)}\n... [truncated ${s.length - maxChars} chars]`;
  }
  return s;
}

function extractTextBlocks(content) {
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

function extractAssistantBlocks(content, opts = {}) {
  if (typeof content === "string") {
    return { reasoning: "", text: content, toolCalls: [] };
  }
  if (!Array.isArray(content)) {
    return { reasoning: "", text: "", toolCalls: [] };
  }
  const reasonings = [];
  const texts = [];
  const toolCalls = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      texts.push(block);
      continue;
    }
    const bt = String(block.type || "").toLowerCase();
    if (bt === "reasoning" || bt === "thinking" || bt === "reasoning_content") {
      const rt = block.text ?? block.thinking ?? block.reasoning ?? block.content ?? "";
      if (typeof rt === "string" && rt.trim()) reasonings.push(rt);
      continue;
    }
    if (bt === "text") {
      if (typeof block.text === "string" && block.text.length > 0) texts.push(block.text);
      continue;
    }
    if (bt === "tool-call" || bt === "tool_use") {
      toolCalls.push({
        id: String(block.id || block.callId || ""),
        name: String(block.name || "tool"),
        arguments: formatTextValue(block.arguments ?? block.input ?? "", opts),
      });
      continue;
    }
    if (bt === "image") {
      texts.push("[image]");
    } else if (bt === "file") {
      texts.push(`[file: ${block.name || block.filename || "attachment"}]`);
    }
  }
  return {
    reasoning: reasonings.join("\n\n").trim(),
    text: texts.join("\n").trim(),
    toolCalls,
  };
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

/**
 * Decompress concatenated multi-frame Zstd buffers (DSH v4 session.v4.jsonl.zstd).
 * Handles accidental magic-byte occurrences inside compressed frames gracefully.
 */
export function decompressMultiFrameZstd(buf) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("Current Node.js runtime does not support zlib.zstdDecompressSync (Node >= 22 required)");
  }
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (input.length === 0) return "";

  const offsets = [];
  let pos = 0;
  while (pos < input.length) {
    const found = input.indexOf(ZSTD_MAGIC, pos);
    if (found === -1) break;
    offsets.push(found);
    pos = found + 4;
  }
  if (offsets.length === 0) {
    return zlib.zstdDecompressSync(input).toString("utf8");
  }

  const chunks = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let decompressed = null;
    let nextIdx = i + 1;
    // Try decompressing up to the next magic offset; if a magic sequence occurred
    // inside compressed payload bytes, advance `end` across subsequent offsets.
    for (let j = i + 1; j <= offsets.length; j += 1) {
      const end = j < offsets.length ? offsets[j] : input.length;
      try {
        decompressed = zlib.zstdDecompressSync(input.subarray(start, end));
        nextIdx = j;
        break;
      } catch {
        // continue trying larger span
      }
    }
    if (decompressed) {
      chunks.push(decompressed);
      i = nextIdx;
    } else {
      i += 1;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonlEvents(text) {
  const events = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") events.push(obj);
    } catch {
      // skip malformed trailing line
    }
  }
  return events;
}

function pickSessionFileInDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return "";
  const preferred = ["session.v4.jsonl.zstd", "session.v3.jsonl.zstd", "session.jsonl"];
  for (const name of preferred) {
    const full = path.join(dirPath, name);
    if (fs.existsSync(full)) return full;
  }
  try {
    const found = fs
      .readdirSync(dirPath)
      .filter((n) => /\.jsonl(\.zstd)?$/i.test(n))
      .sort()
      .reverse();
    return found.length ? path.join(dirPath, found[0]) : "";
  } catch {
    return "";
  }
}

export function findSessionFileOnDisk(sessionId, dshHome) {
  const sid = String(sessionId || "").trim();
  if (!sid) return "";
  const sessionsRoot = path.join(resolveDshHome(dshHome), "sessions");
  if (!fs.existsSync(sessionsRoot)) return "";
  let projectDirs;
  try {
    projectDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const d of projectDirs) {
    if (!d.isDirectory()) continue;
    const candidateDir = path.join(sessionsRoot, d.name, sid);
    const file = pickSessionFileInDir(candidateDir);
    if (file) return file;
  }
  return "";
}

function readFirstHeaderFromSessionFile(filePath) {
  try {
    const lower = filePath.toLowerCase();
    if (lower.endsWith(".zstd")) {
      if (typeof zlib.zstdDecompressSync !== "function") return null;
      const fd = fs.openSync(filePath, "r");
      let headBuf;
      try {
        const size = Math.min(fs.fstatSync(fd).size, 16384);
        headBuf = Buffer.alloc(size);
        fs.readSync(fd, headBuf, 0, size, 0);
      } finally {
        fs.closeSync(fd);
      }
      const secondMagic = headBuf.indexOf(ZSTD_MAGIC, 4);
      const slice = secondMagic > 0 ? headBuf.subarray(0, secondMagic) : headBuf;
      const firstFrame = zlib.zstdDecompressSync(slice).toString("utf8");
      const firstLine = firstFrame.split(/\r?\n/).find((l) => l.trim());
      return firstLine ? JSON.parse(firstLine) : null;
    }
    const fd = fs.openSync(filePath, "r");
    let headBuf;
    try {
      const size = Math.min(fs.fstatSync(fd).size, 16384);
      headBuf = Buffer.alloc(size);
      fs.readSync(fd, headBuf, 0, size, 0);
    } finally {
      fs.closeSync(fd);
    }
    const firstLine = headBuf.toString("utf8").split(/\r?\n/).find((l) => l.trim());
    return firstLine ? JSON.parse(firstLine) : null;
  } catch {
    return null;
  }
}

function readSessionTitleFromProjCache(sessionId, dshHome) {
  try {
    const p = path.join(
      resolveDshHome(dshHome),
      "storages",
      "session_projcache",
      "sessions",
      `${sessionId}.json`,
    );
    if (!fs.existsSync(p)) return "";
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return String(
      data?.record?.rows?.title?.val ||
        data?.title ||
        data?.header?.title ||
        data?.summary?.title ||
        data?.state?.title ||
        "",
    ).trim();
  } catch {
    return "";
  }
}

function readEventsFromSessionFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const buf = fs.readFileSync(filePath);
  const text = filePath.toLowerCase().endsWith(".zstd")
    ? decompressMultiFrameZstd(buf)
    : buf.toString("utf8");
  return parseJsonlEvents(text);
}

export function listLocalSessions(ctx, { dshHome, limit = 50 } = {}) {
  const byId = new Map();
  const home = resolveDshHome(dshHome);

  // 1. Live sessions from host store
  const store = serviceOf(ctx, "sessions");
  if (store && typeof store.values === "function") {
    for (const entry of store.values()) {
      const header = entry?.header || {};
      const sid = String(entry?.id || header.id || "").trim();
      if (!sid || header.origin === "subagent" || header.parentSession) continue;
      byId.set(sid, {
        sessionId: sid,
        title: String(header.title || entry?.title || readSessionTitleFromProjCache(sid, home) || sid),
        cwd: String(header.cwd || ""),
        createdAt: Number(header.createdAt || 0),
        updatedAt: Number(entry?.updatedAt || header.updatedAt || header.createdAt || 0),
        sizeBytes: 0,
        agentPreset: String(header.agentPreset || ""),
        source: "live",
      });
    }
  }

  // 2. Historical & active sessions on disk (~/.dsh/sessions/**)
  const sessionsRoot = path.join(home, "sessions");
  if (fs.existsSync(sessionsRoot)) {
    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
    } catch {
      projectDirs = [];
    }
    for (const pd of projectDirs) {
      if (!pd.isDirectory()) continue;
      const pdPath = path.join(sessionsRoot, pd.name);
      let sessDirs = [];
      try {
        sessDirs = fs.readdirSync(pdPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sd of sessDirs) {
        if (!sd.isDirectory()) continue;
        const sid = sd.name;
        const fp = pickSessionFileInDir(path.join(pdPath, sid));
        if (!fp) continue;
        let st;
        try {
          st = fs.statSync(fp);
        } catch {
          continue;
        }
        const existing = byId.get(sid);
        if (existing) {
          existing.sizeBytes = st.size;
          if (!existing.updatedAt || st.mtimeMs > existing.updatedAt) existing.updatedAt = st.mtimeMs;
          continue;
        }
        const header = readFirstHeaderFromSessionFile(fp);
        if (header?.origin === "subagent" || header?.parentSession) continue;
        const title = readSessionTitleFromProjCache(sid, home) || String(header?.title || "").trim() || sid;
        byId.set(sid, {
          sessionId: sid,
          title,
          cwd: String(header?.cwd || ""),
          createdAt: Number(header?.createdAt || 0),
          updatedAt: Number(st.mtimeMs || header?.createdAt || 0),
          sizeBytes: st.size,
          agentPreset: String(header?.agentPreset || ""),
          source: "disk",
        });
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
    .slice(0, Math.max(1, Number(limit) || 50));
}

function collectSiblingSubagentIds(parentFile, parentSid) {
  const out = [];
  if (!parentFile || !parentSid) return out;
  const projectDir = path.dirname(path.dirname(parentFile));
  if (!fs.existsSync(projectDir)) return out;
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name === parentSid) continue;
    const fp = pickSessionFileInDir(path.join(projectDir, d.name));
    if (!fp) continue;
    const header = readFirstHeaderFromSessionFile(fp);
    if (header?.parentSession === parentSid) {
      out.push({
        childId: d.name,
        label: String(header.agentPreset || "subagent"),
        name: d.name.slice(0, 8),
        mode: String(header.origin || "subagent"),
      });
    }
  }
  return out;
}

export async function readSessionLog(
  ctx,
  sessionId,
  { dshHome, includeSubagents = true, _visited = new Set(), _depth = 0 } = {},
) {
  const sid = String(sessionId || "").trim();
  if (!sid || _visited.has(sid)) {
    return { sessionId: sid, header: null, cwd: "", events: [], subagents: [], source: "none" };
  }
  _visited.add(sid);

  let header = null;
  let cwd = "";
  let events = [];
  let source = "none";
  const diskFile = findSessionFileOnDisk(sid, dshHome);

  // 1. Live in-memory session
  const store = serviceOf(ctx, "sessions");
  const live = store?.get?.(sid);
  if (live?.snapshotEvents) {
    header = live.header ?? null;
    cwd = String(live.header?.cwd || "");
    events = asArray(live.snapshotEvents());
    source = "live";
  }

  // 2. sessionController.inspect
  if (events.length === 0) {
    const controller = serviceOf(ctx, "sessionController");
    if (typeof controller?.inspect === "function") {
      try {
        const inspected = await controller.inspect(sid);
        header = inspected?.meta ?? inspected?.header ?? header;
        cwd = String(header?.cwd || cwd);
        events = asArray(inspected?.events);
        if (events.length > 0) source = "controller";
      } catch {
        // fall through
      }
    }
  }

  // 3. sessionQuery.observeSession
  if (events.length === 0) {
    const query = serviceOf(ctx, "sessionQuery");
    if (typeof query?.observeSession === "function") {
      try {
        const observed = await query.observeSession(sid, { projectionMode: "none" });
        try {
          header = observed?.header ?? header;
          cwd = String(header?.cwd || cwd);
          events = asArray(observed?.events);
          if (events.length > 0) source = "query";
        } finally {
          try { observed?.[Symbol.dispose]?.(); } catch {}
        }
      } catch {
        // fall through
      }
    }
  }

  // 4. Direct disk fallback (.v4.jsonl.zstd or .jsonl) — recovers closed/historical sessions and full raw events
  if (diskFile && events.length === 0) {
    try {
      const diskEvents = readEventsFromSessionFile(diskFile);
      if (diskEvents.length > 0) {
        const first = diskEvents[0];
        if (first?.type === "session") {
          header = first;
          cwd = String(first.cwd || "");
        }
        events = diskEvents;
        source = "disk";
      }
    } catch {
      // ignore disk decompression errors
    }
  } else if (diskFile && !header) {
    const diskHeader = readFirstHeaderFromSessionFile(diskFile);
    if (diskHeader) {
      header = diskHeader;
      if (!cwd) cwd = String(diskHeader.cwd || "");
    }
  }

  // Recursively gather child subagent sessions
  const subagents = [];
  if (includeSubagents && _depth < MAX_SUBAGENT_DEPTH) {
    const childMeta = new Map();
    for (const ev of events) {
      if (ev?.type === "subagent/catalog" && ev.data?.childId) {
        const cid = String(ev.data.childId).trim();
        if (cid && !childMeta.has(cid)) {
          childMeta.set(cid, {
            childId: cid,
            label: String(ev.data.label || ""),
            name: String(ev.data.name || ""),
            mode: String(ev.data.mode || "subagent"),
          });
        }
      }
    }
    for (const sib of collectSiblingSubagentIds(diskFile, sid)) {
      if (!childMeta.has(sib.childId)) childMeta.set(sib.childId, sib);
    }

    for (const meta of childMeta.values()) {
      if (_visited.has(meta.childId)) continue;
      const childLog = await readSessionLog(ctx, meta.childId, {
        dshHome,
        includeSubagents,
        _visited,
        _depth: _depth + 1,
      });
      if (childLog.events.length > 0 || childLog.subagents.length > 0) {
        subagents.push({
          ...childLog,
          parentSessionId: sid,
          label: meta.label || String(childLog.header?.agentPreset || ""),
          name: meta.name || meta.childId.slice(0, 8),
          mode: meta.mode || "subagent",
        });
      }
    }
  }

  return { sessionId: sid, header, cwd, events, subagents, source, diskFile: diskFile || "" };
}

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    turns: 0,
    steps: 0,
    assistantMessages: 0,
    reasoningBlocks: 0,
    toolCalls: 0,
  };
}

function addUsage(target, src) {
  if (!src) return target;
  target.inputTokens += Number(src.inputTokens || 0);
  target.outputTokens += Number(src.outputTokens || 0);
  target.cacheReadTokens += Number(src.cacheReadTokens || 0);
  target.cacheWriteTokens += Number(src.cacheWriteTokens || 0);
  target.totalTokens += Number(src.totalTokens || 0);
  target.turns += Number(src.turns || 0);
  target.steps += Number(src.steps || 0);
  target.assistantMessages += Number(src.assistantMessages || 0);
  target.reasoningBlocks += Number(src.reasoningBlocks || 0);
  target.toolCalls += Number(src.toolCalls || 0);
  return target;
}

export function normalizeSessionEvents(events, { truncate = false, maxChars = 0 } = {}) {
  const list = asArray(events);
  const timeline = [];
  const systemPrompts = [];
  const modelInfo = {
    provider: "",
    model: "",
    reasoningEffort: "",
    maxTokens: 0,
    contextWindow: 0,
    agentPreset: "",
  };
  const usageSummary = emptyUsage();
  const fmtOpts = { truncate, maxChars };
  let title = "";
  const callNames = new Map();

  for (const ev of list) {
    if (!ev || typeof ev !== "object") continue;
    const type = ev.type;
    const ts = ev.time ?? ev.ts ?? ev.createdAt ?? null;
    const data = ev.data || {};

    if (type === "session") {
      if (ev.agentPreset) modelInfo.agentPreset = String(ev.agentPreset);
      continue;
    }

    if (type === "session/title" && typeof data.title === "string") {
      title = data.title.trim();
      continue;
    }

    if (type === "request/header" && data.header?.config) {
      const c = data.header.config;
      if (c.provider) modelInfo.provider = String(c.provider);
      if (c.model) modelInfo.model = String(c.model);
      if (c.reasoningEffort) modelInfo.reasoningEffort = String(c.reasoningEffort);
      if (c.maxTokens) modelInfo.maxTokens = Number(c.maxTokens);
      continue;
    }

    if (type === "request/context") {
      if (data.provider) modelInfo.provider = String(data.provider);
      if (data.model) modelInfo.model = String(data.model);
      if (data.contextWindow) modelInfo.contextWindow = Number(data.contextWindow);
      continue;
    }

    if (type === "turn/start") {
      usageSummary.turns += 1;
      continue;
    }

    if (type === "step/start") {
      usageSummary.steps += 1;
      continue;
    }

    if (type === "system/message") {
      const msg = data.message || data;
      const text = extractTextBlocks(msg.content);
      if (text) {
        systemPrompts.push({
          seq: ev.seq ?? null,
          time: ts,
          time_local: fmtLocalTime(ts),
          text: formatTextValue(text, fmtOpts),
        });
      }
      continue;
    }

    if (type === "user/message") {
      const kind = data.source?.kind;
      const text = extractTextBlocks(data.content);
      if (!text) continue;
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "user",
        source_kind: String(kind || "user"),
        text: formatTextValue(text, fmtOpts),
      });
      continue;
    }

    if (type === "assistant/message") {
      const msg = data.message || data;
      const { reasoning, text, toolCalls } = extractAssistantBlocks(msg.content, fmtOpts);
      const usage = data.usage && typeof data.usage === "object"
        ? {
            inputTokens: Number(data.usage.inputTokens || 0),
            outputTokens: Number(data.usage.outputTokens || 0),
            cacheReadTokens: Number(data.usage.cacheReadTokens || 0),
            cacheWriteTokens: Number(data.usage.cacheWriteTokens || 0),
            totalTokens: Number(data.usage.totalTokens || 0),
          }
        : null;

      if (usage) addUsage(usageSummary, usage);
      usageSummary.assistantMessages += 1;
      if (reasoning) usageSummary.reasoningBlocks += 1;

      if (!reasoning && !text && toolCalls.length === 0) continue;
      timeline.push({
        seq: ev.seq ?? null,
        turn: data.turn ?? null,
        step: data.step ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "assistant",
        reasoning,
        text,
        tool_calls: toolCalls,
        usage,
      });
      continue;
    }

    if (type === "tool/call") {
      const callId = String(data.callId || "");
      const name = String(data.name || "tool");
      if (callId) callNames.set(callId, name);
      usageSummary.toolCalls += 1;
      timeline.push({
        seq: ev.seq ?? null,
        turn: data.turn ?? null,
        step: data.step ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "tool_call",
        name,
        call_id: callId,
        arguments: formatTextValue(data.arguments ?? "", fmtOpts),
      });
      continue;
    }

    if (type === "tool/result") {
      const msg = data.message || {};
      const callId = String(msg.toolCallId || msg.source?.callId || "");
      const name = callNames.get(callId) || String(data.name || "tool");
      const text = extractTextBlocks(msg.content);
      const isError = Boolean(
        data.error ||
          msg.isError === true ||
          (Array.isArray(msg.content) && msg.content.some((b) => b && b.isError === true)),
      );
      timeline.push({
        seq: ev.seq ?? null,
        turn: data.turn ?? null,
        step: data.step ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "tool_result",
        name,
        call_id: callId,
        is_error: isError,
        output: formatTextValue(text || (data.error ? JSON.stringify(data.error) : ""), fmtOpts),
      });
      continue;
    }

    if (type === "subagent/catalog" && data.childId) {
      timeline.push({
        seq: ev.seq ?? null,
        time: ts,
        time_local: fmtLocalTime(ts),
        role: "subagent_spawn",
        child_id: String(data.childId),
        label: String(data.label || ""),
        name: String(data.name || ""),
        mode: String(data.mode || "subagent"),
      });
    }
  }

  return { title, modelInfo, usageSummary, systemPrompts, timeline };
}

function normalizeSubagentTree(subLogs, { includeSystem = true, includeRawEvents = true } = {}) {
  const out = [];
  for (const sl of asArray(subLogs)) {
    const norm = normalizeSessionEvents(sl.events || [], { truncate: false });
    const children = normalizeSubagentTree(sl.subagents || [], { includeSystem, includeRawEvents });
    out.push({
      session_id: sl.sessionId,
      parent_session_id: sl.parentSessionId || "",
      label: sl.label || "",
      name: sl.name || "",
      mode: sl.mode || "subagent",
      title: norm.title,
      cwd: sl.cwd || "",
      model_info: norm.modelInfo,
      usage_summary: norm.usageSummary,
      ...(includeSystem ? { system_prompts: norm.systemPrompts } : {}),
      conversation: norm.timeline,
      subagents: children,
      ...(includeRawEvents ? { raw_events: asArray(sl.events) } : {}),
    });
  }
  return out;
}

function aggregateSubagentUsage(primaryUsage, subagents) {
  const total = addUsage(emptyUsage(), primaryUsage);
  let subCount = 0;
  function walk(list) {
    for (const sa of asArray(list)) {
      subCount += 1;
      addUsage(total, sa.usage_summary);
      walk(sa.subagents);
    }
  }
  walk(subagents);
  return { total, subagentCount: subCount };
}

export function buildEvidenceBundle({
  sessionId,
  sessionLog,
  binding,
  summary,
  challengeKey,
  includeSubagents = true,
  includeSystem = true,
  includeRawEvents = true,
}) {
  const ch = summary?.challenge || {};
  const run = summary?.run || {};
  const rawEvents = asArray(sessionLog?.events);
  const norm = normalizeSessionEvents(rawEvents, { truncate: false });
  const subagents = includeSubagents
    ? normalizeSubagentTree(sessionLog?.subagents || [], { includeSystem, includeRawEvents })
    : [];
  const { total: totalUsage, subagentCount } = aggregateSubagentUsage(norm.usageSummary, subagents);

  const name = String(ch.name || binding?.challengeName || norm.title || challengeKey || "untitled-challenge");
  const key = String(ch.challenge_key || binding?.challengeKey || challengeKey || "");
  const exportedAt = new Date().toISOString();

  const body = {
    schema: "muteki-hive-reasoning-log-v2",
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
      title: norm.title,
      cwd: String(sessionLog?.cwd || ""),
      source: String(sessionLog?.source || "unknown"),
      event_count: norm.timeline.length,
      raw_event_count: rawEvents.length,
      subagent_count: subagentCount,
    },
    model_info: norm.modelInfo,
    usage_summary: {
      primary: norm.usageSummary,
      total_including_subagents: totalUsage,
    },
    ...(includeSystem ? { system_prompts: norm.systemPrompts } : {}),
    hive_blackboard: {
      participants: Array.isArray(summary?.participants) ? summary.participants : [],
      facts: Array.isArray(summary?.facts) ? summary.facts : [],
      dead_ends: Array.isArray(summary?.dead_ends) ? summary.dead_ends : [],
      intents: Array.isArray(summary?.intents) ? summary.intents : [],
      attachments: Array.isArray(summary?.attachments) ? summary.attachments : [],
      directives: Array.isArray(summary?.directives) ? summary.directives : [],
    },
    conversation: norm.timeline,
    ...(includeSubagents ? { subagents } : {}),
    ...(includeRawEvents ? { raw_events: rawEvents } : {}),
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

function sanitizeRawEvent(ev, { stripToolSchemas = false } = {}) {
  if (!stripToolSchemas || !ev || ev.type !== "request/header") return ev;
  const header = ev.data?.header;
  if (!header || !Array.isArray(header.tools)) return ev;
  return {
    ...ev,
    data: {
      ...ev.data,
      header: {
        ...header,
        tools_count: header.tools.length,
        tools: `[stripped ${header.tools.length} tool schemas to satisfy upload size limit]`,
      },
    },
  };
}

export function renderEvidenceJsonl(
  bundle,
  { includeSystem = true, includeSubagents = true, stripToolSchemas = false } = {},
) {
  const lines = [];
  const manifest = {
    type: "hive/export-manifest",
    schema: bundle.schema || "muteki-hive-reasoning-log-v2",
    exported_at: bundle.exported_at,
    exported_at_local: bundle.exported_at_local,
    host: bundle.host,
    challenge: bundle.challenge,
    local_session: bundle.local_session,
    model_info: bundle.model_info,
    usage_summary: bundle.usage_summary,
    options: { includeSystem, includeSubagents, stripToolSchemas },
  };
  lines.push(JSON.stringify(manifest));

  let eventLines = 0;

  // Primary session events (verbatim raw events when available; else synthesized from conversation)
  const primarySid = bundle.local_session?.session_id || "";
  const primaryRaw = Array.isArray(bundle.raw_events) && bundle.raw_events.length > 0
    ? bundle.raw_events
    : null;
  if (primaryRaw) {
    for (const ev of primaryRaw) {
      if (!includeSystem && ev?.type === "system/message") continue;
      const clean = sanitizeRawEvent(ev, { stripToolSchemas });
      lines.push(
        JSON.stringify({
          ...clean,
          _export: { session_id: primarySid, agent_role: "primary" },
        }),
      );
      eventLines += 1;
    }
  } else {
    for (const item of asArray(bundle.conversation)) {
      lines.push(
        JSON.stringify({
          ...item,
          _export: { session_id: primarySid, agent_role: "primary", synthesized: true },
        }),
      );
      eventLines += 1;
    }
  }

  // Recursive subagent raw events
  function emitSubagents(list) {
    for (const sa of asArray(list)) {
      const meta = {
        session_id: sa.session_id,
        parent_session_id: sa.parent_session_id || primarySid,
        agent_role: "subagent",
        label: sa.label || "",
        name: sa.name || "",
      };
      const raw = Array.isArray(sa.raw_events) && sa.raw_events.length > 0 ? sa.raw_events : null;
      if (raw) {
        for (const ev of raw) {
          if (!includeSystem && ev?.type === "system/message") continue;
          const clean = sanitizeRawEvent(ev, { stripToolSchemas });
          lines.push(JSON.stringify({ ...clean, _export: meta }));
          eventLines += 1;
        }
      } else {
        for (const item of asArray(sa.conversation)) {
          lines.push(JSON.stringify({ ...item, _export: { ...meta, synthesized: true } }));
          eventLines += 1;
        }
      }
      if (Array.isArray(sa.subagents) && sa.subagents.length > 0) {
        emitSubagents(sa.subagents);
      }
    }
  }

  if (includeSubagents && Array.isArray(bundle.subagents)) {
    emitSubagents(bundle.subagents);
  }

  // Hive blackboard snapshot
  lines.push(
    JSON.stringify({
      type: "hive/blackboard-snapshot",
      challenge_key: bundle.challenge?.challenge_key || "",
      run_id: bundle.challenge?.run_id || "",
      blackboard: bundle.hive_blackboard || {},
    }),
  );

  // Final integrity checksum covering all preceding lines verbatim
  const payloadText = `${lines.join("\n")}\n`;
  const sha256 = crypto.createHash("sha256").update(payloadText, "utf8").digest("hex");
  lines.push(
    JSON.stringify({
      type: "hive/integrity",
      algorithm: "sha256",
      event_lines: eventLines,
      sha256,
    }),
  );

  return `${lines.join("\n")}\n`;
}

function renderTimelineMarkdown(lines, timeline, headingPrefix = "###") {
  for (const item of asArray(timeline)) {
    const stamp = item.time_local ? ` \`${item.time_local}\`` : "";
    const stepTag = item.turn != null || item.step != null
      ? ` \`T${item.turn ?? "?"}/S${item.step ?? "?"}\``
      : "";

    if (item.role === "user") {
      const tag = item.source_kind && item.source_kind !== "user" ? ` (${item.source_kind})` : "";
      lines.push(`${headingPrefix} 👤 用户${tag}${stamp}`, "", item.text, "");
      continue;
    }

    if (item.role === "assistant") {
      const usageStr = item.usage
        ? ` · tokens: ${item.usage.totalTokens} (in:${item.usage.inputTokens}/out:${item.usage.outputTokens}/cache:${item.usage.cacheReadTokens})`
        : "";
      lines.push(`${headingPrefix} 🤖 智能体${stepTag}${stamp}${usageStr}`, "");
      if (item.reasoning) {
        lines.push(
          "#### 💭 模型推理过程 (Reasoning / Chain-of-Thought)",
          "",
          item.reasoning.split("\n").map((l) => `> ${l}`).join("\n"),
          "",
        );
      }
      if (item.text) {
        lines.push(item.text, "");
      }
      if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0 && !item.reasoning && !item.text) {
        lines.push(`（调用 ${item.tool_calls.map((tc) => `\`${tc.name}\``).join(", ")}）`, "");
      }
      continue;
    }

    if (item.role === "tool_call") {
      lines.push(
        `<details><summary>🔧 调用工具 <code>${item.name}</code>${stepTag}${stamp}</summary>`,
        "",
        "```json",
        item.arguments,
        "```",
        "",
        "</details>",
        "",
      );
      continue;
    }

    if (item.role === "tool_result") {
      const icon = item.is_error ? "❌" : "📎";
      lines.push(
        `<details><summary>${icon} 工具返回 <code>${item.name}</code>${stepTag}${stamp}</summary>`,
        "",
        "```text",
        item.output,
        "```",
        "",
        "</details>",
        "",
      );
      continue;
    }

    if (item.role === "subagent_spawn") {
      lines.push(
        `> 🐝 派生子智能体：\`${item.label || item.name || item.child_id}\` (session: \`${item.child_id}\`, mode: \`${item.mode}\`)${stamp}`,
        "",
      );
    }
  }
}

export function renderEvidenceMarkdown(
  bundle,
  { includeSystem = true, includeSubagents = true } = {},
) {
  const c = bundle.challenge || {};
  const s = bundle.local_session || {};
  const hb = bundle.hive_blackboard || {};
  const mi = bundle.model_info || {};
  const tot = bundle.usage_summary?.total_including_subagents || bundle.usage_summary?.primary || emptyUsage();
  const modelDisplay = [mi.provider, mi.model].filter(Boolean).join(" / ") || "-";

  const lines = [
    `# CTF 完整模型推理与解题证据日志：${c.name || "未命名题目"}`,
    "",
    "## 元数据与模型统计",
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
    `| 模型 (Provider / Model) | \`${modelDisplay}\` |`,
    `| 推理强度 / 上下文窗口 | \`${mi.reasoningEffort || "-"}\` / \`${mi.contextWindow || "-"}\` |`,
    `| 总 Token 消耗（含子智能体） | **${tot.totalTokens}** (in: ${tot.inputTokens}, out: ${tot.outputTokens}, cacheRead: ${tot.cacheReadTokens}, cacheWrite: ${tot.cacheWriteTokens}) |`,
    `| 推理块 / 工具调用 / 子智能体 | ${tot.reasoningBlocks} 个推理块 / ${tot.toolCalls} 次工具调用 / ${s.subagent_count || 0} 个子智能体 |`,
    `| DSH 会话 ID / 来源 | \`${s.session_id || "-"}\` (${s.source || "-"}) |`,
    `| 本地工作目录 | \`${s.cwd || "-"}\` |`,
    `| 导出时间 / 主机 | ${bundle.exported_at_local} / \`${bundle.host}\` |`,
    `| 完整性摘要 (SHA256) | \`${bundle.integrity?.digest || "-"}\` |`,
    "",
  ];

  if (includeSystem && Array.isArray(bundle.system_prompts) && bundle.system_prompts.length > 0) {
    lines.push("## 系统提示词 (System Prompt)", "");
    for (const sp of bundle.system_prompts) {
      lines.push(
        `<details><summary>📜 System Prompt (seq=${sp.seq ?? "-"})${sp.time_local ? ` \`${sp.time_local}\`` : ""}</summary>`,
        "",
        "```text",
        sp.text,
        "```",
        "",
        "</details>",
        "",
      );
    }
  }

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

  lines.push(`## 主会话完整推理与工具执行日志（共 ${bundle.conversation?.length || 0} 条）`, "");
  if (!bundle.conversation?.length) {
    lines.push("（当前会话暂无可导出的本地消息事件；以上为 Hive 黑板证据记录。）", "");
  } else {
    renderTimelineMarkdown(lines, bundle.conversation, "###");
  }

  if (includeSubagents && Array.isArray(bundle.subagents) && bundle.subagents.length > 0) {
    lines.push(`## 子智能体完整推理日志（共 ${bundle.subagents.length} 个）`, "");
    const renderSubs = (list, depth) => {
      const hPrefix = depth === 0 ? "###" : "####";
      for (const sa of list) {
        const sm = sa.model_info || {};
        const su = sa.usage_summary || emptyUsage();
        const smLabel = [sm.provider, sm.model].filter(Boolean).join("/") || "-";
        lines.push(
          `${hPrefix} 🐝 ${sa.label || sa.name || sa.session_id} (\`${sa.session_id}\`)`,
          "",
          `- 模型: \`${smLabel}\` · 推理强度: \`${sm.reasoningEffort || "-"}\` · Token: **${su.totalTokens}** (in:${su.inputTokens}/out:${su.outputTokens}/cache:${su.cacheReadTokens}) · 推理块: ${su.reasoningBlocks} · 工具调用: ${su.toolCalls}`,
          "",
        );
        if (includeSystem && Array.isArray(sa.system_prompts) && sa.system_prompts.length > 0) {
          for (const sp of sa.system_prompts) {
            lines.push(
              "<details><summary>📜 子智能体 System Prompt</summary>",
              "",
              "```text",
              sp.text,
              "```",
              "",
              "</details>",
              "",
            );
          }
        }
        renderTimelineMarkdown(lines, sa.conversation, depth === 0 ? "####" : "#####");
        if (Array.isArray(sa.subagents) && sa.subagents.length > 0) {
          renderSubs(sa.subagents, depth + 1);
        }
      }
    };
    renderSubs(bundle.subagents, 0);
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

export function saveEvidenceBundleToDisk({
  bundle,
  dshHome,
  includeSystem = true,
  includeSubagents = true,
}) {
  const base = sanitizeFilenameSegment(bundle.suggested_basename || "muteki-hive-reasoning");
  const dir = path.join(resolveDshHome(dshHome), "muteki-hive-exports", base);
  fs.mkdirSync(dir, { recursive: true });

  const jsonlText = renderEvidenceJsonl(bundle, { includeSystem, includeSubagents });
  const mdText = renderEvidenceMarkdown(bundle, { includeSystem, includeSubagents });
  const jsonText = `${JSON.stringify(bundle, null, 2)}\n`;

  const targets = [
    [`${base}-reasoning.jsonl`, jsonlText],
    [`${base}-evidence.md`, mdText],
    [`${base}-evidence.json`, jsonText],
  ];

  const files = [];
  const checksumLines = [];
  let totalBytes = 0;
  for (const [filename, content] of targets) {
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, content, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    files.push({ filename, path: filePath, bytes, sha256 });
    checksumLines.push(`${sha256}  ${filename}`);
    totalBytes += bytes;
  }

  const sumPath = path.join(dir, "SHA256SUMS.txt");
  const sumText = `${checksumLines.join("\n")}\n`;
  fs.writeFileSync(sumPath, sumText, "utf8");
  const sumBytes = Buffer.byteLength(sumText, "utf8");
  files.push({
    filename: "SHA256SUMS.txt",
    path: sumPath,
    bytes: sumBytes,
    sha256: crypto.createHash("sha256").update(sumText, "utf8").digest("hex"),
  });
  totalBytes += sumBytes;

  return { dir, files, totalBytes };
}
