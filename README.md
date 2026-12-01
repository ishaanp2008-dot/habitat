# Habitat

Habitat is a versioned fact index for AI agents. It is meant to ingest public sources (SEC EDGAR
financial data and the eCFR) once, keep each fact with its source, the period it describes and the
date it was published, and serve token-budgeted answers to agents over an HTTP API and an MCP
server. The repository will also hold a benchmark that runs the same agent on the same tasks with
the index, with web browsing, and with no tools, and reports accuracy, tokens, cost and latency.

**Status:** under construction. What exists today: the project tooling and CI, a `Result` type, a
calendar date and UTC timestamp module (`src/core/date.ts`), and a command line that prints its
version and help. There is no index, API, MCP server or benchmark yet.

## Running the checks

Requires Node 24.2 or later.

```sh
npm ci
npm run check            # typecheck, lint, format check, tests with coverage
npm run test:coverage    # tests with a coverage report
npm run habitat -- --version
```

Tests run offline and cannot read the real clock: network connections other than loopback and any
call to `Date.now()` or `new Date()` without arguments fail. They refuse to start when
`ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` holds any value other than empty or `disabled`.
Property tests use a fixed seed; set `HABITAT_TEST_SEED` to an integer to explore other cases.
