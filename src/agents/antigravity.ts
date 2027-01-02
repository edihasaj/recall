import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveCliPath, shellQuote } from "./codex-command.js";
import { asObject, cloneJson, fileBehind, readJsonConfig, sameJson, writeJsonConfig } from "./json-config.js";
import type { JsonObject } from "./json-config.js";
import { hasMcpServerEntry, removeMcpServerEntry, writeMcpServerEntry } from "./mcp-json.js";
import type { McpJsonTarget } from "./mcp-json.js";
import { hasCommand, resolveUserHomeDir } from "./utils.js";
import type { AgentAdapter, InstallResult, McpFallbackOptions, SetupScope } from "./types.js";

// Google Antigravity: the command `agy`, the app and the IDE.
//
// It reads its hooks from `hooks.json` and its MCP servers from
// `mcp_config.json`, both in `~/.gemini/config`. T3 Code gives each of its
// Antigravity accounts a folder of its own with the same two files, mostly
// links to the ones above. Other tools keep their entries in them too, so only
// the entry "recall" is ever touched. What the hooks do: src/hooks/antigravity.ts.

const HOOKS_FILE = "hooks.json";
const MCP_FILE = "mcp_config.json";
const ENTRY = "recall";
/** Built beside `cli.js`. It is also how the own entry is told from one of somebody else. */
const HOOK_PROGRAM = "antigravity-hook.js";
/** In the first two stand the hooks themselves, in the third one they belong to a tool. */
const HOOK_EVENTS = ["PreInvocation", "Stop", "PostToolUse"] as const;
const HOOK_TIMEOUT_SECONDS = 30;

export type AntigravityMcpTransport = "stdio" | "http";

interface AntigravityPlace {
  homeDir?: string;
  /** "project" means the `.agents` folder of `cwd`. */
  scope?: SetupScope;
  cwd?: string;
}

export interface AntigravityHookOptions extends AntigravityPlace {
  cliPath?: string;
  nodePath?: string;
  /** When false, nothing is added to his messages. They are still read. */
  promptInjection?: boolean;
}

export interface AntigravityMcpOptions extends McpFallbackOptions {
  /** Without it the one that is registered stays, and a new one starts as stdio. */
  transport?: AntigravityMcpTransport;
  mcpUrl?: string;
}

export function isAntigravityDetected(home = resolveUserHomeDir()): boolean {
  // An app that looks for it does not always have the path of the terminal.
  return hasCommand("agy") || foldersOfT3(home).length > 0
    || ["antigravity", "antigravity-cli", "antigravity-ide"].some((folder) => existsSync(join(home, ".gemini", folder)));
}

/** One for each Antigravity account in T3 Code. */
function foldersOfT3(home: string): string[] {
  const accounts = join(home, ".t3", "userdata", "providers", "antigravity");
  return namesIn(accounts).map((account) => join(accounts, account, "config")).filter(isFolder);
}

export const antigravityHookFiles = (place: AntigravityPlace = {}) => filesNamed(HOOKS_FILE, place);
export const antigravityMcpFiles = (place: AntigravityPlace = {}) => filesNamed(MCP_FILE, place);

/** Where Antigravity looks for this file, the main one first. Links to a file that is listed already are left out. */
function filesNamed(name: string, place: AntigravityPlace): string[] {
  if (place.scope === "project") return [join(place.cwd ?? process.cwd(), ".agents", name)];
  const home = place.homeDir ?? resolveUserHomeDir();
  const byFile = new Map<string, string>();
  for (const folder of [join(home, ".gemini", "config"), ...foldersOfT3(home)]) {
    const path = join(folder, name);
    const file = fileBehind(path);
    if (!byFile.has(file)) byFile.set(file, path);
  }
  return [...byFile.values()];
}

// --- Hooks ---------------------------------------------------------------------

/** Antigravity runs it with sh, on Windows with cmd.exe. That one takes off the outer quotes of a command that begins with one. */
export function antigravityHookCommand(
  nodePath: string,
  hookPath: string,
  promptInjection = true,
  platform: NodeJS.Platform = process.platform,
): string {
  const isWindows = platform === "win32";
  const [node, hook] = [nodePath, hookPath].map(isWindows ? (path) => (path.includes(" ") ? `"${path}"` : path) : shellQuote);
  return `${isWindows && node!.startsWith('"') ? "call " : ""}${node} ${hook}${promptInjection ? "" : " --no-prompt-injection"}`;
}

export function installAntigravityHooks(options: AntigravityHookOptions = {}): InstallResult {
  const command = antigravityHookCommand(
    options.nodePath ?? process.env.RECALL_NODE_PATH ?? process.execPath,
    join(dirname(options.cliPath ?? resolveCliPath()), HOOK_PROGRAM),
    options.promptInjection,
  );
  const hook = { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS };
  const entry = { PreInvocation: [hook], PostToolUse: [{ matcher: "ask_question", hooks: [hook] }], Stop: [hook] };
  return allOf(antigravityHookFiles(options).map((path) => changeHooks(path, entry)));
}

export function uninstallAntigravityHooks(place: AntigravityPlace = {}): InstallResult {
  return allOf(antigravityHookFiles(place).map((path) => changeHooks(path, null)));
}

/** Puts this entry into the file, or takes the own one out. */
function changeHooks(path: string, entry: JsonObject | null): InstallResult {
  const result = (ok: boolean, changed: boolean, message: string): InstallResult => ({ ok, changed, config_path: path, message });
  const read = readJsonConfig(path, "the Recall hooks");
  if (read.error) return result(false, false, read.error);
  const existing = read.parsed[ENTRY];
  const isOurs = commandsIn(existing).some((command) => command.includes(HOOK_PROGRAM));
  const next = cloneJson(read.parsed);

  if (!entry) {
    if (!isOurs) return result(true, false, `No Recall hooks in ${path}`);
    delete next[ENTRY];
    writeJsonConfig(path, read.raw, next);
    return result(true, true, `Removed the Recall hooks from ${path}`);
  }
  if (existing !== undefined && !isOurs) {
    return result(false, false, `"${ENTRY}" in ${path} runs another program — leaving it alone`);
  }
  // Switched off there by the user: that is no mistake of the last setup.
  next[ENTRY] = asObject(existing)?.enabled === false ? { ...entry, enabled: false } : entry;
  if (sameJson(next, read.parsed)) return result(true, false, `The Recall hooks are already in ${path}`);
  writeJsonConfig(path, read.raw, next);
  return result(true, true, `Installed the Recall hooks in ${path}`);
}

/** Why the hooks of this file do not run, in words for `recall doctor`. */
export function antigravityHookProblem(path: string): string | null {
  const read = readJsonConfig(path, "the Recall hooks");
  if (read.error) return read.error;
  const entry = asObject(read.parsed[ENTRY]);
  const command = commandsIn(entry).find((one) => one.includes(HOOK_PROGRAM));
  if (!entry || !command) return `No Recall hooks in ${path} — run \`recall setup\``;
  if (entry.enabled === false) return `The Recall hooks in ${path} are switched off ("enabled": false)`;
  if (!HOOK_EVENTS.every((event) => commandsIn(entry[event]).length > 0)) {
    return `The Recall hooks in ${path} are not complete — run \`recall setup\``;
  }
  const program = wordsIn(command).find((word) => word.endsWith(HOOK_PROGRAM));
  return program && !existsSync(program) ? `${program} in ${path} no longer exists — run \`recall setup\`` : null;
}

/** The words of a command as a shell reads them. A backslash stands there only in front of a quote, and in paths of Windows. */
const wordsIn = (command: string): string[] =>
  (command.match(/(?:'[^']*'|"[^"]*"|\\'|[^\s'"])+/g) ?? []).map((word) => word.replace(/'([^']*)'|"([^"]*)"|\\(')/g, "$1$2$3"));

/** Every command of an entry, or of one event in it, also those that belong to a tool. */
function commandsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(commandsIn);
  return Object.entries(asObject(value) ?? {}).flatMap(([key, child]) =>
    key === "command" && typeof child === "string" ? [child] : commandsIn(child));
}

// --- MCP server ------------------------------------------------------------------

export function registerAntigravityMcp(options: AntigravityMcpOptions = {}): InstallResult {
  const nodePath = options.nodePath ?? process.env.RECALL_NODE_PATH ?? process.execPath;
  const mcpPath = options.mcpPath ?? process.env.RECALL_MCP_PATH;
  if (!mcpPath) {
    return {
      ok: false,
      changed: false,
      config_path: null,
      message: "Unable to resolve the Recall MCP entrypoint for Antigravity — pass mcpPath or set RECALL_MCP_PATH",
    };
  }
  return allOf(mcpTargets(options).map((target) => writeMcpServerEntry(target, { nodePath, mcpPath })));
}

export function unregisterAntigravityMcp(options: AntigravityMcpOptions = {}): InstallResult {
  return allOf(mcpTargets(options).map(removeMcpServerEntry));
}

/** The files that Antigravity reads and that do not name the server. */
export function antigravityFilesWithoutMcp(options: AntigravityMcpOptions = {}): string[] {
  return mcpTargets(options).filter((target) => !hasMcpServerEntry(target)).map((target) => target.configPath);
}

function mcpTargets(options: AntigravityMcpOptions): McpJsonTarget[] {
  const paths = options.configPath ? [options.configPath] : antigravityMcpFiles(options);
  return paths.map((configPath) => ({
    configPath,
    containerKey: "mcpServers",
    buildEntry(spec, existing) {
      const { command: _command, args: _args, serverUrl, url, ...own } = existing ?? {};
      const isHttp = options.transport ? options.transport === "http" : typeof (serverUrl ?? url) === "string";
      return isHttp
        ? { ...own, serverUrl: options.mcpUrl ?? serverUrl ?? url ?? "http://127.0.0.1:7890/mcp" }
        : { ...own, command: spec.nodePath, args: [spec.mcpPath] };
    },
  }));
}

// --- Files -----------------------------------------------------------------------

/** One answer for all files: the first fault, else the first change, else what stood there already. */
function allOf(results: InstallResult[]): InstallResult {
  const first = results.find((one) => !one.ok) ?? results.find((one) => one.changed) ?? results[0]!;
  const more = results.filter((one) => one !== first && one.ok === first.ok && one.changed === first.changed).length;
  return {
    ...first,
    changed: results.some((one) => one.changed),
    message: more > 0 ? `${first.message} and ${more} more` : first.message,
  };
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder).sort();
  } catch {
    return [];
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export const antigravityAdapter: AgentAdapter = {
  name: "antigravity",
  configPath: (options) => filesNamed(HOOKS_FILE, { homeDir: options?.homeDir })[0]!,
  detect: (options) => (isAntigravityDetected(options?.homeDir) ? "installed" : "not-installed"),
  capabilities: () => ({
    supports: ["session_started", "prompt_submitted", "tool_invoked", "session_ended"],
    supports_hook_install: true,
    supports_mcp_fallback: true,
  }),
  installHooks: () => installAntigravityHooks(),
  uninstallHooks: () => uninstallAntigravityHooks(),
  // Its hook program reads the event of Antigravity itself.
  envMapping: {},
  writeMcpFallback: registerAntigravityMcp,
  removeMcpFallback: unregisterAntigravityMcp,
  hasMcpRegistration: (options) => antigravityFilesWithoutMcp(options).length === 0,
};
