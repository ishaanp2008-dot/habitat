import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import { err, ok } from '../core/result.ts';
import { mcpCommand, type OpenService } from './command.ts';
import { FixedDate, fakeService } from './testing.ts';

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function streams() {
  const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  const out = { stdout: '', stderr: '' };
  io.stdout.on('data', (chunk: Buffer) => (out.stdout += chunk.toString('utf8')));
  io.stderr.on('data', (chunk: Buffer) => (out.stderr += chunk.toString('utf8')));
  return { io, out };
}

function opener(service: AnswerService = fakeService().service) {
  const paths: string[] = [];
  const open: OpenService = (path) => {
    paths.push(path);
    return ok(service);
  };
  return { open, paths };
}

describe('habitat mcp', () => {
  it('prints its usage on stdout for --help and opens nothing', async () => {
    const { open, paths } = opener();
    const command = mcpCommand({ openService: open });
    const { io, out } = streams();
    expect(await command.run(['--help'], io)).toBe(0);
    expect(out.stdout).toBe(command.usage);
    expect(out.stderr).toBe('');
    expect(paths).toEqual([]);
  });

  it.each([
    ['no --snapshot', [], '--snapshot <file> is required'],
    ['an empty --snapshot', ['--snapshot', ''], '--snapshot <file> is required'],
    ['--snapshot with no value', ['--snapshot'], "option '--snapshot <value>' argument missing"],
    ['an unknown option', ['--snapshot', 'a', '--port', '1'], "unknown option '--port'"],
    ['a positional argument', ['--snapshot', 'a', 'extra'], "unexpected argument 'extra'"],
  ])('exits 2 with one usage line on stderr for %s', async (_, argv, message) => {
    const { open, paths } = opener();
    const command = mcpCommand({ openService: open });
    const { io, out } = streams();
    expect(await command.run(argv, io)).toBe(2);
    expect(out.stderr).toBe(`habitat: E_BAD_INPUT: ${message}; run habitat mcp --help.\n`);
    expect(out.stdout).toBe('');
    expect(paths).toEqual([]);
  });

  it('exits 1 with the error code on stderr when the snapshot cannot be opened', async () => {
    const command = mcpCommand({
      openService: () =>
        Promise.resolve(
          err({ code: ErrorCode.E_SNAPSHOT_INVALID, message: 'digest mismatch in bad.habitat' }),
        ),
    });
    const { io, out } = streams();
    expect(await command.run(['--snapshot', 'bad.habitat'], io)).toBe(1);
    expect(out.stderr).toBe('habitat: E_SNAPSHOT_INVALID: digest mismatch in bad.habitat\n');
    expect(out.stdout).toBe('');
  });

  it('serves the opened snapshot on stdio until stdin ends, then exits 0', async () => {
    const { open, paths } = opener();
    const command = mcpCommand({ openService: open });
    const { io, out } = streams();
    const console = globalThis.console;
    const running = command.run(['--snapshot', 'demo.habitat'], io);
    io.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n` +
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'habitat_status', arguments: {} },
        })}\n`,
    );
    await vi.waitFor(() => {
      expect(out.stdout.split('\n')).toHaveLength(3);
    });
    io.stdin.end();
    expect(await running).toBe(0);
    expect(paths).toEqual(['demo.habitat']);
    const [list, status] = out.stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as object);
    expect(list).toMatchObject({ id: 1, result: { tools: expect.any(Array) as unknown } });
    expect(status).toMatchObject({ id: 2, result: { structuredContent: { format: 1 } } });
    expect(globalThis.console).toBe(console);
  });

  it('sends console output to stderr while it serves', async () => {
    const { service } = fakeService();
    const { open } = opener({
      ...service,
      status: () => {
        console.log('status called');
        return service.status();
      },
    });
    const { io, out } = streams();
    const running = mcpCommand({ openService: open }).run(['--snapshot', 'demo.habitat'], io);
    io.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'habitat_status', arguments: {} },
      })}\n`,
    );
    await vi.waitFor(() => {
      expect(out.stdout).toContain('"id":1');
    });
    io.stdin.end();
    expect(await running).toBe(0);
    expect(out.stderr).toBe('status called\n');
    expect(out.stdout).not.toContain('status called');
  });
});
