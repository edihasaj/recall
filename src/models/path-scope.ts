import type { MemoryItem } from "../types.js";

export function pathMatchesMemory(mem: MemoryItem, targetPath?: string): boolean {
  if (mem.scope === "repo" || mem.scope === "team" || mem.scope === "global") return true;
  if (!targetPath) return false;
  return !mem.path_scope || matchesPathScope(mem.path_scope, targetPath);
}

function matchesPathScope(scope: string, targetPath: string): boolean {
  // Older captures appended "**" directly to an inferred literal path.
  const pattern = scope.replace(/\/+$/, "").replace(/^([^*]*[^/*])\*\*$/, "$1");
  const path = targetPath.replace(/\/+$/, "");
  if (!pattern.includes("*")) {
    return path === pattern || path.startsWith(pattern + "/");
  }

  const matchers = pattern.split("/").map((segment) =>
    segment === "**" ? null : segmentMatcher(segment),
  );
  const segments = path ? path.split("/") : [];
  let patternIndex = 0;
  let pathIndex = 0;
  let globstarIndex = -1;
  let globstarEnd = 0;

  while (pathIndex < segments.length) {
    const match = matchers[patternIndex];
    if (match === null) {
      // Start with zero segments. If needed, extend the most recent "**".
      globstarIndex = patternIndex++;
      globstarEnd = pathIndex;
    } else if (match?.(segments[pathIndex])) {
      patternIndex++;
      pathIndex++;
    } else if (globstarIndex >= 0) {
      patternIndex = globstarIndex + 1;
      pathIndex = ++globstarEnd;
    } else {
      return false;
    }
  }

  return matchers.slice(patternIndex).every((match) => match === null);
}

function segmentMatcher(pattern: string): (segment: string) => boolean {
  if (!pattern.includes("*")) return (segment) => segment === pattern;
  const [prefix, ...parts] = pattern.split(/\*+/);
  const suffix = parts.pop()!;

  return (segment) => {
    const suffixStart = segment.length - suffix.length;
    if (prefix.length > suffixStart || !segment.startsWith(prefix) || !segment.endsWith(suffix)) return false;

    let cursor = prefix.length;
    for (const part of parts) {
      const index = segment.indexOf(part, cursor);
      if (index === -1 || index + part.length > suffixStart) return false;
      cursor = index + part.length;
    }
    return true;
  };
}
