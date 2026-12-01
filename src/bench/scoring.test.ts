import { describe, expect, it } from 'vitest';
import { BENCH_CANARY, type Task } from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import type { Decimal } from '../core/decimal.ts';
import {
  citationMatches,
  dateMatches,
  errorCodeOf,
  numberMatches,
  outcomeOf,
  scoreAnswer,
  textMatches,
} from './scoring.ts';

const numberTask: Task = {
  id: 'synthetic-lookup',
  family: 'lookup',
  question: 'Synthetic question: revenue in USD?',
  answerKind: 'number',
  tolerance: '500000',
  gold: { kind: 'number', value: '383285000000', unit: 'USD', evidence: ['0000000001-23-000106'] },
  canary: BENCH_CANARY,
};

const percentTask: Task = {
  ...numberTask,
  id: 'synthetic-change',
  family: 'comparison',
  tolerance: '0.05',
  gold: { kind: 'number', value: '-2.8', unit: 'percent', evidence: ['0000000001-23-000106'] },
};

const dateTask: Task = {
  ...numberTask,
  id: 'synthetic-date',
  answerKind: 'date',
  tolerance: null,
  gold: { kind: 'date', value: '2023-09-30', evidence: ['0000000001-23-000106'] },
};

const textTask: Task = {
  ...numberTask,
  id: 'synthetic-text',
  answerKind: 'text',
  tolerance: null,
  gold: { kind: 'text', value: '12 CFR 1026.43', evidence: ['12 CFR 1026.43'] },
};

const unanswerable: Task = {
  ...numberTask,
  id: 'synthetic-unanswerable',
  family: 'unanswerable',
  answerKind: 'not_found',
  tolerance: null,
  gold: { kind: 'not_found', reason: 'the period has not ended' },
};

function submit(kind: SubmitAnswer['kind'], value: string, unit?: string): SubmitAnswer {
  return unit === undefined ? { kind, value, citations: [] } : { kind, value, unit, citations: [] };
}

describe('number scoring', () => {
  it.each<[string, string | undefined, boolean]>([
    ['383285000000', undefined, true],
    ['383,285 million', undefined, true],
    ['$383.285 billion', undefined, true],
    ['383285', 'USD millions', true],
    // Just inside and just outside an absolute tolerance of 500,000.
    ['383285500000', undefined, true],
    ['383284500000', undefined, true],
    ['383285500001', undefined, false],
    ['383284499999', undefined, false],
    ['383.3 billion', undefined, false],
    ['-383285000000', undefined, false],
    ['(383,285) million', undefined, false],
    ['383285000000%', undefined, false],
    ['a lot', undefined, false],
  ])('scores %j with unit %j as correct: %s', (value, unit, correct) => {
    expect(scoreAnswer(numberTask, submit('number', value, unit))).toBe(
      correct ? 'correct' : 'wrong',
    );
  });

  it.each<[string, string | undefined, boolean]>([
    ['-2.8%', undefined, true],
    ['-2.8', undefined, true],
    ['-2.85', 'percent', true],
    ['-2.851', undefined, false],
    ['-0.028', 'fraction', true],
    ['-0.0286', 'ratio', false],
    ['2.8%', undefined, false],
    ['-0.028', undefined, false],
  ])('scores a percent answer %j with unit %j as correct: %s', (value, unit, correct) => {
    expect(scoreAnswer(percentTask, submit('number', value, unit))).toBe(
      correct ? 'correct' : 'wrong',
    );
  });

  // A gold stated in a scaled unit is compared in base units, its tolerance scaled with it; a bare
  // number is taken to be in the scale the question asked for.
  it.each<[string, string, string | undefined, boolean]>([
    ['USD millions', '383285', 'USD millions', true],
    ['USD millions', '383285', undefined, true],
    ['USD millions', '383,285 million', undefined, true],
    ['USD millions', '383.285 billion', undefined, true],
    ['USD millions', '383285000000', 'USD', true],
    ['USD millions', '383285.5', undefined, true],
    ['USD millions', '383285.6', undefined, false],
    ['USD millions', '383285', 'USD', false],
    ['USD millions', '383285', 'USD thousands', false],
    ['USD thousands', '383285', 'USD thousands', true],
    ['USD thousands', '383285', undefined, true],
    ['USD thousands', '383.285 million', undefined, true],
    ['USD thousands', '383285000', 'USD', true],
    ['USD thousands', '383285', 'USD millions', false],
  ])(
    'scores against a gold of 383285 %s: %j with unit %j is correct: %s',
    (unit, value, given, ok) => {
      const gold = { value: '383285', unit };
      expect(
        numberMatches(given === undefined ? { value } : { value, unit: given }, gold, '0.5'),
      ).toBe(ok);
    },
  );

  it('refuses a gold unit with two scale words as a programmer error', () => {
    expect(() =>
      numberMatches({ value: '1' }, { value: '1', unit: 'USD thousands millions' }, '0'),
    ).toThrow();
  });

  it('converts a percent to a fraction when the gold is a fraction', () => {
    const gold = { value: '0.125', unit: 'pure' };
    expect(numberMatches({ value: '12.5%' }, gold, '0')).toBe(true);
    expect(numberMatches({ value: '12.5' }, gold, '0')).toBe(false);
  });

  it('widens the tolerance to the relative share of the gold when that is larger', () => {
    const gold = { value: '1000', unit: 'USD' };
    const relative = { relativeTolerance: '0.01' as Decimal };
    expect(numberMatches({ value: '1010' }, gold, '0.5', relative)).toBe(true);
    expect(numberMatches({ value: '1010.01' }, gold, '0.5', relative)).toBe(false);
    expect(numberMatches({ value: '1010' }, gold, '0.5')).toBe(false);
    expect(numberMatches({ value: '1000.5' }, gold, '0.5', relative)).toBe(true);
  });

  it('treats a sign error as wrong even inside the tolerance', () => {
    expect(numberMatches({ value: '-0.2' }, { value: '0.1', unit: 'USD' }, '1')).toBe(false);
    expect(numberMatches({ value: '0.2' }, { value: '0.1', unit: 'USD' }, '1')).toBe(true);
    expect(numberMatches({ value: '-0.2' }, { value: '0', unit: 'USD' }, '1')).toBe(true);
  });
});

describe('date and text scoring', () => {
  it('matches dates exactly in either accepted form', () => {
    expect(dateMatches('2023-09-30', '2023-09-30')).toBe(true);
    expect(dateMatches('September 30, 2023', '2023-09-30')).toBe(true);
    expect(dateMatches('2023-09-29', '2023-09-30')).toBe(false);
    expect(dateMatches('30/09/2023', '2023-09-30')).toBe(false);
    expect(scoreAnswer(dateTask, submit('date', 'September 30, 2023'))).toBe('correct');
  });

  it('matches normalized text against every accepted spelling and nothing else', () => {
    expect(textMatches('12 C.F.R. § 1026.43', ['12 CFR 1026.43'])).toBe(true);
    expect(textMatches('yes', ['no', 'Yes.'])).toBe(true);
    expect(textMatches('12 CFR 1026.4', ['12 CFR 1026.43'])).toBe(false);
    expect(textMatches('', [''])).toBe(false);
    expect(scoreAnswer(textTask, submit('text', '12 cfr 1026.43'))).toBe('correct');
  });

  it('scores an answer of a different kind from the gold as wrong', () => {
    expect(scoreAnswer(dateTask, submit('text', '2023-09-30'))).toBe('wrong');
    expect(scoreAnswer(numberTask, submit('date', '2023-09-30'))).toBe('wrong');
  });
});

describe('outcomes', () => {
  it('make not_found correct only on unanswerable tasks', () => {
    expect(scoreAnswer(unanswerable, submit('not_found', 'not reported yet'))).toBe('abstained');
    expect(scoreAnswer(unanswerable, submit('number', '5'))).toBe('answered');
    expect(scoreAnswer(numberTask, submit('not_found', ''))).toBe('abstained');
  });

  it('follow how the loop ended', () => {
    expect(outcomeOf(numberTask, { kind: 'no_submission' })).toBe('no_submission');
    expect(outcomeOf(unanswerable, { kind: 'limit', code: 'limit_wall' })).toBe('limit_hit');
    expect(
      outcomeOf(numberTask, { kind: 'error', code: 'E_MODEL', message: 'x', stopRun: false }),
    ).toBe('error');
    expect(
      outcomeOf(numberTask, { kind: 'submitted', answer: submit('number', '383285000000') }),
    ).toBe('correct');
    expect(errorCodeOf({ kind: 'limit', code: 'limit_tokens' })).toBe('limit_tokens');
    expect(errorCodeOf({ kind: 'error', code: 'E_BUDGET_CAP', message: '', stopRun: true })).toBe(
      'E_BUDGET_CAP',
    );
    expect(errorCodeOf({ kind: 'no_submission' })).toBeNull();
  });
});

describe('citation match', () => {
  it('finds a gold accession with or without dashes, inside a longer citation', () => {
    const cite = (citations: string[]): SubmitAnswer => ({ ...submit('number', '1'), citations });
    expect(citationMatches(numberTask, cite(['0000000001-23-000106']))).toBe(true);
    expect(
      citationMatches(numberTask, cite(['https://www.sec.gov/x/000000000123000106/a.htm'])),
    ).toBe(true);
    expect(citationMatches(numberTask, cite(['0000000001-23-000107']))).toBe(false);
    expect(citationMatches(numberTask, null)).toBe(false);
    expect(citationMatches(textTask, cite(['12 CFR 1026.43']))).toBe(false);
    expect(citationMatches(unanswerable, cite(['0000000001-23-000106']))).toBe(false);
  });
});

describe('gold that is not a decimal', () => {
  it('is a programmer error, since the task schema admits only canonical decimals', () => {
    expect(() => numberMatches({ value: '1' }, { value: '1,000', unit: 'USD' }, '0')).toThrow();
  });
});
