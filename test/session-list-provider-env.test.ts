import { describe, expect, it } from "vitest";
import {
  readDaemonPassthroughEnvironment,
  resolveDaemonPassthroughEnvironment,
} from "../src/daemon/provider-env.js";

describe("RECALL_SESSION_LIST reaches the daemon service", () => {
  it("resolve keeps a set value and prefers the current shell value", () => {
    expect(resolveDaemonPassthroughEnvironment({ RECALL_SESSION_LIST: "confirmed" }))
      .toEqual({ RECALL_SESSION_LIST: "confirmed" });
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST: "off" }, { RECALL_SESSION_LIST: "all" },
    )).toEqual({ RECALL_SESSION_LIST: "off" });
    expect(resolveDaemonPassthroughEnvironment({}, { RECALL_SESSION_LIST: "confirmed" }))
      .toEqual({ RECALL_SESSION_LIST: "confirmed" });
    expect(resolveDaemonPassthroughEnvironment({ RECALL_SESSION_LIST: "  " })).toEqual({});
  });

  it("read picks the setting back out of an installed service environment", () => {
    expect(readDaemonPassthroughEnvironment({
      RECALL_SESSION_LIST: "confirmed", RECALL_PORT: "7890",
    })).toEqual({ RECALL_SESSION_LIST: "confirmed" });
    expect(readDaemonPassthroughEnvironment({ RECALL_SESSION_LIST: 42 })).toEqual({});
  });
});

describe("RECALL_SESSION_LIST_COMPACT reaches the daemon service", () => {
  it("install: resolve keeps a set value, alongside RECALL_SESSION_LIST", () => {
    expect(resolveDaemonPassthroughEnvironment({ RECALL_SESSION_LIST_COMPACT: "true" }))
      .toEqual({ RECALL_SESSION_LIST_COMPACT: "true" });
    expect(resolveDaemonPassthroughEnvironment({
      RECALL_SESSION_LIST: "confirmed", RECALL_SESSION_LIST_COMPACT: "true",
    })).toEqual({ RECALL_SESSION_LIST: "confirmed", RECALL_SESSION_LIST_COMPACT: "true" });
    // The current shell value wins over the installed one.
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST_COMPACT: "false" }, { RECALL_SESSION_LIST_COMPACT: "true" },
    )).toEqual({ RECALL_SESSION_LIST_COMPACT: "false" });
  });

  it("preserve: resolve keeps the installed value when the shell does not define it", () => {
    expect(resolveDaemonPassthroughEnvironment({}, { RECALL_SESSION_LIST_COMPACT: "true" }))
      .toEqual({ RECALL_SESSION_LIST_COMPACT: "true" });
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST: "all" }, { RECALL_SESSION_LIST_COMPACT: "true" },
    )).toEqual({ RECALL_SESSION_LIST: "all", RECALL_SESSION_LIST_COMPACT: "true" });
  });

  it("clear: an explicit empty or blank shell value removes the installed value", () => {
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST_COMPACT: "" }, { RECALL_SESSION_LIST_COMPACT: "true" },
    )).toEqual({});
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST_COMPACT: "  " }, { RECALL_SESSION_LIST_COMPACT: "true" },
    )).toEqual({});
    // Clearing one key leaves the other installed value alone.
    expect(resolveDaemonPassthroughEnvironment(
      { RECALL_SESSION_LIST_COMPACT: "" },
      { RECALL_SESSION_LIST: "confirmed", RECALL_SESSION_LIST_COMPACT: "true" },
    )).toEqual({ RECALL_SESSION_LIST: "confirmed" });
  });

  it("read picks the setting back out of an installed service environment", () => {
    expect(readDaemonPassthroughEnvironment({
      RECALL_SESSION_LIST_COMPACT: "true", RECALL_PORT: "7890",
    })).toEqual({ RECALL_SESSION_LIST_COMPACT: "true" });
    expect(readDaemonPassthroughEnvironment({ RECALL_SESSION_LIST_COMPACT: 42 })).toEqual({});
    expect(readDaemonPassthroughEnvironment({ RECALL_SESSION_LIST_COMPACT: "  " })).toEqual({});
  });
});
