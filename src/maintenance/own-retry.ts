import { and, eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memoryMaintenanceTasks } from "../db/schema.js";
import type { MaintenanceTask } from "../types.js";
import { over } from "./task-backlog.js";
import {
  LlmCredentialError,
  LlmRequestError,
  LlmUnavailableError,
  OWN_CALL_TIMEOUT_MS,
  OWN_THOUGHT_TIMEOUT_MS,
} from "../llm/client.js";
import { CHECK_TIMEOUT_MS } from "../llm/check-command.js";

// How the dispatcher treats a failed call to the own model. Paid providers do
// not use this file.

/**
 * A message takes up to eleven questions: the secrets in what the agent wrote before it, those in the message, what lasts,
 * what it changes, a second look, whether he decided it by a short one, and what that says by itself, with a change, a
 * second look and twice whether it still holds. Each may take the whole limit. A longer message takes up to eleven, too,
 * and about two of them the model thinks: what its lines say, and what those say that it has written itself. A program of
 * the user can be asked these two first, and when it does not answer, the model is.
 */
export const OWN_LEASE_SECONDS = Math.ceil((9 * OWN_CALL_TIMEOUT_MS + 2 * (OWN_THOUGHT_TIMEOUT_MS + CHECK_TIMEOUT_MS)) / 1000) + 60;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The server is away: nothing is counted, and the round ends. */
export const OWN_WAIT_SERVER_AWAY_MS = 15 * MINUTE_MS;
/** The server refused this message: one attempt is counted. */
export const OWN_WAIT_REFUSED_MS = DAY_MS;
/** The answer was not usable: one attempt is counted. */
export const OWN_WAIT_BAD_ANSWER_MS = HOUR_MS;

export interface OwnFailure {
  status: "released" | "rejected";
  reason: string;
  server_unavailable: boolean;
}

/** Only the server being away is no fault of the message. */
export function isOwnServerAway(err: unknown): boolean {
  return err instanceof LlmUnavailableError || err instanceof LlmCredentialError;
}

/**
 * Settle a failed own call. The reason is what the error says; it never
 * carries the text of the message, a key or an address.
 */
export function settleOwnFailure(
  db: RecallDb,
  task: MaintenanceTask,
  agent: string,
  err: unknown,
  now: Date = new Date(),
): OwnFailure {
  const reason = err instanceof Error ? err.message : String(err);
  if (isOwnServerAway(err)) {
    setOwnWait(db, task.id, agent, { reason, waitMs: OWN_WAIT_SERVER_AWAY_MS, now });
    return { status: "released", reason, server_unavailable: true };
  }
  const refused = err instanceof LlmRequestError;
  return countOwnAttempt(db, task, agent, {
    reason: refused ? `own_server_refused: ${reason}` : reason,
    waitMs: refused ? OWN_WAIT_REFUSED_MS : OWN_WAIT_BAD_ANSWER_MS,
    refused,
    now,
  });
}

function countOwnAttempt(
  db: RecallDb,
  task: MaintenanceTask,
  agent: string,
  input: { reason: string; waitMs: number; refused: boolean; now: Date },
): OwnFailure {
  const attempts = task.attempts + 1;
  const abandoned = attempts >= task.max_attempts;
  db.update(memoryMaintenanceTasks)
    .set({
      ...(abandoned ? over("abandoned", input.now.toISOString()) : { status: "pending" as const, completed_at: null }),
      claimed_by: null,
      claimed_at: null,
      claim_expires_at: null,
      attempts,
      failure_reason: input.reason.slice(0, 500),
      not_before: abandoned ? null : isoAfter(input.now, input.waitMs),
    })
    .where(and(
      eq(memoryMaintenanceTasks.id, task.id),
      eq(memoryMaintenanceTasks.claimed_by, agent),
    ))
    .run();
  return {
    status: input.refused || abandoned ? "rejected" : "released",
    reason: input.reason,
    server_unavailable: false,
  };
}

function setOwnWait(
  db: RecallDb,
  taskId: string,
  agent: string,
  input: { reason: string; waitMs: number; now: Date },
): void {
  db.update(memoryMaintenanceTasks)
    .set({
      status: "pending",
      claimed_by: null,
      claimed_at: null,
      claim_expires_at: null,
      failure_reason: input.reason.slice(0, 500),
      not_before: isoAfter(input.now, input.waitMs),
    })
    .where(and(
      eq(memoryMaintenanceTasks.id, taskId),
      eq(memoryMaintenanceTasks.claimed_by, agent),
    ))
    .run();
}

function isoAfter(now: Date, ms: number): string {
  return new Date(now.getTime() + ms).toISOString();
}

export function ownNotBeforeAfterBadAnswer(now: Date = new Date()): string {
  return isoAfter(now, OWN_WAIT_BAD_ANSWER_MS);
}
