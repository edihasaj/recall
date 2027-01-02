// What the user said himself, when it comes from another device.
//
// He can say the same on two devices before they hear of each other, and throw it out on one of them while he says it
// again on the other. Two rules make every device end up with the same: one line has one row, and what he did last
// holds. See docs/sync-metadata.md.

/** What the user said, or said about a review. What a scan has found is his once he says yes to it or wants it back. */
export const isUsersLine = (row) => isFromUser(row) || wantedAt(row) > 0;
const isFromUser = (row) => row.source === "user_correction" || row.source === "user_reported_review";

/**
 * The rows to write for a line of his that came from the cloud, each with the row that it takes the place of. They have
 * to be written in this order, because only one row can hold the key of a line. None when this device learns nothing.
 */
export function rowsOfUsersLine(db, incoming, existing, { externalId, now }) {
  const local = existing ? sameRow(incoming, existing, now) : { ...incoming };
  if (local === existing) return [];
  settleKey(db, local);
  const others = rowsWithSameWords(db, local);
  const live = [local, ...others].filter(isLive);
  const his = live.filter((row) => wantedAt(row) > 0);
  const out = Math.max(...[local, ...others].map(thrownOutAt));

  let rows = [];
  if (his.length > 0 && his.every((row) => wantedAt(row) <= out)) {
    rows = his.map((row) => thrownOut(row, out, now));
  } else if (live.length > 1) {
    rows = united(live, externalId, now);
    settleKey(db, rows.at(-1));
  } else if (live.length === 0 && existing && isLive(existing) && wantedAt(existing) > out
    && others.some((row) => row.id === local.supersedes && isThrownOut(row))) {
    // It gives way to another row, which is still thrown out here. So it waits until that one lives here too.
    return [];
  }
  if (!rows.some((row) => row.id === local.id)) rows.push(local);
  return rows.map((row) => [row, row.id === local.id ? existing : others.find((one) => one.id === row.id)]);
}

// Two versions of one row. The newer one may not know what he did here, and the older one may tell of something that he
// did there. Returns the row that stands here when nothing in it changes.
function sameRow(incoming, existing, now) {
  const isNewer = Date.parse(incoming.updated_at) > Date.parse(existing.updated_at);
  const [kept, other] = holds(existing, incoming, isNewer) ? [existing, incoming] : [incoming, existing];
  const row = { ...kept, source: ([kept, other].find(isFromUser) ?? kept).source, evidence: joinedEvidence(kept.evidence, other.evidence) };
  if (isThrownOut(kept) && thrownOutAt(other) > thrownOutAt(kept)) row.last_validated_at = new Date(thrownOutAt(other)).toISOString();
  const isAsItWas = ["source", "evidence", "last_validated_at"].every((field) => row[field] === kept[field]);
  if (isAsItWas && kept === (isNewer ? incoming : existing)) return isNewer ? row : existing;
  return { ...row, updated_at: laterThan([incoming, existing], now) };
}

/** Whether the version here holds. The one that knows what he did last does, and otherwise the newer one. */
function holds(existing, incoming, isNewer) {
  if (isThrownOut(existing) !== isThrownOut(incoming)) {
    const [out, other] = isThrownOut(existing) ? [existing, incoming] : [incoming, existing];
    return (wantedAt(other) > thrownOutAt(out) ? other : out) === existing;
  }
  if (isLive(existing) !== isLive(incoming)) {
    // A clean-up rejected it in favour of another row and did not know what he said since then.
    const [live, rejected] = isLive(existing) ? [existing, incoming] : [incoming, existing];
    if (wantedAt(live) > wantedAt(rejected)) return live === existing;
  }
  return !isNewer;
}

// Throwing a line out sets its confidence to 0. The cloud job and the clean-ups leave it: they reject a row in favour of
// another one, mostly with the same words, and that says nothing against the words.
const isLive = (row) => row.status !== "rejected";
const isThrownOut = (row) => !isLive(row) && Number(row.confidence) === 0;
const thrownOut = (row, at, now) => ({
  ...row, status: "rejected", confidence: 0, dedupe_key: null, last_validated_at: new Date(at).toISOString(), updated_at: laterThan([row], now),
});

const entriesOf = (evidence) => JSON.parse(evidence || "[]");
/** The names that Recall gave to the session of a program before a report had a sign of its own. */
const PROGRAM_SESSION = /^(?:mcp|mcp\b.*-capture|ump:.*)$/;
/** What he said himself. A report of an agent is no word of his, and neither is what he has taken back. */
const isOwnWord = (entry) => entry?.type === "session_correction" && !entry.reported_by_agent && !PROGRAM_SESSION.test(entry.session);
const isHisWish = (entry) => isOwnWord(entry) || Boolean(entry?.brought_back);
const timeOf = (entry) => Math.max(Date.parse(entry?.timestamp) || 0, Date.parse(entry?.said_again_at) || 0);
const lastOf = (entries) => Math.max(0, ...entries.map(timeOf));

/** When he last said it, or had an agent bring it back. Nothing else brings back what he threw out. */
const wantedAt = (row) => lastOf(entriesOf(row.evidence).filter(isHisWish));
/** When he threw it out. Before Recall 2.4 a row does not say that, but it was after all that he had said there. */
const thrownOutAt = (row) => (isThrownOut(row) ? Date.parse(row.last_validated_at) || wantedAt(row) : 0);

// The same key as memoryDedupeKey in Recall. Keys of another form cannot be checked.
const keyText = (text) => String(text).toLowerCase().replace(/\s+/g, " ").trim().replace(/[ .;:,!?`]+$/, "");
const keyOf = (row) => ["memory", row.type, row.scope, row.repo ?? "", row.path_scope ?? "", keyText(row.text)].join("\u001f");
const isRecallKey = (key) => String(key).startsWith("memory\u001f");
const saysItsKey = (row) => isLive(row) && (!isRecallKey(row.dedupe_key) || row.dedupe_key === keyOf(row));

// A line that was reworded or narrowed anywhere comes with the key of its old words, one that was brought back comes
// without any, and a rejected one says nothing any more. Whoever holds the key of words that he does not say gives it
// away. Before, whatever the user said again in these words was lost in it.
function settleKey(db, row) {
  if (!isLive(row)) row.dedupe_key = null;
  else if (!row.dedupe_key || isRecallKey(row.dedupe_key)) row.dedupe_key = keyOf(row);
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
function united(rows, externalId, now) {
  const [kept, ...others] = [...rows].sort((a, b) =>
    isUsersLine(b) - isUsersLine(a)
    || Date.parse(a.created_at) - Date.parse(b.created_at)
    || (externalId(a) < externalId(b) ? -1 : 1));
  const his = [kept, ...others.filter(isUsersLine)];
  return [
    ...others.map((row) => ({ ...row, status: "rejected", supersedes: kept.id, dedupe_key: null, updated_at: laterThan([row], now) })),
    {
      ...kept,
      source: (his.find(isFromUser) ?? kept).source,
      evidence: others.reduce((evidence, row) => joinedEvidence(evidence, row.evidence), kept.evidence),
      status: his.some((row) => row.status === "active") ? "active" : kept.status,
      confidence: Math.max(...his.map((row) => row.confidence)),
      auto_inject: Math.max(...his.map((row) => row.auto_inject)),
      note: kept.note ?? others.find((row) => row.note)?.note ?? null,
      updated_at: laterThan([kept], now),
    },
  ];
}

// The evidence of the first, with what was said and only the second one knows. An entry that is his in one of them and a
// report in the other was taken back, unless he said it again after that. Returns the first as it is when nothing is new.
function joinedEvidence(first, second) {
  const entries = entriesOf(first);
  let isNew = false;
  for (const entry of entriesOf(second)) {
    if (entry?.type !== "session_correction") continue;
    const at = entries.findIndex((one) => one?.type === entry.type && one.session === entry.session && one.timestamp === entry.timestamp);
    if (at < 0) {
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
function laterThan(rows, now) {
  const last = Math.max(...rows.map(({ updated_at }) => Date.parse(updated_at) || 0));
  return new Date(Math.max(now, last + 1 + Math.floor(Math.random() * 1000))).toISOString();
}
