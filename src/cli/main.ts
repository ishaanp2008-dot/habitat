import packageJson from '../../package.json' with { type: 'json' };
import { EXIT_OK, EXIT_USAGE, type CliIo, type Command } from './command.ts';
import { commands as registered, findCommand } from './registry.ts';

/** The top-level help: every registered command with its summary. */
export function usageText(commands: readonly Command[] = registered): string {
  const width = Math.max(...commands.map((command) => command.name.length), 'help'.length);
  const lines = commands.map((command) => `  ${command.name.padEnd(width)}   ${command.summary}`);
  return `Usage: habitat <command> [options]

Commands:
${lines.join('\n')}
  ${'help'.padEnd(width)}   Show this message, or a command's help with habitat help <command>.

Options:
  -h, --help   Show this message.
  --version    Print the version.

Run habitat <command> --help for a command's options.
`;
}

function usageError(io: CliIo, message: string): number {
  io.stderr(`habitat: E_BAD_INPUT: ${message}; run habitat --help.\n`);
  return EXIT_USAGE;
}

/**
 * Runs the command line on `args` (without the node and script paths) and resolves to the exit
 * code. `--help`, `-h` and `--version` are read only before the command name; everything after
 * it belongs to the command. Nothing is written to the process streams except through `io`.
 */
export async function run(
  args: readonly string[],
  io: CliIo,
  commands: readonly Command[] = registered,
): Promise<number> {
  const [first, ...rest] = args;
  if (first === undefined) {
    return usageError(io, 'no command given');
  }
  if (first === '--version') {
    if (rest.length > 0) {
      return usageError(io, `unexpected argument: ${rest.join(' ')}`);
    }
    io.stdout(`${packageJson.version}\n`);
    return EXIT_OK;
  }
  if (first === 'help' || first === '--help' || first === '-h') {
    const [topic, ...extra] = rest;
    if (extra.length > 0) {
      return usageError(io, `unexpected argument: ${extra.join(' ')}`);
    }
    if (topic === undefined || topic === 'help' || topic === '--help' || topic === '-h') {
      io.stdout(usageText(commands));
      return EXIT_OK;
    }
    const command = findCommand(topic, commands);
    if (command === undefined) {
      return usageError(io, `unknown command: ${topic}`);
    }
    io.stdout(command.usage);
    return EXIT_OK;
  }
  if (first.startsWith('-')) {
    return usageError(io, `unknown option: ${first}`);
  }
  const command = findCommand(first, commands);
  if (command === undefined) {
    return usageError(io, `unknown command: ${first}`);
  }
  return command.run(rest, io);
}

/**
 * Handles an error on the process's stdout. `EPIPE` means the reader closed the pipe, as `head`
 * does once it has its lines; nothing more can be delivered, so the process ends at once through
 * `exit` with status 0 and prints nothing. Any other error is thrown again, so a write failure is
 * never hidden.
 */
export function onStdoutError(error: Error, exit: (code: number) => void): void {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
    exit(EXIT_OK);
    return;
  }
  throw error;
}

if (import.meta.main) {
  process.stdout.on('error', (error: Error) => {
    onStdoutError(error, (code) => process.exit(code));
  });
  // A command that serves until stopped (habitat serve, habitat mcp) ends cleanly on SIGINT or
  // SIGTERM. Every other command keeps the default handling, so one Ctrl+C ends it.
  const stop = new AbortController();
  if (findCommand(process.argv[2] ?? '')?.stopsOnSignal === true) {
    for (const name of ['SIGINT', 'SIGTERM'] as const) {
      process.once(name, () => {
        stop.abort();
      });
    }
  }
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    cwd: process.cwd(),
    signal: stop.signal,
    streams: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  };
  process.exitCode = await run(process.argv.slice(2), io);
}
