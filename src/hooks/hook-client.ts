import {
  DEFAULT_DAEMON_ORIGIN,
  DEFAULT_DAEMON_TIMEOUT_MS,
  type AssistantCompletionHookInput,
  type HookExecutionOptions,
  type HookResult,
  type PromptHookInput,
  type SessionEndHookInput,
  type SessionListHookInput,
  type SessionListResult,
  type SessionStartHookInput,
  type ToolHookInput,
} from "./hook-types.js";
import {
  handleAssistantCompletionHook,
  handlePromptHook,
  handleToolHook,
} from "./hook-handlers.js";
import {
  handleSessionEndHook,
  handleSessionListHook,
  handleSessionStartHook,
} from "./session-hooks.js";
import { initDb } from "../db/client.js";
import { noteFinishedWorkFromAnswer, type AnswerHookInput } from "./answer-hook.js";

/** Nobody waits for a note. The answer to a message does, so there the hooks wait longer for a busy service. */
const ANSWER_TIMEOUT_MS = 2_000;

/** End of a turn: queue a note of what the agent finished. Prints nothing. */
export async function executeAnswerHook(input: AnswerHookInput, opts: HookExecutionOptions = {}): Promise<void> {
  const sent: AnswerHookInput = typeof input.last_assistant_message === "string"
    ? { ...input, last_assistant_message: input.last_assistant_message.slice(-20_000) }
    : input;
  if (opts.db && !opts.daemonOrigin) {
    noteFinishedWorkFromAnswer(opts.db, sent);
    return;
  }
  // An older service answers 404 here: then do nothing, do not fall back to
  // the hook process, whose environment has no own-model settings.
  const daemonResult = await postHookToDaemon<{ status: string }>("/hook/answer", sent, { daemonTimeoutMs: ANSWER_TIMEOUT_MS, ...opts }, { status: "ok" });
  if (daemonResult) return;
  noteFinishedWorkFromAnswer(opts.db ?? initDb(), sent);
}

export async function executePromptHook(
  input: PromptHookInput,
  opts: HookExecutionOptions = {},
): Promise<HookResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handlePromptHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<HookResult>(
    "/hook/prompt",
    input,
    opts,
  );
  if (daemonResult) return daemonResult;
  const result = await handlePromptHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

export async function executeToolHook(
  input: ToolHookInput,
  opts: HookExecutionOptions = {},
): Promise<HookResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handleToolHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<HookResult>(
    "/hook/tool",
    input,
    opts,
  );
  if (daemonResult) return daemonResult;
  const result = await handleToolHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

export async function executeAssistantCompletionHook(
  input: AssistantCompletionHookInput,
  opts: HookExecutionOptions = {},
): Promise<HookResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handleAssistantCompletionHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<HookResult>(
    "/hook/assistant",
    input,
    opts,
  );
  if (daemonResult) return daemonResult;
  const result = await handleAssistantCompletionHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

export async function executeSessionStartHook(
  input: SessionStartHookInput,
  opts: HookExecutionOptions = {},
): Promise<HookResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handleSessionStartHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<HookResult>(
    "/hook/session-start",
    input,
    opts,
  );
  if (daemonResult) return daemonResult;
  const result = await handleSessionStartHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

export async function executeSessionListHook(
  input: SessionListHookInput,
  opts: HookExecutionOptions = {},
): Promise<SessionListResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handleSessionListHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<SessionListResult>(
    "/hook/session-list",
    input,
    opts,
    // An old service does not know this route, but its SessionStart still
    // gave its old three lines. Giving parts 2 to 4 anyway would leave the
    // agent with the old text plus the new list, so give nothing instead.
    // No service answering at all still builds the part below.
    { session_id: input.session_id, repo: input.repo ?? null, transport: "daemon" },
  );
  if (daemonResult) return daemonResult;
  const result = await handleSessionListHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

export async function executeSessionEndHook(
  input: SessionEndHookInput,
  opts: HookExecutionOptions = {},
): Promise<HookResult> {
  if (opts.db && !opts.daemonOrigin) {
    return handleSessionEndHook(input, {
      db: opts.db,
      source: opts.source ?? "cli",
    });
  }
  const daemonResult = await postHookToDaemon<HookResult>(
    "/hook/session-end",
    input,
    opts,
  );
  if (daemonResult) return daemonResult;
  const result = await handleSessionEndHook(input, {
    db: opts.db,
    source: opts.source ?? "cli",
  });
  return { ...result, transport: "fallback" };
}

async function postHookToDaemon<T>(
  path: string,
  body: unknown,
  opts: HookExecutionOptions,
  unknownRouteResult?: T,
): Promise<T | null> {
  const origin = opts.daemonOrigin ?? DEFAULT_DAEMON_ORIGIN;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.daemonTimeoutMs ?? hookDaemonTimeoutMs(),
  );

  try {
    const response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (response.status === 404 || response.status === 405) {
      return unknownRouteResult ?? null;
    }

    if (!response.ok) {
      const payload = await safeJson(response);
      throw new Error(
        typeof payload?.error === "string"
          ? payload.error
          : `hook request failed with status ${response.status}`,
      );
    }

    return await response.json() as T;
  } catch (error) {
    if (isFallbackableDaemonError(error)) {
      return null;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function hookDaemonTimeoutMs(value = process.env.RECALL_HOOK_DAEMON_TIMEOUT_MS): number {
  if (!value) return DEFAULT_DAEMON_TIMEOUT_MS;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DAEMON_TIMEOUT_MS;
}

function isFallbackableDaemonError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof TypeError) return true;
  if (!(error instanceof Error)) return false;
  return /\bECONNREFUSED\b|\bENOTFOUND\b|\bEHOSTUNREACH\b/i.test(error.message);
}

async function safeJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    return null;
  }
}
