import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { CliIo } from './command.ts';

/** A `CliIo` that collects what a command writes. Test support. */
export interface MemoryIo extends CliIo {
  readonly out: () => string;
  readonly err: () => string;
}

function collector(append: (text: string) => void): Writable {
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      append(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      callback();
    },
  });
}

/**
 * An io whose output is collected as strings, with the environment and working directory given.
 * Its raw streams write to the same strings, and its stdin is empty. `signal` defaults to one
 * that never aborts.
 */
export function memoryIo(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = {},
  signal: AbortSignal = new AbortController().signal,
): MemoryIo {
  let out = '';
  let errors = '';
  const stdout = (text: string): void => {
    out += text;
  };
  const stderr = (text: string): void => {
    errors += text;
  };
  return {
    stdout,
    stderr,
    env,
    cwd,
    signal,
    streams: { stdin: Readable.from([]), stdout: collector(stdout), stderr: collector(stderr) },
    out: () => out,
    err: () => errors,
  };
}

/**
 * A new directory under the system temp folder and a function that removes it. Removal retries,
 * because Windows refuses to delete a folder while a database in it is still being released.
 */
export function scratchDir(prefix: string): { readonly path: string; readonly remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return {
    path,
    remove: () => {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/**
 * The environment for a child process a test starts: the model key disabled, plus the few system
 * variables a Node child needs to start and find its temporary folder, and nothing else.
 */
export function childEnv(): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: 'disabled' };
  for (const name of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}
