import type { RecallDb } from "../db/client.js";
import type { MaintenanceTask, MaintenanceTaskKind } from "../types.js";
import {
  TaskClaimConflictError,
  abandonInvalidOpenTasks,
  abandonClaimedTask,
  abandonOverAttemptTasks,
  claimTask,
  deferPendingTask,
  listTasks,
  releaseTask,
  submitTask,
  sweepExpiredLeases,
} from "./tasks.js";
import { readRules } from "./task-protocol.js";
import { OWN_LEASE_SECONDS, ownNotBeforeAfterBadAnswer, settleOwnFailure } from "./own-retry.js";
import {
  callLlm,
  LlmCredentialError,
  LlmRequestError,
  type LlmCallResult,
  type LlmProvider,
} from "../llm/client.js";
import { resolveLlmProvider } from "../credentials/keychain.js";
import { askCheckCommand } from "../llm/check-command.js";
import { MaintenanceTaskKind as MaintenanceTaskKindSchema } from "../types/maintenance.js";
import { buildPrompt, type Prompt } from "./dispatcher-prompts.js";
import { withHisWords } from "./his-words.js";
import { withKosovoWords } from "./kosovo-words.js";
import { lookCloser } from "./second-look.js";
import { blankSecrets } from "./secret-check.js";

export { buildPrompt } from "./dispatcher-prompts.js";
export type { Prompt } from "./dispatcher-prompts.js";

const DISPATCH_AGENT = "recall:dispatcher";
const DEFAULT_LEASE_SECONDS = 120;

export interface DispatchOptions {
  provider?: LlmProvider;
  model?: string;
  maxTasks?: number;
  kinds?: MaintenanceTaskKind[];
  repo?: string;
  dryRun?: boolean;
}

export interface DispatchOutcome {
  task_id: string;
  kind: MaintenanceTaskKind;
  repo: string | null;
  status: "applied" | "rejected" | "released" | "skipped";
  reason?: string;
  target_id?: string;
  changed_fields?: string[];
  prompt_tokens?: number;
  completion_tokens?: number;
  cost_usd?: number | null;
  duration_ms?: number;
  /** The own server cannot be used now; the round ends after this task. */
  server_unavailable?: boolean;
}

export interface DispatchReport {
  provider: LlmProvider | null;
  model: string | null;
  dry_run: boolean;
  attempted: number;
  applied: number;
  rejected: number;
  released: number;
  server_unavailable: boolean;
  outcomes: DispatchOutcome[];
}

const unknownKindsLogged = new Set<string>();

export function parseDispatcherKinds(raw?: string): MaintenanceTaskKind[] | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const valid = new Set<string>(MaintenanceTaskKindSchema.options);
  const kinds: MaintenanceTaskKind[] = [];
  for (const part of raw.split(",")) {
    const kind = part.trim();
    if (!kind) continue;
    if (valid.has(kind)) {
      kinds.push(kind as MaintenanceTaskKind);
    } else if (!unknownKindsLogged.has(kind)) {
      // Once per process: the daemon parses this on every round.
      unknownKindsLogged.add(kind);
      console.log(`[recall] dispatcher: ignoring unknown task kind "${kind}" in RECALL_DISPATCHER_KINDS`);
    }
  }
  return kinds;
}

/** Whether the background service does this kind of work: with `RECALL_DISPATCHER_KINDS` it does only what is named there. */
export function dispatcherDoes(kind: MaintenanceTaskKind): boolean {
  return parseDispatcherKinds(process.env.RECALL_DISPATCHER_KINDS)?.includes(kind) ?? true;
}

export async function dispatchPendingTasks(
  db: RecallDb,
  options: DispatchOptions = {},
): Promise<DispatchReport> {
  const provider = resolveLlmProvider(options.provider);
  const report: DispatchReport = {
    provider,
    model: null,
    dry_run: Boolean(options.dryRun),
    attempted: 0,
    applied: 0,
    rejected: 0,
    released: 0,
    server_unavailable: false,
    outcomes: [],
  };
  if (!provider) return report;
  if (options.kinds && options.kinds.length === 0) return report;

  sweepExpiredLeases(db);
  abandonOverAttemptTasks(db);
  abandonInvalidOpenTasks(db);
  const pending = listTasks(db, {
    status: "pending",
    kinds: options.kinds,
    repo: options.repo,
    limit: options.maxTasks ?? 5,
    takeableAt: new Date().toISOString(),
    // What waits for the own model goes to nobody else.
    excludeOwnQueued: provider !== "own",
  });

  for (const task of pending) {
    if (options.dryRun) {
      report.outcomes.push({
        task_id: task.id,
        kind: task.kind,
        repo: task.repo,
        status: "skipped",
        reason: "dry-run",
      });
      continue;
    }
    report.attempted += 1;
    const outcome = await runSingle(db, task, provider, options.model);
    report.outcomes.push(outcome);
    if (outcome.status === "applied") report.applied += 1;
    else if (outcome.status === "rejected") report.rejected += 1;
    else if (outcome.status === "released") report.released += 1;
    if (outcome.server_unavailable) {
      report.server_unavailable = true;
      break;
    }
    if (outcome.prompt_tokens != null && !report.model) {
      // remember the model the first successful call used, for display
      const last = report.outcomes[report.outcomes.length - 1];
      report.model = (last as DispatchOutcome & { model?: string }).task_id ? options.model ?? null : null;
    }
  }

  return report;
}

function leaseSecondsFor(provider: LlmProvider): number {
  return provider === "own" ? OWN_LEASE_SECONDS : DEFAULT_LEASE_SECONDS;
}

/** An answer that is not usable waits an hour before the own model is asked again. */
function waitAfterBadAnswer(db: RecallDb, provider: LlmProvider, taskId: string): void {
  if (provider === "own") deferPendingTask(db, taskId, ownNotBeforeAfterBadAnswer());
}

async function runSingle(
  db: RecallDb,
  task: MaintenanceTask,
  provider: LlmProvider,
  model?: string,
): Promise<DispatchOutcome> {
  let claimed: MaintenanceTask;
  try {
    const claim = claimTask(db, task.id, DISPATCH_AGENT, leaseSecondsFor(provider));
    claimed = claim.task;
  } catch (err) {
    if (err instanceof TaskClaimConflictError) {
      return {
        task_id: task.id,
        kind: task.kind,
        repo: task.repo,
        status: "skipped",
        reason: err.reason,
      };
    }
    throw err;
  }

  let prompt = buildPrompt(claimed);
  if (!prompt) {
    releaseTask(db, claimed.id, DISPATCH_AGENT);
    return {
      task_id: claimed.id,
      kind: claimed.kind,
      repo: claimed.repo,
      status: "released",
      reason: "no prompt builder",
    };
  }

  const ask = (question: Prompt, task_kind: string): Promise<LlmCallResult> => callLlm(db, {
    provider,
    model,
    system: question.system,
    user: provider === "own" ? withKosovoWords(question.user, claimed.payload.raw_prompt) : question.user,
    max_output_tokens: question.max_output_tokens,
    json_output: true,
    think: question.think,
    task_kind,
    task_id: claimed.id,
    repo: claimed.repo,
  });
  // What the lines say is compared with the message by a program of the user, when he has one. It can ask a stronger model.
  const check = (question: Prompt): Promise<unknown> => askCheckCommand(db, {
    system: question.system, user: withKosovoWords(question.user, claimed.payload.raw_prompt),
    agent: claimed.payload.agent, profile: claimed.payload.profile, repo: claimed.repo ?? undefined,
  }, claimed, (text) => {
    const answer = parseJson(text);
    return Array.isArray(Object(answer).notes) ? answer : null;
  });
  const unusable = (answer: LlmCallResult, reason: string): DispatchOutcome => {
    submitTask(db, claimed.id, DISPATCH_AGENT, {});
    waitAfterBadAnswer(db, provider, claimed.id);
    return {
      task_id: claimed.id,
      kind: claimed.kind,
      repo: claimed.repo,
      status: "rejected",
      reason,
      prompt_tokens: answer.usage.prompt_tokens,
      completion_tokens: answer.usage.completion_tokens,
      cost_usd: answer.usage.cost_usd,
      duration_ms: answer.duration_ms,
    };
  };

  try {
    // Before the own model looks for what lasts, it names the passwords in the message and in what the agent wrote.
    if (provider === "own") {
      let answer: LlmCallResult | undefined;
      const blanked = await blankSecrets(db, claimed, async (question) => parseJson((answer = await ask(question, "name_secrets")).text));
      if (!blanked) return unusable(answer!, "the model did not say which words are secrets");
      claimed = blanked;
      prompt = buildPrompt(claimed) ?? prompt;
    }
    if (claimed.payload.only_secrets) {
      submitTask(db, claimed.id, DISPATCH_AGENT, { rules: [] });
      return { task_id: claimed.id, kind: claimed.kind, repo: claimed.repo, status: "applied", changed_fields: [] };
    }

    const llmResult = await ask(prompt, claimed.kind);
    let parsed = parseJson(llmResult.text);
    if (!parsed) return unusable(llmResult, "llm did not return valid JSON");
    // Each call to a paid model costs. The own one is asked more.
    if (provider === "own") {
      // These only make the first answer better. Without a usable one it stays as it is, and the message is not lost. An
      // answer without the thoughts that it needs is none.
      const more = async (question: Prompt, kind: string): Promise<unknown> => {
        const checked = kind === "proofread" ? await check(question) : null;
        return checked ?? ask(question, kind).then(({ text, thought }) => (question.think && !thought ? null : parseJson(text)), (error) => {
          if (error instanceof LlmRequestError) return null;
          throw error;
        });
      };
      parsed = await lookCloser(db, claimed, prompt, parsed, more);
      if (readRules(parsed)) parsed = await withHisWords(db, claimed, parsed, more);
    }

    const submit = submitTask(db, claimed.id, DISPATCH_AGENT, parsed);
    if (submit.status !== "applied") waitAfterBadAnswer(db, provider, claimed.id);
    if (submit.status === "applied") {
      return {
        task_id: claimed.id,
        kind: claimed.kind,
        repo: claimed.repo,
        status: "applied",
        target_id: submit.target_id,
        changed_fields: submit.changed_fields,
        prompt_tokens: llmResult.usage.prompt_tokens,
        completion_tokens: llmResult.usage.completion_tokens,
        cost_usd: llmResult.usage.cost_usd,
        duration_ms: llmResult.duration_ms,
      };
    }
    return {
      task_id: claimed.id,
      kind: claimed.kind,
      repo: claimed.repo,
      status: "rejected",
      reason: submit.reason,
      prompt_tokens: llmResult.usage.prompt_tokens,
      completion_tokens: llmResult.usage.completion_tokens,
      cost_usd: llmResult.usage.cost_usd,
      duration_ms: llmResult.duration_ms,
    };
  } catch (err) {
    if (provider === "own") {
      const failure = settleOwnFailure(db, claimed, DISPATCH_AGENT, err);
      return {
        task_id: claimed.id,
        kind: claimed.kind,
        repo: claimed.repo,
        status: failure.status,
        reason: failure.reason,
        server_unavailable: failure.server_unavailable,
      };
    }
    const reason = err instanceof LlmCredentialError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
    if (err instanceof LlmRequestError && reason.includes("content_filter")) {
      abandonClaimedTask(
        db,
        claimed.id,
        DISPATCH_AGENT,
        "provider_content_filter",
      );
      return {
        task_id: claimed.id,
        kind: claimed.kind,
        repo: claimed.repo,
        status: "rejected",
        reason: "provider content filter",
      };
    }
    releaseTask(db, claimed.id, DISPATCH_AGENT, reason);
    return {
      task_id: claimed.id,
      kind: claimed.kind,
      repo: claimed.repo,
      status: "released",
      reason,
    };
  }
}

export function hasAnyLlmProvider(): boolean {
  return resolveLlmProvider() != null;
}

function parseJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  // Strip code fences if present.
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(stripped);
  } catch {
    // Some models return a leading sentence before the JSON. Try to locate the first {.
    const first = stripped.indexOf("{");
    const last = stripped.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(stripped.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function formatDispatchReport(report: DispatchReport): string {
  const lines: string[] = [
    "# Recall Maintenance Dispatch",
    `Provider:   ${report.provider ?? "(none — no API key)"}`,
    `Dry run:    ${report.dry_run ? "yes" : "no"}`,
    `Attempted:  ${report.attempted}`,
    `Applied:    ${report.applied}`,
    `Rejected:   ${report.rejected}`,
    `Released:   ${report.released}`,
  ];
  if (report.outcomes.length > 0) {
    lines.push("", "## Outcomes");
    for (const o of report.outcomes) {
      const cost = o.cost_usd != null ? ` $${o.cost_usd.toFixed(4)}` : "";
      const tokens = o.prompt_tokens != null ? ` tokens=${(o.prompt_tokens ?? 0) + (o.completion_tokens ?? 0)}` : "";
      const reason = o.reason ? ` — ${o.reason}` : "";
      lines.push(`  ${o.task_id.slice(0, 8)} ${o.kind.padEnd(20)} ${o.status.padEnd(10)}${tokens}${cost}${reason}`);
    }
  }
  return lines.join("\n");
}
