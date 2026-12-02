import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mcpStdioCommand, serveCommand } from './compose.ts';
import { run } from './main.ts';
import { commands } from './registry.ts';
import { memoryIo, scratchDir } from './testing.ts';

const fix = 'pass a .habitat file written by habitat snapshot build.';

describe('habitat serve and habitat mcp', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeAll(() => {
    dir = scratchDir('hab-open-');
    writeFileSync(join(dir.path, 'notes.habitat'), 'not a database');
  });
  afterAll(() => {
    dir.remove();
  });

  it('print their help through the command line', async () => {
    const serve = memoryIo('.');
    expect(await run(['help', 'serve'], serve)).toBe(0);
    expect(serve.out()).toMatch(/^Usage: habitat serve --snapshot <file>/);
    expect(serve.out()).toContain('HABITAT_MODEL_DIR');
    const mcp = memoryIo('.');
    expect(await run(['mcp', '--help'], mcp)).toBe(0);
    expect(mcp.out()).toMatch(/^Usage: habitat mcp --snapshot <file>/);
  });

  it.each([
    [['serve'], 'give a snapshot file with --snapshot or HABITAT_SNAPSHOT', 'serve'],
    [
      ['serve', '--snapshot', 'a', '--port', '80x'],
      'port must be an integer from 0 to 65535, got "80x"',
      'serve',
    ],
    [['serve', '--verbose'], "unknown option '--verbose'", 'serve'],
    [['mcp'], '--snapshot <file> is required', 'mcp'],
    [['mcp', '--snapshot', 'a', 'extra'], "unexpected argument 'extra'", 'mcp'],
  ])(
    '%j is one usage line with its code and where help is, and exit 2',
    async (args, what, name) => {
      const io = memoryIo(dir.path);
      expect(await run(args, io)).toBe(2);
      expect(io.err()).toBe(`habitat: E_BAD_INPUT: ${what}; run habitat ${name} --help.\n`);
      expect(io.out()).toBe('');
    },
  );

  it.each([['serve'], ['mcp']])(
    'habitat %s reports a missing path and a file that is not SQLite in one line, exit 1',
    async (name) => {
      const extra = name === 'serve' ? ['--port', '0'] : [];
      const missing = memoryIo(dir.path);
      expect(await run([name, '--snapshot', 'missing.habitat', ...extra], missing)).toBe(1);
      expect(missing.err()).toBe(
        `habitat: E_SNAPSHOT_NOT_FOUND: ${join(dir.path, 'missing.habitat')} does not exist; ${fix}\n`,
      );
      const notes = memoryIo(dir.path);
      expect(await run([name, '--snapshot', 'notes.habitat', ...extra], notes)).toBe(1);
      expect(notes.err()).toBe(
        `habitat: E_SNAPSHOT_INVALID: ${join(dir.path, 'notes.habitat')} is not a SQLite file; ${fix}\n`,
      );
    },
  );

  it('are the only commands that turn SIGINT and SIGTERM into their stop signal', () => {
    expect(commands.filter((command) => command.stopsOnSignal === true)).toEqual([
      serveCommand,
      mcpStdioCommand,
    ]);
  });

  it('habitat mcp stops serving and exits 0 when its stop signal aborts', async () => {
    const data = join(dir.path, 'd');
    expect(await run(['demo', '--data', data], memoryIo(dir.path))).toBe(0);
    const built = memoryIo(dir.path);
    expect(await run(['snapshot', 'list', '--data', data], built)).toBe(0);
    const id = built.out().slice(0, 64);
    const stop = new AbortController();
    const base = memoryIo(dir.path, {}, stop.signal);
    // A stdin that never ends: only the signal can stop the server.
    const io = { ...base, streams: { ...base.streams, stdin: new PassThrough() } };
    const exit = run(['mcp', '--snapshot', join(data, 'snapshots', `${id}.habitat`)], io);
    await delay(50);
    stop.abort();
    expect(await exit).toBe(0);
    expect(io.streams.stdin.destroyed).toBe(true);
  });
});
