import type { Envelope, StatusAnswer } from '../contracts/envelope.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import {
  parseFlags,
  reportError,
  reportUsage,
  type CliIo,
  type Command as CliCommand,
} from '../cli/command.ts';
import { err, ok, type Result } from '../core/result.ts';
import { createApp, type Retrieval } from './app.ts';
import { DEFAULT_HOST, DEFAULT_PORT, start, type NodeHandler } from './server.ts';

/** The part of the CLI's io that `serve` uses: its output, the environment and the stop signal. */
export type CommandIo = Pick<CliIo, 'stdout' | 'stderr' | 'env' | 'signal'>;

/**
 * The CLI's command shape (src/cli/command.ts), run with only the io `serve` uses, so the CLI can
 * register it as it is. `run` resolves to the exit code: 0 success, 1 failure, 2 usage error.
 */
export interface Command extends Omit<CliCommand, 'run'> {
  run(argv: readonly string[], io: CommandIo): Promise<number>;
}

/** An opened snapshot: the answer service over it and how to release it. */
export interface OpenedSnapshot {
  readonly service: AnswerService;
  /** How the service's search ranks. Default lexical. */
  readonly retrieval?: Retrieval;
  /** Releases the snapshot file. Called once, after the server has closed. */
  close(): void;
}

/** The `Host` and `Origin` values the server accepts besides loopback at its own port. */
export interface ServeReach {
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
}

/** What `serve` needs from the rest of the program, injected so this module imports no answer code. */
export interface ServeDependencies {
  /**
   * Opens a snapshot file for reads, checking its rows against its id first unless `verify` is
   * false; an error is printed as `CODE: message` and exits 1.
   */
  readonly openSnapshot: (
    path: string,
    options: { readonly verify: boolean },
  ) => Result<OpenedSnapshot, HabitatError> | Promise<Result<OpenedSnapshot, HabitatError>>;
  /**
   * Builds the handler for `/mcp` from the service and the same reach lists the API checks;
   * without it the server has no MCP endpoint.
   */
  readonly mcpHandler?: (service: AnswerService, reach: ServeReach) => NodeHandler;
  readonly serializeEnvelope?: (envelope: Envelope) => string;
  readonly serializeStatus?: (status: StatusAnswer) => string;
}

const usage = `Usage: habitat serve --snapshot <file> [--host <address>] [--port <n>] [--no-verify]

Serves the HTTP API (/v1/facts, /v1/search, /v1/passages, /v1/history, /v1/status,
/healthz) and MCP over Streamable HTTP at /mcp, over one snapshot file, until SIGINT
or SIGTERM. Prints the address it listens on. Before serving it checks the file as
habitat snapshot verify does and refuses one whose rows do not give its id.

Options:
  --snapshot <file>  The snapshot to serve. Env HABITAT_SNAPSHOT.
  --host <address>   Address to bind. Env HABITAT_HOST. Default ${DEFAULT_HOST}.
  --port <n>         Port to bind, 0 for any free port. Env HABITAT_PORT. Default ${String(DEFAULT_PORT)}.
  --no-verify        Serve without checking the rows (for a large file already verified).
  -h, --help         Show this message.

Env HABITAT_ALLOWED_HOSTS and HABITAT_ALLOWED_ORIGINS take comma-separated values to allow
besides the loopback names, such as habitat:8787. Env HABITAT_MODEL_DIR names the folder
holding the dense model. Search fuses dense and lexical ranks only when the snapshot was
built with vectors (by habitat demo or habitat snapshot build, with HABITAT_MODEL_DIR set
and the optional model runtime installed) and the model loads; otherwise it is lexical
only and /v1/status says why.
`;

interface ServeSettings {
  readonly snapshot: string;
  readonly host: string;
  readonly port: number;
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly verify: boolean;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

// An environment variable set to the empty string counts as unset, as shells and compose files
// often write `NAME=` to clear one. A flag given as empty is still a usage error.
function nonEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

function settings(
  argv: readonly string[],
  env: CommandIo['env'],
): Result<ServeSettings | 'help', string> {
  const parsed = parseFlags({
    args: [...argv],
    allowPositionals: false,
    options: {
      snapshot: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'no-verify': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (!parsed.ok) {
    return parsed;
  }
  const { values } = parsed.value;
  if (values.help === true) {
    return ok('help');
  }
  const snapshot = values.snapshot ?? nonEmpty(env.HABITAT_SNAPSHOT);
  if (snapshot === undefined || snapshot === '') {
    return err('give a snapshot file with --snapshot or HABITAT_SNAPSHOT');
  }
  const portText = values.port ?? nonEmpty(env.HABITAT_PORT) ?? String(DEFAULT_PORT);
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || port > 65535) {
    return err(`port must be an integer from 0 to 65535, got ${JSON.stringify(portText)}`);
  }
  const host = values.host ?? nonEmpty(env.HABITAT_HOST) ?? DEFAULT_HOST;
  if (host === '') {
    return err('host must not be empty');
  }
  return ok({
    snapshot,
    host,
    port,
    allowedHosts: list(env.HABITAT_ALLOWED_HOSTS),
    allowedOrigins: list(env.HABITAT_ALLOWED_ORIGINS),
    verify: values['no-verify'] !== true,
  });
}

function stopped(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * The `serve` command. It opens the snapshot through `deps.openSnapshot`, serves it until
 * `io.signal` aborts, then closes the server and the snapshot and exits 0. The address it is
 * listening on is the one line it writes to stdout. A usage mistake is one line on stderr,
 * `habitat: E_BAD_INPUT: <what>; run habitat serve --help.`, with exit 2; a failure is one line,
 * `habitat: <CODE>: <message>`, with exit 1. Flags override the environment, and an
 * environment variable set to the empty string counts as unset. The snapshot is closed on every
 * path once it has been opened, including a throw while the server is being built.
 */
export function createServeCommand(deps: ServeDependencies): Command {
  return {
    name: 'serve',
    summary: 'Serve the HTTP API and MCP over one snapshot file.',
    usage,
    async run(argv, io) {
      const parsed = settings(argv, io.env);
      if (!parsed.ok) {
        return reportUsage(io, 'serve', parsed.error);
      }
      if (parsed.value === 'help') {
        io.stdout(usage);
        return 0;
      }
      const config = parsed.value;
      const opened = await deps.openSnapshot(config.snapshot, { verify: config.verify });
      if (!opened.ok) {
        return reportError(io, opened.error);
      }
      const { service } = opened.value;
      const onError = (error: unknown): void => {
        io.stderr(
          `habitat serve: request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
      };
      let server;
      try {
        const mcp = deps.mcpHandler?.(service, {
          allowedHosts: config.allowedHosts,
          allowedOrigins: config.allowedOrigins,
        });
        const app = createApp(service, {
          allowedHosts: config.allowedHosts,
          allowedOrigins: config.allowedOrigins,
          onError,
          mcp: mcp !== undefined,
          ...(opened.value.retrieval === undefined ? {} : { retrieval: opened.value.retrieval }),
          ...(deps.serializeEnvelope === undefined
            ? {}
            : { serializeEnvelope: deps.serializeEnvelope }),
          ...(deps.serializeStatus === undefined ? {} : { serializeStatus: deps.serializeStatus }),
        });
        server = await start({
          app,
          host: config.host,
          port: config.port,
          allowedHosts: config.allowedHosts,
          allowedOrigins: config.allowedOrigins,
          onError,
          ...(mcp === undefined ? {} : { mcp }),
        });
      } catch (error) {
        // A throw here is a bug, not a user error; the snapshot is released before it propagates.
        opened.value.close();
        throw error;
      }
      if (!server.ok) {
        opened.value.close();
        return reportError(io, server.error);
      }
      io.stdout(`habitat serve: listening on ${server.value.url}\n`);
      await stopped(io.signal);
      try {
        await server.value.close();
      } finally {
        opened.value.close();
      }
      return 0;
    },
  };
}
