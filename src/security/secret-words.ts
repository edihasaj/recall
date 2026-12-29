/**
 * The words around a secret: English and Albanian, and the usual German ones.
 * They only decide where to look. secret-values.ts decides whether something is a value.
 */

export const wordList = (...lines: string[]): ReadonlySet<string> => new Set(lines.join(" ").split(/\s+/));

/**
 * password, pass: people choose it. pin: digits. key: made by a machine. any-key: often only a name.
 * login, account: a user and a password beside each other.
 */
export type SecretKind = "password" | "pass" | "pin" | "secret" | "key" | "any-key" | "login" | "account";

const PASSWORD = wordList(
  "password passwords passwd passwds passphrase passcode pwd psw pw pasword passwrd passw0rd passwort kennwort",
  "passwordi passwordin passwordit passwordat paswordi pasvordi pasuordi pswi pwi",
  "fjalekalim fjalekalimi fjalekalimin fjalekalimit fjalekalimet fjalkalim fjalkalimi fjalkalimin fjalkalimit",
  "contrasena senha parola wachtwoord haslo heslo lozinka sifre losenord",
);
const PASSWORD_END = /(?<!^1)(?:password|passwd|passphrase|passcode)$/;
/** `reset-password`, `create_signup_token`: an action, and no secret stands behind it. */
const ACTION = wordList(
  "reset forgot change set update create send request check verify confirm get read load make generate refresh revoke find has is knows",
  "needs with use no show hide store save delete remove rotate validate test parse list add",
);
/** An ordinary verb as well: "all tests pass", "pass the id on". */
const PASS = wordList("pass passi passin passit");
const PIN = wordList("pin pini pinin pinit puk puku pincode");
const TOKEN = wordList("token tokeni tokenin tokenit bearer");
const SECRET = wordList("secret sekret sekreti sekretin");
const KEY = wordList("key keyi keyin schlussel celesi celsi celesin qelesi qelsi");
const JOINED_KEY = /(?:api|access|secret|private|license|licence)key[in]?$/;
const KEY_OF = wordList(
  "api access secret private license licence signing signature encryption auth service account master webhook",
  "apis apit serial product activation",
);
const LICENCE = wordList("license licence licenca licencen lizenz");
/** The key of a wifi is a password that somebody chose. */
const WIFI = wordList("wifi wifit wlan");
const PHRASE = wordList("phrase words mnemonic fraza");
const PHRASE_OF = wordList("recovery seed backup secret wallet");
const CODE = wordList("code codes kod kodi kodin kodit shifra combination kombination kombinacion kombinacioni");
const CODE_OF = wordList(
  "door frontdoor alarm gate entry entrance access security unlock lock safe wifi wlan sim garage building gym",
  "office house padlock keypad elevator pairing recovery backup verification onetime otp totp mfa 2fa sms login locker vault key pin card till bike box tur haustur",
  "dere deres deren alarmi alarmit hyrje hyrjes hyrja garazh garazhi garazhit garazhes sef sefi sefit port porta portes",
  "zyre zyres zyra banese baneses shtepi shtepise depo depos ashensor ashensorit kasaforte kasafortes wifit",
  "rivendosje rivendosjes rikthim rikthimi rikthimit rikuperim rikuperimi rikuperimit karte kartes karta arke arkes kase kases",
);
const OTHER_CODE = wordList(
  "error exit status response return http country zip postal area source qr bar promo coupon discount order issue reason product item",
  "sample language currency color colour gabimi gabimit statusi postar shtetit produktit fehler",
);
/** German writes them in one word: "Türcode". "Zipcode" and "barcode" are none. */
const JOINED_CODE = /^(?:tur|haustur|alarm|zugangs|zutritts|sicherheits|wlan|wifi|door|gate|pin)code$/;
const LOGIN = wordList("login logins logini creds cred credentials credential zugangsdaten zugang wifi wifit wlan ssid kredenciale kredencialet");
const ACCOUNT = wordList("account user username auth benutzer useri userin perdorues perdoruesi llogari llogaria admin root email");
/** Beside these, "pass" is a password and no verb. */
const PLACES_WITH_PASS = wordList("ssh sudo db database router ruter ruterit guest smtp ftp nas vpn imap bank telnet");
export const USER_NAMES = wordList("admin administrator root test tester demo guest info postgres sa support mysql ubuntu");

/** "is" in the languages above: what follows is the value, or says something about it. */
export const IS_WORDS = wordList("is was be became becomes equals ist war lautet wurde eshte esht osht asht ishte behet est es");
/** These say that something changes, not that two things are the same: "`isReady` becomes true when `password` …". */
export const BECOMES = wordList("be became becomes wurde behet");
/** "to": a change. Only something that cannot be an ordinary word counts after it. */
export const TO_WORDS = wordList("to from auf von zu ne nga");
/** Between "is" and the value: "is now …", "is still …". */
export const FILLERS = wordList("now still just currently simply again always probably tani ende veq vec vetem jetzt noch");
export const ARTICLES = wordList("the a an my our your his her their this that der die das ein eine");
export const PREPOSITIONS = wordList(
  "for of on in at to by from with since until via and or fur von vom im am zum zur seit und oder per te tek ne nga me dhe ose",
);
/** After the secret word, these begin "for the staging box". Any other word makes a compound: "password policy". */
export const CONNECTORS = new Set([...PREPOSITIONS, ...wordList(
  "i you we they he she that which here there now changed updated must should shall will can could may might has have had needs",
  "der die das des muss soll geandert e qe se duhet im jem yne tone ri re ndryshuar",
)]);
export const AND_WORDS = wordList("and or but for und oder aber fur dhe ose por per");
/** "the wifi password manager": right behind the secret word, these are no value. */
export const BESIDE_NOUNS = wordList(
  "policy policies manager managers hash hashes hashing reset resets field fields prompt prompts file files rotation length strength",
  "generator vault store page pages form screen dialog input check checks change changes login logins auth authentication protection",
  "database list table column hint hints recovery expiry requirement requirements rule rules validation entry entries box first again",
  "too only instead please either anymore back together itself myself later twice manually yourself update updates link links",
  "section feature endpoint user users account accounts settings option options button works work expires changed match",
  "header headers flag flags switch switches parameter parameters param params argument arguments variable variables scheme inline directly explicitly",
);
/** Behind a number: it counts something and is no PIN. */
export const UNITS = wordList(
  "digit digits number numbers character characters char chars letters times tries attempts minutes hours days seconds",
  "shifra shifror numra karaktere here minuta ore dite ziffern stellen zeichen mal",
);
/** Before "pin", these make it a verb: "we pin 2026 as the base year". */
export const BEFORE_VERB = wordList("to and then please just or can we you i they lets should must dont not never always also will");

/** Without accents, so that "fjalëkalimi" and "fjalekalimi" are one word. */
export function plainForm(word: string): string {
  return /^[\x20-\x7e]*$/.test(word) ? word.toLowerCase() : word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** For the words around it: "Wi-Fi" and "wifi" are one. */
export function joinedForm(name: string): string {
  return plainForm(name).replace(/[_-]/g, "");
}

/** "stagingDbPassword", "DB_PASS" and "api-key" in their parts. */
function partsOf(name: string): string[] {
  const parts = name.replace(/wi-?fi/gi, "wifi").replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .split(/[\s_-]+/).map(plainForm).filter(Boolean);
  // "pin-i" and "pw-ja" carry an Albanian ending, "PASSWORD_2" a number.
  while (parts.length > 1 && /^(?:i|in|it|ja|en|n|s|\d+)$/.test(parts.at(-1)!)) parts.pop();
  return parts;
}

/**
 * What kind of secret this word announces, or null. `before` are the words before it and
 * `after` those behind it, because "door code" is a secret and "exit code" is none.
 */
export function secretKind(name: string, before: readonly string[], after: () => readonly string[]): SecretKind | null {
  const parts = partsOf(name);
  // "password2" is one more password.
  const last = (parts.at(-1) ?? "").replace(/(?<=\p{L})\d+$/u, "");
  const previous = parts.at(-2) ?? before.at(-1) ?? "";
  if (parts.length > 1 && ACTION.has(parts[0]!) && name !== name.toUpperCase()) return null;
  if (PASSWORD.has(last) || PASSWORD_END.test(last)) return "password";
  if (PASS.has(last)) return "pass";
  if (PIN.has(last) || JOINED_CODE.test(last)) return "pin";
  if (TOKEN.has(last) || last.endsWith("token")) return "key";
  if (SECRET.has(last) || last.endsWith("secret")) return "secret";
  if (JOINED_KEY.test(last)) return "key";
  if (LICENCE.has(last)) return "any-key";
  if (KEY.has(last)) {
    if (WIFI.has(previous)) return "password";
    return KEY_OF.has(previous) || after().slice(0, 3).includes("api") ? "key" : "any-key";
  }
  if (PHRASE.has(last)) return last === "mnemonic" || PHRASE_OF.has(previous) ? "password" : null;
  if (CODE.has(last)) return isCodeOfPlace(previous, before, after()) ? "pin" : null;
  if (LOGIN.has(last)) return "login";
  return ACCOUNT.has(last) ? "account" : null;
}

/** "door code", "alarm system code", "code for the front door", "kodi i deres". */
function isCodeOfPlace(previous: string, before: readonly string[], [first = "", ...rest]: readonly string[]): boolean {
  if (CODE_OF.has(previous)) return true;
  if ([previous, ...before.slice(-3)].some((word) => OTHER_CODE.has(word))) return false;
  return CODE_OF.has(before.at(-2) ?? "") || CODE_OF.has(first)
    || (CONNECTORS.has(first) && rest.slice(0, 4).some((word) => CODE_OF.has(word)));
}

/** What has a login: a user, an account, or a place with a password. */
export function hasLogin(word: string): boolean {
  return LOGIN.has(word) || ACCOUNT.has(word) || USER_NAMES.has(word) || PLACES_WITH_PASS.has(word);
}

/** "password wifi", "kodi hyrjes": this word names what the secret is for, it makes no compound. */
export function namesPlace(word: string): boolean {
  return hasLogin(word) || CODE_OF.has(word);
}

const USER_BEFORE =
  /(?:^|[\s(,;|])(\p{L}{2,20})(["'`*]{0,3}[ \t]{0,3}[:=][ \t]{0,3}|["'`*]{0,3}[ \t]{1,3})["'`*]{0,3}[^\s,;:()"'`*]{2,64}["'`*]{0,3}([,;/|]?)\s{1,4}(?:(?:and|with|me|dhe|mit|und)\s{1,4})?["'`*(]{0,3}$/u;

/**
 * "user admin password …", "user: demo, pass: …", "as admin with password …": here the word behind
 * it can be the password itself. In "the admin password works" it cannot, and in "email
 * verification, password update" only `loosely`.
 */
export function followsUser(textBefore: string, before: readonly string[], loosely = false): boolean {
  const [, label = "", link = "", comma] = USER_BEFORE.exec(textBefore.slice(-120)) ?? [];
  const isLabel = LOGIN.has(joinedForm(label)) || ACCOUNT.has(joinedForm(label));
  if ((isLabel && (loosely || !comma || /[:=]/.test(link))) || (label === "as" && USER_NAMES.has(before.at(-1) ?? ""))) return true;
  return /\b(?:with|me|mit)\s+$/.test(textBefore.slice(-8)) && before.slice(-5, -1).some((word) => LOGIN.has(word) || USER_NAMES.has(word));
}

/** "wifi pass", `SMTP_PASS`, but not "retry-pass" and not "… the login. Pass …". */
export function isPassOfLogin(name: string, textBefore: string): boolean {
  const parts = partsOf(name);
  if (parts.length > 1) return name === name.toUpperCase() || hasLogin(parts.at(-2)!) || /^(?:mail|app|pg|mongo|rabbit|proxy)$/.test(parts.at(-2)!);
  return hasLogin(joinedForm(/([\p{L}\p{N}_-]+)[ \t]+$/u.exec(textBefore.slice(-40))?.[1] ?? ""));
}

/** Cheap first look: most texts name nothing of the kind. */
export const NAMES_A_SECRET =
  /pass|pas[wvu]|pwd|psw|\bpw|pin|puk|token|bearer|secret|sekret|key|schl[uü]ssel|[cçq]el[eë]?s|li[cz]en|kalim|kennwort|code|kod|shifra|ombina[ct]|phrase|words|mnemonic|fraza|login|cred|account|auth|user|benutzer|zugang|perdorues|përdorues|llogari|wi-?fi|wlan|ssid|admin|root|e-?mail|@|contrase|senha|parola|wachtwoord|has[lł]o|heslo|lozinka|[sş]ifre|l[oö]senord/i;
