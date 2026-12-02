// Smoke test for a running `habitat serve` over the demo snapshot (`habitat demo`, or the one built
// into the Docker image). It waits for /healthz, asks one facts question and one passage question
// over HTTP, asks the facts question again over MCP at /mcp, and checks the answers against values
// read from the committed fixtures. It uses only Node's built-in fetch, so it runs in any Node 24
// container. Exit codes: 0 every check passed, 1 a check failed or the server did not answer,
// 2 usage error.
//
// The expected values are those test/integration/e2e/service.test.ts asserts: Apple's fiscal 2023
// revenue from its 10-K (accession 0000320193-23-000106) and the version of 12 CFR 1026.43 in
// force on 2021-02-28. The snapshot id is not pinned here; the script checks that every answer
// names the same snapshot as /v1/status. test/integration/e2e/smoke.test.ts runs this script
// against habitat serve and against a server that answers one wrong digit.
//
// docker/tsconfig.json covers this file alone: `npx tsc -p docker` checks its JSDoc types, and
// eslint's type-aware rules find it through that project, since the root tsconfig.json does not
// include docker/.

import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const usage = `Usage: node docker/smoke.mjs [--url <base>] [--attempts <n>]

Checks a running habitat serve over the demo snapshot.

Options:
  --url <base>      Server base URL (default http://127.0.0.1:8787). Env HABITAT_SMOKE_URL.
  --attempts <n>    How many times to try /healthz, one second apart, before failing
                    (default 60).
  -h, --help        Show this message.
`;

const DEFAULT_URL = 'http://127.0.0.1:8787';
const DEFAULT_ATTEMPTS = 60;
const RETRY_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 10_000;

const FACTS_PATH = '/v1/facts?entities=AAPL&metrics=revenue&periods=FY2023';
const EXPECTED_FACT = {
  ticker: 'AAPL',
  metric: 'revenue',
  unit: 'USD',
  value: '383285000000',
  start: '2022-09-25',
  end: '2023-09-30',
  accession: '0000320193-23-000106',
  form: '10-K',
};

const PASSAGE_PATH = '/v1/passages?citation=12%20CFR%201026.43&valid=2021-02-28';
const EXPECTED_PASSAGE = {
  citation: '12 CFR 1026.43',
  heading: '§ 1026.43 Minimum standards for transactions secured by a dwelling.',
  textStart:
    '(a) Scope. This section applies to any consumer credit transaction that is secured by a dwelling',
  from: '2021-02-05',
  to: '2021-03-01',
};

/**
 * @typedef {{ readonly status: number, readonly type: string, readonly body: string }} Reply
 * @typedef {Readonly<Record<string, unknown>>} JsonObject
 */

/** A failed check: its message is the one line printed before exiting 1. */
class SmokeFailure extends Error {}

/**
 * Throws a SmokeFailure with `message` unless `condition` holds.
 * @param {boolean} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function check(condition, message) {
  if (!condition) {
    throw new SmokeFailure(message);
  }
}

/**
 * The value at `key` of `value` when it is a plain object, else undefined.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function field(value, key) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? /** @type {JsonObject} */ (value)[key]
    : undefined;
}

/**
 * The value at `path` (object keys and array indexes) inside `value`, or undefined.
 * @param {unknown} value
 * @param {readonly (string | number)[]} path
 * @returns {unknown}
 */
function at(value, path) {
  let current = value;
  for (const step of path) {
    current =
      typeof step === 'number'
        ? Array.isArray(current)
          ? /** @type {unknown[]} */ (current)[step]
          : undefined
        : field(current, step);
  }
  return current;
}

/**
 * Checks that the value at `path` inside `value` is exactly `expected`.
 * @param {string} what
 * @param {unknown} value
 * @param {readonly (string | number)[]} path
 * @param {string | null} expected
 */
function expectAt(what, value, path, expected) {
  const actual = at(value, path);
  check(
    actual === expected,
    `${what}: ${path.join('.')} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
  );
}

/**
 * The value at `path` inside `value` as text for a report line: a string as it is, anything else
 * as JSON.
 * @param {unknown} value
 * @param {readonly (string | number)[]} path
 * @returns {string}
 */
function show(value, path) {
  const found = at(value, path);
  if (typeof found === 'string') {
    return found;
  }
  return found === undefined ? 'undefined' : JSON.stringify(found);
}

/**
 * Parses `text` as JSON, failing the check with `what` named when it is not JSON.
 * @param {string} what
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(what, text) {
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    throw new SmokeFailure(`${what}: the body is not JSON: ${text.slice(0, 200)}`);
  }
}

/**
 * Sends one request and reads the whole body.
 * @param {URL} url
 * @param {RequestInit} [init]
 * @returns {Promise<Reply>}
 */
async function send(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return {
    status: response.status,
    type: response.headers.get('content-type') ?? '',
    body: await response.text(),
  };
}

/**
 * GETs `path` and returns its JSON body, failing unless the status is 200.
 * @param {string} base
 * @param {string} path
 * @returns {Promise<{ readonly json: unknown, readonly body: string }>}
 */
async function getJson(base, path) {
  const reply = await send(new URL(path, base));
  check(reply.status === 200, `GET ${path}: status ${String(reply.status)}: ${reply.body}`);
  return { json: parseJson(`GET ${path}`, reply.body), body: reply.body };
}

/**
 * One line naming a thrown value; for a failed fetch, the underlying cause (such as
 * ECONNREFUSED or ENOTFOUND) is appended, since fetch's own message says only that it failed.
 * @param {unknown} error
 * @returns {string}
 */
function describe(error) {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause instanceof Error ? error.cause : undefined;
  const code = field(cause, 'code');
  const detail = typeof code === 'string' ? code : cause?.message;
  return detail === undefined ? error.message : `${error.message} (${detail})`;
}

/**
 * Polls /healthz until it answers 200 with {"status":"ok"}, and returns the attempt that did.
 * @param {string} base
 * @param {number} attempts
 * @returns {Promise<number>}
 */
async function waitForHealth(base, attempts) {
  let last = 'no answer';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const reply = await send(new URL('/healthz', base));
      if (reply.status === 200 && reply.body === '{"status":"ok"}') {
        return attempt;
      }
      last = `status ${String(reply.status)}: ${reply.body}`;
    } catch (error) {
      last = describe(error);
    }
    if (attempt < attempts) {
      await delay(RETRY_DELAY_MS);
    }
  }
  throw new SmokeFailure(
    `${base}/healthz did not answer {"status":"ok"} in ${String(attempts)} attempts; last: ${last}`,
  );
}

/**
 * Calls one MCP tool with a single stateless JSON-RPC POST and returns its result object. The
 * server answers in JSON (src/mcp/http.ts enables JSON responses), so any other content type
 * fails the check. The Accept header names both types, as the Streamable HTTP transport requires.
 * @param {string} base
 * @param {string} name
 * @param {JsonObject} args
 * @returns {Promise<unknown>}
 */
async function callTool(base, name, args) {
  const reply = await send(new URL('/mcp', base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const what = `POST /mcp tools/call ${name}`;
  check(reply.status === 200, `${what}: status ${String(reply.status)}: ${reply.body}`);
  check(
    reply.type.startsWith('application/json'),
    `${what}: content-type is ${JSON.stringify(reply.type)}, expected application/json`,
  );
  const message = parseJson(what, reply.body);
  check(
    field(message, 'error') === undefined,
    `${what}: ${JSON.stringify(field(message, 'error'))}`,
  );
  const result = field(message, 'result');
  check(field(result, 'isError') !== true, `${what}: the tool failed: ${JSON.stringify(result)}`);
  return result;
}

/**
 * Runs every check against `base` and returns the lines to print.
 * @param {string} base
 * @param {number} attempts
 * @returns {Promise<string[]>}
 */
async function smoke(base, attempts) {
  const lines = [];
  const healthy = await waitForHealth(base, attempts);
  lines.push(`/healthz ok on attempt ${String(healthy)} of ${String(attempts)}`);

  const status = await getJson(base, '/v1/status');
  const snapshot = field(status.json, 'snapshot');
  check(
    typeof snapshot === 'string' && /^[0-9a-f]{64}$/.test(snapshot),
    `GET /v1/status: snapshot is ${JSON.stringify(snapshot)}, expected a 64-digit hex id`,
  );
  lines.push(`/v1/status serves snapshot ${snapshot}`);

  const facts = await getJson(base, FACTS_PATH);
  const what = `GET ${FACTS_PATH}`;
  expectAt(what, facts.json, ['snapshot'], snapshot);
  const factList = field(facts.json, 'facts');
  check(
    Array.isArray(factList) && factList.length === 1,
    `${what}: expected exactly one fact, got ${JSON.stringify(factList)}`,
  );
  const fact = ['facts', 0];
  expectAt(what, facts.json, [...fact, 'entity', 'ticker'], EXPECTED_FACT.ticker);
  expectAt(what, facts.json, [...fact, 'metric'], EXPECTED_FACT.metric);
  expectAt(what, facts.json, [...fact, 'unit'], EXPECTED_FACT.unit);
  expectAt(what, facts.json, [...fact, 'value'], EXPECTED_FACT.value);
  expectAt(what, facts.json, [...fact, 'period', 'start'], EXPECTED_FACT.start);
  expectAt(what, facts.json, [...fact, 'period', 'end'], EXPECTED_FACT.end);
  expectAt(what, facts.json, [...fact, 'source', 'accession'], EXPECTED_FACT.accession);
  expectAt(what, facts.json, [...fact, 'source', 'form'], EXPECTED_FACT.form);
  const factAt = (/** @type {readonly (string | number)[]} */ path) =>
    show(facts.json, [...fact, ...path]);
  lines.push(
    `facts: ${factAt(['entity', 'ticker'])} ${factAt(['metric'])} FY2023 = ${factAt(['value'])} ${factAt(['unit'])}, ${factAt(['source', 'form'])} ${factAt(['source', 'accession'])}`,
  );

  const passages = await getJson(base, PASSAGE_PATH);
  const where = `GET ${PASSAGE_PATH}`;
  expectAt(where, passages.json, ['snapshot'], snapshot);
  const passage = ['passages', 0];
  expectAt(where, passages.json, [...passage, 'citation'], EXPECTED_PASSAGE.citation);
  expectAt(where, passages.json, [...passage, 'heading'], EXPECTED_PASSAGE.heading);
  expectAt(where, passages.json, [...passage, 'validity', 'from'], EXPECTED_PASSAGE.from);
  expectAt(where, passages.json, [...passage, 'validity', 'to'], EXPECTED_PASSAGE.to);
  const text = at(passages.json, [...passage, 'text']);
  check(
    typeof text === 'string' && text.startsWith(EXPECTED_PASSAGE.textStart),
    `${where}: passages.0.text does not start with ${JSON.stringify(EXPECTED_PASSAGE.textStart)}`,
  );
  const passageAt = (/** @type {readonly (string | number)[]} */ path) =>
    show(passages.json, [...passage, ...path]);
  lines.push(
    `passage: ${passageAt(['citation'])} on 2021-02-28 is the version in force ${passageAt(['validity', 'from'])}..${passageAt(['validity', 'to'])}`,
  );

  const result = await callTool(base, 'habitat_facts', {
    entities: ['AAPL'],
    metrics: ['revenue'],
    periods: ['FY2023'],
  });
  const content = field(result, 'structuredContent');
  check(
    content !== undefined,
    'POST /mcp tools/call habitat_facts: the result has no structured content',
  );
  const structured = JSON.stringify(content);
  check(
    structured === facts.body,
    'POST /mcp tools/call habitat_facts: structured content differs from the HTTP body ' +
      `(${String(structured.length)} and ${String(facts.body.length)} characters)`,
  );
  lines.push('mcp: habitat_facts structured content equals the /v1/facts body byte for byte');
  return lines;
}

/**
 * Prints a usage mistake as one line that says where the help is, and returns exit code 2.
 * @param {string} message
 * @returns {number}
 */
function usageError(message) {
  process.stderr.write(`smoke: ${message}; run node docker/smoke.mjs --help\n`);
  return 2;
}

/**
 * Parses the command line and runs the checks; resolves to the exit code.
 * @param {readonly string[]} argv
 * @returns {Promise<number>}
 */
async function main(argv) {
  /** @type {{ url?: string | undefined, attempts?: string | undefined, help?: boolean | undefined }} */
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        url: { type: 'string' },
        attempts: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const first = message.split(/\.(?:\s|$)/)[0] ?? message;
    return usageError(`${first.charAt(0).toLowerCase()}${first.slice(1)}`);
  }
  if (values.help === true) {
    process.stdout.write(usage);
    return 0;
  }
  const envUrl = process.env.HABITAT_SMOKE_URL;
  const base = values.url ?? (envUrl === undefined || envUrl === '' ? DEFAULT_URL : envUrl);
  if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) {
    return usageError(`--url must be an http or https URL, got ${JSON.stringify(base)}`);
  }
  const attemptsText = values.attempts ?? String(DEFAULT_ATTEMPTS);
  const attempts = Number(attemptsText);
  if (!/^\d{1,4}$/.test(attemptsText) || attempts < 1) {
    return usageError('--attempts must be an integer from 1 to 9999');
  }
  try {
    for (const line of await smoke(base, attempts)) {
      process.stdout.write(`smoke: ${line}\n`);
    }
  } catch (error) {
    const message = describe(error);
    const kind = error instanceof SmokeFailure ? 'FAILED' : 'ERROR';
    process.stderr.write(`smoke: ${kind} against ${base}: ${message}\n`);
    return 1;
  }
  process.stdout.write(`smoke: passed against ${base}\n`);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
