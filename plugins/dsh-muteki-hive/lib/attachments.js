import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveDshHome } from "./config.js";

const TRANSCRIPT_RE = /^(transcript-.*\.(md|txt)|reasoning-log-.*\.(jsonl|json))$/i;

export function isTranscriptFilename(filename) {
  return TRANSCRIPT_RE.test(String(filename || "").trim());
}

export function splitAttachments(list) {
  const arr = Array.isArray(list) ? list : [];
  const challengeAttachments = [];
  const transcriptAttachments = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.filename || item.name || "");
    if (isTranscriptFilename(name)) {
      transcriptAttachments.push(item);
    } else {
      challengeAttachments.push(item);
    }
  }
  return { challengeAttachments, transcriptAttachments };
}

export function safeFilename(raw, fallback = "attachment.bin") {
  const base = path.basename(String(raw ?? "").replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.slice(0, 128);
}

export function safeSlug(raw, fallback = "challenge") {
  const s = String(raw || fallback)
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (s || fallback).slice(0, 64);
}

export function challengeWorkDir(dshHome, challengeName, challengeKey) {
  const keyHash = crypto
    .createHash("sha256")
    .update(String(challengeKey || challengeName || "default"), "utf8")
    .digest("hex")
    .slice(0, 6);
  const slug = `${safeSlug(challengeName || challengeKey, "challenge")}-${keyHash}`;
  return path.join(resolveDshHome(dshHome), "hive-workspaces", slug);
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function fileMatchesSha256(filePath, expectedSha) {
  if (!expectedSha || !fs.existsSync(filePath)) return false;
  try {
    const existing = fs.readFileSync(filePath);
    return sha256Hex(existing).toLowerCase() === String(expectedSha).trim().toLowerCase();
  } catch {
    return false;
  }
}

export async function pullChallengeAttachments({ client, challengeKey, targetDir, attachments }) {
  const sourceList = Array.isArray(attachments)
    ? attachments
    : await client
        .listAttachments(challengeKey, 10000)
        .then((res) => (Array.isArray(res) ? res : (Array.isArray(res?.attachments) ? res.attachments : [])))
        .catch(() => []);

  const { challengeAttachments } = splitAttachments(sourceList);
  const attachDir = path.join(targetDir, "attachments");
  if (challengeAttachments.length === 0) {
    return { dir: attachDir, files: [] };
  }

  fs.mkdirSync(attachDir, { recursive: true });
  const files = [];
  const usedNames = new Set();

  for (const att of challengeAttachments) {
    const attId = String(att.att_id || att.id || att.attachment_id || "").trim();
    if (!attId) continue;
    const rawName = String(att.filename || att.name || `${attId}.bin`);
    let name = safeFilename(rawName, `${attId}.bin`);
    if (usedNames.has(name.toLowerCase())) {
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      name = `${stem}-${attId.slice(-6)}${ext}`;
    }
    usedNames.add(name.toLowerCase());

    const destPath = path.join(attachDir, name);
    const expectedSha = String(att.sha256 || "").trim().toLowerCase();

    if (expectedSha && fileMatchesSha256(destPath, expectedSha)) {
      const st = fs.statSync(destPath);
      files.push({
        id: attId,
        filename: name,
        localPath: destPath,
        size: st.size,
        sha256: expectedSha,
        skipped: true,
      });
      continue;
    }

    const { bytes } = await client.downloadAttachmentBytes(challengeKey, attId);
    const actualSha = sha256Hex(bytes);
    if (expectedSha && actualSha !== expectedSha) {
      throw new Error(`附件 ${name} SHA256 校验失败（期望 ${expectedSha.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`);
    }

    const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, bytes);
    fs.renameSync(tmpPath, destPath);
    files.push({
      id: attId,
      filename: name,
      localPath: destPath,
      size: bytes.length,
      sha256: actualSha,
      skipped: false,
    });
  }

  return { dir: attachDir, files };
}
