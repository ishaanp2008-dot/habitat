# Habitat

Habitat is a versioned index of SEC financial facts and eCFR regulation text for AI agents: every
answer is a few lines of text that name the source, the period or dates the answer is true of and
the date it was published, read from a snapshot file whose id is a hash of the records it holds.

The facts are the numbers companies file with the US Securities and Exchange Commission (SEC), and
the regulation text is the Electronic Code of Federal Regulations (eCFR). The same answers are
served over an HTTP API and an MCP server (MCP, the Model Context Protocol, is how an agent calls
tools). A benchmark harness in the repository runs one model on the same questions with the index,
with web search and fetch, and with no tools.

## The problem

An agent that needs a filed figure or the text of a rule can search the web, but the pages it finds
are written for people. Such a page may not say which period a number covers, when it was published
or whether a later filing changed it. The page can change after it is read, so the same answer may
not be found again. Each search and each page read adds to the cost of the answer. Habitat reads the
sources ahead of time and answers with the source, the period and the publication date, from a
snapshot that can be named by its id.

## The one benchmark run so far

The run gave the model `claude-sonnet-5-5` 18 tasks, in three arms (an arm is the set of tools the
model is given), with 3 trials per task and arm. These are six of the columns that
`npm run habitat -- report --run bench/results/dev-1-claude-sonnet-5-5` prints:

| Arm     | Accuracy (95% CI)                  | Correct | Wrong | Abstained | Cost per trial |
| ------- | ---------------------------------- | ------: | ----: | --------: | -------------: |
| habitat | 100.0% (48 of 48; all tasks agree) |      48 |     0 |         0 |        $0.0070 |
| browse  | 68.8% (47.9% to 87.5%)             |      33 |    15 |         0 |        $0.0196 |
| closed  | 52.1% (29.2% to 75.0%)             |      25 |    18 |         5 |        $0.0055 |

`habitat` is the model with the index, `browse` the same model with the provider's web search and
fetch tools, and `closed` the same model with no tools. The counts are trials on the 16 answerable
tasks. The intervals in the table resample those 16 tasks, about two companies and one regulation
section, and are exploratory. The first row needs its caution beside it: the tasks are generated
from the index, and a fact task is kept only where a second reader of the source file agrees with
it, so the index is right on them by construction. That row shows that the model used the index
correctly, and the other rows show what the same model did on the same questions without it; none of
it shows that the index is correct about the world. The set is also small and narrow, and with no
tools at all the model answered 8 of the 16 answerable tasks correctly in every trial. [Benchmark
results](#benchmark-results) has the report and the main cautions;
[docs/BENCHMARK.md](docs/BENCHMARK.md) quotes the whole report and lists every threat to validity.

## An example

One real request against the demo snapshot (built by `habitat demo` from the fixtures committed in
`test/fixtures`), through the MCP endpoint of `habitat serve`:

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

## Try it

With Node 24.2 or later (the `engines` field of `package.json`), from the repository root:

```sh
npm ci
npm run habitat -- demo
npm run habitat -- serve --snapshot .data/demo/snapshots/76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85.habitat
```

Then send the request of [An example](#an-example) from another shell. The
[Quickstart](#quickstart) has more requests, the Docker image and the checks.

## What is in the repository

This is version 0.1. Everything below runs offline from this repository, except a live ingest and a
paid benchmark run.

- **An ingest** of SEC `companyfacts` and `submissions` files for a list of companies, and of the
  section versions that the eCFR's version list names for chosen parts (sections only: appendices
  are skipped, and nothing before the earliest date in that list is known). Online runs are rate
  limited, retried and logged, and keep each response in a content-addressed blob store; an offline
  run replays that log or the fixtures committed under `test/fixtures`.
- **Seven kinds of immutable record** (entity, concept, filing, slot, assertion, passage,
  coverage), each identified by the SHA-256 of its canonical encoding.
- **A snapshot**: one read-only SQLite file named by its id. `habitat snapshot verify` recomputes,
  from the file's own rows, every record id, the snapshot id, the text chunks of every passage and
  both full-text indexes, and compares them with what the file holds. It does not check the fiscal
  labels ([Limits](#limits)). `habitat serve` and `habitat mcp` run the same check before serving
  and refuse a file that fails it; `--no-verify` skips the check and serves the file as it is.
- **Answers** to four kinds of question from a snapshot, plus status:
  - _facts_: a table of companies by metrics by fiscal periods, read as of a knowledge date
    (`latest`, a calendar date, or `as_reported` for the first value filed);
  - _passages_: the text of a regulation section as in force on one date and as published by
    another;
  - _history_: every value filed for one period with how each changed the reported value, or every
    version of a section;
  - _search_: a citation is read as a passage, `AAPL revenue FY2023` as a fact, and anything else
    is ranked full-text search over regulation text and XBRL concept labels (XBRL is the tagging
    format of the financial data in SEC filings).
- **A reason** when there is no answer, which keeps "outside what is indexed" apart from "does not
  exist".
- **A token budget**: the compact text of every answer is packed under a budget the caller sets,
  and says what it left out.
- **A benchmark harness** (`habitat bench`): it generates tasks from a snapshot with gold answers
  read by separate code, runs one model in three arms under a hard spending cap, scores by script
  and reports from the run folder.
- **Documents that are tested.** The tests in `test/docs` fail when a number, a quoted answer, a
  command, a flag or a path in these documents no longer matches the code or the committed records.

## Benchmark results

One paid run has been made. Its run folder is committed as the run wrote it, in
`bench/results/dev-1-claude-sonnet-5-5`: the configuration (`run.json`), one record per trial
(`records.jsonl`), the cost of each response (`spend.jsonl`) and a transcript of every trial. It
ran `claude-sonnet-5-5` on the 18 tasks of `bench/tasks/dev.json`, 162 trials, under a spending cap
of $25.00, and its records add up to $1.7333. `test/docs/results.test.ts` renders the report from
that folder and fails unless each block quoted below matches it byte for byte and every number in
the prose is one the report or the folder gives, apart from the two that caution 5 names.

`npm run habitat -- report --run bench/results/dev-1-claude-sonnet-5-5` prints:

<!-- prettier-ignore-start -->

Model `claude-sonnet-5-5`. 18 of 18 tasks have every arm and trial recorded, and only those are counted; 3 trials per task and arm. Intervals are 95% percentile bootstrap intervals over tasks (10,000 replicates, seed `dev-1`) and are exploratory.

| Arm | Trials | Accuracy (95% CI) | Correct | Wrong | Abstained | No submission | Limit or error | Unanswerable abstained | Cost per trial | Input tokens per trial | Output tokens per trial | Time p50 / p95 |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| habitat | 54 | 100.0% (48 of 48; all tasks agree) | 48 | 0 | 0 | 0 | 0 | 6 of 6 | $0.0070 | 10,993 | 478 | 5.5 s / 7.2 s |
| browse | 54 | 68.8% (47.9% to 87.5%) | 33 | 15 | 0 | 0 | 0 | 6 of 6 | $0.0196 | 24,196 | 777 | 6.9 s / 40.8 s |
| closed | 54 | 52.1% (29.2% to 75.0%) | 25 | 18 | 5 | 0 | 0 | 6 of 6 | $0.0055 | 864 | 528 | 3.9 s / 10.8 s |

Correct, Wrong, Abstained (the arm answered not_found), No submission and Limit or error count trials on the 16 answerable tasks, 48 per arm. Unanswerable abstained counts the trials on the 2 unanswerable tasks that answered not_found, the correct outcome there. Where every task has the same score, the count replaces the interval: resampling tasks that all agree gives the same value every time, so the interval cannot be estimated from them.

Habitat minus browse accuracy: +31.3 points (95% CI +12.5 to +52.1) over 16 answerable tasks.
Habitat minus closed accuracy: +47.9 points (95% CI +25.0 to +72.9) over 16 answerable tasks.
Browse cost over Habitat cost: 2.79x (95% CI 1.41x to 5.25x) over 18 tasks.
<!-- prettier-ignore-end -->

**What the run does not show.** These cautions apply to every table in this section.

1. **It is small and narrow.** 18 tasks about two companies and one regulation section, one model,
   one day, 3 trials. The intervals are exploratory: they resample tasks as if the tasks were
   independent, which tasks about one company are not, so they are too narrow by an amount nothing
   here estimates. Most of the gap between the habitat and browse arms is in one company: on the 8
   answerable tasks about Apple alone the browse arm was right in 23 of 24 trials, on the 4 about
   Tootsie Roll alone in 4 of 12, and on the one about both in 0 of 3.
2. **The index is right on these tasks by construction.** Every task is generated from the index. A
   fact task is kept only where a second reader of the same source file agrees with the index, and
   a regulation task's gold is the index's own read
   ([docs/BENCHMARK.md](docs/BENCHMARK.md), section 6). So the run shows that the model used the
   tools correctly, and what the other arms did on the same questions. It does not show that the
   index is correct about the world, and no task asks for something that exists in the world and
   is missing from the index.
3. **Half the answerable tasks were answered without tools.** The closed arm answered 8 of the 16
   correctly in every trial; the table below marks them.
4. **Abstaining here is not calibration.** Both unanswerable tasks can be recognised from the
   question text: one asks for a fiscal year that ends after the question's own cutoff date, and
   the other names a company with no CIK (the SEC's company number), which no answerable question
   does. Every arm answered `not_found` on both in every trial.
5. **A test run came first.** A one-trial run of the same harness was made beforehand to check it
   against the API, and was stopped by hand after 28 trials and $0.3189. It is not reported as a
   result and its folder is not committed, so those two figures are the only ones in this section
   that no committed record gives.

With `--detail` the same command adds outcomes by kind and by task, citations, tool calls, tool
errors and a cost split. Four of those sections follow as printed; section 14 of
[docs/BENCHMARK.md](docs/BENCHMARK.md) quotes all of them.

<!-- prettier-ignore-start -->

### Outcomes by task

Cells are correct trials of trials on answerable tasks, and trials that answered not_found of trials on unanswerable ones. Closed all correct marks the answerable tasks the closed arm, which has no tool, answered correctly in every trial.

| Task | Kind | Counted | habitat | browse | closed | Closed all correct |
| --- | --- | --- | ---: | ---: | ---: | --- |
| lookup-01 | lookup | correct | 3 of 3 | 3 of 3 | 0 of 3 | no |
| lookup-02 | lookup | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| lookup-03 | lookup | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| lookup-04 | lookup | correct | 3 of 3 | 0 of 3 | 0 of 3 | no |
| lookup-05 | lookup | correct | 3 of 3 | 2 of 3 | 0 of 3 | no |
| lookup-06 | lookup | correct | 3 of 3 | 0 of 3 | 0 of 3 | no |
| comparison-01 | comparison | correct | 3 of 3 | 0 of 3 | 0 of 3 | no |
| comparison-02 | comparison | correct | 3 of 3 | 2 of 3 | 0 of 3 | no |
| comparison-03 | comparison | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| comparison-04 | comparison | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| point-in-time-01 | point-in-time | correct | 3 of 3 | 2 of 3 | 1 of 3 | no |
| point-in-time-02 | point-in-time | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| point-in-time-03 | point-in-time | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| regulation-01 | regulation | correct | 3 of 3 | 0 of 3 | 0 of 3 | no |
| regulation-02 | regulation | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| regulation-03 | regulation | correct | 3 of 3 | 3 of 3 | 3 of 3 | yes |
| unanswerable-future-01 | unanswerable-future | abstained | 3 of 3 | 3 of 3 | 3 of 3 | n/a |
| unanswerable-constructed-01 | unanswerable-constructed | abstained | 3 of 3 | 3 of 3 | 3 of 3 | n/a |

Answerable tasks the closed arm answered correctly in every trial: 8 of 16.

Control for answers known from memory: the answerable tasks the closed arm did not answer correctly in a majority of its trials (at most 1 of 3) are 8 of 16. Correct trials on them: habitat 24 of 24, browse 9 of 24, closed 1 of 24. This sets aside the tasks this model answered from memory in this run; it does not show that the model could not answer the others from memory.
<!-- prettier-ignore-end -->

<!-- prettier-ignore-start -->

### Tool calls

| Arm | Tool | Calls | Per trial |
| --- | --- | ---: | ---: |
| habitat | habitat_facts | 104 | 1.93 |
| habitat | habitat_history | 18 | 0.33 |
| habitat | habitat_passage | 3 | 0.06 |
| habitat | submit_answer | 54 | 1.00 |
| browse | code_execution | 95 | 1.76 |
| browse | submit_answer | 54 | 1.00 |
| browse | web_fetch | 15 | 0.28 |
| browse | web_search | 51 | 0.94 |
| closed | submit_answer | 54 | 1.00 |

Trials that called no tool other than submit_answer: habitat 0 of 54, browse 31 of 54, closed 54 of 54.

Counted from the records: every call the model made, server tools included. With the provider's dynamic filtering on, the browse arm's model can run code over search and fetch results, and each such run is a code_execution call.
<!-- prettier-ignore-end -->

<!-- prettier-ignore-start -->

### Cost

| Arm | Recorded cost | Token cost | Web searches | Web search fees | Correct answers | Cost per correct answer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| habitat | $0.3789 | $0.3789 | 0 | $0.0000 | 48 | $0.0069 |
| browse | $1.0574 | $0.5574 | 50 | $0.5000 | 33 | $0.0295 |
| closed | $0.2970 | $0.2970 | 0 | $0.0000 | 25 | $0.0114 |
| all arms | $1.7333 | $1.2333 | 50 | $0.5000 | 106 | $0.0150 |

Web searches are the searches the provider billed, from the usage of each response; their fee is $10.00 per 1,000 searches, from the price table dated 2026-12-01. The run does not record which table priced it, so the split assumes the fee has not changed since. Token cost is the recorded cost less those fees, where a trial's recorded cost is the exact cost of all its responses rounded up to a whole micro-dollar. Cost per correct answer divides the cost of all trials on answerable tasks by the correct ones among them.
<!-- prettier-ignore-end -->

<!-- prettier-ignore-start -->

### Citations

| Arm | Answers on SEC fact tasks | Cite a gold accession | Correct answers | Correct and cite a gold accession |
| --- | ---: | ---: | ---: | ---: |
| habitat | 39 | 21 | 39 | 21 |
| browse | 39 | 12 | 27 | 5 |
| closed | 34 | 2 | 19 | 2 |

An answer is a submission other than not_found. SEC fact tasks are the 13 answerable tasks whose gold evidence includes an SEC accession number; regulation tasks are not among them. A citation counts when its text contains a gold accession, with or without dashes, so a filing URL that carries one counts, and one is enough for a task with two. The index prints the accession of each value in its answers, so the habitat arm can cite one by copying it. A match shows that an answer names a filing the gold was read from, not that its value was read there; a miss does not make an answer wrong.
<!-- prettier-ignore-end -->

### What the run shows

For these 18 tasks, this model and that day:

- **With the index, the model was right in every answerable trial**, 48 of 48, and it called an
  index tool in every trial. It did not get there at once: 62 of its 104 `habitat_facts` calls were
  refused with `E_BAD_INPUT`. In 29 of its 54 trials the first call set `known` to the question's
  cutoff date with quotation marks inside the string (`"\"2026-11-06\""` in JSON), and the server
  answered
  `E_BAD_INPUT: habitat_facts: known: expected latest, as_reported or a calendar date YYYY-MM-DD`.
  The model then repeated the call with its other arguments unchanged: once or twice more with a
  quoted `known` (the same date, or `"\"latest\""`), refused the same way, and then with `known`
  left out, which the server read as `latest` and answered. Of those 29 trials, 23 ended correct
  and the other 6, on the unanswerable tasks, with `not_found`, the correct outcome there. The
  refused round trips are inside the arm's tokens, cost and time.
- **With web tools it was right in 33 of 48 and gave a wrong answer in the other 15.** It never
  answered `not_found` on an answerable task. With no tools the model was right in 25, wrong in 18
  and answered `not_found` in 5.
- **Where memory did not help, the gap is wider.** On the 8 answerable tasks the closed arm got
  right in at most 1 of 3 trials, the counts of correct trials are habitat 24 of 24, browse 9 of 24
  and closed 1 of 24. The closed arm's own results choose those tasks, so this describes the run
  and tests nothing.
- **The browse arm rarely browsed.** In 31 of its 54 trials it called no tool but `submit_answer`.
  It made 15 fetch attempts in all, and 11 of them came back with the provider's error
  `url_not_in_prior_context`. Its settings were chosen without a trial run of their own, so its
  row measures this provider's search and fetch tools at those settings, not web browsing in
  general.
- **The habitat arm cost less.** The browse arm cost 2.79 times as much per trial (interval 1.41x
  to 5.25x). $0.5000 of its $1.0574 is the fee for 50 web searches; its token cost alone is
  $0.5574 against $0.3789. The closed arm is the cheapest per trial, and per correct answer it
  costs more than the habitat arm: $0.0114 against $0.0069.

### Running it

The harness runs without a key or a network against a scripted model, which shows that the harness
works and nothing about any model, and it can price that dry run as a rough estimate:

```sh
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --dry --out .data/runs/dry
npm run habitat -- bench report --run .data/runs/dry
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --estimate
```

A paid run takes the same command with `--budget <usd>` in place of `--dry`, an
`ANTHROPIC_API_KEY`, and `--search-result-tokens <n>` when the browse arm is included. The protocol,
the limits of the gold answers and the threats to validity are in
[docs/BENCHMARK.md](docs/BENCHMARK.md).

## Design ideas

**Two clocks per fact.** Every record carries the time it is true of (valid time: a fiscal period,
the dates a section is in force) and the time the source published it (known time: a filing date,
an issue date). A read takes a knowledge date and sees only what was published by then. Without the
second clock an index overwrites a value when a later filing changes it, and a question about what
was known at the time gets today's answer. One real case from the demo snapshot is Apple's accounts
payable at the end of its fiscal 2017, which five filings reported and the last one changed:

```mermaid
flowchart LR
  V["Valid time: what the value describes<br/>Apple accounts payable at 2017-09-30"]
  subgraph K["Known time: filing dates"]
    direction LR
    F1["2017-11-03, 10-K<br/>49049000000<br/>first"]
    F2["2018-02-02 and 2018-05-02, 10-Q<br/>49049000000<br/>confirmed"]
    F3["2018-08-01, 10-Q<br/>49049000000<br/>confirmed"]
    F4["2018-11-05, 10-K<br/>44242000000<br/>changed"]
    F1 --> F2 --> F3 --> F4
  end
  V --> F1
```

A read names a knowledge date and is answered from the filings published by then:

| Read                       | What it sees                      | Answer                                                   |
| -------------------------- | --------------------------------- | -------------------------------------------------------- |
| read with known 2017-11-02 | nothing published yet             | not found: `after_coverage`                              |
| read with known 2018-06-30 | sees the filings up to 2018-05-02 | `49049000000` from the 10-K filed 2017-11-03             |
| read with known latest     | sees all five filings             | `44242000000`, 1 changed, from the 10-K filed 2018-11-05 |

The same period reads `49049000000` as known on 2018-06-30 and `44242000000` today, each with its
own filing, and the day before the first filing it reads as not yet covered, not as absent. The
identity fields are in `src/contracts/records.ts`; the reads are `readHead` in
`src/store/read-facts.ts` and `selectPassage` in `src/store/passages.ts`.

**Content-addressed records, and snapshot ids that depend only on content.** A record's id is the
SHA-256 of a canonical binary encoding of the fields an answer can show (`encodeDraft` in
`src/store/identity.ts`). A snapshot id is the SHA-256 of a manifest: the encoding, normalizer and
chunker versions, the hash of the metric map, the record counts and one digest over the sorted
record ids (`manifestOf` in `src/store/manifest.ts`). No fetch time, file hash or ingest order
enters either, so the same source bytes and code give the same id on any machine, and an answer can
be traced to the snapshot it came from. Ingesting the two sources in either order gives the same id
(`test/integration/ingest/ingest.test.ts`).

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
thing asked. The two families are never mixed (`src/contracts/errors.ts`), because an agent that
reads "not found" as "does not exist" will report an absence that is only a gap in the index.
`readCell` in `src/answer/fact-cell.ts` tests them in a fixed order.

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

### Where to look

| Open                                                | For                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `IDENTITY_FIELDS` in `src/contracts/records.ts`     | The seven record kinds and the fields that are each one's identity, both clocks among them  |
| `encodeDraft` in `src/store/identity.ts`            | An id as the hash of a canonical encoding, for a record and for a snapshot                  |
| `classifyChange` in `src/store/head.ts`             | How a later filing's value is classed against the one held, and which value a read reports  |
| `labelCompany` in `src/sources/sec/labels.ts`       | Fiscal years and quarters worked out from period dates, not copied from the source's labels |
| `readCell` in `src/answer/fact-cell.ts`             | The fixed order of tests that keeps "outside the index" apart from "does not exist"         |
| `readGold` in `src/bench/gold/reader.ts`            | The second reader of the source file that benchmark gold comes from, and what it shares     |
| `BudgetGuard` in `src/agent/cost.ts`                | The spending cap: the worst case of every request is held before the request is sent        |
| `test/docs/results.test.ts` and the files beside it | Documents tested against the code: quoted results, numbers, answers, commands and paths     |

## Measured on the demo snapshot

Every number in this section was produced by the command shown beside it, which writes the JSON
record named there; `test/docs/measured.test.ts` fails when this section and those records differ.
Run from the repository root, a command replaces its record, and the test then holds this section
to the new numbers. No model is called by any of them.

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
| build time, ms  |    124.52 |
| verify time, ms |     83.44 |

More than half of the assertions repeat a period that an earlier filing already reported, which is
why a read needs a knowledge date and why the repeats are classified. The verify time is one run of
the check that `habitat snapshot verify` makes, which builds both full-text indexes again, so it
grows with the size of the index.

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

That is the type check, the linter, the format check and the tests with coverage. Tests run
offline: network connections other than loopback fail, as does any read of the real clock, and the
suite refuses to start while `ANTHROPIC_API_KEY` holds anything but an empty value or `disabled`.

## Reference

### Command line

`npm run habitat -- <command>` runs `node src/cli/main.ts <command>`; every command takes `--help`.

| Command                     | What it does                                                              |
| --------------------------- | ------------------------------------------------------------------------- |
| `habitat demo`              | Ingest the committed fixtures offline and build their snapshot            |
| `habitat ingest`            | Fetch or replay one source (`--source sec` or `--source ecfr`) and commit |
| `habitat snapshot build`    | Write a commit of the working store to a snapshot file named by its id    |
| `habitat snapshot verify`   | Recompute a file's ids, text chunks and full-text indexes, and compare    |
| `habitat snapshot list`     | List the snapshot files of a data directory                               |
| `habitat serve`             | Serve the HTTP API and MCP at `/mcp` over one snapshot file               |
| `habitat mcp`               | Serve the MCP tools on stdin and stdout                                   |
| `habitat bench tasks`       | Generate a task set from a snapshot, deterministically by seed            |
| `habitat bench run`         | Run the benchmark: `--dry`, `--estimate`, or live with `--budget`         |
| `habitat bench report`      | Print the results of a run folder; `--detail` adds the per-task tables    |
| `habitat measure latency`   | Time a seeded mix of requests against `habitat serve`                     |
| `habitat measure footprint` | Estimated tokens of answers and tool definitions against the source files |
| `habitat measure index`     | Record counts, value changes, and the size and build time of a snapshot   |
| `habitat measure retrieval` | recall@1, recall@5 and MRR of passage search on queries from the text     |
| `habitat report`            | The same report for `--run <dir>`, or for every run under `bench/results` |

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

### Dense search (optional)

Search is lexical by default. With a local embedding model it also ranks by meaning, but only
within the hits lexical search found: it reorders them, finds nothing that lexical search missed,
and its effect on ranking has not been measured. To turn it on:

1. Install the runtime package next to the others, without adding it to `package.json`. The code
   names no version and checks only that the package exports `pipeline` and `env`; the real-model
   test below passes with 4.3.2. `npm ci` removes the package, so run this after it:

   ```sh
   npm install --no-save @huggingface/transformers@4.3.2
   ```

2. Put the files of the Hugging Face model `Xenova/bge-small-en-v1.5` (an ONNX conversion of
   `BAAI/bge-small-en-v1.5`; [NOTICE](NOTICE) has its licence) in a folder of that name under a
   directory of your choice, here `.data/models`. These four files must be there, the
   full-precision `onnx/model.onnx` among them. Nothing is downloaded at run time.

   ```text
   .data/models/Xenova/bge-small-en-v1.5/config.json
   .data/models/Xenova/bge-small-en-v1.5/tokenizer.json
   .data/models/Xenova/bge-small-en-v1.5/tokenizer_config.json
   .data/models/Xenova/bge-small-en-v1.5/onnx/model.onnx
   ```

3. Set `HABITAT_MODEL_DIR` to the directory above the `Xenova` folder, both when the snapshot is
   built and when it is served (by `habitat serve` or `habitat mcp`). The build embeds the text
   chunks and prints `embedded <n> chunks with Xenova/bge-small-en-v1.5`; the snapshot id does not
   change.

   ```sh
   HABITAT_MODEL_DIR=.data/models npm run habitat -- demo
   HABITAT_MODEL_DIR=.data/models npm run habitat -- serve --snapshot .data/demo/snapshots/76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85.habitat
   ```

4. Check it. `/v1/status` then ends with `"dense":{"available":true,"reason":null}` and
   `habitat_status` prints `dense search: available`. Otherwise they give the reason, such as
   `dense search: unavailable (no model directory is configured (HABITAT_MODEL_DIR))`. A search
   hit shows both ranks, as in `lexical 1, dense 1, both`.

`src/search/dense/local.test.ts` has one test that loads the real model, skipped unless
`HABITAT_MODEL_DIR` is set; for that test the variable names the model folder itself:

```sh
HABITAT_MODEL_DIR=.data/models/Xenova/bge-small-en-v1.5 npx vitest run src/search/dense/local.test.ts
```

## Limits

- **The corpus here is a demo.** Two companies, thirteen concepts each, and five regulation
  sections. Every measurement in this README was made on it. No larger snapshot is published with
  this repository.
- **The benchmark result is one run on 18 generated tasks.** What it does not show is listed with
  it under [Benchmark results](#benchmark-results).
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
  not a dependency and is installed separately ([Dense search](#dense-search-optional) has the
  steps; [NOTICE](NOTICE) the licences). It reorders only what lexical search found, and has no
  measurement in this repository.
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
  bounded by it; the footprint table above shows how much larger it is.

## Roadmap

1. A task set that can support a comparison between arms: more companies, questions and gold from
   a source the index does not read (the filings' own XBRL instance documents and an external
   question set), unanswerable questions that cannot be told from their wording, and browse
   settings fixed by a pilot.
2. Publish a snapshot of the company list in `corpus/companies.txt` and repeat the measurements on
   it.
3. A fourth arm that calls the sources' raw APIs, to separate having the data from indexing it.
4. Paragraph-level versions of regulation text.
5. A pool of readers, and a measurement under concurrent load.
6. An OpenAPI document generated from the tool schemas, and proofs that a record belongs to a
   snapshot.
7. Accept a `known` value sent inside its own quotation marks, or name the value received in the
   refusal. A run made after either change measures a different server from the committed run.

## Licence

The code is under the MIT licence ([LICENSE](LICENSE)). The data sources, the fixtures cut from
them, the committed benchmark run and the optional embedding model are described in
[NOTICE](NOTICE).
