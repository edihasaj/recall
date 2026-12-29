import { isAutomatedCodexSource, readCodexThread } from "../cli/codex-thread-origin.js";

/** Who writes the prompts of a session. Null when nobody knows. */
export type PromptWriter = "person" | "program" | null;

/** Claude Code tells its hooks how it was started: by one of these a person types to it. T3 Code marks what others send. */
const CLAUDE_OF_A_PERSON = new Set(["cli", "claude-vscode", "claude-jetbrains", "claude-desktop", "claude-desktop-3p", "t3-code"]);
/** `claude -p`, its MCP server and its GitHub action. The SDKs ("sdk-ts", "sdk-py") stand behind scripts and behind apps. */
const CLAUDE_OF_A_PROGRAM = new Set(["sdk-cli", "mcp", "claude-code-github-action"]);

/** Nobody can come back to a session that is not saved, so no person types there. `claude -p` in an agent's shell inherits the name of the app. */
export function claudePromptWriter(env: NodeJS.ProcessEnv): PromptWriter {
  const start = env.CLAUDE_CODE_ENTRYPOINT ?? "";
  if (env.CLAUDE_CODE_STARTER_SAVES_NOTHING === "1" || CLAUDE_OF_A_PROGRAM.has(start)) return "program";
  return CLAUDE_OF_A_PERSON.has(start) ? "person" : null;
}

/** The apps that show a Codex thread to a person. Any other program can call itself "vscode" too. */
const CODEX_APPS = new Set(["codex_vscode", "Codex Desktop", "T3 Code"]);

/** Codex gives no transcript for a thread that is not saved: `codex exec --ephemeral`, or what the app asks by itself. */
export function codexPromptWriter(transcriptPath: unknown): PromptWriter {
  if (transcriptPath === null) return "program";
  const thread = readCodexThread(transcriptPath);
  if (isAutomatedCodexSource(thread.source)) return "program";
  return thread.source === "cli" || (thread.source === "vscode" && CODEX_APPS.has(thread.originator ?? "")) ? "person" : null;
}

/** What the prompt hook hears about it. */
export function writtenBy(writer: PromptWriter): { automated?: true; typed?: true } {
  return writer === "program" ? { automated: true } : writer === "person" ? { typed: true } : {};
}
