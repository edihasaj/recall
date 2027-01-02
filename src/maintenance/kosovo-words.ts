// What people in Kosovo type is not the Albanian of the books, and a small model guesses at it. "Naten po e zgjoj krejt
// shpine" wakes the whole house, and it read a back. So each question about a message explains the words of this kind that
// stand in it. Of 142 everyday sentences the model misread 49 without them, and 22 with them. Measure again after a change.
const WORDS: ReadonlyArray<readonly [forms: string, meaning: string]> = [
  ["qita qito qeta qeto", "this one, these"],
  ["qata qato", "that one, those"],
  ["sen sene senin sende sendet", "thing, things"],
  ["kurgjo kurgja", "nothing"],
  ["kerkun", "anywhere, nowhere"],
  ["najhere", "sometimes"],
  ["nihere niher", "once"],
  ["asnihere asniher", "never"],
  ["perdite perdit", "every day"],
  ["mas masi", "after"],
  ["shpi shpija shpine shpin shpis shpise", "house, home (the back only where something hurts)"],
  ["banese banesa banesen baneses", "flat, apartment"],
  ["xhami xhamia", "mosque (or a pane of glass)"],
  ["letra letren leter", "paper, papers"],
  ["akshom", "evening"],
  ["muj mujin mujit", "month (or can: s'muj = I cannot)"],
  ["dielave", "on Sundays"],
  ["vere veres", "summer (or wine)"],
  ["nana nane nanes", "his mother, and not his grandmother"],
  ["halla", "aunt"],
  ["dhandrri dhanderr dhandrrit", "son-in-law"],
  ["plaku plaka", "his old father or mother, an old person"],
  ["smut", "ill"],
  ["tension tensioni", "high blood pressure"],
  ["pazarin pazari", "the takings of the day (or the market)"],
  ["ndrrim ndrrimi ndrrimin ndrrimet ndrrimeve", "a shift at work (or a change)"],
  ["za zan zani", "sound, voice (bo za = make a sound)"],
  ["mshel mshele mshelet mshelim mshelni", "close, turn off"],
  ["nal nale nalu nalet nalni", "stop"],
  ["qit qite qiti qes qesim qesin", "put, post, turn into"],
  ["qo qoj qoje qoja", "send, bring"],
  ["maro maron maroje maru maroni", "finish, get done"],
  ["kallun kalle kallet", "turn on, on"],
  ["lsho lshoj lshoje lshoni", "turn on, play, let go"],
  ["lojm lojme lana lane", "leave, left"],
  ["rri rrin rrije nejt nejti", "stay, sit, live somewhere"],
  ["vyn vyjn vyne", "is needed, is of use"],
  ["hapet hapeta hapetat", "open, opens (of a colour: pale)"],
  ["mbyllet mbyllta mbylltat mshelt", "closed, closes (of a colour: dark)"],
  ["lire lir", "cheap (of a person or a time: free)"],
  ["kollaj", "easy, easily"],
  ["kadal kadale", "slowly, not so much"],
  ["kthjellt", "clear, clearly visible"],
];
/** Two words each. */
const PHRASES: ReadonlyArray<readonly [form: string, meaning: string]> = [
  ["para se", "before"],
  ["ni send", "one thing"],
  ["naj send", "something"],
  ["t holl", "thin"],
  ["t trash", "thick, bold"],
  ["te hane", "on Monday"],
  ["e hane", "Monday"],
  ["krejt heret", "every time"],
  ["dy here", "twice"],
  ["s bon", "it is not allowed, or it does not work"],
  ["u mush", "it is full"],
  ["kom me", "I will"],
  ["bo za", "make a sound"],
];
// "Jane, send it to the other lane" names a person, an order and a road. So a word counts only in an Albanian sentence:
// beside one of these, which hardly any other language has, or beside two signs of the second kind.
const ONLY_ALBANIAN = new Set([
  "nuk eshte osht dhe edhe kjo krejt veq poshte gjithe gjithmone shume kallxo kqyr qysh ndoshta tjeter sepse cfare duhet perdor perpara perseri",
  "shqip shpejt mengjes javen vjeter klienti klientat klientit dyqan dyqani dyqanin punon punojna shkon dergo zbraze mbyll percjelle mesazhe",
  "shtepi shtepine fature faturat porosi porosite qita qito qeta qeto qata qato kurgjo kurgja kerkun najhere nihere asnihere asniher",
  "shpija shpine shpise banesen baneses akshom dielave dhandrri ndrrim ndrrimi ndrrimin ndrrimet ndrrimeve mshel mshele mshelet mshelim",
  "qite qiti qesim qoje qoja maroje lsho lshoje lojm lojme rrin rrije nejti vyjn hapetat mbyllet mbyllta mbylltat kollaj kthjellt",
].join(" ").split(" "));
const ALSO_ELSEWHERE = new Set([
  "mos nga jom kom tash dy njo nje mire kete ajo deri prej kur aty ktu kane naten dojsha mbaje",
  "nale maron mujin muj nejt shpi shpin pazarin vyn qit kallun",
].join(" ").split(" "));
/** "n'mars", "t'maron", "s'muj". French shortens words like that, too, so it is one sign, however often it comes. */
const SHORTENED = /(?<!\p{L})[mnst]['’](?=\p{L})/iu;

const plain = (text: string): string => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** What the words of Kosovo in this message mean, for a question about it. Null when there are none. */
export function kosovoWords(message: string): string | null {
  const text = ` ${plain(message)} `;
  const words = [...new Set(text.split(" "))];
  const signs = words.filter((word) => ALSO_ELSEWHERE.has(word)).length + (SHORTENED.test(message) ? 1 : 0);
  if (signs < 2 && !words.some((word) => ONLY_ALBANIAN.has(word))) return null;
  const found = [...WORDS.map(([forms, meaning]) => [forms.split(" "), meaning] as const), ...PHRASES.map(([form, meaning]) => [[form], meaning] as const)]
    .flatMap(([forms, meaning]) => forms.filter((form) => text.includes(` ${form} `)).slice(0, 1).map((form) => `'${form}' = ${meaning}`));
  return found.length > 0 ? `He writes the Albanian that people speak in Kosovo. There ${found.join("; ")}.` : null;
}

/** A question about this message, with the meaning of such words behind it. */
export function withKosovoWords(question: string, message: unknown): string {
  const words = typeof message === "string" ? kosovoWords(message) : null;
  return words ? `${question}\n${words}` : question;
}
