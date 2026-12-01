import type { ArmName } from '../contracts/bench.ts';
import { createRng } from '../core/rng.ts';

/** One trial to run: a task, an arm and a trial number from 1. */
export interface TrialUnit {
  readonly task: string;
  readonly arm: ArmName;
  readonly trial: number;
}

/** A stable text key for a unit, used to match records to the plan. */
export function unitKey(unit: TrialUnit): string {
  return JSON.stringify([unit.task, unit.arm, unit.trial]);
}

/**
 * The run order as blocks. A block is one task run in every arm and every trial; blocks come in
 * an order shuffled by `seed`, and within block `b` the arms of trial `t` are rotated by
 * `b + t - 1` places, so no arm always runs first. The same inputs always give the same plan.
 * Throws a RangeError unless `trials` is a positive integer, there is at least one arm, and task
 * ids and arms are each distinct.
 */
export function planBlocks(
  tasks: readonly string[],
  arms: readonly ArmName[],
  trials: number,
  seed: string,
): readonly (readonly TrialUnit[])[] {
  if (!Number.isSafeInteger(trials) || trials < 1) {
    throw new RangeError(`trials must be a positive integer: ${String(trials)}`);
  }
  if (arms.length === 0 || new Set(arms).size !== arms.length) {
    throw new RangeError('arms must be distinct and not empty');
  }
  if (new Set(tasks).size !== tasks.length) {
    throw new RangeError('task ids must be distinct');
  }
  const order = createRng(seed).fork('blocks').shuffle(tasks);
  return order.map((task, block) => {
    const units: TrialUnit[] = [];
    for (let trial = 1; trial <= trials; trial++) {
      const shift = (block + trial - 1) % arms.length;
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(i + shift) % arms.length];
        if (arm !== undefined) {
          units.push({ task, arm, trial });
        }
      }
    }
    return units;
  });
}
