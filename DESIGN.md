# Design decisions

Each entry records one decision: what was chosen, why, what was rejected and what it costs. Entries
are added, not rewritten, except to correct a description the code does not bear out or to remove a
figure or a claim that no command in this repository reproduces; reversing a decision takes a new
entry, and the entry it replaces gets a line that points to it. A number appears here only when a
command in this repository produces it, and the entry names the command.

## 2026-12-01: TypeScript runs directly on Node, with no build step

**Decision.** Source files are `.ts`, run by Node's built-in type stripping, checked by `tsc` with
`noEmit`. Imports carry the `.ts` extension.

**Why.** One file runs unchanged under `node`, under vitest and in CI, which runs `npm run check`
(the type check, the linter, the format check and the tests) on Node 24 and on Node 26
(`.github/workflows/ci.yml`).

**Rejected.** Emitting JavaScript to `dist/`; tsx; a bundler.

**Cost.** Only erasable syntax: no enums, parameter properties or namespaces. TypeScript stays on
6.0.3 because typescript-eslint 8.73 supports only versions below 6.1. `@types/node` is pinned to
24.x so the checker rejects Node 26-only APIs.

## 2026-12-01: Storage is node:sqlite, with no native dependency

**Decision.** Stores use `DatabaseSync` from `node:sqlite`, through the API common to Node 24 and 26.

**Why.** The SQLite that both versions bundle has FTS5, JSON and WAL, which the tests CI runs on
both use, and it loads without a flag, so the index needs nothing compiled at install time. What
the choice costs per request on the demo snapshot is in the README's section of measurements
(`habitat measure latency`).

**Rejected.** better-sqlite3 (a native build); sqlite-vec.

**Cost.** A synchronous API only. A JS number binds as REAL, so integers bind as BigInt and decimals
and dates as strings. A WAL file opened read-only creates sidecar files, so exported snapshots are
finalized with `journal_mode=delete` and `vacuum`.

## 2026-12-01: Two clocks per fact, and check time outside every hash

**Decision.** Every record carries valid time (when it is true of the world) and known time (when
the source published it). The time a source was last confirmed unchanged is kept apart and never
hashed.

**Why.** Point-in-time reads need known time. In the demo snapshot more than half of all assertions
repeat a period that an earlier filing already reported, and some of those carry a different value;
`habitat measure index` prints the counts by class, and the README quotes them.
Check time changes on every run; hashing it would change snapshot ids with no change in content.

**Rejected.** One timestamp per fact; overwriting a value when a restatement arrives.

**Cost.** Every read has a knowledge date, latest by default, and every assertion is kept, repeats
included.

## 2026-12-01: Record ids are content hashes, and a snapshot id depends only on content

_Superseded in part by "A flat digest over the sorted record ids, not a Merkle tree" below: the
manifest holds a flat digest, and no Merkle tree exists._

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

_Superseded in part by "Dense ranking reorders what lexical search found" below: the scan covers
the chunks lexical search found, not a metadata filter over every chunk._

**Decision.** Vectors are float32 BLOBs loaded once into one `Float32Array`; a query filters by
metadata, then scans what is left exactly.

**Why.** An exact scan loses no recall and has no index to build or to keep in step with a
snapshot.

**Rejected.** An approximate index such as HNSW; sqlite-vec; int8 storage.

**Cost.** Time and memory grow linearly with the number of vectors. This repository holds no
measurement of the scan on real embeddings.

## 2026-12-01: One schema definition for the HTTP API and the MCP tools

_Superseded in part by "No OpenAPI document; the tools/list bytes are pinned" below._

**Decision.** Each tool's input and output is defined once with zod. The HTTP routes validate with
it, the MCP server registers it with `registerTool`, and the OpenAPI document comes from
`z.toJSONSchema`.

**Why.** Two transports cannot drift apart, and the benchmark measures the same surface an HTTP
client sees.

**Rejected.** Hand-written OpenAPI beside separate MCP schemas.

**Cost.** zod becomes a runtime dependency, and an upgrade can change the generated schemas and
their token cost. A golden test pins the `tools/list` bytes so that change is seen.

## 2026-12-01: Answers are scored by script through a submit_answer tool

**Decision.** Every benchmark arm ends by calling `submit_answer` with a kind (number, date, text or
not found), a value, an optional unit and citations. Scoring reads that call and nothing else.

**Why.** A script gives the same score on every re-run at no cost. A model judge adds cost and
variance, and can favour one arm's prose style.

**Rejected.** A model grading free-text answers.

**Cost.** Tasks need answers with a checkable form. Requests are sent with adaptive thinking and
without a forced tool choice, so a turn can end without `submit_answer`; such a turn gets one fixed
reminder, the same in every arm, and a second miss counts as a failure.

## 2026-12-01: A flat digest over the sorted record ids, not a Merkle tree

**Decision.** The manifest's `recordsDigest` is the SHA-256 of every record id, as raw 32-byte
values sorted bytewise and concatenated (`digestSortedIds` in `src/core/hash.ts`). This replaces
the Merkle root of the earlier entry; the rest of that entry stands. The manifest also carries the
encoding, normalizer and chunker versions and the hash of the metric map, where the earlier entry
says "the schema version".

**Why.** The snapshot id has one job: to commit to the set of records. A flat digest does that in
one pass, with no tree shape, odd-leaf rule or domain separation to specify and get wrong. Nothing
in the system asks whether one record belongs to a snapshot without holding the snapshot, which is
the only question a tree answers better, and `habitat snapshot verify` recomputes every id anyway.

**Rejected.** A Merkle tree over the ids, kept for inclusion proofs nobody yet requests.

**Cost.** No proof that a single record belongs to a snapshot short of the full list of ids. The
digest is recomputed over every id at each commit, so a commit costs time linear in the size of the
store. No measurement in this repository compares the two designs.

## 2026-12-01: Fiscal labels are computed from period dates

**Decision.** Habitat computes the span and class of every period from its dates and the
company's own fiscal calendar (`labelCompany` in `src/sources/sec/labels.ts`): the company's 10-K
period ends fix its fiscal years, and shorter periods are placed inside them. The `fy` of the
company's 10-Ks is used once, by majority, to fix how its fiscal years are numbered against the
calendar year they end in (`companyOffset` in `src/sources/sec/fiscal-calendar.ts`); after that a
row's own `fy` and `fp` only check the label, which each answer reports as `check`.

**Why.** `fy` and `fp` describe the filing a row was read from, not the period the row covers. In
the Apple fixture, revenue for the year ended 2022-09-24 appears with `fy` 2022, 2023 and 2024, once
for each 10-K that reported it, and a three-month and a nine-month period from one 10-Q both carry
`fp` Q3. Copying them would file one period under three years.

**Rejected.** Copying `fy` and `fp`; the SEC's `frame`, which names a calendar period, not a
fiscal one.

**Cost.** A company with no 10-K to anchor its calendar, or whose fiscal year names do not rise by
one (a changed year end), gets no labels, and its periods can then be asked for only by date. A
company whose 10-Ks carry no `fy` gets no labels. Periods after the latest 10-K are labelled by
extrapolation and marked `extrapolated`.

## 2026-12-01: Dates a few days apart are one period

**Decision.** A slot keeps the source's dates exactly. Slots of one company, concept and unit that
carry the same fiscal label form a period group, and reads address the group. Labelling never puts
slots more than 7 days apart in one group (`DATE_TOLERANCE_DAYS`).

**Why.** Filers tag one period with slightly different dates in different filings: Tootsie Roll's
second quarter of 2013 was filed as starting 2013-04-01 and, a year later, as starting 2013-03-31.
Matching on exact dates would split that history in two and hide whether the later filing changed
the value. Keeping the exact dates in the slot loses nothing, and the answer lists them as
`variants`.

**Rejected.** Rounding dates inside the slot's identity, which would discard what the source said
and change ids whenever the tolerance changed; exact-date matching alone.

**Cost.** The tolerance is one constant for every company. A group that would spread further is
left without a label, and its slots are reachable only by their own dates.

## 2026-12-01: Later values are classified, not counted

**Decision.** Each later assertion of a period is compared with the value held and classed, testing
in this order: `confirmed` (equal), `rounding` (one is the other rounded, with at least two
significant digits on the rounded side), `rescaled` (a ratio of a power of 1,000, or near a whole
number from 2 to 100 for share units), `changed`. The held value moves for a rescale, a change, or
a rounding that adds precision (`foldValues` in `src/store/head.ts`). Answers report how many
changes and rescales a value has behind it.

**Why.** "This number was restated" is the claim an agent most needs to get right, and three
different things look like it. A balance quoted to fewer digits in a later filing is not a
restatement. Earnings per share after a stock split is the same fact in new units. Only the third
kind is a company correcting itself.

**Rejected.** Counting distinct values; letting the latest filing win.

**Cost.** The classes rest on thresholds. A real change that happens to be near a whole-number ratio
in a per-share value would be read as a split, and a correction that happens to equal a rounding
would be read as one. The classifier sees values only; it reads no filing text.

## 2026-12-01: Coverage is recorded, and a not-found answer has a family

**Decision.** What the corpus holds for an entity is itself a record (`coverage`: the dates of a
company's XBRL filings, the dates of an eCFR part's version list). An answer that has no value
carries one of nine codes in two families that are never mixed (`src/contracts/errors.ts`):
coverage codes say the index stops short of the question, in-coverage codes are answers about the
thing asked. A cell is tested in a fixed order, entity, metric, period, value (`readCell` in
`src/answer/fact-cell.ts`).

**Why.** An agent that reads an empty result as "this does not exist" turns a gap in the index into
a false statement about the world. The distinction has to be made by the index, which is the only
party that knows where its coverage ends, and from recorded coverage, not from the absence of rows.

**Rejected.** An empty list; one `not_found` code; an error status.

**Cost.** Coverage is recorded per company and per regulation part, not per concept or section. So
`not_tagged_in_source` covers both a company that does not report a figure and one that reports it
under a tag the metric map does not list, and a section of a covered part that was never ingested
needs its own test to come out as `outside_corpus`.

## 2026-12-01: Regulation text is versioned by section

**Decision.** One passage record is one version of one whole section, valid from its amendment date
and known from the issue date that first published it. A citation with paragraph designators reads
its section.

**Why.** The section is the unit the eCFR itself versions: its API lists amendment dates per
section and serves a section as of a date. Following that needs no interpretation of the text.

**Rejected.** Versions per paragraph, which need a grammar for nested designators that survives
the irregular numbering real sections have.

**Cost.** One changed paragraph makes a new version of the whole section and stores its text again.
History says that a section changed, not where. Search works on smaller units (chunks of
paragraphs) than versioning does.

## 2026-12-01: Labels are versioned per commit

**Decision.** Fiscal labels live outside the records, in whole sets per company and commit
(`label_set` and `period_label` in `src/store/schema.sql`). A read at commit n uses, for each
company, the latest set written at or before n, and a snapshot file carries only the sets its
commit reads.

**Why.** A label depends on the company's whole history: a new 10-K can turn an extrapolated label
into an anchored one or move a period into another group. Labels cannot be part of a slot's
identity, or a relabel would change the ids of the slot and of every assertion about it. But if
there were only one current set, an earlier commit would be read with later labels, and the same
snapshot would stop giving the same answer.

**Rejected.** Labels inside the slot identity; one table of current labels.

**Cost.** A changed set is stored in full, so the label tables grow with the number of commits that
change a company's labels. A batch that changes labels without adding a record is written at the
latest commit, and a file of that commit built before the batch must be rebuilt.

## 2026-12-01: Benchmark gold comes from a second reader, which stops short of independence

**Decision.** Gold for generated fact tasks is read from the raw companyfacts JSON by
`src/bench/gold/reader.ts`, which has its own period matching, filing order and vintage rules and
imports only `src/core` and `src/contracts` (a test reads its imports). A candidate becomes a task
only when this reader and the index agree.

**Why.** It is a cheap, deterministic check on the path from source bytes to an answer: parsing,
grouping, ordering by filing, the knowledge bound and exact decimals are each implemented twice.

**Rejected.** Gold taken from the index; gold from the filings' XBRL instance documents, which
would be independent of companyfacts and is not built.

**Cost.** The reader is told which concept, unit and period end the index chose, shares the core
decimal, date and JSON modules, and reads the same source file. It cannot catch a wrong fiscal
label, a wrong concept or an error in the source, and tasks exist only where the two agree.
`docs/BENCHMARK.md` section 6 sets the boundary out in full.

## 2026-12-01: Dense ranking reorders what lexical search found

**Decision.** When a snapshot holds vectors and a local model is configured, the chunks that the
lexical queries found are ranked by cosine and fused with the lexical ranking by reciprocal rank
(`searchText` in `src/search/planner.ts`). There is no dense search over every chunk. This replaces
"filters by metadata, then scans what is left" in the earlier entry.

**Why.** The candidate pool is bounded by the lexical query, so the scan is bounded too, and every
hit can still be explained by the terms it matched.

**Rejected.** Dense retrieval over the whole snapshot.

**Cost.** Dense ranking cannot recover a passage that shares no word stem with the query, which is
the case it exists for elsewhere. The path is tested with a hashing stand-in for the model. No
measurement with a real model is in `bench/results`.

## 2026-12-01: No OpenAPI document; the tools/list bytes are pinned

**Decision.** The HTTP routes read their query strings through fixed parameter tables
(`src/api/params.ts`) and validate with the tools' zod schemas. No OpenAPI document is generated,
contrary to the earlier entry. The `tools/list` result is pinned byte for byte by a golden file.

**Why.** The schemas already decide what both transports accept, and no client of an OpenAPI
document exists yet. The tool definitions are what every agent session pays for first, so their
size is watched: `npx vitest run src/mcp/tools-list.test.ts` asserts 9,110 bytes for the full
result and 4,073 bytes (an estimated 1,472 tokens) for the names, descriptions and input schemas a
model is shown.

**Rejected.** Generating a document nothing reads.

**Cost.** HTTP clients have the route table of `docs/REFERENCE.md` and the error messages, not a
machine-readable description.

## 2026-12-01: The first paid run is published as its run folder, and the documents are bound to it

**Decision.** The folder of the first paid benchmark run is committed as the run wrote it, in
`bench/results/dev-1-claude-sonnet-5-5`: the configuration, the records, the spend ledger and the
transcripts. The README and `docs/BENCHMARK.md` quote the report of that folder as the command
prints it. `test/docs/results.test.ts` renders the report again and fails unless each quoted block
matches it byte for byte and every number in the prose around the blocks is one the folder gives.
`habitat report` with no `--run` reports every run folder under `bench/results`.

**Why.** Every other number in these documents is produced by a command and held by a test. A
result typed in by hand would be the one figure a reader cannot check, in the place they look
first. With the records committed, anyone can count them again or cut them another way, and a
change to the report that moves a figure fails a test.

**Rejected.** Publishing the summary table alone; publishing the records without the transcripts,
which are what show how each arm reached its answers; tidying the folder before committing it.

**Cost.** The repository carries one transcript for each of the run's trials
(`habitat report --run bench/results/dev-1-claude-sonnet-5-5 --detail` counts them), holding what
the model wrote, its search queries and the URLs it asked for. The report has to keep reading that
folder, so a change to the record format must leave it readable. `run.json` records neither the
date of the run nor the browse arm's settings, and the folder is published with that gap, not
patched. A short test run made before it is not in the repository, so the two figures the
documents give for it rest on no record, and the documents say so.

## 2026-12-01: The closed arm is the control for memory, and wrong is counted apart from abstained

**Decision.** The report splits the outcomes on answerable tasks into correct, wrong, abstained
(the arm answered `not_found`), no submission, and limit or error, and counts unanswerable tasks
apart. It prints Habitat minus closed accuracy beside Habitat minus browse. With `--detail` it
marks the tasks the closed arm, which has no tools, answered correctly in every trial, and counts
each arm's correct trials on the tasks the closed arm did not answer correctly in a majority of its
trials (`detailOf` in `src/bench/report-detail.ts`). Where every task has the same score it prints
the count in place of an interval.

**Why.** Accuracy alone hides two things. A wrong number given as an answer and a `not_found` are
different failures, and telling them apart is what the index's own not-found answers are for. And a
question the model answers from memory says nothing about any tool: in the committed run the closed
arm was right in every trial on 8 of the 16 answerable tasks (the same command prints it). The
control uses an arm the run already has, so it costs nothing more to run.

**Rejected.** Leaving the remembered tasks out of the headline, which would choose the task set
after seeing the results; a separate test of memory before the run; printing an interval from
100.0% to 100.0% for an arm that is right on every task, which reads as certainty and is only what
resampling equal scores gives.

**Cost.** The control is chosen by the run it describes, at 3 trials a task. It has no interval and
tests nothing, and a task it keeps may still be one the model knows. The default table is wider,
and the detailed report is long.

## 2026-12-01: Verification rebuilds chunks and full-text indexes, and stops at fiscal labels

**Decision.** `habitat snapshot verify`, and the same check that `serve` and `mcp` make before
serving, cuts every passage into chunks again and compares them with the `chunk` table, builds both
full-text indexes again in a temporary schema and compares them with the stored ones, and checks
that `concept_fts` holds the newest version of each concept (`chunkProblem` and `fullTextProblem`
in `src/store/derived.ts`). It does not check the fiscal labels.

**Why.** Search reads `chunk_fts`, and before this an edited chunk or index row passed
verification, because only record rows were hashed. FTS5's own integrity check is a write, which a
read-only connection refuses, so the check builds a second index and compares the two.

**Rejected.** Putting the derived tables into the snapshot id, which would make the id depend on
rows that code can rebuild. Recomputing the fiscal labels from the file's records, which would
refuse files the code builds correctly: a label set is computed from the company files of one
ingest run, and the records alone do not determine it. A partial check of the labels, which would
look like more than it is.

**Cost.** The check builds both indexes again, so its time grows with the size of the index;
`habitat measure index` prints the verify time, and the README quotes it for the demo snapshot.
`serve` and `mcp` pay it at every start unless `--no-verify` is given. The fiscal labels stay
unchecked: a file whose labels were edited verifies, and a test in `src/store/derived.test.ts`
holds that limit in place so that it cannot be forgotten.

## 2026-12-01: A live benchmark run checks its cap against every arm's first request

**Decision.** Before the key is read and before any trial starts, `habitat bench run` works out for
each arm the most the budget guard would hold before a trial's first request, and refuses a cap
below the largest of them in one line that names the arm and the smallest cap that would pass. The
amount is not computed by a second formula. The trial loop itself is run once per task against a
guard that refuses every reservation and keeps the largest amount it was asked for
(`RefusingGuard` in `src/agent/cost.ts`). The estimate block prints the reservations.

**Why.** The guard's reservation for a browse request assumes that every search and fetch the
request is allowed returns its largest result, which comes to dollars where a trial costs cents
(`habitat bench run --estimate --search-result-tokens <n>` prints the reservation). Without the
check, a run with a smaller cap started, recorded its first browse trial as `E_BUDGET_CAP` and
stopped, having said nothing before it began.

**Rejected.** Writing the reservation formula a second time in the command line code, where it
could drift from the loop's; lowering the worst case to a likelier figure, which would let a run
cross its cap.

**Cost.** A live run, and an estimate that prints reservations, starts one more `habitat mcp`
server and stops it, because the habitat arm's tool list is part of its first prompt. The check
covers one first request with nothing else spent or held, so a resumed folder, or `--concurrency`
above 1, can still be stopped by the guard part way.
