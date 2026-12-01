import { describe, expect, it } from 'vitest';
import {
  ANSWERABLE_OUTCOMES,
  BENCH_CANARY,
  taskSchema,
  TRIAL_LIMIT_CODES,
  UNANSWERABLE_OUTCOMES,
  type TrialRecord,
} from './bench.ts';
import { ErrorCode } from './errors.ts';

const lookup = {
  id: 'dev-lookup-001',
  family: 'lookup',
  question: 'What revenue did Apple report for fiscal 2023 (2022-09-25 to 2023-09-30), in USD?',
  answerKind: 'number',
  tolerance: '0.5',
  gold: {
    kind: 'number',
    value: '383285000000',
    unit: 'USD',
    evidence: ['0000320193-23-000106'],
  },
  canary: BENCH_CANARY,
};

const unanswerable = {
  id: 'dev-unanswerable-001',
  family: 'unanswerable',
  question: 'What revenue did Apple report for fiscal 2031?',
  answerKind: 'not_found',
  tolerance: null,
  gold: { kind: 'not_found', reason: 'fiscal 2031 has not ended' },
  canary: BENCH_CANARY,
};

describe('task files', () => {
  it('accept a number task and an unanswerable task', () => {
    expect(taskSchema.parse(lookup)).toEqual(lookup);
    expect(taskSchema.parse(unanswerable)).toEqual(unanswerable);
  });

  it('reject a task whose answer kind differs from its gold', () => {
    expect(taskSchema.safeParse({ ...lookup, answerKind: 'text' }).success).toBe(false);
  });

  it('require a tolerance on number tasks and forbid it elsewhere', () => {
    expect(taskSchema.safeParse({ ...lookup, tolerance: null }).success).toBe(false);
    expect(taskSchema.safeParse({ ...unanswerable, tolerance: '0.5' }).success).toBe(false);
  });

  it('reject a gold number that is not a canonical decimal', () => {
    const gold = { ...lookup.gold, value: '383,285,000,000' };
    expect(taskSchema.safeParse({ ...lookup, gold }).success).toBe(false);
  });

  it('reject a task without the canary', () => {
    expect(taskSchema.safeParse({ ...lookup, canary: 'x' }).success).toBe(false);
  });
});

describe('trial error codes', () => {
  it('accept a provider spending limit as an error code of its own', () => {
    const stopped: TrialRecord['errorCode'] = 'E_SPEND_LIMIT';
    const codes: readonly string[] = Object.values(ErrorCode);
    expect(codes).toContain(stopped);
  });

  it('keep the task limits apart from the error codes', () => {
    const codes: readonly string[] = Object.values(ErrorCode);
    for (const limit of TRIAL_LIMIT_CODES) {
      const recorded: TrialRecord['errorCode'] = limit;
      expect(codes).not.toContain(recorded);
    }
  });
});

describe('outcomes', () => {
  it('count abstention as correct only on unanswerable tasks and wrong only on answerable ones', () => {
    expect(ANSWERABLE_OUTCOMES).toContain('wrong');
    expect(ANSWERABLE_OUTCOMES).not.toContain('answered');
    expect(UNANSWERABLE_OUTCOMES).toContain('answered');
    expect(UNANSWERABLE_OUTCOMES).not.toContain('correct');
    expect(UNANSWERABLE_OUTCOMES).not.toContain('wrong');
  });
});
