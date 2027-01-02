export const DAEMON_PROVIDER_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_API_KEY",
  "RECALL_OWN_LLM_URL",
  "RECALL_OWN_LLM_MODEL",
  "RECALL_OWN_LLM_KEY",
  "RECALL_OWN_LLM_KEY_FILE",
  "RECALL_OWN_LLM_BODY",
  "RECALL_OWN_LLM_ANSWER_START",
  "RECALL_DISPATCHER_KINDS",
  "RECALL_CHECK_COMMAND",
  "RECALL_CHECK_TIMEOUT_MS",
] as const;

export type DaemonProviderEnvironment = Partial<
  Record<(typeof DAEMON_PROVIDER_ENV_KEYS)[number], string>
>;

export function resolveDaemonProviderEnvironment(
  current: Record<string, string | undefined>,
  installed: DaemonProviderEnvironment = {},
): DaemonProviderEnvironment {
  const resolved: DaemonProviderEnvironment = {};
  for (const key of DAEMON_PROVIDER_ENV_KEYS) {
    const value = current[key] ?? installed[key];
    if (value && value.trim().length > 0) {
      resolved[key] = value;
    }
  }
  return resolved;
}

export function readDaemonProviderEnvironment(
  environment: Record<string, unknown>,
): DaemonProviderEnvironment {
  const installed: DaemonProviderEnvironment = {};
  for (const key of DAEMON_PROVIDER_ENV_KEYS) {
    const value = environment[key];
    if (typeof value === "string" && value.trim().length > 0) {
      installed[key] = value;
    }
  }
  return installed;
}

// Non-secret settings the daemon needs in addition to provider credentials.
export const DAEMON_PASSTHROUGH_ENV_KEYS = ["RECALL_SESSION_LIST", "RECALL_SESSION_LIST_COMPACT"] as const;

export type DaemonPassthroughEnvironment = Partial<
  Record<(typeof DAEMON_PASSTHROUGH_ENV_KEYS)[number], string>
>;

export function resolveDaemonPassthroughEnvironment(
  current: Record<string, string | undefined>,
  installed: DaemonPassthroughEnvironment = {},
): DaemonPassthroughEnvironment {
  const resolved: DaemonPassthroughEnvironment = {};
  for (const key of DAEMON_PASSTHROUGH_ENV_KEYS) {
    const value = current[key] ?? installed[key];
    if (value && value.trim().length > 0) {
      resolved[key] = value;
    }
  }
  return resolved;
}

export function readDaemonPassthroughEnvironment(
  environment: Record<string, unknown>,
): DaemonPassthroughEnvironment {
  const installed: DaemonPassthroughEnvironment = {};
  for (const key of DAEMON_PASSTHROUGH_ENV_KEYS) {
    const value = environment[key];
    if (typeof value === "string" && value.trim().length > 0) {
      installed[key] = value;
    }
  }
  return installed;
}
