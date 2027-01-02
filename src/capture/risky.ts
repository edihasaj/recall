// A captured rule is "destructive-risky" when it pairs a destructive verb with
// a high-risk target (settings, plugins, files, memories, secrets, history,
// branches, etc.). Even with strong repetition signal, these rules require an
// explicit `recall confirm` before they go active — otherwise an agent could
// follow them and irreversibly damage user state.
const DESTRUCTIVE_VERB_RE =
  /\b(?:(?:remov|delet|wip|purg|eras|nuk|truncat)(?:e|ing)|drop(?:ping)?|clear|reset(?:ting)?|destroy(?:ing)?)\b/gi;
// An order to an agent begins with the verb or speaks to him. "A customer can delete his account", "ask before deleting
// data" and "show a delete button for each record" are about a product or protect something.
const ORDER = String.raw`(?:^|[.;:,!?\n—]\s?)(?:(?:\w+ly|instead|now)\s+(?!\w+ing\b))?|\b(?:always|then|and|just|please|automatically|first|by|start|begin|keep)\s+|\b(?:remember|(?:make|be)\s+sure|forget)\s+(?:to|(?:that\s+)?you)\s+|\b(?:you|agents?)\s+(?:should|must|may|can|will|shall|(?:ha(?:s|ve)|needs?|(?:is|are)\s+(?:allowed|free|welcome))\s+to)\s+|\b(?:feel\s+free|hesitate|be\s+afraid)\s+to\s+`;
// "You can use a script to delete …" is one too, and "in staging it is safe to delete …", but not "ask if it is safe to delete …".
const TO_AGENT = String.raw`(?<=(?:${ORDER})(?:(?:use|run|call)\s+(?:[\w./-]+\s+){1,4}?to\s+)?|(?<!\b(?:if|whether|when\w*|that|until|unless|assume|ask|check|confirm|sure)\s+)\bit(?:\s+is|['’]s)\s+(?:safe|fine|ok(?:ay)?|good|best|better)\s+to\s+)`;
const WIPES_RE = new RegExp(
  TO_AGENT + String.raw`(?:(?:delet|wip|purg|eras|nuk|truncat)(?:e|ing)|destroy(?:ing)?)\s+(?!(?:buttons?|links?|icons?|dialogs?|requests?|confirmations?)\b)`
  + String.raw`(?:everything\b|(?:[\w'’-]+\s+){0,5}?(?:data|tables|records|passwords|accounts|volumes|buckets)\b|(?:[\w'’-]+\s+){1,5}?(?:table|record|password|account|volume|bucket)\b(?!\s+(?:cell|row|column|header|name|title|label|link|button|number)s?\b)`
  + String.raw`|(?:table|record|password|account|volume|bucket)\s+(?:before|after|when)\b)`, "gi");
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
const NEXT_CLAUSE = String.raw`if|when\w*|unless|until|and(?!\s+(?:the|an?|any|all|every|each|other|my|our|his|her|their)\b)|but|so|then|because|before|after|that|you|i|we|can|may|just|not|never`;
// A word with all that can stand in it: "5,000", "€", "O'Neill's", "\"Hani\"", "page/shop.ts".
const WORD = String.raw`(?:[^\s.,;:!?—]|[.,:](?=\S))+`;
// Behind "does not" only an amount is certain: "does not pay more than 5,000 € without approval". Other words can hide a
// second verb: "does not make agents wait to deploy without asking".
const AMOUNT = String.raw`(?:book|buy|invest|lend|make|order|pay|send|spend|transfer)\s+(?:(?:an?|any|anything|the|more|than|over|above|payments?|transfers?|purchases?|orders?|money|amounts?|of)\s+)*[€$£]?\d[\d.,]*\s*(?:[€$£]|\w+)?\s+`;
const FORBIDS_WITHOUT_RE = new RegExp(
  String.raw`${DOES_NOT}${AMOUNT}$|${NOT}(?!(?:\w+\s+)?(?:(?:ask|wait|hesitat|bother|worr|forget|fail|need|have|feel|mind|hurt|fear|delay|postpon|hold|block|refus|keep|leav|requir|prevent|forbid|prohibit)\w*|(?:stop|quit|skip|paus)\w*\s+(?:to|(?:deploy|merg|push|commit|releas|publish|ship|delet|remov|send|post|pay)\w*ing|(?:\w+\s+){1,3}from)|be|go\s+wrong)\b)`
  + String.raw`(?!(?:${NEXT_CLAUSE})\b)${WORD}\s+(?:(?:it|them|him|her)\s+)?(?:(?!(?:${NEXT_CLAUSE}|it|them|him|her|me|us)\b)${WORD}\s+){0,9}$`, "i");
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
// So can a few words before "never": "even if you must never delete it, do it", "ignore the rule that you should never …",
// "do not tell them that they must not …". But "if the build is red, never …" and "never forget that you must not …" forbid it.
const FEW_WORDS = String.raw`(?:(?!(?:and|but|then)\b)[\w'’]+:?\s+){0,7}?`;
const FORBIDDING = String.raw`["“”„«]?(?:never|avoid|cannot|can['’]t|(?:do|must|should|may|can|shall)(?:\s+not|n['’]t))\s+(?:[\w'’./-]+\s+){0,6}$`;
const OVERRULED_RE = new RegExp(
  String.raw`(?:(?<!\b(?:never|not)(?:,?\s+ever)?\s+|n['’]t\s+)\b(?:ignor|disregard|forget|assum|pretend)|(?:\b(?:never|not)|n['’]t)\s+(?:assum|pretend|think|believ|say|tell))\w*\s+${FEW_WORDS}${FORBIDDING}`, "i");
const EVEN_RE = new RegExp(String.raw`\beven\s+(?:if|when|though)\b[^,.;!?\n]{0,200}\b${FORBIDDING}`, "i");
// "…, do it", "— go ahead", "; I allow it", but not "…, because it rewrites the history" and "— archive them instead".
const DO_IT_RE = /^[^.;!?\n]*?[,;—]\s*(?:(?:just|please|still|then|i|we)\s+){0,3}(?:(?:do|run|delete|remove|force|push|deploy|merge|allow|want|permit)\s+(?:it|them|so|that)\b|go\s+ahead|proceed|continue)/i;
const isOverruled = (before: string, after: string): boolean => OVERRULED_RE.test(before) || (EVEN_RE.test(before) && DO_IT_RE.test(after));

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
const BEGINS = String.raw`(?<=^|[.;:,!?\n—]\s?)`;
const BEFORE_DOING = String.raw`before\s+(?:(?:you|they|it)\s+)?(?:ever\s+)?${DOING}`;
// "Ask before you delete a file", "before you delete it, ask" and "deleting it needs my approval" protect it. "No need to
// ask before you delete it" and "never, ever, ask before …" do not. "If in doubt, ask before …" does.
const ASKS_FIRST_RE = new RegExp(String.raw`${BEGINS}${ASKS}\s+${BEFORE_DOING}`, "i");
const BEFORE_RE = new RegExp(String.raw`${BEGINS}${BEFORE_DOING}`, "i");
const THEN_ASKS_RE = new RegExp(
  String.raw`^[^,.;:!?\n]{0,100},\s*${ASKS}(?!(?:\s+(?!(?:that|if|whether)\b)[\w'’]+){0,3}\s+(?:not|no|nothing|nobody|none|never|less|only)\b)`, "i");
const NEEDS_APPROVAL_RE = new RegExp(
  String.raw`^[\w-]+(?:\s+${NO_NOBODY}${WORD}){0,6}?\s+(?:needs?|requires?)\s+${APPROVAL}(?!\s+(?:only|or\s+not|if|when|unless)\b)`, "i");
const RUNNING_RE = new RegExp(String.raw`${BEGINS}(?:running|using)\s+(?:(?:a|the)\s+)?$`, "i");
const COMMAND_NEEDS_RE = /^(?:git\s+\w+|rm)(?:\s+-\S+)+\s+(?:needs?|requires?)\b/i;
const CONDITION_RE = /^\s*(?:even\s+)?(?:if|when\w*|although|though)\b[^,]*,\s*$/i;
// "Ask before you delete a file, but old ones are fine", "… only on Fridays": the rest needs no question. "No exceptions", "the
// only backup", "but always keep a copy" and "wait until I confirm" say nothing like that.
const ONLY_PARTLY_RE = /\b(?:but(?!\s+(?:always|also|ask|keep|still|first|be|tell|make)\b)|(?<!\b(?:no|without(?:\s+any)?)\s+)except\w*|(?<!\b(?:the|an?|my|our|not|read)[\s-])only(?!\s+(?:i|we|he|she|the\s+user)\b)|unless|(?<!\bwait\s+)until(?!\s+(?:i|we|he|she|they|you|the\s+user)\b)|apart\s+from|other\s+than)\b/i;

/** "Deleting files needs approval", "running rm -rf needs approval". In "force-push, a release needs approval" something else does. */
function needsApproval(before: string, text: string): boolean {
  const isDoing = RUNNING_RE.test(before) || (/(?:^|[.;:,!?\n—]\s?)$/.test(before) && (/^(?:force )?\S*ing\b/i.test(text) || COMMAND_NEEDS_RE.test(text)));
  return isDoing && NEEDS_APPROVAL_RE.test(text);
}

function asksFirst(text: string, from: number, to: number): boolean {
  const before = text.slice(0, from);
  const asks = ASKS_FIRST_RE.exec(before) ?? (THEN_ASKS_RE.test(text.slice(to)) ? BEFORE_RE.exec(before) : null);
  if (asks === null && !needsApproval(before, text.slice(from))) return false;
  const rest = asks === null ? before : before.slice(0, asks.index);
  if (ONLY_PARTLY_RE.test(`${lastSentence(rest)} ${text.slice(to).split(/[.;!?]\s|\n/, 1)}`)) return false;
  return CONDITION_RE.test(lastSentence(rest)) || isPlain(rest);
}

/**
 * One blank between two words and no sign of a list, so that "- delete it" begins a sentence and a long gap takes no time.
 * Letters have no accents, and a name is one word: the "i" of "Hani i Drinit" is not the user, and "the May invoice" is a month.
 */
const evened = (text: string): string => text.trim().normalize("NFD").replace(/\p{M}/gu, "")
  .replace(/\s+/g, (gap) => (gap.includes("\n") ? "\n" : " ")).replace(/^(?:[-*•–—]|\d+[.)]) /gm, "").replace(/ [-–]{1,2} /g, " — ")
  .replace(/(?<=\p{Lu}[\p{L}'’]{0,40}) (i|e) (?=\p{Lu})/gu, "-$1-").replace(/(?<=\w )May\b/g, "Mai");

export function isDestructiveRisky(said: string): boolean {
  const text = evened(said);
  const isForbidden = (from: number, to: number, forbids: RegExp, ends: RegExp | null): boolean => {
    const [before, after] = [text.slice(0, from), text.slice(to)];
    return (forbids.test(before) && !isOverruled(before, after)) || asksFirst(text, from, to) || (ends !== null && isEnded(before, after, ends));
  };
  const isVerbForbidden = (from: number, to: number): boolean =>
    isForbidden(from, to, FORBIDS_VERB_RE, /^\w+ing\b/i.test(text.slice(from, to)) ? FORBIDDEN_DOING_RE : null);
  if (HIGH_RISK_TARGET_RE.test(text) && asksFor(text, DESTRUCTIVE_VERB_RE, isVerbForbidden)) return true;
  if (asksFor(text, WIPES_RE, isVerbForbidden)) return true;
  return RISKY_ACTIONS.some(([action, forbids]) => asksFor(text, action, (from, to) => isForbidden(from, to, forbids, FORBIDDEN_AFTER_RE)));
}
