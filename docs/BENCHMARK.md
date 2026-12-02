# Benchmark protocol

## 1. Status

**Built, and run once against a paid model: `claude-sonnet-5-5` on the committed development set.**

The folder of that run is committed as the run wrote it, in
`bench/results/dev-1-claude-sonnet-5-5`, and section 14 quotes the whole report of it. In short: on
the 16 answerable tasks the model was right in 48 of 48 trials with the index, in 33 of 48 with web
search and fetch, and in 25 of 48 with no tools.

That result is narrow. The set is 18 generated tasks about two companies and one regulation
section. The index is right on those tasks by construction (section 6), and with no tools the model
answered 8 of the 16 correctly in every trial. The run shows that the model used the index
correctly on these questions, and what the other arms did on the same questions. It does not show
that an agent does better with Habitat than with a browser in general.

`habitat report --run <dir>` prints the report of one run folder and labels a dry run as one.
`habitat report` with no `--run` prints the report of every run folder under `bench/results`.

This document describes what the code does today. Where the harness falls short of what a
publishable comparison needs, it says so, and section 15 lists the missing parts as future work.

## 2. The question

For questions about the reported financials of US public companies and about the text of US federal
regulations, does an agent answer more accurately and at lower cost when it can query Habitat than
when the same model browses the web?

The harness runs that comparison and has run it once. One run on the present task set cannot
answer the question in general: sections 10 and 13 give the reasons, and section 14 says what the
run does show.

## 3. Arms

An arm is the set of tools the model is given.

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
- the limits per task (section 4);
- the reminder rule: a turn that ends without `submit_answer` gets one fixed reminder, and a second
  such turn ends the trial as `no_submission`;
- the retry policy, 4 retries and a timeout of 300 s per attempt;
- prompt caching: the system prompt as one cached block and automatic caching of the conversation;
- the run order (section 4).

The only setting a run varies between arms is the tool list. The asymmetries listed below follow
from it. A trial ends at the first valid `submit_answer` call, except for a response that arrives
after the wall-clock limit (section 4, item 2).

**Habitat arm.** The harness starts `habitat mcp --snapshot <file>` as a child process and talks to
it over stdio with the official MCP client (`src/agent/mcp-provider.ts`). The child receives a
short explicit environment, so a key in the parent never reaches it. The tool list is fetched once
and sorted by name. The model sees only the compact text of each result; the JSON envelope is not
sent. Search in this arm is lexical unless the snapshot holds vectors and `HABITAT_MODEL_DIR` is
set.

**Browse arm.** Both tools run on the provider's side. Search is limited to 10 uses per request and
fetch to 15. A fetch reads at most `--fetch-tokens` tokens of a page (one of 20000, 50000 and
100000; the default is 50000) and bypasses the provider's cache, so a page is read as it stands on
the run day. The harness leaves the provider's dynamic filtering on, which is the default of these
tool versions: the model can write code that the provider runs, and that code calls search and
fetch and filters what they return before the model reads it. Each such run is recorded as a
`code_execution` call. Three domains are blocked, to keep the agent from reading a published task
set at the usual hosts for one: `huggingface.co`, `github.com` and `raw.githubusercontent.com`. A
copy on any other host is not blocked (section 10). The harness logs each server tool call and its
error code but never sees the fetched content.

**Closed arm.** No tools. It shows what the model answers from memory.

**Asymmetries that remain:**

1. Habitat answers from a local file over a pipe, while browsing fetches remote pages through the
   provider. Client tool time is recorded separately; the provider's tool time cannot be separated
   from model time.
2. Habitat's tool descriptions and the task generator are part of one codebase and one design, so
   the questions may suit the tools.
3. Browsing sees the web on the run day; Habitat sees the snapshot.
4. A fetch can fail: `sec.gov` or `ecfr.gov` may refuse the provider's fetcher, and the provider
   may refuse a URL itself. Failed fetches count against the arm. `habitat report --detail` counts
   the error codes of each tool and the hosts of the URLs passed to fetch; it does not say which
   host each error came from.
5. The tool lists differ, so the prompt caches differ.
6. Fact questions name the XBRL concept and say "as reported in the XBRL financial data" (section
   5). That wording describes the index's source and favours the arm that reads it.
7. With dynamic filtering on, the browse arm can run code on the provider's side. The other arms
   cannot.

## 4. Models, limits, trials, order

1. The default model is `claude-sonnet-5-5`; `--model` takes any model listed in
   `bench/prices.json`. The one run so far used the default.
2. Limits per task, the same in every arm: 30 model requests, 600 s of wall-clock time and
   2,000,000 cumulative input tokens (uncached input, cache writes and cache reads). A trial that
   reaches one ends as `limit_hit`. All three are checked before each request. The wall-clock
   limit is checked again as soon as a response arrives, before its tool calls are read, and after
   each tool call (`runTrial` in `src/agent/loop.ts`). So a `submit_answer` in a response that
   arrives after the limit is recorded as `limit_hit` and is not scored.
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
stored under the family `lookup` with ids that start `regulation-`. Two of the three in the
committed set are answered yes or no, which a guess gets right half the time. The third asks for
the start date of the version in force on the day that version began, so its answer is the date in
the question.

**5.5 Unanswerable.** Two kinds (`unanswerableTasks`), for which the correct answer is `not_found`:
a fiscal year five to eight years after the company's latest, whose projected end is after the
snapshot's published date; and a company whose name is built from a fixed word list and shares no
word with any entity in the snapshot. Both can be recognised from the question text alone. The
first asks for a fiscal year that ends after the cutoff date the question itself states. The second
names a company without a CIK (the SEC's company number), which no answerable question does, and
neither names an XBRL concept. A `not_found` on them shows that the model follows the instruction.
It is not evidence that the model knows when it lacks an answer.

Every answerable fact question states the company with its CIK, the metric with its XBRL concept,
the fiscal period with its dates, the vintage ("as most recently reported ... on or before" a date,
or "as first reported"), the unit and, for single values, the precision. No question says "latest".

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
right version. Their gold is true of the real regulation only if each date asked falls where the
held version is the real one; the demo snapshot does not hold every amendment of 12 CFR 1026.43,
which is why question dates stay within 180 days after a held version began. That lowers the risk
of a date that falls after a missing amendment and does not rule it out.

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
   answerable tasks. Every other outcome counts as not correct. The report also counts the wrong
   answers apart from the `not_found` answers, because an agent that states a wrong number and one
   that says it does not know fail in different ways.
7. **Citations.** A record notes whether a submitted citation contains an accession from the
   task's gold evidence, with or without dashes (`citationMatches` in `src/bench/scoring.ts`), and
   `habitat report --detail` counts the matches. Three things limit what the count means. Only a
   task whose gold evidence holds an SEC accession number can match, so the regulation tasks never
   do. The index prints the accession of every value it answers with, so the habitat arm can cite
   one by copying it. And the evidence of an "as most recently reported" question is the latest
   filing that reports the value, so an answer that cites the filing which first reported the same
   value does not match. A match is never part of the score.

Not implemented: sensitivity analyses other than the memory control of section 9, extraction of an
answer from a turn that never called `submit_answer`, and detection of task text in tool results.
Every task carries a canary string so that leaked task text can be searched for.

## 8. Measures

In a live run, token counts are summed from each response's `usage` block: uncached input, output,
cache writes of both lifetimes, cache reads, and the counts of web searches and fetches. Dollars
are computed from `bench/prices.json` in integer micro-dollars, with the long-context tier where a
model has one and the search fee per request. The fee is charged for each search the provider
bills, whatever the model reads of its results, so what the browse arm costs depends on how many
searches it chooses to make. `bench/prices.json` is copied from the provider's price page on the
date in its `asOf` field; no command here checks it, and it must be read again before a paid run.
Wall-clock time comes from a monotonic clock: total, model and client tool time. The report gives
p50 and p95 by nearest rank.

In a dry run there is no usage block. Token counts are the pinned estimator's over the text the
harness sent and received (`DryRunModel` in `src/agent/dry.ts`), and every record carries the model
id `scripted`.

A run folder holds `run.json` (the configuration, with the SHA-256 of the task file and the
snapshot id), `records.jsonl` (one line per finished trial), `spend.jsonl` (the cost of each
response as soon as it is known) and one transcript per attempt. The key of a live run is removed
from transcripts and from recorded submissions by value, along with anything shaped like a
credential. `run.json` does not record the date of the run, the browse arm's `--fetch-tokens` and
`--search-result-tokens`, or which price table priced it.

## 9. Statistics

1. **Unit.** A task's score in an arm is its mean over trials. Only complete tasks are counted:
   those with a final record for every arm and trial.
2. **Tests.** The report runs no hypothesis test and prints no p-value.
3. **Intervals.** Percentile bootstrap intervals at 95% over 10,000 replicates, drawn from the
   run's seed, resampling tasks with replacement and keeping each task's trials together
   (`summarize` in `src/bench/report.ts`). They are given for each arm's accuracy, for Habitat
   minus browse and Habitat minus closed accuracy as paired differences, and for the ratio of
   browse mean cost to Habitat mean cost. The report labels them exploratory. Where every task has
   the same score, every resample gives the same value and no interval can be estimated, so the
   report prints the count in its place. On the committed set, 16 answerable tasks with 3 trials
   each, accuracy moves in steps of one trial in 48 (about 2.1 points), and with 10,000 replicates
   a bound that sits near a step can differ by one step from the exact percentile of the bootstrap
   distribution.
4. **What the intervals miss.** Tasks are resampled as if independent. They are not: tasks about
   one company share its filings, and the committed set has two companies. The intervals are
   therefore too narrow, by an amount this harness does not estimate.
5. **The memory control.** `habitat report --detail` sets aside the answerable tasks that the
   closed arm answered correctly in a majority of its trials, and counts each arm's correct trials
   on the rest (`detailOf` in `src/bench/report-detail.ts`). The rule is fixed in the code, but the
   tasks it removes are chosen by the closed arm's results in the same run, at 3 trials a task. It
   describes a run and tests nothing: it has no interval, and a task it keeps may still be one the
   model can answer from memory.

## 10. Threats to validity

1. **Circularity.** The gold reader's independence stops where section 6 says. No task has gold
   from outside the index's own source file.
2. **Selection.** Every task is generated from what the snapshot holds, so every answerable task is
   in coverage by construction. Nothing measures what the index misses. A browsing agent is asked
   only questions the index can answer.
3. **Wording.** Questions name XBRL concepts and CIKs. That removes ambiguity, and it also hands
   the index arm its own vocabulary.
4. **Size.** The committed set is 18 tasks over two companies and one regulation section. It
   cannot support a general comparison between arms.
5. **Contamination and memory.** The task set is public in this repository. The browse arm blocks
   three domains; a mirror elsewhere would not be blocked, and nothing detects a leak. The model
   also knows some answers with no tool at all: in the committed run the closed arm answered 8 of
   the 16 answerable tasks correctly in every trial. The memory control sets those tasks aside for
   one run of one model, and no more than that.
6. **A weak or broken baseline.** The browse arm's settings were chosen without a pilot. In the
   committed run it called no tool other than `submit_answer` in 31 of its 54 trials, and 11 of its
   15 fetch attempts came back with the provider's error `url_not_in_prior_context`. Its score
   therefore measures the provider's tools at these settings together with the model's memory, not
   browsing as a method.
7. **Source drift.** Browsing reads the web on the run day; the snapshot is older. A value restated
   between the two makes the arms answer different questions unless the question pins the vintage,
   which fact questions do by date.
8. **Unverified absence.** A constructed company name may belong to a real company.
9. **Nondeterminism.** Model sampling varies between trials, and the web varies between days.
   Habitat's answers do not: the same request against the same snapshot gives the same bytes.
10. **Unanswerable tasks that give themselves away.** Section 5.5.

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

**The first-request reservation.** The reservation before a trial's first request depends on
nothing a model returned, so it is known before a run starts. A live run works it out for every arm
and task by running the trial loop itself against a guard that refuses everything and keeps the
largest amount it was asked for (`firstRequestReservations` in `src/bench/run-cli.ts`,
`RefusingGuard` in `src/agent/cost.ts`), so the formula is not written twice. No model is called.
For the committed set at `claude-sonnet-5-5` prices, with `--search-result-tokens 20000` and the
default `--fetch-tokens`, the estimate block of `habitat bench run` ends:

```text
First-request reservation, the most the budget guard holds before a trial's first request (the largest over the tasks): habitat $0.1804, browse $4.06964, closed $0.168392.
A live run needs --budget 4.06964 or more; a smaller cap is refused before any trial starts.
```

The browse arm's figure is far above what a browse trial cost in the committed run, because the
guard assumes that every search and fetch the request is allowed returns its largest result. A
smaller `--fetch-tokens` or `--search-result-tokens` lowers it.

A live run whose cap is below the largest of these amounts is refused before the key is read and
before any trial starts, with exit status 2 and one line. With `--budget 3` and the settings above:

```text
habitat: E_BAD_INPUT: --budget 3.00 cannot start the browse arm: the budget guard holds up to $4.06964 before a trial's first request there; the smallest cap that lets every arm start is --budget 4.06964, and a smaller --fetch-tokens or --search-result-tokens lowers it; run habitat bench run --help.
```

Without this check such a run would start, record its first browse trial with `E_BUDGET_CAP` and
stop. The check compares the cap with one first request when nothing else is spent or held. A
resumed folder starts with its earlier spend counted, and `--concurrency` above 1 holds several
reservations at once, so a run that passes the check can still be stopped by the guard part way.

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

This is an estimate from a script, not a forecast, and section 14 sets it beside what the paid run
cost. It errs in both directions. A real model makes more requests, thinks and writes more, and the
browse arm's web results and search fees cannot be counted offline at all, which is why that arm
looks cheap here. Against that, the estimate prices every prompt token at the uncached input rate,
while a real run reads most of a repeated prompt from the provider's cache at a lower rate. The
spending cap, not the estimate, is what bounds a run.

## 13. A paid run

```sh
npm run habitat -- demo
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --out .data/runs/live --budget <usd> --search-result-tokens <n>
npm run habitat -- bench report --run .data/runs/live --detail
```

It needs `ANTHROPIC_API_KEY` in the environment. Before anything is spent it checks, in this order:
that a cap is given, and `--search-result-tokens` when the browse arm runs; the task file; the
snapshot; the price table and the model; that the cap covers every arm's first-request reservation
(section 11); and the key. It then prints the estimate, the cap and the reservations, and runs. Run
again with the same folder, it resumes.

**What a paid run on the committed set can show.** That the harness works against a real model;
what each arm costs per task in tokens and dollars on these tasks; how often each arm is right,
wrong, abstains, hits a limit or fails; and whether the browse arm reads the sources at all.

**What it cannot show.** That Habitat makes agents more accurate in general. The set is 18
generated tasks about two companies and one regulation section, worded in the index's vocabulary,
with gold that is only partly independent, and every answerable task is one the index was already
checked to answer. A difference between arms on it is a result about this set.

## 14. Results of the first paid run

**What was run.** The model `claude-sonnet-5-5`, the 18 tasks of `bench/tasks/dev.json` (seed
`dev-1`) against the demo snapshot 76a5b1a36e68, in three arms with 3 trials per task and arm: 162
trials, under a cap of $25.00, on 2026-12-01 local time (2026-12-02 UTC). The run folder is
committed unedited in `bench/results/dev-1-claude-sonnet-5-5`. No committed record holds that date:
the run folder does not record it, or the browse arm's two settings (section 8), so the settings of
this run are not stated here.

**What is not reported.** Before this run, a one-trial run of the same harness was made to check it
against the API. It was stopped by hand after 28 trials and $0.3189. It is not a result, and its
folder is not committed, so those two figures and the date above are the only ones in this section
that no committed record gives.

**The report.** `npm run habitat -- report --run bench/results/dev-1-claude-sonnet-5-5 --detail`
prints the text between here and "Reading the report". `test/docs/results.test.ts` renders it from
the committed folder and fails unless this copy matches it byte for byte.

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

### Outcomes by kind

Kind is a task's id without its number; Family is the field the task file carries, which stores regulation questions under lookup. Cells are correct trials of trials.

| Kind | Family | Tasks | habitat | browse | closed |
| --- | --- | ---: | ---: | ---: | ---: |
| lookup | lookup | 6 | 18 of 18 | 11 of 18 | 6 of 18 |
| comparison | comparison | 4 | 12 of 12 | 8 of 12 | 6 of 12 |
| point-in-time | point_in_time | 3 | 9 of 9 | 8 of 9 | 7 of 9 |
| regulation | lookup | 3 | 9 of 9 | 6 of 9 | 6 of 9 |

Unanswerable kinds, kept apart: cells are trials that answered not_found, the correct outcome there, of trials.

| Kind | Family | Tasks | habitat | browse | closed |
| --- | --- | ---: | ---: | ---: | ---: |
| unanswerable-future | unanswerable | 1 | 3 of 3 | 3 of 3 | 3 of 3 |
| unanswerable-constructed | unanswerable | 1 | 3 of 3 | 3 of 3 | 3 of 3 |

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

### Citations

| Arm | Answers on SEC fact tasks | Cite a gold accession | Correct answers | Correct and cite a gold accession |
| --- | ---: | ---: | ---: | ---: |
| habitat | 39 | 21 | 39 | 21 |
| browse | 39 | 12 | 27 | 5 |
| closed | 34 | 2 | 19 | 2 |

An answer is a submission other than not_found. SEC fact tasks are the 13 answerable tasks whose gold evidence includes an SEC accession number; regulation tasks are not among them. A citation counts when its text contains a gold accession, with or without dashes, so a filing URL that carries one counts, and one is enough for a task with two. The index prints the accession of each value in its answers, so the habitat arm can cite one by copying it. A match shows that an answer names a filing the gold was read from, not that its value was read there; a miss does not make an answer wrong.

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

### Tool errors and fetched hosts

Read from the last transcript of each counted trial: 162 of 162 trials have one.

| Arm | Tool | Code | Error results |
| --- | --- | --- | ---: |
| habitat | habitat_facts | E_BAD_INPUT | 62 |
| browse | web_fetch | url_not_in_prior_context | 11 |
| browse | web_search | invalid_tool_input | 1 |

The code is the provider's error code for a server tool, and the code a Habitat tool's message starts with.

Hosts of the URLs passed to web_fetch, whether or not the fetch succeeded:

| Arm | Host | Requests |
| --- | --- | ---: |
| browse | www.ecfr.gov | 12 |
| browse | www.sec.gov | 2 |
| browse | data.sec.gov | 1 |

### Cost

| Arm | Recorded cost | Token cost | Web searches | Web search fees | Correct answers | Cost per correct answer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| habitat | $0.3789 | $0.3789 | 0 | $0.0000 | 48 | $0.0069 |
| browse | $1.0574 | $0.5574 | 50 | $0.5000 | 33 | $0.0295 |
| closed | $0.2970 | $0.2970 | 0 | $0.0000 | 25 | $0.0114 |
| all arms | $1.7333 | $1.2333 | 50 | $0.5000 | 106 | $0.0150 |

Web searches are the searches the provider billed, from the usage of each response; their fee is $10.00 per 1,000 searches, from the price table dated 2026-12-01. The run does not record which table priced it, so the split assumes the fee has not changed since. Token cost is the recorded cost less those fees, where a trial's recorded cost is the exact cost of all its responses rounded up to a whole micro-dollar. Cost per correct answer divides the cost of all trials on answerable tasks by the correct ones among them.
<!-- prettier-ignore-end -->

### Reading the report

Sections 6, 9, 10 and 13 say what a run on this set cannot show, and all of it applies here. What
this run adds, for these 18 tasks, this model and that day:

1. **Outcomes.** With the index the model was right in 48 of 48 answerable trials. With web tools
   it was right in 33 and wrong in 15, and never answered `not_found` on an answerable task. With
   no tools it was right in 25, wrong in 18 and answered `not_found` in 5. No trial in any arm
   ended without a submission, at a limit or in an error.
2. **Memory.** The closed arm answered 8 of the 16 answerable tasks correctly in every trial. On
   the other 8, the correct trials are 24 of 24 for habitat, 9 of 24 for browse and 1 of 24 for
   closed.
3. **The browse arm rarely browsed.** It made one request per trial, 54 in all, and in 31 of the 54
   trials it called no tool other than `submit_answer`. Of its 15 fetch attempts, 12 named
   `www.ecfr.gov` and 11 came back with `url_not_in_prior_context`; 51 searches were called and 50
   were billed.
4. **Many calls to the index were refused.** The habitat arm made 176 requests in its 54 trials. 62
   of its 104 `habitat_facts` calls were refused with `E_BAD_INPUT`, every one with the same
   message. The transcripts show the cause. In 29 of the 54 trials the model's first call set
   `known` to the cutoff date its question names, with quotation marks inside the string
   (`"\"2026-11-06\""` in JSON). The server answered
   `E_BAD_INPUT: habitat_facts: known: expected latest, as_reported or a calendar date YYYY-MM-DD`.
   The model then repeated the call with its other arguments unchanged: once or twice more with a
   quoted `known` (the same date, or `"\"latest\""`), refused the same way, and then with `known`
   left out, which the server read as `latest` and answered. So 25 of those trials were refused
   twice and 4 three times. Each refusal cost a round trip, which is inside that arm's tokens, cost
   and time. Of the 29 trials, 23 ended correct and the other 6, on the unanswerable tasks, with
   `not_found`, the correct outcome there.
5. **Time.** The median trial took 5.5 s in the habitat arm and 6.9 s in the browse arm; the 95th
   percentile was 7.2 s against 40.8 s. Asymmetry 1 of section 3 applies: one arm reads a local
   file and the other the web.
6. **Where the browse arm missed.** Most of the gap between the habitat and browse arms is in one
   company: on the 8 answerable tasks about Apple alone the browse arm was right in 23 of 24
   trials, on the 4 about Tootsie Roll alone in 4 of 12, and on the one about both in 0 of 3; the
   other 3 of its 15 wrong answers are the 3 trials of `regulation-01`. Of its 12 wrong answers on
   SEC fact tasks, 7 cite a filing the gold was read from and give another value. The paired
   interval of the habitat minus browse difference treats the tasks as independent (section 9,
   item 4), and most of that difference comes from tasks about one company.

### The cost beside the estimate

The dry-run estimate of section 12 and the cost the run recorded:

| Arm      | Dry-run estimate | Recorded cost |
| -------- | ---------------: | ------------: |
| habitat  |          $0.7380 |       $0.3789 |
| browse   |          $0.1008 |       $1.0574 |
| closed   |          $0.0839 |       $0.2970 |
| all arms |          $0.9226 |       $1.7333 |

The run cost more than the estimate in total, and the two differ by arm in both directions.

- **habitat** cost about half its estimate, although the script makes 2 requests per trial and the
  model made 176 in 54 trials. The estimate prices every prompt token at the uncached input rate.
  In the run, 567,967 of the arm's 593,643 prompt tokens were cache reads, which
  `bench/prices.json` prices at a twentieth of that rate.
- **browse** cost more than ten times its estimate. The estimate counts one request of 638 prompt
  tokens, no web results and no fees. The run's requests averaged 24,196 prompt tokens, and $0.5000
  of the arm's cost is the fee for 50 searches.
- **closed** cost more than three times its estimate, with one request per trial in both. The
  script writes 59 output tokens per trial; the model wrote 528.

The records add up to 1,733,287 micro-dollars. The ledger `spend.jsonl` adds up to 1,733,346,
because it rounds each of its 284 responses up to a whole micro-dollar as it is settled, while a
record rounds a trial's total once.

## 15. Future work

None of the following exists in the repository.

- Questions written from the filings themselves, without the index, and a question set written by
  other people (FinanceBench is the obvious candidate), with gold that owes nothing to
  companyfacts.
- A gold reader over the filings' XBRL instance documents.
- Tasks that are answerable in the world and outside the index, to measure what coverage costs.
- Unanswerable tasks whose wording does not give them away.
- A fourth arm with one tool that calls the sources' raw APIs, to separate the value of having the
  data from the value of indexing it.
- A check of disputed answers against the filing, by a person, with the arm hidden.
- A held-out test split whose companies the development set does not share, a protocol frozen
  before that split is generated, and a pilot that sets the browse arm's parameters.
- A hypothesis test at the company level and intervals resampled by company.
- Run folders that record the date, the browse arm's settings and the price table used.
- A corpus large enough for any of this to matter.
