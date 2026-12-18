import { inferRepoSlugFromPath } from "../repo/discovery.js";
import type { RecallDb } from "../db/client.js";
import type { ActivitySource } from "../types.js";
import { tagActivitySource } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";
import { listActivityEvents } from "../models/activity.js";
import { recordHookCall } from "../hooks/calls.js";
import { performance } from "node:perf_hooks";
import { isWorkspaceRootAlias } from "../maintenance/cleanup.js";
import { redactSensitiveText } from "../security/redaction.js";
import { hookCallDedupeKey } from "../models/dedupe.js";
import {
  MAX_RECENT_TOOL_CALLS,
  MAX_TOOL_INPUT_SUMMARY_LENGTH,
} from "./hook-types.js";

export function resolveHookSource(
  fallback: ActivitySource | undefined,
  agent: string | undefined,
): ActivitySource {
  if (agent) return tagActivitySource("hook", agent);
  return fallback ?? "cli";
}

export function loadRecentToolCalls(
  db: RecallDb,
  sessionId: string,
): RecentToolCall[] {
  const toolCalls: RecentToolCall[] = [];

  const events = listActivityEvents(db, {
    session_id: sessionId,
    event_type: "session_event",
    limit: 25,
  }).sort((left, right) => left.created_at.localeCompare(right.created_at));

  for (const event of events) {
    if (event.request.name !== "tool_invoked") continue;
    const toolCall = event.result.tool_call;
    if (!toolCall || typeof toolCall !== "object") continue;
    const input = toolCall as Record<string, unknown>;
    const name = input.name;
    if (typeof name !== "string" || name.trim().length === 0) continue;
    toolCalls.push({
      name: name.trim(),
      path:
        typeof input.path === "string"
          ? input.path
          : typeof input.file_path === "string"
            ? input.file_path
            : undefined,
      input_summary:
        typeof input.input_summary === "string"
          ? truncateText(redactSensitiveText(input.input_summary), MAX_TOOL_INPUT_SUMMARY_LENGTH)
          : undefined,
      exit_code:
        typeof input.exit_code === "number"
          ? input.exit_code
          : undefined,
    });
  }

  return toolCalls.slice(-MAX_RECENT_TOOL_CALLS);
}

export function normalizeRecentToolCalls(
  toolCalls: readonly RecentToolCall[],
): RecentToolCall[] {
  return [...toolCalls]
    .slice(-MAX_RECENT_TOOL_CALLS)
    .map((toolCall) => ({
      name: truncateText(requireNonEmpty(toolCall.name, "recent tool name"), 256),
      path: toolCall.path,
      input_summary: truncateOptionalText(
        toolCall.input_summary ? redactSensitiveText(toolCall.input_summary) : undefined,
        MAX_TOOL_INPUT_SUMMARY_LENGTH,
      ),
      exit_code: toolCall.exit_code,
    }));
}

export function resolveRepo(repo?: string, repoPath?: string): string | null {
  const resolved = repo?.trim() || process.env.RECALL_REPO_OVERRIDE?.trim() ||
    inferRepoSlugFromPath(repoPath) || null;
  // "Projects" is the workspace root, not a repo: adapters send the cwd
  // basename when a session runs above any git checkout. Recording it as a
  // repo fed an enqueue → invalid_task abandon → re-enqueue churn loop
  // (19k abandoned tasks in one month). Treat it as repo-less instead.
  return isWorkspaceRootAlias(resolved) ? null : resolved;
}

export function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${field} is required`);
  }
  return trimmed;
}

export function truncateOptionalText(value: string | undefined, limit: number): string | undefined {
  if (!value) return undefined;
  return truncateText(value, limit);
}

export function truncateText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

export async function withHookTelemetry<T>(
  db: RecallDb,
  event: "session_started" | "prompt_submitted" | "tool_invoked" | "assistant_completed" | "session_ended",
  agent: string,
  dedupe: {
    session_id?: string | null;
    payload?: Record<string, unknown>;
  },
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  try {
    const result = await run();
    recordHookCall(db, {
      event,
      agent,
      duration_ms: performance.now() - startedAt,
      ok: true,
      dedupe_key: hookCallDedupeKey({
        session_id: dedupe.session_id,
        agent,
        event,
        ok: true,
        payload: dedupe.payload,
      }),
    });
    return result;
  } catch (error) {
    recordHookCall(db, {
      event,
      agent,
      duration_ms: performance.now() - startedAt,
      ok: false,
      dedupe_key: hookCallDedupeKey({
        session_id: dedupe.session_id,
        agent,
        event,
        ok: false,
        payload: dedupe.payload,
      }),
    });
    throw error;
  }
}
