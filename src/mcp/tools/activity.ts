import { z } from "zod";
import { getRepoQualityProfile } from "../../repo/quality.js";
import { listActivityEvents, listActivitySessions } from "../../models/activity.js";
import type { ToolContext } from "./context.js";

const activityEventTypes = [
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
] as const;

export function registerActivityTools({ db, tool }: ToolContext): void {
  tool(
    "activity",
    "List recent activity events such as queries, compiles, scans, corrections, feedback, and signals.",
    {
      repo: z.string().optional().describe("Filter by repo"),
      session_id: z.string().optional().describe("Filter by session id"),
      source: z.string().optional().describe("Filter by source (e.g., 'mcp', 'hook:claude-code', 'cli')"),
      event_type: z.enum(activityEventTypes).optional().describe("Filter by event type"),
      since: z.string().optional().describe("Created at >= ISO timestamp"),
      limit: z.number().optional().describe("Max events to return"),
    },
    async ({ repo, session_id, source, event_type, since, limit }) => {
      const events = listActivityEvents(db, { repo, session_id, source, event_type, since, limit });
      if (events.length === 0) {
        return { content: [{ type: "text" as const, text: "No activity found." }] };
      }
      const lines = events.map(
        (event) =>
          `${event.created_at} ${event.source}/${event.event_type} session:${event.session_id ?? "-"} repo:${event.repo ?? "-"} memories:${event.memory_ids.length}`,
      );
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );

  tool(
    "sessions",
    "List grouped activity sessions so you can review what happened in prior runs.",
    {
      repo: z.string().optional().describe("Filter by repo"),
      source: z.string().optional().describe("Filter by source (e.g., 'mcp', 'hook:claude-code', 'cli')"),
      event_type: z.enum(activityEventTypes).optional().describe("Filter by event type"),
      since: z.string().optional().describe("Created at >= ISO timestamp"),
      limit: z.number().optional().describe("Max sessions to return"),
    },
    async ({ repo, source, event_type, since, limit }) => {
      const sessions = listActivitySessions(db, { repo, source, event_type, since, limit });
      if (sessions.length === 0) {
        return { content: [{ type: "text" as const, text: "No sessions found." }] };
      }
      const lines = sessions.map(
        (session) =>
          `${session.last_at} ${session.session_id} repo:${session.repo ?? "-"} events:${session.event_count} types:${session.event_types.join(",")}`,
      );
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );

  tool(
    "quality",
    "Get the repo quality profile — maturity stage, dynamic thresholds, and quality score. Use this to understand how strict memory gating is for a repo.",
    {
      repo: z.string().optional().describe("Repository name"),
    },
    async ({ repo }) => {
      const profile = getRepoQualityProfile(db, repo);
      const lines = [
        `Stage: ${profile.stage} | Score: ${(profile.score * 100).toFixed(0)}%`,
        `Active: ${profile.active_count} | Total: ${profile.total_count}`,
        `Avg health: ${(profile.avg_health * 100).toFixed(0)}% | Override rate: ${(profile.override_rate * 100).toFixed(0)}%`,
        `Repeat sessions needed: ${profile.repeat_sessions_required}`,
        `Compile threshold: ${profile.compile_confidence_threshold.toFixed(2)}`,
        `Dedup similarity: ${profile.dedup_similarity_threshold.toFixed(2)}`,
      ];
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );

}
