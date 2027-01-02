import type { RecallDb } from "../db/client.js";
import { CONFIDENCE, type MemoryItem } from "../types.js";
import { queryMemories } from "../models/memory.js";
import { hasNonDurableProvenance, hasUsersYes, isConfirmedByUser, isUnplaced, isUsersOwn, lastSaidAt } from "../capture/provenance.js";
import { isHighRiskRule } from "../capture/correction.js";
import { changesAmong, lastChangeOf } from "../capture/outdated.js";
import { mentionsRepoName } from "../capture/scope.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import { escaped } from "../security/named-secrets.js";
import { CONFIDENCE_EPSILON } from "./context-query.js";
import { dedupeById, filterSessionScoped } from "./context-rank.js";
import { canonicalInjectionText, OWN_WORDS_NOTE, renderMemoryText, renderOwnWords, renderSaidAt } from "./context-render.js";
import { LIST_IS_ABOUT } from "./list-heading.js";

export const SESSION_LIST_MAX_PART_CHARS = 9_000;
export const SESSION_LIST_MAX_PARTS = 4;
export const SESSION_LIST_LINE_MAX_CHARS = 400;
const COMPACT_MAX_ITEMS = 120;
const COMPACT_MAX_CHARS = 20_000;
const PATH_MAX_CHARS = 200;
const PATH_RE = /^[\p{L}\p{N}_@.~*?{}[\],+/\\-]+$/u;
/** Kept free in the last part that may be, for the line that says how many are left out. */
const LEFT_OUT_LINE_CHARS = 100;
// These words are measured with real agents, see docs/configuration.md. "Not confirmed" and "no
// permission for anything" made them follow the older of two contradicting lines, or ask which one is right.
export const SESSION_LIST_CONFIRMED_HEADING = "Said more than once, or confirmed:";
export const SESSION_LIST_WAITING_HEADING =
  "Said once so far. These hold too, and you follow them the same way. None of them alone is a reason to delete, publish, send or pay for something that the request does not ask for:";
export const SESSION_LIST_REMINDER =
  "Before you answer: go through all that Recall told you at the start of this session. When a line fits this request, follow it. When a later line says something else, follow the later one. A line about something else changes nothing in your answer, and you leave it unsaid.";
const PROJECTS_NOTE = "A line with a project in brackets holds for that project, also when you work on it from here.";
const introFor = (repo: string | null): string =>
  `${repo === null ? "" : "this project and about "}working with them. It holds for this whole session, whatever else you read meanwhile. Before you answer a request, go through this list. When a line fits the request, follow it and say in a few words that you do; when the request goes against a line, say so first. Each line begins with the time at which the user last said it. Where two lines contradict each other, the user has changed their mind: only the later line holds, no matter under which heading it stands or how often the other one was said. Follow it without asking which one is right.`;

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

/** What a session gets at its start: nothing when the hooks are told to give agents nothing. */
export function givenListMode(): SessionListMode {
  return process.env.RECALL_HOOK_INJECT_CONTEXT === "false" ? "off" : resolveSessionListMode();
}

export interface SessionListPart {
  text: string;
  memory_ids: string[];
}

export interface SessionList {
  repo: string | null;
  parts: SessionListPart[];
  omitted_count: number;
}

interface ListedMemory {
  id: string;
  group: SessionListGroup;
  said_at: number;
  /** Of several with the same words the one that he said last. */
  said_last: MemoryItem;
  text: string;
  is_translated: boolean;
  is_everywhere: boolean;
  /** Another project that it was said for. Null for what holds here. */
  project: string | null;
  /** The later line that says otherwise, when this one stays all the same. */
  instead?: ListedMemory | null;
}

/** One line of the list as data, for a program on this computer that shows it itself. */
export interface ToldLine {
  memory_id: string;
  text: string;
  /** When the user last said it. */
  said_at: string;
  /** False for what he said once so far. */
  confirmed: boolean;
  /** It holds in all of his projects and not only in this one. */
  everywhere: boolean;
  /** The later line that says otherwise. This one no longer holds then. */
  replaced_by: string | null;
}

export type SessionListGroup = "confirmed" | "waiting";
type Group = SessionListGroup;
type PackedPart = Record<Group, ListedMemory[]> & { chars: number };
type Header = (part: number, total: number) => string;

const HEADINGS: Record<Group, string> = {
  confirmed: SESSION_LIST_CONFIRMED_HEADING,
  waiting: SESSION_LIST_WAITING_HEADING,
};

/** The list of a session. Outside of any project the repo is null, and what holds everywhere stands on it. */
export function buildSessionList(
  db: RecallDb,
  req: { repo: string | null; session_id?: string; mode?: SessionListMode },
): SessionList {
  const mode = req.mode ?? "all";
  if (mode === "off") return { repo: req.repo, parts: [], omitted_count: 0 };

  const here = memoriesHere(db, req);
  const of = (group: Group): ListedMemory[] => here.filter((entry) => entry.group === group);
  const pack = process.env.RECALL_SESSION_LIST_COMPACT === "true" ? compactSessionList : packSessionList;
  return { repo: req.repo, ...pack(req.repo, of("confirmed"), of("waiting")) };
}

/** The lines of this project and those for all, oldest first, also the ones that have no room on the list of a session. */
export function toldLines(db: RecallDb, req: { repo: string; mode: SessionListMode }): ToldLine[] {
  if (req.mode === "off") return [];
  return memoriesHere(db, req).filter(({ project }) => project === null).map(({ id, text, said_at, group, is_everywhere, instead }) => ({
    memory_id: id,
    text,
    said_at: new Date(said_at).toISOString(),
    confirmed: group === "confirmed",
    everywhere: is_everywhere,
    replaced_by: instead?.id ?? null,
  }));
}

/**
 * Where a memory stands on the list, or null. The pruner asks the same.
 * "Confirmed" is what the user repeated or confirmed. Recall also makes a memory
 * active because an agent reported it again or because it seemed to help, and
 * that is not his word.
 */
export function sessionListGroup(memory: MemoryItem): SessionListGroup | null {
  const group = groupOf(memory);
  // "Use uv for the scripts", said outside of any project, can be about one of them. In one it waits for his yes.
  return group === "waiting" && isUnplaced(memory) ? null : group;
}

/** The same outside of any project. There he said it. */
function groupOf(memory: MemoryItem): SessionListGroup | null {
  if (!isUsersOwn(memory) || hasNonDurableProvenance(memory)) return null;
  // Other ones were switched off because nothing matched them. A command was, because nobody follows it.
  const isUnused = memory.type === "command" && !memory.auto_inject;
  if (memory.status === "active") {
    if (memory.confidence + CONFIDENCE_EPSILON < CONFIDENCE.ACTIVE_MIN) return null;
    if (isConfirmedByUser(memory)) return isUnused ? null : "confirmed";
  } else if (memory.status !== "candidate") return null;
  // What he confirmed on another computer arrives here as a candidate. His yes keeps it on the list of this one too.
  return (memory.auto_inject || (hasUsersYes(memory) && !isUnused))
    && !isHighRiskRule(memory.text)
    ? "waiting"
    : null;
}

interface ListRequest {
  repo: string | null;
  session_id?: string;
  mode?: SessionListMode;
}

/**
 * What holds in this project, everywhere, or in this session, and what he said for another project that names this one.
 * Outside of any project he may speak about each of them, so all that he said is there.
 */
export function memoriesOnList(db: RecallDb, req: ListRequest): MemoryItem[] {
  const here = namesHere(db, req.repo);
  const found = [{ status: "active" as const }, { status: "candidate" as const }].flatMap((which) => queryMemories(db, which))
    .filter(({ scope, repo, text }) => scope === "global"
      || (repo !== null && (req.repo === null || here.includes(repo) || mentionsRepoName(text, here))));
  return filterSessionScoped(dedupeById(found), req.session_id).filter((memory) => {
    const group = req.repo === null ? groupOf(memory) : sessionListGroup(memory);
    return group && (group === "confirmed" || req.mode !== "confirmed") && canonicalInjectionText(memory);
  });
}

const namesHere = (db: RecallDb, repo: string | null): string[] => (repo === null ? [] : memoryRepoAliases(db, repo));

/** The project of a line that was said for another one than this. */
const otherProject = ({ scope, repo }: MemoryItem, here: readonly string[]): string | null =>
  (scope === "global" || repo === null || here.includes(repo) ? null : repo);

/**
 * The later line that holds instead of each of these, where there is one. "Deploys go out on Friday now, no longer on
 * Monday" ends what he said for the same project and, in that project, what he said for all. It ends nothing elsewhere.
 */
export function endedOnList(db: RecallDb, repo: string | null, lines: readonly MemoryItem[]): Map<MemoryItem, MemoryItem> {
  const here = namesHere(db, repo);
  const projects = new Set(lines.map((line) => otherProject(line, here)));
  return new Map([...projects].flatMap((project) => {
    const place = lines.filter((line) => otherProject(line, here) === project);
    const changes = changesAmong(place);
    return place.flatMap((line) => {
      const later = lastChangeOf(line, changes);
      return later ? [[line, later] as const] : [];
    });
  }));
}

/** In the order in which the user last said it. */
function memoriesHere(db: RecallDb, req: ListRequest): ListedMemory[] {
  const here = namesHere(db, req.repo);
  const onList = memoriesOnList(db, req);
  // What he also said in a project, or for all of them, has its place. With his yes it holds everywhere.
  const isOpen = (memory: MemoryItem): boolean => isUnplaced(memory) && groupOf(memory) === "waiting";
  const placed = new Set(onList.filter((memory) => !isOpen(memory)).map(canonicalInjectionText));
  const found = onList.filter((memory) => !isOpen(memory) || !placed.has(canonicalInjectionText(memory)))
    .map((memory) => toListedMemory(memory, groupOf(memory)!, otherProject(memory, here)));
  // The same words for the same place stand there once: as confirmed when one of them is, with the last time of all. Where
  // they hold here already, the same words for another project say nothing more, and change nothing.
  const byWords = new Map<string, ListedMemory>();
  for (const entry of [...found].sort((a, b) => Number(a.project !== null) - Number(b.project !== null))) {
    const keyFor = (project: string | null): string => JSON.stringify([canonicalInjectionText(entry.said_last), entry.said_last.path_scope, project]);
    if (entry.project !== null && byWords.has(keyFor(null))) continue;
    const key = keyFor(entry.project);
    const known = byWords.get(key);
    const shown = known && (known.group === "confirmed" || entry.group === "waiting") ? known : entry;
    const { said_at, said_last } = known && known.said_at > entry.said_at ? known : entry;
    byWords.set(key, { ...shown, said_at, said_last });
  }
  const entries = oldestFirst([...byWords.values()]);
  const byMemory = new Map(entries.map((entry) => [entry.said_last, entry]));
  const ended = endedOnList(db, req.repo, [...byMemory.keys()]);
  return entries.flatMap((entry) => {
    const later = ended.get(entry.said_last);
    const instead = later && byMemory.get(later)!;
    // What he took back is gone. But what he confirmed goes only for what he confirmed too, and a translated line may
    // be the only place where a name stands. These stay, and say where to look.
    if (instead && !entry.is_translated && (entry.group === "waiting" || instead.group === "confirmed")) return [];
    return [{ ...entry, instead }];
  });
}

/** What stays when there is no room for all: what holds here before other projects, confirmed before said once, the newest first. */
const byWorth = (a: ListedMemory, b: ListedMemory): number =>
  Number(a.project !== null) - Number(b.project !== null)
  || Number(a.group === "waiting") - Number(b.group === "waiting")
  || b.said_at - a.said_at;

/** Limit only the rendered startup list. The complete set still backs /told and prompt retrieval. */
function compactSessionList(
  repo: string | null,
  confirmed: ListedMemory[],
  waiting: ListedMemory[],
): Pick<SessionList, "parts" | "omitted_count"> {
  const all = [...confirmed, ...waiting].sort(byWorth);
  for (let count = Math.min(COMPACT_MAX_ITEMS, all.length); count > 0; count -= 1) {
    const stays = new Set(all.slice(0, count));
    const omitted = all.length - count;
    const list = packSessionList(repo, confirmed.filter((entry) => stays.has(entry)), waiting.filter((entry) => stays.has(entry)), omitted);
    // Count the actual headings and omission notice, including the breaks between parts.
    if (list.omitted_count === omitted
      && list.parts.every((part) => part.text.length <= SESSION_LIST_MAX_PART_CHARS)
      && list.parts.map((part) => part.text).join("\n").length <= COMPACT_MAX_CHARS) return list;
  }
  return { parts: [], omitted_count: all.length };
}

/** The confirmed ones first. When not everything fits, the newest of each group stay. */
function packSessionList(
  repo: string | null,
  confirmed: ListedMemory[],
  waiting: ListedMemory[],
  alreadyOmitted = 0,
): { parts: SessionListPart[]; omitted_count: number } {
  const header = headerFor(repo, [...confirmed, ...waiting]);
  let omitted = 0;
  let packed = packConfirmed(header, confirmed);
  while (!packed) {
    omitted += 1;
    packed = packConfirmed(header, confirmed.slice(omitted));
  }
  for (const entry of [...waiting].sort(byWorth)) if (!addToParts(header, packed, "waiting", entry)) omitted += 1;
  for (const part of packed) part.waiting = oldestFirst(part.waiting);

  const total = packed.length;
  const parts = packed.map((part, index) => ({
    text: renderPart(header, part, index + 1, total),
    memory_ids: [...part.confirmed, ...part.waiting].map(({ id }) => id),
  }));
  omitted += alreadyOmitted;
  if (omitted > 0) {
    parts[total - 1]!.text += `\n${omitted} older ones are not shown. Ask Recall when the request may touch them.`;
  }
  return { parts, omitted_count: omitted };
}

/** Null when they need more parts than there may be. */
function packConfirmed(header: Header, confirmed: ListedMemory[]): PackedPart[] | null {
  const packed: PackedPart[] = [];
  return confirmed.every((entry) => addToParts(header, packed, "confirmed", entry)) ? packed : null;
}

/** Counts instead of writing the part anew for each line, because a store can hold thousands. */
function addToParts(header: Header, packed: PackedPart[], group: Group, entry: ListedMemory): boolean {
  const last = packed.at(-1);
  const room = SESSION_LIST_MAX_PART_CHARS - (packed.length === SESSION_LIST_MAX_PARTS ? LEFT_OUT_LINE_CHARS : 0);
  if (last && last.chars + charsOf(last, group, entry) <= room) {
    last.chars += charsOf(last, group, entry);
    last[group].push(entry);
    return true;
  }
  if (packed.length === SESSION_LIST_MAX_PARTS) return false;
  const next: PackedPart = { confirmed: [], waiting: [], chars: header(1, SESSION_LIST_MAX_PARTS).length };
  next.chars += charsOf(next, group, entry);
  next[group].push(entry);
  packed.push(next);
  return true;
}

/** The line with its line break, and the heading when it is the first of its group. */
function charsOf(part: PackedPart, group: Group, entry: ListedMemory): number {
  return lineOf(entry).length + 1 + (part[group].length > 0 ? 0 : HEADINGS[group].length + 2);
}

function lineOf({ said_at, text, instead, project }: ListedMemory): string {
  const over = instead ? ` (no longer holds, see the line of ${renderSaidAt(instead.said_at)})` : "";
  const where = project ? ` (in the project ${project})` : "";
  return `${renderSaidAt(said_at)}${where} ${text}${over}`;
}

function headerFor(repo: string | null, lines: readonly ListedMemory[]): Header {
  const intro = [
    introFor(repo),
    ...(lines.some(({ project }) => project) ? [PROJECTS_NOTE] : []),
    ...(lines.some(({ is_translated }) => is_translated) ? [OWN_WORDS_NOTE] : []),
  ].join(" ");
  return (part, total) => `Recall${repo === null ? "" : ` (${repo})`}${total === 1 ? "" : `, part ${part} of ${total}`}${LIST_IS_ABOUT}${intro}`;
}

function renderPart(header: Header, part: PackedPart, partNumber: number, totalParts: number): string {
  const groups = (["confirmed", "waiting"] as const)
    .filter((group) => part[group].length > 0)
    .map((group) => [HEADINGS[group], ...part[group].map(lineOf)].join("\n"));
  return [header(partNumber, totalParts), ...groups].join("\n\n");
}

function oldestFirst(entries: ListedMemory[]): ListedMemory[] {
  return [...entries].sort((a, b) => a.said_at - b.said_at);
}

function toListedMemory(memory: MemoryItem, group: Group, project: string | null): ListedMemory {
  const words = cut(renderMemoryText(memory), SESSION_LIST_LINE_MAX_CHARS);
  const own = renderOwnWords(memory);
  const text = `${words}${limitOf(memory.path_scope, words)}${own}`;
  return {
    id: memory.id, group, said_at: lastSaidAt(memory), said_last: memory, text,
    is_translated: own !== "", is_everywhere: memory.scope === "global", project,
  };
}

/** A line that names the file is mostly about it and not limited to it: "The test data is in seeds/demo.sql." */
function limitOf(path: string | null, text: string): string {
  return path && !isWritten(path.replace(/[*/\\]+$/, "") || path, text) ? ` (only for ${renderPath(path)})` : "";
}

/** Whether the whole path stands there. "test" is also a word, so without a dot or a slash it needs one behind it: "test/". */
function isWritten(path: string, text: string): boolean {
  const end = /[./\\]/.test(path) ? String.raw`(?![\p{L}\p{N}_-]|[./\\][\p{L}\p{N}])` : String.raw`[/\\]`;
  return new RegExp(String.raw`(?<![\p{L}\p{N}_./\\-])${escaped(path)}${end}`, "u").test(text);
}

/** Only a path is printed. Anything else there would read like one more sentence of the user. */
function renderPath(path: string): string {
  return path.length <= PATH_MAX_CHARS && PATH_RE.test(path) ? path : "certain files";
}

function cut(text: string, most: number): string {
  return text.length <= most ? text : `${text.slice(0, most - 1)}…`;
}
