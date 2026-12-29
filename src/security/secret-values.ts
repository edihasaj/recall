import { BESIDE_NOUNS, USER_NAMES, plainForm, wordList } from "./secret-words.js";

/** Decides whether one word is a password, PIN or key, or only says something about one. */

const SIGN = /[!@#$%^&*+=?~|§€£]/;
/** Signs that no file, address or formula has inside a name. */
const PASSWORD_SIGN = /[!#$%^&*?§€£]/;
const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;

/** What stands after "the password is" and is no password. */
const DESCRIBING = wordList(
  "required optional needed missing wrong right correct incorrect set unset empty blank expired valid invalid public private",
  "shared same different unique random default temporary permanent known unknown stored saved kept located available unavailable",
  "secure insecure safe unsafe strong weak strict simple complex short long longer shorter easy hard old older new newer ready done",
  "fine good bad okay visible hidden secret sensitive confidential numeric alphanumeric static dynamic automatic manual mandatory",
  "obsolete deprecated gone lost leaked active inactive nowhere elsewhere everywhere there here somewhere mine yours ours theirs hers",
  "present absent this that these those none nothing something everything anything someone user username email mail hardcoded plaintext plain",
  "personal local remote global free full first last next enough important critical essential crucial useless pointless working",
  "broken down live dead back alone only never always often sometimes also both either neither more less much many most least",
  "anywhere altogether entirely locally globally interactively properly sparingly manually automatically",
  "still already again soon later today tomorrow daily weekly monthly yearly part pending expiring identical similar equal",
  "string text varchar char boolean bool number integer null undefined true false object array bytes uuid self value values input",
  "data props args config configuration prompt getpass process function const secrets password passwords token tokens login vault",
  "credentials name names bitwarden lastpass dashlane keychain keeper okta keycloak github gitlab with from into onto over under",
  "inside outside gabim gati bosh njesoj njejte opsional privat publik sekret ketu aty atje jone jona juaj vetem gjithmone kurre",
  "editor viewer owner member moderator manager author reader writer staff customer client",
  "asnjehere obligativ perhershem perkohshem falsch richtig erforderlich notig geheim gleich todo tbd tba",
);
/** "rotated", "readable", "ndryshuar", "detyrueshem". */
const DESCRIBING_END = /(?:.{3}ed|.{3}[ai]ble|.{2}uar|.{3}shem|.{3}shme|.{3}lich)$/;

/** Words that make a sentence: "the password is kept only inside the vault". */
const SENTENCE = wordList(
  "the a an in on at of for to by is are was were be been as if with from not no never only when while until before after than then",
  "that this it its we you he she they my our your his her their and or but so because per every each all any both same other via",
  "through under over into onto out up down off about between during without within inside outside against across behind please must",
  "since unless whenever wherever though although whether rather",
  "should can could will would may might do does did has have had very too also just here there now later again once twice",
  "kept sent known held set shown part e i te ne me nga qe se nuk nje dhe ose po ka kemi eshte osht jane do duhet edhe",
);

/** "base64-encoded", "case-sensitive", "128k-wide". */
const COMPOUND_END = wordList(
  "only wide less free safe sensitive insensitive specific like style long side aware compatible dependent independent first",
  "agnostic lived bound proof sized in out up off level length bit byte digit character day hour minute second week month year",
);
const COMPOUND_START = wordList(
  "per non multi single one two three all self auto pre re un cross sub semi read write case time short long site app user env",
  "team role host world machine human not never always end hard plain",
);

/** Techniques and products with a digit in the name. */
const TECHNIQUES = wordList(
  "sha1 sha224 sha256 sha384 sha512 sha256sum sha512sum md5 md5sum base32 base58 base64 base64url argon2 argon2i argon2d argon2id",
  "pbkdf2 aes128 aes192 aes256 rsa2048 rsa4096 ed25519 x25519 curve25519 secp256k1 secp256r1 p256 p256dh p384 es256 es384 es512",
  "hs256 hs384 hs512 rs256 rs384 rs512 ps256 oauth1 oauth2 saml2 utf8 utf8mb4 utf16 uuid4 uuid7 uuidv4 uuidv7 http2 http3 ipv4",
  "ipv6 1password auth0 k8s web3 keepass2 fido2 u2f log4j i18n l10n a11y",
);
const PRODUCT_VERSION = new RegExp(
  "^(?:node|nodejs|python|php|java|jdk|ruby|go|rust|postgres|postgresql|mysql|mariadb|redis|ubuntu|debian|alpine|windows|macos|ios"
  + "|ipados|android|swift|react|vue|angular|next|nuxt|vite|tailwind|gpt|claude|gemini|gemma|qwen|llama|opus|sonnet|haiku|mistral"
  + "|glm|kimi|chrome|safari|firefox|iphone|ipad|pixel|bcrypt|zxcvbn)[-.]?\\d{1,3}(?:\\.\\d+)*(?:[-:][\\w.]+)*$",
);
/** "phase2", "server12": things that are counted. */
const COUNTED = new RegExp(
  "^(?:phase|step|stage|version|release|sprint|part|page|chapter|section|team|room|area|studio|mac|server|staging|prod|dev|web|app|api"
  + "|db|box|worker|host|vm|project|build|issue|ticket|pr|order|item|line|row|case|task|run|job|day|week|month|year|item)[-_.]?\\d{1,4}$",
);
const NUMBER_WITH_UNIT =
  /^[v~^<>=≥≤]*\d+(?:[.,:x-]\d+)*(?:ms|s|m|h|d|w|y|k|kk|kb|mb|gb|tb|kib|mib|gib|px|pt|x|%|st|nd|rd|th|am|pm|min|mins|sec|secs|hrs|bit|bits|byte|bytes)?$/i;
const PLACEHOLDER = /^(?:\$\{?(?:[A-Z_][A-Z0-9_]*|[a-z_]+)\}?|<[^<>]*>|\{\{?[^{}]*\}?\}|%[A-Za-z_]+%|[*x•.…-]+)$/;
const SETTING = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const ACRONYM = /^(?:[A-Z]{2,4}\d{0,2}|[A-Z]*(?:KEY|TOKEN|SECRET|PASS|PWD|URL)[A-Z]*\d{0,2})$/;
const DOTTED_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
const CALL = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*\(/;
const FILE_OR_HOST = /^[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,6}(?::\d{2,5})?$/;
const EMAIL = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}$/;
const PATH = /^[\w.@~+%:${}*-]*(?:[\\/][\w.@~+%:${}*?=&#-]*)+$/;
const SHORTENED = /^\p{L}+['’]\p{L}{1,3}$/u;
/** `name="password"`, `--port=80`, `#login-password-2`, `.pw-field` */
const MARKUP = /^(?:[\w.-]+=["'\w$]|--?[A-Za-z][\w-]*(?:=|$)|[#.][a-z]+(?:-[a-z0-9]+)+$)/;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
/**
 * `routes.py:120-140`, `thread:command%3Aab12`, `127.0.0.1:8080`, `[a.md](/x/a.md)`, `8f14…2543`,
 * `setup-node@4a4b87d`, `20261228T072121Z`, `&email=a@b.test`, `Sheet1!A20`, `$HOME/x`, `${A:-b}`
 */
const REFERENCE = new RegExp([
  String.raw`\.[A-Za-z]{1,5}:\d[\d,:–-]*$`, String.raw`^[a-z][a-z\d-]{2,}:\S`, String.raw`^\d{1,3}(?:\.\d{1,3}){3}(?!\d)`,
  String.raw`\]\(`, String.raw`…|\.\.`, String.raw`@[0-9a-f]{7,40}$`, String.raw`^\d{4}-?\d\d-?\d\dT[\d:.-]+Z?`, String.raw`^[&?;,][\w-]+=`,
  String.raw`^'?[\p{L}\d]+'?![A-Z]{1,2}\d{1,5}(?::[A-Z]{1,2}\d{1,5})?$`, String.raw`^\$(?:[{(]|[A-Z_]{2,})`,
].join("|"), "u");
/** "SHA-256", "AES-256-GCM", "CVE-2027-1234" */
const STANDARD = /^(?:aes|rsa|sha|hmac|ecdsa|hs|rs|es|utf|iso|rfc|cve|tls|ssl|ghsa|din|en)[-_ ]?\d/i;
/** A pattern, a call, a type: no password that somebody types. */
const CODE = /[()[\]{}<>|\\`"]|&\w{2,4};|::|&&/;
/** "test-internal-key": everybody may know it, and the command it stands in is worth keeping. */
const SAMPLE = /^(?:test|dummy|fake|fixture|stub|unused|example|sample|mock|placeholder|your|foo|bar|local|dev)(?:[-_].*)?$/i;
const KEBAB_NAME = /^[a-z]+(?:[-_.][a-z]+)+(?:[-_.]?\d{1,3})?$/;

function isBase64(value: string): boolean {
  return /^[A-Za-z0-9+/]{20,}={0,2}$/.test(value)
    && /[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value)
    && (value.length === 40 || /[+=]/.test(value)) && !value.split("/").some((part) => /^[a-z]{3,}$/.test(part));
}

/** A path, a file, a setting, a version, a technique: it names something and is no value itself. */
function isName(value: string): boolean {
  if (isBase64(value)) return false;
  const plain = plainForm(value);
  // With dots inside it can also be the token of a bot, which has digits all over.
  const dotted = (DOTTED_NAME.test(value) || FILE_OR_HOST.test(value)) && digitGroups(value) < 4;
  return dotted || STANDARD.test(value) || REFERENCE.test(value) || SAMPLE.test(value) || PLACEHOLDER.test(value) || SETTING.test(value) || ACRONYM.test(value) || CALL.test(value)
    || EMAIL.test(value) || PATH.test(value) || SHORTENED.test(value) || MARKUP.test(value)
    || (NUMBER_WITH_UNIT.test(value) && !/^\d+$/.test(value))
    || TECHNIQUES.has(plain) || PRODUCT_VERSION.test(plain) || isDescribingCompound(plain);
}

function isDescribingCompound(plain: string): boolean {
  if (!/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+$/u.test(plain)) return false;
  const parts = plain.split("-");
  const last = parts.at(-1)!;
  if (!parts.every((part) => /^\p{L}+$/u.test(part) || TECHNIQUES.has(part) || NUMBER_WITH_UNIT.test(part))) return false;
  return COMPOUND_START.has(parts[0]!) || COMPOUND_END.has(last) || DESCRIBING.has(last) || DESCRIBING_END.test(last)
    || (/^\d+$/.test(parts[0]!) && /^\p{L}+$/u.test(last));
}

/** Neither a name nor a word that describes a password. */
function saysNothing(value: string): boolean {
  const plain = plainForm(value);
  return !isName(value) && !DESCRIBING.has(plain) && !DESCRIBING_END.test(plain)
    && !/pass|pwd|secret|token|value|input|hash|field/.test(plain);
}

/** Letters together with digits or signs: no ordinary word. */
function isMixed(value: string): boolean {
  return value.length >= 6 && !/\s/.test(value) && LETTER.test(value) && (DIGIT.test(value) || SIGN.test(value)) && !isName(value);
}

/**
 * How much a word looks like a password:
 * 0 a name, or a word that says something about it · 1 an ordinary word or number · 2 with digits
 * or signs in it, "sommer24" · 3 the way people build them, "Sommer2024", "ChalkBoard8", "kiwi#42" ·
 * 4 nothing else looks like that, "Tr0ub4dor-Q8x"
 */
export function strengthOf(value: string): number {
  if (isScrambled(value)) return 4;
  if (isMixed(value)) return isBuiltLikeAPassword(value) ? 3 : 2;
  return isChosenWord(value) ? 1 : 0;
}

function isBuiltLikeAPassword(value: string): boolean {
  if (looksLikeAReference(value)) return false;
  return hasEveryClass(value) || (DIGIT.test(value) && /[\p{L}\p{N}][!#$%^&?§€£]/u.test(value))
    || /^(?:\p{Lu}\p{Ll}+){1,4}[-_]?\d{2,4}[!?#$%&*.]{0,2}$/u.test(value) || /^(?:\p{Lu}\p{Ll}+[-_]?){2,4}\d{1,4}[!?#$%&*.]{0,2}$/u.test(value);
}

/** "phase2", "test_group_2", "4a4b87d", "foo(bar)", "*claims*": beside a secret word these are something else. */
export function looksLikeAReference(value: string): boolean {
  return COUNTED.test(plainForm(value)) || isCommit(value) || CODE.test(value) || /^\*|\*$/.test(value)
    || /^[a-z0-9]+(?:[_.:-][a-z0-9]+)+$/.test(value) || /^[\w-]+(?:[_.:][\w-]+){2,}$/.test(value)
    || (!DIGIT.test(value) && !PASSWORD_SIGN.test(value) && !(/@/.test(value) && /\p{Lu}/u.test(value)));
}

/** `someVariable` */
export function isIdentifier(value: string): boolean {
  return /^\p{L}*\p{Ll}\p{Lu}\p{L}*$/u.test(value);
}

/** The plain word or number somebody chose: "sommer", "blue-tiger", "123456". */
function isChosenWord(value: string): boolean {
  return /^[\p{L}\p{N}_-]{4,64}!?$/u.test(value) && saysNothing(value);
}

/** In quotes it may have several words: "correct horse battery". */
export function isQuotedValue(value: string): boolean {
  const words = value.split(" ");
  if (value.length < 4 || words.length > 6 || !saysNothing(value) || CODE.test(value)) return false;
  return words.length === 1 || words.every((word) => /^[\p{L}\p{N}]+[!?]?$/u.test(word));
}

/** "the wifi password manager" */
export function isBesideNoun(value: string): boolean {
  return BESIDE_NOUNS.has(plainForm(value));
}

/** "the", "with", "dhe": it holds a sentence together and is no password. */
export function isFunctionWord(value: string): boolean {
  return SENTENCE.has(plainForm(value));
}

/**
 * Where a value stands, behind a switch or in a header, some words only say something about it: "the --token flag",
 * "--password is required", "the Authorization: Bearer header", "--api-key my-api-key".
 */
export function isAboutSecret(value: string): boolean {
  const plain = plainForm(value);
  return SENTENCE.has(plain) || BESIDE_NOUNS.has(plain) || DESCRIBING.has(plain) || DESCRIBING_END.test(plain) || isName(value) || /-key$/.test(plain);
}

/** One of several plain words that make a passphrase, and no word of a sentence. */
export function isWordOfPhrase(value: string): boolean {
  const plain = plainForm(value);
  return /^\p{L}{2,14}$/u.test(value) && !SENTENCE.has(plain) && !/(?:ed|ly|ing)$/.test(plain);
}

/** "4711", "4711#", "7-4-9-1-6-3" */
export function isPin(value: string): boolean {
  return /^[#*]?\d(?:[- ]?\d){3,11}[#*]?$/.test(value) && !/^\d{4}-\d\d-\d\d$/.test(value);
}

/** Made by a machine: many digits in between, or too long for a word. */
export function isMachineMade(value: string): boolean {
  if (/\s/.test(value) || CODE.test(value)) return false;
  // Six digits are a one-time code, 128000 is a number of tokens.
  if (/^\d{6,}$/.test(value)) return !value.endsWith("000");
  if (value.length < 8 || isName(value) || KEBAB_NAME.test(value) || !LETTER.test(value)) return false;
  if (digitGroups(value) > 1 || /\d{6}/.test(value)) return true;
  if (DIGIT.test(value) && value.length >= 16) return true;
  return value.length >= 20 && /[a-z]/.test(value) && /[A-Z]/.test(value) && !isMadeOfWords(value);
}

/** "stripe-prod-webhook-2": the name under which a secret is kept. */
export function isNameOfSecret(value: string): boolean {
  return KEBAB_NAME.test(value);
}

/** Behind "key" alone, which is often only the name of an entry: "user-profile-cache-v2". */
export function isLongKey(value: string): boolean {
  return isGroupedKey(value) || (value.length >= 20 && (isScrambled(value) || (/[0-9a-f]{16}/i.test(value) && isMachineMade(value))));
}

/** "A1B2-C3D4-E5F6", "sess-9c81-44de-8f2a": groups of digits and letters. A date or a version has only digits in them. */
function isGroupedKey(value: string): boolean {
  if (!/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+){2,9}$/.test(value) || UUID.test(value)) return false;
  const groups = value.split(/[-_]/).filter((group) => group.length >= 4 && DIGIT.test(group));
  return groups.length >= 3 && groups.filter((group) => /[A-Za-z]/.test(group)).length >= 2;
}

/** So odd that it is a secret wherever it stands near one: "Tr0ub4dor-Q8x", "xK9#mQ2vL!". */
export function isScrambled(value: string): boolean {
  if (value.length < 8 || !DIGIT.test(value) || /\s/.test(value) || UUID.test(value) || isCommit(value)) return false;
  if (CODE.test(value) || isName(value)) return false;
  if (isBase64(value) || isGroupedKey(value) || (hasEveryClass(value) && !/^\*|\*$/.test(value))) return true;
  return value.split(/[^\p{L}\p{N}]+/u).some((part) =>
    part.length >= 6 && LETTER.test(part) && digitGroups(part, false) > 1 && !/^(?:0x)?[0-9a-f]{6,12}$/.test(part));
}

function hasEveryClass(value: string): boolean {
  return SIGN.test(value) && /\p{Lu}/u.test(value) && /\p{Ll}/u.test(value) && DIGIT.test(value);
}

/** "Sunflower!8": nothing else is written like that, so no secret word has to stand beside it. */
export function isPasswordLike(value: string): boolean {
  return value.length >= 8 && value.length <= 64 && /[\p{L}\p{N}][!^][\p{L}\p{N}]/u.test(value) && hasEveryClass(value)
    && !/[\\/()<>{}[\]"'`=:;,]/.test(value) && !isName(value);
}

export function isEmail(value: string): boolean {
  return EMAIL.test(value);
}

export function isUserName(value: string): boolean {
  return USER_NAMES.has(plainForm(value)) || isEmail(value);
}

/** "abcd-1234" and "efgh-5678" have one shape: a list of codes. Plain words have none. */
export function shapeOf(value: string): string {
  if (!DIGIT.test(value) || value.length < 4) return "";
  return value.replace(/\p{Lu}/gu, "A").replace(/\p{Ll}/gu, "a").replace(/\p{N}/gu, "9");
}

/** A commit id looks like a key, also beside the word token. */
function isCommit(value: string): boolean {
  return /^[0-9a-f]+$/.test(value) && (value.length <= 12 || value.length === 40);
}

/** Groups of digits with letters between them: one in "sommer24", three in "a8f5f1". */
function digitGroups(value: string, acrossSigns = true): number {
  const text = acrossSigns ? value.replace(/[^\p{L}\p{N}]+/gu, "") : value;
  return text.match(/\p{N}+/gu)?.length ?? 0;
}

/** "CancellationTokenSource" */
function isMadeOfWords(value: string): boolean {
  return value.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[^\p{L}]+/u).filter(Boolean)
    .every((part) => part.length >= 2 && part.length <= 14);
}
