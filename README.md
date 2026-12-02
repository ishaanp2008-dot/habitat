# Habitat

**Habitat is the web, reinvented for agents.** It is a platform where AI agents are deployed, talked
to and watched over. An agent built on Claude, ChatGPT or any other model is brought into Habitat
and stays the same agent, but it now works from Habitat's two brains, which hold prepared and
sourced knowledge, so that its answers cost less and are right more often.

This repository is a public, working demonstration of the knowledge layer at the center of that
platform, the core brain. It is a versioned index of SEC financial facts and eCFR regulation text
for AI agents: every answer is a few lines of text that name the source, the period or dates the
answer is true of and the date it was published, read from a snapshot file whose id is a hash of
the records it holds.

The facts are the numbers companies file with the US Securities and Exchange Commission (SEC), and
the regulation text is the Electronic Code of Federal Regulations (eCFR). The same answers are
served over an HTTP API and an MCP server (MCP, the Model Context Protocol, is how an agent calls
tools). A benchmark harness in the repository runs one model on the same questions with the index,
with web search and fetch, and with no tools.

**About this repository.** It is a clean, public demonstration written in December 2026. The
Habitat product itself is developed in a separate private repository that is not viewable by the
public: that one is older, much larger and less tidy, because it is the working codebase and
changes often. Nothing in this repository is copied from it.

## About Habitat

The web was built for people to read. An AI agent that works from it searches again for facts that
rarely change, pays to read pages written for someone else, cannot show where an answer came from,
and can repeat a mistake after a person has corrected it. Habitat is being built by two founders as
the place agents work from instead: a platform that agents live in, not a tool that an agent calls.

```mermaid
flowchart LR
  A["Agents built on Claude,<br/>ChatGPT or any other model"]
  P["Habitat platform<br/>deploy, chat, watch over"]
  CB["Core brain<br/>shared, sourced knowledge<br/>(demonstrated in this repository)"]
  KB["Company brain<br/>a company's own knowledge"]
  A --> P
  P --> CB
  P --> KB
```

### What the platform does

- **Deploy.** An agent built on any model, from any vendor, is brought into Habitat. It keeps its
  model, its instructions and its tools. MCP and HTTP are only the cable that carries its
  questions.
- **Chat.** People talk to the agent and instruct it inside the platform.
- **Watch over.** Every task is recorded with what the agent was asked, the brief it read, the
  sources behind it, the model, the cost, the time and whether it was right. A "mark wrong" button
  stores the correction.
- **The brains.** Two stores of knowledge feed every task, described next.

### How the brains work

Before each task the agent gets one short brief, not a page of search results. The brief splits the
task into the questions it contains and answers each from stored facts, with no model call on the
serving path. It comes with a coverage note: which questions were answered, which were not, and
what was left out for space. A question with no stored answer is reported as nothing on file, so
the agent knows to research it and does not guess.

- **The core brain** holds shared knowledge about the outside world: public rules and filed facts.
  Each fact carries a word-for-word quote, its source and the date it took effect. When an agent
  researches a question the core brain could not answer, and its sourced answer passes a check
  against the official source, the answer is filed as a provisional fact for a person to review.
  A gap is closed once, for every agent.
- **The company brain** holds one company's own knowledge, taken from its documents and from the
  work its agents finish. Each fact keeps the quote and the document it came from. New facts start
  as provisional, high-stakes facts wait for a person's sign-off, facts that contradict each other
  are flagged, and a correction made with "mark wrong" is served first on the very next task. It
  is private to the company, it holds back passages that read as law or carry personal data, and
  it can be wiped.

### Where it starts: insurance

The first core-brain pack is insurance claims rules, and the first customers Habitat is built for
are the companies that build AI agents for claims work. Claims work is where the idea matters most.
The rule that applies depends on the state and the date, an insurer stays responsible for what its
AI does, and a missed deadline or a missing notice is what regulators penalize. There, an agent
that quotes the rule, cites it and says when nothing is on file is worth paying for.

### Where it goes

The platform is open to anyone who runs an agent: deploying, chatting, watching over and the
company brain work on any company's own documents and need no industry pack. Each further
core-brain pack opens another field where a wrong answer is costly, such as health-insurance rules
or finance. As model calls get cheaper, the value moves to what an agent knows and to proof of what
it did, and that is what Habitat sells.

### Where it stands, and how this repository relates

Habitat is in development and has not launched. Its insurance rules are test data that no lawyer
has reviewed yet, so none of them appear here. The product is developed in a separate private
repository that the public cannot view. That repository is older and much larger than this one,
with several hundred commits, and it is a working codebase that changes often, not one tidied for
readers.

This repository demonstrates the core brain on two public sources where the facts can be shown:
every answer carries its source and its dates, a question the index cannot answer gets a stated
reason and not a guess, and the result is measured against web browsing. It was written in
December 2026 as a standalone public demonstration. It is not the platform: deploying agents, the
chat, the watch-over views and the company brain are part of the product. All of the code in this
repository was written for it: it follows the same ideas as the product, and none of it is copied
from the private repository.

## The result at a glance

![Stacked bars of the outcomes of the 48 answerable trials of each arm: 48 correct with the index; 33 correct and 15 wrong with web search and fetch; 25 correct, 18 wrong and 5 abstained with no tools.](docs/img/benchmark.svg)

One paid run has been made. It gave the model `claude-sonnet-5-5` 18 tasks in three arms, with 3
trials per task and arm: `habitat` is the model with the index, `browse` the same model with the
provider's web search and fetch tools, and `closed` the same model with no tools. The table below
holds six of the columns that
`npm run habitat -- report --run bench/results/dev-1-claude-sonnet-5-5` prints from the committed
run folder, counted over the trials on the 16 answerable tasks, and the same command with
`--chart docs/img/benchmark.svg` draws the chart above.

| Arm     | Accuracy (95% CI)                  | Correct | Wrong | Abstained | Cost per trial |
| ------- | ---------------------------------- | ------: | ----: | --------: | -------------: |
| habitat | 100.0% (48 of 48; all tasks agree) |      48 |     0 |         0 |        $0.0070 |
| browse  | 68.8% (47.9% to 87.5%)             |      33 |    15 |         0 |        $0.0196 |
| closed  | 52.1% (29.2% to 75.0%)             |      25 |    18 |         5 |        $0.0055 |

**The first row needs its caution beside it.** The tasks are generated from the index, so the index
is right on them by construction: that row shows that the model used the index correctly in every
trial, and the other rows show what the same model did on the same questions with web search and
with no tools. The set is small: 18 tasks about two companies and one regulation section, one model,
and intervals that are exploratory. With no tools the model answered 8 of the 16 answerable tasks
correctly in every trial. [Benchmark results](#benchmark-results) has the full report and its
cautions.

## The problem

An agent that needs a filed figure or the text of a rule can search the web, but the pages it finds
are written for people. Such a page may not say which period a number covers, when it was published
or whether a later filing changed it. The page can change after it is read, so the same answer may
not be found again. Each search and each page read adds to the cost of the answer. Habitat reads the
sources ahead of time and answers with the source, the period and the publication date, from a
snapshot that can be named by its id.

## Try it

With Node 24.2 or later (the `engines` field of `package.json`), from the repository root:

```sh
npm ci
npm run habitat -- demo
npm run habitat -- serve --snapshot .data/demo/snapshots/76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85.habitat
```

`habitat demo` builds the demo snapshot offline from the fixtures committed in `test/fixtures`.
Then, from another shell, one real request through the MCP endpoint:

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

`npm run check` runs the type check, the linter, the format check and the tests, which run offline
with the real clock blocked. [docs/REFERENCE.md](docs/REFERENCE.md) has every command, route and
tool, the Docker image and the optional dense search.

## Engineering highlights

Nine ideas the code is built on, each with the code that implements it and a test that holds it.
[DESIGN.md](DESIGN.md) records what was rejected and what each decision costs.

**Content-addressed records, and snapshot ids that do not depend on ingest order.** A record's id is
the SHA-256 of a canonical binary encoding of its fields ([`encodeDraft`](src/store/identity.ts),
over [`Writer`](src/core/encoding.ts)), and a snapshot id is the SHA-256 of a manifest that holds
one digest over the sorted record ids ([`manifestOf`](src/store/manifest.ts)). No fetch time, file
hash or ingest order enters either, so the same source bytes and code give the same id on any
machine. Property tests state the laws: two different records of one kind never share an encoding
([`encoding.test.ts`](src/core/encoding.test.ts)), and one set of records gives one snapshot id
whatever the batch split and order ([`record-laws.test.ts`](src/store/record-laws.test.ts)).

**Two clocks per fact, and reads as of a knowledge date.** Every record carries the time it is true
of (a fiscal period, the dates a section is in force) and the time the source published it (a filing
date, an issue date), and a read sees only what was published by its knowledge date
([`readHead`](src/store/read-facts.ts), [`selectPassage`](src/store/passages.ts)). Without the
second clock a later filing overwrites a value, and a question about what was known at the time gets
today's answer. A property test holds the rule that a read is unchanged by anything filed after its
knowledge date ([`laws.test.ts`](src/store/laws.test.ts)). One real case from the demo snapshot is
Apple's accounts payable at the end of its fiscal 2017, which five filings reported and the last one
changed:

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

| Read                       | What it sees                      | Answer                                                   |
| -------------------------- | --------------------------------- | -------------------------------------------------------- |
| read with known 2017-11-02 | nothing published yet             | not found: `after_coverage`                              |
| read with known 2018-06-30 | sees the filings up to 2018-05-02 | `49049000000` from the 10-K filed 2017-11-03             |
| read with known latest     | sees all five filings             | `44242000000`, 1 changed, from the 10-K filed 2018-11-05 |

**Exact decimals, with no floating point.** A filed value never passes through a double:
[`parseJsonExact`](src/core/json-exact.ts) keeps every JSON number as the token the source wrote,
and a [`Decimal`](src/core/decimal.ts) is a canonical string, one spelling per value, with
arithmetic on `BigInt`. Property tests check that arithmetic against `BigInt`
([`decimal.test.ts`](src/core/decimal.test.ts)), and
[`json-exact.test.ts`](src/core/json-exact.test.ts) keeps a 17-digit integer that a double would
round.

**Fiscal periods come from period dates, not from the filing's labels.** A companyfacts row carries
`fy` and `fp`, but they describe the filing the row was read from, not the period it covers: Apple's
revenue for the year ended 2022-09-24 appears three times in the fixture, under the `fy` values
2022, 2023 and 2024. Habitat works out the fiscal year and class of every period from its dates and
the company's own fiscal calendar ([`labelCompany`](src/sources/sec/labels.ts)); the filed labels
number the fiscal years once, by majority over the company's 10-Ks, and after that only check the
result. [`labels-rules.test.ts`](src/sources/sec/labels-rules.test.ts) holds each rule, among them
that a filed `fy` which disagrees is ignored and reported.

**Later filings are classified, not counted.** When a later filing reports a period again, its value
is classed against the one held as confirmed, rounding, rescaled or changed
([`classifyChange`](src/store/head.ts)); a count of differing values would call all three
restatements. Apple's diluted earnings per share for fiscal 2013 went from `39.75` to `5.68` after a
stock split, the same fact on another scale, and a balance filed as `2062000000` and later quoted as
`2100000000` is a rounding. Of the repeated assertions in the demo snapshot whose value differs from
the one held, 20 are roundings, 21 are rescales and 40 are changes.
[`laws.test.ts`](src/store/laws.test.ts) checks the classes against a reference that shares no code
with the classifier.

**Snapshot verification recomputes what the file claims.** [`verifySnapshot`](src/store/snapshot.ts)
hashes every record row again, rebuilds the snapshot id from those rows, cuts every passage into
chunks again and builds both full-text indexes anew to compare them with the ones in the file, term
by term ([`fullTextProblem`](src/store/derived.ts)). `habitat serve` and `habitat mcp` run it before
they serve, unless given `--no-verify`, and refuse a file that fails.
[`derived.test.ts`](src/store/derived.test.ts) changes one thing at a time in a built file and
expects the refusal that names it. The check stops at the fiscal labels ([Limits](#limits)).

**One answer service behind HTTP and MCP, with byte-identical bodies.**
[`AnswerService`](src/contracts/service.ts) is the only way to an answer. Both transports validate
with one zod schema per tool ([`TOOLS`](src/contracts/tools.ts)) and write the answer with one
canonical serializer ([`serializeEnvelope`](src/answer/serialize.ts)), so the MCP structured result
and the HTTP body are the same bytes. [`http.test.ts`](test/integration/e2e/http.test.ts) and
[`mcp.test.ts`](test/integration/e2e/mcp.test.ts) compare each transport with the service, and
[`smoke.mjs`](docker/smoke.mjs) compares the two on a running server.

**A spending guard that reserves the worst case of each request before sending it.** No benchmark
request is sent unless its worst case fits under the run's cap: [`BudgetGuard`](src/agent/cost.ts)
holds an upper bound on a request's cost before it is sent, and replaces the hold with the real cost
when the response arrives. Costs are integers, priced in picodollars. Property tests check that the
bound is never below what a response within the limits costs, and that spent plus reserved stays
within the cap over any sequence of requests ([`cost.test.ts`](src/agent/cost.test.ts)).

**Documents that are tests.** The tests in [`test/docs`](test/docs) render the benchmark report from
the committed run folder, rebuild the demo snapshot and ask it each quoted question again, and check
every command, flag, path and link in these documents against the code. A quoted block that differs
by one byte, a number that no record gives or a path that does not exist fails the suite.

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

A source adapter parses each response strictly and normalizes it into record drafts, and the ingest
loop ([`runIngest`](src/ingest/pipeline.ts)) commits a run in one transaction to an append-only
working store. `habitat snapshot build` copies one commit into a self-contained read-only file, and
`habitat serve` and `habitat mcp` build the one answer service over such a file
([`openServed`](src/cli/compose.ts)). The benchmark's index arm is an MCP client of a real
`habitat mcp` process, so it measures the surface any other agent would use. Lint rules in
[`eslint.config.js`](eslint.config.js) keep the real clock and the random source out of every file
but the entry points. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) follows one question through the
code with the real intermediate values.

## Benchmark results

One paid run has been made, and its run folder is committed as the run wrote it, in
`bench/results/dev-1-claude-sonnet-5-5`. It ran `claude-sonnet-5-5` on the 18 tasks of
`bench/tasks/dev.json`, 162 trials, under a spending cap of $25.00, and its records add up to
$1.7333. `test/docs/results.test.ts` fails unless the block quoted below is the report of that
folder byte for byte and every number in the prose is one the folder gives, apart from the two that
caution 5 names.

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

**What the run does not show.** These cautions apply to every table of the report.

1. **It is small and narrow.** 18 tasks about two companies and one regulation section, one model,
   one day, 3 trials. The intervals are exploratory: they resample tasks as if the tasks were
   independent, which tasks about one company are not, so they are too narrow by an amount nothing
   here estimates. Most of the gap between the habitat and browse arms is in one company: on the 8
   answerable tasks about Apple alone the browse arm was right in 23 of 24 trials, on the 4 about
   Tootsie Roll alone in 4 of 12, and on the one about both in 0 of 3.
2. **The index is right on these tasks by construction.** Every task is generated from the index. A
   fact task is kept only where a second reader of the same source file agrees with the index, and a
   regulation task's gold is the index's own read. So the run shows that the model used the tools
   correctly, and what the other arms did on the same questions. It does not show that the index is
   correct about the world, and no task asks for something that exists in the world and is missing
   from the index.
3. **Half the answerable tasks were answered without tools.** The closed arm answered 8 of the 16
   correctly in every trial.
4. **Abstaining here is not calibration.** Both unanswerable tasks can be recognized from the
   question text: one asks for a fiscal year that ends after the question's own cutoff date, and the
   other names a company with no CIK (the SEC's company number). Every arm answered `not_found` on
   both in every trial.
5. **A test run came first.** A one-trial run of the same harness was made beforehand to check it
   against the API, and was stopped by hand after 28 trials and $0.3189. It is not reported as a
   result and its folder is not committed, so those two figures are the only ones in this section
   that no committed record gives.

### What the run shows

For these 18 tasks, this model and that day:

- **With the index, the model was right in every answerable trial**, 48 of 48. It did not get there
  at once: 62 of its 104 `habitat_facts` calls were refused with `E_BAD_INPUT`. In 29 of its 54
  trials the first call set `known` to the question's cutoff date with quotation marks inside the
  string (`"\"2026-11-06\""` in JSON), and the server answered
  `E_BAD_INPUT: habitat_facts: known: expected latest, as_reported or a calendar date YYYY-MM-DD`.
  The model then repeated the call once or twice more with a quoted `known` (the same date, or
  `"\"latest\""`), refused the same way, and then with `known` left out, which the server read as
  `latest` and answered. Of those 29 trials, 23 ended correct and the other 6, on the unanswerable
  tasks, with `not_found`, the correct outcome there. The refused round trips are inside the arm's
  tokens, cost and time.
- **With web tools it was right in 33 of 48 and gave a wrong answer in the other 15.** It never
  answered `not_found` on an answerable task. With no tools the model was right in 25, wrong in 18
  and answered `not_found` in 5.
- **Where memory did not help, the gap is wider.** On the 8 answerable tasks the closed arm got
  right in at most 1 of 3 trials, the counts of correct trials are habitat 24 of 24, browse 9 of 24
  and closed 1 of 24. The closed arm's own results choose those tasks, so this describes the run and
  tests nothing.
- **The browse arm rarely browsed.** In 31 of its 54 trials it called no tool but `submit_answer`.
  It made 15 fetch attempts in all, and 11 of them came back with the provider's error
  `url_not_in_prior_context`. Its settings were chosen without a trial run of their own, so its row
  measures this provider's search and fetch tools at those settings, not web browsing in general.
- **The habitat arm cost less.** The browse arm cost 2.79 times as much per trial (interval 1.41x to
  5.25x). $0.5000 of its $1.0574 is the fee for 50 web searches; its token cost alone is $0.5574
  against $0.3789. The closed arm is the cheapest per trial, and per correct answer it costs more
  than the habitat arm: $0.0114 against $0.0069.

With `--detail` the same command adds outcomes by kind and by task, citations, tool calls, tool
errors and a cost split. Section 14 of [docs/BENCHMARK.md](docs/BENCHMARK.md) quotes that whole
report, beside the protocol and every threat to validity.

## Measured on the demo snapshot

Each figure below is read from a JSON record that a `habitat measure` command wrote under
`bench/results`, and `test/docs/measured.test.ts` fails when a figure and its record differ. No
model is called by any of them. Measured on AMD Ryzen 7 5800X 8-Core Processor (16 logical cores),
Node v26.13.1, win32 10.0.26300 x64; snapshot 76a5b1a36e68.

| Measure                                          |                               Value | Record           |
| ------------------------------------------------ | ----------------------------------: | ---------------- |
| Filed values in the snapshot (assertions)        |                               2,893 | `index.json`     |
| Periods they describe (period groups)            |                               1,388 | `index.json`     |
| Regulation section versions (passages)           |                                   7 | `index.json`     |
| Snapshot file size                               |                     2,015,232 bytes | `index.json`     |
| Snapshot build time                              |                           124.52 ms | `index.json`     |
| Snapshot verify time                             |                            83.44 ms | `index.json`     |
| Warm request latency, p50 and p95                |                 3.10 ms and 9.41 ms | `latency.json`   |
| Warm requests per second, one client             |                                 316 | `latency.json`   |
| Compact answer to one fact question, median      |                 84 estimated tokens | `footprint.json` |
| Tool definitions, loaded once per session        |              1,472 estimated tokens | `footprint.json` |
| Source file of one company, cut for the fixtures | 83,995 and 118,118 estimated tokens | `footprint.json` |

The snapshot is a test corpus cut from the SEC files of two companies and from five regulation
sections, so these figures say nothing about an index of real size. Latency is one request at a time
on an idle server; nothing here measures concurrent load. Token counts are estimates from a pinned
rule, and the source files are the cut fixtures, much smaller than the live files.
[docs/MEASUREMENTS.md](docs/MEASUREMENTS.md) has the full tables and the command behind each.

## Limits

The limits that matter most when deciding how far to trust the project;
[docs/LIMITS.md](docs/LIMITS.md) has the full list.

- **The corpus here is a demo.** Two companies, thirteen concepts each, and five regulation
  sections. Every measurement in this README was made on it. No larger snapshot is published with
  this repository.
- **The benchmark result is one run on 18 generated tasks.** What it does not show is listed with it
  under [Benchmark results](#benchmark-results).
- **The benchmark's gold is only partly independent.** Gold for fact tasks is read from the raw
  companyfacts file by separate code, but that code is told which concept, unit and period end the
  index chose and reads the same source file. It cannot catch a wrong fiscal label, a wrong concept
  choice or an error in the source.
- **Live ingest is tested, not demonstrated.** The online path runs in tests against a fake
  transport, and the fixtures are cut from files the two APIs served. The repository holds no
  snapshot of a live run.
- **companyfacts is not the filing.** It holds numeric facts tagged with standard taxonomy concepts:
  no text, no segment, product or geographic figure, no company-specific tags, and nothing before a
  company's first XBRL filing. A filer's tagging error is served as filed.
- **Verification stops at the fiscal labels.** `habitat snapshot verify` recomputes the records, the
  text chunks and both full-text indexes, and not the table that says which period is `FY2023`. The
  records in a file do not determine that table, so a file whose labels were edited verifies.
- **The demo's copy of 12 CFR 1026.43 is incomplete.** The fixtures hold three of its versions and
  leave out the other amendments, so in the demo a read of that section at the latest date returns
  the 2021-03-01 text as current, which it is not. A live ingest plans a fetch for every amendment
  date and refuses a section with a gap (`E_ECFR_INCOMPLETE_CHAIN`).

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

## License

The code is under the MIT license ([LICENSE](LICENSE)). The data sources, the fixtures cut from
them, the committed benchmark run and the optional embedding model are described in
[NOTICE](NOTICE).
