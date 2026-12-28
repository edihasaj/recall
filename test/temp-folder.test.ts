import { tmpdir } from "node:os";
import { basename } from "node:path";
import { expect, it } from "vitest";

it("keeps the folders of all tests in one place that is removed at the end", () => {
  expect(basename(tmpdir())).toMatch(/^recall-tests-/);
});
