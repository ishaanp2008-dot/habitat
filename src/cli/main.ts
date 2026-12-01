import { parseArgs } from 'node:util';
import packageJson from '../../package.json' with { type: 'json' };
import { err, ok } from '../core/result.ts';

/** What a CLI invocation printed and how it exited. */
export interface CliOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const usage = `Usage: habitat <command>

Commands:
  help         Show this message.

Options:
  -h, --help   Show this message.
  --version    Print the version.
`;

/**
 * Runs the command line on `args` (without the node and script paths). Exit code 0 on success and
 * 2 on a usage error; nothing is written to the process streams.
 */
export function run(args: readonly string[]): CliOutcome {
  const parsed = parse(args);
  if (!parsed.ok) {
    return usageError(parsed.error);
  }
  const { values, positionals } = parsed.value;
  if (values.version === true) {
    return { exitCode: 0, stdout: `${packageJson.version}\n`, stderr: '' };
  }
  const [command, ...rest] = positionals;
  if (values.help === true || command === 'help') {
    return rest.length > 0
      ? usageError(`unexpected argument: ${rest.join(' ')}`)
      : { exitCode: 0, stdout: usage, stderr: '' };
  }
  if (command === undefined) {
    return usageError('no command given');
  }
  return usageError(`unknown command: ${command}`);
}

function parse(args: readonly string[]) {
  try {
    return ok(
      parseArgs({
        args: [...args],
        allowPositionals: true,
        strict: true,
        options: {
          help: { type: 'boolean', short: 'h' },
          version: { type: 'boolean' },
        },
      }),
    );
  } catch (error) {
    // parseArgs reports the user's mistakes (unknown options, missing values) with ERR_PARSE_ARGS_*
    // codes. Anything else is a fault in the options table and must not pass as a usage error.
    if (isParseArgsError(error)) {
      return err(error.message);
    }
    throw error;
  }
}

function isParseArgsError(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error)) {
    return false;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_');
}

function usageError(message: string): CliOutcome {
  return { exitCode: 2, stdout: '', stderr: `habitat: ${message}\n\n${usage}` };
}

if (import.meta.main) {
  const outcome = run(process.argv.slice(2));
  process.stdout.write(outcome.stdout);
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.exitCode;
}
