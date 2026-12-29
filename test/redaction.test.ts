import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderPack } from "../src/compiler/context-render.js";
import { redactSensitiveText, redactTypedMessage, withoutSecret } from "../src/security/redaction.js";
import type { MemoryItem } from "../src/types.js";

function linesOf(name: string): string[] {
  return readFileSync(new URL(`./fixtures/redaction/${name}.txt`, import.meta.url), "utf8")
    .split("\n").filter((line) => line && !line.startsWith("# "));
}
const read = (line: string): string => line.replace(/\\([n\\])/g, (_, sign: string) => (sign === "n" ? "\n" : sign));

const GOES = linesOf("goes").map((line) => {
  const [values, message] = line.split("\t") as [string, string];
  return { message: read(message), values: values.split(" & ").map(read) };
});
const STAYS = linesOf("stays").map(read);

// Put together here, because a scanner would take the whole one for a real key.
const key = (...parts: string[]): string => parts.join("");
const LETTERS = "abcdefghijklmnopqrstuvwx";
const KNOWN_KEYS = {
  "GitHub, classic": key("gh", "p_", LETTERS),
  "GitHub, fine-grained": key("github", "_pat_11ABCDEFG0", LETTERS, "_", LETTERS),
  GitLab: key("gl", "pat-", LETTERS),
  npm: key("np", "m_1234567890", LETTERS, "12"),
  AWS: key("AK", "IA1234567890ABCDEF"),
  Slack: key("xo", "xb-123456789012-", LETTERS),
  Stripe: key("sk", "_live_1234", LETTERS),
  "a webhook": key("wh", "sec_1234", LETTERS),
  "Google, API": key("AI", "zaSyA1234567890", LETTERS),
  "Google, client": key("GOC", "SPX-1234", LETTERS),
  SendGrid: key("S", "G.1234567890ab.", LETTERS),
  Resend: key("r", "e_12345678_", LETTERS),
  Telegram: key("1234567890", ":AA", LETTERS, LETTERS),
  age: key("AGE", "-SECRET-KEY-1", "QYQSZQGP".repeat(5)),
  "a web token": key("ey", "JhbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiIxMjMifQ.", LETTERS),
};
const PRIVATE_KEY = key("-----BEGIN ", "PRIVATE KEY-----");
const PRIVATE_KEY_END = key("-----END ", "PRIVATE KEY-----");

describe("redactSensitiveText", () => {
  it.each(GOES)("blanks the value in $message", ({ message, values }) => {
    const shown = redactSensitiveText(message);
    expect(values.filter((value) => shown.includes(value))).toEqual([]);
    expect(shown).toContain("[REDACTED]");
    // A second time changes nothing more.
    expect(redactSensitiveText(shown)).toBe(shown);
  });

  it.each(STAYS)("leaves %j as it is", (message) => {
    expect(redactSensitiveText(message)).toBe(message);
  });

  it.each(Object.entries(KNOWN_KEYS))("knows the key of %s without a word about it", (_, value) => {
    expect(redactSensitiveText(`Use ${value}, please.`)).toBe("Use [REDACTED], please.");
    expect(redactSensitiveText(`"${value}"`)).toBe('"[REDACTED]"');
  });

  it("keeps the rest of the sentence", () => {
    expect(redactSensitiveText("The staging password is Tr0ub4dor-Q8x, and the deploy key lives in /etc/acme/deploy.pem."))
      .toBe("The staging password is [REDACTED], and the deploy key lives in /etc/acme/deploy.pem.");
    expect(redactSensitiveText("postgres://app:s3cr3t@db.acme.test:5432/app")).toBe("postgres://app:[REDACTED]@db.acme.test:5432/app");
    expect(redactSensitiveText(`https://hooks.${"slack"}.com/services/T0AB12CD3/B0AB12CD3/${LETTERS}`)).toBe(`https://hooks.${"slack"}.com/services/[REDACTED]`);
    expect(redactSensitiveText("see src/services/TEMPLATES/mail.ts and /api/webhooks/list")).toBe("see src/services/TEMPLATES/mail.ts and /api/webhooks/list");
    expect(redactSensitiveText(`https://${"discord"}.com/api/webhooks/123456789012345678/${LETTERS}`)).toBe(`https://${"discord"}.com/api/webhooks/123456789012345678/[REDACTED]`);
  });

  it("blanks a private key, also one that was cut off, and nothing around it", () => {
    const lines = `MIIEvQIBADANBgkqhkiG9w0BAQEF\nAASCBKcwggSjAgEAAoIBAQC7\nabc=`;
    expect(redactSensitiveText(`Before.\n${PRIVATE_KEY}\n${lines}\n${PRIVATE_KEY_END}\nAfter it.`)).toBe("Before.\n[REDACTED]\nAfter it.");
    expect(redactSensitiveText(`Before.\n${PRIVATE_KEY}\n${lines}`)).toBe("Before.\n[REDACTED]");
    expect(redactSensitiveText(`"${PRIVATE_KEY}\\nMIIEvQIBADANBgkqhkiG9w0BAQEF\\n${PRIVATE_KEY_END}\\n", next`)).toBe('"[REDACTED]\\n", next');
    // A sentence about such keys holds none, and a certificate is public.
    const about = `Look for \`${PRIVATE_KEY}\` in every file, then tell me which ones have it.`;
    expect(redactSensitiveText(about)).toBe(about);
    const certificate = `${key("-----BEGIN ", "CERTIFICATE-----")}\n${lines}\n${key("-----END ", "CERTIFICATE-----")}\nAfter it.`;
    expect(redactSensitiveText(certificate)).toBe(certificate);
  });

  it("takes a value that is longer than any word as a whole", () => {
    const long = "aB3dE5fG7hJ9".repeat(300);
    expect(redactSensitiveText(`The token is ${long} and it works.`)).toBe("The token is [REDACTED] and it works.");
    expect(redactSensitiveText(`Authorization: Bearer ${long}`)).toBe("Authorization: Bearer [REDACTED]");
  });

  // Reading such a text again from every word on would take minutes.
  it.each([
    "password is ", "password ", "password:/", "password.", "password 1-", "pin 12 ", "key ", "door code ", "a@", "://a:", "user a pass ",
    `${PRIVATE_KEY}\nMIIabc12\n`, "eyJaaaaaaaa.", "a-", "`password`, ", "\"password\": ",
  ])("reads 50,000 characters of %j in little time", (chunk) => {
    const started = performance.now();
    redactSensitiveText(chunk.repeat(Math.ceil(50_000 / chunk.length)));
    expect(performance.now() - started).toBeLessThan(8_000);
  });
});

describe("a value that stands there twice", () => {
  it("is left alone where it is an ordinary word, a year or a part of something longer", () => {
    expect(redactSensitiveText("The admin password is admin. Open the admin page.")).toBe("The admin password is [REDACTED]. Open the admin page.");
    expect(redactSensitiveText("The pin is 2026. We ship in 2026.")).toBe("The pin is [REDACTED]. We ship in 2026.");
    expect(redactSensitiveText("The wifi pass is sommer24. The room is sommer245.")).toBe("The wifi pass is [REDACTED]. The room is sommer245.");
  });

  it.each([
    ["one word before a long list", `password is Qx8!mzPw9 ${"Qx8!mzPw9 ".repeat(40_000)}`],
    ["a word before each value", "password Qx8!mzPw9 ".repeat(10_000)],
    ["many words before a long list", "password ".repeat(15_000) + "Qx8!mzPw9 ".repeat(15_000)],
    ["codes in a list", `recovery codes: ${"ab12-cd34 ".repeat(40_000)}`],
  ])("does not take longer and longer: %s", (_, text) => {
    const start = performance.now();
    expect(redactSensitiveText(text)).not.toMatch(/Qx8|ab12/);
    expect(performance.now() - start).toBeLessThan(8_000);
  });

  it("does not stop a long text full of them", () => {
    const shown = redactSensitiveText("password k7Qm2xV9pL4w ".repeat(5000));
    expect(shown).toBe("password [REDACTED] ".repeat(5000));
  });
});

describe("redactTypedMessage", () => {
  it.each(["Tr0ub4dor-Q8x", " sess-41de-88aa-20bc-7f3e\n", "xK9#mQ2vL!", "$&aB3$'x9Q"])("takes %j for a key that an agent asked for", (message) => {
    expect(redactTypedMessage(message)).toBe(message.replace(message.trim(), () => "[REDACTED]"));
  });

  it.each(["4711", "2580#", " 47 11 12 "])("takes the number %j for a code that an agent asked for", (message) => {
    expect(redactTypedMessage(message).trim()).toBe("[REDACTED]");
  });

  it.each(["8", "120", "2026-12-29", "10:30", "continue", "phase2", "v2.1.0", "README.md", "8f14e45fceea167a5a36dedd4bea2543c1d2e3f4", "/Users/mira/notes-2027", "https://acme.test/a1b2c3"])("but not %j", (message) => {
    expect(redactTypedMessage(message)).toBe(message);
  });

  it("does the same as elsewhere for a sentence, and elsewhere an id stays an id", () => {
    expect(redactTypedMessage("the wifi pass is sommer24")).toBe("the wifi pass is [REDACTED]");
    for (const id of ["source_5a8f5f1c2d3e4b5a", "toolu_01Hff4xo3n2vTnTXhD", "sess-41de-88aa-20bc-7f3e"]) expect(redactSensitiveText(id)).toBe(id);
  });
});

describe("withoutSecret", () => {
  it("drops a sentence that says nothing without its password", () => {
    expect(withoutSecret("The staging password is Tr0ub4dor-Q8x.")).toBeNull();
    expect(withoutSecret("The staging password is [REDACTED].")).toBeNull();
    expect(withoutSecret("Log in with a key, e.g. sk-abcdefghijklmnop1234.")).toBeNull();
  });

  // An ordinary word behind a switch can be a mistake of ours. Then only the word is lost, and not the rule.
  it.each([
    ["Avoid --password sunshine in every script.", "Avoid --password [REDACTED] in every script."],
    ["Log in with docker login -u mira -p Sommer2024 registry.acme.test", "Log in with docker login -u mira -p [REDACTED] registry.acme.test"],
    ["Restore it with mysql -u root -pSommer2024 shop", "Restore it with mysql -u root -p[REDACTED] shop"],
    ["Ask it with curl -u admin:*Hj7!x https://api.test", "Ask it with curl -u admin:[REDACTED] https://api.test"],
    ['Ask it with curl -H "Authorization: Bearer abcdef" https://api.test', 'Ask it with curl -H "Authorization: Bearer [REDACTED]" https://api.test'],
    ["Every call needs the api-key: meadowlark", "Every call needs the api-key: [REDACTED]"],
    ["Set DATABASE_PASSWORD=Sommer2024 before the tests.", "Set DATABASE_PASSWORD=[REDACTED] before the tests."],
  ])("keeps how to call something: %j", (text, kept) => expect(withoutSecret(text)).toBe(kept));

  it("does not take a sentence for a setting", () => expect(withoutSecret("My PIN = 4711. Use pnpm.")).toBe("Use pnpm."));

  it("does not take a hyphen in a word for a switch", () => expect(withoutSecret("The check-in [REDACTED] is for guests")).toBeNull());

  it("keeps an address without the password in it, and everything harmless", () => {
    expect(withoutSecret("The tests use postgres://app:s3cr3t@localhost:5433/test.")).toBe("The tests use postgres://app:[REDACTED]@localhost:5433/test.");
    expect(withoutSecret("Always use pnpm, never npm.")).toBe("Always use pnpm, never npm.");
    expect(withoutSecret("The staging password is Tr0ub4dor-Q8x. Mira owns the server.\nAsk her!")).toBe("Mira owns the server. Ask her!");
    expect(withoutSecret("The wifi pass is sommer24; deploys go through Jenkins.")).toBe("deploys go through Jenkins.");
    expect(withoutSecret("Codes change, e.g. the pin is 4711. Mira owns the kitchen.")).toBe("Mira owns the kitchen.");
    expect(withoutSecret('Call it with curl -u "$USER:$TOKEN" https://api.test')).toBe('Call it with curl -u "$USER:$TOKEN" https://api.test');
  });
});

describe("what an agent is shown", () => {
  it("holds no password of an older entry", () => {
    const memory = {
      id: "m-1", type: "rule", text: "The staging password is Tr0ub4dor-Q8x.", scope: "repo", path_scope: null, repo: "acme/shop",
      status: "active", confidence: 0.9, source: "user_correction", evidence: [], capture_context: null, supersedes: null,
      created_at: "2026-12-07T00:00:00.000Z", updated_at: "2026-12-07T00:00:00.000Z", auto_inject: true,
    } as unknown as MemoryItem;
    const pack = renderPack([memory], "acme/shop");
    expect(pack).toContain("The staging password is [REDACTED].");
    expect(pack).not.toContain("Tr0ub4dor");
  });
});
