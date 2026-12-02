import type { MonotonicClock } from '../agent/model.ts';
import { runCommand } from '../bench/run-cli.ts';
import { tasksCommand } from '../bench/tasks/cli.ts';
import {
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
  type Command,
} from './command.ts';
import { reportRun } from './report.ts';

/** The harness's monotonic clock: `performance.now`, read only in the command-line edge files. */
export const systemMonotonic: MonotonicClock = { nowMs: () => performance.now() };

const usage = `Usage: habitat bench <tasks|run|report> [options]

  tasks    Generate a task set from a snapshot, deterministically by seed.
  run      Run the benchmark: --dry with a scripted model, --estimate, or a live run.
  report   Print the results table of a run folder: habitat bench report --run <dir>.

Options:
  -h, --help   Show this message.

Run habitat bench <subcommand> --help for its options.
`;

const reportUsageText = `Usage: habitat bench report --run <dir>

Prints the results block of a run folder, as habitat report --run does: the summary and the
fixed-format table with intervals, or "No paid run yet" while the folder has no records.
It reads the run folder and writes nothing.

Options:
  --run <dir>  A run folder written by habitat bench run (required).
  -h, --help   Show this message.
`;

function reportSubcommand(argv: readonly string[], io: CliIo): number {
  const parsed = parseFlags({
    args: [...argv],
    options: { run: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'bench report', parsed.error);
  }
  if (parsed.value.values.help === true) {
    io.stdout(reportUsageText);
    return EXIT_OK;
  }
  const dir = parsed.value.values.run;
  if (dir === undefined) {
    return reportUsage(io, 'bench report', '--run <dir> is required');
  }
  const block = reportRun(io, resolvePath(io, dir));
  if (!block.ok) {
    return reportError(io, block.error);
  }
  io.stdout(block.value);
  return EXIT_OK;
}

/** `habitat bench`: generate tasks, run the benchmark (dry, estimate or live) and report a run. */
export const benchCommand: Command = {
  name: 'bench',
  summary: 'Generate benchmark tasks, run the benchmark (dry or live) and report a run.',
  usage,
  run(argv, io) {
    const [sub, ...rest] = argv;
    switch (sub) {
      case 'tasks':
        return Promise.resolve(tasksCommand(rest, io));
      case 'run':
        return runCommand(rest, io, systemMonotonic);
      case 'report':
        return Promise.resolve(reportSubcommand(rest, io));
      case '--help':
      case '-h':
        io.stdout(usage);
        return Promise.resolve(EXIT_OK);
      case undefined:
        return Promise.resolve(reportUsage(io, 'bench', 'no subcommand given'));
      default:
        return Promise.resolve(reportUsage(io, 'bench', `unknown subcommand: ${sub}`));
    }
  },
};
