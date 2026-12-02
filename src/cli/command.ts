import { isAbsolute, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';

/** The process's own streams, for a command that speaks a protocol on stdin and stdout. */
export interface CliStreams {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

/**
 * Everything a command may touch outside its arguments. Commands write only through `stdout` and
 * `stderr`, read the environment only from `env`, and resolve relative paths against `cwd`, so a
 * test can run them in-process. `signal` aborts when the process is asked to stop (SIGINT or
 * SIGTERM). `streams` are the raw streams under `stdout` and `stderr`; only `habitat mcp`, which
 * serves its protocol on them, uses them.
 */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly streams: CliStreams;
}

/**
 * One `habitat` command. `usage` is its hand-written help, printed for `--help`. `run` resolves
 * to the exit code: `EXIT_OK`, `EXIT_FAILURE` or `EXIT_USAGE`.
 */
export interface Command {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  /**
   * True when the command ends cleanly once `io.signal` aborts. Only for such a command does the
   * process turn SIGINT and SIGTERM into that abort; any other command keeps the default handling,
   * which ends the process at once.
   */
  readonly stopsOnSignal?: boolean;
  run(argv: readonly string[], io: CliIo): Promise<number>;
}

/** The command did what was asked. */
export const EXIT_OK = 0;
/** The command was well formed and failed; stderr has one line saying why. */
export const EXIT_FAILURE = 1;
/** The arguments were wrong; stderr has one line saying which and where help is. */
export const EXIT_USAGE = 2;

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Prints `error` as one line, `habitat: <CODE>: <what happened and what to do>`, and returns
 * `EXIT_FAILURE`. A message that does not start with its code gets the code put in front.
 */
export function reportError(io: Pick<CliIo, 'stderr'>, error: HabitatError): number {
  const message = oneLine(error.message);
  const line = message.startsWith(`${error.code}:`) ? message : `${error.code}: ${message}`;
  io.stderr(`habitat: ${line}\n`);
  return EXIT_FAILURE;
}

/**
 * Prints a usage mistake as one line with the code `E_BAD_INPUT` and where help is, and returns
 * `EXIT_USAGE`.
 */
export function reportUsage(io: Pick<CliIo, 'stderr'>, command: string, message: string): number {
  io.stderr(`habitat: E_BAD_INPUT: ${oneLine(message)}; run habitat ${command} --help.\n`);
  return EXIT_USAGE;
}

function isParseArgsError(error: unknown): error is Error & { code: string } {
  if (!(error instanceof Error)) {
    return false;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_');
}

// `parseArgs` reads `--budget -1` as an option with its value missing, because `-1` looks like an
// option. No option of these commands is a digit, so a negative number after an option that takes
// a value is passed as that value, and the command's own check of it can say what is wrong.
function withNegativeValues<T extends ParseArgsConfig>(config: T): T {
  const { args, options } = config;
  if (args === undefined || options === undefined) {
    return config;
  }
  const joined: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg: string = args[i] ?? '';
    if (arg === '--') {
      joined.push(...args.slice(i));
      break;
    }
    const next = args[i + 1];
    const name = arg.startsWith('--') ? arg.slice(2) : '';
    const takesValue = Object.hasOwn(options, name) && options[name]?.type === 'string';
    if (takesValue && next !== undefined && /^-\d/.test(next)) {
      joined.push(`${arg}=${next}`);
      i += 1;
    } else {
      joined.push(arg);
    }
  }
  return { ...config, args: joined };
}

/**
 * `parseArgs` (strict, its default) with the user's mistakes (an unknown option, a missing
 * value) as the first sentence of its message. A negative number given as an option's value is
 * that value. Any other throw is a fault in the options table and is rethrown.
 */
export function parseFlags<T extends ParseArgsConfig>(
  config: T,
): Result<ReturnType<typeof parseArgs<T>>, string> {
  try {
    return ok(parseArgs(withNegativeValues(config)));
  } catch (error) {
    if (isParseArgsError(error)) {
      const first = error.message.split(/\.(?:\s|$)/)[0] ?? error.message;
      return err(`${first.charAt(0).toLowerCase()}${first.slice(1)}`);
    }
    throw error;
  }
}

/** `path` made absolute against the command's working directory. */
export function resolvePath(io: Pick<CliIo, 'cwd'>, path: string): string {
  return isAbsolute(path) ? path : resolve(io.cwd, path);
}

/** The data directory: `--data`, else `HABITAT_DATA_DIR`, else `.data`, resolved against `cwd`. */
export function dataDir(io: CliIo, flag: string | undefined): string {
  const env = io.env.HABITAT_DATA_DIR?.trim();
  return resolvePath(io, flag ?? (env === undefined || env === '' ? '.data' : env));
}
