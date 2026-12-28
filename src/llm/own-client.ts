import {
  getProviderConfig,
  type OwnLlmConfig,
} from "../credentials/keychain.js";
import { assertOwnLlmUrlAllowed } from "../security/outbound-url.js";
import type { LlmCallInput, LlmCallResult } from "./client.js";
import { LlmRequestError, LlmUnavailableError } from "./errors.js";

/** Longest time one own model call may take; a retry after a 400 makes a second call. */
export const OWN_CALL_TIMEOUT_MS = 120_000;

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
    max_tokens: input.max_output_tokens ?? 2048,
    temperature: input.temperature ?? 0,
    ...(includeResponseFormat && input.json_output ? { response_format: { type: "json_object" } } : {}),
    // Whoever runs the server knows it best, so these win. A null leaves a field out.
    ...(config.body ?? {}),
    model,
    messages,
  };
  for (const [name, value] of Object.entries(body)) if (value === null) delete body[name];
  if (config.answer_start !== undefined) {
    body.messages = [...messages, { role: "assistant", content: config.answer_start }];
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
  const timeoutMs = input.timeout_ms ?? OWN_CALL_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  const doFetch = (includeResponseFormat: boolean) => postOwnChat(
    config,
    buildOwnRequestBody(config, model, input, includeResponseFormat),
    signal,
  );
  let response = await doFetch(true);
  // A body that sets response_format itself would send the same request twice.
  const bodySetsResponseFormat = config.body != null && "response_format" in config.body;
  if (response.status === 400 && input.json_output && !bodySetsResponseFormat) {
    // Some local servers do not know response_format; retry once without it.
    response = await doFetch(false);
  }
  if (!response.ok) throw ownStatusError(response.status);
  const payload = await readOwnJson(response);
  const choice = payload.choices?.[0];
  const said = choice?.message?.content ?? "";
  // Cut off in the middle of what the model thought, a draft would look like the answer.
  if (input.json_output && choice?.finish_reason === "length" && !isJson(said)) {
    throw new LlmRequestError("Own model answer was cut off at its token limit.");
  }
  // Many local servers hand over what the model thought together with the answer.
  const text = ownAnswerText(said, input.json_output === true);
  const prompt_tokens = payload.usage?.prompt_tokens ?? 0;
  const completion_tokens = payload.usage?.completion_tokens ?? 0;
  return {
    text,
    model,
    provider: "own",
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
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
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

const CLOSING_MARK = "</think>";

/**
 * Some chat templates put the opening think mark into the prompt, so the answer
 * holds only the closing one. Cut up to the last closing mark then. A closing
 * mark that sits inside prose after an opening mark is left alone.
 */
export function ownAnswerText(content: string, jsonOutput = false): string {
  if (jsonOutput) return ownJsonAnswer(content);
  const closing = content.lastIndexOf(CLOSING_MARK);
  const opening = content.indexOf("<think>");
  if (closing >= 0 && (opening < 0 || content.trimStart().startsWith("<think>"))) {
    return content.slice(closing + CLOSING_MARK.length).trim();
  }
  return content.trim();
}

/** The JSON behind the thoughts. A saved rule can quote the mark, so one inside the JSON ends no thought. */
function ownJsonAnswer(content: string): string {
  let answer = content.trim();
  for (;;) {
    const json = jsonIn(answer);
    const closing = answer.indexOf(CLOSING_MARK);
    if (closing < 0 || (json && !answer.replace(json, "").includes(CLOSING_MARK))) return json ?? answer;
    answer = answer.slice(closing + CLOSING_MARK.length).trim();
  }
}

/** The JSON of a text, whatever the model wrote around it. Of two objects nobody can say which one is meant. */
function jsonIn(text: string): string | null {
  if (isJson(text)) return text;
  const first = firstObject(text);
  return first && !firstObject(first.behind) ? first.json : null;
}

function firstObject(text: string): { json: string; behind: string } | null {
  const start = text.indexOf("{");
  for (let end = text.lastIndexOf("}"); end > start && start >= 0; end = text.lastIndexOf("}", end - 1)) {
    const json = text.slice(start, end + 1);
    if (isJson(json)) return { json, behind: text.slice(end + 1) };
  }
  return null;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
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
