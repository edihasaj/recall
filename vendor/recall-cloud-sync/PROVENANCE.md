# recall-cloud-sync (vendored)

Bundled so Recall can run optional cloud sync inside its own daemon, without the
separate `Recall Cloud Sync` helper, LaunchAgent or `~/.recall-cloud-sync` install.

## Upstream snapshot and reviewed backports

Source: `recall-cloud` repository, `scripts/`, commit `6ad7bfe921ca5d5aab53c95c464664ae57a8d2f3` (2026-10-12).

The two sync modules include the October 28, 2026 privacy-verification backport
from `recall-cloud/scripts`, commit `218a03d`: transactional failure on invalid encrypted payloads,
key verification before upload, and a full encrypted pull on watcher restart.
The upload projection also backports optional note-column selection from
upstream `13b0b58` without importing unrelated installer and outcome changes.
The January 2, 2027 backport from commit `a896254` carries finished work
(`recall-sync-finished-work.mjs`), what the user says and throws out on several
computers (`recall-sync-own-words.mjs`), both byte-identical to upstream, and a
watcher that fetches before it sends, with pulls that look back (`pullStart` in
`recall-sync.mjs`). Left out are the notes about the cloud job, which this older
engine does not have.
`test/cloud-between-devices.test.ts` runs it with two real stores and
`test/cloud-random-histories.test.ts` with random histories on two and three
computers and in the portal. Upstream's tests for these three parts
(`scripts/recall-sync-{own-words,finished-work,look-back}.test.mjs`) also pass
against this engine when they lie beside it.
The token module remains byte-identical to the original snapshot. Maintain
changes upstream first, then apply the focused backport; do not develop a second
sync engine here.

| File | sha256 |
|---|---|
| `recall-sync.mjs` | `35e4c52751c7eb70e4fc94f170c90cae1da0257d9cd3259f831fb247b0f0dfbb` |
| `recall-sync-local.mjs` | `caddbc8c54f5367049f6a4a67fb39cc1a7970786e2950bc6194adaf8effec986` |
| `recall-sync-finished-work.mjs` | `dcb8059ebb17a3bf442042cec5d3421f3beb3799f9bb178756231c058c5632e3` |
| `recall-sync-own-words.mjs` | `3190eb04a90f7aa1a2709bcd3f4fd169020187db6578bfcbdefdd74360a7e35d` |
| `private-token.mjs` | `4450e12ccf9509d33bf65cb7ef084d059a96898e0bef1adc438b14cf37eb484d` |

To refresh the complete snapshot, stage the upstream module graph together,
including any new relative imports, update the commit and hashes above, and
run `npx vitest run test/cloud-packaging.test.ts`. For a focused backport, keep
its source and scope here. The upstream `scripts/recall-sync-private.test.mjs`
also runs against this engine by setting `RECALL_SYNC_ENGINE` to its absolute
path, exercising actual HTTP push/pull, restore, key failure and retry safety.

## Recall-authored

| File | Purpose |
|---|---|
| `managed-worker.mjs` | Runs the unmodified engine `watch` loop in-process, exits when the daemon's IPC channel closes (including daemon SIGKILL), and bounds every request with a 30s abort signal. |

The engine resolves `better-sqlite3` from the surrounding `node_modules`, so this
directory must stay next to `dist/` and `node_modules/` in the npm package and in
the app's `Runtime`.
