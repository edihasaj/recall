import { defineOwn } from "./object.js";
import { redactSecretPhrases } from "./secret-phrases.js";
import { isAboutSecret, isFunctionWord, isPin, isScrambled } from "./secret-values.js";

export const REDACTED = "[REDACTED]";

/** What stands before a secret, and the secret. */
const NAMED_VALUES: readonly RegExp[] = [
  /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s"'\\]+)/gi,
  /\b(api-key\s*:\s*)([^\s"'\\]+)/gi,
  /\b((?:OPENAI|ANTHROPIC|AZURE|RECALL|AWS|GITHUB|GH|NPM|PYPI|SLACK|STRIPE|DATABASE)[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)("[^"]*"|'[^']*'|[^\s"'\\]+)/gi,
  /((?<![\w-])--(?:api-?key|token|secret|password)\s+)("[^"]*"|'[^']*'|[^\s"'\\]+)/gi,
];

const KEYS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{12,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9_]{12,})\b/g,
  // Whoever knows the address of a Slack or Discord webhook may post there. The one of Slack has two or three ids and the key.
  /(?<=\/(?:services|workflows|triggers)\/)[TE][A-Z0-9]{6,}(?:\/[A-Z0-9]{5,}){1,2}\/[A-Za-z0-9]{8,}/g,
  /(?<=\/api\/webhooks\/\d+\/)[\w-]+/gi,
];

/** Keys that show by their beginning whose they are. Each is held against one whole word. */
const KNOWN_KEYS = [
  /^github_pat_\w{20,}$/, /^glpat-[\w-]{16,}$/, /^npm_[A-Za-z0-9]{30,}$/, /^pypi-[\w-]{30,}$/, /^hf_[A-Za-z0-9]{20,}$/, /^dop_v1_\w{20,}$/,
  /^(?:AKIA|ASIA)[0-9A-Z]{16}$/, /^AIza[\w-]{30,}$/, /^ya29\.[\w.-]{20,}$/, /^GOCSPX-[\w-]{12,}$/,
  /^xox[abeoprs]-[\w-]{10,}$/, /^xapp-[\w-]{10,}$/, /^[prs]k_(?:live|test)_\w{10,}$/, /^whsec_\w{10,}$/,
  /^SG\.[\w-]{10,}\.[\w-]{10,}$/, /^re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}$/, /^shp(?:at|ss|ca|pa)_\w{16,}$/, /^glsa_\w{20,}$/, /^AGE-SECRET-KEY-1[A-Z0-9]{20,}$/, /^\d{8,10}:AA[\w-]{30,}$/,
  // A web token has three parts, an encrypted one five.
  /^eyJ[\w-]{8,}(?:\.[\w-]*){2,4}$/,
];
const KEY_LIKE = /[\w.:-]{20,}/g;

function redactKnownKeys(text: string): string {
  return text.replace(KEY_LIKE, (run) => {
    // "key:AKIA…" and "eyJ….": the name before it and the full stop behind it stay.
    const value = run.replace(/[.:-]$/, "");
    const from = KNOWN_KEYS.some((known) => known.test(value)) ? 0 : value.lastIndexOf(":") + 1;
    if (from > 0 && !KNOWN_KEYS.some((known) => known.test(value.slice(from)))) return run;
    if (from === 0 && !KNOWN_KEYS.some((known) => known.test(value))) return run;
    return `${run.slice(0, from)}${REDACTED}${run.slice(value.length)}`;
  });
}

const PEM_BEGIN = "-----BEGIN ";

const PEM_HEADER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/y;
/** One line of the key, or one of the lines that may stand before it. */
const PEM_LINE = /(?:\s|\\n|\\r)*(?:(?:Proc-Type|DEK-Info|Version|Comment):[^\n]{0,120}|[A-Za-z0-9+/=]{8,}|[A-Za-z0-9+/]{1,7}={1,2}(?![\w=])|[A-Za-z0-9+/]{1,7}(?=(?:\s|\\n|\\r)*-----END ))/y;
const PEM_FOOTER = /(?:\s|\\n|\\r)*-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/y;

/** A private key, also one that was cut off. A sentence that only names the header stays, and so does a certificate. */
function redactPrivateKeys(text: string): string {
  let out = "";
  let at = 0;
  for (let start = text.indexOf(PEM_BEGIN); start >= 0; start = text.indexOf(PEM_BEGIN, start + PEM_BEGIN.length)) {
    if (start < at) continue;
    const body = endOfMatch(PEM_HEADER, text, start);
    let end = body;
    for (let next = end; next >= 0; next = endOfMatch(PEM_LINE, text, end)) end = next;
    if (body < 0 || end === body) continue;
    out += text.slice(at, start) + REDACTED;
    at = Math.max(end, endOfMatch(PEM_FOOTER, text, end));
  }
  return out + text.slice(at);
}

function endOfMatch(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

const SAMPLE_PASSWORD = /^(?:pass|password|passwd|pwd|pw|secret|test|example|x+|\$\{?\w+\}?|<[\w\s.:$*…-]*>|\{+\w+\}+|\*+)$/i;

/** "$TOKEN", "$(gh auth token)", "%TOKEN%", "<password>" and the "<your" of "<your password>" only stand for a password. */
function isPlaceholder(value: string): boolean {
  return SAMPLE_PASSWORD.test(value) || /^(?:\$[({]|[`…]|%\w+%$|[<{]+\$?[\p{L}_-]*$|\{+[\w.$-]*\}+$)/u.test(value);
}

/** In "docker login -p is deprecated" and "use the Authorization: Bearer header" there is no password at all. */
function isProse(value: string, behind: string): boolean {
  if (!/^\p{L}[\p{L}-]*$/u.test(value)) return false;
  // "The --token comes from the vault"
  const isVerb = /\p{Ll}s$/u.test(value) && isFunctionWord(/^\s+(\p{L}+)/u.exec(behind)?.[1] ?? "");
  return isVerb || isAboutSecret(value);
}

function redactNamedValues(text: string, pattern: RegExp): string {
  return text.replace(pattern, (whole: string, name: string, value: string, at: number) => {
    const bare = value.replace(/^["']+|["'.,;:)]+$/g, "");
    const end = at + whole.length;
    return isPlaceholder(bare) || (/\s$/.test(name) && isProse(bare, text.slice(end, end + 40))) ? whole : `${name}${REDACTED}`;
  });
}

const URL_START = /[^\s"'`<>]{1,500}/y;

/** "postgres://app:secret@db": the address stays, its password goes. */
function redactUrlPasswords(text: string): string {
  let out = "";
  let at = 0;
  for (let found = text.indexOf("://"); found >= 0; found = text.indexOf("://", found + 3)) {
    const start = found + 3;
    URL_START.lastIndex = start;
    const address = URL_START.exec(text)?.[0] ?? "";
    const colon = address.indexOf(":");
    const host = address.lastIndexOf("@");
    // A slash before the colon is a path, digits and a slash behind it are a port.
    if (colon < 0 || host <= colon + 1 || address.slice(0, colon).includes("/") || /^\d+[/?#]/.test(address.slice(colon + 1))) continue;
    const password = address.slice(colon + 1, host);
    // "test:test@" and "user:pass@" are samples, "${PASSWORD}" and "<password>" stand for one.
    if (password === address.slice(0, colon) || SAMPLE_PASSWORD.test(password)) continue;
    out += `${text.slice(at, start + colon + 1)}${REDACTED}`;
    at = start + host;
  }
  return out + text.slice(at);
}

/** Common commands, and behind which switch of theirs a password stands. A number behind some of them is a port. */
const COMMAND_PASSWORDS: ReadonlyArray<readonly [command: RegExp, password: RegExp]> = [
  [/\bcurl\b|\bwget\b|\bhttp\b/, /(\s(?:-u|--user)[ =]["']?[^\s:"']{1,64}:)((?!\d+\b)[^\s"']+)/g],
  [/\bmysql|\bmariadb/, /(\s-p)((?![\s=-])[^\s"']+)/g],
  [/\b(?:docker|podman|registry|az|oc)\s+login\b/, /(\s-p[ =]?["']?)((?!\d+\b)[^\s"'=`-][^\s"']*)/g],
  [/\bredis-cli\b/, /(\s(?:-a|--pass)\s+["']?)([^\s"']+)/g],
  [/\bsshpass\b/, /(\bsshpass\s+-p\s*)("[^"]*"|'[^']*'|[^\s"']+)/g],
];

function redactCommandPasswords(text: string): string {
  return COMMAND_PASSWORDS.reduce((out, [command, password]) => (command.test(out) ? redactNamedValues(out, password) : out), text);
}

/** Passwords, PINs, keys and tokens become "[REDACTED]", everything else stays as it was typed. */
export function redactSensitiveText(text: string): string {
  let current = NAMED_VALUES.reduce(redactNamedValues, redactUrlPasswords(redactPrivateKeys(text)));
  for (const key of KEYS) current = current.replace(key, REDACTED);
  return redactSecretPhrases(redactCommandPasswords(redactKnownKeys(current)));
}

/**
 * A whole message, as somebody typed it. One odd word or one number and nothing else is the key or the code that an
 * agent has asked for.
 */
export function redactTypedMessage(text: string): string {
  const word = text.trim();
  return word.length <= 200 && (isScrambled(word) || isPin(word)) ? text.replace(word, () => REDACTED) : redactSensitiveText(text);
}

/** "app:[REDACTED]@db", "--token [REDACTED]", "-u admin:[REDACTED]", "Bearer [REDACTED]", "API_KEY=[REDACTED]" */
const IN_A_CALL = new RegExp([
  String.raw`:\[REDACTED\]@`, String.raw`(?:^|[\s"'\x60(])--?[A-Za-z][\w-]*(?:\s+|=)?["']?(?:[^\s:"']{1,64}:)?\[REDACTED\]`,
  String.raw`\b(?:Bearer|Authorization\s*:\s*\w+)\s+\[REDACTED\]`, String.raw`\bapi-key\s*:\s*\[REDACTED\]`, String.raw`\b[A-Z][A-Z0-9_]*\s*=\s*["']?\[REDACTED\]`,
].join("|"), "g");

/**
 * What of it may be stored. A sentence that is about a password says nothing without it, so it is left out, and null
 * means that there was nothing else. "Never pass --token …" and "the tests use postgres://app:…@localhost" still tell how to call something.
 */
export function withoutSecret(text: string): string | null {
  const clean = redactSensitiveText(text);
  const isAboutOne = (part: string): boolean => part.replace(IN_A_CALL, "").includes(REDACTED);
  if (!isAboutOne(clean)) return clean;
  return clean.split(/(?<=[.!?;])(?<!\b(?:e\.g|i\.e|z\.b|p\.sh|approx|ca|nr|no|vs)\.)\s+(?!\[)|\n+/i).filter((sentence) => !isAboutOne(sentence)).join(" ").trim() || null;
}

export function redactSensitiveValue<T>(value: T): T {
  if (typeof value === "string") return redactSensitiveText(value) as T;
  if (Array.isArray(value)) return value.map(redactSensitiveValue) as T;
  if (!value || typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    defineOwn(out, key, redactSensitiveValue(entry));
  }
  return out as T;
}
