import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { maintenanceCleanupLog, memories } from "../db/schema.js";
import { getMemory } from "../models/memory.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { isMachineContext } from "../capture/context.js";
import { DEFAULT_ACTOR, type RejectFragmentPlan } from "./cleanup-types.js";

// --- rejectFragmentCandidates --------------------------------------------

// Only real action verbs count. Modals (`must`, `never`, `always`, `should`,
// `don't`, `do not`) used to live here, which meant the "no_verb" check could
// never trigger on bare modal fragments like "always be used." or "must work
// end to end doesn't bring files here" — every rule-shaped scrap automatically
// passed because the modal itself satisfied the check.
const VERB_HINTS = [
  "use", "uses", "used", "run", "runs", "ran",
  "avoid", "prefer", "keep", "set", "add", "remove", "skip",
  "replace", "fix", "ensure", "require", "make",
  "build", "test", "deploy", "install", "import", "export",
  "commit", "push", "call", "wrap", "split", "merge", "store",
  "load", "save", "ignore", "accept", "reject", "update", "create",
  "delete", "rename", "move", "copy", "validate", "verify", "check",
  "follow", "read", "write", "open", "close", "send", "receive",
  "treat", "propose", "capture", "record", "report", "preserve",
  "inspect", "challenge", "invoke", "dispatch", "rerun", "cancel",
  "configure", "enable", "disable",
];

// "Always be used." and "never that one" say no more than "always" and "never".
const BARE_MODAL_RE =
  /^\s*(?:must|never|always|do not|don't|required|prefer|should)\b\W*(?:stay|do|stop|go|reply|really|mind|it|so|(?:this|that)(?:\s+one)?|be\s+(?:used|done|it|so|this|that))?\W*$/i;
const TRAILING_QUESTION_RE = /\?\s*$/;
const DANGLING_CONNECTOR_RE = /\b(?:and|or|but|with|without|to|from|for|of|as|because|instead|over|the|a|an|on|in|at|by)\s*$/i;
const TRAILING_DOUBLE_DOT_RE = /\.{2,}\s*$/;
// Trailing em/en-dash with nothing after — speech artifact ("never sends a
// banner —"). The speaker started a clause and never finished it.
const TRAILING_DASH_RE = /[—–-]\s*$/;
// Question pronouns embedded after a modal turn the "rule" into a question
// the speaker was asking, not a directive: "always can you find …",
// "never could you check …".
const EMBEDDED_QUESTION_RE =
  /^\s*(?:always|never|must|don't|do not|required|prefer|should)\s+(?:can|could|would|will|do|does|did|is|are|was|were|have|has|should|may|might)\s+(?:you|we|i|they|it|he|she)\b/i;
// "always just …", "never now …" etc. — voice-transcript filler word right
// after the modal almost always means the speaker is not stating a rule.
const RULE_FILLER_PREFIX_RE =
  /^\s*(?:always|never|must|don't|do not|prefer|required)\s+(?:just|now|uh|um|so|like|maybe|kinda|sort\s+of)\b/i;
const VAGUE_SPEECH_FRAGMENT_RE =
  /\b(?:or whatever|and stuff like that|stuff like that|something like that|things like that)\b/i;
const NEVER_THE_LESS_FRAGMENT_RE = /^\s*never\s+the\s+less\b/i;
const VAGUE_PREFERENCE_FRAGMENT_RE =
  /^\s*prefer\s+(?:to\s+as\b|or\s+because\b|a\s+clone\s+of\b.+\bor\s+we\s+have\s+our\s+own\b)/i;
const MISSING_SUBJECT_FRAGMENT_RE =
  /^\s*(?:must|required)\s+(?:be\s+)?(?:called\b|write\b|directly\s+follow\b)/i;
const MALFORMED_REPLACEMENT_RE =
  /(?:^\s*do\s+not\s+use\s+(?:if|to|with)\b|\bremoe\s+these\b)/i;
const WORKSPACE_ONLY_RULE_RE =
  /^\s*(?:always\s+)?keep\s+(?:all\s+)?(?:edits|work|changes)\s+inside\s+(?:(?:the\s+)?current\s+|(?:the\s+)?specified\s+|the\s+)?workspace(?:\s+at\s+\S+)?\.?\s*$/i;
const BENCHMARK_ARTIFACT_RULE_RE =
  /\b(?:agent-scorecard|data\/agent-runs\.json|generated scorecard|benchmark tasks?|Oktapod and OpenClaw|OpenClaw and Oktapod|do not add Hermes)\b/i;
const TOOL_EMBARGO_TASK_RULE_RE =
  /^\s*do\s+not\s+(?:open\s+browser,\s+screenshot,\s+or\s+devtools\s+tools|open\s+browser,\s+take\s+screenshots,\s+or\s+use\s+devtools\s+tools)(?:\s+(?:during|for)\s+(?:this\s+|the\s+)?(?:task|benchmark(?:\s+run)?))?\.?\s*$/i;
const E2E_VERIFICATION_ARTIFACT_RE =
  /\b(?:recall\s+(?:e2e|end[- ]to[- ]end)\s+verification|(?:e2e|end[- ]to[- ]end)\s+verification\s+(?:smoke|fixture|artifact)|for\s+recall\s+(?:e2e|end[- ]to[- ]end)\s+verification)\b/i;
// What shows a broken piece of speech, whoever stored it. The other reasons (no_verb,
// too_short, too_long) only say that a sentence is unusual: "Drita owns the support queue"
// has no verb of the list above, and "Use pnpm, not Yarn." has 19 characters. They keep the
// patterns from storing a scrap. They must not throw out what a model, an agent or the user
// has stored on purpose.
const CLEAR_FRAGMENT_REASONS = new Set([
  "bare_modal",
  "trailing_question",
  "trailing_double_dot",
  "trailing_dash",
  "dangling_connector",
  "filler_prefix",
  "vague_speech_fragment",
  "workspace_only_runtime_rule",
  "benchmark_artifact_rule",
  "tool_embargo_task_rule",
  "e2e_verification_artifact",
  "embedded_question",
  "never_the_less_fragment",
  "vague_preference_fragment",
  "missing_subject_fragment",
  "malformed_replacement",
]);
// Anything past this length is almost certainly a voice ramble, not a rule.
// Detailed verifier/workflow directives in the live corpus legitimately reach
// the low 300s, so leave enough room for one complete, actionable instruction.
const MAX_RULE_LENGTH = 500;
// Minimum useful rule length. Bumped from 14: in production we saw a
// long tail of short fragments ("always be used." 15ch, "always can
// you find" 19ch) that were all incomplete thoughts. Real, durable
// rules are almost always longer. Trailing-dash/bare-modal catches
// catch the remaining 20-22 char garbage like "never sends a banner —".
const MIN_RULE_LENGTH = 20;

export function planRejectFragments(db: RecallDb): RejectFragmentPlan[] {
  const rows = db.select({
    id: memories.id,
    text: memories.text,
    evidence: memories.evidence,
    source: memories.source,
  })
    .from(memories)
    .where(and(inArray(memories.status, ["active", "candidate"]), eq(memories.source, "user_correction")))
    .all();

  const out: RejectFragmentPlan[] = [];
  for (const row of rows) {
    const reasons = clearFragmentReasons(row.text);
    if (hasNonUserEvidenceContext(row.evidence)) {
      reasons.push("non_user_capture_context");
    }
    if (reasons.length > 0) {
      out.push({
        kind: "reject_fragment_candidate",
        memory_id: row.id,
        text: row.text,
        reasons,
      });
    }
  }
  return out;
}

function hasNonUserEvidenceContext(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const context = (item as { context?: unknown }).context;
    return typeof context === "string" && isMachineContext(context);
  });
}

/** The reasons for which something that is already stored is thrown out again. */
export function clearFragmentReasons(text: string): string[] {
  return qualityReasons(text).filter((reason) => CLEAR_FRAGMENT_REASONS.has(reason));
}

/** Everything that speaks against storing a piece that the patterns cut out of a message. */
export function qualityReasons(rawText: string): string[] {
  const text = rawText.trim();
  const reasons: string[] = [];
  if (text.length < MIN_RULE_LENGTH) reasons.push("too_short");
  if (text.length > MAX_RULE_LENGTH) reasons.push("too_long");
  if (TRAILING_QUESTION_RE.test(text)) reasons.push("trailing_question");
  if (BARE_MODAL_RE.test(text)) reasons.push("bare_modal");
  if (TRAILING_DOUBLE_DOT_RE.test(text)) reasons.push("trailing_double_dot");
  if (TRAILING_DASH_RE.test(text)) reasons.push("trailing_dash");
  if (DANGLING_CONNECTOR_RE.test(text)) reasons.push("dangling_connector");
  if (RULE_FILLER_PREFIX_RE.test(text)) reasons.push("filler_prefix");
  if (VAGUE_SPEECH_FRAGMENT_RE.test(text)) reasons.push("vague_speech_fragment");
  if (NEVER_THE_LESS_FRAGMENT_RE.test(text)) reasons.push("never_the_less_fragment");
  if (VAGUE_PREFERENCE_FRAGMENT_RE.test(text)) reasons.push("vague_preference_fragment");
  if (MISSING_SUBJECT_FRAGMENT_RE.test(text)) reasons.push("missing_subject_fragment");
  if (MALFORMED_REPLACEMENT_RE.test(text)) reasons.push("malformed_replacement");
  if (WORKSPACE_ONLY_RULE_RE.test(text)) reasons.push("workspace_only_runtime_rule");
  if (BENCHMARK_ARTIFACT_RULE_RE.test(text)) reasons.push("benchmark_artifact_rule");
  if (TOOL_EMBARGO_TASK_RULE_RE.test(text)) reasons.push("tool_embargo_task_rule");
  if (E2E_VERIFICATION_ARTIFACT_RE.test(text)) reasons.push("e2e_verification_artifact");
  if (EMBEDDED_QUESTION_RE.test(text)) reasons.push("embedded_question");

  // Verb check: strip punctuation and look for any verb hint as a token.
  const words = text.toLowerCase().replace(/[^\w' ]+/g, " ").split(/\s+/).filter(Boolean);
  const hasVerb = words.some((w) => VERB_HINTS.includes(w));
  if (!hasVerb) reasons.push("no_verb");

  return reasons;
}

export function applyRejectFragment(db: RecallDb, runId: string, plan: RejectFragmentPlan) {
  const before = getMemory(db, plan.memory_id);
  if (!before || !["active", "candidate"].includes(before.status)) return;

  const now = new Date().toISOString();
  db.update(memories)
    .set({ status: "rejected", dedupe_key: null, updated_at: now })
    .where(eq(memories.id, plan.memory_id))
    .run();

  const after = getMemory(db, plan.memory_id);
  recordAuditWithSnapshot(
    db,
    plan.memory_id,
    "rejected",
    DEFAULT_ACTOR,
    `cleanup_fragment:${plan.reasons.join(",")}:run:${runId}`,
    before,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "reject_fragment_candidate",
    memory_id: plan.memory_id,
    related_memory_id: null,
    before_snapshot: before as unknown as any,
    after_snapshot: after as unknown as any,
    details: { reasons: plan.reasons } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();
}
