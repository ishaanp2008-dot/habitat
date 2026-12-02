import { describe, expect, it } from 'vitest';
import type { TrialRecord } from '../contracts/bench.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import { estimateRun, renderEstimate } from './estimate.ts';

function record(
  arm: TrialRecord['arm'],
  cost: number,
  input: number,
  requests: number,
): TrialRecord {
  return {
    task: 'syn',
    arm,
    trial: 1,
    model: 'scripted',
    outcome: 'abstained',
    submission: null,
    citationMatch: false,
    usage: { ...ZERO_USAGE, inputTokens: input, outputTokens: 10 },
    costMicroUsd: cost,
    requests,
    toolCalls: [],
    timing: { totalMs: 1, modelMs: 1, toolMs: 0 },
    errorCode: null,
  };
}

describe('estimateRun', () => {
  it('scales each arm mean cost per dry trial to the planned trials, rounding up', () => {
    const dry = [
      record('habitat', 100, 1000, 2),
      record('habitat', 201, 2001, 2),
      record('closed', 7, 50, 1),
    ];
    const estimate = estimateRun(dry, 'm', ['habitat', 'closed', 'browse'], 10, 3);
    expect(estimate.arms).toEqual([
      {
        arm: 'habitat',
        trials: 30,
        dryTrials: 2,
        requests: 2,
        promptTokens: 1501,
        outputTokens: 10,
        costMicroUsd: 4515,
      },
      {
        arm: 'closed',
        trials: 30,
        dryTrials: 1,
        requests: 1,
        promptTokens: 50,
        outputTokens: 10,
        costMicroUsd: 210,
      },
      {
        arm: 'browse',
        trials: 30,
        dryTrials: 0,
        requests: 0,
        promptTokens: 0,
        outputTokens: 0,
        costMicroUsd: 0,
      },
    ]);
    expect(estimate.totalMicroUsd).toBe(4725);
  });

  it('is rendered labelled as an estimate, with the cap when there is one', () => {
    const estimate = estimateRun([record('closed', 1500, 10, 1)], 'm', ['closed'], 2, 1);
    const text = renderEstimate(estimate, 5_000_000);
    expect(text).toMatch(/^Estimate, not a measurement: /);
    expect(text).toContain('| closed | 2 | 1 | 1 | 10 | 10 | $0.0030 |');
    expect(text).toContain('Estimated total: $0.0030.');
    expect(text).toContain('Spending cap: $5.00');
    expect(renderEstimate(estimate, null)).not.toContain('Spending cap');
  });

  it('says the real spend can fall on either side of it', () => {
    // The committed paid run cost less than its estimate in the habitat arm and more in the others.
    const text = renderEstimate(estimateRun([], 'm', ['closed'], 1, 1), null);
    expect(text).toContain('which raises the real spend');
    expect(text).toContain('at the uncached rate');
    expect(text).toContain('which lowers it');
    expect(text).not.toContain('will be higher');
  });
});
