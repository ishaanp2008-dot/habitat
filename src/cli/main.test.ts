import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Command } from './command.ts';
import { onStdoutError, run, usageText } from './main.ts';
import { commands, findCommand } from './registry.ts';
import { memoryIo } from './testing.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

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

  it('help prints the command list to stdout and exits 0', () => {
    const result = runChild(['help']);
    expect(result).toEqual({ status: 0, stdout: usageText(), stderr: '' });
  });

  it('an unknown command exits 2 with one line on stderr', () => {
    expect(runChild(['serve-nothing'])).toEqual({
      status: 2,
      stdout: '',
      stderr: 'habitat: E_BAD_INPUT: unknown command: serve-nothing; run habitat --help.\n',
    });
  });

  // The pipe is closed before the child has started, so its first write fails with EPIPE on
  // every platform, as when `habitat help | head -1` stops reading.
  it.each([[['help']], [['--version']]])(
    '%j exits 0 with nothing on stderr when the reader has closed stdout',
    async (args) => {
      const child = spawn(process.execPath, [mainPath, ...args], {
        cwd: repoRoot,
        env: {},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.destroy();
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      const status = await new Promise<number | null>((resolve) => {
        child.on('close', resolve);
      });
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    },
    30_000,
  );
});

describe('onStdoutError', () => {
  function errno(code: string): Error {
    return Object.assign(new Error(`${code}: write`), { code });
  }

  it('ends the process with status 0 when the reader closed the pipe', () => {
    const codes: number[] = [];
    onStdoutError(errno('EPIPE'), (code) => codes.push(code));
    expect(codes).toEqual([0]);
  });

  it('throws any other write error again and does not exit', () => {
    const codes: number[] = [];
    const failure = errno('ENOSPC');
    expect(() => {
      onStdoutError(failure, (code) => codes.push(code));
    }).toThrow(failure);
    expect(() => {
      onStdoutError(new Error('no code'), (code) => codes.push(code));
    }).toThrow('no code');
    expect(codes).toEqual([]);
  });
});

function fakeCommand(name: string, seen: (readonly string[])[]): Command {
  return {
    name,
    summary: `The ${name} command.`,
    usage: `Usage: habitat ${name}\n`,
    run: (argv, io) => {
      seen.push(argv);
      io.stdout('ran\n');
      return Promise.resolve(7);
    },
  };
}

describe('run', () => {
  it.each([
    [['--help']],
    [['-h']],
    [['help']],
    [['help', 'help']],
    [['help', '--help']],
    [['help', '-h']],
  ])('%j prints the command list and exits 0', async (args) => {
    const io = memoryIo('.');
    expect(await run(args, io)).toBe(0);
    expect(io.out()).toBe(usageText());
    expect(io.err()).toBe('');
  });

  it('--version prints the package version through io', async () => {
    const io = memoryIo('.');
    expect(await run(['--version'], io)).toBe(0);
    expect(io.out()).toBe(`${version}\n`);
  });

  it('lists every registered command with its summary', () => {
    const text = usageText();
    for (const command of commands) {
      expect(text).toContain(`  ${command.name}`);
      expect(text).toContain(command.summary);
    }
  });

  it('help <command> prints that command’s own help', async () => {
    for (const command of commands) {
      const io = memoryIo('.');
      expect(await run(['help', command.name], io)).toBe(0);
      expect(io.out()).toBe(command.usage);
    }
  });

  it('hands every argument after the command name to the command and returns its exit code', async () => {
    const seen: (readonly string[])[] = [];
    const io = memoryIo('.');
    const code = await run(['alpha', '--version', 'x'], io, [fakeCommand('alpha', seen)]);
    expect(code).toBe(7);
    expect(seen).toEqual([['--version', 'x']]);
    expect(io.out()).toBe('ran\n');
  });

  it.each([
    [[], 'no command given'],
    [['nope'], 'unknown command: nope'],
    [['--verbose'], 'unknown option: --verbose'],
    [['help', 'nope'], 'unknown command: nope'],
    [['help', 'ingest', 'extra'], 'unexpected argument: extra'],
    [['--version', 'extra'], 'unexpected argument: extra'],
  ])('%j is a usage error: %s', async (args, reason) => {
    const io = memoryIo('.');
    expect(await run(args, io)).toBe(2);
    expect(io.out()).toBe('');
    expect(io.err()).toBe(`habitat: E_BAD_INPUT: ${reason}; run habitat --help.\n`);
  });
});

describe('registry', () => {
  it('holds each command name once', () => {
    const names = commands.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('finds a command by its exact name only', () => {
    expect(findCommand('ingest')?.name).toBe('ingest');
    expect(findCommand('snapshot')?.name).toBe('snapshot');
    expect(findCommand('Ingest')).toBeUndefined();
    expect(findCommand('toString')).toBeUndefined();
  });

  it('gives every command a summary and hand-written help that names it', () => {
    for (const command of commands) {
      expect(command.summary).toMatch(/^[A-Z].*\.$/);
      expect(command.usage).toContain(`habitat ${command.name}`);
    }
  });
});
