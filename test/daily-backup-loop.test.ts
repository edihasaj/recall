import { execFile } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import type { RecallDb } from "../src/db/client.js";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), execFile: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// The service made a backup only at its start. One that had run for three days had none of these days.
it("makes a backup for each day on which the service goes on, in a process of its own", async () => {
  for (const loop of ["MAINTENANCE", "DISPATCHER", "CLEANUP", "QUALITY_SNAPSHOT", "RELIABILITY_PROBE", "RELIABILITY_VERDICT"]) vi.stubEnv(`RECALL_${loop}_ENABLED`, "false");
  vi.useFakeTimers();
  const { startBackgroundLoops } = await import("../src/daemon/loops.js");
  startBackgroundLoops({} as RecallDb, "/app/dist/cli.js");
  expect(execFile).not.toHaveBeenCalled();
  vi.advanceTimersByTime(24 * 3_600_000);
  const calls = vi.mocked(execFile).mock.calls as unknown as Array<[string, string[], object, (error: Error | null) => void]>;
  expect(calls.map(([program, args]) => [program, args])).toEqual(Array(4).fill([process.execPath, ["/app/dist/cli.js", "db", "backup"]]));
  const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
  calls[0]![3](new Error("the disk is full"));
  calls[1]![3](null);
  expect(said.mock.calls).toEqual([["[recall] daily backup failed: the disk is full"]]);
});
