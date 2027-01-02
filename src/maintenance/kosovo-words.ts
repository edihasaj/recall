// What people in Kosovo type is not the Albanian of the books, and a small model guesses at it. "Naten po e zgjoj krejt
// shpine" wakes the whole house, and it read a back. So each question about a message explains the words of this kind that
// stand in it. Of 142 everyday sentences the model misread 49 without them, and 24 with them. Measure again after a change.
const WORDS: ReadonlyArray<readonly [forms: string, meaning: string]> = [
  ["qita qito qeta qeto", "this one, these"],
  ["qata qato", "that one, those"],
  ["kurgjo kurgja", "nothing"],
  ["kerkun", "anywhere, nowhere"],
  ["najhere", "sometimes"],
  ["nihere niher", "once"],
  ["asnihere asniher", "never"],
  ["perdite perdit", "every day"],
  ["shpi shpija shpine shpin shpis shpise", "house, home (the back only where something hurts)"],
  ["banese banesa banesen baneses", "flat, apartment"],
  ["akshom", "evening"],
  ["muj mujin mujit", "month (or can: s'muj = I cannot)"],
  ["dielave", "on Sundays"],
  ["halla", "aunt"],
  ["dhandrri dhanderr dhandrrit", "son-in-law"],
  ["plaku plaka", "his old father or mother, an old person"],
  ["smut", "ill"],
  ["pazarin pazari", "the takings of the day (or the market)"],
  ["mshel mshele mshelet mshelim mshelni", "close, turn off"],
  ["nal nale nalu nalet nalni", "stop"],
  ["qit qite qiti qes qesim qesin qet", "put, post, turn into"],
  ["qo qoj qoje qoja", "send, bring"],
  ["maro maron maroje maru maroni", "finish, get done"],
  ["kallun kalle kallet", "turn on, on"],
  ["lsho lshoj lshoje lshoni", "turn on, play, let go"],
  ["lojm lojme lana lane", "leave, left"],
  ["rri rrin rrije nejt nejti", "stay, sit, live somewhere"],
  ["vyn vyjn vyne", "is needed, is of use"],
  ["hapet hapeta hapetat", "pale, of a colour (or open)"],
  ["mbyllet mbyllta mbylltat mshelt", "dark, of a colour (or closed)"],
  ["kollaj", "easy, easily"],
  ["kadal kadale", "slowly, not so much"],
  ["holl", "thin"],
  ["kthjellt", "clear, clearly visible"],
  ["ndrrim ndrrimi ndrrimin ndrrimet ndrrimeve", "a shift at work (or a change)"],
];
/** These are words of other languages, too. They mean this only in an Albanian sentence. */
const IN_ALBANIAN: ReadonlyArray<readonly [forms: string, meaning: string]> = [
  ["send sen sene senin", "thing, things"],
  ["mas masi", "after"],
  ["nana nane nanes", "his mother, and not his grandmother"],
  ["tension tensioni", "high blood pressure"],
  ["za zan zani", "sound, voice (bo za = make a sound)"],
  ["lire lir", "cheap"],
  ["trash", "thick, bold"],
  ["letra letren leter", "paper, papers"],
  ["vere veres", "summer"],
  ["hane", "Monday"],
  ["xhami xhamia", "mosque (or a pane of glass)"],
];
/** Two words each. */
const PHRASES: ReadonlyArray<readonly [form: string, meaning: string]> = [
  ["para se", "before"],
  ["krejt heret", "every time"],
  ["dy here", "twice"],
  ["s bon", "it is not allowed, or it does not work"],
  ["u mush", "it is full"],
  ["kom me", "I will"],
  ["bo za", "make a sound"],
];
/** Hardly any other language has these. */
const ONLY_ALBANIAN = new Set("nuk mos nga dhe edhe eshte osht asht jom jon kom kam kena jane krejt veq vec tash mire njo kjo ky kete keto cdo qe".split(" "));

const plain = (text: string): string => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** What the words of Kosovo in this message mean, for a question about it. Null when there are none. */
export function kosovoWords(message: string): string | null {
  const text = ` ${plain(message)} `;
  const isAlbanian = text.split(" ").some((word) => ONLY_ALBANIAN.has(word));
  const found = [
    ...[...WORDS, ...(isAlbanian ? IN_ALBANIAN : [])].map(([forms, meaning]) => [forms.split(" ").find((form) => text.includes(` ${form} `)), meaning]),
    ...PHRASES.map(([form, meaning]) => [text.includes(` ${form} `) ? form : undefined, meaning]),
  ].flatMap(([form, meaning]) => (form ? [`'${form}' = ${meaning}`] : []));
  return found.length > 0 ? `He writes the Albanian that people speak in Kosovo. There ${found.join("; ")}.` : null;
}

/** A question about this message, with the meaning of such words behind it. */
export function withKosovoWords(question: string, message: unknown): string {
  const words = typeof message === "string" ? kosovoWords(message) : null;
  return words ? `${question}\n${words}` : question;
}
