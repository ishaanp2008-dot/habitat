import { join } from 'node:path';
import { run } from '../../../src/cli/main.ts';
import { memoryIo } from '../../../src/cli/testing.ts';
import { repoRoot } from '../e2e/demo-snapshot.ts';

/** The committed SEC fixture blobs: the companyfacts files the gold reader reads. */
export const FIXTURE_BLOBS = join(repoRoot, 'test/fixtures/sec/blobs');

/** The committed development task set. */
export const DEV_TASKS = join(repoRoot, 'bench/tasks/dev.json');

/** What one in-process command line run printed and returned. */
export interface CliRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

// Child servers get the same short list of variables the end-to-end tests pass, never a key.
function testEnv(): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: 'disabled' };
  for (const name of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

/** Runs `habitat <args>` in-process from the repository root and collects its output. */
export async function habitat(args: readonly string[]): Promise<CliRun> {
  const io = memoryIo(repoRoot, testEnv());
  const code = await run(args, io);
  return { code, out: io.out(), err: io.err() };
}
