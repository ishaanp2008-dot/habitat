import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TrialRecord } from '../contracts/bench.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import {
  appendRecord,
  latestRecords,
  parseRecords,
  readRecordsFile,
  recordLine,
} from './records.ts';

const record: TrialRecord = {
  task: 'syn-a',
  arm: 'habitat',
  trial: 1,
  model: 'scripted',
  outcome: 'correct',
  submission: { kind: 'number', value: '1000', citations: ['0000000001-23-000010'] },
  citationMatch: true,
  usage: { ...ZERO_USAGE, inputTokens: 10 },
  costMicroUsd: 20,
  requests: 2,
  toolCalls: [['habitat_facts', 1]],
  timing: { totalMs: 5, modelMs: 3, toolMs: 1 },
  errorCode: null,
};

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'habitat-bench-records-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('trial records', () => {
  it('round-trip through a line of JSON', () => {
    expect(parseRecords(recordLine(record))).toEqual([record]);
  });

  it('ignore a torn last line and reject any other bad line', () => {
    expect(parseRecords(`${recordLine(record)}{"task":`)).toEqual([record]);
    expect(() => parseRecords(`{"task":"x"}\n${recordLine(record)}`)).toThrow(/line 1/);
    expect(() =>
      parseRecords(recordLine({ ...record, outcome: 'great' as TrialRecord['outcome'] })),
    ).toThrow();
  });

  it('keep the newest record of a unit', () => {
    const rerun = { ...record, outcome: 'wrong' as const };
    const other = { ...record, arm: 'closed' as const };
    expect(latestRecords([record, other, rerun])).toEqual([rerun, other]);
  });

  it('append one whole line at a time and cut a torn tail before reading', () => {
    const path = join(dir, 'records.jsonl');
    expect(readRecordsFile(path)).toEqual([]);
    appendRecord(path, record);
    writeFileSync(path, `${readFileSync(path, 'utf8')}{"torn":`);
    expect(readRecordsFile(path)).toEqual([record]);
    appendRecord(path, record);
    expect(readFileSync(path, 'utf8')).toBe(recordLine(record) + recordLine(record));
  });
});
