import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "darwin")("offers in-app updates to writable direct installs and restarts quietly after one", () => {
  const root = mkdtempSync(join(tmpdir(), "recall-update-route-"));
  const harness = join(root, "main.swift");
  const binary = join(root, "route-test");
  writeFileSync(harness, `
    import Foundation
    let app = "/Applications/Recall.app"
    precondition(UpdateController.canInstallInApp(at: app, homebrew: false, writable: { _ in true }))
    precondition(UpdateController.canInstallInApp(at: app, homebrew: true, writable: { _ in false }))
    precondition(!UpdateController.canInstallInApp(at: app, homebrew: false, writable: { $0 != app }))
    precondition(!UpdateController.canInstallInApp(at: app, homebrew: false, writable: { $0 == app }))
    precondition(!UpdateController.canInstallInApp(at: "/Downloads/Recall.app", homebrew: false, writable: { _ in true }))

    let result = NSTemporaryDirectory() + "recall-result-" + UUID().uuidString
    func quiet(_ arguments: [String] = ["Recall"], after seconds: Double = 5) -> Bool {
      UpdateController.startsInBackground(arguments: arguments, resultPath: result, now: Date().addingTimeInterval(seconds))
    }
    precondition(!quiet(), "a start by hand shows the dashboard")
    precondition(quiet(["Recall", "--background"]))
    for outcome in ["success", "failed"] {
      try! (outcome + "\\t2.3.1\\n").write(toFile: result, atomically: true, encoding: .utf8)
      precondition(quiet(), "an updater without the flag just finished")
      precondition(!quiet(after: 600), "an old update does not hide a later start by hand")
    }
    try! "pending\\t2.3.1\\n".write(toFile: result, atomically: true, encoding: .utf8)
    precondition(!quiet())
    try! FileManager.default.removeItem(atPath: result)
    print("update routes passed")
  `);
  execFileSync("swiftc", ["-swift-version", "6",
    resolve("macos/RecallApp/Recall/UpdateController.swift"), harness, "-o", binary], { timeout: 90_000 });
  expect(execFileSync(binary, { encoding: "utf8" }).trim()).toBe("update routes passed");
}, 100_000);
