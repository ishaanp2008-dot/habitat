# Habitat

An agent that answers a factual question today reads pages built for people: it pays for a search,
pulls thousands of tokens of markup into its context, cannot tell how current a number is, and
cannot reproduce its answer later because the page has changed. Habitat ingests two public sources
once (SEC EDGAR financial data and the eCFR), keeps every fact with its source, the period it
describes and the date it was published, and answers a question in a line of text read from a
snapshot whose id depends only on its content. The same answers are served over an HTTP API and an
MCP server, and the repository carries a benchmark harness that runs one agent on the same tasks
with the index, with web browsing and with no tools.

This is version 0.1. Everything under "What it does today" runs offline from this repository. The
benchmark against browsing is built and has not been run against a paid model, so this README
reports no accuracy, cost or latency-per-task result for agents; see [Measured](#measured).

## What it does today

- **Ingests** SEC `companyfacts` and `submissions` files for a list of companies, and every version
  of every section of chosen eCFR parts. Online runs are rate limited, retried and logged, and keep
  each response in a content-addressed blob store; an offline run replays that log or the fixtures
  committed under `test/fixtures`.
- **Normalizes** them into seven kinds of immutable record (entity, concept, filing, slot,
  assertion, passage, coverage), each identified by the SHA-256 of its canonical encoding.
- **Builds a snapshot**: one read-only SQLite file named by its id, which `habitat snapshot verify`
  recomputes from the rows. `habitat serve` and `habitat mcp` run the same check before serving and
  refuse a file that fails it; `--no-verify` skips the check and serves the file as it is.
- **Answers** four kinds of question from a snapshot, plus status:
  - _facts_: a table of companies by metrics by fiscal periods, read as of a knowledge date
    (`latest`, a calendar date, or `as_reported` for the first value filed);
  - _passages_: the text of a regulation section as in force on one date and as published by
    another;
  - _history_: every value filed for one period with how each changed the reported value, or every
    version of a section;
  - _search_: a citation is read as a passage, `AAPL revenue FY2023` as a fact, and anything else
    is ranked full-text search over regulation text and XBRL concept labels.
- **Says why** when it has no answer, and keeps "outside what is indexed" apart from "does not
  exist".
- **Packs** the compact text of every answer under a token budget the caller sets, and says what
  it left out. The JSON envelope of the same answer is not bounded by it; the footprint table
  below shows how much larger it is.

One real request against the demo snapshot (`habitat demo`, described under
[Measured](#measured)), through the MCP endpoint of `habitat serve`:

```sh
curl -s http://127.0.0.1:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"habitat_facts","arguments":{"entities":["AAPL"],"metrics":["revenue","eps_diluted"],"periods":["FY2023","Q4 FY2023"]}}}'
```

The text a model reads is the whole answer, four cells in five lines (`budget.usedTokens` reports
310 estimated tokens for the four cells):

```text
habitat snapshot 76a5b1a36e68 | published 2026-11-06 | known latest
AAPL revenue FY2023 (2022-09-25..2023-09-30) = 383285000000 USD | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled
AAPL revenue Q4 FY2023 (2023-07-02..2023-09-30) = 89498000000 USD | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled | derived fy_minus_9m: 383285000000 (FY (2022-09-25..2023-09-30) acc 0000320193-23-000106) - 293787000000 (9M (2022-09-25..2023-07-01) acc 0000320193-23-000077)
AAPL eps_diluted FY2023 (2022-09-25..2023-09-30) = 6.13 USD/shares | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled
not found: AAPL eps_diluted Q4 FY2023 | only_year_to_date (in_coverage) | only year to date: FY (2022-09-25..2023-09-30) = 6.13 USD/shares | filed 2023-11-03 acc 0000320193-23-000106
```

Each line carries the dates of the period, the value exactly as filed, the filing it came from and
how often later filings changed it. The fourth-quarter revenue is not filed on its own, so it is
derived from two filed values and cites both; a per-share figure cannot be derived by subtraction,
so the answer says that only the full-year value exists. The same call also returns the answer as
JSON (`structuredContent`), and `GET /v1/facts` with the same parameters returns those JSON bytes.

## Measured

Every number in this section was produced by the command shown beside it, which writes the JSON
record named there; `test/docs/measured.test.ts` fails when this section and those records differ.
Run from the repository root, a command replaces its record, and the test then holds this section
to the new numbers.

**Corpus.** The demo snapshot, built by `habitat demo` from the fixtures in `test/fixtures`: cuts of
the SEC companyfacts files of two companies (Apple and Tootsie Roll Industries; thirteen XBRL
concepts each, with every row those concepts have) and of two eCFR parts (five sections of 12 CFR
Part 1026 and 31 CFR Part 1010, in seven section versions). It is a test corpus: large enough to
run the system end to end, and no guide to behaviour at the size of a real index.

**Machine.** Measured on AMD Ryzen 7 5800X 8-Core Processor (16 logical cores), Node v26.13.1, win32
10.0.26300 x64; snapshot 76a5b1a36e68.

### What the snapshot holds

`npm run habitat -- measure index --data .data/demo` (record: `bench/results/index.json`)

| Records                 | Count |
| ----------------------- | ----: |
| assertion               | 2,893 |
| concept                 |    19 |
| coverage                |     6 |
| entity                  |     4 |
| filing                  |   140 |
| passage                 |     7 |
| slot                    | 1,391 |
| period groups (derived) | 1,388 |

| Assertions in group histories at latest | Count |
| --------------------------------------- | ----: |
| first                                   | 1,388 |
| confirmed                               | 1,424 |
| rounding                                |    20 |
| rescaled                                |    21 |
| changed                                 |    40 |

| Snapshot file   |     Value |
| --------------- | --------: |
| size, bytes     | 2,015,232 |
| build time, ms  |    118.08 |
| verify time, ms |     42.29 |

More than half of the assertions repeat a period that an earlier filing already reported, which is
why a read needs a knowledge date and why the repeats are classified.

### Answer latency

`npm run habitat -- measure latency --snapshot <file>` (record: `bench/results/latency.json`)

| Phase | Route   | Requests | p50 ms | p95 ms | p99 ms |
| ----- | ------- | -------: | -----: | -----: | -----: |
| cold  | all     |      200 |   3.39 |   9.55 |  12.71 |
| warm  | facts   |      250 |   3.67 |   4.52 |   4.84 |
| warm  | search  |      250 |   4.93 |  12.13 |  12.84 |
| warm  | passage |      250 |   0.95 |   1.96 |   2.37 |
| warm  | history |      250 |   1.00 |   4.51 |   4.86 |
| warm  | all     |    1,000 |   3.10 |   9.41 |  12.26 |

One client sends a seeded mix of requests to `habitat serve` on loopback over one keep-alive
connection, one request at a time: the first pass after the server starts is "cold", the five
passes after it "warm". The warm passes ran at 316 requests per second. This is the time of one
request on an idle server over a small file. Nothing here measures concurrent load.

### Token footprint

`npm run habitat -- measure footprint --snapshot <file> --blobs test/fixtures/sec/blobs` (record:
`bench/results/footprint.json`)

| What an agent reads                                              | Median tokens | Largest |
| ---------------------------------------------------------------- | ------------: | ------: |
| Habitat compact answer (one fact)                                |            84 |     157 |
| Habitat JSON envelope (one fact)                                 |           448 |     684 |
| Habitat tool definitions (once per session)                      |         1,472 |   1,472 |
| Habitat: tool definitions plus one compact answer                |         1,556 |   1,629 |
| companyfacts JSON of TOOTSIE ROLL INDUSTRIES INC (193,213 bytes) |        83,995 |  83,995 |
| companyfacts JSON of Apple Inc. (271,353 bytes)                  |       118,118 | 118,118 |

A compact answer to one fact question is a median of 84 estimated tokens, and the tool
definitions an agent loads once per session are 1,472. Three cautions. The token counts are
estimates from a pinned rule (`estimateTokens` in `src/core/tokens.ts`), not a model's counts. The
companyfacts files measured are the cut fixtures, each holding thirteen concepts, which are much
smaller than the live files, so a comparison against a live file is not measured here. And the
comparison is with the company's companyfacts file, the source file Habitat takes its facts from.
The SEC also serves a smaller per-concept file (companyconcept), which this repository does not
measure, and the web pages a browsing agent would read are not measured either. With those
cautions, over 20 sampled fact questions the cut source file was a median of 73 times the size of
the tool definitions plus one compact answer.

### Passage search

`npm run habitat -- measure retrieval --snapshot <file>` (record: `bench/results/retrieval.json`)

| Method  | Query source | Queries | recall@1 | recall@5 |   MRR |
| ------- | ------------ | ------: | -------: | -------: | ----: |
| lexical | all          |      19 |    0.842 |    0.895 | 0.860 |
| lexical | heading      |       5 |    0.400 |    0.600 | 0.467 |
| lexical | sentence     |      14 |    1.000 |    1.000 | 1.000 |

The queries are section headings and sentences sampled from the indexed sections themselves, with
the section as the expected answer. Sentences copied from the text are found by construction;
headings, which are short and share words across sections, are found first less than half the time.
This is a check that the search path works, not a measure of relevance. Dense and fused ranking
were not measured: no embedding model was configured on this machine.

### Not measured: the agent benchmark

The benchmark that compares one agent with the index, with web browsing and with no tools is built,
and the test suite that CI runs exercises it end to end with a scripted model in place of a real
one (`test/integration/bench/run.test.ts`). It has not been run against a paid model. There are
therefore no accuracy, cost or latency-per-task results, and nothing in this repository shows that
an agent does better with Habitat than with a browser. `npm run habitat -- report` prints exactly
that:

```text
No paid run yet. No model has been called through the benchmark harness, so there are no accuracy, token, cost or latency results to report.
```

To exercise the harness without a key or a network, and to see the least a paid run would cost:

```sh
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --dry --out .data/runs/dry
npm run habitat -- bench report --run .data/runs/dry
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --estimate
```

A paid run takes the same command with `--budget <usd>` in place of `--dry`, an
`ANTHROPIC_API_KEY`, and `--search-result-tokens <n>` when the browsing arm is included. What such
a run could and could not show is set out in [docs/BENCHMARK.md](docs/BENCHMARK.md).

## Architecture

```mermaid
flowchart LR
  SEC["SEC EDGAR<br/>companyfacts, submissions"]
  ECFR["eCFR<br/>versions lists, section XML"]
  subgraph ING["habitat ingest"]
    FETCH["fetch or replay<br/>rate limit, retry, blob store, fetch log"]
    NORM["normalize<br/>records, fiscal labels, text chunks"]
  end
  WORK[("working store<br/>work.db, append-only")]
  SNAP[("snapshot file<br/>one .habitat file per id, read-only")]
  SVC["answer service<br/>resolve, read as of a date, pack, render"]
  HTTP["HTTP API<br/>GET /v1/..."]
  MCP["MCP server<br/>stdio and POST /mcp"]
  AGENT["agent"]
  BENCH["benchmark harness<br/>index, browsing and no-tools arms"]
  WEB["web search and fetch"]
  SEC --> FETCH
  ECFR --> FETCH
  FETCH --> NORM
  NORM -- "one commit per run" --> WORK
  WORK -- "habitat snapshot build" --> SNAP
  SNAP --> SVC
  SVC --> HTTP
  SVC --> MCP
  HTTP --> AGENT
  MCP --> AGENT
  MCP --> BENCH
  WEB -. "browsing arm only" .-> BENCH
```

A source adapter plans what to fetch, parses each response strictly and normalizes it into record
drafts (`src/sources/sec`, `src/sources/ecfr`); the ingest loop (`runIngest` in
`src/ingest/pipeline.ts`) fetches or replays the bytes and commits all drafts of a run in one
transaction. The working store (`src/store/working.ts`) only ever appends: a record is inserted
once under its id, and each commit gets a sequence number and a snapshot id.
`habitat snapshot build` copies the rows of one commit into a self-contained file with its own
full-text index (`buildSnapshot` in `src/store/snapshot.ts`). `habitat serve` and `habitat mcp`
open one such file read-only and build the one answer service over it (`openServed` in
`src/cli/compose.ts`); the HTTP routes and the MCP tools validate their input with the same
schemas, call one service method and write what comes back. The benchmark's index arm is an MCP
client of a real `habitat mcp` process, so it measures the surface any other agent would use.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) follows one question through the code with the real
intermediate values.

## Design ideas

**Two clocks per fact.** Every record carries the time it is true of (a fiscal period, the dates a
section is in force) and the time the source published it (a filing date, an issue date). A read
takes a knowledge date and sees only what was published by then. Without the second clock an index
overwrites a value when a later filing changes it, and a question about what was known at the time
gets today's answer. In the demo snapshot Apple's accounts payable at the end of fiscal 2017 reads
`49049000000` as known on 2018-06-30 and `44242000000` today, each with its own filing. The
identity fields are in `src/contracts/records.ts`; the reads are `readHead` in
`src/store/read-facts.ts` and `selectPassage` in `src/store/passages.ts`.

**Content-addressed records, and snapshot ids that depend only on content.** A record's id is the
SHA-256 of a canonical binary encoding of the fields an answer can show (`encodeDraft` in
`src/store/identity.ts`). A snapshot id is the SHA-256 of a manifest: the encoding, normalizer and
chunker versions, the hash of the metric map, the record counts and one digest over the sorted
record ids (`manifestOf` in `src/store/manifest.ts`). No fetch time, file hash or ingest order
enters either, so the same source bytes and code give the same id on any machine, and an answer can
be reproduced by naming the snapshot it came from. Ingesting the two sources in either order gives
the same id (`test/integration/ingest/ingest.test.ts`).

**Fiscal labels come from period dates.** A companyfacts row carries `fy` and `fp`, but they
describe the filing the row was read from, not the period the row covers: Apple's revenue for the
year ended 2022-09-24 appears three times in the fixture, with `fy` 2022, 2023 and 2024. Habitat
computes the span and class of every period from its dates and the company's own fiscal calendar
(`labelCompany` in `src/sources/sec/labels.ts`). The `fy` of the company's 10-Ks is used once, by
majority, to fix how its fiscal years are numbered against the calendar year they end in
(`companyOffset` in `src/sources/sec/fiscal-calendar.ts`); after that a row's own `fy` and `fp`
only check the label, which each answer reports as `check`.

**Value changes are classified, not counted.** When a later filing reports a period again, its
value is compared with the one held and classed as confirmed, rounding, rescaled or changed
(`classifyChange` in `src/store/head.ts`). A count of differing values would call all three
restatements. Apple's diluted earnings per share for fiscal 2013 went from `39.75` to `5.68` after
a stock split, which is the same fact on another scale; a balance filed as `2062000000` and later
quoted as `2100000000` is a rounding, and the reported value stays the more precise one. Of the
repeated assertions in the demo snapshot whose value differs from the one held, 20 are roundings,
21 are rescales and 40 are changes.

**A not-found answer says which kind of nothing it is.** Coverage codes (`outside_corpus`,
`before_coverage`, `after_coverage`, `not_tagged_in_source`) say the index stops short of the
question. A period the snapshot holds but that had no filing by the knowledge date asked is
answered `after_coverage` dated at that knowledge date. In-coverage codes (`no_such_period`,
`not_in_force`, `only_year_to_date`, `ambiguous_entity`, `unknown_metric`) are answers about the
thing asked. The two families are never
mixed (`src/contracts/errors.ts`), because an agent that reads "not found" as "does not exist" will
report an absence that is only a gap in the index. `readCell` in `src/answer/fact-cell.ts` tests
them in a fixed order.

**One answer service behind both transports.** `AnswerService` in `src/contracts/service.ts` is the
only way to an answer. Each tool's input is defined once with zod in `src/contracts/tools.ts`; the
HTTP routes and the MCP tools both validate with it, and both write the envelope with one canonical
serializer, so the MCP structured result and the HTTP body are the same bytes
(`test/integration/e2e/http.test.ts` checks it, as does `docker/smoke.mjs`). What the benchmark
measures over MCP is therefore what an HTTP client gets.

**Scoring by script through a submit tool.** Every benchmark arm ends by calling `submit_answer`
with a kind, a value, a unit and citations, and `scoreAnswer` in `src/bench/scoring.ts` reads that
call and nothing else. A script gives the same score on every re-run and cannot prefer one arm's
prose; the price is that tasks need answers with a checkable form.

[DESIGN.md](DESIGN.md) records these and the other decisions with what was rejected and what each
costs.

## Quickstart

With Node 24.2 or later:

```sh
npm ci
npm run habitat -- demo
npm run habitat -- serve --snapshot .data/demo/snapshots/76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85.habitat
```

`habitat demo` prints the path of the file it wrote; the id above is the one the committed fixtures
give. Then, from another shell:

```sh
curl -s 'http://127.0.0.1:8787/v1/facts?entities=AAPL&metrics=revenue&periods=FY2023'
curl -s 'http://127.0.0.1:8787/v1/passages?citation=12%20CFR%201026.43&valid=2021-02-28&max_tokens=300'
node docker/smoke.mjs --url http://127.0.0.1:8787
```

An MCP client can post to `http://127.0.0.1:8787/mcp`, or start the stdio server itself with
`node src/cli/main.ts mcp --snapshot <file>`.

A `Dockerfile` and `compose.yaml` are provided, and the `docker` job in `.github/workflows/ci.yml`
builds the image, starts it and runs `docker/smoke.mjs` against it. The image builds the demo
snapshot from the fixtures in a build step declared with no network, and `docker compose up`
serves it at `http://127.0.0.1:8787`:

```sh
docker compose up
```

To run the checks:

```sh
npm run check
```

That is the type check, the linter, the format check and the tests with coverage. The tests in
`test/docs` fail when a number, an example, a command or a path in these documents no longer
matches the code. Tests run offline: network connections other than loopback fail, as does any
read of the real clock, and the suite refuses to start while `ANTHROPIC_API_KEY` holds anything
but an empty value or `disabled`.

## Reference

### Command line

`npm run habitat -- <command>` runs `node src/cli/main.ts <command>`; every command takes `--help`.

| Command                     | What it does                                                              |
| --------------------------- | ------------------------------------------------------------------------- |
| `habitat demo`              | Ingest the committed fixtures offline and build their snapshot            |
| `habitat ingest`            | Fetch or replay one source (`--source sec` or `--source ecfr`) and commit |
| `habitat snapshot build`    | Write a commit of the working store to a snapshot file named by its id    |
| `habitat snapshot verify`   | Recompute every record id, the digest, the manifest and the id of a file  |
| `habitat snapshot list`     | List the snapshot files of a data directory                               |
| `habitat serve`             | Serve the HTTP API and MCP at `/mcp` over one snapshot file               |
| `habitat mcp`               | Serve the MCP tools on stdin and stdout                                   |
| `habitat bench tasks`       | Generate a task set from a snapshot, deterministically by seed            |
| `habitat bench run`         | Run the benchmark: `--dry`, `--estimate`, or live with `--budget`         |
| `habitat bench report`      | Print the results table of a run folder                                   |
| `habitat measure latency`   | Time a seeded mix of requests against `habitat serve`                     |
| `habitat measure footprint` | Estimated tokens of answers and tool definitions against the source files |
| `habitat measure index`     | Record counts, value changes, and the size and build time of a snapshot   |
| `habitat measure retrieval` | recall@1, recall@5 and MRR of passage search on queries from the text     |
| `habitat report`            | Print the benchmark results block, or "No paid run yet"                   |

A live ingest needs `HABITAT_USER_AGENT` set to a contact address for the SEC hosts, and writes to
`HABITAT_DATA_DIR` (default `.data`). `corpus/companies.txt` lists 41 companies for
`habitat ingest --source sec --companies corpus/companies.txt`; no snapshot of that list is
published, and no number in this README comes from it.

### HTTP API

All routes are `GET` (or `HEAD`), read-only, and answer JSON. Errors are `application/problem+json`
with a stable `code`. A 200 answer carries a strong `ETag`, and a request that pins `snapshot` is
served as `immutable`.

| Route          | Parameters                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `/v1/facts`    | `entities`, `metrics`, `periods` (each repeatable), `known`, `hindsight`, `snapshot`, `max_tokens` |
| `/v1/search`   | `q`, `entity`, `valid`, `known`, `k`, `snapshot`, `max_tokens`                                     |
| `/v1/passages` | `citation` or `id`, `valid`, `known`, `snapshot`, `max_tokens`                                     |
| `/v1/history`  | `entity`, `metric` and `period` together, or `citation`; `known`, `cursor`, `limit`, `snapshot`    |
| `/v1/status`   | `snapshot`                                                                                         |
| `/healthz`     | none                                                                                               |

`POST /mcp` on the same port is the MCP endpoint (Streamable HTTP, stateless, JSON responses). The
server binds `127.0.0.1` by default and refuses a `Host` or `Origin` it was not told to allow
(`HABITAT_ALLOWED_HOSTS`, `HABITAT_ALLOWED_ORIGINS`).

### MCP tools

Each tool returns the compact text as `content` and the JSON envelope as `structuredContent`.

| Tool              | Answers                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `habitat_facts`   | Values for every combination of entities, metrics and periods, at most 200 cells     |
| `habitat_passage` | One eCFR section by citation or id, as in force on `valid` and published by `known`  |
| `habitat_history` | Every filed value of one period with its change class, or every version of a section |
| `habitat_search`  | A citation, a fact query, or ranked text search over passages and concepts           |
| `habitat_status`  | The snapshot served, coverage per entity, and whether dense search is available      |

In the status answer, a `member` coverage row says only that the entity is in the corpus; the
dated rows (`sec_xbrl`, `ecfr_part`) say what is held. `sources` lists each source's normalizer
version and, over HTTP, when an online ingest last checked it; a snapshot built only from offline
replays, such as the demo, has an empty list.

## Limits

- **The corpus here is a demo.** Two companies, thirteen concepts each, and five regulation
  sections. Every number above was measured on it. No larger snapshot is published with this
  repository.
- **In the demo Tootsie Roll has no ticker**, because its submissions file is not among the
  fixtures: ask for it as `Tootsie Roll` or CIK 98677. A name that does not resolve is answered
  `outside_corpus` with any near names the corpus holds, which says the name was not matched, not
  that the company is absent. Status reports coverage per regulation part, and the demo holds only
  five sections of its two parts, so a section of a covered part that is not among them, such as
  `31 CFR 1010.100`, is answered `outside_corpus`.
- **The demo's copy of 12 CFR 1026.43 is incomplete.** The fixtures hold three of its versions and
  leave out the other amendments, which `scripts/cut-ecfr-fixtures.ts` lists. In the demo, a read
  of that section is true of the real regulation only from 2017-01-01 to 2020-10-25 and from
  2021-02-05 to 2021-11-01, and a read at the latest date returns the 2021-03-01 text as current,
  which it is not. A live ingest plans a fetch for every amendment date and refuses a section with
  a gap (`E_ECFR_INCOMPLETE_CHAIN`).
- **Live ingest is tested, not demonstrated.** The online path runs in tests against a fake
  transport, and the fixtures are cut from files the two APIs served. The repository holds no
  snapshot of a live run.
- **companyfacts is not the filing.** It holds numeric facts tagged with standard taxonomy
  concepts. It has no text, no dimension on any row (so no segment, product or geographic figure),
  no company-specific extension tags, and nothing before a company's first XBRL filing (2009 for
  Apple in the demo). "As first reported" therefore means first reported in XBRL data, and a
  filer's tagging error is served as filed.
- **Metrics are a fixed map.** 27 plain names (`revenue`, `eps_diluted` and so on) map to
  candidate concepts in priority order (`src/sources/sec/metrics.ts`). Anything else must be asked
  for by concept id. Search over concept labels suggests concepts and never picks one.
- **Derived quarters are subtractions.** A quarter that is not filed alone is computed from two
  filed values, flagged `derived`, and only for currency amounts.
- **Regulations are versioned by section.** One changed paragraph makes a new version of the whole
  section, a citation with paragraph designators returns its section, and appendices and
  supplements of a part are not indexed.
- **The benchmark's gold is only partly independent.** Gold for fact tasks is read from the raw
  companyfacts file by separate code, but that code is told which concept, unit and period end the
  index chose, shares the index's decimal, date and JSON modules, and reads the same source file.
  It checks values and filing order. It cannot catch a wrong fiscal label, a wrong concept choice
  or an error in the source.
- **The server is single-threaded.** One Node process answers every request with synchronous SQLite
  reads, so one slow query delays the rest. Latency was measured one request at a time.
- **Search is lexical unless a local model is configured.** Dense ranking needs
  `HABITAT_MODEL_DIR` at build and serve time and the `@huggingface/transformers` package, which is
  not a dependency and is installed separately ([NOTICE](NOTICE)). It reorders only what lexical
  search found, and has no measurement in this repository.
- **Token counts are estimates.** Budgets and footprints use a pinned byte rule, not a tokenizer.
  A budget packs the compact text of an answer. The JSON envelope of the same answer is not
  bounded by it; the footprint table above shows how much larger it is.
- **No paid benchmark run exists.** See [Measured](#not-measured-the-agent-benchmark).

## Roadmap

1. Run the benchmark against a paid model and publish the run folder, whatever it shows.
2. Publish a snapshot of the company list in `corpus/companies.txt` and repeat the measurements on
   it.
3. Gold from a source the index does not read (the filings' own XBRL instance documents and an
   external question set), and a fourth arm that calls the sources' raw APIs.
4. Paragraph-level versions of regulation text.
5. A pool of readers, and a measurement under concurrent load.
6. An OpenAPI document generated from the tool schemas, and proofs that a record belongs to a
   snapshot.

## Licence

The code is under the MIT licence ([LICENSE](LICENSE)). The data sources, the fixtures cut from
them and the optional embedding model are described in [NOTICE](NOTICE).
