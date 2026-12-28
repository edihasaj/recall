import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  normalizeAzureOpenAiEndpoint,
  normalizeOwnLlmBaseUrl,
} from "../security/outbound-url.js";

export type LlmProvider = "own" | "openai" | "anthropic" | "azure-openai";

export const LLM_PROVIDER_ORDER: readonly LlmProvider[] = [
  "own",
  "anthropic",
  "azure-openai",
  "openai",
];

const KEYCHAIN_SERVICE = "com.recall.llm";
/** Each Keychain read starts the security program; one answer is kept this long. */
const KEYCHAIN_READ_CACHE_MS = 30_000;
const keychainReadCache = new Map<string, { value: string | null; at: number }>();

export interface AzureOpenAiConfig {
  provider: "azure-openai";
  endpoint: string;
  deployment: string;
  api_version: string;
  key: string;
}

export interface SimpleProviderConfig {
  provider: "openai" | "anthropic";
  key: string;
}

export interface OwnLlmConfig {
  provider: "own";
  url: string;
  model: string;
  key: string | null;
  /** Where the key stands, when it was given as a file. Read again each time. */
  key_file?: string;
  body?: Record<string, unknown>;
  answer_start?: string;
}

export type ProviderConfig = SimpleProviderConfig | AzureOpenAiConfig | OwnLlmConfig;

export interface StoredCredential {
  provider: LlmProvider;
  source: "keychain" | "env";
  preview: string;
  detail?: string;
}

const SIMPLE_ENV_FALLBACK: Record<"openai" | "anthropic", string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

export function getApiKey(provider: "openai" | "anthropic"): string | null {
  const cfg = getProviderConfig(provider);
  return cfg ? cfg.key : null;
}

export function getProviderConfig(provider: LlmProvider): ProviderConfig | null {
  if (provider === "azure-openai") return readAzureConfig();
  if (provider === "own") return readOwnConfig();
  const key = readSimpleKey(provider);
  return key ? { provider, key } : null;
}

export function hasProviderConfigured(provider: LlmProvider): boolean {
  return getProviderConfig(provider) != null;
}

export function decodeOwnAnswerStart(value: string): string {
  return value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t");
}

export function resolveLlmProvider(preferred?: LlmProvider): LlmProvider | null {
  if (preferred) {
    return hasProviderConfigured(preferred) ? preferred : null;
  }
  // A broken own-server setting means the user meant their own server; never
  // fall through to a paid provider on a typo.
  const own = readOwnSettings();
  if (own.issue) return null;
  if (own.config) return "own";
  return LLM_PROVIDER_ORDER.find((provider) => provider !== "own" && hasProviderConfigured(provider)) ?? null;
}

export function parseOwnLlmBody(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if ("messages" in body || "model" in body || "stream" in body) return null;
  return body;
}

export function setOwnConfig(settings: {
  url: string;
  model: string;
  key?: string | null;
  key_file?: string;
  body?: Record<string, unknown> | string;
  answer_start?: string;
}): void {
  if (process.platform !== "darwin") {
    throw new Error(
      "Keychain storage is only supported on macOS. Set the RECALL_OWN_LLM_* environment variables instead.",
    );
  }
  const { config, issue } = checkOwnSettings(settings);
  if (!config) throw new Error(issue ?? "The own model settings cannot be used.");
  const { url, model, key, key_file, body, answer_start } = config;
  writeKeychain("own", JSON.stringify({ url, model, ...(key_file ? { key_file } : key ? { key } : {}), body, answer_start }));
}

export function setApiKey(provider: "openai" | "anthropic", key: string): void {
  if (process.platform !== "darwin") {
    throw new Error(
      "Keychain storage is only supported on macOS. Set the " +
        `${SIMPLE_ENV_FALLBACK[provider]} environment variable instead.`,
    );
  }
  if (!key || key.trim().length === 0) {
    throw new Error("Refusing to store an empty API key");
  }
  writeKeychain(provider, key.trim());
}

export function setAzureConfig(config: {
  endpoint: string;
  deployment: string;
  api_version: string;
  key: string;
}): void {
  if (process.platform !== "darwin") {
    throw new Error(
      "Keychain storage is only supported on macOS. Set the AZURE_OPENAI_* env vars instead.",
    );
  }
  const normalized = {
    endpoint: normalizeAzureOpenAiEndpoint(config.endpoint),
    deployment: config.deployment.trim(),
    api_version: config.api_version.trim(),
    key: config.key.trim(),
  };
  if (!normalized.deployment) throw new Error("Azure deployment name is required");
  if (!normalized.api_version) throw new Error("Azure api_version is required (e.g. 2024-10-21)");
  if (!normalized.key) throw new Error("Azure api key is required");
  writeKeychain("azure-openai", JSON.stringify(normalized));
}

export function deleteApiKey(provider: LlmProvider): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "security",
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", provider],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  } finally {
    forgetKeychainItem(provider);
  }
}

export function hasKeychainApiKey(provider: LlmProvider): boolean {
  if (process.platform !== "darwin") return false;
  return readKeychainItem(provider) != null;
}

/** Tests and long-lived processes: forget every remembered Keychain answer. */
export function clearKeychainReadCache(): void {
  keychainReadCache.clear();
}

type KeychainRead = { state: "value"; value: string | null } | { state: "unreadable" };

function readKeychainEntry(account: string): KeychainRead {
  if (process.platform !== "darwin") return { state: "value", value: null };
  const hit = keychainReadCache.get(account);
  if (hit && Date.now() - hit.at < KEYCHAIN_READ_CACHE_MS) return { state: "value", value: hit.value };
  try {
    const raw = execFileSync(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const value = raw.trim().length > 0 ? raw.trim() : null;
    keychainReadCache.set(account, { value, at: Date.now() });
    return { state: "value", value };
  } catch (err) {
    // `security` ends with 44 when there is no such item. After any other failure,
    // such as a locked Keychain, nobody knows what is in it.
    if ((err as { status?: unknown } | null)?.status !== 44) return { state: "unreadable" };
    keychainReadCache.set(account, { value: null, at: Date.now() });
    return { state: "value", value: null };
  }
}

/**
 * Whether there is such an item. This reads no secret, so a locked Keychain answers
 * too. Without a clear yes there is none: whoever never set one keeps his provider.
 */
function hasKeychainItem(account: string): boolean {
  try {
    execFileSync("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Reads one Keychain item. Misses are remembered too, for the same time. */
function readKeychainItem(account: string): string | null {
  const entry = readKeychainEntry(account);
  return entry.state === "value" ? entry.value : null;
}

function forgetKeychainItem(account: string): void {
  keychainReadCache.delete(account);
}

export function listCredentials(): StoredCredential[] {
  const results: StoredCredential[] = [];
  for (const provider of ["openai", "anthropic"] as const) {
    const fromChain = process.platform === "darwin" ? readSimpleKeychain(provider) : null;
    if (fromChain) {
      results.push({ provider, source: "keychain", preview: previewKey(fromChain) });
      continue;
    }
    const fromEnv = process.env[SIMPLE_ENV_FALLBACK[provider]];
    if (fromEnv && fromEnv.trim().length > 0) {
      results.push({ provider, source: "env", preview: previewKey(fromEnv) });
    }
  }
  const own = readOwnConfig();
  if (own) {
    results.push({
      provider: "own",
      source: ownSource(),
      preview: "[configured]",
      detail: `${own.url} · ${own.model}`,
    });
  }
  const azure = readAzureConfig();
  if (azure) {
    results.push({
      provider: "azure-openai",
      source: azureSource(),
      preview: previewKey(azure.key),
      detail: `${azure.endpoint} · ${azure.deployment} · api-version=${azure.api_version}`,
    });
  }
  return results;
}

function readSimpleKey(provider: "openai" | "anthropic"): string | null {
  if (process.platform === "darwin") {
    const fromChain = readSimpleKeychain(provider);
    if (fromChain) return fromChain;
  }
  const fromEnv = process.env[SIMPLE_ENV_FALLBACK[provider]];
  return fromEnv && fromEnv.trim().length > 0 ? fromEnv.trim() : null;
}

function readSimpleKeychain(provider: "openai" | "anthropic"): string | null {
  return readKeychainItem(provider);
}

function readAzureConfig(): AzureOpenAiConfig | null {
  if (process.platform === "darwin") {
    try {
      const trimmed = readKeychainItem("azure-openai");
      if (trimmed) {
        const parsed = JSON.parse(trimmed) as Omit<AzureOpenAiConfig, "provider">;
        if (parsed.endpoint && parsed.deployment && parsed.api_version && parsed.key) {
          return {
            provider: "azure-openai",
            ...parsed,
            endpoint: normalizeAzureOpenAiEndpoint(parsed.endpoint),
          };
        }
      }
    } catch {
      // fall through to env
    }
  }

  const endpoint = process.env.AZURE_OPENAI_ENDPOINT?.trim();
  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT?.trim();
  const api_version = process.env.AZURE_OPENAI_API_VERSION?.trim();
  const key = process.env.AZURE_OPENAI_API_KEY?.trim();
  if (endpoint && deployment && api_version && key) {
    try {
      return {
        provider: "azure-openai",
        endpoint: normalizeAzureOpenAiEndpoint(endpoint),
        deployment,
        api_version,
        key,
      };
    } catch {
      return null;
    }
  }
  return null;
}

interface OwnSettings {
  config: OwnLlmConfig | null;
  /** Why settings that are present cannot be used. Null when there are none, or when they are fine. */
  issue: string | null;
}

function checkOwnSettings(raw: unknown): OwnSettings {
  const broken = (issue: string): OwnSettings => ({ config: null, issue });
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (name: string): string => (typeof given[name] === "string" ? (given[name] as string).trim() : "");
  if (!text("url")) return broken("The own model URL is missing.");
  if (!text("model")) return broken("The own model name is missing.");
  let url: string;
  try {
    url = normalizeOwnLlmBaseUrl(text("url"));
  } catch (err) {
    return broken(err instanceof Error ? err.message : "The own model address cannot be used.");
  }
  const keyFile = text("key_file").replace(/^~(?=\/)/, homedir());
  let key = text("key");
  if (keyFile) {
    try {
      key = readFileSync(keyFile, "utf-8").trim();
    } catch {
      return broken(`The file with the key of the own model cannot be read: ${keyFile}`);
    }
  }
  const body = given.body === undefined ? undefined : parseOwnLlmBody(given.body);
  if (body === null) return broken('RECALL_OWN_LLM_BODY must be a JSON object without "messages", "model" or "stream".');
  return {
    config: {
      provider: "own",
      url,
      model: text("model"),
      key: key || null,
      ...(keyFile ? { key_file: keyFile } : {}),
      ...(body ? { body } : {}),
      ...(typeof given.answer_start === "string" ? { answer_start: decodeOwnAnswerStart(given.answer_start) } : {}),
    },
    issue: null,
  };
}

/** The Keychain entry wins; without one the RECALL_OWN_LLM_* variables count. */
function readOwnSettings(): OwnSettings {
  const stored = readKeychainEntry("own");
  if (stored.state === "unreadable" && hasKeychainItem("own")) {
    return { config: null, issue: "The own model settings in the Keychain cannot be read. The Keychain may be locked; unlock it and try again." };
  }
  if (stored.state === "value" && stored.value != null) {
    try {
      return checkOwnSettings(JSON.parse(stored.value));
    } catch {
      return { config: null, issue: "The stored own model settings are not valid JSON." };
    }
  }
  const given = Object.fromEntries(
    Object.entries({
      url: process.env.RECALL_OWN_LLM_URL,
      model: process.env.RECALL_OWN_LLM_MODEL,
      key: process.env.RECALL_OWN_LLM_KEY,
      key_file: process.env.RECALL_OWN_LLM_KEY_FILE,
      body: process.env.RECALL_OWN_LLM_BODY,
      answer_start: process.env.RECALL_OWN_LLM_ANSWER_START,
    }).filter(([, value]) => value !== undefined),
  );
  return Object.keys(given).length === 0 ? { config: null, issue: null } : checkOwnSettings(given);
}

export function ownConfigIssue(): string | null {
  return readOwnSettings().issue;
}

function readOwnConfig(): OwnLlmConfig | null {
  return readOwnSettings().config;
}

function ownSource(): "keychain" | "env" {
  return readKeychainItem("own") != null ? "keychain" : "env";
}

function azureSource(): "keychain" | "env" {
  return readKeychainItem("azure-openai") != null ? "keychain" : "env";
}

function writeKeychain(provider: LlmProvider, value: string): void {
  // -U updates in place when an entry already exists.
  try {
    execFileSync(
      "security",
      [
        "add-generic-password",
        "-U",
        "-s", KEYCHAIN_SERVICE,
        "-a", provider,
        "-w", value,
        "-T", "",
      ],
      { stdio: "ignore" },
    );
  } catch {
    throw new Error(`Unable to store ${provider} credential in macOS Keychain`);
  } finally {
    forgetKeychainItem(provider);
  }
}

function previewKey(_key: string): string {
  return "[configured]";
}
