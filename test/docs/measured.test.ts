import { describe, expect, it } from 'vitest';
import {
  formatCount,
  machineLine,
  type MeasurementRecord,
} from '../../src/bench/measure/common.ts';
import { renderFootprint, type FootprintResults } from '../../src/bench/measure/footprint.ts';
import { renderIndex, type IndexCounts } from '../../src/bench/measure/index-stats.ts';
import { renderLatency, type LatencyResults } from '../../src/bench/measure/latency.ts';
import { renderRetrieval, type MethodScores } from '../../src/bench/measure/retrieval.ts';
import { numbersIn, oneLine, prose, readRepoFile, section, tableRows } from './markdown.ts';

// The measurements on the demo snapshot against the measurement records in bench/results. Each
// record is rendered with the function its `habitat measure` command prints with, so
// docs/MEASUREMENTS.md must show what that command printed for the committed record, and the
// README's table of headline figures must take each figure from those printed tables: a figure
// edited by hand, or a record regenerated without updating the documents, fails here. The
// benchmark results have their own section, which results.test.ts holds to the committed run
// folder.

interface IndexResults extends IndexCounts {
  readonly snapshotBytes: number;
  readonly buildMs: number;
  readonly verifyMs: number;
}

interface RetrievalResults {
  readonly queries: number;
  readonly methods: readonly MethodScores[];
  readonly denseMissing: string | null;
}

function record<Settings, Results>(name: string): MeasurementRecord<Settings, Results> {
  return JSON.parse(readRepoFile(`bench/results/${name}.json`)) as MeasurementRecord<
    Settings,
    Results
  >;
}

const latency = record<{ requestsPerPass: number; warmPasses: number }, LatencyResults>('latency');
const footprint = record<{ questions: number }, FootprintResults>('footprint');
const index = record<{ seq: number }, IndexResults>('index');
const retrieval = record<{ sentencesPerSection: number; k: number }, RetrievalResults>('retrieval');
const records = [latency, footprint, index, retrieval];

const rendered = {
  latency: renderLatency(latency.results),
  footprint: renderFootprint(footprint.results),
  index: renderIndex(index.results, {
    id: index.snapshot,
    path: '',
    bytes: index.results.snapshotBytes,
    seq: index.settings.seq,
    buildMs: index.results.buildMs,
    verifyMs: index.results.verifyMs,
  }),
  retrieval: renderRetrieval(retrieval.results.methods, retrieval.results.denseMissing),
};

const measurements = readRepoFile('docs/MEASUREMENTS.md');
const headline = section(readRepoFile('README.md'), 'Measured on the demo snapshot');
const machine = machineLine(latency.machine, latency.snapshot);

const rowKey = (cells: readonly string[]): string => cells.join(' | ');
const rowsOf = (text: string): string[] => tableRows(text).map(rowKey);

// The numbers a text states in its own words, outside its tables: no date, no machine line and no
// regulation part, whose names hold digits and are not measurements.
function statedNumbers(text: string): string[] {
  let plain = oneLine(prose(text)).replace(machine, ' ');
  for (const name of ['12 CFR Part 1026', '31 CFR Part 1010']) {
    plain = plain.replaceAll(name, ' ');
  }
  return numbersIn(plain.replace(/\d{4}-\d{2}-\d{2}/g, ' '));
}

const settings = [
  latency.settings.requestsPerPass,
  latency.settings.warmPasses,
  footprint.settings.questions,
  retrieval.settings.sentencesPerSection,
  retrieval.settings.k,
  retrieval.results.queries,
].map(formatCount);
const printedNumbers = new Set([...numbersIn(Object.values(rendered).join('\n')), ...settings]);

describe('docs/MEASUREMENTS.md, the measurements on the demo snapshot', () => {
  it('shows only table rows the measure commands print for the committed records', () => {
    const printed = new Set(Object.values(rendered).flatMap(rowsOf));
    const shown = rowsOf(measurements);
    expect(shown.length).toBeGreaterThan(0);
    for (const row of shown) {
      expect(printed, `the row "${row}" is not what bench/results gives`).toContain(row);
    }
  });

  it('shows every row of the index, footprint and retrieval tables, and the latency summary rows', () => {
    const shown = new Set(rowsOf(measurements));
    const summary = (row: string): boolean =>
      row.startsWith('warm | ') || row.includes(' | all | ');
    const required = [
      ...rowsOf(rendered.index),
      ...rowsOf(rendered.footprint),
      ...rowsOf(rendered.retrieval),
      ...rowsOf(rendered.latency).filter(summary),
    ];
    for (const row of required) {
      expect(shown, `the document lacks the row "${row}"`).toContain(row);
    }
  });

  it('names the machine and the snapshot, which every record shares', () => {
    for (const other of records) {
      expect(other.machine).toEqual(latency.machine);
      expect(other.snapshot).toBe(latency.snapshot);
    }
    expect(oneLine(measurements)).toContain(machine);
    const tasks = JSON.parse(readRepoFile('bench/tasks/dev.json')) as { snapshot: string };
    expect(tasks.snapshot).toBe(latency.snapshot);
  });

  it('names the command and the record of each measurement', () => {
    for (const name of ['index', 'latency', 'footprint', 'retrieval']) {
      expect(measurements).toContain(`npm run habitat -- measure ${name}`);
      expect(measurements).toContain(`bench/results/${name}.json`);
    }
  });

  it('states no number in its prose that the records do not give', () => {
    const stated = statedNumbers(measurements);
    expect(stated.length).toBeGreaterThan(4);
    for (const number of stated) {
      expect(printedNumbers, `"${number}" is in the document but in no record`).toContain(number);
    }
  });

  it('holds no benchmark result, which has its own section', () => {
    expect(measurements).not.toContain('| habitat |');
    expect(oneLine(measurements)).toContain('No model is called by any of them.');
  });
});

describe('the README table of headline measurements', () => {
  // A cell of a table a measure command prints: the row that starts with `key`, at `column`.
  const cell = (text: string, key: readonly string[], column: number): string => {
    const row = tableRows(text).find((cells) => key.every((value, i) => cells[i] === value));
    if (row?.[column] === undefined) {
      throw new Error(`no printed row starts with ${key.join(' | ')}`);
    }
    return row[column];
  };
  const perSecond = /^Warm requests per second, [^:]+: ([\d,]+)\.$/m.exec(rendered.latency)?.[1];
  const sources = tableRows(rendered.footprint)
    .filter((cells) => cells[0]?.startsWith('companyfacts JSON of ') === true)
    .map((cells) => cells[1] ?? 'none');

  // Each row with the record its figure is read from, as the README's third column names it.
  const expected: [measure: string, value: string, record: string][] = [
    ['Filed values in the snapshot (assertions)', cell(rendered.index, ['assertion'], 1), 'index'],
    [
      'Periods they describe (period groups)',
      cell(rendered.index, ['period groups (derived)'], 1),
      'index',
    ],
    ['Regulation section versions (passages)', cell(rendered.index, ['passage'], 1), 'index'],
    ['Snapshot file size', `${cell(rendered.index, ['size, bytes'], 1)} bytes`, 'index'],
    ['Snapshot build time', `${cell(rendered.index, ['build time, ms'], 1)} ms`, 'index'],
    ['Snapshot verify time', `${cell(rendered.index, ['verify time, ms'], 1)} ms`, 'index'],
    [
      'Warm request latency, p50 and p95',
      `${cell(rendered.latency, ['warm', 'all'], 3)} ms and ` +
        `${cell(rendered.latency, ['warm', 'all'], 4)} ms`,
      'latency',
    ],
    ['Warm requests per second, one client', perSecond ?? 'none', 'latency'],
    [
      'Compact answer to one fact question, median',
      `${cell(rendered.footprint, ['Habitat compact answer (one fact)'], 1)} estimated tokens`,
      'footprint',
    ],
    [
      'Tool definitions, loaded once per session',
      `${cell(rendered.footprint, ['Habitat tool definitions (once per session)'], 1)} estimated tokens`,
      'footprint',
    ],
    [
      'Source file of one company, cut for the fixtures',
      `${sources.join(' and ')} estimated tokens`,
      'footprint',
    ],
  ];

  it('takes every figure from the table its measure command prints for the committed record', () => {
    expect(sources).toHaveLength(2);
    expect(tableRows(headline)).toEqual([
      ['Measure', 'Value', 'Record'],
      ...expected.map(([measure, value, name]) => [measure, value, `\`${name}.json\``]),
    ]);
    expect(oneLine(headline)).toContain('wrote under `bench/results`');
  });

  it('names the machine, the snapshot and the document that has the full tables', () => {
    expect(oneLine(headline)).toContain(machine);
    expect(headline).toContain('[docs/MEASUREMENTS.md](docs/MEASUREMENTS.md)');
  });

  it('states no number in its prose that the records do not give', () => {
    for (const number of statedNumbers(headline)) {
      expect(printedNumbers, `"${number}" is in the README but in no record`).toContain(number);
    }
  });

  it('holds no benchmark result, which has its own section', () => {
    expect(headline).not.toContain('| habitat |');
    expect(oneLine(headline)).toContain('No model is called by any of them.');
  });
});
