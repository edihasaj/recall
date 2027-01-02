import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { getDbPath } from "../db/client.js";
import Database from "better-sqlite3";

export const DEFAULT_BACKUP_RETENTION = 2;
export const DEFAULT_INSTALL_BACKUP_RETENTION = 1;

// One-off snapshots (`recall-pre-migration.db`, `before-cloud-convergence.db`,
// anything a human or script named itself) sit in the same directory but do
// not match the daily rotation pattern, so retention never saw them and
// `db backups` never listed them. They accumulated silently — one real install
// carried 3.8 GB of July snapshots that nothing would ever reclaim. They are
// deliberate safety nets, so they get a much longer grace period than the
// dailies rather than immediate rotation.
export const DEFAULT_ONE_OFF_BACKUP_MAX_AGE_DAYS = 30;

const DAILY_BACKUP_RE = /^recall-(\d{4}-\d{2}-\d{2})\.db$/;

// Snapshots are not consistently named. Alongside `recall-2026-08-20.db` and
// `before-cloud-convergence-20260723-2252.db`, real installs also carry
// `recall.db.pre-quality-prune-20260511-100432` — a `.db` in the middle
// rather than at the end. Matching only a `.db` suffix left those invisible
// to both the listing and the sweep, so a 366 MB May snapshot would have
// lived forever. The backups directory is Recall-owned, so treat any name
// carrying a `.db` segment as a snapshot.
const BACKUP_FILE_RE = /\.db(\.|$)/;
// What is left of a backup that was ended half-way, as ".recall-2027-01-02.db.812.<uuid>.tmp", is none.
const UNFINISHED_RE = /^\..*\.tmp(?:-journal)?$/;
const UNFINISHED_MAX_AGE_MS = 3_600_000;
const INSTALL_BACKUP_DIR_RE = /^published-\d+\.\d+\.\d+-/;

export interface BackupResult {
  created: string | null;
  retained: string[];
  removed: string[];
}

export function getBackupsDir(dbPath: string = getDbPath()): string {
  const dir = join(dirname(dbPath), "backups");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function todayStamp(now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function ensureDailyBackup(
  options: {
    dbPath?: string;
    retention?: number;
    /** Days to keep non-daily snapshots. 0 disables the sweep entirely. */
    one_off_max_age_days?: number;
    /** Number of versioned published-install snapshots to retain. */
    install_retention?: number;
    now?: Date;
  } = {},
): BackupResult {
  const dbPath = options.dbPath ?? getDbPath();
  const retention = Math.max(1, options.retention ?? DEFAULT_BACKUP_RETENTION);
  const oneOffMaxAgeDays = Math.max(
    0,
    options.one_off_max_age_days ?? DEFAULT_ONE_OFF_BACKUP_MAX_AGE_DAYS,
  );
  const installRetention = Math.max(
    1,
    options.install_retention ?? DEFAULT_INSTALL_BACKUP_RETENTION,
  );
  const result: BackupResult = { created: null, retained: [], removed: [] };

  if (!existsSync(dbPath)) return result;

  const dir = getBackupsDir(dbPath);
  const stamp = todayStamp(options.now);
  const target = join(dir, `recall-${stamp}.db`);

  if (!existsSync(target)) {
    atomicSnapshotFile(dbPath, target);
    result.created = target;
  } else if (!isRegularFileWithoutSymlink(target)) {
    throw new Error(`Refusing unsafe backup path: ${target}`);
  }

  const now = options.now?.getTime() ?? Date.now();
  const files = readdirSync(dir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .filter((name) => isRegularFileWithoutSymlink(join(dir, name)))
    .map((name) => ({ name, path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }));
  const all = files.filter(({ name }) => !UNFINISHED_RE.test(name));
  for (const { name, path, mtime } of files) {
    if (!UNFINISHED_RE.test(name) || mtime >= now - UNFINISHED_MAX_AGE_MS) continue;
    rmSync(path, { force: true });
    result.removed.push(path);
  }

  const entries = all
    .filter((entry) => DAILY_BACKUP_RE.test(entry.name))
    .sort((a, b) => b.mtime - a.mtime);

  result.retained = entries.slice(0, retention).map((e) => e.path);
  for (const drop of entries.slice(retention)) {
    rmSync(drop.path, { force: true });
    result.removed.push(drop.path);
  }

  // Published installers keep a complete pre-upgrade database inside a
  // versioned directory. The flat-file sweep above never saw those folders,
  // so a burst of releases accumulated one full database per install. Keep
  // only the newest verified rollback point alongside the daily rotation.
  const installEntries = listInstallBackupDirectories(dir);
  for (const keep of installEntries.slice(0, installRetention)) {
    result.retained.push(keep.path);
  }
  for (const drop of installEntries.slice(installRetention)) {
    rmSync(drop.directory, { recursive: true, force: true });
    result.removed.push(drop.directory);
  }

  // Age-based sweep for one-off snapshots. Never touches the snapshot taken
  // in this run, and never touches anything when the sweep is disabled.
  if (oneOffMaxAgeDays > 0) {
    const cutoff = now - oneOffMaxAgeDays * 86_400_000;
    for (const entry of all) {
      if (DAILY_BACKUP_RE.test(entry.name)) continue;
      if (entry.path === result.created) continue;
      if (entry.mtime >= cutoff) {
        result.retained.push(entry.path);
        continue;
      }
      rmSync(entry.path, { force: true });
      result.removed.push(entry.path);
    }
  }

  return result;
}

export interface BackupListing {
  /** Rotation date for daily snapshots; the file's mtime date for one-offs. */
  date: string;
  path: string;
  size_bytes: number;
  /** Daily and install backups rotate on counts; one-offs age out. */
  kind: "daily" | "one_off" | "install";
}

// Lists every snapshot, not just the daily rotation. One-off snapshots were
// previously omitted, which hid real disk usage: `db backups` reported a
// couple of gigabytes while the directory held several more.
export function listBackups(dbPath: string = getDbPath()): BackupListing[] {
  const dir = getBackupsDir(dbPath);
  if (!existsSync(dir)) return [];
  const flat = readdirSync(dir)
    .map((name) => {
      if (!BACKUP_FILE_RE.test(name) || UNFINISHED_RE.test(name)) return null;
      const path = join(dir, name);
      if (!isRegularFileWithoutSymlink(path)) return null;
      const stat = statSync(path);
      const match = name.match(DAILY_BACKUP_RE);
      return {
        date: match ? match[1] : new Date(stat.mtimeMs).toISOString().slice(0, 10),
        path,
        size_bytes: stat.size,
        kind: match ? ("daily" as const) : ("one_off" as const),
      };
    })
    .filter((v) => v !== null);
  const installs = listInstallBackupDirectories(dir).map((entry) => ({
    date: new Date(entry.mtime).toISOString().slice(0, 10),
    path: entry.path,
    size_bytes: statSync(entry.path).size,
    kind: "install" as const,
  }));
  return [...flat, ...installs].sort((a, b) => b.date.localeCompare(a.date));
}

function listInstallBackupDirectories(dir: string): Array<{
  directory: string;
  path: string;
  mtime: number;
}> {
  return readdirSync(dir)
    .filter((name) => INSTALL_BACKUP_DIR_RE.test(name))
    .map((name) => {
      const directory = join(dir, name);
      const path = join(directory, "recall.db");
      if (
        !isDirectoryWithoutSymlink(directory) ||
        !isRegularFileWithoutSymlink(path) ||
        !isSqliteDatabase(path)
      ) {
        return null;
      }
      return { directory, path, mtime: statSync(path).mtimeMs };
    })
    .filter((entry): entry is { directory: string; path: string; mtime: number } => entry !== null)
    .sort((a, b) => b.mtime - a.mtime);
}

export function verifyBackupIntegrity(path: string): boolean {
  if (!isRegularFileWithoutSymlink(path) || !isSqliteDatabase(path)) return false;
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return sqlite.pragma("quick_check", { simple: true }) === "ok";
  } finally {
    sqlite.close();
  }
}

export function restoreBackup(
  date: string,
  options: { dbPath?: string } = {},
): { restored: boolean; from: string; to: string } {
  validateBackupDate(date);
  const dbPath = options.dbPath ?? getDbPath();
  const dir = getBackupsDir(dbPath);
  const from = join(dir, `recall-${date}.db`);
  if (!existsSync(from)) {
    return { restored: false, from, to: dbPath };
  }
  if (!isRegularFileWithoutSymlink(from)) {
    throw new Error(`Refusing unsafe backup path: ${from}`);
  }
  for (const suffix of ["-shm", "-wal"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) rmSync(sidecar, { force: true });
  }
  atomicCopyFile(from, dbPath);
  return { restored: true, from, to: dbPath };
}

function validateBackupDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Backup date must use YYYY-MM-DD");
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("Backup date is not a real calendar date");
  }
}

function isRegularFileWithoutSymlink(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isDirectoryWithoutSymlink(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function atomicCopyFile(source: string, target: string): void {
  if (!isRegularFileWithoutSymlink(source)) {
    throw new Error(`Refusing unsafe backup source: ${source}`);
  }
  const temp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    copyFileSync(source, temp, constants.COPYFILE_EXCL);
    chmodSync(temp, 0o600);
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch (cleanupError) {
      if (
        !(cleanupError instanceof Error) ||
        !("code" in cleanupError) ||
        cleanupError.code !== "ENOENT"
      ) {
        throw cleanupError;
      }
    }
    throw error;
  }
}

function atomicSnapshotFile(source: string, target: string): void {
  if (!isSqliteDatabase(source)) {
    atomicCopyFile(source, target);
    return;
  }
  if (!isRegularFileWithoutSymlink(source)) {
    throw new Error(`Refusing unsafe backup source: ${source}`);
  }
  const temp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const sqlite = new Database(source, { readonly: true, fileMustExist: true });
  try {
    sqlite.prepare("VACUUM INTO ?").run(temp);
    const snapshot = new Database(temp, { readonly: true, fileMustExist: true });
    try {
      if (snapshot.pragma("quick_check", { simple: true }) !== "ok") {
        throw new Error(`SQLite backup integrity check failed: ${target}`);
      }
    } finally {
      snapshot.close();
    }
    chmodSync(temp, 0o600);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  } finally {
    sqlite.close();
  }
}

/**
 * SQLite answers this, and nobody reads the file himself. When a process closes the file of a store that it has open, the
 * system drops all its locks on it. The next program that closes the store then takes itself for the last one and removes
 * the log into which the first one goes on writing: nobody sees what it writes, and after its end it is lost.
 */
function isSqliteDatabase(path: string): boolean {
  let store: Database.Database | undefined;
  try {
    // An empty file would be an empty store for SQLite.
    if (statSync(path).size === 0) return false;
    store = new Database(path, { readonly: true, fileMustExist: true });
    store.pragma("schema_version");
    return true;
  } catch (error) {
    // A store that is busy or damaged is one all the same, and whoever reads it is told what it has.
    return /^SQLITE_(?!NOTADB|CANTOPEN)/.test(String((error as { code?: unknown }).code));
  } finally {
    store?.close();
  }
}
