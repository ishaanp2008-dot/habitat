import type { HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import { parseFlags, reportError, reportUsage } from '../cli/command.ts';
import type { Result } from '../core/result.ts';
import type { McpServerOptions } from './server.ts';
import { serveStdio, type StdioStreams } from './stdio.ts';

/**
 * Opens the snapshot file at a path, checking its rows against its id first unless `verify` is
 * false, and returns the service that answers from it.
 */
export type OpenService = (
  snapshotPath: string,
  options: { readonly verify: boolean },
) => Result<AnswerService, HabitatError> | Promise<Result<AnswerService, HabitatError>>;

/** What the `mcp` command needs from the program that registers it. */
export interface McpCommandOptions extends McpServerOptions {
  readonly openService: OpenService;
}

/** A CLI command: its name, a one-line summary, its usage text and how it runs. */
export interface McpCommand {
  readonly name: 'mcp';
  readonly summary: string;
  readonly usage: string;
  /**
   * Runs the command on `argv` (the arguments after `mcp`) and resolves to the exit code: 0 once
   * stdin ends, 1 when the snapshot cannot be opened, 2 on a usage error.
   */
  run(argv: readonly string[], io: StdioStreams): Promise<number>;
}

const usage = `Usage: habitat mcp --snapshot <file> [--no-verify]

Serves the Habitat tools over MCP on stdin and stdout, reading one snapshot file.
stdout carries protocol messages only; logs go to stderr. The server stops when stdin ends.
Before serving it checks the file as habitat snapshot verify does and refuses one whose
rows do not give its id.

Options:
  --snapshot <file>  The snapshot file to serve (required).
  --no-verify        Serve without checking the rows (for a large file already verified).
  -h, --help         Show this message.

Env HABITAT_MODEL_DIR names the folder holding the dense model. Search fuses dense and
lexical ranks only when the snapshot was built with vectors (by habitat demo or habitat
snapshot build, with HABITAT_MODEL_DIR set and the optional model runtime installed) and
the model loads; otherwise it is lexical only and habitat_status says why.
`;

/**
 * The `habitat mcp` command. It parses its flags, opens the snapshot through
 * `options.openService` and serves it over stdio until stdin ends. Help goes to stdout before any
 * protocol traffic starts; every error goes to stderr as one line: `habitat: E_BAD_INPUT: <what>;
 * run habitat mcp --help.` for a usage mistake (exit 2), `habitat: <CODE>: <message>` for a
 * snapshot that cannot be opened (exit 1).
 */
export function mcpCommand(options: McpCommandOptions): McpCommand {
  return {
    name: 'mcp',
    summary: 'Serve the Habitat tools over MCP on stdin and stdout.',
    usage,
    async run(argv, io) {
      const parsed = parse(argv);
      if (!parsed.ok) {
        return usageError(io, parsed.error);
      }
      if (parsed.value.help === true) {
        io.stdout.write(usage);
        return 0;
      }
      const path = parsed.value.snapshot;
      if (path === undefined || path === '') {
        return usageError(io, '--snapshot <file> is required');
      }
      const opened = await options.openService(path, {
        verify: parsed.value['no-verify'] !== true,
      });
      if (!opened.ok) {
        return reportError(stderrOf(io), opened.error);
      }
      await serveStdio(opened.value, options, io);
      return 0;
    },
  };
}

function parse(argv: readonly string[]) {
  const parsed = parseFlags({
    args: [...argv],
    allowPositionals: false,
    options: {
      snapshot: { type: 'string' },
      'no-verify': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  return parsed.ok ? { ok: true as const, value: parsed.value.values } : parsed;
}

// The stream as the one-line writer the CLI's error reports take.
function stderrOf(io: StdioStreams): { readonly stderr: (text: string) => void } {
  return {
    stderr: (text) => {
      io.stderr.write(text);
    },
  };
}

function usageError(io: StdioStreams, message: string): number {
  return reportUsage(stderrOf(io), 'mcp', message);
}
