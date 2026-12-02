import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task, TrialRecord } from '../contracts/bench.ts';
import type { HabitatError } from '../contracts/errors.ts';
import { loadPriceBook } from '../agent/cost.ts';
import { parseTaskFile as parseTaskSet } from '../bench/tasks/task-set.ts';
import { err, ok, type Result } from '../core/result.ts';
import { fileErrorReason } from '../bench/json-file.ts';
import { parseRecords } from '../bench/records.ts';
import {
  renderReport,
  summarize,
  type ReportOptions,
  type ReportSummary,
} from '../bench/report.ts';
import { renderChart } from '../bench/report-chart.ts';
import { detailOf, renderDetail } from '../bench/report-detail.ts';
import { readTranscriptFiles } from '../bench/report-transcripts.ts';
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

/** The repository's price table, which `--prices` replaces. */
const DEFAULT_PRICES = fileURLToPath(new URL('../../bench/prices.json', import.meta.url));

/** Where `habitat report` looks for run folders without `--run`, from the working directory. */
export const RESULTS_DIR = 'bench/results';

/** What `habitat report` prints when no folder under `RESULTS_DIR` holds a run. */
export const NO_RUNS_BLOCK =
  `No run folder under ${RESULTS_DIR} holds a ${RUN_FILES.config}, so there is nothing to ` +
  'report.\n';

/** The part of the help that `habitat report` and `habitat bench report` share. */
export const REPORT_HELP = `The default block is short: one row per arm with accuracy and its interval, the
outcomes on answerable tasks as counts (correct, wrong, abstained, no submission, limit
or error), abstentions on unanswerable tasks, cost, tokens and time; then Habitat minus
browse and Habitat minus closed accuracy, and browse cost over Habitat cost. Only tasks
with every arm and trial recorded are counted, and a dry run is labelled as one.

--detail adds outcomes by kind and by task, a control for answers known from memory,
citations of SEC accessions, tool calls, tool errors and fetched hosts read from the
transcripts, and cost split into token cost and web search fees.

It reads the run folder (run.json; the task file run.json names, resolved against the
working directory and checked against the sha256 run.json holds; records.jsonl; and for
--detail, transcripts/). The same folder and flags always print the same bytes.

--chart <file> also writes the default block's outcomes as one self-contained SVG: a
stacked bar per arm over its answerable trials (correct, wrong, abstained, the rest),
with cost per trial and median time. Its figures come from the summary the printed
block is rendered from, so the same folder always writes the same bytes. Stdout is
unchanged; stderr names the file written. A run with no complete task has no chart and
is refused. Without --chart, nothing is written.`;

const usage = `Usage: habitat report [--run <dir>] [--detail] [--prices <file>] [--chart <file>]

Prints the benchmark results of a run folder as Markdown. Without --run, it reports
every folder under ${RESULTS_DIR} that holds a run.json, in name order, and says so
when there is none.

${REPORT_HELP}

Options:
  --run <dir>      A run folder written by habitat bench run.
  --detail         Add the detailed sections.
  --prices <file>  Price table for the web search fee in --detail (default
                   bench/prices.json).
  --chart <file>   Also write the results chart of the --run folder as SVG.
  -h, --help       Show this message.
`;

/** The flags `habitat report` and `habitat bench report` accept. */
export const REPORT_FLAGS = {
  run: { type: 'string' },
  detail: { type: 'boolean' },
  prices: { type: 'string' },
  chart: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** How a run folder is reported. `prices` is the price table `--detail` reads. */
export interface ReportRunOptions {
  readonly detail: boolean;
  readonly prices?: string;
}

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

function readText(path: string, what: string): Result<string, HabitatError> {
  if (!existsSync(path)) {
    return err(bad(`${path} does not exist; pass --run a folder holding a benchmark ${what}.`));
  }
  return ok(readFileSync(path, 'utf8'));
}

/**
 * The tasks of a task file: a generated task set (as `habitat bench tasks` writes) or one JSON
 * task per non-empty line. Fails with `E_BAD_INPUT` naming what is not a valid task.
 */
function parseTaskFile(text: string, path: string): Result<Task[], HabitatError> {
  const parsed = parseTaskSet(text, path);
  return parsed.ok ? ok([...parsed.value.tasks]) : parsed;
}

/**
 * The results block of the run in `dir`, as `habitat report --run` prints it, followed by the
 * detailed sections when `options.detail` is set. Reads only: a torn last line of records.jsonl
 * or of a transcript is ignored, not cut off. Fails with `E_BAD_INPUT` when `run.json` is missing
 * or malformed, the task file is missing, changed since the run (its sha256 differs) or
 * malformed, a records line is not a trial record, or, with `detail`, the price table cannot be
 * read or a transcript line is not a transcript event.
 */
export function reportRun(
  io: Pick<CliIo, 'cwd'>,
  dir: string,
  options: ReportRunOptions = { detail: false },
): Result<string, HabitatError> {
  const run = readRun(io, dir);
  if (!run.ok) {
    return run;
  }
  const { records, tasks, plan } = run.value;
  return renderRun(run.value, summarize(records, tasks, plan), options);
}

/** The results block of a run, as `reportRun` gives it, and the chart of the same summary. */
export interface ReportWithChart {
  readonly block: string;
  readonly chart: string;
}

/**
 * The results block of the run in `dir`, as `reportRun` gives it, and the SVG chart that
 * `renderChart` draws from the same summary. Fails as `reportRun` fails, and with `E_BAD_INPUT`
 * when the run has no complete task to draw.
 */
export function reportRunWithChart(
  io: Pick<CliIo, 'cwd'>,
  dir: string,
  options: ReportRunOptions = { detail: false },
): Result<ReportWithChart, HabitatError> {
  const run = readRun(io, dir);
  if (!run.ok) {
    return run;
  }
  const { records, tasks, plan } = run.value;
  // One summary feeds both, so the chart cannot show a figure the report did not compute.
  const summary = summarize(records, tasks, plan);
  const chart = renderChart(summary);
  if (!chart.ok) {
    return err(bad(`${dir}: ${chart.error.message.replace(/^E_BAD_INPUT: /, '')}`));
  }
  const block = renderRun(run.value, summary, options);
  return block.ok ? ok({ block: block.value, chart: chart.value }) : block;
}

/** A run folder read and checked: its records, its tasks and the plan its report needs. */
interface RunInputs {
  readonly dir: string;
  readonly records: readonly TrialRecord[];
  readonly tasks: readonly Task[];
  readonly plan: ReportOptions;
}

function readRun(io: Pick<CliIo, 'cwd'>, dir: string): Result<RunInputs, HabitatError> {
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
    return err(
      bad(
        `${configPath} is not a run configuration; pass --run a folder written by habitat bench run.`,
      ),
    );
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
  return ok({ dir, records, tasks: tasks.value, plan: { arms, trials, seed, dryRun } });
}

/** The results block of `run` rendered from `summary`, with the detailed sections when asked. */
function renderRun(
  run: RunInputs,
  summary: ReportSummary | null,
  options: ReportRunOptions,
): Result<string, HabitatError> {
  const { dir, records, tasks, plan } = run;
  const block = renderReport(summary);
  if (!options.detail || records.length === 0) {
    return ok(block);
  }
  const prices = loadPriceBook(options.prices ?? DEFAULT_PRICES);
  if (!prices.ok) {
    return err(bad(prices.error.message));
  }
  let detail;
  try {
    detail = detailOf(records, tasks, plan, {
      webSearchPerThousandMicroUsd: prices.value.webSearchPerThousandMicroUsd,
      pricesAsOf: prices.value.asOf,
      transcripts: readTranscriptFiles(dir),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return err(bad(`${join(dir, RUN_FILES.transcripts)}: ${reason}`));
  }
  return ok(detail === null ? block : `${block}\n${renderDetail(detail)}`);
}

/**
 * The results of every folder under `RESULTS_DIR` (from the working directory) that holds a
 * run.json, in name order, each under a heading naming the folder; `NO_RUNS_BLOCK` when there is
 * none. Fails as `reportRun` fails, for the first folder that cannot be reported.
 */
export function reportResults(
  io: Pick<CliIo, 'cwd'>,
  options: ReportRunOptions = { detail: false },
): Result<string, HabitatError> {
  const root = resolvePath(io, RESULTS_DIR);
  const names = existsSync(root)
    ? readdirSync(root)
        .filter((name) => {
          const path = join(root, name);
          return statSync(path).isDirectory() && existsSync(join(path, RUN_FILES.config));
        })
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  if (names.length === 0) {
    return ok(NO_RUNS_BLOCK);
  }
  const blocks: string[] = [];
  for (const name of names) {
    const block = reportRun(io, join(root, name), options);
    if (!block.ok) {
      return block;
    }
    blocks.push(`## ${RESULTS_DIR}/${name}\n\n${block.value}`);
  }
  return ok(blocks.join('\n'));
}

/**
 * Prints the report the parsed flags ask for and returns the exit code: the run in `--run`, or,
 * when `allowNoRun` is set, every run under `RESULTS_DIR`. Shared by `habitat report` and
 * `habitat bench report`, whose name `command` is.
 */
export function printReport(
  values: {
    readonly run?: string;
    readonly detail?: boolean;
    readonly prices?: string;
    readonly chart?: string;
  },
  io: CliIo,
  command: string,
  allowNoRun: boolean,
): number {
  if (values.run === undefined && !allowNoRun) {
    return reportUsage(io, command, '--run <dir> is required');
  }
  if (values.prices !== undefined && values.detail !== true) {
    return reportUsage(io, command, '--prices is used only with --detail');
  }
  if (values.chart !== undefined && values.run === undefined) {
    return reportUsage(io, command, '--chart is used only with --run');
  }
  const options: ReportRunOptions = {
    detail: values.detail === true,
    ...(values.prices === undefined ? {} : { prices: resolvePath(io, values.prices) }),
  };
  if (values.run !== undefined && values.chart !== undefined) {
    const both = reportRunWithChart(io, resolvePath(io, values.run), options);
    if (!both.ok) {
      return reportError(io, both.error);
    }
    const path = resolvePath(io, values.chart);
    // The file is written before anything is printed, so a failed write prints only the error.
    const written = writeChart(path, both.value.chart);
    if (!written.ok) {
      return reportError(io, written.error);
    }
    io.stdout(both.value.block);
    io.stderr(`habitat: wrote ${path}\n`);
    return EXIT_OK;
  }
  const block =
    values.run === undefined
      ? reportResults(io, options)
      : reportRun(io, resolvePath(io, values.run), options);
  if (!block.ok) {
    return reportError(io, block.error);
  }
  io.stdout(block.value);
  return EXIT_OK;
}

/**
 * Writes `text` to `path` through a temporary file in the same folder and a rename, creating the
 * folder when needed, so a reader never sees half a chart. Fails with `E_BAD_INPUT` naming
 * `--chart` when the file cannot be written.
 */
function writeChart(path: string, text: string): Result<null, HabitatError> {
  const partial = `${path}.partial`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(partial, text);
    renameSync(partial, path);
    return ok(null);
  } catch (error) {
    try {
      rmSync(partial, { force: true });
    } catch {
      // The folder cannot be reached at all (a parent that is a file), so nothing was written.
    }
    return err(
      bad(
        `cannot write ${path} (${fileErrorReason(error)}); pass --chart a file path in a folder you can write.`,
      ),
    );
  }
}

/** `habitat report`: print the results of a benchmark run, or of every run under bench/results. */
export const reportCommand: Command = {
  name: 'report',
  summary: 'Print the benchmark results of a run folder, or of every run under bench/results.',
  usage,
  run(argv, io) {
    const parsed = parseFlags({ args: [...argv], options: REPORT_FLAGS, allowPositionals: false });
    if (!parsed.ok) {
      return Promise.resolve(reportUsage(io, 'report', parsed.error));
    }
    const { values } = parsed.value;
    if (values.help === true) {
      io.stdout(usage);
      return Promise.resolve(EXIT_OK);
    }
    return Promise.resolve(printReport(values, io, 'report', true));
  },
};
