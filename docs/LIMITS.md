# Limits

Everything this version does not do or does not show. The [README](../README.md#limits) names the
limits that matter most to a first reading; this is the full list.

- **The corpus here is a demo.** Two companies, thirteen concepts each, and five regulation
  sections. Every measurement in the README and in [MEASUREMENTS.md](MEASUREMENTS.md) was made on
  it. No larger snapshot is published with this repository.
- **The benchmark result is one run on 18 generated tasks.** What it does not show is listed with
  it under [Benchmark results](../README.md#benchmark-results) in the README.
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
- **Verification stops at the fiscal labels.** `habitat snapshot verify` recomputes the records,
  the text chunks and both full-text indexes, and not the table that says which period is
  `FY2023`. A label set is computed at ingest from the company files of that run, and the records
  in a file do not determine it, so a file whose labels were edited verifies. Two files with one
  snapshot id can also hold different labels: a batch that changes labels without adding a record
  is written at the latest commit, and a file built before it must be rebuilt.
- **`immutable` assumes the code does not change.** An `ETag` covers the snapshot id, the route,
  the query and the answer format version. An answer also depends on the code that renders it and
  on the fiscal labels in the file, which that tag does not cover. A change to the code that
  alters an answer must raise the format version, and nothing enforces that.
- **The benchmark's gold is only partly independent.** Gold for fact tasks is read from the raw
  companyfacts file by separate code, but that code is told which concept, unit and period end the
  index chose, shares the index's decimal, date and JSON modules, and reads the same source file.
  It checks values and filing order. It cannot catch a wrong fiscal label, a wrong concept choice
  or an error in the source.
- **The server is single-threaded.** One Node process answers every request with synchronous SQLite
  reads, so one slow query delays the rest. Latency was measured one request at a time.
- **Search is lexical unless a local model is configured.** Dense ranking needs
  `HABITAT_MODEL_DIR` at build and serve time and the `@huggingface/transformers` package, which is
  not a dependency and is installed separately ([REFERENCE.md](REFERENCE.md#dense-search-optional)
  has the steps; [NOTICE](../NOTICE) the licences). It reorders only what lexical search found, and
  has no measurement in this repository.
- **There is no answer cache and no scheduled refresh.** The server answers every request from the
  one snapshot file it opened. Newer data arrives only when someone runs `habitat ingest`, builds a
  snapshot and serves it. Clients and proxies can cache answers over HTTP: a 200 answer carries an
  `ETag`, and `If-None-Match` with that tag gets a 304. `Cache-Control` is
  `public, max-age=31536000, immutable` for a request that pins `snapshot`,
  `max-age=60, stale-while-revalidate=300` for one that does not, and `no-store` for status. The
  ingest keeps the body of every successful fetch in its blob store, so a run can be replayed
  offline. An online run reuses from it only a dated eCFR section version, and fetches everything
  else again. Freshness is stated by the data: `published` is the latest filing or issue date the
  snapshot holds, and a dated coverage row's `to` says how far its source reaches. The only
  wall-clock time in an answer is `checkedAt` in `/v1/status`, which an online ingest sets. The
  demo's `sources` list is empty, and `habitat_status` sends `null` for every source.
- **Token counts are estimates.** Budgets and footprints use a pinned byte rule, not a tokenizer.
  A budget packs the compact text of an answer. The JSON envelope of the same answer is not
  bounded by it; the footprint table in [MEASUREMENTS.md](MEASUREMENTS.md#token-footprint) shows
  how much larger it is.
