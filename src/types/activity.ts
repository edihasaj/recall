import { z } from "zod";

// --- Activity events ---

export const ACTIVITY_TRANSPORTS = ["cli", "daemon", "mcp", "system", "hook"] as const;
export type ActivityTransport = (typeof ACTIVITY_TRANSPORTS)[number];

// Source is either a bare transport ("mcp", "cli", ...) or a transport tagged with a
// client identity ("mcp:claude-code", "hook:codex"). The regex keeps the column disciplined
// without forcing a closed enum — new clients just work.
const ACTIVITY_SOURCE_PATTERN = /^(cli|daemon|mcp|system|hook)(:[a-z0-9][a-z0-9._-]*)?$/;
export const ActivitySource = z.string().regex(ACTIVITY_SOURCE_PATTERN);
export type ActivitySource = z.infer<typeof ActivitySource>;

export function tagActivitySource(transport: ActivityTransport, agent?: string | null): ActivitySource {
  if (!agent) return transport;
  const normalized = agent.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (!normalized) return transport;
  return `${transport}:${normalized}`;
}

export const ActivityEventType = z.enum([
  "compile",
  "query",
  "scan",
  "correction",
  "review",
  "feedback",
  "signal",
  "session_start",
  "session_event",
  "session_end",
  "tool_call",
  "capture_receipt",
]);
export type ActivityEventType = z.infer<typeof ActivityEventType>;

export const ActivityEvent = z.object({
  id: z.string().uuid(),
  session_id: z.string().nullable(),
  repo: z.string().nullable(),
  path: z.string().nullable(),
  source: ActivitySource,
  event_type: ActivityEventType,
  memory_ids: z.array(z.string().uuid()),
  request: z.record(z.string(), z.unknown()),
  result: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
export type ActivityEvent = z.infer<typeof ActivityEvent>;

export const ActivityEventQuery = z.object({
  repo: z.string().optional(),
  session_id: z.string().optional(),
  source: ActivitySource.optional(),
  event_type: ActivityEventType.optional(),
  since: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});
export type ActivityEventQuery = z.infer<typeof ActivityEventQuery>;

export const HookCallEvent = z.enum([
  "session_started",
  "prompt_submitted",
  "tool_invoked",
  "assistant_completed",
  "session_ended",
]);
export type HookCallEvent = z.infer<typeof HookCallEvent>;

export const HookCall = z.object({
  id: z.string().uuid(),
  event: HookCallEvent,
  agent: z.string(),
  duration_ms: z.number().int().nonnegative(),
  ok: z.boolean(),
  created_at: z.string(),
});
export type HookCall = z.infer<typeof HookCall>;

export const HookCallStatsQuery = z.object({
  agent: z.string().optional(),
  event: HookCallEvent.optional(),
  limit: z.number().int().positive().optional(),
});
export type HookCallStatsQuery = z.infer<typeof HookCallStatsQuery>;

export const HookCallStatsRow = z.object({
  event: HookCallEvent,
  agent: z.string(),
  total_calls: z.number().int().nonnegative(),
  ok_calls: z.number().int().nonnegative(),
  error_calls: z.number().int().nonnegative(),
  avg_duration_ms: z.number().nonnegative(),
  max_duration_ms: z.number().int().nonnegative(),
  last_called_at: z.string(),
});
export type HookCallStatsRow = z.infer<typeof HookCallStatsRow>;
