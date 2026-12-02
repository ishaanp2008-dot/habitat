import type { MonotonicClock } from '../agent/model.ts';
import { runCommand } from '../bench/run-cli.ts';
import { tasksCommand } from '../bench/tasks/cli.ts';
import { EXIT_OK, parseFlags, reportUsage, type CliIo, type Command } from './command.ts';
import { printReport, REPORT_FLAGS, REPORT_HELP } from './report.ts';

/** The harness's monotonic clock: `performance.now`, read only in the command-line edge files. */
export const systemMonotonic: MonotonicClock = { nowMs: () => performance.now() };

const usage = `Usage: habitat bench <tasks|run|report> [options]

  tasks    Generate a task set from a snapshot, deterministically by seed.
  run      Run the benchmark: --dry with a scripted model, --estimate, or a live run.
  report   Print the results of a run folder, and with --chart <file> draw them as SVG.

Options:
  -h, --help   Show this message.

Run habitat bench <subcommand> --help for its options.
`;

const reportUsageText = `Usage: habitat bench report --run <dir> [--detail] [--prices <file>] [--chart <file>]

Prints the benchmark results of the run folder <dir> as Markdown, as habitat report --run
does.

${REPORT_HELP}

Options:
  --run <dir>      A run folder written by habitat bench run (required).
  --detail         Add the detailed sections.
  --prices <file>  Price table for the web search fee in --detail (default
                   bench/prices.json).
  --chart <file>   Also write the results chart of the run as SVG.
  -h, --help       Show this message.
`;

function reportSubcommand(argv: readonly string[], io: CliIo): number {
  const parsed = parseFlags({ args: [...argv], options: REPORT_FLAGS, allowPositionals: false });
  if (!parsed.ok) {
    return reportUsage(io, 'bench report', parsed.error);
  }
  if (parsed.value.values.help === true) {
    io.stdout(reportUsageText);
    return EXIT_OK;
  }
  return printReport(parsed.value.values, io, 'bench report', false);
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
