import { describe, expect, it } from "vitest";
import { formatDoctorReport } from "../src/doctor/report.js";
import { ownServerIsFailure } from "../src/doctor/report-format.js";
import type { DispatcherHealth, DoctorReport } from "../src/doctor/report-types.js";

function report(own_server: DispatcherHealth["own_server"]): DoctorReport {
  return {
    db_path: "/tmp/recall.db", db_user_version: 15, db_target_version: 15, embeddings: null,
    launchd: null, systemd: null, agents: [], upgrade: { available: false, reasons: [] },
    cleanup: null,
    dispatcher: { providers_configured: ["own"], selected_provider: "own", own_issue: null, own_server, pending_tasks: {}, last_dispatch_at: null, last_dispatch_outcome: null },
    app_registrations: { supported: false, installed_registered: false, stray_paths: [] },
  } as unknown as DoctorReport;
}

describe("own model server in the doctor", () => {
  it("says a server that answers without a model list is there, and is not a failure", () => {
    expect(formatDoctorReport(report("answered"))).toContain("Own model server: it answered, but does not list its models");
    expect(ownServerIsFailure("answered")).toBe(false);
    expect(ownServerIsFailure("ok")).toBe(false);
  });

  it("fails when the server cannot be reached or refuses the key", () => {
    expect(ownServerIsFailure("unreachable")).toBe(true);
    expect(ownServerIsFailure("refused")).toBe(true);
    expect(ownServerIsFailure(null)).toBe(true);
  });
});
