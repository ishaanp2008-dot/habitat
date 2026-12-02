import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { renderCompact } from '../../src/answer/compact.ts';
import { PINNED_CACHE_CONTROL, UNPINNED_CACHE_CONTROL } from '../../src/api/app.ts';
import { canonicalQuery, entityTag } from '../../src/api/etag.ts';
import { NO_STORE } from '../../src/api/responses.ts';
import { PROTOCOL_MAX_RETRIES, PROTOCOL_TIMEOUT_MS } from '../../src/agent/anthropic.ts';
import {
  BROWSE_BLOCKED_DOMAINS,
  BROWSE_FETCH_MAX_USES,
  BROWSE_SEARCH_MAX_USES,
} from '../../src/agent/arms.ts';
import { PROTOCOL_LIMITS, PROTOCOL_MAX_TOKENS } from '../../src/bench/bench-run.ts';
import { formatCount } from '../../src/bench/measure/common.ts';
import { DEFAULT_MODEL } from '../../src/bench/run-cli.ts';
import { openBenchSnapshot, type BenchSnapshot } from '../../src/bench/snapshot-open.ts';
import { PROTOCOL_BOOTSTRAP } from '../../src/bench/stats.ts';
import { REGULATION_WINDOW_DAYS } from '../../src/bench/tasks/other-families.ts';
import { run } from '../../src/cli/main.ts';
import { memoryIo, scratchDir } from '../../src/cli/testing.ts';
import { ANSWER_FORMAT, type Envelope } from '../../src/contracts/envelope.ts';
import { COVERAGE_CODES, IN_COVERAGE_CODES } from '../../src/contracts/errors.ts';
import type { ConceptId, EntityKey } from '../../src/contracts/ids.ts';
import { IDENTITY_FIELDS, RECORD_KINDS, type Draft } from '../../src/contracts/records.ts';
import type { PeriodKey } from '../../src/contracts/store.ts';
import {
  factsInput,
  historyInput,
  MAX_FACT_CELLS,
  passageInput,
} from '../../src/contracts/tools.ts';
import { DEFAULT_HOST_RATES } from '../../src/ingest/http.ts';
import { FixedDate } from '../../src/mcp/testing.ts';
import { DATE_TOLERANCE_DAYS } from '../../src/sources/sec/fiscal-calendar.ts';
import { METRICS } from '../../src/sources/sec/metrics.ts';
import { encodeDraft, encodeManifest, recordIdOf } from '../../src/store/identity.ts';
import { CHUNK_TOKEN_LIMIT } from '../../src/text/chunk.ts';
import { DEV_TASKS, FIXTURE_BLOBS, habitat } from '../integration/bench/cli.ts';
import { DEMO_SNAPSHOT_ID } from '../integration/e2e/demo-snapshot.ts';
import {
  DOC_FILES,
  fences,
  inlineCode,
  oneLine,
  readRepoFile,
  repoRoot,
  tableRows,
} from './markdown.ts';

// Every answer, id and figure the documents quote is produced again here, from the demo snapshot
// built out of the committed fixtures, and compared with the text of the document. If a fixture,
// a normalizer or a renderer changes what the code gives, the quotation fails until it is redone.

const readme = readRepoFile('README.md');
const design = readRepoFile('DESIGN.md');
const architecture = readRepoFile('docs/ARCHITECTURE.md');
const benchmark = readRepoFile('docs/BENCHMARK.md');
const limits = readRepoFile('docs/LIMITS.md');
const reference = readRepoFile('docs/REFERENCE.md');

let scratch: ReturnType<typeof scratchDir>;
let demoOutput: string;
let snapshotPath: string;
let demo: BenchSnapshot;

beforeAll(async () => {
  scratch = scratchDir('hab-docs-');
  const io = memoryIo(repoRoot);
  const code = await run(['demo', '--data', join(scratch.path, 'd')], io);
  demoOutput = io.out();
  const path = /^file (.+)$/m.exec(demoOutput)?.[1];
  if (code !== 0 || path === undefined) {
    throw new Error(`habitat demo failed: ${io.err()}`);
  }
  snapshotPath = path;
  const opened = openBenchSnapshot(path);
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  demo = opened.value;
}, 60_000);

afterAll(() => {
  demo.close();
  scratch.remove();
});

function unwrap(
  result: { ok: true; value: Envelope } | { ok: false; error: { message: string } },
): Envelope {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const facts = (input: z.input<typeof factsInput>): Envelope =>
  unwrap(demo.service.facts(factsInput.parse(input)));
const history = (input: z.input<typeof historyInput>): Envelope =>
  unwrap(demo.service.history(historyInput.parse(input)));
const passage = (input: z.input<typeof passageInput>): Envelope =>
  unwrap(demo.service.passage(passageInput.parse(input)));

const secondLine = (text: string): string => text.split('\n')[1] ?? '';
const code = (text: string): string => `\`${text}\``;

describe('answers the documents quote', () => {
  it('README: the four-cell request and its compact answer', () => {
    const request = {
      entities: ['AAPL'],
      metrics: ['revenue', 'eps_diluted'],
      periods: ['FY2023', 'Q4 FY2023'],
    };
    const answer = facts(request);
    expect(readme).toContain(JSON.stringify(request));
    expect(readme).toContain(renderCompact(answer));
    expect(oneLine(readme)).toContain(`${String(answer.budget.usedTokens)} estimated tokens`);
  });

  it('ARCHITECTURE: one fact, its filings, its tag and the same cell a day too early', () => {
    const request = { entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] };
    const answer = facts(request);
    expect(architecture).toContain(renderCompact(answer));
    expect(architecture).toContain(`"usedTokens": ${String(answer.budget.usedTokens)}`);
    const tag = entityTag(
      answer.snapshot,
      '/v1/facts',
      canonicalQuery(factsInput.parse(request)),
      ANSWER_FORMAT,
    );
    expect(architecture).toContain(code(tag));
    const rows = tableRows(architecture);
    const filings = history({ entity: 'AAPL', metric: 'revenue', period: 'FY2023' }).history;
    expect(filings.length).toBeGreaterThan(1);
    for (const row of filings) {
      if (row.kind === 'fact') {
        const { source } = row;
        expect(rows).toContainEqual([
          source.filed,
          source.form,
          source.accession,
          row.value,
          row.class,
        ]);
      }
    }
    expect(architecture).toContain(renderCompact(facts({ ...request, known: '2023-11-02' })));
  });

  it('ARCHITECTURE: the history of a value that changed', () => {
    const request = { entity: 'AAPL', metric: 'eps_diluted', period: 'Q3 FY2009' };
    expect(architecture).toContain(renderCompact(history(request)));
  });

  it('ARCHITECTURE: the passage read on three dates, and the versions it chose among', () => {
    const citation = '12 CFR 1026.43';
    const read = { citation, max_tokens: 200 };
    expect(architecture).toContain(renderCompact(passage({ ...read, valid: '2021-02-28' })));
    const earlier = passage({ ...read, valid: '2021-03-15', known: '2021-02-20' });
    expect(architecture).toContain(secondLine(renderCompact(earlier)));
    const floor = passage({ ...read, valid: '2018-01-01' });
    expect(architecture).toContain(secondLine(renderCompact(floor)));

    const part = 'ecfr:12:1026' as EntityKey;
    const rows = tableRows(architecture);
    const versions = demo.reader.passageVersions(part, citation);
    expect(versions.length).toBe(3);
    for (const version of versions) {
      expect(rows).toContainEqual([
        code(version.id.slice(0, 12)),
        version.validFrom,
        version.knownFrom,
        version.validFromIsFloor ? 'yes' : 'no',
      ]);
    }
    const coverage = demo.reader.coverage(part).find((entry) => entry.kind === 'ecfr_part');
    expect(oneLine(architecture)).toContain(`from ${coverage?.from ?? ''}, the earliest date`);
    expect(oneLine(architecture)).toContain(`to ${coverage?.to ?? ''}, the date the source said`);
  });

  it('README and DESIGN: the values behind the design ideas', () => {
    const payable = { entities: ['AAPL'], metrics: ['accounts_payable'], periods: ['FY2017'] };
    const then = facts({ ...payable, known: '2018-06-30' }).facts[0]?.value ?? '';
    const now = facts(payable).facts[0]?.value ?? '';
    expect(then).not.toBe(now);
    expect(readme).toContain(code(then));
    expect(readme).toContain(code(now));

    const split = history({ entity: 'AAPL', metric: 'eps_diluted', period: 'FY2013' }).history;
    const rescaled = split.find((row) => row.kind === 'fact' && row.class === 'rescaled');
    const first = split[0];
    expect(first?.kind === 'fact' && readme.includes(code(first.value))).toBe(true);
    expect(rescaled?.kind === 'fact' && readme.includes(code(rescaled.value))).toBe(true);

    const rounded = history({
      entity: 'AAPL',
      metric: 'us-gaap:UnrecognizedTaxBenefits',
      period: 'FY2012',
    }).history.find((row) => row.kind === 'fact' && row.class === 'rounding');
    expect(rounded?.kind).toBe('fact');
    if (rounded?.kind === 'fact') {
      expect(rounded.head).not.toBe(rounded.value);
      expect(readme).toContain(code(rounded.head));
      expect(readme).toContain(code(rounded.value));
    }

    const variants =
      facts({
        entities: ['Tootsie Roll'],
        metrics: ['us-gaap:CostOfGoodsSold'],
        periods: ['Q2 2013'],
      }).facts[0]?.period.variants ?? [];
    expect(variants.length).toBe(2);
    for (const variant of variants) {
      expect(architecture).toContain(code(`${variant.start ?? ''}..${variant.end}`));
      expect(design).toContain(`starting ${variant.start ?? ''}`);
    }
  });

  it('README: the figure of the two clocks, filing by filing, and the table of reads', () => {
    const reads = oneLine(readme);
    const figure =
      fences(readme).find((fence) => fence.lang === 'mermaid' && fence.text.includes('Known time'))
        ?.text ?? '';
    const payable = { entities: ['AAPL'], metrics: ['accounts_payable'], periods: ['FY2017'] };
    const filings = history({
      entity: 'AAPL',
      metric: 'accounts_payable',
      period: 'FY2017',
    }).history.flatMap((row) => (row.kind === 'fact' ? [row] : []));
    expect(filings).toHaveLength(5);
    expect(oneLine(readme)).toContain('which five filings reported and the last one changed');
    expect(figure).toContain(`Apple accounts payable at ${filings[0]?.end ?? 'none'}"]`);
    // Each filing is in a node that gives its date, its form, the value it reported and its class.
    for (const row of filings) {
      const { filed, form } = row.source;
      expect(figure).toMatch(
        new RegExp(`\\["[^"]*${filed}[^"]*, ${form}<br/>${row.value}<br/>${row.class}"\\]`),
      );
    }
    expect(filings.map((row) => row.class)).toEqual([
      'first',
      'confirmed',
      'confirmed',
      'confirmed',
      'changed',
    ]);

    // The day before the first filing, nothing is known yet.
    const dayBefore = '2017-11-02';
    expect(filings[0]?.source.filed).toBe('2017-11-03');
    const before = facts({ ...payable, known: dayBefore });
    expect(before.facts).toHaveLength(0);
    expect(secondLine(renderCompact(before))).toContain('| after_coverage (coverage) |');
    // In the README's table a value is in code marks.
    const code = (value: string | undefined): string => '`' + (value ?? '') + '`';
    expect(reads).toContain(
      `| read with known ${dayBefore} | nothing published yet | not found: ${code('after_coverage')} |`,
    );

    const midway = '2018-06-30';
    const seen = filings.filter((row) => row.source.filed <= midway);
    const then = facts({ ...payable, known: midway }).facts[0];
    expect(seen).toHaveLength(3);
    expect(reads).toContain(
      `| read with known ${midway} | sees the filings up to ${seen.at(-1)?.source.filed ?? ''} | ` +
        `${code(then?.value)} from the ${then?.source.form ?? ''} filed ${then?.source.filed ?? ''} |`,
    );

    const now = facts(payable).facts[0];
    expect(now?.source.filed).toBe(filings.at(-1)?.source.filed);
    expect(reads).toContain(
      `| read with known latest | sees all five filings | ${code(now?.value)}, ` +
        `${String(now?.changes.changed ?? 0)} changed, from the ${now?.source.form ?? ''} filed ` +
        `${now?.source.filed ?? ''} |`,
    );
    expect(then?.value).not.toBe(now?.value);
  });

  it('README and DESIGN: one period filed under three fiscal years in the fixture', () => {
    interface Row {
      readonly start?: string;
      readonly end: string;
      readonly fy: number | null;
    }
    interface CompanyFacts {
      readonly facts: Record<string, Record<string, { units: Record<string, Row[]> }>>;
    }
    const manifest = JSON.parse(readRepoFile('test/fixtures/sec/MANIFEST.json')) as {
      url: string;
      sha256: string;
    }[];
    const apple = manifest.find((entry) => entry.url.endsWith('companyfacts/CIK0000320193.json'));
    const file = JSON.parse(
      readRepoFile(`test/fixtures/sec/blobs/${apple?.sha256 ?? ''}`),
    ) as CompanyFacts;
    const rows =
      file.facts['us-gaap']?.RevenueFromContractWithCustomerExcludingAssessedTax?.units.USD ?? [];
    const years = rows
      .filter((row) => row.start === '2021-09-26' && row.end === '2022-09-24')
      .map((row) => row.fy);
    expect(years).toEqual([2022, 2023, 2024]);
    expect(oneLine(readme)).toContain(
      'year ended 2022-09-24 appears three times in the fixture, under the `fy` values ' +
        `${years.slice(0, -1).join(', ')} and ${String(years.at(-1))}`,
    );
    expect(oneLine(design)).toContain(
      'year ended 2022-09-24 appears with `fy` 2022, 2023 and 2024',
    );
  });

  it('README: the counts of repeated assertions by class', () => {
    const { changes } = (
      JSON.parse(readRepoFile('bench/results/index.json')) as {
        results: { changes: { rounding: number; rescaled: number; changed: number } };
      }
    ).results;
    expect(oneLine(readme)).toContain(
      `${String(changes.rounding)} are roundings, ${String(changes.rescaled)} are rescales and ` +
        `${String(changes.changed)} are changes`,
    );
  });
});

describe('ids the documents quote', () => {
  it('every document names the demo snapshot and no other', () => {
    const { id } = demo.reader.snapshot();
    expect(id).toBe(DEMO_SNAPSHOT_ID);
    expect(readme).toContain(`${id}.habitat`);
    expect(reference).toContain(`${id}.habitat`);
    expect(architecture).toContain(code(id));
    for (const path of DOC_FILES) {
      const text = readRepoFile(path);
      for (const match of text.matchAll(/\bsnapshot ([0-9a-f]{12})\b/g)) {
        expect(match[1], `${path} quotes snapshot ${match[1] ?? ''}`).toBe(id.slice(0, 12));
      }
      // A snapshot file is named by its whole id.
      for (const match of text.matchAll(/\b([0-9a-f]{64})\.habitat\b/g)) {
        expect(match[1], `${path} names the file of another snapshot`).toBe(id);
      }
    }
  });

  it('ARCHITECTURE: the manifest, its digest and its encoded size', () => {
    const { manifest } = demo.reader.snapshot();
    expect(architecture).toContain(`"metricMapHash": "${manifest.metricMapHash}"`);
    expect(architecture).toContain(`"recordsDigest": "${manifest.recordsDigest}"`);
    let total = 0;
    for (const [kind, count] of manifest.counts) {
      expect(architecture).toContain(`["${kind}", ${String(count)}]`);
      total += count;
    }
    expect(oneLine(architecture)).toContain(`the ${formatCount(total)} record ids`);
    const bytes = encodeManifest(manifest).length;
    expect(oneLine(architecture)).toContain(`in ${String(bytes)} bytes`);
  });

  it('ARCHITECTURE: the slot, filing and assertion behind one value, with their encoded sizes', () => {
    const key: PeriodKey = {
      entity: 'sec:cik:0000320193' as EntityKey,
      concept: 'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax' as ConceptId,
      unit: 'USD',
      period: { by: 'label', label: { fiscalYear: 2023, periodClass: 'FY' } },
    };
    const head = demo.reader.head(key, 'latest')?.head;
    expect(head).toBeDefined();
    if (head === undefined) {
      return;
    }
    const drafts: Draft[] = [
      { kind: 'slot', record: head.slot },
      { kind: 'filing', record: head.filing },
      { kind: 'assertion', record: head.assertion },
    ];
    const ids = [head.slot.id, head.filing.id, head.assertion.id];
    const rows = tableRows(architecture);
    drafts.forEach((draft, i) => {
      expect(recordIdOf(draft)).toBe(ids[i]);
      expect(rows).toContainEqual([
        draft.kind,
        String(encodeDraft(draft).length),
        code(ids[i] ?? ''),
      ]);
    });
    expect(architecture).toContain(`"id": "${head.assertion.id}"`);
  });

  it('ARCHITECTURE: what habitat demo prints, without the two lines that hold local paths', () => {
    const printed = demoOutput
      .split('\n')
      .filter((line) => !line.startsWith('file ') && !line.startsWith('serve it with: '))
      .join('\n')
      .trim();
    expect(architecture).toContain(printed);
  });
});

describe('benchmark output the documents quote', () => {
  // The MCP client behind the habitat arm times its requests with Date.now, which the test guard
  // blocks in this process.
  beforeEach(() => {
    vi.stubGlobal('Date', FixedDate);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('BENCHMARK: what generating the development set prints, and a question from it', async () => {
    const out = join(scratch.path, 'dev.json');
    const made = await habitat([
      'bench',
      'tasks',
      '--snapshot',
      snapshotPath,
      '--seed',
      'dev-1',
      '--blobs',
      FIXTURE_BLOBS,
      '--out',
      out,
    ]);
    expect(made.err).toBe('');
    expect(benchmark).toContain(made.out.split('\nwrote ')[0] ?? 'none');
    const set = JSON.parse(readRepoFile('bench/tasks/dev.json')) as {
      tasks: { id: string; question: string }[];
    };
    const quoted = oneLine(benchmark.replace(/^> ?/gm, ''));
    const question = set.tasks.find((task) => task.id === 'lookup-05')?.question ?? 'none';
    expect(quoted).toContain(question);
  }, 60_000);

  it('BENCHMARK: the first lines of the dry run, and the estimate table', async () => {
    const base = ['bench', 'run', '--tasks', DEV_TASKS, '--snapshot', snapshotPath];
    const dry = await habitat([...base, '--dry', '--out', join(scratch.path, 'dry')]);
    expect(dry.err).toBe('');
    for (const line of dry.out.split('\n').slice(0, 2)) {
      expect(benchmark).toContain(line);
    }
    const estimate = await habitat([...base, '--estimate']);
    expect(estimate.err).toBe('');
    const quoted = tableRows(benchmark);
    const printed = tableRows(estimate.out);
    expect(printed.length).toBe(4);
    for (const row of printed) {
      expect(quoted).toContainEqual(row);
    }
    const total = /^Estimated total: .+$/m.exec(estimate.out)?.[0] ?? 'none';
    expect(benchmark).toContain(total);
    // Without --search-result-tokens the browse arm's bound is unknown, so no reservation is shown.
    expect(estimate.out).not.toContain('First-request reservation');
  }, 120_000);

  it('BENCHMARK: the first-request reservations, and the refusal of a cap below them', async () => {
    const base = ['bench', 'run', '--tasks', DEV_TASKS, '--snapshot', snapshotPath];
    const bounds = ['--search-result-tokens', '20000'];
    const estimate = await habitat([...base, '--estimate', ...bounds]);
    expect(estimate.err).toBe('');
    const lines = estimate.out.trimEnd().split('\n').slice(-2);
    expect(lines[0]).toMatch(/^First-request reservation, /);
    expect(lines[1]).toMatch(/^A live run needs --budget /);
    expect(benchmark).toContain(lines.join('\n'));
    expect(oneLine(benchmark)).toContain(
      `with \`${bounds.join(' ')}\` and the default \`--fetch-tokens\``,
    );

    const out = join(scratch.path, 'refused');
    const refused = await habitat([...base, '--out', out, '--budget', '3', ...bounds]);
    expect(refused.code).toBe(2);
    expect(refused.out).toBe('');
    expect(refused.err.trimEnd().split('\n')).toHaveLength(1);
    expect(benchmark).toContain(refused.err.trimEnd());
    expect(oneLine(benchmark)).toContain('with exit status 2 and one line. With `--budget 3`');
    expect(existsSync(out)).toBe(false);
  }, 120_000);
});

describe('constants the documents state', () => {
  const seconds = (ms: number): string => String(ms / 1000);

  it('README', () => {
    const engines = (JSON.parse(readRepoFile('package.json')) as { engines: { node: string } })
      .engines.node;
    const minimum = /^>=(\d+\.\d+)\.0$/.exec(engines)?.[1] ?? 'unknown';
    expect(oneLine(readme)).toContain(`With Node ${minimum} or later`);
  });

  it('docs/REFERENCE.md', () => {
    const text = oneLine(reference);
    expect(text).toContain(`at most ${String(MAX_FACT_CELLS)} cells`);
    const spans = new Set(inlineCode(reference));
    for (const name of [...COVERAGE_CODES, ...IN_COVERAGE_CODES]) {
      expect(spans, `the reference does not name ${name}`).toContain(name);
    }
    const companies = readRepoFile('corpus/companies.txt')
      .split('\n')
      .filter((line) => /^\d+$/.test(line.trim()));
    expect(text).toContain(`lists ${String(companies.length)} companies`);
  });

  it('docs/LIMITS.md', () => {
    expect(oneLine(limits)).toContain(`${String(METRICS.length)} plain names`);
    // The Cache-Control values the limits quote are the ones the server sends.
    const spans = new Set(inlineCode(limits));
    for (const value of [PINNED_CACHE_CONTROL, UNPINNED_CACHE_CONTROL, NO_STORE]) {
      expect(spans, `the limits do not quote ${value}`).toContain(value);
    }
  });

  it('docs/ARCHITECTURE.md', () => {
    const text = oneLine(architecture);
    const spans = new Set(inlineCode(architecture));
    for (const kind of RECORD_KINDS) {
      expect(spans, `the identity fields of ${kind}`).toContain(IDENTITY_FIELDS[kind].join(', '));
    }
    expect(text).toContain(`at most ${String(CHUNK_TOKEN_LIMIT)} estimated tokens`);
    expect(text).toContain(`more than ${String(DATE_TOLERANCE_DAYS)} days`);
  });

  it('docs/BENCHMARK.md', () => {
    const text = oneLine(benchmark);
    expect(text).toContain(`\`max_tokens\` ${formatCount(PROTOCOL_MAX_TOKENS)} per request`);
    expect(text).toContain(
      `${String(PROTOCOL_MAX_RETRIES)} retries and a timeout of ${seconds(PROTOCOL_TIMEOUT_MS)} s`,
    );
    expect(text).toContain(
      `${String(PROTOCOL_LIMITS.requests)} model requests, ${seconds(PROTOCOL_LIMITS.wallMs)} s ` +
        `of wall-clock time and ${formatCount(PROTOCOL_LIMITS.inputTokens)} cumulative input tokens`,
    );
    expect(text).toContain(
      `limited to ${String(BROWSE_SEARCH_MAX_USES)} uses per request and fetch to ` +
        String(BROWSE_FETCH_MAX_USES),
    );
    const spans = new Set(inlineCode(benchmark));
    for (const domain of BROWSE_BLOCKED_DOMAINS) {
      expect(spans, `the blocked domain ${domain}`).toContain(domain);
    }
    expect(spans).toContain(DEFAULT_MODEL);
    expect(text).toContain(`over ${formatCount(PROTOCOL_BOOTSTRAP.replicates)} replicates`);
    expect(text).toContain(`at most ${String(REGULATION_WINDOW_DAYS)} days`);
  });

  it('DESIGN.md', () => {
    const text = oneLine(design);
    // The golden file holds the tools/list result and a final newline.
    const listBytes = Buffer.byteLength(readRepoFile('src/mcp/tools-list.golden.txt'), 'utf8') - 1;
    expect(text).toContain(`${formatCount(listBytes)} bytes for the full result`);
    const shown = (
      JSON.parse(readRepoFile('bench/results/footprint.json')) as {
        results: { toolDefinitionBytes: number; toolDefinitionTokens: number };
      }
    ).results;
    expect(text).toContain(
      `${formatCount(shown.toolDefinitionBytes)} bytes (an estimated ` +
        `${formatCount(shown.toolDefinitionTokens)} tokens)`,
    );
    expect(text).toContain(`more than ${String(DATE_TOLERANCE_DAYS)} days apart`);
  });

  it('NOTICE', () => {
    const text = oneLine(readRepoFile('NOTICE'));
    const rate = (host: string): string =>
      String(DEFAULT_HOST_RATES.find((entry) => entry.host === host)?.perSecond ?? 0);
    expect(text).toContain(`${rate('sec.gov')} requests a second across sec.gov`);
    expect(text).toContain(`${rate('ecfr.gov')} request a second to ecfr.gov`);
  });
});
