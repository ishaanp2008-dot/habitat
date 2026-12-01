import { join } from 'node:path';
import { run } from '../../../src/cli/main.ts';
import { memoryIo, scratchDir } from '../../../src/cli/testing.ts';

/** The repository root, the working directory the end-to-end tests run commands in. */
export const repoRoot = join(import.meta.dirname, '../../..');

/** The command line's entry point, for tests that start it as a child process. */
export const mainEntry = join(repoRoot, 'src/cli/main.ts');

/** The id of the snapshot `habitat demo` builds from the committed fixtures. */
export const DEMO_SNAPSHOT_ID = '76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85';

/** A snapshot file built by `habitat demo` in a scratch directory, and how to remove it. */
export interface DemoSnapshot {
  readonly dir: string;
  readonly path: string;
  readonly remove: () => void;
}

/**
 * Runs `habitat demo` in-process into a new scratch directory (offline, from the committed
 * fixtures) and returns the snapshot file it wrote. Throws when the demo fails, since the fixtures
 * are fixed and a failure here is a broken build, not a test outcome.
 */
export async function buildDemoSnapshot(): Promise<DemoSnapshot> {
  const scratch = scratchDir('hab-e2e-');
  const io = memoryIo(repoRoot);
  const code = await run(['demo', '--data', join(scratch.path, 'd')], io);
  const path = /^file (.+)$/m.exec(io.out())?.[1];
  if (code !== 0 || path === undefined) {
    scratch.remove();
    throw new Error(`habitat demo failed (${String(code)}): ${io.err()}`);
  }
  return { dir: scratch.path, path, remove: scratch.remove };
}
