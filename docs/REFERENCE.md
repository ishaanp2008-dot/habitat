# Reference

What the repository holds, how to run it, and every command, route and tool. The
[README](../README.md) has the short version; [ARCHITECTURE.md](ARCHITECTURE.md) follows one
question through the code.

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
  labels ([LIMITS.md](LIMITS.md)). `habitat serve` and `habitat mcp` run the same check before
  serving and refuse a file that fails it; `--no-verify` skips the check and serves the file as it
  is.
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
  exist" ([Not-found reasons](#not-found-reasons)).
- **A token budget**: the compact text of every answer is packed under a budget the caller sets,
  and says what it left out.
- **A benchmark harness** (`habitat bench`): it generates tasks from a snapshot with gold answers
  read by separate code, runs one model in three arms under a hard spending cap, scores by script
  and reports from the run folder.
- **Documents that are tested.** The tests in `test/docs` fail when a number, a quoted answer, a
  command, a flag or a path in these documents no longer matches the code or the committed records.

## Quickstart

The three commands of the README's [Try it](../README.md#try-it) build the demo snapshot and serve
it:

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

## Command line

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
published, and no number in these documents comes from it.

## HTTP API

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

## MCP tools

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

## Not-found reasons

A not-found answer says which kind of nothing it is. Coverage codes (`outside_corpus`,
`before_coverage`, `after_coverage`, `not_tagged_in_source`) say the index stops short of the
question. A period the snapshot holds but that had no filing by the knowledge date asked is
answered `after_coverage` dated at that knowledge date. In-coverage codes (`no_such_period`,
`not_in_force`, `only_year_to_date`, `ambiguous_entity`, `unknown_metric`) are answers about the
thing asked. The two families are never mixed (`src/contracts/errors.ts`), because an agent that
reads "not found" as "does not exist" will report an absence that is only a gap in the index.
`readCell` in `src/answer/fact-cell.ts` tests them in a fixed order.

## Benchmark harness

The harness runs without a key or a network against a scripted model, which shows that the harness
works and nothing about any model, and it can price that dry run as a rough estimate:

```sh
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --dry --out .data/runs/dry
npm run habitat -- bench report --run .data/runs/dry
npm run habitat -- bench run --tasks bench/tasks/dev.json --snapshot <file> --estimate
```

A paid run takes the same command with `--budget <usd>` in place of `--dry`, an
`ANTHROPIC_API_KEY`, and `--search-result-tokens <n>` when the browse arm is included. The protocol,
the limits of the gold answers and the threats to validity are in [BENCHMARK.md](BENCHMARK.md).

## Dense search (optional)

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
   `BAAI/bge-small-en-v1.5`; [NOTICE](../NOTICE) has its licence) in a folder of that name under a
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
