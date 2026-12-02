import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ArmName, TrialRecord } from '../contracts/bench.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import { scratchDir } from '../cli/testing.ts';
import {
  parseTranscriptName,
  readTranscriptFiles,
  transcriptCounts,
  type TranscriptFile,
} from './report-transcripts.ts';

function record(task: string, arm: ArmName, trial: number): TrialRecord {
  return {
    task,
    arm,
    trial,
    model: 'scripted',
    outcome: 'correct',
    submission: null,
    citationMatch: false,
    usage: ZERO_USAGE,
    costMicroUsd: 0,
    requests: 1,
    toolCalls: [],
    timing: { totalMs: 0, modelMs: 0, toolMs: 0 },
    errorCode: null,
  };
}

const line = (event: object): string => `${JSON.stringify(event)}\n`;
const start = (task: string, arm: ArmName) => line({ kind: 'start', atMs: 0, task, arm, trial: 1 });
const fetchCall = (url: unknown) =>
  line({ kind: 'tool_call', atMs: 1, turn: 1, name: 'web_fetch', input: { url } });
const result = (name: string, isError: boolean, text: string) =>
  line({ kind: 'tool_result', atMs: 2, turn: 1, name, isError, text });

describe('transcript names', () => {
  it('read the unit and attempt, and nothing else', () => {
    expect(parseTranscriptName('lookup-01.browse.2.3.jsonl')).toEqual({
      task: 'lookup-01',
      arm: 'browse',
      trial: 2,
      attempt: 3,
    });
    expect(parseTranscriptName('lookup-01.other.2.3.jsonl')).toBeNull();
    expect(parseTranscriptName('notes.txt')).toBeNull();
  });
});

describe('transcript counts', () => {
  it('count tool errors by arm, tool and code, and fetched hosts, from the last attempt', () => {
    const files: TranscriptFile[] = [
      {
        name: 't1.browse.1.1.jsonl',
        text: start('t1', 'browse') + fetchCall('https://old.example/a'),
      },
      {
        name: 't1.browse.1.2.jsonl',
        text:
          start('t1', 'browse') +
          fetchCall('https://www.example.gov/a') +
          result('web_fetch', true, 'url_not_in_prior_context') +
          fetchCall('https://www.example.gov/b') +
          result('web_fetch', false, '') +
          fetchCall('not a url') +
          line({ kind: 'tool_call', atMs: 1, turn: 1, name: 'web_fetch', input: {} }),
      },
      {
        name: 't1.habitat.1.1.jsonl',
        text:
          start('t1', 'habitat') +
          result('habitat_facts', true, 'E_BAD_INPUT: habitat_facts: known: expected latest') +
          result('habitat_facts', true, 'E_BAD_INPUT: again') +
          result('habitat_facts', true, 'tool call failed: closed pipe'),
      },
      { name: 't2.closed.1.1.jsonl', text: start('t2', 'closed') },
    ];
    const counted = [
      record('t1', 'browse', 1),
      record('t1', 'habitat', 1),
      record('t9', 'closed', 1),
    ];
    expect(transcriptCounts(files, counted)).toEqual({
      found: 2,
      trials: 3,
      tornLines: 0,
      toolErrors: [
        { arm: 'habitat', tool: 'habitat_facts', code: 'E_BAD_INPUT', count: 2 },
        { arm: 'habitat', tool: 'habitat_facts', code: 'other', count: 1 },
        { arm: 'browse', tool: 'web_fetch', code: 'url_not_in_prior_context', count: 1 },
      ],
      fetchHosts: [
        { arm: 'browse', host: 'www.example.gov', count: 2 },
        { arm: 'browse', host: '(no url)', count: 1 },
        { arm: 'browse', host: '(not a url)', count: 1 },
      ],
    });
  });

  it('skip a torn last line and count it', () => {
    const files = [
      {
        name: 't1.browse.1.1.jsonl',
        text: start('t1', 'browse') + fetchCall('https://a.example/') + '{"kind":"tool_res',
      },
    ];
    const counts = transcriptCounts(files, [record('t1', 'browse', 1)]);
    expect(counts.tornLines).toBe(1);
    expect(counts.fetchHosts).toEqual([{ arm: 'browse', host: 'a.example', count: 1 }]);
  });

  it('refuse a complete line that is not a transcript event', () => {
    const files = [{ name: 't1.browse.1.1.jsonl', text: 'not json\n' }];
    expect(() => transcriptCounts(files, [record('t1', 'browse', 1)])).toThrow(
      'transcript ["t1","browse",1] line 1 is not a transcript event',
    );
  });
});

describe('reading a run folder', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeEach(() => {
    dir = scratchDir('hab-transcripts-');
  });
  afterEach(() => {
    dir.remove();
  });

  it('gives null without a transcripts folder, and the jsonl files by name with one', () => {
    expect(readTranscriptFiles(dir.path)).toBeNull();
    const folder = join(dir.path, 'transcripts');
    mkdirSync(folder);
    writeFileSync(join(folder, 'b.closed.1.1.jsonl'), 'b\n');
    writeFileSync(join(folder, 'a.closed.1.1.jsonl'), 'a\n');
    writeFileSync(join(folder, 'notes.txt'), 'x');
    expect(readTranscriptFiles(dir.path)).toEqual([
      { name: 'a.closed.1.1.jsonl', text: 'a\n' },
      { name: 'b.closed.1.1.jsonl', text: 'b\n' },
    ]);
  });
});
