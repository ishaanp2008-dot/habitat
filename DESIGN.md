# Design decisions

Each entry records one decision: what we chose, why, what we rejected and what it costs. Entries
are added, not rewritten; reversing a decision takes a new entry.

## 2026-12-01: TypeScript runs directly on Node, with no build step

**Decision.** Source files are `.ts`, run by Node's built-in type stripping, checked by `tsc` with
`noEmit`. Imports carry the `.ts` extension.

**Why.** One file runs unchanged under `node`, under vitest and in CI. Measured on Node 24.22.3 and
26.13.1: strict `tsc --noEmit` and vitest pass, and plain `node` imports the `.ts` files.

**Rejected.** Emitting JavaScript to `dist/`; tsx; a bundler.

**Cost.** Only erasable syntax: no enums, parameter properties or namespaces. TypeScript stays on
6.0.3 because typescript-eslint 8.73 supports only versions below 6.1. `@types/node` is pinned to
24.x so the checker rejects Node 26-only APIs.

## 2026-12-01: Storage is node:sqlite, with no native dependency

**Decision.** Stores use `DatabaseSync` from `node:sqlite`, through the API common to Node 24 and 26.

**Why.** Both versions bundle SQLite 3.54.1 with FTS5, JSON and WAL, and load it without a flag or
warning. Measured: 200,000 rows inserted in about 1.9 s, an indexed point lookup in 11 µs median,
an FTS5 BM25 query under 1 ms median and about 4 ms p95.

**Rejected.** better-sqlite3 (a native build, 27.8 MB unpacked); sqlite-vec.

**Cost.** A synchronous API only. A JS number binds as REAL, so integers bind as BigInt and decimals
and dates as strings. A WAL file opened read-only creates sidecar files, so exported snapshots are
finalized with `journal_mode=delete` and `vacuum`.

## 2026-12-01: Two clocks per fact, and check time outside every hash

**Decision.** Every record carries valid time (when it is true of the world) and known time (when
the source published it). The time we last confirmed a source is unchanged is kept apart and never
hashed.

**Why.** Point-in-time reads need known time. In the SEC companyfacts files for Apple and Tootsie
Roll, as downloaded on 1 Dec 2026, the same concept and period appears in more than one filing for
57% and 80% of periods, and the values conflict for 3.4% and 4.2%. Check time changes on every
run; hashing it would change snapshot ids with no change in content.

**Rejected.** One timestamp per fact; overwriting a value when a restatement arrives.

**Cost.** Every read has a knowledge date, latest by default, and we keep every assertion, repeats
included.

## 2026-12-01: Record ids are content hashes, and a snapshot id depends only on content

**Decision.** A record's id is the SHA-256 of a canonical binary encoding of the fields an answer can
show. A snapshot id hashes a manifest: the Merkle root of the sorted ids, record counts and the
schema version.

**Why.** The same source bytes give the same snapshot id on any machine, so a published benchmark can
be re-run on exactly its data. Fields that change when the fact does not, such as the SEC `frame`,
stay out of identity.

**Rejected.** Sequential ids; hashing JSON; fetch times or file hashes in ids.

**Cost.** Changing an encoding changes every id and needs a schema version bump. The Merkle tree is
rebuilt in full at each commit.

## 2026-12-01: Exact vector search instead of an approximate index

**Decision.** Vectors are float32 BLOBs loaded once into one `Float32Array`; a query filters by
metadata, then scans what is left exactly.

**Why.** Measured on synthetic vectors: 100,000 x 384 in 26 to 34 ms per query, about 2 ms after
filtering to 5,000 candidates, with no recall loss. int8 was slower in plain JS (42 ms) and reached
0.968 recall@10.

**Rejected.** An approximate index such as HNSW; sqlite-vec; int8 storage.

**Cost.** Time and memory grow linearly: about 146 MB at 100,000 vectors, and an estimated 150 ms
per query at 500,000, the point at which we revisit. The vectors measured were not real
embeddings.

## 2026-12-01: One schema definition for the HTTP API and the MCP tools

**Decision.** Each tool's input and output is defined once with zod. The HTTP routes validate with
it, the MCP server registers it with `registerTool`, and the OpenAPI document comes from
`z.toJSONSchema`.

**Why.** Two transports cannot drift apart, and the benchmark measures the same surface an HTTP
client sees. Measured with MCP SDK 1.32.2 and zod 4.6.7: the generated `tools/list` result is 977
bytes, with the same hash on Node 24 and 26.

**Rejected.** Hand-written OpenAPI beside separate MCP schemas.

**Cost.** zod becomes a runtime dependency, and an upgrade can change the generated schemas and
their token cost. A golden test pins the `tools/list` bytes so that change is seen.

## 2026-12-01: Answers are scored by script through a submit_answer tool

**Decision.** Every benchmark arm ends by calling `submit_answer` with a kind (number, date, text or
not found), a value, an optional unit and citations. Scoring reads that call and nothing else.

**Why.** A script gives the same score on every re-run at no cost. A model judge adds cost and
variance, and can favour one arm's prose style.

**Rejected.** A model grading free-text answers.

**Cost.** Tasks need answers with a checkable form. Forced `tool_choice` is rejected on the larger
models, so a turn that ends without `submit_answer` gets one fixed reminder, the same in every arm;
a second miss counts as a failure.
