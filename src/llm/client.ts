import { randomUUID } from "node:crypto";
import {
  getProviderConfig,
  type AzureOpenAiConfig,
  type LlmProvider,
  type OwnLlmConfig,
} from "../credentials/keychain.js";
import { assertOwnLlmUrlAllowed } from "../security/outbound-url.js";
import type { RecallDb } from "../db/client.js";
import { llmUsage } from "../db/schema.js";

export type { LlmProvider };

export interface LlmCallInput {
  provider: LlmProvider;
  model?: string;
  system: string;
  user: string;
  max_output_tokens?: number;
  json_output?: boolean;
  temperature?: number;
  task_kind: string;
  task_id?: string | null;
  repo?: string | null;
}

export interface LlmUsageRow {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number | null;
}

export interface LlmCallResult {
  text: string;
  usage: LlmUsageRow;
  model: string;
  provider: LlmProvider;
  duration_ms: number;
}

export class LlmCredentialError extends Error {}
export class LlmRequestError extends Error {}

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  own: "",
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  // For Azure the "model" is the deployment name, set by the user when they
  // provisioned the deployment. We leave it empty so we always fall through
  // to the deployment from AzureOpenAiConfig.
  "azure-openai": "",
};

// Rough per-1M token rates ($). Kept conservative; tighten when model pricing shifts.
// Map by exact model id; unknown models fall through to null cost (still tracked, just un-priced).
// gpt-6 rates: OpenAI list prices; Claude 5.5 rates: Anthropic model table (both 12 Dec 2026).
const COST_PER_M_TOKENS: Record<string, { input: number; output: number }> = {
  "gpt-6-luna": { input: 0.10, output: 0.50 },
  "gpt-6.1-terra": { input: 1.0, output: 5.0 },
  "gpt-6.2-sol": { input: 2.0, output: 10.0 },
  "claude-haiku-5-5": { input: 0.10, output: 0.50 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0 },
  "claude-opus-5-5": { input: 4.0, output: 20.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-opus-4-7": { input: 15.0, output: 75.0 },
};

export async function callLlm(
  db: RecallDb,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const provider = input.provider;
  const config = getProviderConfig(provider);
  if (!config) {
    throw new LlmCredentialError(missingCredentialMessage(provider));
  }
  const model = input.model ?? (provider === "azure-openai"
    ? (config as AzureOpenAiConfig).deployment
    : provider === "own"
      ? (config as OwnLlmConfig).model
      : DEFAULT_MODELS[provider]);

  const started = Date.now();
  let result: LlmCallResult | null = null;
  let errorMessage: string | undefined;

  try {
    if (provider === "own") {
      result = await callOwn(config as OwnLlmConfig, model, input);
    } else if (provider === "openai") {
      result = await callOpenAi((config as { key: string }).key, model, input);
    } else if (provider === "anthropic") {
      result = await callAnthropic((config as { key: string }).key, model, input);
    } else {
      result = await callAzureOpenAi(config as AzureOpenAiConfig, model, input);
    }
    return result;
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    try {
      await recordUsage(db, {
        provider,
        model,
        task_kind: input.task_kind,
        task_id: input.task_id ?? null,
        repo: input.repo ?? null,
        usage: result?.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: provider === "own" ? 0 : null },
        duration_ms: Date.now() - started,
        ok: Boolean(result),
        error: errorMessage,
      });
    } catch {
      // telemetry must never break the caller
    }
  }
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

async function callOwn(
  config: OwnLlmConfig,
  model: string,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const started = Date.now();
  await assertOwnLlmUrlAllowed(config.url);
  const doFetch = async (includeResponseFormat: boolean) => {
    const response = await fetch(`${config.url}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
      headers: {
        "Content-Type": "application/json",
        ...(config.key ? { Authorization: `Bearer ${config.key}` } : {}),
      },
      body: JSON.stringify(buildOwnRequestBody(config, model, input, includeResponseFormat)),
    });
    return response;
  };
  let response = await doFetch(true);
  if (response.status === 400 && input.json_output) {
    // Some local servers do not know response_format; retry once without it.
    response = await doFetch(false);
  }
  if (!response.ok) {
    throw new LlmRequestError(`Own model server returned ${response.status}.`);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  // Many local servers hand over what the model thought together with the answer.
  const text = (payload.choices?.[0]?.message?.content ?? "").replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim();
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

/** A short look at the own server: it answered, it refused the key, or nobody is there. */
export async function checkOwnLlmServer(): Promise<"ok" | "refused" | "unreachable"> {
  const config = getProviderConfig("own");
  if (!config || config.provider !== "own") return "unreachable";
  try {
    await assertOwnLlmUrlAllowed(config.url);
    const response = await fetch(`${config.url}/models`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
      headers: config.key ? { Authorization: `Bearer ${config.key}` } : {},
    });
    if (response.status === 401 || response.status === 403) return "refused";
    return response.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}

async function callOpenAi(
  apiKey: string,
  model: string,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const started = Date.now();
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.user },
      ],
      max_completion_tokens: input.max_output_tokens ?? 2048,
      ...(!isReasoningModel(model) ? { temperature: input.temperature ?? 0 } : {}),
      ...(input.json_output ? { response_format: { type: "json_object" } } : {}),
      ...(isReasoningModel(model) ? { reasoning_effort: "low" } : {}),
    }),
  });

  if (!response.ok) {
    const body = await safeText(response);
    throw new LlmRequestError(`OpenAI ${response.status}: ${body.slice(0, 400)}`);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  const prompt_tokens = payload.usage?.prompt_tokens ?? 0;
  const completion_tokens = payload.usage?.completion_tokens ?? 0;
  const total_tokens = payload.usage?.total_tokens ?? prompt_tokens + completion_tokens;

  return {
    text,
    model,
    provider: "openai",
    duration_ms: Date.now() - started,
    usage: {
      prompt_tokens,
      completion_tokens,
      total_tokens,
      cost_usd: computeCost(model, prompt_tokens, completion_tokens),
    },
  };
}

async function callAzureOpenAi(
  config: AzureOpenAiConfig,
  deployment: string,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const started = Date.now();
  const url = `${config.endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(config.api_version)}`;
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "Content-Type": "application/json",
      "api-key": config.key,
    },
    body: JSON.stringify({
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.user },
      ],
      max_completion_tokens: input.max_output_tokens ?? 2048,
      ...(!isReasoningModel(deployment) ? { temperature: input.temperature ?? 0 } : {}),
      ...(input.json_output ? { response_format: { type: "json_object" } } : {}),
      ...(isReasoningModel(deployment) ? { reasoning_effort: "low" } : {}),
    }),
  });

  if (!response.ok) {
    const body = await safeText(response);
    throw new LlmRequestError(`Azure OpenAI ${response.status}: ${body.slice(0, 400)}`);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
  const prompt_tokens = payload.usage?.prompt_tokens ?? 0;
  const completion_tokens = payload.usage?.completion_tokens ?? 0;
  const total_tokens = payload.usage?.total_tokens ?? prompt_tokens + completion_tokens;

  return {
    text,
    model: deployment,
    provider: "azure-openai",
    duration_ms: Date.now() - started,
    usage: {
      prompt_tokens,
      completion_tokens,
      total_tokens,
      cost_usd: computeCost(deployment, prompt_tokens, completion_tokens),
    },
  };
}

async function callAnthropic(
  apiKey: string,
  model: string,
  input: LlmCallInput,
): Promise<LlmCallResult> {
  const started = Date.now();
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      system: input.system,
      messages: [{ role: "user", content: input.user }],
      max_tokens: input.max_output_tokens ?? 2048,
      // opus-5-5 / sonnet-5-5 reject sampling parameters with HTTP 400.
      ...(!claudeRejectsSamplingParams(model) ? { temperature: input.temperature ?? 0 } : {}),
    }),
  });

  if (!response.ok) {
    const body = await safeText(response);
    throw new LlmRequestError(`Anthropic ${response.status}: ${body.slice(0, 400)}`);
  }

  const payload = await response.json() as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const text = (payload.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
    .trim();
  const prompt_tokens = payload.usage?.input_tokens ?? 0;
  const completion_tokens = payload.usage?.output_tokens ?? 0;

  return {
    text,
    model,
    provider: "anthropic",
    duration_ms: Date.now() - started,
    usage: {
      prompt_tokens,
      completion_tokens,
      total_tokens: prompt_tokens + completion_tokens,
      cost_usd: computeCost(model, prompt_tokens, completion_tokens),
    },
  };
}

function computeCost(model: string, inputTokens: number, outputTokens: number): number | null {
  const rates = COST_PER_M_TOKENS[model];
  if (!rates) return null;
  return (
    (inputTokens / 1_000_000) * rates.input +
    (outputTokens / 1_000_000) * rates.output
  );
}

function isReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return (
    normalized.startsWith("gpt-5") ||
    normalized.startsWith("gpt-6") ||
    /^o[134](?:-|$)/.test(normalized)
  );
}

// The Claude 5-5 frontier models (opus-5-5, sonnet-5-5) reject temperature,
// top_p and top_k with HTTP 400; sampling parameters must be omitted for them.
function claudeRejectsSamplingParams(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return /^claude-(?:opus|sonnet|haiku)-5(?:-|$)/.test(normalized);
}

async function recordUsage(
  db: RecallDb,
  row: {
    provider: LlmProvider;
    model: string;
    task_kind: string;
    task_id: string | null;
    repo: string | null;
    usage: LlmUsageRow;
    duration_ms: number;
    ok: boolean;
    error?: string;
  },
): Promise<void> {
  await db.insert(llmUsage).values({
    id: randomUUID(),
    provider: row.provider,
    model: row.model,
    task_kind: row.task_kind,
    task_id: row.task_id,
    repo: row.repo,
    prompt_tokens: row.usage.prompt_tokens,
    completion_tokens: row.usage.completion_tokens,
    total_tokens: row.usage.total_tokens,
    cost_usd: row.usage.cost_usd ?? null,
    duration_ms: row.duration_ms,
    ok: row.ok,
    error: row.error ?? null,
    created_at: new Date().toISOString(),
  });
}

function missingCredentialMessage(provider: LlmProvider): string {
  switch (provider) {
    case "own":
      return `No own model server is configured. Run \`recall maintenance credentials set own --url http://127.0.0.1:11434/v1 --model my-model\` or set RECALL_OWN_LLM_URL and RECALL_OWN_LLM_MODEL.`;
    case "openai":
      return `No API key for provider "openai". Set it via \`recall maintenance credentials set openai <key>\` or the OPENAI_API_KEY env var.`;
    case "anthropic":
      return `No API key for provider "anthropic". Set it via \`recall maintenance credentials set anthropic <key>\` or the ANTHROPIC_API_KEY env var.`;
    case "azure-openai":
      return `Azure OpenAI is not fully configured. Run \`recall maintenance credentials set azure --endpoint <url> --deployment <name> --api-version <version> <key>\` or set AZURE_OPENAI_{ENDPOINT,DEPLOYMENT,API_VERSION,API_KEY}.`;
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
