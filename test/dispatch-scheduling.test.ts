import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISPATCHER_STARTUP_DELAY_MS,
  dispatchBatchNeedsContinuation,
  dispatchRounds,
  maintenanceCreatedDispatchableTasks,
  scheduleDispatcherStartupWake,
} from "../src/maintenance/dispatch-scheduling.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("maintenance dispatcher scheduling", () => {
  it("wakes only when backlog caps leave new tasks pending", () => {
    expect(maintenanceCreatedDispatchableTasks({
      maintenance_tasks_enqueued: 129,
      maintenance_tasks_dropped: 129,
      maintenance_tasks_invalid: 0,
    })).toBe(false);
    expect(maintenanceCreatedDispatchableTasks({
      maintenance_tasks_enqueued: 109,
      maintenance_tasks_dropped: 99,
      maintenance_tasks_invalid: 0,
    })).toBe(true);
  });

  it("continues a full successful batch but pauses after transient releases", () => {
    expect(dispatchBatchNeedsContinuation({ attempted: 5, released: 0 }, 5)).toBe(true);
    expect(dispatchBatchNeedsContinuation({ attempted: 4, released: 0 }, 5)).toBe(false);
    expect(dispatchBatchNeedsContinuation({ attempted: 5, released: 1 }, 5)).toBe(false);
  });

  it("keeps going on an own batch that had failures, but not when the server is away", () => {
    expect(dispatchBatchNeedsContinuation({ attempted: 5, released: 5, provider: "own" }, 5)).toBe(true);
    expect(dispatchBatchNeedsContinuation({ attempted: 4, released: 0, provider: "own" }, 5)).toBe(false);
    expect(dispatchBatchNeedsContinuation({ attempted: 1, released: 1, provider: "own", server_unavailable: true }, 5)).toBe(false);
    expect(dispatchBatchNeedsContinuation({ attempted: 5, released: 1, provider: "openai" }, 5)).toBe(false);
  });

  describe("the rounds", () => {
    beforeEach(() => vi.useFakeTimers({ now: 0 }));
    /** Each round takes ten seconds. Returns the seconds at which one started. */
    const rounds = (round: () => Promise<string | null> = async () => null) => {
      const started: number[] = [];
      const made = dispatchRounds(async () => {
        started.push(Date.now() / 1_000);
        await new Promise((done) => setTimeout(done, 10_000));
        return round();
      });
      return { ...made, started };
    };

    it("make one of a burst", async () => {
      const { wake, started } = rounds();
      for (let i = 0; i < 3; i += 1) wake();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual([3]);
    });

    it("read what comes in during one of them right after it, and never two at a time", async () => {
      const { wake, started } = rounds();
      wake();
      await vi.advanceTimersByTimeAsync(5_000);
      wake();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual([3, 16]);
    });

    it("take up what has to wait when its time has come", async () => {
      const waits = [new Date(900_000).toISOString(), null];
      const { run, started } = rounds(async () => waits.shift()!);
      await Promise.all([run(), vi.advanceTimersByTimeAsync(3_600_000)]);
      expect(started).toEqual([0, 903]);
    });

    it("know only the next time, also when another round comes before it", async () => {
      const waits = [new Date(900_000).toISOString(), new Date(1_800_000).toISOString(), null];
      const { run, wake, started } = rounds(async () => waits.shift() ?? null);
      await Promise.all([run(), vi.advanceTimersByTimeAsync(20_000)]);
      wake();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(started).toEqual([0, 23, 1_803]);
    });

    it("wait a day at most, for nothing that is no time, and not at all for what has come meanwhile", async () => {
      const waits = [new Date(60 * 86_400_000).toISOString(), new Date(0).toISOString(), "soon"];
      const { run, started } = rounds(async () => waits.shift() ?? null);
      await Promise.all([run(), vi.advanceTimersByTimeAsync(3 * 86_400_000)]);
      expect(started).toEqual([0, 86_413, 86_426]);
    });

    it("go on after one that failed", async () => {
      const { wake, started } = rounds(async () => { throw new Error("the store is busy"); });
      wake();
      await vi.advanceTimersByTimeAsync(60_000);
      wake();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(started).toEqual([3, 63]);
    });
  });

  it("wakes the dispatcher shortly after daemon startup", () => {
    vi.useFakeTimers();
    const dispatch = vi.fn();

    scheduleDispatcherStartupWake(dispatch);
    vi.advanceTimersByTime(DISPATCHER_STARTUP_DELAY_MS - 1);
    expect(dispatch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
