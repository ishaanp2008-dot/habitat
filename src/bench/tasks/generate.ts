import { BENCH_CANARY, type Task } from '../../contracts/bench.ts';
import type { HabitatError } from '../../contracts/errors.ts';
import type { IsoDate } from '../../contracts/ids.ts';
import type { AnswerService } from '../../contracts/service.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { createRng } from '../../core/rng.ts';
import {
  comparisonTasks,
  lookupTasks,
  pointInTimeTasks,
  type FactFamilyContext,
  type TaskDraft,
} from './fact-families.ts';
import { factCells, FactReader } from './fact-reads.ts';
import { regulationTasks, unanswerableTasks } from './other-families.ts';
import { TASK_GENERATOR_VERSION, type Disagreement, type TaskSet } from './task-set.ts';

/**
 * How many tasks of each kind to make. Regulation questions are stored under the contract's
 * `lookup` family, with ids that start `regulation-`.
 */
export interface FamilyCounts {
  readonly lookup: number;
  readonly comparison: number;
  readonly pointInTime: number;
  readonly regulation: number;
  readonly unanswerable: number;
}

/** The mix of the development set: 18 tasks. */
export const DEV_COUNTS: FamilyCounts = {
  lookup: 6,
  comparison: 4,
  pointInTime: 3,
  regulation: 3,
  unanswerable: 2,
};

/** What task generation reads: the snapshot, its answer service and the raw companyfacts texts. */
export interface GenerateInput {
  readonly reader: StoreReader;
  readonly service: AnswerService;
  /** Each company's raw companyfacts text, by CIK, for the independent gold reader. */
  readonly companyFacts: ReadonlyMap<number, string>;
  readonly seed: string;
  readonly counts: FamilyCounts;
}

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

// Numbers each id prefix from 01, keeping only the first task of each question text.
function withIds(drafts: readonly TaskDraft[]): Task[] {
  const seen = new Map<string, number>();
  const questions = new Set<string>();
  const unique = drafts.filter((draft) => {
    const fresh = !questions.has(draft.question);
    questions.add(draft.question);
    return fresh;
  });
  return unique.map(({ idPrefix, ...draft }) => {
    const n = (seen.get(idPrefix) ?? 0) + 1;
    seen.set(idPrefix, n);
    return { id: `${idPrefix}-${String(n).padStart(2, '0')}`, ...draft, canary: BENCH_CANARY };
  });
}

/**
 * Generates a task set from a snapshot, deterministically: the same snapshot, companyfacts files,
 * seed and counts always give the same bytes. Every fact value is read twice, by the index through
 * the answer service and by the independent gold reader from the company's companyfacts file; a
 * candidate whose readings differ is left out and listed in `disagreements`, and gold is the gold
 * reader's value. No question text appears twice in a set. A family with too few candidates
 * yields fewer tasks than asked; the caller
 * compares counts. Fails with `E_BAD_INPUT` when the snapshot holds no published date or no
 * company with a companyfacts file is in the snapshot while fact tasks are asked for.
 */
export function generateTasks(input: GenerateInput): Result<TaskSet, HabitatError> {
  const { reader, service, counts } = input;
  const info = reader.snapshot();
  if (info.published === null) {
    return err(bad('the snapshot holds no records; build one with habitat demo or habitat ingest'));
  }
  const published: IsoDate = info.published;
  const cells = factCells(reader, new Set(input.companyFacts.keys()));
  const factsAsked = counts.lookup + counts.comparison + counts.pointInTime > 0;
  if (factsAsked && cells.length === 0) {
    return err(
      bad('no company in the snapshot has a companyfacts file in the blob folder; pass --blobs'),
    );
  }
  const rng = createRng(input.seed);
  const disagreements: Disagreement[] = [];
  const ctx: FactFamilyContext = {
    reader: new FactReader(service, input.companyFacts),
    cells,
    published,
    disagreements,
  };
  const drafts: TaskDraft[] = [
    ...lookupTasks(ctx, rng.fork('lookup'), counts.lookup),
    ...comparisonTasks(ctx, rng.fork('comparison'), counts.comparison),
    ...pointInTimeTasks(ctx, rng.fork('point_in_time'), counts.pointInTime),
    ...regulationTasks(reader, rng.fork('regulation'), counts.regulation),
    ...unanswerableTasks(reader, service, published, rng.fork('unanswerable'), counts.unanswerable),
  ];
  return ok({
    canary: BENCH_CANARY,
    seed: input.seed,
    snapshot: info.id,
    published,
    generator: TASK_GENERATOR_VERSION,
    tasks: withIds(drafts),
    disagreements,
  });
}
