# Benchmark protocol

## 1. Status

**Draft. Not frozen. No results exist yet.**

This file is the pre-registration. Freezing takes two commits, made after the paid pilot (11.2) and
before the test split is generated:

1. The first commit fixes this text.
2. The second adds only the values below to this section: the hash of the first commit; sha256 of
   this file at that commit; sha256 of every task file (development split, hand-built set,
   FinanceBench mapping table, unanswerable set, coverage-gap set); the snapshot id that tasks and
   the Habitat arm use; sha256 of the run configuration and of `bench/prices.json`; and the test
   seed commitment, `sha256(seed || generator commit || snapshot id || sha256 of this file)`, where
   the seed is 256 random bits.

The seed is revealed in the results commit. Anything changed after the freeze is listed under
Deviations with its date and reason.

## 2. Question and claims

For questions about the reported financials of US public companies, does an agent answer more
accurately and at lower cost when it can query Habitat than when the same model browses the web?

**Primary outcome, the only hypothesis test.** P1: on the primary set (5.1), with the headline
model, the mean over tasks of per-task correctness (averaged over trials), Habitat minus browse. The
claim is that it is positive. It fails if the test in 9.2 gives two-sided p ≥ 0.05 or the estimate
is at or below zero.

**Primary estimate, reported with an interval and not tested.** P2: billed dollars per task, browse
over Habitat, on the same tasks. The claim is that Habitat costs less. It fails if the 95% interval
for the ratio of means includes 1.

**Secondary outcomes, all exploratory:** accuracy on generated tasks, raw and adjudicated; correct
abstention on unanswerable tasks; results on coverage-gap tasks; tokens by kind; wall-clock time;
tool calls; the raw-API arm against Habitat; the closed-book floor; the second model; regulation
checks; citation match; the index's error rate against filings; browse fetch success by domain.

Whatever the results, we will not claim equivalence with browsing, rank arms within a task family,
make general claims about index coverage, or report results for models that were not run.

## 3. Arms

| Arm       | Tools besides `submit_answer`                                         |
| --------- | --------------------------------------------------------------------- |
| `habitat` | The five Habitat tools, through an MCP client talking to the server   |
| `browse`  | `web_search_20260318` and `web_fetch_20260318`                        |
| `rawapi`  | One `http_get` tool, limited to `data.sec.gov` and `www.ecfr.gov/api` |
| `closed`  | None                                                                  |

**Held equal across arms:**

- the model id, adaptive thinking, `effort: "medium"` and `max_tokens` 16,000 per request;
- a byte-identical system prompt, which says that some tasks cannot be answered and that `not_found`
  is a valid answer;
- the task text;
- the `submit_answer` definition;
- the limits per task (4.2);
- the reminder rule: a turn that ends without `submit_answer` gets one fixed reminder, and a second
  miss is `no_submission`;
- the retry policy: `maxRetries` 4 and a timeout of 300 s;
- the cache breakpoints;
- concurrency.

The only difference is the tool list. The first `submit_answer` call ends the task.

**Habitat arm.** The server opens an exported file that holds exactly the pinned snapshot, so its
full-text index covers that snapshot and nothing else. Rankings are ordered by (score rounded to 6
decimals, id). The answer cache is off. Reads honour the task's knowledge date. Revision and
confirmation counts include only filings up to that date, and the check time, staleness status and
any later-value flag are left out of responses. The model sees the compact text only. The structured
envelope is logged and not sent. A test checks that the same query gives the same bytes under a
different clock and after later commits.

**Browse arm.** The browse arm keeps the documented default caller, so dynamic filtering is on,
because filtering trims fetched pages before they enter context. The parameters are:

- search `max_uses` 10 and fetch `max_uses` 15, set above the pilot's 95th percentile of use so that
  the caps rarely bind;
- `max_content_tokens` chosen by a sweep over {20,000, 50,000, 100,000} on the development split,
  keeping the most accurate setting and breaking ties by lower cost, since a 10-K can exceed 100,000
  tokens and its statements sit in the back half;
- `use_cache: false`, so that every fetch reads the page as it stands on the run day;
- `blocked_domains` from 10.3.

The full sweep is published. If budget allows, `allowed_callers: ["direct"]` is run as an ablation
with one trial.

**Raw-API arm.** This arm answers whether Habitat helps because it holds the data or because it
indexes it. Responses are truncated at 4 bytes per token times the chosen `max_content_tokens`. It
sends the operator's `HABITAT_USER_AGENT`.

**Asymmetries that remain:**

1. Habitat runs on loopback against a local file, while browse fetches remote pages through the
   provider's servers. Client tool time is reported separately. The browse arm's server tool time
   cannot be separated from model time.
2. The same people wrote Habitat's tool descriptions and the tasks.
3. Browse sees the web on the run day, while Habitat sees the snapshot (10.6).
4. The provider's fetcher may be refused by `sec.gov` or `ecfr.gov`. The pilot measures fetch error
   codes by domain, and the README reports them. Refused fetches count against the arm and are not
   excluded.
5. Dynamic filtering runs code that the harness cannot see. Its usage is counted.
6. The tool lists differ, so the prompt caches differ.

## 4. Models, limits, trials

1. The headline model is `claude-sonnet-5-5`. `claude-haiku-5-5` is exploratory: one trial per task
   and arm, run only after the headline run is complete. It uses direct mode if it does not support
   dynamic filtering, and the run record says so. The SDK version and the API version it sends are
   pinned and recorded. Model fallbacks are off.
2. Limits per task, the same in every arm: 30 model requests (`pause_turn` continuations included),
   600 s of wall-clock time, and 2,000,000 cumulative input tokens (uncached input, cache writes and
   cache reads). If more than 2% of any arm's pilot trials hit a limit, the limit is raised for
   every arm before the freeze.
3. Trials: k = 3 for every task and arm on the headline model. Sampling settings cannot be fixed
   (there is no temperature, and thinking cannot be turned off), so variance is measured from
   trials. We report each task's spread and the share of tasks with mixed outcomes.
4. Order: a block is one task run across every arm and trial. Blocks run in an order shuffled by the
   seed, and arms rotate within a block.

## 5. Tasks

**5.1 Primary set, with gold independent of the index.** About 90 tasks over at least 40 companies,
with at most 3 tasks per company.

- **(a) FinanceBench.** From the open sample at Hugging Face revision
  `e04404e3a97f69f79c14d42f24981a1c9c3bcd18`, the rows with one numeric answer whose document is a
  10-K or 10-Q of a company that files XBRL with the SEC. Each row is mapped by hand to a CIK and an
  accession. At most 3 rows per company are used, chosen by the seed, and every excluded row is
  listed with its reason. Each question is used verbatim, followed by one added sentence that names
  the form, the fiscal period with its dates, the filing date and the expected unit. The data is
  fetched at run time and never committed (CC BY-NC 4.0). Only the mapping table is committed.
- **(b) Hand-built.** 45 questions written by the repository owner from the primary statements of
  10-K and 10-Q filings, before any paid run and without consulting the index. At most 2 per
  company. Each question is worded in the filing's own line-item terms, and its gold carries the
  filing URL and page. This set also probes the index's coverage.

**5.2 Generated (secondary).** About 40 tasks built by the test seed from templates over the pinned
snapshot: single lookups; comparisons, meaning a difference or percent change across two companies
or two years; and point-in-time questions comparing the value as first reported with the value as of
the snapshot. Each template has three phrasings, and each task uses one, drawn by the seed. Every
task states:

- the fiscal period with its start and end dates;
- the vintage, either "as first reported in the FY2019 10-K filed 2019-10-30" or "as most recently
  reported in filings up to the snapshot date";
- the unit and scale;
- the sign convention;
- the precision.

No task says "latest". Point-in-time tasks are drawn only from slots whose first and last values
differ by at least five times the tolerance and where the change is not rounding or rescaling.
Rounding means one value equals the other at fewer significant digits. Rescaling means a ratio near
a stock-split factor or a power of 1,000. The generator excludes slots with two accessions accepted
on the same day with different values, periods whose label is inferred, and fourth quarters that are
never filed.

**5.3 Unanswerable (15).** These are unanswerable in the world, and each is verified by hand: a
company that does not exist (checked against EDGAR company search), a false premise, or a period
ending after the run date. None is built from gaps in the index. The correct response is
`not_found`, with any reason.

**5.4 Coverage gap (10).** These are answerable in the world but outside the index: a company
outside the corpus, a period before a company's XBRL history, or a segment or extension-tag figure.
Gold is found by hand. They are scored as answerable tasks, so `not_found` counts as abstained, not
correct. They are reported separately and never pooled with 5.3.

**5.5 Regulation (10).** Closed answers (a date, a citation, an amount, or yes or no) generated from
paragraph diffs in 12 CFR 1026 and 31 CFR 1010, at dates inside eCFR coverage and not at a coverage
start date. These are plumbing checks and are reported separately.

**Splits.** The development and test splits share no companies. The development split holds 30
hand-written tasks plus tasks generated from a published development seed. All tuning happens on it:
abstention thresholds, prompts, tool descriptions, the sweep and the pilot. No arm sees a test task
before the freeze. Abstention thresholds apply only where absence is decidable (entity, metric,
period, citation). Any threshold on free text is also reported on the externally written questions
in 5.1(a).

**Corpus.** The corpus is every company in 5.1. To that are added, up to 80 companies in total,
companies drawn by the seed from the SEC's `company_tickers.json` among filers with a 10-K XBRL fact
in each fiscal year from 2016 to 2025. It also includes 12 CFR 1026 and 31 CFR 1010. The README
states the counts.

## 6. Gold answers and circularity

Gold for 5.1 comes from FinanceBench's authors and from the filings, and it uses no Habitat code.

Gold for 5.2 comes from `bench/gold/`. That module reads the raw companyfacts and submissions JSON
with its own period and vintage logic, orders filings by (acceptance time, accession), and imports
nothing from `src/sources` or `src/search`, which a lint rule enforces. Every task where
`bench/gold` and Habitat disagree is listed and inspected. This gold still inherits each filer's
XBRL tagging errors. Generated tasks are in coverage by construction and Habitat should score high
on them, so they never carry the headline.

On generated tasks, every distinct submitted value that disagrees with gold is checked against the
primary document from a shuffled sheet with arm labels removed. Both raw and adjudicated scores are
reported.

The index's error rate is measured on 40 assertions sampled at random, stratified by family and
company, and compared with the filings. It is reported with a Wilson interval, which at that size is
wide (about 1% to 16% at an observed 5%).

Every check is a CSV row: task, checker, date, filing URL, page, value found and verdict. One
person, the owner, does the checks and is not blind to the index for the error-rate sample. The
report says so.

The benchmark can therefore show whether an agent with Habitat answers questions about filings, as
other people phrase them, better than the same agent browsing. It cannot show how much of the world
the index covers, or how correct XBRL itself is.

## 7. Scoring

1. **Numbers.** Strip currency signs, separators and spaces. Apply scale words and the `unit` field,
   then convert to the task's unit. The task's unit decides between percent and fraction unless
   `unit` explicitly says otherwise. A wrong sign is wrong. The tolerance is half a unit in the last
   place of the requested precision. For FinanceBench it is the larger of that (taken from the gold
   as written) and 1% of the gold, because those golds were computed by hand from rounded figures.
2. **Dates.** `YYYY-MM-DD` or "Month D, YYYY", matched exactly.
3. **Text** (regulation only). Citations are normalized for case, spaces, "§" and the "CFR" form.
   Yes and no answers are matched exactly.
4. **Outcomes.**
   - An answerable task ends as `correct`, `wrong`, `abstained`, `no_submission`, `limit_hit` or
     `error`.
   - An unanswerable task ends as `abstained`, which is correct, or `answered`, `no_submission`,
     `limit_hit` or `error`.
   - A refusal stop or an API failure after retries is `error`. Running out of context window is
     `limit_hit`.
5. **Headline accuracy** is correct trials divided by all answerable trials. Every other outcome
   counts as not correct. Sensitivity checks: accuracy without `no_submission` trials, and accuracy
   with one fixed regular-expression extractor applied to the final text of those trials.
6. **Citations** are secondary. A citation matches if it contains the gold accession, with or
   without dashes.
7. **Leakage.** Trials flagged under 10.3 are excluded from the primary analysis and reported. A
   sensitivity check includes them.

## 8. Measures

All token counts are summed from each response's `usage` block, never estimated:

- uncached input tokens;
- output tokens, with thinking tokens shown separately;
- 5-minute and 1-hour cache writes;
- cache reads;
- search, fetch and code-execution request counts.

Tool definition tokens are measured once per model with `count_tokens`, with and without the tools,
for `habitat` and `rawapi`. The browse arm's definitions cannot be counted (server tools are
rejected), and the report says so.

Dollars use `bench/prices.json`, which records the date and source. Prices are per million tokens:

- Sonnet 5.5: $2 input, $2.50 and $4 for cache writes, $0.10 for cache reads, $10 output.
- Haiku 5.5: $0.10, $0.125, $0.20, $0.01 and $0.50, five times higher when a prompt exceeds 100,000
  tokens, cache included.

Searches cost $10 per 1,000. Fetch and filtering cost tokens only. We report billed dollars and
list-price dollars, which price all input as uncached, because cache hits depend on scheduling.

Wall-clock time is measured by the harness's monotonic clock: total time, model time, and client
tool time. It is reported as p50 and p95, with retries and 429 responses for each task. We also
report tool calls by name and fetch error codes by domain.

## 9. Statistics

1. **Pairing.** Every arm runs every task. A task's score is its mean over trials.
2. **Primary test.** A sign-flip permutation test at the company level: sum the paired differences
   per company, then draw 100,000 random sign assignments with a committed seed. Two-sided, α =
   0.05.
3. **Intervals.** A hierarchical bootstrap: resample companies, then tasks within each company,
   keeping trials together. 10,000 replicates, 95% percentile intervals. It is used for each arm's
   accuracy, for every difference, and for the ratio of means and the geometric mean of paired
   ratios for tokens and dollars.
4. **Resolution.** Wilson half-widths at 80% accuracy are about ±6 points at n = 150, ±8 at 90, ±11
   at 50 and ±14 at 30; at 50% accuracy they are about ±8, ±10, ±14 and ±18. With about 90 primary
   tasks and 20% discordant pairs, the smallest gap that P1 can detect is about 11 points. A family
   of 10 to 40 tasks resolves only 25 to 30 points. Before the freeze, the minimum detectable gap is
   recomputed by simulation from the pilot and written here.
5. **Multiple comparisons.** There is one test. Everything else is an estimate with an interval,
   labelled exploratory, with no p-values.
6. **Analysis set.** Complete blocks only.

## 10. Threats to validity

1. **Circularity.** The headline uses only independent gold (5.1). Generated gold comes from
   separate code (6), disagreements are adjudicated blind, and the index error rate is published.
2. **Selection.** Generated tasks are in coverage by construction, and the README says so. The
   hand-built set is written without the index, and 5.4 measures what the index misses.
3. **Leakage and contamination.** Every task file carries a canary string. Test and hand-built files
   stay private until the run. The browse arm blocks `huggingface.co`, `github.com`,
   `raw.githubusercontent.com`, and any mirrors found before the freeze by searching for question
   text. Every URL is logged. A trial is flagged if any tool result contains a 12-word window of the
   question. Closed-book accuracy on 5.1(a) is the contamination floor.
4. **Weak baseline.** The browse arm uses its default configuration, its parameters are swept, its
   use caps sit above observed need, the raw-API arm is added, and fetch success is measured.
5. **Overfitting.** All tuning uses the development split, which shares no companies with the test
   split. External and hand-built tasks are reported apart from generated ones.
6. **Source drift.** The snapshot is taken at most 7 days before the run, and live sources are
   re-ingested after it. Tasks whose gold changed in between are flagged, and a sensitivity check
   excludes them.
7. **Nondeterminism.** Covered by trials (4.3), pinned versions, and byte-identical Habitat
   responses (3).
8. **Cost blowups.** Covered by the budget guard and the cap (11).

## 11. Stopping rules and spending

1. No paid call is made without the owner's written approval of an estimate for that stage.
2. **Pilot.** About 20 development tasks across every arm with one trial each, plus the sweep. It
   produces each arm's cost per task (median and p90), fetch success by domain, limit hits, the
   discordance rate and the extractor's coverage. From these come the parameters, the number of
   tasks and the cap. The pilot is published whatever is decided after it.
3. **Before the freeze,** a cost table is added here: for each arm, the cost per task (median and
   p90) × tasks × trials, and the cap.
4. **Budget guard.** Before each request, the guard reserves the worst case: the previous request's
   total input tokens, plus `max_tokens`, plus each remaining fetch use at `max_content_tokens`,
   plus each remaining search at the pilot's 99th-percentile result size and $0.01. A request that
   could cross the cap is not started. An `enforced_spend_limit_reached` error stops the run.
5. **Partial runs.** Only complete blocks are analysed. Because block order is random, they are a
   random subset. The report gives the planned and completed counts and the minimum detectable gap
   actually achieved.
6. **Re-runs.** There is no stopping on results. Whole blocks are re-run only after an
   infrastructure failure, and each re-run is recorded.

## 12. What will be published

- The task files and the FinanceBench mapping table.
- The prompts and tool definitions.
- Every transcript as JSONL, with keys never present. Transcripts of FinanceBench rows carry its
  attribution and licence.
- The run configuration, the harness commit and the seeds.
- The snapshot id, the exported snapshot, the vector index as a separate artifact, and a manifest of
  source files (URL, sha256, fetch time). Reproducing the results means downloading these, verifying
  the id and re-running. A fresh ingest produces a newer, different snapshot.
- The pilot, the sweep, the check CSVs, the adjudication sheet, every failure and every excluded
  trial with its reason, and the README table built by `habitat report`.

## Deviations

None yet.
