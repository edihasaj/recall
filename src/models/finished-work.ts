import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, isNull, lt, sql, type SQL } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { finishedWork } from "../db/schema.js";
import { isSameProject } from "../repo/aliases.js";
import { normalizeDedupeText } from "./dedupe.js";

/** Later it says little about how things are, so it is neither shown nor kept. */
export const FINISHED_WORK_DAYS = 30;

/** One thing that an agent finished, as it wrote it at the end of a turn. */
export type FinishedWorkNote = typeof finishedWork.$inferSelect;

const oldest = (now: number): string => new Date(now - FINISHED_WORK_DAYS * 86_400_000).toISOString();

/** What nobody has thrown out and what is not over, the newest first. */
export function finishedWorkNotes(db: RecallDb, { session, now = Date.now() }: { session?: string; now?: number } = {}): FinishedWorkNote[] {
  const wanted: SQL[] = [isNull(finishedWork.removed_at), gte(finishedWork.at, oldest(now))];
  if (session) wanted.push(eq(finishedWork.session, session));
  return db.select().from(finishedWork).where(and(...wanted)).orderBy(desc(finishedWork.at), desc(sql`rowid`)).all();
}

/** One project can have two names: "shop" and "acme/shop". */
const isOfProject = (one: string | null, other: string | null): boolean => one === other || Boolean(one && other && isSameProject(one, other));

/** Its id, or null when the same words stand there already for this project. */
export function addFinishedWork(
  db: RecallDb,
  note: Pick<FinishedWorkNote, "text" | "quote" | "repo" | "agent" | "session" | "at">,
): string | null {
  const words = normalizeDedupeText(note.text);
  if (finishedWorkNotes(db).some((one) => isOfProject(one.repo, note.repo) && normalizeDedupeText(one.text) === words)) return null;
  const id = randomUUID();
  db.insert(finishedWork).values({ ...note, id, updated_at: new Date().toISOString() }).run();
  return id;
}

/** Whether there was such a note. */
export function removeFinishedWork(db: RecallDb, id: string): boolean {
  const now = new Date().toISOString();
  return db.update(finishedWork).set({ removed_at: now, updated_at: now })
    .where(and(eq(finishedWork.id, id), isNull(finishedWork.removed_at))).run().changes > 0;
}

/** Deletes what is over, and says which it was. */
export function deleteOldFinishedWork(db: RecallDb, { now, repo, dryRun }: { now: number; repo?: string; dryRun?: boolean }): string[] {
  const old = db.select().from(finishedWork).where(lt(finishedWork.at, oldest(now))).all()
    .filter((note) => !repo || isOfProject(note.repo, repo)).map(({ id }) => id);
  if (!dryRun) for (const id of old) db.delete(finishedWork).where(eq(finishedWork.id, id)).run();
  return old;
}
