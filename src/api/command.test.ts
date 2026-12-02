import { describe, expect, it } from 'vitest';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import {
  createServeCommand,
  type CommandIo,
  type OpenedSnapshot,
  type ServeDependencies,
} from './command.ts';
import { FakeService, loopbackGet } from './testing.ts';

function harness(env: Record<string, string> = {}) {
  const out: string[] = [];
  const errOut: string[] = [];
  const controller = new AbortController();
  const io: CommandIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => errOut.push(text),
    env,
    signal: controller.signal,
  };
  return { io, controller, stdout: () => out.join(''), stderr: () => errOut.join('') };
}

function opener(result?: Result<OpenedSnapshot, HabitatError>) {
  const opened: string[] = [];
  let closed = 0;
  const deps: ServeDependencies = {
    openSnapshot: (path) => {
      opened.push(path);
      return (
        result ??
        ok({
          service: new FakeService(),
          close: () => {
            closed += 1;
          },
        })
      );
    },
  };
  return { deps, opened, closed: () => closed };
}

// Waits for the one line serve writes once it is listening, and returns the port in it.
async function listeningPort(stdout: () => string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const match = /listening on http:\/\/127\.0\.0\.1:(\d+)\n/.exec(stdout());
    if (match?.[1] !== undefined) {
      return Number(match[1]);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`serve did not report a port: ${stdout()}`);
}

describe('serve command', () => {
  it('serves the snapshot until the signal aborts, then closes it and exits 0', async () => {
    const { deps, opened, closed } = opener();
    const { io, controller, stdout } = harness();
    const exit = createServeCommand(deps).run(['--snapshot', 'demo.habitat', '--port', '0'], io);
    const port = await listeningPort(stdout);
    expect((await loopbackGet(port, '/healthz')).status).toBe(200);
    expect((await loopbackGet(port, '/v1/status')).status).toBe(200);
    expect(closed()).toBe(0);
    controller.abort();
    expect(await exit).toBe(0);
    expect(opened).toEqual(['demo.habitat']);
    expect(closed()).toBe(1);
    await expect(loopbackGet(port, '/healthz')).rejects.toThrow();
  });

  it('reads the snapshot, port and allowed hosts from the environment', async () => {
    const { deps, opened } = opener();
    const { io, controller, stdout } = harness({
      HABITAT_SNAPSHOT: 'env.habitat',
      HABITAT_PORT: '0',
      HABITAT_ALLOWED_HOSTS: ' habitat:8787 , ',
    });
    const exit = createServeCommand(deps).run([], io);
    const port = await listeningPort(stdout);
    expect((await loopbackGet(port, '/healthz', { host: 'habitat:8787' })).status).toBe(200);
    expect((await loopbackGet(port, '/healthz', { host: 'other:8787' })).status).toBe(403);
    controller.abort();
    expect(await exit).toBe(0);
    expect(opened).toEqual(['env.habitat']);
  });

  it('a signal aborted before the server is up still closes it and exits 0', async () => {
    const { deps, closed } = opener();
    const { io, controller, stdout } = harness();
    controller.abort();
    expect(await createServeCommand(deps).run(['--snapshot', 'a', '--port', '0'], io)).toBe(0);
    expect(stdout()).toMatch(/listening on/);
    expect(closed()).toBe(1);
  });

  it('a request that throws is logged to stderr and answered with a bare 500', async () => {
    const service = new FakeService();
    service.throws = new Error('secret detail');
    const { io, controller, stdout, stderr } = harness();
    const deps: ServeDependencies = { openSnapshot: () => ok({ service, close: () => undefined }) };
    const exit = createServeCommand(deps).run(['--snapshot', 'a', '--port', '0'], io);
    const port = await listeningPort(stdout);
    const reply = await loopbackGet(port, '/v1/search?q=x');
    expect(reply.status).toBe(500);
    expect(reply.body).not.toContain('secret detail');
    expect(stderr()).toContain('habitat serve: request failed: Error: secret detail');
    controller.abort();
    expect(await exit).toBe(0);
  });

  it('a snapshot that cannot be opened exits 1 with the code and message', async () => {
    const { deps } = opener(err({ code: ErrorCode.E_STORE, message: 'cannot open x.habitat' }));
    const { io, stderr } = harness();
    expect(await createServeCommand(deps).run(['--snapshot', 'x.habitat'], io)).toBe(1);
    expect(stderr()).toBe('habitat: E_STORE: cannot open x.habitat\n');
  });

  it('a port that cannot be bound exits 1 and releases the snapshot', async () => {
    const first = opener();
    const running = harness();
    const exit = createServeCommand(first.deps).run(['--snapshot', 'a', '--port', '0'], running.io);
    const port = await listeningPort(running.stdout);

    const second = opener();
    const { io, stderr } = harness();
    const code = await createServeCommand(second.deps).run(
      ['--snapshot', 'a', '--port', String(port)],
      io,
    );
    expect(code).toBe(1);
    expect(stderr()).toMatch(/^habitat: E_BAD_INPUT: cannot listen on 127\.0\.0\.1:/);
    expect(second.closed()).toBe(1);

    running.controller.abort();
    expect(await exit).toBe(0);
  });

  it('--help prints usage and opens nothing', async () => {
    const { deps, opened } = opener();
    const { io, stdout } = harness();
    expect(await createServeCommand(deps).run(['--help'], io)).toBe(0);
    expect(stdout()).toMatch(/^Usage: habitat serve --snapshot <file>/);
    expect(opened).toEqual([]);
  });

  it.each([
    [[], 'give a snapshot file'],
    [['--snapshot', 'a', '--port', '65536'], 'port must be an integer from 0 to 65535'],
    [['--snapshot', 'a', '--port=-1'], 'port must be an integer'],
    [['--snapshot', 'a', '--port', '80x'], 'port must be an integer'],
    [['--snapshot', 'a', '--host', ''], 'host must not be empty'],
    [['--snapshot', 'a', '--verbose'], "unknown option '--verbose'"],
    [['--snapshot', 'a', '--port', '-1'], 'port must be an integer from 0 to 65535, got "-1"'],
    [['--snapshot', 'a', '--host', '-x'], "option '--host' argument is ambiguous"],
    [['--snapshot', 'a', 'extra'], 'unexpected argument'],
  ])('%j is a usage error: %s', async (argv, reason) => {
    const { deps, opened } = opener();
    const { io, stderr } = harness();
    expect(await createServeCommand(deps).run(argv, io)).toBe(2);
    expect(stderr()).toContain(reason);
    expect(stderr()).toMatch(/^habitat: E_BAD_INPUT: [^\n]*; run habitat serve --help\.\n$/);
    expect(opened).toEqual([]);
  });

  it('has the command shape the CLI registers', () => {
    const command = createServeCommand(opener().deps);
    expect(command.name).toBe('serve');
    expect(command.summary.length).toBeGreaterThan(0);
    expect(command.usage).toContain('--snapshot <file>');
  });

  it.each([['HABITAT_PORT'], ['HABITAT_HOST']])(
    'an empty %s counts as unset, not as a value',
    async (name) => {
      const { deps, opened } = opener(err({ code: ErrorCode.E_STORE, message: 'stop here' }));
      const { io, stderr } = harness({ [name]: '' });
      // Reaching openSnapshot (exit 1) shows the settings were accepted; a usage error would be 2.
      expect(await createServeCommand(deps).run(['--snapshot', 'a'], io)).toBe(1);
      expect(stderr()).toBe('habitat: E_STORE: stop here\n');
      expect(opened).toEqual(['a']);
    },
  );
});

// Runs serve with `deps` and `env` until the returned stop is called, and returns its port.
async function serving(deps: ServeDependencies, env: Record<string, string> = {}) {
  const { io, controller, stdout } = harness(env);
  const exit = createServeCommand(deps).run(['--snapshot', 'a', '--port', '0'], io);
  const port = await listeningPort(stdout);
  return {
    port,
    stop: async () => {
      controller.abort();
      expect(await exit).toBe(0);
    },
  };
}

describe('serve command wiring', () => {
  it('a fused snapshot and a lexical one never share a search ETag', async () => {
    const lexical = await serving(opener().deps);
    const fused = await serving({
      openSnapshot: () =>
        ok({
          service: new FakeService(),
          retrieval: { mode: 'fused', vectorId: '0123456789ab' },
          close: () => undefined,
        }),
    });
    const tagOf = async (port: number) => (await loopbackGet(port, '/v1/search?q=x')).headers.etag;
    const lexicalTag = await tagOf(lexical.port);
    expect(lexicalTag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await tagOf(fused.port)).not.toBe(lexicalTag);
    await Promise.all([lexical.stop(), fused.stop()]);
  });

  it('builds the MCP handler over the opened service and the reach lists, and sends POST /mcp to it', async () => {
    const service = new FakeService();
    const given: unknown[] = [];
    const seen: string[] = [];
    const server = await serving(
      {
        openSnapshot: () => ok({ service, close: () => undefined }),
        mcpHandler: (built, reach) => {
          given.push(built, reach);
          return (req, res) => {
            seen.push(`${req.method ?? ''} ${req.url ?? ''}`);
            res.end('mcp');
          };
        },
      },
      { HABITAT_ALLOWED_HOSTS: 'habitat:8787', HABITAT_ALLOWED_ORIGINS: 'https://app.example' },
    );
    expect((await loopbackGet(server.port, '/mcp', {}, 'POST')).body).toBe('mcp');
    expect(given).toEqual([
      service,
      { allowedHosts: ['habitat:8787'], allowedOrigins: ['https://app.example'] },
    ]);
    expect(seen).toEqual(['POST /mcp']);
    await server.stop();
  });

  it('an MCP handler that cannot be built releases the snapshot and the error propagates', async () => {
    const { deps, closed } = opener();
    const failing: ServeDependencies = {
      ...deps,
      mcpHandler: () => {
        throw new Error('cannot build');
      },
    };
    const { io } = harness();
    await expect(
      createServeCommand(failing).run(['--snapshot', 'a', '--port', '0'], io),
    ).rejects.toThrow('cannot build');
    expect(closed()).toBe(1);
  });

  it('HABITAT_ALLOWED_ORIGINS lets a listed Origin through and no other', async () => {
    const server = await serving(opener().deps, {
      HABITAT_ALLOWED_ORIGINS: 'https://app.example, https://ops.example',
    });
    for (const origin of ['https://app.example', 'https://ops.example']) {
      expect((await loopbackGet(server.port, '/healthz', { origin })).status).toBe(200);
    }
    const other = await loopbackGet(server.port, '/healthz', { origin: 'https://evil.example' });
    expect(other.status).toBe(403);
    await server.stop();
  });

  it('binds the address in HABITAT_HOST', async () => {
    const { deps } = opener();
    const { io, controller, stdout, stderr } = harness({ HABITAT_HOST: '::1' });
    // Aborted up front, serve binds, reports and stops at once. A machine without IPv6 refuses the
    // bind, and then the error names the address instead; either way it is ::1, not the default.
    controller.abort();
    const code = await createServeCommand(deps).run(['--snapshot', 'a', '--port', '0'], io);
    if (code === 0) {
      expect(stdout()).toMatch(/^habitat serve: listening on http:\/\/\[::1\]:\d+\n$/);
    } else {
      expect(code).toBe(1);
      expect(stderr()).toMatch(/^habitat: E_BAD_INPUT: cannot listen on ::1:0: /);
    }
  });
});
