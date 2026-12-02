import { describe, expect, it } from 'vitest';
import {
  ARM_NAMES,
  BENCH_CANARY,
  type ArmName,
  type Outcome,
  type Task,
  type TrialRecord,
} from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import {
  detailOf,
  renderDetail,
  splitCost,
  taskKind,
  type DetailOptions,
} from './report-detail.ts';
import type { ReportOptions } from './report.ts';

// Synthetic tasks: the questions and gold values describe no real company.
const secTask = (id: string): Task => ({
  id,
  family: 'lookup',
  question: `Synthetic question ${id}`,
  answerKind: 'number',
  tolerance: '0',
  gold: { kind: 'number', value: '1', unit: 'USD', evidence: ['0000000001-23-000010'] },
  canary: BENCH_CANARY,
});

const tasks: readonly Task[] = [
  secTask('lookup-01'),
  secTask('lookup-02'),
  {
    id: 'regulation-01',
    family: 'lookup',
    question: 'Synthetic regulation question',
    answerKind: 'date',
    tolerance: null,
    gold: { kind: 'date', value: '2020-01-01', evidence: ['99 CFR 1.1'] },
    canary: BENCH_CANARY,
  },
  {
    id: 'unanswerable-future-01',
    family: 'unanswerable',
    question: 'Synthetic question about a year not yet ended',
    answerKind: 'not_found',
    tolerance: null,
    gold: { kind: 'not_found', reason: 'synthetic' },
    canary: BENCH_CANARY,
  },
];

const number: SubmitAnswer = { kind: 'number', value: '1', citations: [] };
const notFound: SubmitAnswer = { kind: 'not_found', value: '', citations: [] };

function rec(
  task: string,
  arm: ArmName,
  trial: number,
  outcome: Outcome,
  more: Partial<TrialRecord> = {},
): TrialRecord {
  const submitted = outcome !== 'no_submission' && outcome !== 'limit_hit' && outcome !== 'error';
  return {
    task,
    arm,
    trial,
    model: 'scripted',
    outcome,
    submission: !submitted ? null : outcome === 'abstained' ? notFound : number,
    citationMatch: false,
    usage: ZERO_USAGE,
    costMicroUsd: { habitat: 1000, browse: 3000, closed: 500 }[arm],
    requests: 1,
    toolCalls: submitted
      ? [
          ...(arm === 'habitat' ? ([['habitat_facts', 1]] as const) : []),
          ['submit_answer', 1] as const,
        ]
      : [],
    timing: { totalMs: 0, modelMs: 0, toolMs: 0 },
    errorCode: null,
    ...more,
  };
}

const searched = (outcome: Outcome, citationMatch: boolean, trial: number): TrialRecord =>
  rec('lookup-01', 'browse', trial, outcome, {
    citationMatch,
    costMicroUsd: 25_000,
    usage: { ...ZERO_USAGE, webSearchRequests: 2 },
    toolCalls: [
      ['submit_answer', 1],
      ['web_search', 2],
    ],
  });

const records: TrialRecord[] = [
  rec('lookup-01', 'habitat', 1, 'correct', { citationMatch: true }),
  rec('lookup-01', 'habitat', 2, 'correct', { citationMatch: true }),
  searched('correct', false, 1),
  searched('wrong', true, 2),
  rec('lookup-01', 'closed', 1, 'correct'),
  rec('lookup-01', 'closed', 2, 'correct'),
  rec('lookup-02', 'habitat', 1, 'correct', { citationMatch: true }),
  rec('lookup-02', 'habitat', 2, 'correct'),
  rec('lookup-02', 'browse', 1, 'abstained'),
  rec('lookup-02', 'browse', 2, 'no_submission'),
  rec('lookup-02', 'closed', 1, 'correct', { citationMatch: true }),
  rec('lookup-02', 'closed', 2, 'wrong'),
  ...ARM_NAMES.flatMap((arm) => [
    rec('regulation-01', arm, 1, arm === 'closed' ? 'wrong' : 'correct'),
    rec('regulation-01', arm, 2, arm === 'closed' ? 'wrong' : 'correct'),
    rec('unanswerable-future-01', arm, 1, 'abstained'),
    rec('unanswerable-future-01', arm, 2, arm === 'browse' ? 'answered' : 'abstained'),
  ]),
];

const options: ReportOptions = { arms: ARM_NAMES, trials: 2, seed: 'detail-seed', dryRun: false };
const extras: DetailOptions = {
  webSearchPerThousandMicroUsd: 10_000_000,
  pricesAsOf: '2026-12-01',
  transcripts: null,
};

const detail = detailOf(records, tasks, options, extras);

describe('task kinds', () => {
  it('are the id without its number, or the family for an id without one', () => {
    expect(tasks.map(taskKind)).toEqual(['lookup', 'lookup', 'regulation', 'unanswerable-future']);
    expect(taskKind({ ...secTask('x'), id: 'syn-a' })).toBe('lookup');
  });
});

describe('the detailed report', () => {
  it('is null without records', () => {
    expect(detailOf([], tasks, options, extras)).toBeNull();
  });

  it('counts outcomes by kind, keeping unanswerable kinds apart', () => {
    expect(detail?.kinds).toEqual([
      {
        kind: 'lookup',
        families: ['lookup'],
        answerable: true,
        tasks: 2,
        arms: [
          { count: 4, of: 4 },
          { count: 1, of: 4 },
          { count: 3, of: 4 },
        ],
      },
      {
        kind: 'regulation',
        families: ['lookup'],
        answerable: true,
        tasks: 1,
        arms: [
          { count: 2, of: 2 },
          { count: 2, of: 2 },
          { count: 0, of: 2 },
        ],
      },
      {
        kind: 'unanswerable-future',
        families: ['unanswerable'],
        answerable: false,
        tasks: 1,
        arms: [
          { count: 2, of: 2 },
          { count: 1, of: 2 },
          { count: 2, of: 2 },
        ],
      },
    ]);
  });

  it('marks the tasks the closed arm always answered, and counts the control for memory', () => {
    expect(detail?.tasks.map((row) => [row.task, row.closedAllCorrect])).toEqual([
      ['lookup-01', true],
      ['lookup-02', false],
      ['regulation-01', false],
      ['unanswerable-future-01', null],
    ]);
    // lookup-02 (closed 1 of 2) and regulation-01 (0 of 2) are not majorities.
    expect(detail?.memory).toEqual({
      answerableTasks: 3,
      closedAllCorrect: 1,
      mostTrialsCorrect: 1,
      tasks: 2,
      arms: [
        { count: 4, of: 4 },
        { count: 2, of: 4 },
        { count: 1, of: 4 },
      ],
    });
  });

  it('counts citations of answers on SEC fact tasks only, leaving out not_found', () => {
    expect(detail?.secFactTasks).toBe(2);
    expect(detail?.citations).toEqual([
      { answers: 4, cited: 3, correct: 4, correctCited: 3 },
      { answers: 2, cited: 1, correct: 1, correctCited: 0 },
      { answers: 4, cited: 1, correct: 3, correctCited: 1 },
    ]);
  });

  it('counts tool calls per arm and the trials that used no tool but submit_answer', () => {
    expect(detail?.tools).toEqual([
      { arm: 'habitat', tool: 'habitat_facts', calls: 8, trials: 8 },
      { arm: 'habitat', tool: 'submit_answer', calls: 8, trials: 8 },
      { arm: 'browse', tool: 'submit_answer', calls: 7, trials: 8 },
      { arm: 'browse', tool: 'web_search', calls: 4, trials: 8 },
      { arm: 'closed', tool: 'submit_answer', calls: 8, trials: 8 },
    ]);
    expect(detail?.toolFree).toEqual([
      { count: 0, of: 8 },
      { count: 6, of: 8 },
      { count: 8, of: 8 },
    ]);
  });

  it('splits cost into token cost and search fees that add up to the recorded cost', () => {
    expect(detail?.cost).toEqual([
      {
        label: 'habitat',
        recordedMicroUsd: 8000,
        searches: 0,
        answerableMicroUsd: 6000,
        correct: 6,
      },
      {
        label: 'browse',
        recordedMicroUsd: 68_000,
        searches: 4,
        answerableMicroUsd: 62_000,
        correct: 3,
      },
      {
        label: 'closed',
        recordedMicroUsd: 4000,
        searches: 0,
        answerableMicroUsd: 3000,
        correct: 3,
      },
      {
        label: 'all arms',
        recordedMicroUsd: 80_000,
        searches: 4,
        answerableMicroUsd: 71_000,
        correct: 12,
      },
    ]);
    // A fee that is not a whole number of micro-dollars per search still splits exactly.
    for (const fee of [10_000_000, 12_345, 0]) {
      const { fees, tokens } = splitCost(68_000, 4, fee);
      expect(fees + tokens).toBe(68_000_000n);
      expect(fees).toBe(4n * BigInt(fee));
    }
  });

  it('renders every section in a fixed format', () => {
    if (detail === null) {
      throw new Error('no detail');
    }
    const text = renderDetail(detail);
    expect(text).toBe(renderDetail(detail));
    for (const expected of [
      '| lookup | lookup | 2 | 4 of 4 | 1 of 4 | 3 of 4 |',
      '| regulation | lookup | 1 | 2 of 2 | 2 of 2 | 0 of 2 |',
      '| unanswerable-future | unanswerable | 1 | 2 of 2 | 1 of 2 | 2 of 2 |',
      '| lookup-01 | lookup | correct | 2 of 2 | 1 of 2 | 2 of 2 | yes |',
      '| unanswerable-future-01 | unanswerable-future | abstained | 2 of 2 | 1 of 2 | 2 of 2 | n/a |',
      'Answerable tasks the closed arm answered correctly in every trial: 1 of 3.',
      'Control for answers known from memory: the answerable tasks the closed arm did not ' +
        'answer correctly in a majority of its trials (at most 1 of 2) are 2 of 3. Correct ' +
        'trials on them: habitat 4 of 4, browse 2 of 4, closed 1 of 4.',
      '| browse | 2 | 1 | 1 | 0 |',
      'SEC fact tasks are the 2 answerable tasks',
      '| browse | web_search | 4 | 0.50 |',
      'Trials that called no tool other than submit_answer: habitat 0 of 8, browse 6 of 8, ' +
        'closed 8 of 8.',
      'This run folder has no transcripts folder, so tool errors and fetched hosts are not counted.',
      '| browse | $0.0680 | $0.0280 | 4 | $0.0400 | 3 | $0.0207 |',
      '| all arms | $0.0800 | $0.0400 | 4 | $0.0400 | 12 | $0.0059 |',
      'their fee is $10.00 per 1,000 searches, from the price table dated 2026-12-01.',
    ]) {
      expect(text).toContain(expected);
    }
    expect(text.indexOf('Unanswerable kinds, kept apart')).toBeLessThan(
      text.indexOf('| unanswerable-future | unanswerable |'),
    );
  });

  it('prints the transcript counts, and labels a dry run cost as estimated', () => {
    const files = [
      {
        name: 'lookup-01.browse.1.1.jsonl',
        text:
          `${JSON.stringify({ kind: 'tool_call', atMs: 0, turn: 1, name: 'web_fetch', input: { url: 'https://www.example.gov/x' } })}\n` +
          `${JSON.stringify({ kind: 'tool_result', atMs: 0, turn: 1, name: 'web_fetch', isError: true, text: 'too_many_requests' })}\n` +
          '{"kind":',
      },
    ];
    const dry = detailOf(
      records,
      tasks,
      { ...options, dryRun: true },
      { ...extras, transcripts: files },
    );
    if (dry === null) {
      throw new Error('no detail');
    }
    const text = renderDetail(dry);
    expect(text).toContain(
      'Read from the last transcript of each counted trial: 1 of 24 trials have one. One torn ' +
        'last line was skipped.',
    );
    expect(text).toContain('| browse | web_fetch | too_many_requests | 1 |');
    expect(text).toContain('| browse | www.example.gov | 1 |');
    expect(text).toContain('| Arm | Estimated cost | Token cost |');
  });

  it('leaves out the closed column and the control when the closed arm did not run', () => {
    const two = detailOf(
      records.filter((r) => r.arm !== 'closed'),
      tasks,
      { ...options, arms: ['habitat', 'browse'] },
      extras,
    );
    expect(two?.memory).toBeNull();
    const text = two === null ? '' : renderDetail(two);
    expect(text).not.toContain('Closed all correct');
    expect(text).not.toContain('Control for answers known from memory');
  });
});
