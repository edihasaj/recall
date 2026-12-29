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
