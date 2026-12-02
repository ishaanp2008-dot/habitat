import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { McpServerCommand } from '../agent/mcp-provider.ts';
import type { CliIo } from '../cli/command.ts';

/** The command line's entry point, started as `habitat mcp` and `habitat serve` child processes. */
export const MAIN_ENTRY = fileURLToPath(new URL('../cli/main.ts', import.meta.url));

/**
 * The environment variables a child server receives, when the parent has them: the search path,
 * the Windows system root, the temporary folders and the dense model folder. Nothing else, so a
 * key in the parent's environment never reaches a server.
 */
export const SERVER_ENV_NAMES: readonly string[] = [
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HABITAT_MODEL_DIR',
];

/** The subset of `env` named in `SERVER_ENV_NAMES`. */
export function serverEnv(env: CliIo['env']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SERVER_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * How the habitat arm starts `habitat mcp --snapshot <path>`: this Node binary, this checkout's
 * entry point, the command's working directory and the short explicit environment.
 */
export function mcpServerCommand(
  io: Pick<CliIo, 'cwd' | 'env'>,
  snapshot: string,
): McpServerCommand {
  return {
    command: process.execPath,
    args: [MAIN_ENTRY, 'mcp', '--snapshot', snapshot],
    cwd: io.cwd,
    env: serverEnv(io.env),
  };
}

/** A running `habitat serve` child process: its loopback port and how to stop it. */
export interface RunningServer {
  readonly port: number;
  readonly stop: () => void;
}

/** How long `startServe` waits for the server to print its address. */
export const SERVE_START_TIMEOUT_MS = 30_000;

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

/**
 * Starts `habitat serve --snapshot <path> --port 0` on loopback as a child process with the short
 * environment, and resolves once it prints the address it listens on. Fails with `E_BAD_INPUT`,
 * quoting the server's stderr, when it exits first or prints nothing within
 * `SERVE_START_TIMEOUT_MS`; the process is stopped then.
 */
export function startServe(
  io: Pick<CliIo, 'cwd' | 'env'>,
  snapshot: string,
): Promise<Result<RunningServer, HabitatError>> {
  const child = spawn(
    process.execPath,
    [MAIN_ENTRY, 'serve', '--snapshot', snapshot, '--port', '0'],
    {
      cwd: io.cwd,
      env: serverEnv(io.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  return new Promise((resolve) => {
    let out = '';
    let said = '';
    let settled = false;
    const settle = (result: Result<RunningServer, HabitatError>): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(err(bad('habitat serve did not print its address in time')));
    }, SERVE_START_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (match !== null) {
        settle(ok({ port: Number(match[1]), stop: () => child.kill() }));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    child.on('error', (error) => {
      settle(err(bad(`habitat serve could not be started: ${error.message}`)));
    });
    child.on('exit', (code) => {
      settle(err(bad(`habitat serve exited (${String(code)}) before serving: ${said.trim()}`)));
    });
  });
}
