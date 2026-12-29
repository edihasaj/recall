import {
  AND_WORDS, ARTICLES, BECOMES, BEFORE_VERB, CONNECTORS, FILLERS, IS_WORDS, NAMES_A_SECRET, PREPOSITIONS, TO_WORDS, UNITS,
  followsUser, hasLogin, isPassOfLogin, joinedForm, namesPlace, plainForm, secretKind, type SecretKind,
} from "./secret-words.js";
import {
  isBesideNoun, isEmail, isIdentifier, isLongKey, isMachineMade, isNameOfSecret, isPasswordLike, isPin, isQuotedValue, isScrambled,
  isUserName, isWordOfPhrase, looksLikeAReference, shapeOf, strengthOf,
} from "./secret-values.js";
import { NAME, SecretReader, type Span, type Word } from "./secret-reader.js";

/**
 * Finds passwords the way people type them: "the staging password is Tr0ub4dor-Q8x", "wifi pass: sommer24".
 * From each secret word on, the words up to the end of the sentence are looked at one by one.
 * How odd a word has to look depends on where it stands: behind "is" or ":" ("named"),
 * right beside the secret word ("next"), behind "to" ("changed"), or elsewhere ("near").
 */
type Cue = "named" | "next" | "changed" | "near";

interface Term extends Span {
  name: string;
  kind: SecretKind;
  before: readonly string[];
}

interface Place {
  cue: Cue;
  /**
   * The sentence leads from the secret word straight to this place: "the password for the
   * staging box is …". Then an ordinary word can be the value. Behind a comma, a second "is" or
   * in "password policy: …" something else is said, and the word has to look like a password.
   */
  straight: boolean;
  /** Behind "the" and "a" stands no password: "the password is a secret". */
  article: boolean;
  /** Right behind the sign: "SMTP_PASS=…" */
  signed: boolean;
  /** Nothing stood behind the last "is" or colon yet: in "is: …" they are one. */
  open: boolean;
  /** No space between name, sign and value: what stands behind the sign is the whole value. */
  assigned: boolean;
  previous: string;
  count: number;
  /** The shape of the value that was found last: a list of codes goes on. */
  shape: string;
}

const MOST_WORDS = 14;
const NEVER = 5;

export function redactSecretPhrases(text: string): string {
  const reader = new SecretReader(text);
  const beside = NAMES_A_SECRET.test(text) ? besideSecretWords(reader).concat(besideEmails(reader)) : [];
  const found = passwordLikeWords(reader).concat(beside);
  return blank(text, found.concat(sameAgain(text, found)));
}

/**
 * "The wifi pass is sommer24. I typed sommer24 on the phone": the second one has no secret word beside it, but it is the
 * same. An ordinary word or a year that happens to be a password is left alone there.
 */
function sameAgain(text: string, found: readonly Span[]): Span[] {
  const values = new Set(found.map(({ start, end }) => text.slice(start, end).replace(/^["'`“„«‘]+|["'`”“»’]+$/gu, "")));
  const lower = text.toLowerCase();
  const again: Span[] = [];
  for (const value of [...values].filter(isTelling).slice(0, 50)) {
    const [where, what] = lower.length === text.length ? [lower, value.toLowerCase()] : [text, value];
    for (let start = where.indexOf(what); start >= 0; start = where.indexOf(what, start + what.length)) {
      const end = start + what.length;
      if (!/[\p{L}\p{N}]/u.test(`${where[start - 1] ?? " "}${where[end] ?? " "}`)) again.push({ start, end });
    }
  }
  return again;
}

/** No ordinary word and no year. */
export function isTelling(value: string): boolean {
  return strengthOf(value) >= 2 || /\S\s+\S/.test(value) || (isPin(value) && !/^(?:19|20)\d\d$/.test(value));
}

/** "The gate opens with …": whatever comes there is a code. */
const OPENS = /unlock|\bopens?\b|\bhap(?:e|et|i|im)?\b|entsperr|[oö]ffnet/i;
const THREE_DIGITS = /\d(?:[ .#*-]?\d){2}/;

/** A cheap first look, for whoever wants to ask somebody about this text. Most messages have none of these. */
export function mayHoldSecret(text: string): boolean {
  return NAMES_A_SECRET.test(text) || OPENS.test(text) || THREE_DIGITS.test(text)
    || text.split(/[\s"'`()[\]{}<>,;]+/).some((word) => strengthOf(word) >= 2);
}

function besideSecretWords(reader: SecretReader): Span[] {
  const { text } = reader;
  const found: Span[] = [];
  const before: string[] = [];
  // The values that lie ahead, in their order. A long list of codes has many, so none is looked at twice.
  let ahead: Span[] = [];
  let next = 0;
  let coveredTo = 0;
  for (const { 0: name, index: start } of text.matchAll(NAME)) {
    // A secret word inside a value is a part of it. Between two values it has one of its own.
    for (; next < ahead.length && ahead[next]!.start <= start; next++) coveredTo = Math.max(coveredTo, ahead[next]!.end);
    if (coveredTo > start) continue;
    const end = start + name.length;
    const kind = isReference(text, start, end) ? null : secretKind(name, before, () => reader.names(end));
    if (kind) {
      const term: Term = { name, kind, start, end, before: [...before] };
      const spans = kind === "login" || kind === "account"
        ? pairAfter(reader, term)
        : valuesBefore(reader, term).concat(valuesAfter(reader, term));
      if (spans.length > 0) {
        for (const span of spans) found.push(span);
        ahead = ahead.slice(next).concat(spans).sort((a, b) => a.start - b.start);
        next = 0;
      }
    }
    before.push(joinedForm(name));
    if (before.length > 6) before.shift();
  }
  return found;
}

/** `$PWD`, `login.ts`, `app-token@4a4b87d`, `getPassword()`, `/reset-password/…`: names, and no secret behind them. */
function isReference(text: string, start: number, end: number): boolean {
  if (text[start - 1] === "$" || (text[start - 1] === "{" && text[start - 2] === "$")) return true;
  if (/^(?:@|\(|\.[\p{L}\p{N}])/u.test(text.slice(end, end + 2))) return true;
  if (text[start - 1] !== "/") return false;
  const path = /[\w./~@:-]*$/.exec(text.slice(Math.max(0, start - 100), start))?.[0] ?? "";
  return /^[/~.]|^\w+:\/\/|\/[^/]*\//.test(path) || /[/._-]/.test(text[end] ?? "");
}

function valuesAfter(reader: SecretReader, term: Term): Span[] {
  const { text } = reader;
  const found: Span[] = [];
  const place: Place = {
    cue: "next", straight: !isCompound(text, term.end) && !/^[ \t]+(?:and|or|but|dhe|ose|por|und|oder|aber)\b/i.test(text.slice(term.end, term.end + 12)), article: false, signed: false, open: false, assigned: false,
    previous: "", count: 0, shape: "",
  };
  let at = afterRemark(reader, term.end);
  for (; place.count < MOST_WORDS; place.count++) {
    const sign = reader.sign(at);
    place.signed = sign !== "";
    if (sign) {
      // A second colon belongs to something else, and so does a dash that is not right behind the word.
      if (place.cue === "named" && !place.open) place.straight = false;
      const isDash = /[-–—|]$/.test(sign);
      place.cue = !isDash ? "named" : place.count === 0 ? "changed" : "near";
      if (isDash) place.straight = false;
      place.assigned = isAssignment(text, term.end, at + sign.length);
      place.open = !isDash;
      at += sign.length;
    }
    const breaks = reader.breaks(at);
    at += (breaks || reader.gap(at)).length;
    const fence = reader.fence(at);
    if (fence && place.cue !== "near") {
      at += fence.length;
      continue;
    }
    const word = term.kind === "pin" || isPasscode(term) ? reader.pin(at) : reader.word(at);
    if (!word) return found;
    const goesOn = place.shape !== "" && shapeOf(word.text) === place.shape;
    // The value may stand on the next line, but only when this one ends with its name, or when it stands there alone.
    if (breaks && place.cue === "near" && !goesOn && !(isAlone(text, word) && strengthOf(word.text) >= 3)) return found;
    at = word.after;
    // A bracket on its own, or the full stop right behind the secret word.
    if (!word.text) {
      if (word.stops) return found;
      place.assigned = false;
      if (word.breaks) {
        place.straight = false;
        place.cue = "near";
      }
      continue;
    }

    const plain = word.quoted ? "" : plainForm(word.text);
    if (!word.breaks) {
      if (IS_WORDS.has(plain)) {
        if (place.article) place.straight = false;
        place.cue = "named";
        place.open = true;
        continue;
      }
      if (TO_WORDS.has(plain)) { place.cue = "changed"; place.previous = plain; continue; }
      if (place.cue === "named" && FILLERS.has(plain)) continue;
      if (place.cue === "named" && ARTICLES.has(plain)) { place.article = true; continue; }
    }
    // "user/password: admin / sommer": first the user, then the password.
    if (place.cue === "named" && isUserName(word.text) && /^[ \t]*[/|][ \t]/.test(text.slice(at, at + 8))) {
      at += reader.gap(at).length + 1;
      continue;
    }
    const phraseEnd = place.cue === "named" && place.straight && term.kind === "password" ? endOfPhrase(reader, word, term.name) : null;
    if (goesOn || phraseEnd !== null || holdsValue(text, term, place, word, reader)) {
      const end = phraseEnd ?? word.end;
      found.push({ start: word.start, end });
      at = Math.max(at, end);
      place.shape = shapeOf(word.text);
      if (goesOn) place.count--;
      // "… and Winter2028!": behind "and" stands the next one.
      const next = reader.next(at);
      if (next && AND_WORDS.has(plainForm(next.text))) {
        at = next.after;
        place.cue = "named";
        place.article = true;
        continue;
      }
    }
    place.open = false;
    if (place.cue === "named" || word.breaks) place.straight = false;
    place.cue = "near";
    place.previous = plain;
    if (word.stops) return found;
  }
  return found;
}

function holdsValue(text: string, term: Term, place: Place, word: Word, reader: SecretReader): boolean {
  const value = word.text;
  if (term.kind === "pin") return isPinHere(reader, term, place, word) || (place.cue === "near" && isScrambled(value));
  if (term.kind === "any-key") return place.cue !== "near" && isLongKey(value);
  if (isPasscode(term) && isPinHere(reader, term, place, word)) return true;
  // SMTP_PASS=sommer, `smtp_pass: sommer`: a setting holds its value and nothing else.
  const isSetting = place.signed && place.cue === "named" && place.count === 0
    && (term.name.includes("_") || (term.kind !== "pass" && /^[A-Z]{4,}$/.test(term.name)));
  if (term.kind === "key" && !(isSetting && !/^\d+$/.test(value))) {
    return isScrambled(value) || (place.cue !== "near" && (place.straight || (place.signed && word.quoted)) && isMachineMade(value));
  }
  // "correct horse battery": only quotes hold several words together.
  if (word.quoted && value.includes(" ")) {
    return place.cue === "named" && !place.article && word.closes && isQuotedValue(value)
      && (place.straight || (text[word.start - 2] === ":" && value === value.toLowerCase()))
      && (term.kind !== "pass" || isPassHere(reader, term, place.cue));
  }
  const strength = strengthOf(value);
  return strength > 0 && strength >= neededAt(text, term, place, word, reader, isSetting);
}

/** Mostly digits, but it may be a word as well. */
function isPasscode({ name }: Term): boolean {
  return /passcode$/i.test(name);
}

/** How much a word has to look like a password at this place, as strengthOf() counts it. */
function neededAt(text: string, term: Term, place: Place, word: Word, reader: SecretReader, isSetting: boolean): number {
  const { cue, straight } = place;
  const value = word.text;
  if (isSetting) return word.closes || place.assigned ? 1 : 2;
  if (term.kind === "pass" && !isPassHere(reader, term, cue)) return cue === "near" || (cue !== "named" && !word.quoted) ? NEVER : 3;
  const isPlural = /(?:words|wds|codes|limet|word[ei]t)$/i.test(term.name);
  const closes = word.closes || place.assigned;
  switch (cue) {
    case "named":
      if (!straight) return 3;
      if (term.kind === "secret") return isNameOfSecret(value) ? NEVER : word.quoted && place.assigned ? 1 : 2;
      return closes && !place.article && !isPlural ? 1 : 2;
    case "next": {
      // `the_password` "some text": the quote behind the word closes its own quote.
      if (word.quoted) return /["'`]/.test(text[term.end] ?? "") || isIdentifier(value) || looksLikeAReference(value) ? 3 : term.kind === "secret" ? 2 : 1;
      if (term.kind === "secret") return 3;
      return closes && !isBesideNoun(value) && followsUser(text.slice(0, term.start), term.before) ? 1 : looksLikeAReference(value) ? 3 : 2;
    }
    case "changed":
      if (word.quoted && straight && /^(?:to|ne|auf|zu)$/.test(place.previous) && !looksLikeAReference(value)) return 1;
      return looksLikeAReference(value) ? 4 : 2;
    default:
      // Beside the word, or in quotes, it may be one that people build. Elsewhere only a scrambled one is clear.
      return (word.quoted && !looksLikeAReference(value)) || (place.count <= 4 && !PREPOSITIONS.has(place.previous)) ? 3 : 4;
  }
}

/** "pass" is a password only beside something that has one: "wifi pass", "SMTP_PASS", "user demo pass …". */
function isPassHere(reader: SecretReader, term: Term, cue: Cue): boolean {
  const before = reader.text.slice(Math.max(0, term.start - 120), term.start);
  if (isPassOfLogin(term.name, before) || followsUser(before, term.before, true)) return true;
  // "pass for the wifi is …"
  return cue === "named" && reader.names(term.end).slice(0, 4).some(hasLogin);
}

function isPinHere(reader: SecretReader, term: Term, place: Place, word: Word): boolean {
  if (isCompound(reader.text, term.end)) return false;
  // A door or a wifi may have a code with letters.
  if (place.cue === "named" && place.straight && !/^pin/i.test(term.name) && strengthOf(word.text) >= 2) return true;
  if (!isPin(word.text) || UNITS.has(reader.names(word.end)[0] ?? "")) return false;
  if (place.cue === "named") return true;
  // "Changed to 2468", but not "the building code from 2024".
  if (place.cue === "changed") return word.closes && /^(?:to|ne|auf|zu)$/.test(place.previous);
  // "Pin 2026 …" is an order, "PIN 2026" and "the pin 2026" are none.
  if (place.cue === "next") return !/^[Pp]in$/.test(term.name) || (term.before.length > 0 && !BEFORE_VERB.has(term.before.at(-1)!));
  return word.closes && place.count <= 6 && !PREPOSITIONS.has(place.previous) && !TO_WORDS.has(place.previous);
}

/** "Sommer2024 is the password for staging", "use Sommer2024 as the password". */
function valuesBefore(reader: SecretReader, term: Term): Span[] {
  if (term.kind === "pass") return [];
  const words = reader.before(term.start);
  const saysWhatItIs = ({ text }: Word): boolean => (IS_WORDS.has(plainForm(text)) && !BECOMES.has(plainForm(text))) || /^(?:as|si|als|=)$/i.test(text);
  let said = words.length - 1;
  while (said > 0 && !saysWhatItIs(words[said]!)) said--;
  const isClose = said > 0 && words.length - said <= 5 && !isCompound(reader.text, term.end);
  return words.filter((word, index) => isScrambled(word.text) || (isClose && index === said - 1 && standsForItself(term.kind, word)));
}

function standsForItself(kind: SecretKind, word: Word): boolean {
  if (kind === "pin") return isPin(word.text);
  if (kind === "key") return isMachineMade(word.text);
  if (kind === "any-key") return false;
  const strength = strengthOf(word.text);
  if (kind === "secret") return strength >= 2 && !isNameOfSecret(word.text);
  return strength >= (looksLikeAReference(word.text) ? 3 : 2) || (word.quoted && isQuotedValue(word.text));
}

/** The only word of its line. */
function isAlone(text: string, word: Word): boolean {
  return /(?:^|\n)[ \t>*`"'-]*$/.test(text.slice(Math.max(0, word.start - 20), word.start)) && /^[ \t`"'*]*(?:\r?\n|$)/.test(text.slice(word.end, word.end + 20));
}

/**
 * A user and a password beside each other: "login for the shop admin / Sommer2024!",
 * "admin:Sommer2024", "guest@acme.test Sommer2024".
 */
function pairAfter(reader: SecretReader, term: Term): Span[] {
  const { text } = reader;
  let at = term.end;
  // The beginning of an address: "root@acme.test".
  if (text[at] === "@") return [];
  let user = isUserName(term.name) ? term.name : "";
  // Behind "user" and "account", "admin / editor" are roles.
  const holds = (value: string, closes: boolean): boolean =>
    strengthOf(value) >= (term.kind !== "login" ? (isUserName(user) ? 2 : 3) : closes ? 1 : 2) && !(term.kind !== "login" && looksLikeAReference(value));
  // "admin/admin123", but no path: "src/admin/users".
  if (user && /[/:]/.test(text[at] ?? "") && /\S/.test(text[at + 1] ?? " ") && text[term.start - 1] !== "/") {
    const word = reader.word(at + 1);
    return word && strengthOf(word.text) >= 2 && !looksLikeAReference(word.text) ? [word] : [];
  }
  for (let count = 0; count < MOST_WORDS; count++) {
    const sign = reader.sign(at);
    at += sign.length;
    const breaks = reader.breaks(at);
    if (breaks && count > 0) return [];
    at += (breaks || reader.gap(at)).length;
    const slash = /[/|]/.test(text[at] ?? "") && /[ \t]/.test(text[at + 1] ?? "");
    const word = slash ? reader.next(at + 1) : reader.word(at);
    if (!word) return [];
    at = word.after;
    if (!word.text) {
      if (word.stops) return [];
      continue;
    }
    if (slash && user && (term.kind === "login" && !isUserName(user) ? strengthOf(word.text) >= 2 : holds(word.text, word.closes))) return [word];
    const cut = word.quoted ? -1 : word.text.search(/[/:]/);
    const mayBePlain = word.closes && (word.text[cut] === ":" || word.text.slice(cut + 1) === word.text.slice(0, cut));
    if (cut > 0 && isUserName(word.text.slice(0, cut)) && holds(word.text.slice(cut + 1), mayBePlain)) {
      return [{ start: word.start + cut + 1, end: word.end }];
    }
    if (term.kind === "login" && isScrambled(word.text)) return [word];
    // "wifi: Sunny-Beach-2030"
    if (count === 0 && /[:=]/.test(sign) && /(?:wi-?fi|wlan)$/i.test(term.name) && strengthOf(word.text) >= 3) return [word];
    if (isUserName(user) && strengthOf(word.text) >= 2 && !looksLikeAReference(word.text)) return [word];
    if (word.stops) return [];
    user = word.text;
  }
  return [];
}

/** "demo@acme.test / Sommer2024!" needs no other word to be a login. */
function besideEmails(reader: SecretReader): Span[] {
  const { text } = reader;
  const found: Span[] = [];
  let done = 0;
  for (let sign = text.indexOf("@"); sign >= 0; sign = text.indexOf("@", sign + 1)) {
    if (sign < done) continue;
    let start = sign;
    while (start > 0 && sign - start < 64 && /[\w.+-]/.test(text[start - 1]!)) start--;
    const word = start < sign ? reader.word(start) : null;
    if (!word || !isEmail(word.text)) continue;
    done = word.end;
    found.push(...pairAfter(reader, { name: word.text, kind: "account", start: word.start, end: word.end, before: [] }));
  }
  return found;
}

function passwordLikeWords(reader: SecretReader): Span[] {
  const { text } = reader;
  if (!/[\p{L}\p{N}][!^][\p{L}\p{N}]/u.test(text)) return [];
  const words = [...text.matchAll(/\S+/g)].map(({ index }) => reader.word(index));
  return words.filter((word): word is Word => word !== null && isPasswordLike(word.text));
}

/** "The passphrase is correct horse battery staple." */
function endOfPhrase(reader: SecretReader, first: Word, name: string): number | null {
  if (first.quoted) return null;
  const least = /phrase|words|mnemonic|fraza/i.test(name) ? 3 : 4;
  let word: Word | null = first;
  for (let count = 1; word && isWordOfPhrase(word.text); count++) {
    if (word.closes) return count >= least ? word.end : null;
    word = count < 30 ? reader.next(word.after) : null;
  }
  return null;
}

/** Behind a closing quote and a short remark: `"password": …`, "password (temporary): …". */
function afterRemark(reader: SecretReader, from: number): number {
  const closesQuote = /["'`]/.test(reader.text[from] ?? "") && !reader.sign(from);
  const at = closesQuote ? from + 1 : from;
  return at + (/^[ \t]*\([^()\n]{1,40}\)/.exec(reader.text.slice(at, at + 60))?.[0].length ?? 0);
}

/** "PASSWORD=x" and `"password":"x"`: no space between the name and the value. */
function isAssignment(text: string, nameEnd: number, valueStart: number): boolean {
  return valueStart - nameEnd <= 4 && !/\s/.test(text.slice(nameEnd, valueStart)) && /\S/.test(text[valueStart] ?? " ");
}

/** "password policy", "token model": the word behind the secret word belongs to it. */
function isCompound(text: string, end: number): boolean {
  if (/^\/\p{L}/u.test(text.slice(end, end + 2)) && !/^\/\p{L}{1,20}["'`]?[ \t]*[:=]/u.test(text.slice(end, end + 30))) return true;
  const next = /^["'`*_)\]]{0,3}[ \t]+(\p{L}+)/u.exec(text.slice(end, end + 60))?.[1];
  if (!next) return false;
  const plain = plainForm(next);
  return !namesPlace(plain) && ![CONNECTORS, IS_WORDS, TO_WORDS, AND_WORDS, FILLERS, ARTICLES].some((words) => words.has(plain));
}

function blank(text: string, spans: Span[]): string {
  if (spans.length === 0) return text;
  let out = "";
  let at = 0;
  for (const { start, end } of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (start >= at) out += `${text.slice(at, start)}[REDACTED]`;
    at = Math.max(at, end);
  }
  return out + text.slice(at);
}
