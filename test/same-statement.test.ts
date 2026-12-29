import { describe, expect, it } from "vitest";
import { changedDetail, changedWord, lostInRewording } from "../src/capture/same-statement.js";
import { normalizeDedupeText } from "../src/models/dedupe.js";

const bothWays = (a: string, b: string): Array<string | null> => [changedWord(a, b), changedWord(b, a)];

describe("the same said again", () => {
  it.each([
    ["Always use pnpm", "Please use pnpm."],
    ["Never push to main without a review", "Don't push to main without a review"],
    ["never push to main directly", "do not push directly to main"],
    ["Use TypeScript for new code", "use typescript for new code"],
    ["Done. Use pnpm", "Done. Always use pnpm"],
    ["Run the tests before pushing", "Run tests before you push"],
    ["The limit is 100MB", "The limit is 100 MB"],
    ["1,000 rows are kept", "1000 rows are kept"],
    ["Keep 10% of the logs", "Keep 10 % of the logs."],
    ["Ask @drita & **Arben**", "Ask @drita and Arben"],
    ["Build on `node_modules`, twenty-five of 5-10", "Build on node_modules, 25 of 5 - 10"],
    ["Keep eight hundred and five rows", "Keep 805 rows"],
    ["Keep forty-five backups", "Keep 45 backups"],
    ["Keep 12000 rows", "Keep twelve thousand rows"],
    ["The gate opens at 8am", "The gate opens at 8 am"],
    ["Remember: the repository has two owners", "The repo has 2 owners"],
    ["Use pnpm, not npm", "Use pnpm, no npm"],
    ["The release is on 5 March", "The release is on March 5"],
    ["The release is on 5 March 2027", "The release is on March 5, 2027"],
    ["Before pushing, run the linter", "Run the linter before pushing"],
    ["When Drita opens an incident, cc Arben", "cc Arben when Drita opens an incident"],
    ["Use uv for Python", "For Python use uv"],
    ["Unless Drita says so, release nothing", "Release nothing unless Drita says so"],
    ["You do not have to sign the commits", "No need to sign the commits"],
    ["Make sure that the tests run", "The tests must run"],
    ["I want you to use pnpm", "I want to use pnpm"],
    ["Can you use pnpm for that", "Use pnpm for that"],
    ["We won't deploy on Sundays", "We will not deploy on Sundays"],
    ["Guests can not open the door", "Guests can't open the door"],
    ["Use pnpm in this repo", "Use pnpm here"],
    ["Do not use npm. Use pnpm instead.", "Do not use npm, use pnpm."],
    ["Whenever the tests fail, tell me", "If the tests fail, tell me"],
    ["We use uv for Python", "I use uv for Python"],
    ["Drita owns the queue now.", "Drita now owns the queue"],
    ["We said that Drita owns this queue", "We said Drita owns the queue"],
    ["Çelik owns the queue", "çelik owns the queue"],
    ["Never deploy on a Friday", "Never deploy on Fridays"],
    ["Mos e prek databazën", "mos e prek databazën!"],
    ["The team has eight members", "The team has 8 members."],
    ["Just use pnpm", "Use pnpm"],
    ["We just push to main", "We push to main"],
    ["Just so you know, the api is in Go", "So you know, the api is in Go"],
    ["It just works with uv", "It works with uv"],
    ["The key was just moved to the vault", "The key was moved to the vault"],
    ["Use pnpm, just", "Use pnpm"],
    ["Just restart the worker when it hangs", "Restart the worker when it hangs"],
    ["Just make sure that the tests run", "Make sure that the tests run"],
  ])("%j and %j", (a, b) => expect(bothWays(a, b)).toEqual([null, null]));
});

describe("something else in nearly the same words", () => {
  it.each([
    ["a person", "The billing database is led by Arben", "The billing database is led by Drita", "Drita", "Arben"],
    ["a person with a sign on a letter", "The Müller team owns the queue", "The Möller team owns the queue", "Möller", "Müller"],
    ["a team called by one letter", "Tickets go to team A", "Tickets go to team B", "B", "A"],
    ["a tool", "Use pytest for the unit tests", "Use unittest for the unit tests", "unittest", "pytest"],
    ["an ordinary word", "Run the unit tests weekly", "Run the unit tests monthly", "monthly", "weekly"],
    ["a number", "The service accepts 100 requests", "The service accepts 200 requests", "200", "100"],
    ["a number in words", "The service accepts five requests", "The service accepts six requests", "six", "five"],
    ["a comma", "The rate is 12,50", "The rate is 1250", "1250", "12,50"],
    ["a version", "Version 2.1.0 is current", "Version 2.1.1 is current", "2.1.1", "2.1.0"],
    ["a time", "The job runs at 10:30", "The job runs at 10:31", "10:31", "10:30"],
    ["morning and evening", "The job runs at 8am", "The job runs at 8pm", "8 pm", "8 am"],
    ["a day", "The release is on 12 January", "The release is on 19 January", "19", "12"],
    ["the way round", "Use pnpm instead of npm", "Use npm instead of pnpm", "npm", "pnpm"],
    ["from and to", "Move the data from staging to production", "Move the data from production to staging", "production", "staging"],
    ["who depends on whom", "The cache depends on the database", "The database depends on the cache", "database", "cache"],
    ["old and new", "Copy the data from the old server to the new server", "Copy the data from the new server to the old server", "new", "old"],
    ["in and out", "Keep the secrets in the repository", "Keep the secrets out of the repository", "out", "in"],
    ["a limit", "Deploy on Fridays", "Deploy only on Fridays", "only", "only"],
    ["a condition", "Merge it unless the tests fail", "Merge it when the tests fail", "when", "unless"],
    ["what is forbidden", "Use pnpm, not npm", "Use npm, not pnpm", "npm", "pnpm"],
    ["yes and no", "Deploy on Fridays", "Do not deploy on Fridays", "not", "not"],
    ["can and can't", "Guests can open the door", "Guests can't open the door", "can't", "can"],
    ["on and off", "The cache is on", "The cache is off", "off", "on"],
    ["before and then", "Run the tests before pushing", "Push, then run the tests", "then", "before"],
    ["this and that", "Use pnpm in this repo", "Use pnpm in that repo", "that", "that"],
    ["here and there", "The office is here", "The office is there", "there", "there"],
    ["less in it", "Use pnpm in the api package", "Use pnpm", "in", "in"],
  ])("%s", (_, a, b, forward, reverse) => {
    expect(bothWays(a, b)).toEqual([forward, reverse]);
  });

  // Each of them would have confirmed the old sentence and lost the new one.
  it.each([
    ["two people changed places", "Always cc Arben when Drita opens an incident", "Always cc Drita when Arben opens an incident"],
    ["who reviews whom", "Let Besa review the pull requests that Ilir writes", "Let Ilir review the pull requests that Besa writes"],
    ["who came after whom", "Drita replaced Arben", "Arben replaced Drita"],
    ["two names beside each other", "Give Drita Arben's key", "Give Arben Drita's key"],
    ["whose key goes to whom", "Give the client the server key", "Give the server the client key"],
    ["two sides", "The client must validate the server certificate", "The server must validate the client certificate"],
    ["who calls whom", "The frontend calls the backend", "The backend calls the frontend"],
    ["must and may", "You must sign every commit on the release branch", "You may sign every commit on the release branch"],
    ["should and can", "The job should run at night", "The job can run at night"],
    ["forbidden and not needed", "Do not sign the commits", "You do not have to sign the commits"],
    ["never and need not", "Don't run the slow tests", "You don't need to run the slow tests"],
    ["we and they", "We deploy on Fridays", "They deploy on Fridays"],
    ["mine and yours", "Push it to my branch", "Push it to your branch"],
    ["was and is", "The staging server was in Frankfurt", "The staging server is in Frankfurt"],
    ["will and is", "Drita will own the queue", "Drita owns the queue"],
    ["two places in small letters", "Use the eu bucket for the exports", "Use the us bucket for the exports"],
    ["a condition that is gone", "Rebase the branch if it is behind", "Rebase the branch"],
    ["a place that is gone", "Run the linter on the billing service", "Run the linter"],
    ["all and this one", "All repositories need a changelog", "This repository needs a changelog"],
    ["the same words more often", "Keep the old key beside the new key", "Keep the old key beside the new"],
    ["forbidden and needless", "Do not sign the commits", "You need not sign the commits"],
    ["don't and needn't", "Don't sign the commits", "You needn't sign the commits"],
    ["who has whom", "The project has an owner", "The owner has a project"],
    ["who needs whom", "The worker needs the api key", "The api key needs the worker"],
    ["who alone and when alone", "Only Drita deploys on Fridays", "Drita deploys only on Fridays"],
    ["the first ones and first of all", "Check the first numbers", "Check the numbers first"],
    ["two numbers that changed places", "Team 3 has 5 members", "Team 5 has 3 members"],
    ["who are what", "Admins are owners", "Owners are admins"],
    ["who are what in one place", "Guests in Berlin are members", "Members are guests in Berlin"],
    ["two days in Albanian", "Takimi është të hënën, jo të martën", "Takimi është të martën, jo të hënën"],
    ["only in Albanian", "Përdor vetëm pnpm", "Përdor pnpm"],
    ["from and to in German", "Rechnungen gehen an Mira", "Rechnungen gehen von Mira"],
    ["one of the two and both", "Both owners must agree", "Either owner must agree"],
    ["one sign more", "Write the engine in C", "Write the engine in C++"],
    ["another currency", "The licence costs $5", "The licence costs €5"],
    ["more and less", "Retry when the load is > 80", "Retry when the load is < 80"],
    ["below zero", "Set the offset to 5", "Set the offset to -5"],
    ["part and whole", "Keep 10 of the logs", "Keep 10% of the logs"],
    ["a note and no", "Send notes to Arben", "Send no to Arben"],
    ["with and for", "Write the report with Arben", "Write the report for Arben"],
    ["at and in", "Restart it at 5", "Restart it in 5"],
    ["as and and", "Use the port as the key", "Use the port and the key"],
    ["a note and nothing", "Write a note to Arben", "Write to Arben"],
    ["whose code who reviews", "We review their code", "They review our code"],
    ["whom to tell", "Tell me before you deploy", "Tell them before we deploy"],
    ["who asks", "Never ask Drita", "Drita never asks"],
    ["out with it and not", "Don't print the token", "Print the token out"],
    ["only he", "Arben may merge to main", "Just Arben may merge to main"],
    ["only he, typed in small letters", "arben may merge to main", "just arben may merge to main"],
    ["only for that", "Use Docker for tests", "Use Docker just for tests"],
    ["only that one", "Use pnpm", "Use just pnpm"],
    ["only these things", "Run tests on main", "Run just tests on main"],
    ["only so many", "Keep 5 rows", "Keep just 5 rows"],
    ["would and do", "We would deploy on Fridays", "We deploy on Fridays"],
    ["what the part at the beginning belongs to", "In tests the worker needs the api key", "The api key in tests needs the worker"],
  ])("%s", (_, a, b) => expect(bothWays(a, b)).not.toContain(null));
});

describe("what overrules a model", () => {
  it.each([
    ["The queue is owned by Drita", "The queue is owned by Arben", "Arben"],
    ["Arben owns the queue", "Drita owns the queue", "Drita"],
    ["Ilir approves releases.", "The release manager approves releases.", "Ilir"],
    ["Keep 100 rows", "Keep rows", "100"],
    ["Keep rows", "Keep 100 rows", "100"],
    ["Use Chrome in the tests", "Use the browser in the tests", "Chrome"],
    ["Arben reports to Drita", "Drita reports to Arben", "Drita"],
    ["Use the EU bucket", "Use the US bucket", "US"],
    ["Use pnpm in this repo", "Use pnpm in that repo", "that"],
    ["The client asks the server", "The server asks the client", "server"],
    ["Invoices depend on the ledger", "In production the ledger depends on invoices", "invoices"],
    ["We deploy on Fridays", "They deploy on Fridays", "We"],
    ["Arben may merge to main", "Arben must merge to main", "may"],
    ["Merge it when the tests pass", "Merge it unless the tests pass", "unless"],
    // It has read both, and these may well be the same.
    ["Use pytest here", "Use unittest here", null],
    ["Keep answers short", "Answers should be brief", null],
    ["Begin with the tests", "Start with the tests", null],
    ["Never share the key in public", "The key should never be shared in public", null],
    ["Avoid force pushes", "Never force push", null],
  ])("two entries: %j and %j", (before, next, changed) => expect(changedDetail(before, next)).toBe(changed));

  it.each([
    ["um ask Drita before you touch the 3 billing tables", "Ask Drita before touching the 3 billing tables.", null],
    ["always uh use uv not pip", "Use uv for installs, not pip.", null],
    ["I prefer pnpm", "Use pnpm.", null],
    ["Ask Drita about the billing tables", "Ask Drita about the billing tables in Postgres.", "Postgres"],
    ["Drita owns the support queue.", "Drita and Arben own the support queue.", "Arben"],
    ["the queue belongs to him", "Arben owns the queue.", "Arben"],
    ["We deploy on Fridays.", "They deploy on Fridays.", "We"],
    ["always use pnpm", "Always use pnpm, never npm.", null],
    ["The cache depends on the database", "The database depends on the cache", "database"],
    ["Use pnpm instead of npm", "Use npm instead of pnpm for installs", "pnpm"],
    ["Deploy only on Fridays", "Deploy on Fridays", "only"],
    ["Deploy on Fridays", "Deploy only on Fridays", "only"],
    ["Merge it when the tests pass", "Merge it unless the tests pass", "when"],
    ["Rebase it if it is behind", "Rebase it", "if"],
    ["You must sign every commit", "You may sign every commit", "may"],
    ["You need not sign the commits", "Do not sign the commits", "need"],
    ["You do not have to sign the commits", "Do not sign the commits", "have"],
    ["The office was in Pristina", "The office is in Pristina", "was"],
    ["Keep 100 rows", "Keep 200 rows", "100"],
    ["Use the port", "Use port 4000", "4000"],
    ["Arben owns the support queue.", "Drita owns the support queue.", "Arben"],
    ["always ask arben before deploying the api", "Always ask Drita before deploying the API.", "Drita"],
    ["always ask arben before deploying the api", "Ask Drita before any deployment of the API.", "Drita"],
    ["arben owns the queue", "Drita owns the queue", "Drita"],
    ["Use the eu bucket for the exports", "Use the us bucket for the exports", "us"],
    ["Ilir approves releases.", "The release manager approves releases.", "Ilir"],
    ["The client asks the server", "The server asks the client", "server"],
    ["The cache is on", "The cache is off", "off"],
    ["Always ask before a release", "Never ask before a release", "Never"],
    ["Use datewise for the dates", "Use chrono-lite for the dates", "chrono"],
    ["use tabs, the wide ones", "Use tabs, the wide ones, and never spaces.", null],
    ["the cache is on", "The cache of the shop is off", "off"],
    ["Never deploy on Fridays, ask Drita", "Never deploy on Fridays, do not ask Drita", "not"],
    ["the cache is off, um, for now", "The cache is off.", null],
    ["we don't have a staging server", "There is no staging server.", null],
    ["use pnpm here", "Use pnpm in this repository.", null],
    ["it costs 5$ each time", "It costs 5 dollars each time.", null],
    ["Drita owns the queue", "Mark and Drita own the queue", "Mark"],
    ["Use pnpm", "Mark uses pnpm", "Mark"],
    ["mark every change", "Mark every change.", null],
    ["Deploy on Fridays", "They deploy on Fridays", "They"],
    ["Deploy on Fridays", "She deploys on Fridays", "She"],
    ["Deploy on Fridays", "We deploy on Fridays", null],
    ["they deploy on fridays", "They deploy only on demand, and on Fridays", "only"],
    ["ask her first, she owns the queue", "Ask her first. She owns the queue.", null],
    ["Use Docker just for tests", "Use Docker for tests", "just"],
    ["just use docker for tests", "Use Docker for tests.", null],
  ])("better words for %j: %j", (said, reworded, lost) => expect(lostInRewording(said, reworded)).toBe(lost));

  // Without reading it nobody can tell whether "just" is "only" here. A model may.
  it.each([["Format just changed files", "Format changed files"], ["Lint just edited files", "Lint edited files"], ["Just archive the logs", "Archive the logs"], ["You can just archive the logs", "You can archive the logs"], ["The api just works", "The api works"]])("leaves %j and %j to a model", (one, other) => {
    expect(bothWays(one, other)).toEqual(["just", "just"].map((word) => expect.stringMatching(new RegExp(word, "i"))));
    expect([changedDetail(one, other), changedDetail(other, one), lostInRewording(one, `${other}.`)]).toEqual([null, null, null]);
  });

  it.each([
    ["Use Docker just for tests", "Use Docker for tests"], ["Push just to main", "Push to main"], ["Run just tests", "Run tests"], ["Just tests run on main", "Tests run on main"],
    ["Keep just 5 rows", "Keep 5 rows"], ["Read just `api/`", "Read `api/`"], ["just arben may merge", "arben may merge"], ["Use just this tool", "Use this tool"],
    ["Use pnpm. Just tests run on main", "Use pnpm. Tests run on main"], ["just Drita merges", "Drita merges"],
  ])("but not %j and %j", (one, other) => expect([changedDetail(one, other), changedDetail(other, one)]).toEqual(["just", "just"].map((word) => expect.stringMatching(new RegExp(word, "i")))));

  it("may take a name or a number from what was said around it", () => {
    const around = "Drita is back on Monday. The old port was 4000.";
    expect(lostInRewording("she owns the queue and nobody else", "Drita owns the queue, nobody else.", around)).toBeNull();
    expect(lostInRewording("she owns the queue and nobody else", "Drita owns the queue, nobody else.")).toBe("Drita");
    expect(lostInRewording("ask her before a release", "Ask Ines before a release.", "Ines is back.")).toBeNull();
    expect(lostInRewording("she owns the queue", "The intern owns the queue.", "Ask the intern first.")).toBeNull();
    expect(lostInRewording("she owns the queue", "The intern owns the queue.")).toBe("intern");
    expect(lostInRewording("deploy on fridays", "They deploy on Fridays.", "How does their team do it?")).toBeNull();
    expect(lostInRewording("use the old port again", "Use the old port 4000 again.", around)).toBeNull();
    expect(lostInRewording("use the old port again", "Use the old port 5000 again.", around)).toBe("5000");
  });

});

// It takes well below a second. Read again from every word on, a text like these takes ten and more. The limits lie
// between the two, so a busy machine does not fail them.
describe("a very long text", () => {
  it.each([
    "The billing database at Acme is led by Arben this quarter. ", "twenty ", "hundred ", "1,", "a'b", "ings", "not ", "she ", "when it is over ",
  ])("is compared in little time: %j", (piece) => {
    const text = piece.repeat(Math.ceil(100_000 / piece.length));
    const start = performance.now();
    expect(changedWord(text, text)).toBeNull();
    expect(changedWord(text, `${text} x`)).toBe("x");
    expect(changedDetail(text, `x ${text}`)).toBeNull();
    expect(lostInRewording(text, `${text} never x`, text)).toBeNull();
    expect(performance.now() - start).toBeLessThan(8_000);
  });

  it("is read once for its last sign", () => {
    const text = `${"!".repeat(200_000)}x`;
    const start = performance.now();
    expect(normalizeDedupeText(`${text} . ;`)).toBe(text);
    expect(performance.now() - start).toBeLessThan(8_000);
  });
});
