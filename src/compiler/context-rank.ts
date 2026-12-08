import type { MemoryItem } from "../types.js";

// --- Path matching ---

export function pathMatches(mem: MemoryItem, targetPath: string): boolean {
  // Repo, team, and global memories always match
  if (mem.scope === "repo" || mem.scope === "team" || mem.scope === "global") return true;
  if (!mem.path_scope) return true;

  // Simple glob-like matching
  const pattern = mem.path_scope;
  if (pattern.endsWith("**")) {
    const prefix = pattern.slice(0, -2);
    return targetPath.startsWith(prefix);
  }
  if (pattern.includes("*")) {
    const regex = new RegExp(
      "^" + pattern.replace(/\*/g, "[^/]*").replace(/\*\*/g, ".*") + "$",
    );
    return regex.test(targetPath);
  }
  return targetPath.startsWith(pattern);
}

export function scopeScore(mem: MemoryItem, targetPath?: string): number {
  if (!targetPath) {
    if (mem.scope === "repo" || mem.scope === "team") return 0.9;
    if (mem.scope === "global") return 0.8;
    return 0.7;
  }
  if (mem.scope === "global") return 0.8;
  if (mem.scope === "path" && mem.path_scope) return 1;
  if (mem.scope === "repo" || mem.scope === "team") return 0.75;
  return pathMatches(mem, targetPath) ? 0.6 : 0;
}

export function freshnessScore(mem: MemoryItem): number {
  const basis = mem.last_validated_at ?? mem.last_injected_at ?? mem.updated_at;
  const ageMs = Date.now() - new Date(basis).getTime();
  const ageDays = ageMs / 86_400_000;
  return Math.max(0, 1 - (ageDays / 180));
}

// --- Type priority (lower = higher priority) ---

export function typePriority(type: MemoryItem["type"]): number {
  switch (type) {
    case "rule":
      return 0;
    case "command":
      return 1;
    case "gotcha":
      return 2;
    case "review_pattern":
      return 3;
    case "decision":
      return 4;
    default:
      return 5;
  }
}

export function typeScore(type: MemoryItem["type"]): number {
  switch (type) {
    case "rule":
      return 1.0;
    case "command":
      return 0.95;
    case "decision":
      return 0.9;
    case "gotcha":
      return 0.8;
    case "review_pattern":
      return 0.75;
    default:
      return 0.5;
  }
}

// A memory with scope='global' and a non-null repo (its origin) is returned by
// both `queryMemories({ repo })` and `queryMemories({ scope: "global" })`.
// Dedupe by id so it's rendered once per compile pass.
export function dedupeById(memories: MemoryItem[]): MemoryItem[] {
  const seen = new Set<string>();
  const out: MemoryItem[] = [];
  for (const m of memories) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

export function filterSessionScoped(
  memories: MemoryItem[],
  sessionId: string | undefined,
): MemoryItem[] {
  return memories.filter((memory) => {
    if (memory.scope !== "session") return true;
    if (!sessionId) return false;
    return memory.evidence.some((entry) => (
      entry.type === "session_correction" && entry.session === sessionId
    ));
  });
}
