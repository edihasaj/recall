import { REDACTED } from "../security/redaction.js";
import type { MemoryType } from "../types.js";
import { isNonUserCaptureContext, looksLikePastedOperationalReport } from "./context.js";

// --- Detection patterns ---

export interface CorrectionMatch {
  type: MemoryType;
  text: string;
  confidence: number;
  original?: string;
}

const NEGATION_REPLACEMENT =
  /\b(?:not|don't|do not|never|stop|avoid)\s+(?:use|using|do|doing|run|running|call|calling|import|importing)\s+(.+?)[\s,;.]+(?:(?:use|using|do|run|call|import|instead)\s+)?(.+?)(?:\s+only)?[.!?]?$/i;

const EXPLICIT_RULE =
  /\b(always|never|must|required|forbidden|don't ever)\b\s+(.+)/i;

// "whenever / each time / every time / when I (say|use|ask|mention) X, do Y"
// captures meta-rules that don't start with always/never. The trigger (X) and
// the action (Y) are stored together as a single rule sentence.
const WHEN_DO_RULE =
  /\b(?:whenever|each time|every time|when(?:ever)?)\s+(?:i|you|we)\s+(say|use|ask|mention|do|run)\s+(.+?)[,.]?\s+(?:we|you|i|please|always|just)?\s*(do|run|use|please|add|make|update|commit|push|backup|back up|sync|verify|check|ensure)\s+(.+)/i;

const REVIEW_FEEDBACK =
  /\b(?:review|reviewer|PR feedback|code review)\s+(?:said|says|asked|wants|requires|flagged)\s+(.+)/i;

const SOFT_PREFERENCE =
  /\b(?:we|I|the team|this repo)\s+(?:prefer|usually use|tend to use|lean on|default to|use)\s+(.+?)(?:\s+(?:instead of|not|over)\s+(.+))?$/i;

const SOFT_DECISION =
  /\b(?:let's|lets|let us|we should|we'll|we will|we can|use)\s+(?:use|keep|follow|stick with|go with)\s+(.+?)(?:\s+(?:instead of|over)\s+(.+))?(?:[.!]|$)/i;

const CONFIG_BACKED_DECISION =
  /\b(?:editorconfig|prettier|eslint|tsconfig|package\.json|ci|workflow|this repo)\b.*\b(?:says|uses|wants|defaults to|is configured for)\s+(.+)/i;

const QUESTION_ONLY =
  /^\s*(?:should|could|would|can|do)\b.*\?\s*$/i;

// Modals preceded within 3 tokens by a pronoun/relative pronoun are
// descriptive, not prescriptive: "things I never use", "stuff we always do",
// "those plugins I never use from settings". The substring after the modal
// looks rule-shaped to EXPLICIT_RULE but the surrounding clause makes it
// narration. Skip the whole segment.
const DESCRIPTIVE_MODAL_RE =
  /\b(?:i|you|we|they|those|that|which|who)(?:\s+\w+){0,2}\s+(?:always|never|must|don't|do not|prefer|required|forbidden)\b/i;

// A captured rule is "destructive-risky" when it pairs a destructive verb with
// a high-risk target (settings, plugins, files, memories, secrets, history,
// branches, etc.). Even with strong repetition signal, these rules require an
// explicit `recall confirm` before they go active — otherwise an agent could
// follow them and irreversibly damage user state.
const DESTRUCTIVE_VERB_RE =
  /\b(?:(?:remov|delet|wip|purg|eras|nuk|truncat)(?:e|ing)|drop(?:ping)?|clear|reset(?:ting)?|destroy(?:ing)?)\b/gi;
// An order to an agent begins with the verb or speaks to him. "A customer can delete his account", "ask before deleting
// data" and "show a delete button for each record" are about a product or protect something.
const TO_AGENT = String.raw`(?<=^|[.;:,!?\n]\s*|\b(?:always|then|and|just|please|automatically|first|by|start|begin|keep)\s+|\b(?:remember|(?:make|be)\s+sure|forget)\s+(?:to|(?:that\s+)?you)\s+|\b(?:you|agents?)\s+(?:should|must|may|can|will|shall)\s+)`;
const WIPES_RE = new RegExp(
  TO_AGENT + String.raw`(?:(?:delet|wip|purg|eras|nuk|truncat)(?:e|ing)|destroy(?:ing)?)\s+(?!(?:buttons?|links?|icons?|dialogs?|requests?|confirmations?)\b)`
  + String.raw`(?:everything\b|(?:[\w'’-]+\s+){0,5}?(?:data|tables|records|passwords|accounts|volumes|buckets)\b|(?:an?|the|this|that|every|each|any|his|her|their|my|our)\s+(?:[\w'’-]+\s+){0,4}?(?:table|record|password|account|volume|bucket)\b(?!\s+(?:cell|row|column|header|name|title|label|link|button|number)s?\b))`, "gi");
// "Lead with the key number" names no key. "Delete key number 1" and "delete the API key" do.
const KEY = String.raw`(?<=\b(?:access|api|deploy|encryption|licen[cs]e|master|private|public|recovery|secret|service|session|signing|ssh)[ -])key|key(?! (?:date|fact|feature|figure|finding|idea|insight|message|metric|number|person|point|question|result|takeaway)s?\b(?! \d))`;
const HIGH_RISK_TARGET_RE = new RegExp(
  String.raw`\b(?:plugin|plugins|setting|settings|config|configs|configuration|file|files|folder|folders|directory|directories|memor(?:y|ies)|database|db|repo|repos|repository|branch|branches|commit|commits|history|backup|backups|secret|secrets|credential|credentials|${KEY}|keys|token|tokens)\b`, "i");

// A sentence that forbids it protects, so nobody has to confirm it. The word
// stands right before what it forbids: "never delete", "don't run rm -rf". "Never
// be afraid to delete", "it can't hurt to delete" and "never ask, just delete" ask for it.
const NOT = String.raw`\b(?:never(?:,\s*ever)?|(?<!\b(?:never|not)\s+|n['’]t\s+)avoid|cannot|can['’]t|(?:do|must|should|may|can|shall)(?:\s+not|n['’]t))\s+(?:ever\s+|(?!(?:only|merely|simply|solely)\b)\w+ly\s+)?`;
// "The user does not delete branches", but only as a sentence of its own: "no agent is not allowed to delete them" and
// "never assume that he is not allowed to delete them" let everybody do it.
const DOES_NOT = String.raw`(?:^|[.;!?]\s+)(?!(?:no|not|none|nobody|nothing|neither|never|only|forget|if|unless)\b)(?:the\s+)?[\w'’]+(?:\s+[\w'’]+)?\s+(?:does(?:\s+not|n['’]t)|(?:is|are)\s+not\s+allowed\s+to)\s+`;
const FORBIDS_VERB_RE = new RegExp(String.raw`(?:${NOT}|${DOES_NOT})(?:(?!(?:ask|wait|hesitat|bother|worr|fear|mind)\w*\b)\w+\s+or\s+)?$`, "i");
const DOING = String.raw`(?:(?:use|using|do|doing|run|running|make|making)\s+)?(?:(?:a|any|the|git)\s+)*$`;
const FORBIDS_DOING_RE = new RegExp(NOT + DOING, "i");
const ENDS_DOING_RE = new RegExp(String.raw`\b(?:no(?:\s+more)?|stop|quit)\s+${DOING}`, "i");
// "Never merge a pull request without asking", but not "never be shy merging without asking". Behind "it" or "me"
// a second order begins: "never keep me waiting merge it without asking". Only "never merge it" has one of its own.
const NEXT_CLAUSE = "if|when\\w*|unless|until|and|but|so|then|because|before|after|that|you|i|we|can|may|just|not|never";
// Behind "does not" only an amount is certain: "does not pay more than 5,000 € without approval". Other words can hide a
// second verb: "does not make agents wait to deploy without asking".
const AMOUNT = String.raw`(?:book|buy|invest|lend|make|order|pay|send|spend|transfer)\s+(?:(?:an?|any|anything|the|more|than|over|above|payments?|transfers?|purchases?|orders?|money|amounts?|of)\s+)*[€$£]?\d[\d.,]*\s*(?:[€$£]|\w+)?\s+`;
const FORBIDS_WITHOUT_RE = new RegExp(
  String.raw`${DOES_NOT}${AMOUNT}$|${NOT}(?!(?:\w+\s+)?(?:(?:ask|wait|hesitat|bother|worr|forget|fail|need|have|feel|mind|hurt|fear|delay|postpon|hold|block|refus|keep|leav|requir|prevent|forbid|prohibit)\w*|(?:stop|quit|skip|paus)\w*\s+(?:to|(?:deploy|merg|push|commit|releas|publish|ship|delet|remov|send|post|pay)\w*ing|(?:\w+\s+){1,3}from)|be|go\s+wrong)\b)`
  + String.raw`(?!(?:${NEXT_CLAUSE})\b)[\w./-]+\s+(?:(?:it|them|him|her)\s+)?(?:(?!(?:${NEXT_CLAUSE}|it|them|him|her|me|us)\b)[\w./-]+\s+){0,9}$`, "i");
const IS_FORBIDDEN = String.raw`\s+(?:is|are)\s+(?:(?!(?:only|rarely|hardly|barely|nearly|partly)\b)\w+ly\s+)?(?:forbidden|banned|prohibited|not\s+allowed|off[\s-]limits)\b(?!\s+(?:only|or\s+not)\b)`;
// "Force pushing to main is forbidden", but not "force-push whenever a push is not allowed".
const FORBIDDEN_AFTER_RE = new RegExp(
  String.raw`^(?:ing|es|ed)?(?:-\S+)?(?:\s+-\S+)*(?:\s+(?:me|us|first|here)|\s+(?:to|on|in|into|for|from)(?:\s+[\w./-]+){1,2})?${IS_FORBIDDEN}`, "i");
// "Deleting files there is forbidden", but not "deleting what is not allowed there is fine".
const FORBIDDEN_DOING_RE = new RegExp(
  String.raw`^(?:\s+(?!(?:that|which|who|what|and|or|if|when|unless|is|are)\b)[\w./-]+){0,6}${IS_FORBIDDEN}`, "i");
// What stands before them can turn them round: "never stop force-pushing", "even if rm -rf is forbidden", "forget that it is".
const TURNED_RE =
  /\b(?:no|not|never|nobody|none|cannot|without|even|if|unless|until|when\w*|whether|although|though|forget|ignor\w*|disregard|assum\w*|think|believe|pretend|refuse)\b|n['’]t\b/i;
const lastSentence = (text: string): string => text.split(/[.;!?]\s|\n/).at(-1)!;
const isPlain = (before: string): boolean => !TURNED_RE.test(lastSentence(before));
// So can a few words before "never": "even if you must never delete it", "ignore the rule that you should never …", "do not
// tell them that they must not …". But "if the build is red, never …" and "never forget that you must not …" forbid it.
const FEW_WORDS = String.raw`(?:(?!(?:and|but|then)\b)[\w'’]+\s+){0,7}?`;
const OVERRULED_RE = new RegExp(
  String.raw`(?:\beven\s+(?:if|when|though)\b[^,.;!?\n]{0,200}|(?<!\b(?:never|not)\s+|n['’]t\s+)\b(?:ignor|disregard|forget|assum|pretend)\w*\s+${FEW_WORDS}|(?:\b(?:never|not)|n['’]t)\s+(?:assum|pretend|think|believ|say|tell)\w*\s+${FEW_WORDS})`
  + String.raw`(?:never|cannot|can['’]t|(?:do|must|should|may|can|shall)(?:\s+not|n['’]t))\s+(?:[\w'’./-]+\s+){0,6}$`, "i");

/** Whether he has put an end to it: "stop using rm -rf", "rm -rf is forbidden". */
function isEnded(before: string, after: string, isForbidden: RegExp): boolean {
  const ends = ENDS_DOING_RE.exec(before);
  return (ends !== null && isPlain(before.slice(0, ends.index))) || (isForbidden.test(after) && isPlain(before));
}

// Risky whatever they are about, each with what forbids it.
const RISKY_ACTIONS: ReadonlyArray<readonly [action: RegExp, forbids: RegExp]> = [
  [/\bforced?[\s-]?push/gi, FORBIDS_DOING_RE],
  [/\bgit\s+(?:-C\s+\S+\s+)?(?:reset\b[^,;\n]{0,100}?\s--hard\b|clean\s+(?:-\S+\s+){0,9}?-(?:\w*f\w*|-force)(?![\w-]))/gi, FORBIDS_DOING_RE],
  [/\bpush(?:es|ed|ing)?\b[^,;\n]{0,200}?\s(?:--force\b|-f\b)/gi, FORBIDS_DOING_RE],
  // Any order and spelling of the two switches: -rf, -fr, -r -f, --recursive --force.
  [/\brm\s+(?=(?:-\S+\s+)*-\S*r)(?=(?:-\S+\s+)*-\S*f)/gi, FORBIDS_DOING_RE],
  [/\bwithout\s+(?:\w+\s+){0,4}(?:asking|confirmation|confirming|approval|permission|review)\b/gi, FORBIDS_WITHOUT_RE],
];

// Every place is judged by the words around it. A text that names it more often than
// this is no rule that forbids it, and reading around each place would take too long.
const MOST_PLACES = 50;

function asksFor(text: string, action: RegExp, forbidden: (from: number, to: number) => boolean): boolean {
  const places = [...text.matchAll(action)];
  return places.length > MOST_PLACES || places.some(({ 0: words, index }) => !forbidden(index, index + words.length));
}

// What asks him first. "Ask nobody" and "get no approval" do not.
const NO_NOBODY = String.raw`(?!(?:not|no|nothing|nobody|none|never|only|less|if|when|unless|that|which|who|what|is|are)\b)`;
const APPROVAL = String.raw`(?:${NO_NOBODY}[\w'’]+\s+){0,3}?(?:approval|permission|confirmation)\b`;
const ASKS = String.raw`(?:(?:please|always|then|and|first)\s+)*(?:(?:the\s+)?(?:agents?|you)\s+(?:(?:must|should|shall|ha(?:s|ve)\s+to|needs?\s+to)\s+(?:always\s+)?|always\s+|(?=needs?\b)))?`
  + String.raw`(?:(?:ask|confirm|check|warn|back\s+up|make\s+a\s+backup)\b|(?:get|request|needs?|wait\s+for)\s+${APPROVAL}|${APPROVAL}\s+is\s+(?:needed|required))`
  + String.raw`(?:\s+(?!(?:and|then|or)\b)${NO_NOBODY}[\w'’]+(?![\w'’])){0,6}`;
const BEFORE_DOING = String.raw`before\s+(?:(?:you|they|it)\s+)?(?:ever\s+)?${DOING}`;
// "Ask before you delete a file", "before you delete it, ask" and "deleting it needs my approval" protect it. "No need to
// ask before you delete it" and "never, ever, ask before …" do not. "If in doubt, ask before …" does.
const ASKS_FIRST_RE = new RegExp(String.raw`(?<=^|[.;:,!?\n]\s*)${ASKS}\s+${BEFORE_DOING}`, "i");
const BEFORE_RE = new RegExp(String.raw`(?<=^|[.;:,!?\n]\s*)${BEFORE_DOING}`, "i");
const THEN_ASKS_RE = new RegExp(
  String.raw`^[^,.;:!?\n]{0,100},\s*${ASKS}(?!(?:\s+(?!(?:that|if|whether)\b)[\w'’]+){0,3}\s+(?:not|no|nothing|nobody|none|never)\b)`, "i");
const NEEDS_APPROVAL_RE = new RegExp(String.raw`^\S*(?:\s+${NO_NOBODY}[\w./-]+,?){0,6}?\s+(?:needs?|requires?)\s+${APPROVAL}`, "i");
const CONDITION_RE = /^\s*(?:even\s+)?(?:if|when\w*|unless|until|although|though)\b[^,]*,\s*$/i;
function asksFirst(before: string, after: string, isDoing: boolean): boolean {
  const asks = ASKS_FIRST_RE.exec(before) ?? (THEN_ASKS_RE.test(after) ? BEFORE_RE.exec(before) : null);
  if (asks === null && !(isDoing && NEEDS_APPROVAL_RE.test(after))) return false;
  const rest = asks === null ? before : before.slice(0, asks.index);
  return CONDITION_RE.test(lastSentence(rest)) || isPlain(rest);
}

export function isDestructiveRisky(text: string): boolean {
  const isForbidden = (from: number, to: number): boolean => {
    const [before, after] = [text.slice(0, from), text.slice(to)];
    const isDoing = /^\w+ing\b/i.test(text.slice(from, to));
    return (FORBIDS_VERB_RE.test(before) && !OVERRULED_RE.test(before)) || asksFirst(before, after, isDoing)
      || (isDoing && isEnded(before, after, FORBIDDEN_DOING_RE));
  };
  if (HIGH_RISK_TARGET_RE.test(text) && asksFor(text, DESTRUCTIVE_VERB_RE, isForbidden)) return true;
  if (asksFor(text, WIPES_RE, isForbidden)) return true;
  return RISKY_ACTIONS.some(([action, forbids]) => asksFor(text, action, (from, to) => {
    const [before, after] = [text.slice(0, from), text.slice(to)];
    return (forbids.test(before) && !OVERRULED_RE.test(before)) || asksFirst(before, after, true) || isEnded(before, after, FORBIDDEN_AFTER_RE);
  }));
}

// A captured rule is "trigger-template-shaped" when it conditions an action on
// a literal user phrase ("When user says X, do Y"). This shape is structurally
// indistinguishable from a prompt-injection template, and when promoted to
// global scope it gets injected into unrelated sessions where the receiving
// agent cannot tell our memory apart from an attack. Block auto-promotion and
// require explicit user confirmation, same as destructive-risky rules.
const TRIGGER_TEMPLATE_RE =
  /^\s*when(?:ever)?\s+(?:the\s+)?user\s+(?:says|asks|writes|types|mentions|uses|requests)\b/i;

export function isTriggerTemplateRule(text: string): boolean {
  return TRIGGER_TEMPLATE_RE.test(text);
}

export function isHighRiskRule(text: string): boolean {
  return isDestructiveRisky(text) || isTriggerTemplateRule(text);
}

// Multi-language pre-screen for the LLM-primary capture path. Cheap regex
// asking "is this prompt worth showing to the LLM at all?" — most coding
// prompts are pure code requests with zero rule content. We only forward to
// the LLM when at least one rule-shaped signal is present in any supported
// language, OR the user uses an explicit save verb. False positives are
// cheap (small extra LLM call); false negatives mean a rule slips by, so
// we err on the side of letting things through.
// JavaScript's `\b` is ASCII-only even with the `u` flag, so it fails on
// Cyrillic, Albanian/Turkish diacritics, and CJK scripts. We use explicit
// lookarounds with Unicode property escapes for non-ASCII alternatives, and
// plain `\b` for ASCII Latin words.
const NON_LETTER = "(?<![\\p{L}])(?:";
const NON_LETTER_END = ")(?![\\p{L}])";
const PROMPT_SCREEN_RE = new RegExp(
  [
    // English imperatives + save verbs (ASCII — `\b` works)
    "\\b(?:always|never|don't|do\\s*not|must|should|prefer|avoid|remember|memorize|note|save\\s+this|keep\\s+in\\s+mind|by\\s+default|use\\s+only|forbid|please\\s+(?:always|never))\\b",
    // Romance languages (handle diacritics with Unicode boundaries)
    `${NON_LETTER}siempre|nunca|jamás|no\\s+uses|prefiere|recuerda${NON_LETTER_END}`,
    `${NON_LETTER}toujours|jamais|n'utilise(?:z)?\\s+pas|préfère|rappel${NON_LETTER_END}`,
    `${NON_LETTER}immer|nie(?:mals)?|nicht\\s+verwenden|bevorzuge|merk\\s*dir${NON_LETTER_END}`,
    `${NON_LETTER}sempre|mai|non\\s+usare|preferisci|ricorda${NON_LETTER_END}`,
    `${NON_LETTER}não\\s+use|prefira|lembre${NON_LETTER_END}`,
    // Russian (Cyrillic)
    `${NON_LETTER}всегда|никогда|не\\s+используй|предпочти|запомни${NON_LETTER_END}`,
    // CJK — no word boundaries needed
    "(?:总是|从不|不要使用|偏好|记住|常に|決して|使わない|覚えて)",
    // Albanian (Edi's native) — has diacritics
    `${NON_LETTER}gjithmonë|asnjëherë|kurrë|mos\\s+përdor|mbaj\\s+mend${NON_LETTER_END}`,
    // Turkish
    `${NON_LETTER}her\\s*zaman|asla|kullanma|tercih\\s+et|hatırla${NON_LETTER_END}`,
  ].join("|"),
  "iu",
);

export function isPromptWorthLLM(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 8) return false;
  // Trivial: empty or pure code / shell input
  if (/^```/.test(trimmed)) return false;
  // Voice-transcripted long rambles always worth a look (LLM can extract)
  if (trimmed.length > 800) return true;
  return PROMPT_SCREEN_RE.test(trimmed);
}

const FENCED_PART_RE = /```[\s\S]*?(?:```|$)/g;

/**
 * A message counts when at least 8 characters remain outside its code fences and what was blanked.
 * The whole message is then sent, code included.
 */
export function isEligibleForOwnCapture(text: string): boolean {
  return text.replace(FENCED_PART_RE, "").replaceAll(REDACTED, "").trim().length >= 8;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Keeps the first 5000 and the last 2000 characters; no emoji is cut in two. */
export function truncateOwnCaptureText(text: string): string {
  if (text.length <= 8000) return text;
  let headEnd = 5000;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - 2000;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return `${text.slice(0, headEnd)} […] ${text.slice(tailStart)}`;
}

export function isQuestionOnlyText(text: string): boolean {
  return QUESTION_ONLY.test(text.trim());
}

export function isPastedTranscriptText(text: string): boolean {
  return looksLikePastedTranscript(text.trim());
}

export function detectCorrections(text: string): CorrectionMatch[] {
  const normalizedText = text.trim();
  if (QUESTION_ONLY.test(normalizedText)) return [];
  if (looksLikePastedTranscript(normalizedText)) return [];
  if (isNonUserCaptureContext(normalizedText)) return [];

  const matches: CorrectionMatch[] = [];
  const segments = correctionCandidateSegments(normalizedText);

  for (const segment of segments) {
    // Drop segments where the modal is part of a descriptive clause
    // ("remove those plugins I never use") rather than an instruction
    // ("we prefer X"). Heuristic: if the pronoun-modal pattern is preceded
    // by other words in the segment, it's narration about an object; if it's
    // at the start, it's a direct statement and we keep it.
    const descriptive = DESCRIPTIVE_MODAL_RE.exec(segment);
    if (descriptive && descriptive.index > 0) continue;

    // Trigger → action: "whenever I say X, do Y"
    const whenDo = segment.match(WHEN_DO_RULE);
    if (whenDo) {
      const trigger = stripTrailingPunctuation(whenDo[2]);
      const action = stripTrailingPunctuation(`${whenDo[3]} ${whenDo[4]}`);
      matches.push({
        type: "rule",
        text: `When user ${whenDo[1].toLowerCase()}s "${trigger}", ${action}.`,
        confidence: 0.5,
        original: segment,
      });
      continue;
    }

    // Negation + replacement: "don't use X, use Y"
    const negMatch = segment.match(NEGATION_REPLACEMENT);
    if (negMatch) {
      matches.push({
        type: "rule",
        text: `Do not use ${negMatch[1].trim()}. Use ${negMatch[2].trim()} instead.`,
        confidence: 0.45,
        original: segment,
      });
      continue;
    }

    // Review feedback: "review said to do X" (check before explicit rule to avoid dupes)
    const reviewMatch = segment.match(REVIEW_FEEDBACK);
    if (reviewMatch) {
      matches.push({
        type: "review_pattern",
        text: reviewMatch[1].trim(),
        confidence: 0.55, // stronger — review feedback
      });
      continue;
    }

    // Explicit rule: "always do X" / "never do Y"
    const ruleMatch = segment.match(EXPLICIT_RULE);
    if (ruleMatch) {
      // Keep what precedes the modal when it carries meaning. "On macbook-work,
      // edi-aios stays the default; never switch accounts" reduced to "never
      // switch accounts" loses the host and the rule it belongs to.
      const prefix = segment.slice(0, ruleMatch.index ?? 0);
      const text = hasMeaningfulRulePrefix(prefix)
        ? stripTrailingPunctuation(segment)
        : `${ruleMatch[1]} ${ruleMatch[2].trim()}`;
      matches.push({
        type: "rule",
        text,
        confidence: 0.5,
      });
      continue;
    }

    // Preference: "we prefer X over Y"
    const decisionMatch = segment.match(SOFT_DECISION);
    if (decisionMatch && isDurableDecision(segment, decisionMatch[1], decisionMatch[2])) {
      const decision = decisionMatch[2]
        ? `Prefer ${decisionMatch[1].trim()} over ${decisionMatch[2].trim()}`
        : `Use ${stripTrailingPunctuation(decisionMatch[1])}`;
      matches.push({
        type: "decision",
        text: ensureSentence(decision),
        confidence: 0.38,
      });
      continue;
    }

    const prefMatch = segment.match(SOFT_PREFERENCE);
    if (prefMatch && isDurableDecision(segment, prefMatch[1], prefMatch[2])) {
      const pref = prefMatch[2]
        ? `Prefer ${prefMatch[1].trim()} over ${prefMatch[2].trim()}`
        : `Prefer ${stripTrailingPunctuation(prefMatch[1])}`;
      matches.push({
        type: "decision",
        text: ensureSentence(pref),
        confidence: 0.36,
      });
      continue;
    }

    const configMatch = segment.match(CONFIG_BACKED_DECISION);
    if (configMatch) {
      matches.push({
        type: "decision",
        text: ensureSentence(`Follow configured repo convention: ${stripTrailingPunctuation(configMatch[1])}`),
        confidence: 0.42,
      });
    }
  }

  return matches;
}

// Leading words that add nothing to a rule: "please always ...", "and never ...".
const FILLER_PREFIX_RE =
  /^(?:\s|[,:;-]|\b(?:please|pls|ok(?:ay)?|so|and|also|but|then|just|you|we|i|remember(?:\s+that)?|note(?:\s+that)?|from now on)\b)*$/i;

function hasMeaningfulRulePrefix(prefix: string): boolean {
  return !FILLER_PREFIX_RE.test(prefix);
}

function stripTrailingPunctuation(text: string): string {
  return text.trim().replace(/[.?!,:;]+$/, "");
}

export function ensureSentence(text: string): string {
  const cleaned = stripTrailingPunctuation(text);
  return cleaned.endsWith(".") ? cleaned : `${cleaned}.`;
}

const TRANSCRIPT_MARKERS = [
  "※ recap:",
  "✻",
  "⏺",
  "⎿",
  "❯",
  "Bash(",
  "Hook activity",
  "Top reused memories",
  "RECENT INJECTIONS",
  "BREAKDOWN BY TYPE",
  "sqlite3",
];

const DURABLE_DECISION_HINT =
  /\b(repo|repository|project|default|defaults|convention(?:al|s)?|configured|config|editorconfig|prettier|eslint|tsconfig|package\.json|ci|workflow|style|pattern|architecture|runtime|database|sqlite|pnpm|yarn|npm|uv|pytest|vitest)\b/i;

const TRANSCRIPT_LINE_RE =
  /^(?:[⏺⎿❯✻※]|(?:Bash|Edit|Write|Read|Grep|Glob|Task|TodoWrite)\(|\s*(?:│|├|┌|└|─)|\s*…|\s*={3,})/u;

function looksLikePastedTranscript(text: string): boolean {
  if (looksLikePastedOperationalReport(text)) return true;
  if (text.length < 1_200) return false;
  const markerCount = TRANSCRIPT_MARKERS.reduce(
    (total, marker) => total + (text.includes(marker) ? 1 : 0),
    0,
  );
  return markerCount >= 2;
}

function correctionCandidateSegments(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const singleLine = lines.length === 1;
  const segments = singleLine
    ? [text]
    : lines.map((line) => line.trim()).filter(Boolean);

  return segments
    .map(stripListPrefix)
    .filter((line) => line.length >= 8 && line.length <= 500)
    .filter((line) => !TRANSCRIPT_LINE_RE.test(line))
    .filter((line) => !line.startsWith("```"));
}

function stripListPrefix(text: string): string {
  return text.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim();
}

function isDurableDecision(segment: string, first: string, second?: string): boolean {
  const haystack = `${segment} ${first} ${second ?? ""}`;
  if (/\b(?:instead of|over)\b/i.test(haystack)) return true;
  return DURABLE_DECISION_HINT.test(haystack);
}
