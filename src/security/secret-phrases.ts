import {
  AND_WORDS, ARTICLES, BEFORE_VERB, CONNECTORS, FILLERS, IS_WORDS, NAMES_A_SECRET, PREPOSITIONS, TO_WORDS, UNITS,
  followsUser, hasLogin, isPassOfLogin, joinedForm, namesPlace, plainForm, secretKind, type SecretKind,
} from "./secret-words.js";
import {
  isBesideNoun, isChosenWord, isClearlyMixed, isCounted, isEmail, isLongKey, isMachineMade, isMixed, isPasswordLike, isPin,
  isQuotedValue, isQuotedWord, isReferenceLike, isScrambled, isSecretValue, isUserName, isWordOfPhrase, isWordWithYear, shapeOf,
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

export function redactSecretPhrases(text: string): string {
  const reader = new SecretReader(text);
  const found = passwordLikeWords(reader);
  if (NAMES_A_SECRET.test(text)) found.push(...besideSecretWords(reader), ...besideEmails(reader));
  return blank(text, found);
}

function besideSecretWords(reader: SecretReader): Span[] {
  const { text } = reader;
  const found: Span[] = [];
  const before: string[] = [];
  let done = 0;
  for (const { 0: name, index: start } of text.matchAll(NAME)) {
    if (start < done) continue;
    const end = start + name.length;
    const kind = isReference(text, start, end) ? null : secretKind(name, before, () => reader.names(end));
    if (kind) {
      const term: Term = { name, kind, start, end, before: [...before] };
      const spans = kind === "login" || kind === "account"
        ? pairAfter(reader, term)
        : [...valuesBefore(reader, term), ...valuesAfter(reader, term)];
      for (const span of spans) {
        found.push(span);
        done = Math.max(done, span.end);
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
    const word = term.kind === "pin" ? reader.pin(at) : reader.word(at);
    if (!word) return found;
    const goesOn = place.shape !== "" && shapeOf(word.text) === place.shape;
    // The value may stand on the next line, but only when this one ends with its name.
    if (breaks && place.cue === "near" && !goesOn) return found;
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
  const { cue, straight } = place;
  const value = word.text;
  if (term.kind === "pin") return isPinHere(reader, term, place, word) || (cue === "near" && isScrambled(value));
  if (cue === "near") {
    return isScrambled(value) || (term.kind === "password" && place.count <= 4 && isWordWithYear(value) && !PREPOSITIONS.has(place.previous));
  }
  const isPassword = term.kind === "password" || (term.kind === "pass" && isPassHere(reader, term, cue));
  if (cue === "next" && isPassword) {
    // `the_password` "some text": the quote behind the word closes its own quote.
    if (word.quoted) return isQuotedWord(value) && !/["'`]/.test(text[term.end] ?? "");
    return (isMixed(value) && !isCounted(value) && !isReferenceLike(value))
      || (word.closes && isChosenWord(value) && !isBesideNoun(value) && followsUser(text.slice(0, term.start), term.before));
  }
  if (!straight) {
    if (term.kind === "any-key" ? isLongKey(value) : isScrambled(value)) return true;
    return isPassword && (cue === "changed" ? isClearlyMixed(value) : isWordWithYear(value));
  }
  const isPlain = !place.article && (word.closes || place.assigned) && isChosenWord(value) && !/(?:words|wds|codes|limet|word[ei]t)$/i.test(term.name);
  const isQuoted = !place.article && word.quoted && isQuotedValue(value);
  // SMTP_PASS=sommer, `smtp_pass: sommer`: a setting holds its value and nothing else.
  if (place.signed && place.count === 0 && cue === "named" && /_|^[A-Z]{4,}$/.test(term.name) && term.kind !== "any-key"
    && (isPlain || isQuoted) && !/^\d+$/.test(value)) return true;
  if (cue === "changed") {
    return isPassword || term.kind === "secret"
      ? isClearlyMixed(value) || (isQuoted && !value.includes(" ") && /^(?:to|ne|auf|zu)$/.test(place.previous))
      : isScrambled(value);
  }
  switch (term.kind) {
    case "password":
    case "pass":
      if (!isPassword) return cue === "named" && place.signed && (isWordWithYear(value) || (isScrambled(value) && !word.quoted));
      return isMixed(value) || isPlain || isQuoted;
    case "secret":
      return isSecretValue(value) && (cue === "named" || isClearlyMixed(value) || isMachineMade(value));
    case "key":
      return isMachineMade(value);
    case "any-key":
      return isLongKey(value);
    default:
      return false;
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
  if (place.cue === "named" && place.straight && !/^pin/i.test(term.name) && isMixed(word.text)) return true;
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
  let said = words.length - 1;
  while (said > 0 && !IS_WORDS.has(plainForm(words[said]!.text)) && !/^(?:as|si|als|=)$/i.test(words[said]!.text)) said--;
  const isClose = said > 0 && words.length - said <= 5 && !isCompound(reader.text, term.end);
  return words.filter((word, index) => isScrambled(word.text) || (isClose && index === said - 1 && standsForItself(term.kind, word)));
}

function standsForItself(kind: SecretKind, word: Word): boolean {
  if (kind === "pin") return isPin(word.text);
  if (kind === "key") return isMachineMade(word.text);
  if (kind === "any-key") return false;
  if (kind === "secret") return isSecretValue(word.text);
  return (isMixed(word.text) && !isCounted(word.text)) || (word.quoted && isQuotedValue(word.text));
}

/**
 * A user and a password beside each other: "login for the shop admin / Sommer2024!",
 * "admin:Sommer2024", "guest@acme.test Sommer2024".
 */
function pairAfter(reader: SecretReader, term: Term): Span[] {
  const { text } = reader;
  // Behind "user" and "account", "admin / editor" are roles.
  const holds = (value: string, closes: boolean): boolean =>
    term.kind === "login" ? isMixed(value) || (closes && isChosenWord(value)) : isClearlyMixed(value);
  let at = term.end;
  // The beginning of an address: "root@acme.test".
  if (text[at] === "@") return [];
  let user = isUserName(term.name) ? term.name : "";
  // "admin/admin123", but no path: "src/admin/users".
  if (user && /[/:]/.test(text[at] ?? "") && /\S/.test(text[at + 1] ?? " ") && text[term.start - 1] !== "/") {
    const word = reader.word(at + 1);
    return word && isMixed(word.text) && !isCounted(word.text) ? [word] : [];
  }
  for (let count = 0; count < MOST_WORDS; count++) {
    at += reader.sign(at).length;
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
    if (slash && user && (term.kind === "login" && !isUserName(user) ? isMixed(word.text) : holds(word.text, word.closes))) return [word];
    const cut = word.quoted ? -1 : word.text.search(/[/:]/);
    const mayBePlain = word.closes && (word.text[cut] === ":" || word.text.slice(cut + 1) === word.text.slice(0, cut));
    if (cut > 0 && isUserName(word.text.slice(0, cut)) && holds(word.text.slice(cut + 1), mayBePlain)) {
      return [{ start: word.start + cut + 1, end: word.end }];
    }
    if (term.kind === "login" && isScrambled(word.text)) return [word];
    if (isUserName(user) && isClearlyMixed(word.text)) return [word];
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
  // A message that is one odd word and nothing else.
  const alone = text.length <= 80 ? text.trim() : "";
  if (alone && !/\s/.test(alone) && isScrambled(alone)) return [{ start: text.indexOf(alone), end: text.indexOf(alone) + alone.length }];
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
