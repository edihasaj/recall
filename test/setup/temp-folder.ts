import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Nearly every test makes a folder with a database of its own, and most of them stay: more than 500 MB for each run.
 * So they all go into one folder, and that one is gone when the run ends.
 */
export default function setup(): () => void {
  // The folder that macOS gives every user has a long name, too long for a socket two folders below it.
  const parent = tmpdir().startsWith("/var/folders/") ? "/tmp" : tmpdir();
  const root = mkdtempSync(join(parent, "recall-tests-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = root;
  return () => rmSync(root, { recursive: true, force: true });
}
