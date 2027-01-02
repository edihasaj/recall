// What the user said himself, when it comes from another device.
//
// He can say the same on two devices before they hear of each other, and throw it out on one of them while he says it
// again on the other. Two rules make every device end up with the same: one line has one row, and what he did last
// holds. See docs/sync-metadata.md.

/** What the user said, or said about a review. What a scan has found is his once he says yes to it. */
export const isUsersLine = (row) => isFromUser(row) || saidAt(row) > 0;
const isFromUser = (row) => row.source === "user_correction" || row.source === "user_reported_review";

/**
 * The rows to write for a line of his that came from the cloud, each with the row that it takes the place of. They have
 * to be written in this order, because only one row can hold the key of a line.
 */
export function rowsOfUsersLine(db, incoming, existing, { externalId, now }) {
  const local = sameRow(incoming, existing, now);
  settleKey(db, local);
  const others = rowsWithSameWords(db, local);
  const live = [local, ...others].filter(isLive);
  const his = live.filter((row) => wantedAt(row) > 0);
  const out = Math.max(...[local, ...others].map(thrownOutAt));

  let rows = [local];
  if (his.length > 0 && his.every((row) => wantedAt(row) <= out)) {
    rows = [...his.map((row) => thrownOut(row, out, now)), ...(his.includes(local) ? [] : [local])];
  } else if (live.length > 1) {
    rows = united(live, local.dedupe_key, externalId, now);
  } else if (live.length === 0 && existing && isLive(existing) && wantedAt(existing) > out
    && others.some((row) => row.id === local.supersedes && isThrownOut(row))) {
    // It gives way to another row, which is still thrown out here. So it waits until that one lives here too.
    return [];
  }
  return rows.map((row) => [row, row.id === local.id ? existing : others.find((one) => one.id === row.id)]);
}

// Two versions of one row. The incoming one is newer, but it may not know what he did here.
function sameRow(incoming, existing, now) {
  if (!existing) return { ...incoming };
  const [kept, other] = holds(existing, incoming) ? [existing, incoming] : [incoming, existing];
  const row = { ...kept, source: ([existing, kept].find(isFromUser) ?? kept).source };
  if (isLive(kept) && !isThrownOut(other)) row.evidence = joinedEvidence(kept.evidence, other.evidence);
  if (isThrownOut(kept) && thrownOutAt(other) > thrownOutAt(kept)) row.last_validated_at = new Date(thrownOutAt(other)).toISOString();
  const isAsItCame = kept === incoming && ["source", "evidence", "last_validated_at"].every((field) => row[field] === incoming[field]);
  return isAsItCame ? row : { ...row, updated_at: laterThan(incoming.updated_at, now) };
}

/** Whether the version here holds, although the other one is newer. */
function holds(existing, incoming) {
  if (isThrownOut(existing) && !isThrownOut(incoming)) return wantedAt(incoming) <= thrownOutAt(existing);
  if (isThrownOut(incoming) && !isThrownOut(existing)) return wantedAt(existing) > thrownOutAt(incoming);
  // A clean-up rejected it in favour of another row and did not know what he said here since then.
  return isLive(existing) && !isLive(incoming) && wantedAt(existing) > wantedAt(incoming);
}

// Throwing a line out sets its confidence to 0. The cloud job and the clean-ups leave it: they reject a row in favour of
// another one, mostly with the same words, and that says nothing against the words.
const isLive = (row) => row.status !== "rejected";
const isThrownOut = (row) => !isLive(row) && Number(row.confidence) === 0;
const thrownOut = (row, at, now) => ({
  ...row, status: "rejected", confidence: 0, dedupe_key: null, last_validated_at: new Date(at).toISOString(), updated_at: laterThan(row.updated_at, now),
});

const entriesOf = (evidence) => JSON.parse(evidence || "[]");
/** What he said himself. A report of an agent is no word of his, and neither is what he has taken back. */
const isOwnWord = (entry) => entry?.type === "session_correction" && !entry.reported_by_agent;
const isHisWish = (entry) => isOwnWord(entry) || Boolean(entry?.brought_back);
const timeOf = (entry) => Math.max(Date.parse(entry?.timestamp) || 0, Date.parse(entry?.said_again_at) || 0);
const lastOf = (entries) => Math.max(0, ...entries.map(timeOf));

const saidAt = (row) => lastOf(entriesOf(row.evidence).filter(isOwnWord));
/** When he last said it, or had an agent bring it back. Nothing else brings back what he threw out. */
const wantedAt = (row) => lastOf(entriesOf(row.evidence).filter(isHisWish));
/** When he threw it out. Before Recall 2.4 a row does not say that, but it was after all that he had said there. */
const thrownOutAt = (row) => (isThrownOut(row) ? Math.max(Date.parse(row.last_validated_at) || 0, wantedAt(row)) : 0);

// The same key as memoryDedupeKey in Recall. Keys of another form cannot be checked.
const keyText = (text) => String(text).toLowerCase().replace(/\s+/g, " ").trim().replace(/[ .;:,!?`]+$/, "");
const keyOf = (row) => ["memory", row.type, row.scope, row.repo ?? "", row.path_scope ?? "", keyText(row.text)].join("\u001f");
const isRecallKey = (key) => String(key).startsWith("memory\u001f");
const saysItsKey = (row) => isLive(row) && (!isRecallKey(row.dedupe_key) || row.dedupe_key === keyOf(row));

// A line that was reworded or narrowed anywhere comes with the key of its old words, and a rejected one says nothing any
// more. Whoever holds the key of words that he does not say gives it away. Before, whatever the user said again in these
// words was lost in it.
function settleKey(db, row) {
  if (!isLive(row)) row.dedupe_key = null;
  else if (isRecallKey(row.dedupe_key)) row.dedupe_key = keyOf(row);
  if (!row.dedupe_key) return;
  for (const holder of db.prepare("SELECT * FROM memories WHERE dedupe_key = ? AND id <> ?").all(row.dedupe_key, row.id)) {
    if (!saysItsKey(holder)) db.prepare("UPDATE memories SET dedupe_key = NULL WHERE id = ?").run(holder.id);
  }
}

/** The other rows here that say the same, or said it until they were rejected. */
function rowsWithSameWords(db, row) {
  const key = keyOf(row);
  return db.prepare("SELECT * FROM memories WHERE id <> ? AND (dedupe_key = ? OR (type = ? AND scope = ? AND repo IS ? AND path_scope IS ?))")
    .all(row.id, row.dedupe_key, row.type, row.scope, row.repo, row.path_scope)
    .filter((one) => keyOf(one) === key || (row.dedupe_key && one.dedupe_key === row.dedupe_key));
}

// Every device keeps the same one of these rows, the oldest one, with all that he said in any of them, and rejects the
// others in favour of it. What he said himself is kept before what a scan has found.
function united(rows, key, externalId, now) {
  const [kept, ...others] = [...rows].sort((a, b) =>
    isUsersLine(b) - isUsersLine(a)
    || Date.parse(a.created_at) - Date.parse(b.created_at)
    || (externalId(a) < externalId(b) ? -1 : 1));
  const his = [kept, ...others.filter(isUsersLine)];
  return [
    ...others.map((row) => ({ ...row, status: "rejected", supersedes: kept.id, dedupe_key: null, updated_at: laterThan(row.updated_at, now) })),
    {
      ...kept,
      evidence: others.reduce((evidence, row) => joinedEvidence(evidence, row.evidence), kept.evidence),
      status: his.some((row) => row.status === "active") ? "active" : kept.status,
      confidence: Math.max(...his.map((row) => row.confidence)),
      auto_inject: Math.max(...his.map((row) => row.auto_inject)),
      note: kept.note ?? others.find((row) => row.note)?.note ?? null,
      dedupe_key: key,
      updated_at: laterThan(kept.updated_at, now),
    },
  ];
}

// The evidence of the first, with what only the second one knows of his words. An entry that is his in one of them and a
// report in the other was taken back, unless he said it again after that. Returns the first as it is when nothing is new.
function joinedEvidence(first, second) {
  const entries = entriesOf(first);
  let isNew = false;
  for (const entry of entriesOf(second)) {
    if (entry?.type !== "session_correction") continue;
    const at = entries.findIndex((one) => one?.type === entry.type && one.session === entry.session && one.timestamp === entry.timestamp);
    if (at < 0) {
      if (!isHisWish(entry)) continue;
      entries.push(entry);
    } else if (timeOf(entry) > timeOf(entries[at]) || (timeOf(entry) === timeOf(entries[at]) && !isOwnWord(entry) && isOwnWord(entries[at]))) {
      entries[at] = { ...entries[at], said_again_at: entry.said_again_at, reported_by_agent: entry.reported_by_agent };
    } else {
      continue;
    }
    isNew = true;
  }
  return isNew ? JSON.stringify(entries) : first;
}

// A change has to be newer than what it changes, also when the clock of another device is ahead. Otherwise nobody takes
// it. And two devices must not choose the same time then, or neither takes the change of the other.
function laterThan(updatedAt, now) {
  return new Date(Math.max(now, (Date.parse(String(updatedAt)) || 0) + 1 + Math.floor(Math.random() * 1000))).toISOString();
}
