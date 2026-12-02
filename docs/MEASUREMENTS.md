# Measurements on the demo snapshot

Every number in this document was produced by the command shown beside it, which writes the JSON
record named there; `test/docs/measured.test.ts` fails when this document and those records differ.
Run from the repository root, a command replaces its record, and the test then holds this document
to the new numbers. No model is called by any of them. The
[README](../README.md#measured-on-the-demo-snapshot) shows the headline figures of the same
records.

**Corpus.** The demo snapshot, built by `habitat demo` from the fixtures in `test/fixtures`: cuts of
the SEC companyfacts files of two companies (Apple and Tootsie Roll Industries; thirteen XBRL
concepts each, with every row those concepts have) and of two eCFR parts (five sections of 12 CFR
Part 1026 and 31 CFR Part 1010, in seven section versions). It is a test corpus: large enough to
run the system end to end, and no guide to behaviour at the size of a real index.

**Machine.** Measured on AMD Ryzen 7 5800X 8-Core Processor (16 logical cores), Node v26.13.1, win32
10.0.26300 x64; snapshot 76a5b1a36e68.

## What the snapshot holds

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

## Answer latency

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

## Token footprint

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

## Passage search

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
