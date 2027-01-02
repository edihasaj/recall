/**
 * Scope inference improvements — better detection of whether a correction
 * applies to a file, directory, repo, or team scope.
 *
 * Signals used:
 *   - file extension / type of the context file
 *   - directory depth and structure
 *   - language/framework indicators in the correction text
 *   - explicit scope markers ("in this file", "for this repo", "for all projects")
 *   - git ownership patterns
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, basename, join } from "node:path";
import type { MemoryScope } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";

export interface ScopeInference {
  scope: MemoryScope;
  path_scope: string | null;
  confidence_modifier: number;
  reason: string;
}

export interface ScopeContext {
  prev_assistant_turn?: string;
  recent_tool_calls?: readonly RecentToolCall[];
  /** Raw user text before correction-shape rewriting, used so scope markers
   * like "for me always" survive the EXPLICIT_RULE prefix strip. */
  original_text?: string;
}

// --- Explicit scope markers ---

const SCOPE_MARKERS: Array<{
  pattern: RegExp;
  scope: MemoryScope;
  reason: string;
}> = [
  {
    pattern: /\b(in this file|this file only|just this file)\b/i,
    scope: "path",
    reason: "explicit file scope marker",
  },
  {
    pattern: /\b(in this directory|in this folder|this dir)\b/i,
    scope: "path",
    reason: "explicit directory scope marker",
  },
  {
    pattern: /\b(in this repo|for this repo|repo-wide|across the repo|this project)\b/i,
    scope: "repo",
    reason: "explicit repo scope marker",
  },
  {
    pattern: /\b(team-wide|company-wide|org-wide|for the team|for the org|across the team)\b/i,
    scope: "team",
    reason: "explicit team/org scope marker",
  },
  {
    pattern: /(?<!\bnot (?:(?:in|across|for) )?)\b(for me always|always for me|agent-wide|regardless of project|in all my work|for all (?:my )?projects|everywhere|all repos|(?:(?:in|across) (?:all|every|each)(?: of)?(?: (?:my|our|his|the))?(?: \w+)?|for (?:all|every|each)(?: of)? (?:my|our|his)) (?:projects?|repos?|repositories|codebases?))\b/i,
    scope: "global",
    reason: "explicit global/cross-repo scope marker",
  },
  {
    pattern: /\b(just for now|this time|for this task|temporarily)\b/i,
    scope: "session",
    reason: "explicit session scope marker",
  },
];

// --- Language/framework indicators that suggest repo scope ---

const FRAMEWORK_INDICATORS: RegExp[] = [
  /\b(typescript|javascript|python|rust|golang|java|swift|ruby)\b/i,
  /\b(react|vue|angular|svelte|next\.?js|express|fastify|django|flask|rails)\b/i,
  /\b(eslint|prettier|biome|ruff|clippy|rubocop)\b/i,
  /\b(jest|vitest|pytest|cargo test|go test)\b/i,
  /\b(npm|yarn|pnpm|bun|pip|uv|poetry|cargo|go mod)\b/i,
];

// --- File type → likely scope ---

const FILE_TYPE_SCOPES: Record<string, MemoryScope> = {
  // Config files → repo scope
  ".json": "repo",
  ".yaml": "repo",
  ".yml": "repo",
  ".toml": "repo",
  ".ini": "repo",
  // Source files → path scope
  ".ts": "path",
  ".tsx": "path",
  ".js": "path",
  ".jsx": "path",
  ".py": "path",
  ".rs": "path",
  ".go": "path",
  ".swift": "path",
  ".java": "path",
  ".rb": "path",
  // Test files → path scope
  ".test.ts": "path",
  ".spec.ts": "path",
  ".test.js": "path",
  ".spec.js": "path",
};

// --- Main inference function ---

export function inferScope(
  correctionText: string,
  contextPath?: string,
  repoPath?: string,
  context: ScopeContext = {},
): ScopeInference {
  // 1. Check explicit scope markers (highest priority). Run against the raw
  // user text first so prefix markers stripped during correction rewriting
  // (e.g. "for me always X" → "always X") still inform scope.
  const markerHaystack = `${context.original_text ?? ""} ${correctionText}`;
  for (const marker of SCOPE_MARKERS) {
    if (marker.pattern.test(markerHaystack)) {
      return {
        scope: marker.scope,
        path_scope: marker.scope === "path" && contextPath
          ? inferPathScope(contextPath)
          : null,
        confidence_modifier: 0.1, // boost for explicit markers
        reason: marker.reason,
      };
    }
  }

  // 2. Check if correction mentions framework/language → repo scope
  for (const indicator of FRAMEWORK_INDICATORS) {
    if (indicator.test(correctionText)) {
      return {
        scope: "repo",
        path_scope: null,
        confidence_modifier: 0.05,
        reason: "language/framework reference implies repo scope",
      };
    }
  }

  // 3. If we have a context path, infer from file type
  if (contextPath) {
    const ext = extname(contextPath);
    const base = basename(contextPath);

    // Test files → narrow path scope
    if (
      base.includes(".test.") ||
      base.includes(".spec.") ||
      contextPath.includes("__tests__") ||
      contextPath.includes("/test/")
    ) {
      return {
        scope: "path",
        path_scope: inferPathScope(contextPath),
        confidence_modifier: 0,
        reason: "test file context → path scope",
      };
    }

    // Config files → repo scope
    if (
      FILE_TYPE_SCOPES[ext] === "repo" ||
      base === "package.json" ||
      base === "tsconfig.json" ||
      base === "Makefile"
    ) {
      return {
        scope: "repo",
        path_scope: null,
        confidence_modifier: 0.05,
        reason: "config file context → repo scope",
      };
    }

    // Source files → path scope (directory-level)
    if (FILE_TYPE_SCOPES[ext] === "path") {
      return {
        scope: "path",
        path_scope: inferPathScope(contextPath),
        confidence_modifier: 0,
        reason: "source file context → directory scope",
      };
    }
  }

  const toolScope = inferFromRecentTools(context.recent_tool_calls);
  if (toolScope) {
    return toolScope;
  }

  const assistantScope = inferFromAssistantTurn(context.prev_assistant_turn);
  if (assistantScope) {
    return assistantScope;
  }

  // 4. Analyze correction text for specificity
  if (hasSpecificFileReference(correctionText)) {
    return {
      scope: "path",
      path_scope: extractPathFromText(correctionText),
      confidence_modifier: 0,
      reason: "specific file/path reference in correction",
    };
  }

  // 5. Check git ownership for context (optional, slower)
  if (contextPath && repoPath) {
    const ownerScope = inferFromGitOwnership(contextPath, repoPath);
    if (ownerScope) return ownerScope;
  }

  // Default: repo scope (most common for corrections)
  return {
    scope: "repo",
    path_scope: null,
    confidence_modifier: 0,
    reason: DEFAULT_SCOPE_REASON,
  };
}

// --- Capture-time scope decisions when the session carries no repo ---

/** Reason returned by `inferScope` when nothing informed the scope. */
export const DEFAULT_SCOPE_REASON = "default: no specific scope signals detected";

/** Reason returned by `inferScope` for an explicit "everywhere"-style marker. */
export const EXPLICIT_GLOBAL_REASON = "explicit global/cross-repo scope marker";

/**
 * Match a correction text against repositories Recall already knows (the
 * same set `recall repos` lists). A repo matches only when the text names it
 * as a repository: its exact `owner/name`, or its short name next to "repo",
 * "repository", "project" or "codebase" ("in the widgets repo", "project
 * widgets"). The short-name form also needs the name to be unique among
 * known repos and at least 4 characters. Bare words, backticked names and
 * paths are not enough: many repos share their name with a tool or folder
 * used everywhere ("`shotport`", ".../manager/tmp"), and a preference about
 * that tool must stay global. Returns the single matching repo, or null when
 * nothing or more than one matches (never guess).
 */
export function resolveRepoFromText(
  text: string,
  knownRepos: readonly string[],
): string | null {
  if (knownRepos.length === 0) return null;

  const shortName = (repo: string): string => {
    const slash = repo.lastIndexOf("/");
    return slash >= 0 ? repo.slice(slash + 1) : repo;
  };
  const shortCounts = new Map<string, number>();
  for (const repo of knownRepos) {
    const short = shortName(repo).toLowerCase();
    shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
  }

  const matches = new Set<string>();
  for (const repo of knownRepos) {
    const short = shortName(repo);
    if (repo.includes("/") && mentionsPhrase(text, repo)) {
      matches.add(repo);
      continue;
    }
    if (
      short.length >= 4 &&
      (shortCounts.get(short.toLowerCase()) ?? 0) === 1 &&
      mentionsAsRepoName(text, short)
    ) {
      matches.add(repo);
    }
  }

  return matches.size === 1 ? [...matches][0] : null;
}

export interface CaptureScopeDecision {
  /** Repo to store the memory under (null = store without a repo). */
  repo: string | null;
  scope: MemoryScope;
  path_scope: string | null;
  /**
   * Set when the correction text itself carries a concrete repo-specific
   * signal but names no known repo: the memory is stored global with its
   * scope left unresolved, and automatic promotion must skip it until an
   * explicit confirm. Null when the text says itself that it holds everywhere.
   */
  scope_unresolved?: string | null;
}

/**
 * Decide the stored repo/scope for a fresh correction. A capture that
 * carries a repo keeps today's behavior. With no repo:
 * - a team-scoped rule stays team-scoped;
 * - an explicit global marker in the text stays global (unflagged);
 * - a text that names exactly one known repo is scoped to it;
 * - a text with its own repo-specific signal (file path, framework or
 *   tooling name) that names no known repo is stored global but flagged;
 * - anything else is a plain global preference.
 * Only the correction text decides the flag. The previous assistant turn and
 * recent tool calls describe what the agent was doing, not what the rule is
 * about, so they must not hold back a plain preference.
 */
export function decideCaptureScope(
  knownRepos: readonly string[],
  explicitRepo: string | null | undefined,
  correctionText: string,
  scope: MemoryScope,
  pathScope: string | null,
): CaptureScopeDecision {
  if (explicitRepo) return { repo: explicitRepo, scope, path_scope: pathScope };
  if (scope === "team") return { repo: null, scope: "team", path_scope: null };

  const textSignal = inferScope(correctionText);
  if (textSignal.reason === EXPLICIT_GLOBAL_REASON) {
    return { repo: null, scope: "global", path_scope: null, scope_unresolved: null };
  }
  const resolved = resolveRepoFromText(correctionText, knownRepos);
  if (resolved) {
    return scope === "path" && pathScope
      ? { repo: resolved, scope: "path", path_scope: pathScope }
      : { repo: resolved, scope: "repo", path_scope: null };
  }
  if (
    (textSignal.scope === "repo" || textSignal.scope === "path") &&
    textSignal.reason !== DEFAULT_SCOPE_REASON
  ) {
    return { repo: null, scope: "global", path_scope: null, scope_unresolved: textSignal.reason };
  }
  return { repo: null, scope: "global", path_scope: null };
}

// --- Helpers ---

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsPhrase(text: string, phrase: string): boolean {
  return new RegExp(`(?<![\\w./-])${escapeRegExp(phrase)}(?![\\w-])`, "i").test(text);
}

const REPO_NOUN = "(?:repo|repository|project|codebase)";

/** Names of projects that are also ordinary words. */
const ORDINARY_NAMES = new Set(["admin", "agent", "agents", "backend", "blog", "client", "common", "config", "core", "dashboard", "data", "demo",
  "desktop", "docs", "example", "examples", "frontend", "home", "infra", "landing", "library", "main", "manager", "mobile", "monorepo", "notes",
  "platform", "playground", "plugin", "portfolio", "sandbox", "scripts", "server", "service", "services", "shared", "site", "template", "test",
  "tests", "tool", "tools", "website", "worker", "workers"]);

/**
 * Whether a text names one of these projects, as a whole word. "app" and "agent" are ordinary words, so a short name and
 * one of those count only next to a word such as "project", or with their owner.
 */
export function mentionsRepoName(text: string, names: readonly string[]): boolean {
  return names.some((name) => mentionsAsRepoName(text, name)
    || ((name.includes("/") || (name.length >= 4 && !ORDINARY_NAMES.has(name.toLowerCase()))) && mentionsPhrase(text, name)));
}

/** The name next to a repo noun ("widgets repo", "project widgets"). */
function mentionsAsRepoName(text: string, name: string): boolean {
  const word = escapeRegExp(name);
  return new RegExp(
    `(?<![\\w./-])${word}\\s+${REPO_NOUN}\\b|\\b${REPO_NOUN}\\s+${word}(?![\\w/-])`,
    "i",
  ).test(text);
}

function inferPathScope(filePath: string): string {
  // Use parent directory with glob
  const dir = dirname(filePath);
  return `${dir}/**`;
}

function hasSpecificFileReference(text: string): boolean {
  return /\b[\w-]+\.(ts|js|py|rs|go|swift|java|rb|tsx|jsx|vue|svelte)\b/.test(text) ||
    /\b(src|lib|components|utils|test|spec)\/[\w/.-]+/.test(text) ||
    /\b(?:in|under|inside|path|file|directory|folder)\s+(?:the\s+)?app\/[\w/.-]+/i.test(text) ||
    /`app\/[\w/.-]+`/.test(text);
}

function extractPathFromText(text: string): string | null {
  // `app/session invocation` is normal prose, not necessarily a filesystem
  // path. Treat the ambiguous `app/` root as a path only when explicitly
  // framed as one or code-quoted; the other conventional roots are reliable.
  const pathMatch = text.match(
    /\b((?:src|lib|components|utils|test|spec)\/[\w/.-]+)/,
  );
  if (pathMatch) return `${pathMatch[1]}**`;

  const explicitAppPath = text.match(
    /(?:`(app\/[\w/.-]+)`|\b(?:in|under|inside|path|file|directory|folder)\s+(?:the\s+)?(app\/[\w/.-]+))/i,
  );
  const appPath = explicitAppPath?.[1] ?? explicitAppPath?.[2];
  if (appPath) return `${appPath}**`;

  return null;
}

// Tools whose `path` field is a real source/config file the user is editing.
// Bash paths are unreliable — they can be CLI binaries (e.g. /Applications/...
// /node), absolute system paths, or arguments that just happen to look path-ish.
const SOURCE_AWARE_TOOLS = new Set([
  "Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookRead", "Grep", "Glob",
]);

function isPathInsideRepo(path: string): boolean {
  if (path.startsWith("/")) return false;
  if (/^(?:Applications|app|usr|opt|System|Library|private|var|tmp)\//.test(path)) return false;
  return true;
}

function inferFromRecentTools(
  toolCalls?: readonly RecentToolCall[],
): ScopeInference | null {
  if (!toolCalls || toolCalls.length === 0) return null;

  for (const toolCall of toolCalls) {
    if (toolCall.path && SOURCE_AWARE_TOOLS.has(toolCall.name) && isPathInsideRepo(toolCall.path)) {
      return {
        scope: "path",
        path_scope: inferPathScope(toolCall.path),
        confidence_modifier: 0.05,
        reason: `recent tool path context: ${toolCall.path}`,
      };
    }

    const inferredPath = extractPathFromText(toolCall.input_summary ?? "");
    if (inferredPath) {
      return {
        scope: "path",
        path_scope: inferredPath,
        confidence_modifier: 0.05,
        reason: "recent tool summary implies path scope",
      };
    }

    const summary = toolCall.input_summary ?? "";
    if (/\b(pytest|vitest|jest|cargo test|go test)\b/i.test(summary)) {
      return {
        scope: "repo",
        path_scope: null,
        confidence_modifier: 0.04,
        reason: "recent test/tool pattern implies repo scope",
      };
    }
  }

  return null;
}

function inferFromAssistantTurn(
  assistantTurn?: string,
): ScopeInference | null {
  if (!assistantTurn) return null;

  const inferredPath = extractPathFromText(assistantTurn);
  if (inferredPath) {
    return {
      scope: "path",
      path_scope: inferredPath,
      confidence_modifier: 0.05,
      reason: "previous assistant turn referenced a path",
    };
  }

  for (const indicator of FRAMEWORK_INDICATORS) {
    if (indicator.test(assistantTurn)) {
      return {
        scope: "repo",
        path_scope: null,
        confidence_modifier: 0.03,
        reason: "previous assistant turn referenced repo-level tooling/framework",
      };
    }
  }

  return null;
}

function inferFromGitOwnership(
  filePath: string,
  repoPath: string,
): ScopeInference | null {
  try {
    // Check CODEOWNERS
    const candidates = [
      join(repoPath, ".github", "CODEOWNERS"),
      join(repoPath, "CODEOWNERS"),
    ];
    const codeownersPath = candidates.find((candidate) => existsSync(candidate));
    const codeowners = codeownersPath
      ? readFileSync(codeownersPath, "utf-8").trim()
      : "";

    if (codeowners) {
      // If the file matches a CODEOWNERS pattern, scope to that team
      for (const line of codeowners.split("\n")) {
        if (line.startsWith("#") || !line.trim()) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && filePath.includes(parts[0].replaceAll("*", ""))) {
          return {
            scope: "path",
            path_scope: `${parts[0]}`,
            confidence_modifier: 0.05,
            reason: `CODEOWNERS match: ${parts[0]} → ${parts.slice(1).join(", ")}`,
          };
        }
      }
    }
  } catch {
    // No CODEOWNERS or git error
  }

  return null;
}

/**
 * Analyze a batch of corrections to find scope patterns.
 * If similar corrections keep appearing for the same directory,
 * suggest promoting to directory scope.
 */
export function analyzeScopePatterns(
  corrections: Array<{ text: string; path?: string; scope: MemoryScope }>,
): Array<{ suggested_scope: MemoryScope; path_scope: string | null; reason: string }> {
  const pathCounts = new Map<string, number>();

  for (const c of corrections) {
    if (c.path) {
      const dir = dirname(c.path);
      pathCounts.set(dir, (pathCounts.get(dir) ?? 0) + 1);
    }
  }

  const suggestions: Array<{
    suggested_scope: MemoryScope;
    path_scope: string | null;
    reason: string;
  }> = [];

  for (const [dir, count] of pathCounts) {
    if (count >= 3) {
      suggestions.push({
        suggested_scope: "path",
        path_scope: `${dir}/**`,
        reason: `${count} corrections in ${dir} — consider directory scope`,
      });
    }
  }

  // If most corrections are repo-scoped, suggest team scope
  const repoScoped = corrections.filter((c) => c.scope === "repo").length;
  if (repoScoped >= 5 && repoScoped / corrections.length > 0.8) {
    suggestions.push({
      suggested_scope: "team",
      path_scope: null,
      reason: `${repoScoped}/${corrections.length} corrections are repo-scoped — consider team scope`,
    });
  }

  return suggestions;
}
