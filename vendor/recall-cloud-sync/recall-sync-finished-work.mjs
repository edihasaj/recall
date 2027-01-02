import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import Database from "better-sqlite3";

import { e2eeEncrypt } from "./recall-sync.mjs";
import { canonicalExternalId } from "./recall-sync-local.mjs";

export const FINISHED_WORK_KIND = "finished_work";
export const FINISHED_WORK_MAX_AGE_MS = 30 * 86_400_000;

export function isFinishedWorkRecord(record) {
  return record?.kind === FINISHED_WORK_KIND;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// Same source rule as sourceRefFor in recall-sync.mjs, for a row that only
// carries a repo: the repo when set, else the generic "local" bucket.
function finishedWorkSourceRef(row) {
  return row.repo ? String(row.repo).trim() || "local" : "local";
}

export function finishedWorkRecall(row) {
  return {
    type: FINISHED_WORK_KIND,
    repo: row.repo ?? null,
    quote: row.quote ?? null,
    agent: row.agent ?? null,
    session: row.session,
    at: row.at,
    removedAt: row.removed_at ?? null
  };
}

export function toFinishedWorkRecord(row, deviceId, e2ee = null, deviceAliases = {}) {
  const recall = finishedWorkRecall(row);
  const base = {
    externalId: row.external_id
      ? canonicalExternalId(String(row.external_id), deviceAliases)
      : `${deviceId}:${row.id}`,
    status: row.removed_at ? "rejected" : "candidate",
    kind: FINISHED_WORK_KIND,
    confidence: 0.35,
    createdAt: row.at,
    updatedAt: row.updated_at
  };
  if (e2ee) {
    const { ciphertext, nonce } = e2eeEncrypt(e2ee.key, JSON.stringify({ text: row.text, recall }));
    return {
      ...base,
      encryptionMode: "e2ee",
      contentCiphertext: ciphertext,
      contentNonce: nonce,
      contentKeyId: "pp-v1",
      metadata: { e2ee: true, source: "recall-local-sqlite", localMemoryId: row.id, deviceId }
    };
  }
  return {
    ...base,
    sourceId: finishedWorkSourceRef(row),
    encryptionMode: "synced",
    contentPlaintext: row.text,
    metadata: { source: "recall-local-sqlite", localMemoryId: row.id, deviceId, recall }
  };
}
export function readFinishedWorkRows(dbPath, statusSet, limit, cursor = {}) {
  if (!existsSync(dbPath)) throw new Error(`Recall DB not found: ${dbPath}`);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("query_only = ON");
    if (!tableExists(db, "finished_work")) return [];
    const placeholders = [...statusSet].map(() => "?").join(",");
    // A cursor left by a memory row with the same (updated_at, id) must not
    // hide this table's twin. Such a cursor does not name its kind.
    const includeEqual = Boolean(cursor.after && cursor.afterKind !== FINISHED_WORK_KIND);
    const cursorClause = cursor.after
      ? `AND (updated_at > ? OR (updated_at = ? AND id ${includeEqual ? ">=" : ">"} ?))`
      : "";
    const params = [...statusSet];
    if (cursor.after) params.push(cursor.after, cursor.after, cursor.afterId ?? "");
    params.push(limit);
    return db.prepare(`
      SELECT id, text, quote, repo, agent, session, at, updated_at, removed_at, external_id
      FROM finished_work
      WHERE (CASE WHEN removed_at IS NOT NULL THEN 'rejected' ELSE 'candidate' END) IN (${placeholders})
      ${cursorClause}
      ORDER BY updated_at ASC, id ASC
      LIMIT ?
    `).all(...params);
  } finally {
    db.close();
  }
}

// Merge two (updated_at, id)-sorted lists and cut at the limit. The kind
// tie-break keeps a memory and a note that share (updated_at, id) both.
export function mergeSyncRows(memoryRows, finishedWorkRows, limit) {
  const tagged = [
    ...memoryRows.map((row) => ({ kind: "memory", row })),
    ...finishedWorkRows.map((row) => ({ kind: FINISHED_WORK_KIND, row }))
  ];
  tagged.sort((a, b) => {
    if (a.row.updated_at !== b.row.updated_at) return a.row.updated_at < b.row.updated_at ? -1 : 1;
    if (a.row.id !== b.row.id) return a.row.id < b.row.id ? -1 : 1;
    return a.kind === b.kind ? 0 : a.kind === "memory" ? -1 : 1;
  });
  return tagged.slice(0, limit);
}

function nullableString(value) {
  return value == null || value === "" ? null : String(value);
}

export function finishedWorkRowFromRecord(record, { deviceId, deviceAliases = {}, now = Date.now(), e2ee = null, decrypt = null } = {}) {
  let text = record.contentPlaintext;
  let metadata = record.metadata && typeof record.metadata === "object" ? record.metadata : {};
  if (record.encryptionMode === "e2ee") {
    // Another device encrypts, this one does not: like a memory, the note is left out.
    if (!e2ee) return null;
    const payload = decryptFinishedWorkPayload(record, e2ee, decrypt);
    text = payload.text;
    metadata = { ...metadata, recall: payload.recall };
  }
  const recall = metadata.recall && typeof metadata.recall === "object" ? metadata.recall : {};
  if (typeof text !== "string" || !text.trim()) return null;
  const atMs = Date.parse(String(recall.at ?? ""));
  if (!Number.isFinite(atMs) || now - atMs > FINISHED_WORK_MAX_AGE_MS) return null;
  const localMemoryId = typeof metadata.localMemoryId === "string" && metadata.localMemoryId
    ? metadata.localMemoryId
    : `cloud-${createHash("sha256").update(String(record.externalId)).digest("hex").slice(0, 32)}`;
  const externalId = canonicalExternalId(String(record.externalId), deviceAliases);
  const isOwn = externalId === `${deviceId}:${localMemoryId}`;
  const removedAt = typeof recall.removedAt === "string" && recall.removedAt
    ? recall.removedAt
    : record.status === "rejected" || record.status === "deleted"
      ? String(record.updatedAt ?? "")
      : null;
  return {
    id: localMemoryId,
    text,
    quote: typeof recall.quote === "string" ? recall.quote : "",
    repo: nullableString(recall.repo),
    agent: nullableString(recall.agent),
    session: typeof recall.session === "string" ? recall.session : "",
    at: String(recall.at),
    updated_at: String(record.updatedAt ?? recall.at),
    removed_at: removedAt,
    external_id: isOwn ? null : externalId
  };
}

export function decryptFinishedWorkPayload(record, e2ee, decrypt) {
  try {
    if (!record.contentCiphertext || !record.contentNonce || !decrypt) throw new Error();
    const payload = JSON.parse(decrypt(e2ee.key, record.contentCiphertext, record.contentNonce));
    if (!payload || typeof payload.text !== "string" || !payload.text.trim()
      || !payload.recall || typeof payload.recall !== "object" || Array.isArray(payload.recall)) {
      throw new Error();
    }
    return payload;
  } catch {
    throw new Error("E2EE verification failed. Check the original passphrase; encrypted data may also be damaged. Sync was stopped.");
  }
}

export function applyFinishedWorkRecords(db, records, { deviceId, e2ee = null, decrypt = null, deviceAliases = {}, now = Date.now() }) {
  const stats = { finishedWorkImported: 0, finishedWorkUpdated: 0, finishedWorkSkipped: 0 };
  if (!records.length) return stats;
  if (!tableExists(db, "finished_work")) {
    stats.finishedWorkSkipped = records.length;
    return stats;
  }
  const findById = db.prepare("SELECT * FROM finished_work WHERE id = ?");
  const insert = db.prepare(`
    INSERT INTO finished_work (id, text, quote, repo, agent, session, at, updated_at, removed_at, external_id)
    VALUES (@id, @text, @quote, @repo, @agent, @session, @at, @updated_at, @removed_at, @external_id)
  `);
  const update = db.prepare(`
    UPDATE finished_work SET text = @text, quote = @quote, repo = @repo, agent = @agent,
      session = @session, at = @at, updated_at = @updated_at, removed_at = @removed_at,
      external_id = @external_id WHERE id = @id
  `);
  for (const record of records) {
    const row = finishedWorkRowFromRecord(record, { deviceId, deviceAliases, now, e2ee, decrypt });
    if (!row) {
      stats.finishedWorkSkipped++;
      continue;
    }
    const existing = findById.get(row.id);
    if (!existing) {
      if (row.removed_at) {
        stats.finishedWorkSkipped++;
        continue;
      }
      insert.run(row);
      stats.finishedWorkImported++;
      continue;
    }
    const remoteMs = Date.parse(row.updated_at);
    const localMs = Date.parse(String(existing.updated_at));
    const newer = Number.isFinite(remoteMs) && Number.isFinite(localMs)
      ? remoteMs > localMs
      : String(row.updated_at) > String(existing.updated_at);
    if (!newer) {
      stats.finishedWorkSkipped++;
      continue;
    }
    update.run(row);
    stats.finishedWorkUpdated++;
  }
  return stats;
}
