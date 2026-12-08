import { z } from "zod";
import { getMemory } from "../../models/memory.js";
import { scanAndStore } from "../../scanner/repo.js";
import { computeMetrics, formatMetricsReport } from "../../eval/harness.js";
import {
  formatRetrievalEvalReport,
  formatValueRetrievalEvalReport,
  runRetrievalEval,
  runValueRetrievalEval,
} from "../../eval/retrieval.js";
import { recordSignal, getSignalStats } from "../../feedback/implicit.js";
import { inferScope } from "../../capture/scope.js";
import { createActivityEvent } from "../../models/activity.js";
import {
  sessionEndFallback,
  signalOutcomeFallback,
} from "../fallback.js";
import { recordCompletionUseValueEventsSemantic } from "../../models/memory-value.js";
import type { ToolContext } from "./context.js";

export function registerSignalTools({ db, tool, mcpSource }: ToolContext): void {
  tool(
    "feedback",
    "Record feedback about an injected memory — whether it was followed, overridden, ignored, or contradicted.",
    {
      memory_id: z.string().describe("Memory ID"),
      session_id: z.string().describe("Session ID"),
      injected: z.boolean().describe("Was the memory injected into this session?"),
      outcome: z
        .enum(["followed", "overridden", "ignored", "contradicted"])
        .describe("What happened with the memory"),
    },
    async ({ memory_id, session_id, injected, outcome }) => {
      const result = signalOutcomeFallback(db, {
        memory_id,
        session_id,
        injected,
        outcome,
      }, mcpSource());
      return {
        content: [
          { type: "text" as const, text: `Feedback recorded: ${result.feedback_id.slice(0, 8)}` },
        ],
      };
    },
  );

  tool(
    "signal_outcome",
    "Call this after acting on an injected memory to report whether it was followed, overridden, ignored, or contradicted in the current session.",
    {
      memory_id: z.string().describe("The injected memory being evaluated."),
      session_id: z.string().describe("Current session ID."),
      injected: z.boolean().optional().describe("Whether the memory was actually injected; defaults to true."),
      outcome: z
        .enum(["followed", "overridden", "ignored", "contradicted"])
        .describe("What happened after the memory was shown to the model."),
      context: z.string().optional().describe("Short note explaining the outcome."),
    },
    async ({ memory_id, session_id, injected, outcome, context }) => {
      const result = signalOutcomeFallback(db, {
        memory_id,
        session_id,
        injected,
        outcome,
        context,
      }, mcpSource());
      return {
        content: [
          { type: "text" as const, text: `Outcome recorded: ${result.feedback_id.slice(0, 8)}` },
        ],
      };
    },
  );

  tool(
    "signal_completion_use",
    "Record assistant completion text as usefulness evidence for memories injected in the same session. Pass memory_ids when the agent knows exactly which memories it used; otherwise Recall infers matches from the completion text.",
    {
      session_id: z.string().describe("Current session ID."),
      completion_text: z.string().describe("Assistant completion text or concise answer summary."),
      repo: z.string().optional().describe("Repository name."),
      memory_ids: z.array(z.string()).optional().describe("Injected memory IDs explicitly used by this completion."),
    },
    async ({ session_id, completion_text, repo, memory_ids }) => {
      const result = await recordCompletionUseValueEventsSemantic(db, {
        session_id,
        completion_text,
        repo: repo ?? null,
        memory_ids,
        source: mcpSource(),
      });
      createActivityEvent(db, {
        session_id,
        repo: repo ?? null,
        source: mcpSource(),
        event_type: "session_event",
        memory_ids: result.memory_ids,
        request: {
          name: "assistant_completed",
          explicit_memory_ids: memory_ids ?? [],
        },
        result: {
          used_memory_ids: result.memory_ids,
          recorded_value_events: result.recorded,
        },
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Completion use recorded for ${result.recorded} memory/memories.`,
          },
        ],
      };
    },
  );

  tool(
    "scan",
    "Scan a repository and bootstrap memories from config files, scripts, and instruction files.",
    {
      repo_path: z.string().describe("Absolute path to the repository root"),
      session_id: z.string().optional().describe("Optional session identifier"),
    },
    async ({ repo_path, session_id }) => {
      const ids = scanAndStore(db, repo_path);
      const mem = ids[0] ? getMemory(db, ids[0]) : undefined;
      createActivityEvent(db, {
        session_id: session_id ?? null,
        repo: mem?.repo ?? null,
        source: mcpSource(),
        event_type: "scan",
        memory_ids: ids,
        request: { repo_path },
        result: { created: ids },
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Scanned repo. Created ${ids.length} candidate memories.`,
          },
        ],
      };
    },
  );

  // --- Phase 2 tools ---

  tool(
    "eval",
    "Get evaluation metrics for memory effectiveness.",
    {
      repo: z.string().optional().describe("Filter by repo"),
      since: z.string().optional().describe("Since date (ISO)"),
    },
    async ({ repo, since }) => {
      const metrics = computeMetrics(db, { repo, since });
      return {
        content: [{ type: "text" as const, text: formatMetricsReport(metrics) }],
      };
    },
  );

  tool(
    "eval_retrieval",
    "Run retrieval eval fixtures against baseline vs hybrid retrieval.",
    {
      cases_json: z.string().describe("JSON string matching { cases: [...] } retrieval fixture format"),
    },
    async ({ cases_json }) => {
      const parsed = JSON.parse(cases_json);
      const report = await runRetrievalEval(db, parsed);
      return {
        content: [{ type: "text" as const, text: formatRetrievalEvalReport(report) }],
      };
    },
  );

  tool(
    "eval_value_retrieval",
    "Run retrieval eval cases synthesized from recent Recall value telemetry (`retrieval_miss` and `used` events).",
    {
      repo: z.string().optional().describe("Filter value events by repo."),
      since: z.string().optional().describe("Window start ISO timestamp; defaults to last 14 days."),
      limit: z.number().int().positive().optional().describe("Max value events to inspect; defaults to 50."),
    },
    async ({ repo, since, limit }) => {
      const report = await runValueRetrievalEval(db, {
        repo,
        sinceIso: since,
        limit,
      });
      return {
        content: [{ type: "text" as const, text: formatValueRetrievalEvalReport(report) }],
      };
    },
  );

  tool(
    "signal",
    "Record an implicit feedback signal (test pass/fail, file unchanged/rewritten, task accepted/rejected).",
    {
      memory_id: z.string().describe("Memory ID"),
      session_id: z.string().describe("Session ID"),
      signal_type: z
        .enum(["test_pass", "test_fail", "file_unchanged", "file_rewritten", "task_accepted", "task_rejected"])
        .describe("Type of implicit signal"),
      context: z.string().optional().describe("Additional context"),
    },
    async ({ memory_id, session_id, signal_type, context }) => {
      const id = recordSignal(db, memory_id, session_id, signal_type, context);
      const stats = getSignalStats(db, memory_id);
      const mem = getMemory(db, memory_id);
      createActivityEvent(db, {
        session_id,
        repo: mem?.repo ?? null,
        path: mem?.path_scope ?? null,
        source: mcpSource(),
        event_type: "signal",
        memory_ids: [memory_id],
        request: { signal_type, context: context ?? null },
        result: { signal_id: id },
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Signal recorded: ${id.slice(0, 8)}. Stats: ${JSON.stringify(stats)}`,
          },
        ],
      };
    },
  );

  tool(
    "session_end",
    "Call this when the session is ending or being cleared so Recall can record the end-of-session boundary and run follow-up session logic.",
    {
      session_id: z.string().describe("Current session ID."),
      repo: z.string().optional().describe("Repository slug if already known."),
      repo_path: z.string().optional().describe("Repository path when available."),
      path: z.string().optional().describe("Current file path context."),
      agent: z.string().optional().describe("Source agent name."),
      turn_count: z.number().optional().describe("Completed turn count, if known."),
    },
    async ({ session_id, repo, repo_path, path, agent, turn_count }) => {
      const result = sessionEndFallback(db, {
        session_id,
        repo,
        repo_path,
        path,
        agent,
        turn_count,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: `Session end recorded for ${result.session_id}${result.repo ? ` (${result.repo})` : ""}.`,
          },
        ],
      };
    },
  );

  tool(
    "scope",
    "Analyze the scope of a correction text. Returns inferred scope, path, and reasoning.",
    {
      text: z.string().describe("Correction text to analyze"),
      path: z.string().optional().describe("Context file path"),
    },
    async ({ text, path }) => {
      const result = inferScope(text, path);
      return {
        content: [
          {
            type: "text" as const,
            text: `Scope: ${result.scope}, Path: ${result.path_scope ?? "none"}, Reason: ${result.reason}`,
          },
        ],
      };
    },
  );

}
