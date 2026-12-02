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
import { NO_PAID_RUN_BLOCK } from '../../src/bench/report.ts';
import { oneLine, prose, readRepoFile, section, tableRows } from './markdown.ts';

// The README's "Measured" section against the measurement records in bench/results. Each record is
// rendered with the function its `habitat measure` command prints with, so the section must show
// what that command printed for the committed record: a figure edited by hand, or a record
// regenerated without updating the README, fails here.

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

const measured = section(readRepoFile('README.md'), 'Measured');
const machine = machineLine(latency.machine, latency.snapshot);

const rowKey = (cells: readonly string[]): string => cells.join(' | ');
const rowsOf = (text: string): string[] => tableRows(text).map(rowKey);

const numberPattern = /\d+(?:,\d{3})*(?:\.\d+)?/g;
const numbersIn = (text: string): string[] => text.match(numberPattern) ?? [];

describe('the README Measured section', () => {
  it('shows only table rows the measure commands print for the committed records', () => {
    const printed = new Set(Object.values(rendered).flatMap(rowsOf));
    const shown = rowsOf(measured);
    expect(shown.length).toBeGreaterThan(0);
    for (const row of shown) {
      expect(printed, `the README row "${row}" is not what bench/results gives`).toContain(row);
    }
  });

  it('shows every row of the index, footprint and retrieval tables, and the latency summary rows', () => {
    const shown = new Set(rowsOf(measured));
    const summary = (row: string): boolean =>
      row.startsWith('warm | ') || row.includes(' | all | ');
    const required = [
      ...rowsOf(rendered.index),
      ...rowsOf(rendered.footprint),
      ...rowsOf(rendered.retrieval),
      ...rowsOf(rendered.latency).filter(summary),
    ];
    for (const row of required) {
      expect(shown, `the README lacks the row "${row}"`).toContain(row);
    }
  });

  it('names the machine and the snapshot, which every record shares', () => {
    for (const other of records) {
      expect(other.machine).toEqual(latency.machine);
      expect(other.snapshot).toBe(latency.snapshot);
    }
    expect(oneLine(measured)).toContain(machine);
    const tasks = JSON.parse(readRepoFile('bench/tasks/dev.json')) as { snapshot: string };
    expect(tasks.snapshot).toBe(latency.snapshot);
  });

  it('names the command and the record of each measurement', () => {
    for (const name of ['index', 'latency', 'footprint', 'retrieval']) {
      expect(measured).toContain(`npm run habitat -- measure ${name}`);
      expect(measured).toContain(`bench/results/${name}.json`);
    }
  });

  it('states no number in its prose that the records do not give', () => {
    const settings = [
      latency.settings.requestsPerPass,
      latency.settings.warmPasses,
      footprint.settings.questions,
      retrieval.settings.sentencesPerSection,
      retrieval.settings.k,
      retrieval.results.queries,
    ].map(formatCount);
    const allowed = new Set([...numbersIn(Object.values(rendered).join('\n')), ...settings]);
    // Names that hold digits and are not measurements: the regulation parts of the corpus.
    const names = ['12 CFR Part 1026', '31 CFR Part 1010'];
    let text = oneLine(prose(measured)).replace(machine, ' ');
    for (const name of names) {
      text = text.replaceAll(name, ' ');
    }
    const stated = numbersIn(text.replace(/\d{4}-\d{2}-\d{2}/g, ' '));
    for (const number of stated) {
      expect(allowed, `"${number}" is in the README but in no record`).toContain(number);
    }
  });

  it('says that the agent benchmark has not been run against a paid model', () => {
    expect(oneLine(measured)).toContain('It has not been run against a paid model.');
    expect(oneLine(measured)).toContain(
      'There are therefore no accuracy, cost or latency-per-task results',
    );
    expect(measured).toContain(NO_PAID_RUN_BLOCK.trim());
  });
});

describe('docs/BENCHMARK.md', () => {
  it('opens with the status of the benchmark', () => {
    const status = section(readRepoFile('docs/BENCHMARK.md'), '1. Status');
    expect(oneLine(status)).toContain(
      '**Built, exercised end to end with a scripted model, not yet run against a paid model.**',
    );
    expect(oneLine(status)).toContain('There are no results.');
  });
});
