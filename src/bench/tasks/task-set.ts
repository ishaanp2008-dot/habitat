import { z } from 'zod';
import { BENCH_CANARY, taskSchema, type Task } from '../../contracts/bench.ts';
import type { HabitatError } from '../../contracts/errors.ts';
import { err, ok, type Result } from '../../core/result.ts';

/** The version of the task generator's rules; it changes whenever the same inputs would give other tasks. */
export const TASK_GENERATOR_VERSION = 1;

/**
 * A generated task whose gold the independent reader and the index answered differently, so it
 * was left out. `cells` names each value read, `gold` and `index` what each side gave for it
 * (`none` when a side had no value), and `reason` the reader's refusal when there was one.
 */
export interface Disagreement {
  readonly family: string;
  readonly question: string;
  readonly cells: readonly DisagreementCell[];
}

/** One value of a dropped task as the two sides read it. */
export interface DisagreementCell {
  readonly cell: string;
  readonly gold: string;
  readonly index: string;
}

/**
 * A task file: the tasks with the canary, the seed and snapshot they were generated from, the
 * snapshot's published date (the "on or before" date fact questions name), the generator version,
 * and every candidate left out because its two gold readings disagreed.
 */
export interface TaskSet {
  readonly canary: typeof BENCH_CANARY;
  readonly seed: string;
  readonly snapshot: string;
  readonly published: string | null;
  readonly generator: number;
  readonly tasks: readonly Task[];
  readonly disagreements: readonly Disagreement[];
}

const disagreementSchema = z.strictObject({
  family: z.string(),
  question: z.string(),
  cells: z.array(z.strictObject({ cell: z.string(), gold: z.string(), index: z.string() })),
});

const taskSetSchema = z.strictObject({
  canary: z.literal(BENCH_CANARY),
  seed: z.string().min(1),
  snapshot: z.string().regex(/^[0-9a-f]{64}$/),
  published: z.string().nullable(),
  generator: z.int().min(1),
  tasks: z.array(taskSchema),
  disagreements: z.array(disagreementSchema),
});

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

function parseLines(text: string, path: string): Result<Task[], HabitatError> {
  const tasks: Task[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') {
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      json = undefined;
    }
    const task = taskSchema.safeParse(json);
    if (!task.success) {
      return err(
        bad(
          `${path} line ${String(index + 1)} is not a benchmark task; write task files with habitat bench tasks.`,
        ),
      );
    }
    tasks.push(task.data);
  }
  return ok(tasks);
}

/** What a task file holds: its tasks, and its header when it is a generated task set. */
export interface ParsedTaskFile {
  readonly tasks: readonly Task[];
  readonly set: TaskSet | null;
}

/**
 * Reads a task file in either form: a generated task set (one JSON object with a `tasks` array,
 * as `habitat bench tasks` writes) or one JSON task per non-empty line. Fails with `E_BAD_INPUT`
 * naming what is wrong: a task set that does not match its schema (the canary included), a line
 * that is not a task, or task ids that are not distinct.
 */
export function parseTaskFile(text: string, path: string): Result<ParsedTaskFile, HabitatError> {
  let whole: unknown;
  try {
    whole = JSON.parse(text);
  } catch {
    whole = undefined;
  }
  let parsed: ParsedTaskFile;
  if (typeof whole === 'object' && whole !== null && 'tasks' in whole) {
    const set = taskSetSchema.safeParse(whole);
    if (!set.success) {
      const issue = set.error.issues[0];
      const where = issue === undefined ? '' : ` at ${issue.path.join('.')}: ${issue.message}`;
      return err(bad(`${path} is not a valid task set${where}`));
    }
    parsed = { tasks: set.data.tasks, set: set.data };
  } else {
    const lines = parseLines(text, path);
    if (!lines.ok) {
      return lines;
    }
    parsed = { tasks: lines.value, set: null };
  }
  const ids = new Set(parsed.tasks.map((task) => task.id));
  if (ids.size !== parsed.tasks.length) {
    return err(bad(`${path} lists a task id more than once`));
  }
  return ok(parsed);
}
