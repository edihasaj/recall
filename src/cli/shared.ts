import { initDb } from "../db/client.js";
import { getMemory, listMemories } from "../models/memory.js";

export async function readStdinText(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return text.length > 0 ? text : null;
}

export function formatSetupStep(step: { enabled: boolean; ok: boolean; message: string }) {
  if (!step.enabled) return `skipped (${step.message})`;
  return step.ok ? `ok (${step.message})` : `error (${step.message})`;
}

const AGENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "github-copilot": "GitHub Copilot",
  opencode: "opencode",
  cursor: "Cursor",
  windsurf: "Windsurf",
  "gemini-cli": "Gemini CLI",
  qwen: "Qwen",
};

export function formatAgentName(agent: string) {
  return AGENT_LABELS[agent] ?? agent;
}

export function findByPrefix(db: ReturnType<typeof initDb>, prefix: string) {
  // Try exact match first
  const exact = getMemory(db, prefix);
  if (exact) return exact;

  // Try prefix match
  const all = listMemories(db);
  const matches = all.filter((m) => m.id.startsWith(prefix));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.error(`Ambiguous prefix "${prefix}". Matches:`);
    for (const m of matches) console.error(`  ${m.id}`);
    process.exit(1);
  }
  return undefined;
}
