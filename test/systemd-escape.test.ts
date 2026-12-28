import { describe, expect, it } from "vitest";
import { escapeSystemdValue, parseSystemdEnvironment, unescapeSystemdValue } from "../src/daemon/systemd.js";

describe("systemd environment values", () => {
  it("keeps a line break inside one line of the unit file and reads it back", () => {
    const value = 'first line\nsecond "quoted" line\\n 100%';
    const line = `Environment="RECALL_TEST=${escapeSystemdValue(value)}"`;
    expect(line.split("\n")).toHaveLength(1);
    expect(parseSystemdEnvironment(`${line}\n`)).toEqual({ RECALL_TEST: value });
  });

  it("unescapes in one pass, so an escaped backslash before n stays two characters", () => {
    expect(unescapeSystemdValue(escapeSystemdValue("\\n"))).toBe("\\n");
    expect(unescapeSystemdValue("a%%b")).toBe("a%b");
  });
});
