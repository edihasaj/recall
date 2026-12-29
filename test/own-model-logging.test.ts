import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDispatcherKinds } from "../src/maintenance/dispatcher.js";
import { dispatcherDormantMessage } from "../src/maintenance/dispatch-scheduling.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dispatcher log lines", () => {
  it("logs an unknown kind name once per process, not in every round", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(parseDispatcherKinds("bogus-kind-once")).toEqual([]);
    expect(parseDispatcherKinds("bogus-kind-once")).toEqual([]);
    expect(log.mock.calls.filter((call) => String(call[0]).includes("bogus-kind-once"))).toHaveLength(1);
  });

  it("names broken own settings and the reason when nothing can be used", () => {
    expect(dispatcherDormantMessage("The own model name is missing.")).toContain("own model settings cannot be used. The own model name is missing.");
    expect(dispatcherDormantMessage(null)).toContain("no LLM provider configured");
  });
});
