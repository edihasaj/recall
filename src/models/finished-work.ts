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

/** What nobody has thrown out, the newest first. */
export function finishedWorkNotes(db: RecallDb, { session, since }: { session?: string; since?: string } = {}): FinishedWorkNote[] {
  const wanted: SQL[] = [isNull(finishedWork.removed_at)];
  if (session) wanted.push(eq(finishedWork.session, session));
  if (since) wanted.push(gte(finishedWork.at, since));
  return db.select().from(finishedWork).where(and(...wanted)).orderBy(desc(finishedWork.at), desc(sql`rowid`)).all();
}

/** Its id, or null when the same words stand there already for this project. */
export function addFinishedWork(
  db: RecallDb,
  note: Pick<FinishedWorkNote, "text" | "quote" | "repo" | "agent" | "session" | "at">,
): string | null {
  const words = normalizeDedupeText(note.text);
  const isSamePlace = (repo: string | null): boolean => repo === note.repo || Boolean(repo && note.repo && isSameProject(repo, note.repo));
  if (finishedWorkNotes(db).some((one) => isSamePlace(one.repo) && normalizeDedupeText(one.text) === words)) return null;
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
  const before = new Date(now - FINISHED_WORK_DAYS * 86_400_000).toISOString();
  const isOver = and(lt(finishedWork.at, before), ...(repo ? [eq(finishedWork.repo, repo)] : []));
  const old = db.select({ id: finishedWork.id }).from(finishedWork).where(isOver).all().map(({ id }) => id);
  if (!dryRun && old.length > 0) db.delete(finishedWork).where(isOver).run();
  return old;
}
