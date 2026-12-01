import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskSchema, type Task } from '../contracts/bench.ts';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import { parseRecords } from '../bench/records.ts';
import { renderReport, summarize } from '../bench/report.ts';
import { RUN_FILES, runConfigSchema } from '../bench/runner.ts';
import {
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
  type Command,
} from './command.ts';

const usage = `Usage: habitat report [--run <dir>]

Prints the benchmark results block for the README. With --run, it is the table of the
run in <dir>: its run.json, the task file run.json names (resolved against the working
directory, and checked against the sha256 run.json holds) and its records.jsonl. Only
tasks with every arm and trial recorded are counted, and a dry run is labelled as one.
Without --run, or when the run has no records yet, it is the fixed "No paid run yet"
block. It reads the run folder and writes nothing.

Options:
  --run <dir>  A run folder written by the benchmark runner.
  -h, --help   Show this message.
`;

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

function readText(path: string, what: string): Result<string, HabitatError> {
  if (!existsSync(path)) {
    return err(bad(`${path} does not exist; pass --run a folder holding a benchmark ${what}`));
  }
  return ok(readFileSync(path, 'utf8'));
}

/**
 * The tasks of a task file: one JSON task per non-empty line. Fails with `E_BAD_INPUT` naming the
 * first line that is not JSON or not a valid task.
 */
export function parseTaskFile(text: string, path: string): Result<Task[], HabitatError> {
  const tasks: Task[] = [];
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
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
      return err(bad(`${path} line ${String(index + 1)} is not a benchmark task`));
    }
    tasks.push(task.data);
  }
  return ok(tasks);
}

/**
 * The results block of the run in `dir`, as `habitat report --run` prints it. Reads only: a torn
 * last records line is ignored, not cut off. Fails with `E_BAD_INPUT` when `run.json` is missing
 * or malformed, the task file is missing, changed since the run (its sha256 differs) or
 * malformed, or a records line is not a trial record.
 */
export function reportRun(io: Pick<CliIo, 'cwd'>, dir: string): Result<string, HabitatError> {
  const configPath = join(dir, RUN_FILES.config);
  const configText = readText(configPath, 'run.json');
  if (!configText.ok) {
    return configText;
  }
  let json: unknown;
  try {
    json = JSON.parse(configText.value);
  } catch {
    json = undefined;
  }
  const config = runConfigSchema.safeParse(json);
  if (!config.success) {
    return err(bad(`${configPath} is not a run configuration`));
  }
  const taskPath = resolvePath(io, config.data.taskFile);
  if (!existsSync(taskPath)) {
    return err(bad(`the task file ${taskPath} named in ${configPath} does not exist`));
  }
  const taskBytes = readFileSync(taskPath);
  if (createHash('sha256').update(taskBytes).digest('hex') !== config.data.taskFileSha256) {
    return err(bad(`${taskPath} changed since the run; restore the task file the run used`));
  }
  const tasks = parseTaskFile(taskBytes.toString('utf8'), taskPath);
  if (!tasks.ok) {
    return tasks;
  }
  const recordsPath = join(dir, RUN_FILES.records);
  const text = existsSync(recordsPath) ? readFileSync(recordsPath, 'utf8') : '';
  let records;
  try {
    records = parseRecords(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return err(bad(`${recordsPath}: ${reason}`));
  }
  const { arms, trials, seed, dryRun } = config.data;
  return ok(renderReport(summarize(records, tasks.value, { arms, trials, seed, dryRun })));
}

/** `habitat report`: print the README results block of a benchmark run, or the no-run block. */
export const reportCommand: Command = {
  name: 'report',
  summary: 'Print the benchmark results block for the README.',
  usage,
  run(argv, io) {
    const parsed = parseFlags({
      args: [...argv],
      options: { run: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
    });
    if (!parsed.ok) {
      return Promise.resolve(reportUsage(io, 'report', parsed.error));
    }
    const { values } = parsed.value;
    if (values.help === true) {
      io.stdout(usage);
      return Promise.resolve(EXIT_OK);
    }
    if (values.run === undefined) {
      io.stdout(renderReport(null));
      return Promise.resolve(EXIT_OK);
    }
    const block = reportRun(io, resolvePath(io, values.run));
    if (!block.ok) {
      return Promise.resolve(reportError(io, block.error));
    }
    io.stdout(block.value);
    return Promise.resolve(EXIT_OK);
  },
};
