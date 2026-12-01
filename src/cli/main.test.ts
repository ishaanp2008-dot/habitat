import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { run } from './main.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

// A child with an empty environment shows the CLI depends on nothing it was not given.
function runChild(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(process.execPath, [mainPath, ...args], {
    cwd: repoRoot,
    env: {},
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

describe('habitat CLI in a child process', () => {
  it('--version prints the package version and exits 0', () => {
    expect(runChild(['--version'])).toEqual({ status: 0, stdout: `${version}\n`, stderr: '' });
  });

  it('help prints usage to stdout and exits 0', () => {
    const result = runChild(['help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^Usage: habitat <command>/);
    expect(result.stderr).toBe('');
  });

  it('an unknown command exits 2 with the reason on stderr', () => {
    const result = runChild(['ingest']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/^habitat: unknown command: ingest\n/);
  });
});

describe('run', () => {
  it.each([[['--help']], [['-h']], [['help']]])('%j prints usage and exits 0', (args) => {
    const outcome = run(args);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toMatch(/^Usage:/);
  });

  it('--version wins over any command', () => {
    expect(run(['ingest', '--version'])).toEqual({
      exitCode: 0,
      stdout: `${version}\n`,
      stderr: '',
    });
  });

  it.each([
    [[], 'no command given'],
    [['serve'], 'unknown command: serve'],
    [['--verbose'], "Unknown option '--verbose'"],
    [['help', 'extra'], 'unexpected argument: extra'],
  ])('%j is a usage error: %s', (args, reason) => {
    const outcome = run(args);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stdout).toBe('');
    expect(outcome.stderr).toContain(reason);
  });
});
