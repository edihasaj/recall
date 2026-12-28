import { describe, expect, it } from "vitest";
import { isEligibleForOwnCapture, truncateOwnCaptureText } from "../src/capture/correction-detect.js";

describe("own model capture text", () => {
  it("leaves out fenced code and needs 8 characters of the rest", () => {
    expect(isEligibleForOwnCapture("```ts\nconst x = 1;\n```\nalways use pnpm here")).toBe(true);
    expect(isEligibleForOwnCapture("```ts\nconst x = 1;\n```\nok")).toBe(false);
    expect(isEligibleForOwnCapture("```ts\nconst x = 1; a long unclosed block")).toBe(false);
    expect(isEligibleForOwnCapture("short")).toBe(false);
    expect(isEligibleForOwnCapture("we use X for this")).toBe(true);
  });

  it("sends the whole message, code included, when it is eligible", () => {
    const message = "always use pnpm\n```ts\nconst x = 1;\n```";
    expect(isEligibleForOwnCapture(message)).toBe(true);
    expect(truncateOwnCaptureText(message)).toBe(message);
  });

  it("never cuts an emoji in two at either cut", () => {
    const headCut = truncateOwnCaptureText(`${"a".repeat(4999)}😀${"b".repeat(3000)}`);
    expect(headCut.split(" […] ")[0]).toBe("a".repeat(4999));
    const tailCut = truncateOwnCaptureText(`${"a".repeat(6000)}😀${"c".repeat(1999)}`);
    expect(tailCut.split(" […] ")[1]).toBe("c".repeat(1999));
    expect(tailCut).not.toMatch(/[\uD800-\uDFFF]/);
  });
});
