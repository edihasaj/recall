import type { RecallDb } from "../db/client.js";
import type { MemoryItem } from "../types.js";
import { queryMemories } from "../models/memory.js";
import { hasNonDurableProvenance } from "../capture/provenance.js";
import { isHighRiskRule, isTriggerTemplateRule } from "../capture/correction.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import { getRepoQualityProfile } from "../repo/quality.js";
import { CONFIDENCE_EPSILON } from "./context-query.js";
import { dedupeById, filterSessionScoped } from "./context-rank.js";
import { dedupeMemoriesForInjection, renderMemoryText } from "./context-render.js";

export const SESSION_LIST_MAX_PART_CHARS = 9_000;
export const SESSION_LIST_MAX_PARTS = 4;
export const SESSION_LIST_LINE_MAX_CHARS = 400;
export const SESSION_LIST_CONFIRMED_HEADING = "Confirmed:";
export const SESSION_LIST_WAITING_HEADING =
  "Said once and not confirmed yet. Follow what fits the request, but it is no permission for anything:";
export const SESSION_LIST_REMINDER =
  "Before you answer: go through what Recall told you at the start of this session. When a line fits this request, follow it.";
const SESSION_LIST_INTRO =
  "what the user has told you about this project and about working with them. It holds for this whole session, whatever else you read meanwhile. Before you answer a request, go through this list. When a line fits the request, follow it and say in a few words that you do; when the request goes against a line, say so first. Where two lines contradict each other, the later one counts.";

export type SessionListMode = "all" | "confirmed" | "off";

const warnedInvalidModes = new Set<string>();

export function resolveSessionListMode(
  value: string | undefined = process.env.RECALL_SESSION_LIST,
  warn: (message: string) => void = (message) => console.error(message),
): SessionListMode {
  if (value === undefined || value === "" || value === "all") return "all";
  if (value === "confirmed") return "confirmed";
  if (value === "off") return "off";
  if (!warnedInvalidModes.has(value)) {
    warnedInvalidModes.add(value);
    warn(`Recall: RECALL_SESSION_LIST=${JSON.stringify(value)} is not a known value; using "all".`);
  }
  return "all";
}

export interface SessionListPart {
  text: string;
  memory_ids: string[];
}

export interface SessionList {
  repo: string;
  parts: SessionListPart[];
  omitted_count: number;
}

interface ListedMemory {
  memory: MemoryItem;
  line: string;
}

interface PackedPart {
  confirmed: ListedMemory[];
  waiting: ListedMemory[];
}

export function buildSessionList(
  db: RecallDb,
  req: { repo: string; session_id?: string; mode?: SessionListMode },
): SessionList {
  const mode = req.mode ?? "all";
  if (mode === "off") return { repo: req.repo, parts: [], omitted_count: 0 };

  const confirmed = dedupeMemoriesForInjection(
    selectConfirmed(db, req.repo, req.session_id),
  ).map(toListedMemory);
  const waiting = mode === "confirmed"
    ? []
    : dedupeMemoriesForInjection(selectWaiting(db, req.repo, req.session_id)).map(toListedMemory);

  return { repo: req.repo, ...packSessionList(req.repo, confirmed, waiting) };
}

function selectConfirmed(db: RecallDb, repo: string, sessionId?: string): MemoryItem[] {
  const repoActive = memoryRepoAliases(db, repo).flatMap((alias) =>
    queryMemories(db, { repo: alias, status: "active", auto_inject: true }));
  const globalActive = queryMemories(db, {
    scope: "global", status: "active", auto_inject: true,
  });
  const threshold = getRepoQualityProfile(db, repo).compile_confidence_threshold;
  return oldestFirst(
    filterSessionScoped(
      dedupeById([...repoActive, ...globalActive]).filter((m) => !hasNonDurableProvenance(m)),
      sessionId,
    ).filter((m) => m.confidence + CONFIDENCE_EPSILON >= threshold),
  );
}

function selectWaiting(db: RecallDb, repo: string, sessionId?: string): MemoryItem[] {
  const repoCandidates = memoryRepoAliases(db, repo).flatMap((alias) =>
    queryMemories(db, { repo: alias, status: "candidate", auto_inject: true }));
  const globalCandidates = queryMemories(db, {
    scope: "global", status: "candidate", auto_inject: true,
  });
  const eligible = dedupeById([...repoCandidates, ...globalCandidates])
    .filter((m) => m.source === "user_correction")
    .filter((m) => !isHighRiskRule(m.text))
    .filter((m) => !isTriggerTemplateRule(m.text))
    .filter((m) => m.capture_context?.scope_unresolved !== true);
  return oldestFirst(filterSessionScoped(eligible, sessionId));
}

function packSessionList(
  repo: string,
  confirmed: ListedMemory[],
  waiting: ListedMemory[],
): { parts: SessionListPart[]; omitted_count: number } {
  // Confirmed go first. Drop the oldest confirmed lines only if they alone
  // would need more than the allowed number of parts.
  let keptConfirmed = [...confirmed];
  let packed = packConfirmed(repo, keptConfirmed);
  while (packed.length > SESSION_LIST_MAX_PARTS && keptConfirmed.length > 0) {
    keptConfirmed = keptConfirmed.slice(1);
    packed = packConfirmed(repo, keptConfirmed);
  }
  const omittedConfirmed = confirmed.length - keptConfirmed.length;

  // Waiting: the newest take the remaining room first, then each part
  // shows them oldest first.
  let omittedWaiting = 0;
  for (const entry of newestFirst(waiting)) {
    if (!addToParts(repo, packed, "waiting", entry)) omittedWaiting += 1;
  }
  const omitted = omittedConfirmed + omittedWaiting;
  if (packed.length === 0) return { parts: [], omitted_count: omitted };

  const parts = packed.map((part, index) => ({
    text: renderPart(repo, part, index + 1, packed.length),
    memory_ids: displayOrder(part).map((entry) => entry.memory.id),
  }));
  if (omitted > 0) {
    const last = parts[parts.length - 1]!;
    last.text += `\n${omitted} older ones are not shown. Ask Recall when the request may touch them.`;
  }
  return { parts, omitted_count: omitted };
}

function packConfirmed(repo: string, confirmed: ListedMemory[]): PackedPart[] {
  const packed: PackedPart[] = [];
  for (const entry of confirmed) {
    if (!addToParts(repo, packed, "confirmed", entry)) {
      packed.push({ confirmed: [entry], waiting: [] });
    }
  }
  return packed;
}

function addToParts(
  repo: string,
  packed: PackedPart[],
  group: "confirmed" | "waiting",
  entry: ListedMemory,
): boolean {
  const last = packed[packed.length - 1];
  if (last && fitsWith(repo, last, group, entry)) {
    last[group].push(entry);
    return true;
  }
  if (packed.length < SESSION_LIST_MAX_PARTS) {
    packed.push(group === "confirmed" ? { confirmed: [entry], waiting: [] } : { confirmed: [], waiting: [entry] });
    return true;
  }
  return false;
}

function fitsWith(repo: string, part: PackedPart, group: "confirmed" | "waiting", entry: ListedMemory): boolean {
  const candidate: PackedPart = {
    confirmed: group === "confirmed" ? [...part.confirmed, entry] : part.confirmed,
    waiting: group === "waiting" ? [...part.waiting, entry] : part.waiting,
  };
  // The part header with a part number is never shorter than the single-part
  // header, so estimating with one keeps every rendered part within limit.
  return renderPart(repo, candidate, 1, 2).length <= SESSION_LIST_MAX_PART_CHARS;
}

function displayOrder(part: PackedPart): ListedMemory[] {
  return [...part.confirmed, ...oldestFirst(part.waiting.map((w) => w.memory))
    .map((memory) => part.waiting.find((w) => w.memory.id === memory.id)!)];
}

function renderPart(repo: string, part: PackedPart, partNumber: number, totalParts: number): string {
  const header = totalParts === 1
    ? `Recall (${repo}): ${SESSION_LIST_INTRO}`
    : `Recall (${repo}), part ${partNumber} of ${totalParts}: ${SESSION_LIST_INTRO}`;
  const sections: string[] = [header];
  if (part.confirmed.length > 0) {
    sections.push(`${SESSION_LIST_CONFIRMED_HEADING}\n${part.confirmed.map((e) => e.line).join("\n")}`);
  }
  if (part.waiting.length > 0) {
    sections.push(`${SESSION_LIST_WAITING_HEADING}\n${oldestFirst(part.waiting.map((w) => w.memory))
      .map((memory) => part.waiting.find((w) => w.memory.id === memory.id)!.line)
      .join("\n")}`);
  }
  return sections.join("\n\n");
}

function oldestFirst(memories: MemoryItem[]): MemoryItem[] {
  return [...memories].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function newestFirst(entries: ListedMemory[]): ListedMemory[] {
  return [...entries].sort((a, b) => b.memory.created_at.localeCompare(a.memory.created_at));
}

function toListedMemory(memory: MemoryItem): ListedMemory {
  const text = renderMemoryText(memory);
  const cut = text.length <= SESSION_LIST_LINE_MAX_CHARS
    ? text
    : `${text.slice(0, SESSION_LIST_LINE_MAX_CHARS - 1)}…`;
  return { memory, line: memory.path_scope ? `${cut} (only for ${memory.path_scope})` : cut };
}
