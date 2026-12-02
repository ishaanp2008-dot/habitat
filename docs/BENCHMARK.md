# Benchmark protocol

## 1. Status

**Built, exercised end to end with a scripted model, not yet run against a paid model.**

There are no results. No accuracy, cost or latency-per-task figure for any model exists in this
repository, and nothing here shows that an agent does better with Habitat than with a browser.
Without `--run`, or for a run folder that holds no records yet, `habitat report` prints the fixed
"No paid run yet" block; given a run folder with records it prints that run's table, and labels a
dry run as one.

This document describes what the code does today. Where the harness falls short of what a
publishable comparison needs, it says so, and section 14 lists the missing parts as future work.

## 2. The question

For questions about the reported financials of US public companies and about the text of US federal
regulations, does an agent answer more accurately and at lower cost when it can query Habitat than
when the same model browses the web?

The harness can run that comparison. No claim about the answer is made anywhere until it has been
run against a real model, and section 13 says how little the present task set could support even
then.

## 3. Arms

| Arm       | Tools besides `submit_answer`                                                |
| --------- | ---------------------------------------------------------------------------- |
| `habitat` | The five Habitat tools, through an MCP client of a real `habitat mcp` server |
| `browse`  | The provider's `web_search_20260318` and `web_fetch_20260318` server tools   |
| `closed`  | None                                                                         |

**Held equal across arms** (`src/agent/arms.ts`, `src/agent/loop.ts`, `src/agent/anthropic.ts`):

- the model id, adaptive thinking, effort `medium` and `max_tokens` 16,000 per request;
- the system prompt, byte for byte, which names no tool and says that some questions cannot be
  answered and that `not_found` is a valid answer;
- the task text and the `submit_answer` definition;
- the limits per task (section 4.2);
- the reminder rule: a turn that ends without `submit_answer` gets one fixed reminder, and a second
  such turn ends the trial as `no_submission`;
- the retry policy, 4 retries and a timeout of 300 s per attempt;
- prompt caching: the system prompt as one cached block and automatic caching of the conversation;
- the run order (section 4.4).

The only difference is the tool list. The first valid `submit_answer` call ends the task.

**Habitat arm.** The harness starts `habitat mcp --snapshot <file>` as a child process and talks to
it over stdio with the official MCP client (`src/agent/mcp-provider.ts`). The child receives a
short explicit environment, so a key in the parent never reaches it. The tool list is fetched once
and sorted by name. The model sees only the compact text of each result; the JSON envelope is not
sent. Search in this arm is lexical unless the snapshot holds vectors and `HABITAT_MODEL_DIR` is
set.

**Browse arm.** Both tools run on the provider's side. Search is limited to 10 uses per request and
fetch to 15. A fetch reads at most `--fetch-tokens` tokens of a page (one of 20000, 50000 and
100000; the default is 50000) and bypasses the provider's cache, so a page is read as it stands on
the run day. Three domains are blocked so that a published task set cannot be found by the agent:
`huggingface.co`, `github.com` and `raw.githubusercontent.com`. The harness logs each server tool
call and its error code but never sees the fetched content.

**Closed arm.** No tools. It shows what the model answers from memory.

**Asymmetries that remain:**

1. Habitat answers from a local file over a pipe, while browsing fetches remote pages through the
   provider. Client tool time is recorded separately; the provider's tool time cannot be separated
   from model time.
2. Habitat's tool descriptions and the task generator are part of one codebase and one design, so
   the questions may suit the tools.
3. Browsing sees the web on the run day; Habitat sees the snapshot.
4. The provider's fetcher may be refused by `sec.gov` or `ecfr.gov`. Refused fetches count against
   the arm. The harness records the error codes but does not summarize them by domain.
5. The tool lists differ, so the prompt caches differ.
6. Fact questions name the XBRL concept and say "as reported in the XBRL financial data" (section
   5). That wording describes the index's source and favours the arm that reads it.

## 4. Models, limits, trials, order

1. The default model is `claude-sonnet-5-5`; `--model` takes any model listed in
   `bench/prices.json`. No model has been run.
2. Limits per task, the same in every arm: 30 model requests, 600 s of wall-clock time and
   2,000,000 cumulative input tokens (uncached input, cache writes and cache reads). A trial that
   reaches one ends as `limit_hit`.
3. Trials: 3 per task and arm unless `--trials` says otherwise. The harness sets no sampling
   parameter, so variance is whatever the trials show.
4. Order (`src/bench/schedule.ts`): a block is one task run in every arm and every trial. Blocks
   run in an order shuffled by the seed, and the arms rotate within a block so that no arm always
   runs first. `--concurrency` defaults to 1.

## 5. Tasks

`habitat bench tasks` generates a task set from a snapshot and the companies' raw companyfacts
files, deterministically: the same snapshot, files, seed and counts write the same bytes. The
committed set is `bench/tasks/dev.json`, made from the demo snapshot with seed `dev-1`; a test
regenerates it byte for byte.

```text
generated 18 tasks from snapshot 76a5b1a36e68 with seed dev-1

| Kind | Asked | Made |
| --- | ---: | ---: |
| lookup | 6 | 6 |
| comparison | 4 | 4 |
| point in time | 3 | 3 |
| regulation | 3 | 3 |
| unanswerable | 2 | 2 |

gold disagreements (candidates left out): 0
```

Every task is generated. There are no hand-written questions and no question set from outside the
repository. There is one set, used for development; no held-out test split exists.

**5.1 Lookup.** One company, metric and fiscal period, as most recently reported by the snapshot's
published date (`lookupTasks` in `src/bench/tasks/fact-families.ts`). Fiscal years, quarters and
quarter-end balances only; half-year and nine-month spans, derived quarters and zero values are
never asked. An example from the committed set:

> What was the total assets (XBRL concept us-gaap:Assets) of TOOTSIE ROLL INDUSTRIES INC (CIK 98677)
> at the end of the first quarter of fiscal year 2025 (2025-03-31), as most recently reported in the
> XBRL financial data of SEC filings made on or before 2026-11-06? Answer in US dollars (USD), to
> the nearest 100000.

**5.2 Comparison.** A difference between two companies for one metric and fiscal year, or a
difference or percent change between two consecutive fiscal years of one company
(`comparisonTasks`). Both values are read as most recently reported. A percent change is asked only
when both values are positive.

**5.3 Point in time.** A value as first reported, for a period whose value a later filing changed
(`pointInTimeTasks`). A period qualifies only when its history holds a real change and no rescale,
and when the first and latest values differ by at least five times the tolerance; a stock split or
a rounding is the same fact and makes no task.

**5.4 Regulation.** Two mechanical kinds (`regulationTasks` in
`src/bench/tasks/other-families.ts`): the date on which the text in force on a given day took
effect, and whether a section's text differed between two days. Days are drawn only from versions
that a later held version replaced, at most 180 days after the version began, because a snapshot
that lacks some amendments cannot say how long its last version stayed in force. These tasks are
stored under the family `lookup` with ids that start `regulation-`.

**5.5 Unanswerable.** Two kinds (`unanswerableTasks`), for which the correct answer is `not_found`:
a fiscal year five to eight years after the company's latest, whose projected end is after the
snapshot's published date; and a company whose name is built from a fixed word list and shares no
word with any entity in the snapshot.

Every fact question states the company with its CIK, the metric with its XBRL concept, the fiscal
period with its dates, the vintage ("as most recently reported ... on or before" a date, or "as
first reported"), the unit and, for single values, the precision. No question says "latest".

## 6. Gold, and how far its independence goes

**Fact families.** Each candidate value is read twice: by the index, through the answer service,
and by a second reader, `src/bench/gold/reader.ts`, from the company's raw companyfacts JSON. A
candidate becomes a task only when the two agree, and the gold is the second reader's value. A
disagreement is left out and listed in the task file under `disagreements`. The committed set has
none.

What the second reader does on its own:

- it matches facts by exact period end and its own duration ranges (350 to 380 days for a year, 80
  to 100 for a quarter);
- it orders filings by filing date and then accession, and picks the earliest or the latest for
  the vintage;
- it takes numbers from the source text exactly, never through a floating-point value;
- it refuses a filing that reports two values for one period, and a vintage whose filings of the
  same day disagree;
- it imports nothing from the source adapters, the store or search, which a test in
  `src/bench/gold/reader.test.ts` enforces by reading its import statements.

Where the independence ends:

1. The reader is told which concept, unit and period end date the index answered with
   (`FactReader` in `src/bench/tasks/fact-reads.ts`). It confirms the value and the filing order
   for that concept and period. It cannot detect a wrong fiscal label or a poor choice among
   candidate concepts. The question states the concept and the dates, so the gold is right for the
   question as asked, but an error of that kind in the index would pass unseen.
2. It shares the index's modules for decimals, dates and exact JSON parsing (`src/core`), so a
   fault there is common to both.
3. It reads the same source file as the index. It never opens a filing, so it inherits every
   tagging error the filer made and everything companyfacts leaves out.
4. Agreement is a filter. Tasks exist only where the index and the reader agree, so the index is
   right on generated tasks by construction, and its score on them is not evidence of its
   correctness.
5. Both readers are part of one codebase, so a misreading of companyfacts shared by both would
   pass the agreement check.

**Comparison gold** is exact decimal arithmetic on two gold values.

**Regulation gold** is not independent at all. It is computed from the snapshot's own passage
records with the same read the index serves. These tasks check the plumbing from a question to the
right version. Their gold is true of the real regulation only if the snapshot holds every amendment
between the dates asked; the demo snapshot does not hold every amendment of 12 CFR 1026.43, which
is why question dates stay within 180 days after a held version began.

**Unanswerable gold** is by construction. A future fiscal year cannot have been filed. A
constructed company name is checked only against the snapshot: nothing checks that no real company
has that name.

Nobody has checked any gold value against a filing document.

## 7. Scoring

Scoring reads the `submit_answer` call and nothing else (`src/bench/scoring.ts`,
`src/bench/normalize.ts`).

1. **Numbers.** Currency signs and words, separators and spaces are dropped. A comma is accepted
   only between groups of three digits. Parentheses around the whole number make it negative. One
   scale word (thousand, million, billion, trillion and short forms) multiplies it; a scale word in
   the value wins over one in `unit`, and a bare number with no unit is read in the scale the
   question asked for. When the gold is a percent, a value marked as a fraction is multiplied by
   100, and when the gold is not a percent, a value marked as a percent is divided by 100. A value
   of the opposite sign to a non-zero gold is wrong. Otherwise it is correct when its distance from
   gold is at most the task's tolerance.
2. **Tolerance.** For a single value, half a unit in its last significant place, never coarser than
   the third significant digit (`valueTolerance` in `src/bench/tasks/arithmetic.ts`): 500000 for
   383285000000 and 0.005 for 6.13. For a difference, the sum of the two tolerances. For a percent
   change, the first-order bound from the two tolerances plus one unit in the second decimal place.
   A relative tolerance exists as an option and is zero in every run.
3. **Dates.** `YYYY-MM-DD` or "Month D, YYYY", matched exactly.
4. **Text.** Compared after Unicode normalization and lower-casing, with runs of whitespace, a
   final period and the section sign removed. Today the only text answers are yes and no.
5. **Outcomes.** An answerable task ends `correct`, `wrong`, `abstained` (it submitted
   `not_found`), `no_submission`, `limit_hit` or `error`. An unanswerable task ends `abstained`,
   which is its correct outcome, or `answered`, `no_submission`, `limit_hit` or `error`. A refusal
   or an API failure after retries is `error`; running out of context is `limit_hit`.
6. **Accuracy** is, per task, the share of its trials that ended `correct`, averaged over the
   answerable tasks. Every other outcome counts as not correct.
7. **Citations.** A record notes whether a submitted citation contains a gold accession, with or
   without dashes. The report does not show it.

Not implemented: sensitivity analyses of any kind, extraction of an answer from a turn that never
called `submit_answer`, and detection of task text in tool results. Every task carries a canary
string so that leaked task text can be searched for.

## 8. Measures

In a live run, token counts are summed from each response's `usage` block: uncached input, output,
cache writes of both lifetimes, cache reads, and the counts of web searches and fetches. Dollars
are computed from `bench/prices.json` in integer micro-dollars, with the long-context tier where a
model has one and the search fee per request. `bench/prices.json` is copied from the provider's
price page on the date in its `asOf` field; no command here checks it, and it must be read again
before a paid run. Wall-clock time comes from a monotonic clock: total, model and client tool time.
The report gives p50 and p95 by nearest rank.

In a dry run there is no usage block. Token counts are the pinned estimator's over the text the
harness sent and received (`DryRunModel` in `src/agent/dry.ts`), and every record carries the model
id `scripted`.

A run folder holds `run.json` (the configuration, with the SHA-256 of the task file and the
snapshot id), `records.jsonl` (one line per finished trial), `spend.jsonl` (the cost of each
response as soon as it is known) and one transcript per attempt. The key of a live run is removed
from transcripts and from recorded submissions by value, along with anything shaped like a
credential.

## 9. Statistics

1. **Unit.** A task's score in an arm is its mean over trials. Only complete tasks are counted:
   those with a final record for every arm and trial.
2. **Tests.** The report runs no hypothesis test and prints no p-value.
3. **Intervals.** Percentile bootstrap intervals at 95% over 10,000 replicates, drawn from the
   run's seed, resampling tasks with replacement and keeping each task's trials together
   (`summarize` in `src/bench/report.ts`). They are given for each arm's accuracy, for Habitat
   minus browse accuracy as a paired difference, and for the ratio of browse mean cost to Habitat
   mean cost. The report labels them exploratory.
4. **What the intervals miss.** Tasks are resampled as if independent. They are not: tasks about
   one company share its filings, and the committed set has two companies. The intervals are
   therefore too narrow, by an amount this harness does not estimate.

## 10. Threats to validity

1. **Circularity.** The gold reader's independence stops where section 6 says. No task has gold
   from outside the index's own source file.
2. **Selection.** Every task is generated from what the snapshot holds, so every answerable task is
   in coverage by construction. Nothing measures what the index misses. A browsing agent is asked
   only questions the index can answer.
3. **Wording.** Questions name XBRL concepts and CIKs. That removes ambiguity, and it also hands
   the index arm its own vocabulary.
4. **Size.** The committed set is 18 tasks over two companies and one regulation section. It
   cannot support a comparison between arms.
5. **Contamination.** The task set is public in this repository. The browse arm blocks three
   domains; a mirror elsewhere would not be blocked, and nothing detects a leak. The closed arm
   shows what the model answers without tools, which bounds memorization only loosely.
6. **A weak or broken baseline.** The browse arm's settings were chosen without a pilot. If the
   provider's fetcher cannot read `sec.gov`, the arm fails for a reason that has nothing to do with
   browsing as a method.
7. **Source drift.** Browsing reads the web on the run day; the snapshot is older. A value restated
   between the two makes the arms answer different questions unless the question pins the vintage,
   which fact questions do by date.
8. **Unverified absence.** A constructed company name may belong to a real company.
9. **Nondeterminism.** Model sampling varies between trials, and the web varies between days.
   Habitat's answers do not: the same request against the same snapshot gives the same bytes.

## 11. The budget guard

No request is sent unless its worst case fits under the cap (`BudgetGuard` in `src/agent/cost.ts`,
`runTrial` in `src/agent/loop.ts`).

- A live run requires `--budget <usd>`. With the browse arm it also requires
  `--search-result-tokens <n>`, the largest search result the guard should assume, because nothing
  measured supplies a default.
- Before each request the guard reserves an upper bound on its cost: the previous request's prompt
  and output tokens, plus twice the estimate of the text added since (the estimator is not the
  model's tokenizer), plus 1,000 tokens of overhead, plus every search and fetch the request may
  make at its largest size, all at the dearest input rate of the tier that total reaches; plus
  `max_tokens` at the output rate; plus the fee of every allowed search.
- A reservation that would take spent plus reserved money past the cap is refused, the trial is
  recorded with `E_BUDGET_CAP`, and no new trial starts. A refusal by the provider at the account's
  spending limit is recorded as `E_SPEND_LIMIT` and stops the run the same way.
- After the response the reservation is replaced by the real cost, which is appended to
  `spend.jsonl` at once. A run resumed in the same folder starts from the larger of the ledger and
  the records, so money spent by a trial that was killed still counts.
- Trials stopped by the cap are not scored, and a resumed run runs them again.

## 12. The dry run

`habitat bench run --dry` runs the whole harness with a scripted model: no network, no key. In the
`habitat` arm the script calls `habitat_search` with the question text through the real MCP server
and then submits `not_found`; in the other arms it submits `not_found` at once. On the committed
set:

```text
dry run of 18 tasks x 3 arms x 3 trials: 162 planned, 0 already recorded, 162 recorded now
nothing spent; the dry requests would cost $0.9226 at claude-sonnet-5-5 prices (an estimate from the pinned token estimator)
```

The dry run shows that task files load, the MCP server answers, the loop ends on `submit_answer`,
scoring, records, transcripts, the ledger, resume and the report all work, and that unanswerable
tasks are scored as abstentions. It shows nothing about any model: its accuracy on answerable tasks
is zero because the script never answers. The test suite runs it on every change
(`test/integration/bench/run.test.ts`).

`--estimate` prices the dry run's requests at a model's list prices and writes nothing:

```text
| Arm | Trials planned | Dry trials | Requests per trial | Input tokens per trial | Output tokens per trial | Estimated cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| habitat | 54 | 18 | 2 | 5,838 | 199 | $0.7380 |
| browse | 54 | 18 | 1 | 638 | 59 | $0.1008 |
| closed | 54 | 18 | 1 | 482 | 59 | $0.0839 |

Estimated total: $0.9226.
```

This is an estimate and a floor, not a forecast. A real model makes more requests, thinks and
writes more, and the browse arm's web results cannot be counted offline at all, which is why that
arm looks cheap here. The table does show one real cost of the index arm: its tool definitions and
a tool result ride along in every request.

## 13. A paid run

```sh
npm run habitat -- demo
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --out .data/runs/live --budget <usd> --search-result-tokens <n>
npm run habitat -- bench report --run .data/runs/live
```

It needs `ANTHROPIC_API_KEY` in the environment. It checks the cap, the task file, the snapshot,
the price table and the key before anything is spent, prints the estimate and the cap, and then
runs. Run again with the same folder, it resumes.

**What a paid run on the committed set could show.** That the harness works against a real model;
what each arm costs per task in tokens and dollars on these tasks; how often each arm submits,
abstains, hits a limit or fails; and whether the browse arm can read the sources at all.

**What it could not show.** That Habitat makes agents more accurate in general. The set is 18
generated tasks about two companies and one regulation section, worded in the index's vocabulary,
with gold that is only partly independent, and every answerable task is one the index was already
checked to answer. A difference between arms on it would be a result about this set.

## 14. Future work

None of the following exists in the repository.

- Questions written from the filings themselves, without the index, and a question set written by
  other people (FinanceBench is the obvious candidate), with gold that owes nothing to
  companyfacts.
- A gold reader over the filings' XBRL instance documents.
- Tasks that are answerable in the world and outside the index, to measure what coverage costs.
- A fourth arm with one tool that calls the sources' raw APIs, to separate the value of having the
  data from the value of indexing it.
- A check of disputed answers against the filing, by a person, with the arm hidden.
- A held-out test split whose companies the development set does not share, a protocol frozen
  before that split is generated, and a pilot that sets the browse arm's parameters.
- A hypothesis test at the company level and intervals resampled by company.
- A corpus large enough for any of this to matter.
