import { describe, expect, it } from 'vitest';
import { BENCH_CANARY, type Task } from '../../contracts/bench.ts';
import { formatJson } from '../json-file.ts';
import { parseTaskFile, TASK_GENERATOR_VERSION, type TaskSet } from './task-set.ts';

// Synthetic tasks: the questions and gold describe no real company.
const task: Task = {
  id: 'syn-1',
  family: 'lookup',
  question: 'Synthetic question: what value, in USD?',
  answerKind: 'number',
  tolerance: '0.5',
  gold: { kind: 'number', value: '10', unit: 'USD', evidence: ['0000000001-23-000010'] },
  canary: BENCH_CANARY,
};

const set: TaskSet = {
  canary: BENCH_CANARY,
  seed: 'syn',
  snapshot: 'a'.repeat(64),
  published: '2026-01-01',
  generator: TASK_GENERATOR_VERSION,
  tasks: [task],
  disagreements: [
    { family: 'lookup', question: 'q', cells: [{ cell: 'c', gold: 'g', index: 'i' }] },
  ],
};

describe('parseTaskFile', () => {
  it('reads a generated task set with its header', () => {
    const parsed = parseTaskFile(formatJson(set), 'set.json');
    expect(parsed.ok && parsed.value.set).toEqual(set);
    expect(parsed.ok && parsed.value.tasks).toEqual([task]);
  });

  it('reads one task per line, with no header', () => {
    const parsed = parseTaskFile(`${JSON.stringify(task)}\n\n`, 'tasks.jsonl');
    expect(parsed.ok && parsed.value).toEqual({ tasks: [task], set: null });
  });

  it('names what is wrong', () => {
    const wrongCanary = parseTaskFile(formatJson({ ...set, canary: 'x' }), 'set.json');
    expect(!wrongCanary.ok && wrongCanary.error.message).toMatch(
      /set\.json is not a valid task set at canary/,
    );
    const twice = parseTaskFile(formatJson({ ...set, tasks: [task, task] }), 'set.json');
    expect(!twice.ok && twice.error.message).toBe(
      'E_BAD_INPUT: set.json lists a task id more than once',
    );
    const line = parseTaskFile('{"id":"x"}\n', 'tasks.jsonl');
    expect(!line.ok && line.error.message).toBe(
      'E_BAD_INPUT: tasks.jsonl line 1 is not a benchmark task; write task files with habitat bench tasks.',
    );
  });
});
