import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ARM_NAMES } from '../contracts/bench.ts';
import { planBlocks, unitKey } from './schedule.ts';

const tasks = ['t1', 't2', 't3', 't4', 't5'];

describe('the run plan', () => {
  it('runs every task in every arm and trial exactly once, one task per block', () => {
    fc.assert(
      fc.property(fc.string(), fc.integer({ min: 1, max: 4 }), (seed, trials) => {
        const blocks = planBlocks(tasks, ARM_NAMES, trials, seed);
        expect(blocks).toHaveLength(tasks.length);
        const keys = blocks.flat().map(unitKey);
        expect(new Set(keys).size).toBe(tasks.length * ARM_NAMES.length * trials);
        for (const block of blocks) {
          expect(new Set(block.map((unit) => unit.task)).size).toBe(1);
          expect(block).toHaveLength(ARM_NAMES.length * trials);
        }
      }),
    );
  });

  it('is fixed by the seed', () => {
    expect(planBlocks(tasks, ARM_NAMES, 3, 'dev')).toEqual(planBlocks(tasks, ARM_NAMES, 3, 'dev'));
    const orders = new Set(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((seed) =>
        planBlocks(tasks, ARM_NAMES, 1, seed)
          .map((block) => block[0]?.task)
          .join(','),
      ),
    );
    expect(orders.size).toBeGreaterThan(1);
  });

  it('rotates which arm goes first across trials and blocks', () => {
    const blocks = planBlocks(tasks, ARM_NAMES, 3, 'rotation');
    const first = blocks[0] ?? [];
    expect(first.slice(0, 3).map((unit) => unit.arm)).toEqual(['habitat', 'browse', 'closed']);
    expect(first.slice(3, 6).map((unit) => unit.arm)).toEqual(['browse', 'closed', 'habitat']);
    expect(blocks[1]?.[0]?.arm).toBe('browse');
  });

  it('refuses bad plans', () => {
    expect(() => planBlocks(tasks, ARM_NAMES, 0, 's')).toThrow(RangeError);
    expect(() => planBlocks(tasks, [], 1, 's')).toThrow(RangeError);
    expect(() => planBlocks(tasks, ['closed', 'closed'], 1, 's')).toThrow(RangeError);
    expect(() => planBlocks(['t', 't'], ARM_NAMES, 1, 's')).toThrow(RangeError);
  });
});
