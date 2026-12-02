# Architecture: one question, end to end

This document follows two requests through the code, then a snapshot build, then the data model.
Every value quoted comes from the demo snapshot that `habitat demo` builds from the committed
fixtures, whose id is `76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85`.
`test/docs/examples.test.ts` rebuilds that snapshot and fails if an id, a digest or an answer
quoted here is no longer what the code produces.

## 1. A fact question

The request, over HTTP and as an MCP tool call:

```text
GET /v1/facts?entities=AAPL&metrics=revenue&periods=FY2023
habitat_facts {"entities":["AAPL"],"metrics":["revenue"],"periods":["FY2023"]}
```

### 1.1 The transport validates and hands over

`createApp` in `src/api/app.ts` refuses anything but `GET` and `HEAD`, checks the `Host` and
`Origin` headers (`checkReach` in `src/api/guard.ts`) and caps the query string. `readParams` in
`src/api/params.ts` turns the query string into fields through a fixed table (`FACTS_PARAMS`): an
unknown parameter is an error, not ignored. `validate` then runs the schema `factsInput` from
`src/contracts/tools.ts`, which fills the defaults:

```json
{
  "entities": ["AAPL"],
  "metrics": ["revenue"],
  "periods": ["FY2023"],
  "known": "latest",
  "hindsight": false,
  "max_tokens": 2000
}
```

The MCP path differs only in where the fields come from: `buildMcpServer` in `src/mcp/server.ts`
parses the tool arguments with the same `factsInput`. Both transports then call one method,
`facts`, of the service that `createAnswerService` in `src/answer/service.ts` built over the
snapshot when the process started (`openServed` in `src/cli/compose.ts`).

### 1.2 Resolution

`readFacts` in `src/answer/facts.ts` makes one cell per entity, metric and period, in request
order, and resolves each name once per request.

- **Period.** `parsePeriod` in `src/search/structured/period.ts` reads `FY2023` as
  `{"kind":"label","fiscalYear":2023,"periodClass":"FY"}`. The grammar is small and whole-string:
  `FY2023` (also `FY 2023`, `fiscal 2023`, `fiscal year 2023`); `Q2 2024`, `H1 2024` and `9M 2024`,
  each also with `FY` before the year (`Q2 FY2024`); a date `YYYY-MM-DD`; and `latest`. Case and
  runs of spaces are ignored. Anything else fails the request with `E_BAD_INPUT`. A year is always
  the company's fiscal year.
- **Entity.** `resolveEntity` in `src/search/structured/entity.ts` tries an entity key, a CIK, a
  ticker and then names. `AAPL` is the ticker of `sec:cik:0000320193`, Apple Inc. A name that
  several entities match about equally well is `ambiguous_entity` with every candidate; Habitat
  never picks one.
- **Metric.** `resolveMetricName` in `src/search/structured/metric.ts` finds `revenue` in the
  metric map (`src/sources/sec/metrics.ts`), which lists the concepts that can report it, most
  preferred first: `us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax`,
  `us-gaap:Revenues`, `us-gaap:SalesRevenueNet`,
  `us-gaap:RevenueFromContractWithCustomerIncludingAssessedTax`, `us-gaap:SalesRevenueGoodsNet`.

`readCell` in `src/answer/fact-cell.ts` then walks the not-found taxonomy in a fixed order: the
entity, the metric, the period against the company's coverage and period names (`placePeriod` in
`src/answer/fact-place.ts`), and only then a value. So `MSFT revenue FY2023` stops at the first
test with `outside_corpus`, and `AAPL revenue FY1999` at the third with `before_coverage`, without
a value being read.

### 1.3 The store read, as of a knowledge date

`conceptGroups` in `src/answer/fact-groups.ts` asks the store for the period groups of each
candidate concept. A period group is every slot of one company, concept and unit that shares a
fiscal label. `groupFor` picks the group labelled FY2023 of the first candidate:

```json
{
  "entity": "sec:cik:0000320193",
  "concept": "us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax",
  "unit": "USD",
  "period": { "by": "label", "label": { "fiscalYear": 2023, "periodClass": "FY" } }
}
```

It holds one slot, `2022-09-25..2023-09-30`. `readHead` in `src/store/read-facts.ts` reads every
assertion of the group's slots with its filing, ordered by filing date, acceptance time and
accession (the SQL is in `factRows`):

| Filed      | Form | Accession            | Value        | Class     |
| ---------- | ---- | -------------------- | ------------ | --------- |
| 2023-11-03 | 10-K | 0000320193-23-000106 | 383285000000 | first     |
| 2024-11-01 | 10-K | 0000320193-24-000123 | 383285000000 | confirmed |
| 2025-10-31 | 10-K | 0000320193-25-000079 | 383285000000 | confirmed |

`knownRows` applies the knowledge bound: `latest` keeps every row, a date keeps the rows filed on
or before it, and `as_reported` keeps the first. `foldValues` in `src/store/head.ts` then walks the
rows in order, classifies each against the value held so far (`classifyChange`) and moves the head
only for a rescale, a change, or a rounding that adds precision. The head here is the first row,
with two confirmations after it.

The knowledge bound is the second clock. The same cell read with `known=2023-11-02`, the day before
the 10-K was filed, has no row to read, and the answer says so without claiming the value does not
exist:

```text
habitat snapshot 76a5b1a36e68 | published 2026-11-06 | known 2023-11-02
not found: AAPL revenue FY2023 | after_coverage (coverage) | nothing held after 2023-11-02
```

A period whose value did change shows the fold at work. `habitat_history` for Apple's diluted
earnings per share in the third quarter of fiscal 2009:

```text
habitat snapshot 76a5b1a36e68 | published 2026-11-06 | known latest
2009-07-22 10-Q acc 0001193125-09-153165 (2009-03-29..2009-06-27) = 1.35 | first, head 1.35
2010-07-21 10-Q acc 0001193125-10-162840 (2009-03-29..2009-06-27) = 2.01 | changed, head 2.01
2010-10-27 10-K acc 0001193125-10-238044 (2009-03-29..2009-06-27) = 2.01 | confirmed, head 2.01
```

Read with `known=2009-12-31` this cell answers 1.35; read at `latest` it answers 2.01 and reports
`1 changed`.

When several candidate concepts hold a value for the period, `choose` in `src/answer/fact-cell.ts`
takes the first in priority order and lists any candidate holding a different value under
`conflicts`. When the group has no head and the period is a second, third or fourth quarter of a
currency amount, `deriveAt` computes it from the year-to-date values (`deriveQuarters` in
`src/sources/sec/derive.ts`) and the answer cites both inputs.

### 1.4 The envelope

`buildFactAnswer` in `src/answer/fact-answer.ts` turns the head into a `FactAnswer`, and
`buildEnvelope` in `src/answer/envelope.ts` packs the items of the request under the token budget
(`packItems` in `src/answer/pack.ts`). An item costs the estimated tokens of its own compact line
(`estimateTokens` in `src/core/tokens.ts`); an item that does not fit is left out and its id listed
in `budget.omittedIds`. The envelope for this request, cut down to the fields discussed here:

```json
{
  "format": 1,
  "snapshot": "76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85",
  "published": "2026-11-06",
  "known": "latest",
  "facts": [
    {
      "id": "f118a4d8b0fee7e8a16bbaeda1c23638de32fcd1da1c9b404c2efa4a4218da1e",
      "metric": "revenue",
      "concept": "us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax",
      "unit": "USD",
      "value": "383285000000",
      "period": {
        "label": { "fiscalYear": 2023, "periodClass": "FY" },
        "start": "2022-09-25",
        "end": "2023-09-30",
        "basis": "anchored",
        "check": "agrees"
      },
      "source": { "accession": "0000320193-23-000106", "form": "10-K", "filed": "2023-11-03" },
      "changes": { "confirmed": 2, "rounding": 0, "rescaled": 0, "changed": 0 }
    }
  ],
  "notFound": [],
  "budget": { "estimated": true, "maxTokens": 2000, "usedTokens": 56, "omittedCount": 0 }
}
```

`published` is the latest filing or issue date among the snapshot's records, so it moves only when
data does. Nothing in the envelope reads a clock: the body is computed from the query, which
carries `known`, from the snapshot file and by the code that renders it, and from nothing else. The
value is a decimal string, never a floating-point number (`src/core/decimal.ts`).

### 1.5 The wire

Over HTTP, `serializeEnvelope` in `src/answer/serialize.ts` writes the JSON with a fixed key order.
The response carries a strong `ETag`, the first 32 hex digits of a SHA-256 over the snapshot id,
the route, the canonical query and the format version (`entityTag` in `src/api/etag.ts`). For this
request the tag is `"516031a7fcf8d06c05a901679037846c"`, and a request with that tag in
`If-None-Match` gets a 304. A request that pins the snapshot (`snapshot=76a5b1a36e68`) is answered
with `Cache-Control: public, max-age=31536000, immutable`.

The tag covers those four things and no more. The body also depends on the code that renders it and
on the tables of the file that the snapshot id does not cover (section 3.3), of which the fiscal
labels decide which period a name such as `FY2023` reads. So equal tags mean equal bodies for one
build of the code serving one file. A change to the code that alters an answer has to raise the
format version (`ANSWER_FORMAT` in `src/contracts/envelope.ts`), and nothing enforces that: until
it is raised, a cache may keep serving the earlier bytes under `immutable`.

Over MCP, the same envelope is returned twice: as `structuredContent`, serialized by the same
function, and as text rendered by `renderCompact` in `src/answer/compact.ts`, which is what a model
reads:

```text
habitat snapshot 76a5b1a36e68 | published 2026-11-06 | known latest
AAPL revenue FY2023 (2022-09-25..2023-09-30) = 383285000000 USD | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled
```

## 2. A regulation passage on a past date

```text
GET /v1/passages?citation=12%20CFR%201026.43&valid=2021-02-28&max_tokens=200
habitat_passage {"citation":"12 CFR 1026.43","valid":"2021-02-28","max_tokens":200}
```

Validation is the same as before, with the schema `passageInput`. The service calls `readPassage`
in `src/answer/passage.ts`.

1. `parseCitation` in `src/search/structured/citation.ts` reduces the text to the part
   `ecfr:12:1026` and the section path `12 CFR 1026.43`. A citation with paragraph designators,
   such as `12 CFR 1026.43(c)(2)`, names the same section. Text that is not a citation fails with
   `E_BAD_CITATION`.
2. The part's `ecfr_part` coverage record gives the dates the snapshot can speak for: from
   2017-01-01, the earliest date in the part's version list (the coverage floor), to 2026-11-27,
   the date the source said the title was up to date. A `valid` date before the floor is
   `before_coverage`, one after the end is `after_coverage`, and a section of the part of which no
   version is held is `outside_corpus`. None of these says the section did not exist.
3. `selectPassage` in `src/store/passages.ts` picks the version. The snapshot holds three versions
   of this section:

   | Version id (first 12 digits) | Valid from | Known from | Coverage floor |
   | ---------------------------- | ---------- | ---------- | -------------- |
   | `9381659aff69`               | 2017-01-01 | 2017-01-01 | yes            |
   | `4a1d3ed7ca59`               | 2021-02-05 | 2021-02-05 | no             |
   | `8a1b266eadf1`               | 2021-03-01 | 2021-03-01 | no             |

   `keptVersions` first drops every version published after the knowledge bound and keeps, for
   each valid-from date, the one published last. The version in force is then the kept version
   with the greatest valid-from date on or before `valid`, and its validity ends where the next
   kept version begins.

For `valid=2021-02-28` that is the second version, in force until 2021-03-01. The whole section is
far longer than 200 estimated tokens, so `cutToFit` in `src/answer/pack.ts` keeps the longest
prefix of whole sentences that fits and marks the passage `truncated`:

```text
habitat snapshot 76a5b1a36e68 | published 2026-11-06 | known latest
12 CFR 1026.43 | in force 2021-02-05..2021-03-01 | known from 2021-02-05 | truncated
§ 1026.43 Minimum standards for transactions secured by a dwelling.
(a) Scope. This section applies to any consumer credit transaction that is secured by a dwelling, as defined in § 1026.2(a)(19), including any real property attached to a dwelling, other than:
(1) A home equity line of credit subject to § 1026.40;
(2) A mortgage transaction secured by a consumer's interest in a timeshare plan, as defined in 11 U.S.C. 101(53(D)); or
(3) For purposes of paragraphs (c) through (f) of this section:
```

The two clocks are independent. Asked for the text in force on 2021-03-15 as it was known on
2021-02-20, the read cannot see the third version, which was published on 2021-03-01, and answers
with the second, open-ended as far as was known that day:

```text
12 CFR 1026.43 | in force 2021-02-05..current as of 2021-02-20 | known from 2021-02-05 | truncated
```

A date served by the first version says what the index cannot know, which is when that text began:

```text
12 CFR 1026.43 | in force 2017-01-01..2021-02-05 (in force on the coverage floor; earlier dates unknown) | known from 2017-01-01 | truncated
```

The versions were made at ingest by `normalizeSection` in
`src/sources/ecfr/normalize-section.ts`. A version exists only where the section's heading or text
changes. It is valid from the amendment date and known from the earliest issue date at which the
source published that text, an unchanged reissue adds nothing, and a removal is a version with no
text (a tombstone), after which the section reads `not_in_force` with every range it was in force.
The fixtures hold only three of the real versions of this section; the README's Limits say what
that does to the demo.

Search reaches the same records by another road. Each version's paragraphs are cut into chunks of
at most 350 estimated tokens (`chunkParagraphs` in `src/text/chunk.ts`) and indexed with SQLite
FTS5. `searchText` in `src/search/planner.ts` matches the query's stems with AND, widens to OR when
that finds fewer than `k`, ranks each section version by its best chunk, and, when a snapshot holds
vectors and a model is configured, fuses a dense ranking of the same chunks by reciprocal rank
(`reciprocalRankFusion` in `src/search/fusion.ts`).

## 3. How a snapshot is built, and why its id is reproducible

`npm run habitat -- demo` replays the fixtures through the same pipeline a live ingest uses and
prints, with the file paths removed:

```text
sec: 5 planned, 0 fetched, 3 from the log, 2 missing, 2 units
  missing https://data.sec.gov/submissions/CIK0000098677.json (cursor -)
  missing https://data.sec.gov/submissions/CIK0000320193-submissions-001.json (cursor -)
commit 1 added entity 2, concept 19, filing 140, slot 1391, assertion 2893, passage 0, coverage 2
snapshot 4eeb0da7ff084f7f20afc63fb65c77f067af9b09280556d77296ec4465b58aea
ecfr: 11 planned, 0 fetched, 10 from the log, 1 missing, 5 units
  missing https://www.ecfr.gov/api/versioner/v1/full/2016-12-23/title-31.xml?part=1010&section=1010.655 (cursor 2016-12-23@2016-12-30)
commit 2 added entity 2, concept 0, filing 0, slot 0, assertion 0, passage 7, coverage 4
snapshot 76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85
built snapshot 76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85
size 2015232 bytes
```

The three files reported missing are ones the fixtures do not hold. The demo leaves them out and
says so; a normal offline run fails with `E_OFFLINE_MISS` instead.

### 3.1 From bytes to a commit

`runIngest` in `src/ingest/pipeline.ts` asks the source adapter for a plan, fetches or replays each
item, parses it strictly, and asks for the plan again until it adds nothing new (a versions list
names the section texts to fetch). It then normalizes each unit, a company or a section, and
commits every draft of the run in one transaction through `writeBatch` in `src/store/commit.ts`. A
failure anywhere before the commit leaves the store as it was.

A commit inserts a record only if its id is new, gives the new rows the next sequence number, and
writes the manifest and snapshot id of the store's state at that number. Running the demo again
commits nothing and rebuilds the same file.

### 3.2 Record ids

A record's id is the SHA-256 of its canonical encoding (`encodeDraft` in `src/store/identity.ts`,
`Writer` in `src/core/encoding.ts`): a version byte, a type tag, then the identity fields in a
fixed order, each as a 4-byte big-endian length and its UTF-8 bytes. An optional field has a
presence byte; a set is sorted by its bytes. The slot behind the answer in section 1 has these
identity fields:

```json
{
  "entity": "sec:cik:0000320193",
  "concept": "us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax",
  "unit": "USD",
  "start": "2022-09-25",
  "end": "2023-09-30"
}
```

Its encoding is 123 bytes and starts `01 04 00 00 00 12`, then the 18 bytes of
`sec:cik:0000320193`. The chain of ids for that one value:

| Record    | Encoded bytes | Id                                                                 |
| --------- | ------------: | ------------------------------------------------------------------ |
| slot      |           123 | `fc06f28ca8ac22c8aeb409f46e47f4de2850ac12bd7a4defa5fc5023158987b1` |
| filing    |           137 | `c93f1dda9b137ed69fb7e5a9029f5679e2f8d280f6fe216a90a65a8223d43aac` |
| assertion |           154 | `f118a4d8b0fee7e8a16bbaeda1c23638de32fcd1da1c9b404c2efa4a4218da1e` |

An assertion's identity is the id of its slot, the value and the id of its filing, so a change to
any field of the filing or the period gives the assertion a new id. The SEC's `frame` field, which
can change while the fact does not, is left out of every identity.

### 3.3 The snapshot id

The manifest of the demo snapshot (`manifestOf` in `src/store/manifest.ts`):

```json
{
  "encodingVersion": 1,
  "normalizers": [
    ["ecfr", 1],
    ["sec", 1]
  ],
  "chunkerVersion": 1,
  "metricMapHash": "900e389c30bc62f2a3991ab88b599bd1acd6ef725514992a08d69a871937b566",
  "counts": [
    ["assertion", 2893],
    ["concept", 19],
    ["coverage", 6],
    ["entity", 4],
    ["filing", 140],
    ["passage", 7],
    ["slot", 1391]
  ],
  "recordsDigest": "709f4b5113d739551a52d3bdad5fcc4fe3f2f0fc700b4a2a65f73bc481d97fe1"
}
```

`recordsDigest` is the SHA-256 of the 4,460 record ids, as raw 32-byte values sorted bytewise and
concatenated (`digestSortedIds` in `src/core/hash.ts`). The manifest is encoded like a record, in
300 bytes, and the snapshot id is the SHA-256 of that encoding (`snapshotIdOf` in
`src/store/identity.ts`).

The id is reproducible because of what is absent from it. Sequence numbers, fetch times, the time a
source was last checked, blob hashes and the order of ingest never reach a record's identity or the
manifest. Ingesting the eCFR before the SEC gives the same id as the order above
(`test/integration/ingest/ingest.test.ts`).

Four kinds of data in a snapshot file are outside the id, for different reasons:

- **Text chunks and the two full-text indexes** are functions of the record rows and of code: the
  chunker cuts each passage's text, and SQLite's FTS5 indexes the chunks and the concept labels.
  Verification builds them again and compares (section 3.4). Only the row number each chunk has is
  free.
- **Fiscal labels** are computed at ingest, from the company files that run normalized, and are not
  a function of the record rows alone. A run reads the newest copy of each company file, which can
  lack a period that an earlier copy held and the records still hold. A batch that changes labels
  without adding a record is written at the latest commit, so two files with one id can hold
  different labels, and a file built before such a batch must be rebuilt. Verification does not
  check them.
- **Chunk vectors** depend on model weights that are not in the repository. Two files with one id
  can differ in whether they hold vectors, so the `ETag` of a search answer also covers whether
  ranking was lexical or fused.
- **Source states** hold the wall-clock time a source was last checked. Only `/v1/status` serves
  it; the MCP status tool always answers `checkedAt: null`.

The manifest carries the versions of the code that makes the chunks and the labels: a change to a
normalizer, to the chunker or to the metric map changes the id, and `serve` and `mcp` refuse a file
whose versions differ from the running code's (`codeMismatch` in `src/cli/compose.ts`,
`E_SNAPSHOT_CODE_MISMATCH`).

The claim is about the id. Two builds of one commit hold the same record rows; the bytes of the
SQLite file are not claimed to be identical.

### 3.4 The file, and checking it

`buildSnapshot` in `src/store/snapshot.ts` creates an empty database from the one schema
(`src/store/schema.sql`), copies the record rows of the commit in id order together with the labels
and chunks that commit reads, rebuilds the full-text index over exactly those chunks, switches the
journal mode to `delete`, vacuums, and renames the file to its id. The result opens read-only with
no sidecar files.

`verifySnapshot` in the same file checks the file against its own record rows, in this order:

1. The file holds exactly one snapshot row, and its manifest parses.
2. Every record row hashes to its id and is no newer than the snapshot.
3. The counts and the digest of those ids give the stored manifest, and the manifest hashes to the
   stored snapshot id.
4. The stored published date is the latest known date of the rows.
5. The `chunk` rows are exactly what `chunkParagraphs` cuts from each passage's text: the number,
   the heading, the text and the token estimate of every chunk, with none missing and none left
   over (`chunkProblem` in `src/store/derived.ts`).
6. `chunk_fts` indexes exactly the chunk rows. A fresh index with the same columns and tokenizer is
   built in the connection's temporary schema and compared with the stored one: its settings, every
   term position, the column sizes of every row and the totals (`fullTextProblem` in the same
   file). FTS5's own integrity check is not used because it is a write, which a read-only
   connection refuses.
7. `concept_fts` holds exactly the newest version of each concept, and its index is compared in
   the same way.
8. The file is named by its id.

`habitat snapshot verify` prints `ok` and the id, or exits 1 with `E_SNAPSHOT_INVALID` and a
message naming the first row or table that failed. Three things it does not check. The fiscal
labels (`label_set`, `period_label`), for the reason in section 3.3: a file whose `fiscal_year` was
edited, or whose label rows were deleted, still verifies, and a test in
`src/store/derived.test.ts` holds that limit in place. The chunk vectors and the source states. And
which row number each chunk has: renumbering `chunk` and `chunk_fts` together passes. The index
check builds both indexes again, so its time grows with the size of the index.

## 4. The data model

Seven kinds of record. A record is immutable and is identified only by the fields listed; the
working store adds the sequence number of the commit that first inserted it, which is not part of
the identity.

| Kind      | What it is                                                    | Identity fields, in encoding order                                             |
| --------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| entity    | One version of a company or an eCFR part                      | `key, kind, name, tickers, formerNames, attrs, asOf`                           |
| concept   | One version of an XBRL concept's label and description        | `key, label, description, asOf`                                                |
| filing    | One SEC filing, by accession                                  | `accession, cik, form, filed, accepted, reportDate, reportDateFrom, fy, fp`    |
| slot      | What a value is about: company, concept, unit and exact dates | `entity, concept, unit, start, end`                                            |
| assertion | One value one filing reported for one slot                    | `slot, value, filing`                                                          |
| passage   | One version of one eCFR section                               | `entity, path, heading, text, removed, validFrom, validFromIsFloor, knownFrom` |
| coverage  | What the corpus holds for an entity, and between which dates  | `scope, kind, from, to, detail, asOf`                                          |

The list is `IDENTITY_FIELDS` in `src/contracts/records.ts`, which the encoders walk, so the
documented order is the encoded order.

**The two clocks.** For a fact, valid time is the slot's `start` and `end`, and known time is the
filing's `filed` date. For a passage they are `validFrom` and `knownFrom`; the end of a passage's
validity is never stored, because it is the next version's `validFrom` under the same knowledge
bound. Entities, concepts and coverage are versioned by `asOf`, which is read from the source's
content (the newest acceptance time in a submissions file, the date an eCFR title is up to date
as of), never from the clock.

**Slots, labels and period groups.** A slot keeps the SEC's dates exactly. Fiscal labels are
computed from those dates by `labelCompany` in `src/sources/sec/labels.ts` and stored beside the
records, not in them, with one whole set of labels per company and commit (`label_set` in the
schema), so the snapshot of an earlier commit still reads the labels it had. Slots of one company,
concept and unit that carry the same label form a period group, which is the unit a read addresses.
This is what absorbs filings that tag one period with dates a day apart: Tootsie Roll's cost of
goods sold for the second quarter of 2013 was filed once as `2013-04-01..2013-06-29` and once as
`2013-03-31..2013-06-29`, and both slots are one group with one history. Labelling refuses to group
slots whose dates spread more than 7 days. A slot with no label is a group of one, addressed by its
dates.

**Coverage.** A coverage record states what the corpus holds: for a company, the dates between its
first XBRL 10-K or 10-Q and the latest report held; for an eCFR part, the dates between the
earliest entry in its version list and the date the title was up to date. Not-found answers of the
coverage family are computed from these records, not from the absence of rows.

**What a snapshot file holds besides records.** The snapshot row with its manifest; the label sets;
`chunk` and its full-text index `chunk_fts`; `concept_fts` over concept labels and descriptions;
`chunk_vec`, empty unless the snapshot was built with a model; and `source_state`. The working
store also keeps `fetch_log` and `commit_log`, which are not copied.
