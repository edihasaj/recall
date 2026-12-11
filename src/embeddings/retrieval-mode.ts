/**
 * Which retrieval pipeline a query uses.
 *
 * `hybrid` (default) always blends FTS keyword hits with vector hits.
 * `lexical-first` keeps keyword results authoritative and only reaches for the
 * vector index when lexical matching returns nothing.
 */
export type RetrievalMode = "hybrid" | "lexical-first";

/** Environment variable that selects the mode for the whole process. */
export const RETRIEVAL_MODE_ENV = "RECALL_RETRIEVAL_MODE";

/** Mode used when neither an explicit value nor the env var is a valid choice. */
export const DEFAULT_RETRIEVAL_MODE: RetrievalMode = "hybrid";

const RETRIEVAL_MODES: readonly RetrievalMode[] = ["hybrid", "lexical-first"];

function normalizeMode(value: unknown): RetrievalMode | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim().toLowerCase();
  return RETRIEVAL_MODES.find((mode) => mode === candidate);
}

/**
 * Resolve the effective retrieval mode.
 *
 * A mode that is *present* — any string, including a blank or unknown one — is
 * an explicit choice and wins over `RECALL_RETRIEVAL_MODE`. An invalid explicit
 * string falls back to `hybrid` rather than silently inheriting an env override
 * the caller never asked for. Only when no mode is passed at all (`undefined`
 * or `null`) does the env var apply; a blank or invalid env value falls back to
 * `hybrid` so a typo can never silently disable vector search.
 */
export function resolveRetrievalMode(mode?: string | null): RetrievalMode {
  if (typeof mode === "string") {
    return normalizeMode(mode) ?? DEFAULT_RETRIEVAL_MODE;
  }
  return normalizeMode(process.env[RETRIEVAL_MODE_ENV]) ?? DEFAULT_RETRIEVAL_MODE;
}

/** True when lexical results should be preferred over a hybrid merge. */
export function isLexicalFirst(mode?: string | null): boolean {
  return resolveRetrievalMode(mode) === "lexical-first";
}
