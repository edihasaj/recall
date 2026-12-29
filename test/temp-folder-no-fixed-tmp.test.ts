import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// A fixed "/tmp/…" prefix escapes the one folder test/setup/temp-folder.ts
// creates and removes, so the folder (and anything written into it later)
// stays behind. Every test folder must be rooted at tmpdir() instead.
const fixedTmpFolder = new RegExp(`(?:mkdtempSync|makeTemp)\\(\\s*["'\`]/${"tmp"}/`);
const testDir = dirname(fileURLToPath(import.meta.url));

it("no test file makes a folder at a fixed /tmp/ place", () => {
  const offenders: string[] = [];
  for (const entry of readdirSync(testDir, { recursive: true })) {
    if (typeof entry !== "string" || !entry.endsWith(".test.ts")) continue;
    if (fixedTmpFolder.test(readFileSync(join(testDir, entry), "utf8"))) offenders.push(entry);
  }
  expect(offenders).toEqual([]);
});
