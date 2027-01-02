import {
  getProviderConfig,
  type OwnLlmConfig,
} from "../credentials/keychain.js";
import { assertOwnLlmUrlAllowed } from "../security/outbound-url.js";
import type { LlmCallInput, LlmCallResult } from "./client.js";
import { LlmRequestError, LlmUnavailableError } from "./errors.js";
import { beginsWithThought, CLOSING_MARK, holdsFinishedJson, ownAnswerText } from "./own-answer.js";

/** Longest time one own model call may take; a retry after a 400 makes a second call. */
export const OWN_CALL_TIMEOUT_MS = 120_000;
/** The same when it thinks first. Of 51 such answers the longest took 161 seconds on a busy server. At 300, Node gives up by itself. */
export const OWN_THOUGHT_TIMEOUT_MS = 280_000;
/** And it needs room for its thoughts. The longest of these answers had 2,803 tokens. */
const THOUGHT_TOKENS = 6_000;

/** Each answer that Recall reads is one JSON object. */
const OBJECT_START = '{"';

/**
 * How the answer begins that the model goes on with. Told to think of nothing, a small model sometimes thinks aloud all
 * the same, one time in about 100, and was cut off before its answer came. Behind the beginning of an object it cannot.
 * A setting that ends with another mark may have opened its thoughts, so that one stays as it is. When it shall think
 * first, the setting that closes its thoughts is left out.
 */
function answerStart(config: OwnLlmConfig, input: LlmCallInput): string | undefined {
  const start = config.answer_start;
  const isAnswerNext = start !== undefined && /(?:^|<\/think>)\s*$/.test(start);
  if (isAnswerNext && input.think) return undefined;
  return isAnswerNext && input.json_output ? `${start}${OBJECT_START}` : start;
}

/** The whole answer. A server that does not go on with the beginning that it got sends one of its own. */
function wholeAnswer(start: string | undefined, content: string): string {
  const rest = content.trimStart();
  return start?.endsWith(OBJECT_START) && /^\w+"\s*:/.test(rest) ? `${OBJECT_START}${rest}` : content;
}

export function buildOwnRequestBody(
  config: OwnLlmConfig,
  model: string,
  input: LlmCallInput,
  includeResponseFormat: boolean,
): Record<string, unknown> {
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: input.system },
    { role: "user", content: input.user },
  ];
  const body: Record<string, unknown> = {
    max_tokens: input.max_output_tokens ?? (input.think ? THOUGHT_TOKENS : 2048),
    temperature: input.temperature ?? 0,
    ...(includeResponseFormat && input.json_output ? { response_format: { type: "json_object" } } : {}),
    // Whoever runs the server knows it best, so these win. A null leaves a field out.
    ...(config.body ?? {}),
    model,
    messages,
  };
  for (const [name, value] of Object.entries(body)) if (value === null) delete body[name];
  const start = answerStart(config, input);
  if (start !== undefined) {
    body.messages = [...messages, { role: "assistant", content: start }];
    body.continue_final_message = true;
    body.add_generation_prompt = false;
  }
  return body;
}

export async function callOwn(
  config: OwnLlmConfig,
  model: string,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const started = Date.now();
  const timeoutMs = input.timeout_ms ?? (input.think ? OWN_THOUGHT_TIMEOUT_MS : OWN_CALL_TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);
  // The server is there, it has answered the questions before this one. Only the thought takes too long.
  const orTooLong = (error: unknown): never => {
    throw input.think && signal.aborted ? new LlmRequestError("Own model thought for too long.") : error;
  };
  const doFetch = (includeResponseFormat: boolean) => postOwnChat(
    config,
    buildOwnRequestBody(config, model, input, includeResponseFormat),
    signal,
  ).catch(orTooLong);
  let response = await doFetch(true);
  // A body that sets response_format itself would send the same request twice.
  const bodySetsResponseFormat = config.body != null && "response_format" in config.body;
  if (response.status === 400 && input.json_output && !bodySetsResponseFormat) {
    // Some local servers do not know response_format; retry once without it.
    response = await doFetch(false);
  }
  if (!response.ok) throw ownStatusError(response.status);
  const payload = await readOwnJson(response).catch(orTooLong);
  const choice = payload.choices?.[0];
  const said = wholeAnswer(answerStart(config, input), choice?.message?.content ?? "");
  const thoughtsApart = [choice?.message?.reasoning_content, choice?.message?.reasoning].some((text) => String(text ?? "").trim() !== "");
  if (input.json_output && choice?.finish_reason === "length") {
    // Stopped in the middle of what it thought, a draft would look like the answer. And a mark that it was
    // asked about can stand in its thoughts, so then nobody can say where they end.
    const quotesMark = !thoughtsApart && `${input.system}${input.user}`.includes(CLOSING_MARK);
    if (quotesMark || !holdsFinishedJson(said, thoughtsApart)) {
      throw new LlmRequestError("Own model answer was cut off at its token limit.");
    }
  }
  const prompt_tokens = payload.usage?.prompt_tokens ?? 0;
  const completion_tokens = payload.usage?.completion_tokens ?? 0;
  return {
    text: ownAnswerText(said, input.json_output === true),
    model,
    provider: "own",
    thought: thoughtsApart || beginsWithThought(said),
    duration_ms: Date.now() - started,
    usage: {
      prompt_tokens,
      completion_tokens,
      total_tokens: payload.usage?.total_tokens ?? prompt_tokens + completion_tokens,
      cost_usd: 0,
    },
  };
}

interface OwnChatPayload {
  choices?: Array<{
    message?: { content?: string; reasoning_content?: string; reasoning?: string };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

const OWN_UNAVAILABLE_STATUSES = new Set([401, 403, 404, 408, 429]);

async function postOwnChat(
  config: OwnLlmConfig,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  try {
    await assertOwnLlmUrlAllowed(config.url, undefined, signal);
  } catch (err) {
    throw new LlmUnavailableError(err instanceof Error ? err.message : String(err));
  }
  try {
    return await fetch(`${config.url}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    // Never the error text: it can carry the address.
    throw new LlmUnavailableError("Own model server could not be reached.");
  }
}

/** The message is at fault only for other 4xx answers; the rest says the server is not usable now. */
function ownStatusError(status: number): Error {
  const message = `Own model server returned ${status}.`;
  const unavailable = OWN_UNAVAILABLE_STATUSES.has(status) || status < 400 || status >= 500;
  return unavailable ? new LlmUnavailableError(message) : new LlmRequestError(message);
}

async function readOwnJson(response: Response): Promise<OwnChatPayload> {
  try {
    return await response.json() as OwnChatPayload;
  } catch {
    throw new LlmUnavailableError("Own model server returned an answer that is not JSON.");
  }
}

/**
 * A short look at the own server: it lists its models, it answered but does not
 * list them (404 on /models is still a server), it refused the key, or nobody is there.
 */
export async function checkOwnLlmServer(timeoutMs = 2_000): Promise<"ok" | "answered" | "refused" | "unreachable"> {
  const config = getProviderConfig("own");
  if (!config || config.provider !== "own") return "unreachable";
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    await assertOwnLlmUrlAllowed(config.url, undefined, signal);
    const response = await fetch(`${config.url}/models`, {
      method: "GET",
      redirect: "error",
      signal,
      headers: config.key ? { Authorization: `Bearer ${config.key}` } : {},
    });
    if (response.status === 401 || response.status === 403) return "refused";
    if (response.status === 404) return "answered";
    return response.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}
