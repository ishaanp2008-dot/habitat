import { describe, expect, it } from 'vitest';
import { err, ok } from '../core/result.ts';
import { armsFlag, budgetMicroUsd, fetchTokensFlag, intFlag } from './cli-flags.ts';

describe('benchmark command flags', () => {
  it('reads a budget in dollars as whole micro-dollars', () => {
    expect(budgetMicroUsd('5')).toEqual(ok(5_000_000));
    expect(budgetMicroUsd('2.50')).toEqual(ok(2_500_000));
    expect(budgetMicroUsd('0.000001')).toEqual(ok(1));
    for (const bad of ['0', '-1', '0.0000001', '$5', 'five', '']) {
      expect(budgetMicroUsd(bad).ok).toBe(false);
    }
    expect(budgetMicroUsd('-1')).toEqual(err('--budget must be more than zero, got -1'));
  });

  it('reads whole numbers with a floor and a default', () => {
    expect(intFlag(undefined, 'trials', 3)).toEqual(ok(3));
    expect(intFlag('7', 'trials', 3)).toEqual(ok(7));
    expect(intFlag('0', 'trials', 3)).toEqual(
      err('--trials must be a whole number of at least 1, got 0'),
    );
    expect(intFlag('1.5', 'trials', 3).ok).toBe(false);
  });

  it('reads distinct arms and the fetch caps --fetch-tokens accepts', () => {
    expect(armsFlag(undefined)).toEqual(ok(['habitat', 'browse', 'closed']));
    expect(armsFlag('closed, habitat')).toEqual(ok(['closed', 'habitat']));
    expect(armsFlag('habitat,habitat').ok).toBe(false);
    expect(armsFlag('rawapi').ok).toBe(false);
    expect(fetchTokensFlag(undefined)).toEqual(ok(50000));
    expect(fetchTokensFlag('20000')).toEqual(ok(20000));
    expect(fetchTokensFlag('30000').ok).toBe(false);
  });
});
