/**
 * Sync client — pushes/pulls memories to/from a remote sync server.
 * Handles conflict resolution (last-write-wins by updated_at).
 */

import { eq, gt } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { memories, syncState } from "../db/schema.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import { asReports, isFinishedWorkCaptureContext } from "../capture/provenance.js";
import type { EvidenceEntry, SyncConfig, SyncResult } from "../types.js";
import { normalizeSyncRemoteUrl } from "../security/outbound-url.js";

const SYNC_REQUEST_TIMEOUT_MS = 30_000;

function syncRequestInit(init: RequestInit): RequestInit {
  return {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(SYNC_REQUEST_TIMEOUT_MS),
  };
}

// --- Sync state helpers ---

interface SyncStateRow {
  id: string;
  remote_url: string | null;
  team_id: string | null;
  last_push_at: string | null;
  last_pull_at: string | null;
  last_push_version: number;
  last_pull_version: number;
}

function getSyncState(db: RecallDb): SyncStateRow {
  const row = db.select().from(syncState).where(eq(syncState.id, "local")).get();
  if (row) return row;
  // Initialize
  db.insert(syncState)
    .values({
      id: "local",
      remote_url: null,
      team_id: null,
      last_push_at: null,
      last_pull_at: null,
      last_push_version: 0,
      last_pull_version: 0,
    })
    .run();
  return db.select().from(syncState).where(eq(syncState.id, "local")).get()!;
}

function updateSyncState(
  db: RecallDb,
  updates: Partial<Omit<SyncStateRow, "id">>,
) {
  db.update(syncState)
    .set(updates)
    .where(eq(syncState.id, "local"))
    .run();
}

// --- Push ---

export async function pushMemories(
  db: RecallDb,
  config: SyncConfig,
): Promise<{ pushed: number; version: number }> {
  const state = getSyncState(db);
  const remoteUrl = normalizeSyncRemoteUrl(config.remote_url);

  // Get locally modified memories since last push
  const localMemories = db
    .select()
    .from(memories)
    .where(gt(memories.sync_version, state.last_push_version))
    .all();

  if (localMemories.length === 0) {
    return { pushed: 0, version: state.last_push_version };
  }

  const syncableMemories = localMemories.filter(
    // What an agent finished says nothing to a team, and there it would stand as a rule.
    (memory) => !hasUmpRecordMarker(memory.capture_context) && !isFinishedWorkCaptureContext(memory.capture_context),
  );
  const pushedThroughVersion = Math.max(
    ...localMemories.map((memory) => memory.sync_version),
  );

  // UMP source assertions are local-only until the Cloud protocol can retain
  // their complete record and source boundary. Advance the local cursor even
  // when every changed row is excluded, otherwise every sync retries them.
  if (syncableMemories.length === 0) {
    updateSyncState(db, {
      remote_url: remoteUrl,
      team_id: config.team_id,
      last_push_at: new Date().toISOString(),
      last_push_version: pushedThroughVersion,
    });
    return { pushed: 0, version: pushedThroughVersion };
  }

  const payload = syncableMemories.map((m) => ({
    ...m,
    origin_id: m.id,
    evidence: typeof m.evidence === "string" ? JSON.parse(m.evidence as string) : m.evidence,
  }));

  const resp = await fetch(`${remoteUrl}/api/push`, syncRequestInit({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.api_key}`,
    },
    body: JSON.stringify({
      team_id: config.team_id,
      memories: payload,
    }),
  }));

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: resp.statusText }));
    throw new Error(`Push failed: ${(err as any).error ?? resp.statusText}`);
  }

  const result = (await resp.json()) as { pushed: number; version: number };

  updateSyncState(db, {
    remote_url: remoteUrl,
    team_id: config.team_id,
    last_push_at: new Date().toISOString(),
    last_push_version: pushedThroughVersion,
  });

  return result;
}

// --- Pull ---

export async function pullMemories(
  db: RecallDb,
  config: SyncConfig,
): Promise<{ pulled: number; conflicts: number }> {
  const state = getSyncState(db);
  const remoteUrl = normalizeSyncRemoteUrl(config.remote_url);

  const resp = await fetch(`${remoteUrl}/api/pull`, syncRequestInit({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.api_key}`,
    },
    body: JSON.stringify({
      team_id: config.team_id,
      since_version: state.last_pull_version,
    }),
  }));

  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: resp.statusText }));
    throw new Error(`Pull failed: ${(err as any).error ?? resp.statusText}`);
  }

  const data = (await resp.json()) as {
    memories: any[];
    version: number;
  };

  let pulled = 0;
  let conflicts = 0;

  for (const remote of data.memories) {
    // A full UMP source record is never a Cloud memory. Fail closed for both
    // future Cloud payloads that retain this marker and existing local rows,
    // so a pull cannot overwrite or reinterpret it as an ordinary instruction.
    if (hasUmpRecordMarker(remote.capture_context)) continue;
    const localMem = db
      .select()
      .from(memories)
      .where(eq(memories.id, remote.origin_id))
      .get();

    if (localMem) {
      if (hasUmpRecordMarker(localMem.capture_context)) continue;
      // Conflict resolution: last-write-wins by updated_at
      if (remote.updated_at > localMem.updated_at) {
        db.update(memories)
          .set({
            text: remote.text,
            status: remote.status,
            confidence: remote.confidence,
            // What he rejected here is not his word any more, also when another computer still has it.
            evidence: pulledEvidence(remote.evidence, remote.text === localMem.text && localMem.status !== "rejected"
              ? localMem.evidence as EvidenceEntry[]
              : asReports(localMem.evidence as EvidenceEntry[])),
            updated_at: remote.updated_at,
            team_id: config.team_id,
          })
          .where(eq(memories.id, localMem.id))
          .run();
        queueMemoryEmbeddingSync(db, localMem.id);
        pulled++;
        conflicts++;
      }
    } else {
      // New memory from team
      const memoryId = remote.origin_id ?? randomUUID();
      db.insert(memories)
        .values({
          id: memoryId,
          type: remote.type,
          text: remote.text,
          scope: remote.scope,
          path_scope: remote.path_scope,
          repo: remote.repo,
          status: remote.status,
          confidence: remote.confidence,
          source: remote.source,
          evidence: pulledEvidence(remote.evidence, []),
          supersedes: remote.supersedes,
          created_at: remote.created_at,
          updated_at: remote.updated_at,
          team_id: config.team_id,
          sync_version: 0,
        })
        .run();
      queueMemoryEmbeddingSync(db, memoryId);
      pulled++;
    }
  }

  updateSyncState(db, {
    last_pull_at: new Date().toISOString(),
    last_pull_version: data.version,
  });

  return { pulled, conflicts };
}

/**
 * A pull does not say who wrote a memory. It may be a teammate, so what this
 * computer did not have yet is a report here until the user says or confirms it.
 */
function pulledEvidence(remote: EvidenceEntry[] | undefined, known: EvidenceEntry[]): EvidenceEntry[] {
  if (!remote?.length) return known;
  const key = (entry: EvidenceEntry) => JSON.stringify([entry.type, "session" in entry && entry.session, entry.timestamp]);
  const here = new Map(known.map((entry) => [key(entry), entry]));
  return asReports(remote).map((entry) => here.get(key(entry)) ?? entry);
}

function hasUmpRecordMarker(captureContext: unknown): boolean {
  const context = parseCaptureContext(captureContext);
  return context !== null && Object.prototype.hasOwnProperty.call(context, "ump_record");
}

function parseCaptureContext(value: unknown): Record<string, unknown> | null {
  let context = value;
  if (typeof context === "string") {
    try {
      context = JSON.parse(context);
    } catch {
      return null;
    }
  }
  return context !== null && typeof context === "object" && !Array.isArray(context)
    ? context as Record<string, unknown>
    : null;
}

// --- Full sync ---

export async function sync(
  db: RecallDb,
  config: SyncConfig,
): Promise<SyncResult> {
  const errors: string[] = [];
  let pushed = 0;
  let pulled = 0;
  let conflicts = 0;

  try {
    const pushResult = await pushMemories(db, config);
    pushed = pushResult.pushed;
  } catch (err: any) {
    errors.push(`push: ${err.message}`);
  }

  try {
    const pullResult = await pullMemories(db, config);
    pulled = pullResult.pulled;
    conflicts = pullResult.conflicts;
  } catch (err: any) {
    errors.push(`pull: ${err.message}`);
  }

  return { pushed, pulled, conflicts, errors };
}

// --- Team helpers ---

export async function createTeam(
  config: Pick<SyncConfig, "remote_url" | "api_key">,
  name: string,
): Promise<string> {
  const remoteUrl = normalizeSyncRemoteUrl(config.remote_url);
  const resp = await fetch(`${remoteUrl}/api/team`, syncRequestInit({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.api_key}`,
    },
    body: JSON.stringify({ name }),
  }));

  if (!resp.ok) throw new Error(`Failed to create team: ${resp.statusText}`);
  const data = (await resp.json()) as { team_id: string };
  return data.team_id;
}

export async function joinTeam(
  config: Pick<SyncConfig, "remote_url" | "api_key">,
  teamId: string,
): Promise<void> {
  const remoteUrl = normalizeSyncRemoteUrl(config.remote_url);
  const resp = await fetch(
    `${remoteUrl}/api/team/${encodeURIComponent(teamId)}/join`,
    syncRequestInit({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.api_key}`,
      },
    }),
  );

  if (!resp.ok) throw new Error(`Failed to join team: ${resp.statusText}`);
}

// --- Bump sync version on local changes ---

export function bumpSyncVersion(db: RecallDb, memoryId: string) {
  const mem = db.select().from(memories).where(eq(memories.id, memoryId)).get();
  if (!mem) return;
  db.update(memories)
    .set({ sync_version: mem.sync_version + 1 })
    .where(eq(memories.id, memoryId))
    .run();
}
