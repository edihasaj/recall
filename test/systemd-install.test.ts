import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: () => "",
}));

import { installSystemdUnit, systemdInstallCommands } from "../src/daemon/systemd.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("systemd daemon install", () => {
  it("restarts an existing service so package upgrades take effect", () => {
    expect(systemdInstallCommands("recall-daemon")).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "recall-daemon.service"],
      ["--user", "restart", "recall-daemon.service"],
    ]);
  });

  it("keeps the setting for the session list when it is installed again", () => {
    const home = mkdtempSync(join(tmpdir(), "recall-systemd-"));
    vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));
    vi.stubGlobal("process", { ...process, platform: "linux" });
    const options = { label: "recall-test", dataDir: join(home, "data"), nodePath: "/runtime/node", daemonScript: "/runtime/daemon.js" };
    const unit = () => {
      installSystemdUnit(options);
      return readFileSync(join(home, "config", "systemd", "user", "recall-test.service"), "utf8");
    };
    vi.stubEnv("RECALL_SESSION_LIST", "confirmed");
    expect(unit()).toContain('Environment="RECALL_SESSION_LIST=confirmed"');
    vi.stubEnv("RECALL_SESSION_LIST", undefined);
    expect(unit()).toContain('Environment="RECALL_SESSION_LIST=confirmed"');
  });
});
