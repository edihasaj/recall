---
summary: How applicability notes and cloud diagnostic annotations affect memory retrieval.
read_when:
  - Changing memory notes, keyword indexing, embeddings, or relevance scoring
  - Changing path-scoped memory retrieval
  - Debugging retrieval after restoring a cloud-rejected memory
---

# Memory retrieval text

## Path-scoped memories

When a query supplies a path, a literal scope such as `src/app` matches that
path and its descendants. A query for `src/application/index.ts` skips that scope.
`*` matches within one path segment, so `src/app/*.ts` matches
`src/app/index.ts`. A whole `**` segment matches zero or more segments.
`src/app/**` includes `src/app` itself, and `src/**/index.ts` includes both
`src/index.ts` and `src/app/index.ts`.

## Retrieval text

Keyword indexing, document embeddings, and relevance scoring share the same
retrieval text: the memory text followed by ` Affects: ` and its applicability
note. Whitespace in the note is collapsed to one line.

Query relevance uses a separate lexical score (`retrievalMatchScore` in
`src/text/match.ts`) from correction matching: it ignores the normalized
negation token (`not`, from `never`, `no`, `don't`, ...) and a list of generic
filler words common in chat prompts (`these`, `other`, `one`, `well`, `fix`,
...), on both sides, and requires at least one overlapping distinctive token.
A conversational prompt such as "fix these other ones not fixed as well"
therefore carries a memory no further, while a query that names the subject
still matches, including single tool names via the token boost. That boost
applies only when the prompt itself has one content word, so a chat prompt that
filler removal shrinks to one word ("ok thanks", "ok let's do that and verify")
does not match every memory containing that word. The strong-match check that
lets a lexical hit past the vector floor scores the full retrieval text, note
included. The floor
values are unchanged, and `textMatchScore` itself — used by correction
matching, dedupe and contradiction logic, where negation words must count —
is untouched.

Cloud sync can attach a diagnostic segment to a rejected memory's note:

```text
load tests, reporting jobs | cloud-dreaming: semantic_duplicate of macbook:abc123
```

Segments separated by ` | ` that start with the reserved `cloud-dreaming:`
prefix are excluded from retrieval text. The example therefore becomes:

```text
Staging has no read replicas. Affects: load tests, reporting jobs
```

The stored note is preserved for inspection, including after explicit
reactivation. A literal mention of `cloud-dreaming:` inside an applicability
segment is preserved. This filter applies to rejected correction exemplars as
well as candidates and active memories.

Existing embeddings containing diagnostic text have a stale content hash and
are refreshed by the usual embedding bootstrap. Existing keyword index rows
are refreshed when their memory changes or when the index is rebuilt:

```bash
recall embeddings bootstrap
recall embeddings rebuild-index
```

These commands update derived indexes; they do not confirm or reactivate
memories.
