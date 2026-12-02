import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { childEnv } from '../../../src/cli/testing.ts';
import { buildDemoSnapshot, mainEntry, repoRoot, type DemoSnapshot } from './demo-snapshot.ts';

// docker/smoke.mjs is what CI and the Docker job run against a live server. Here it runs as a
// child process against `habitat serve` (also a child, on a free loopback port) over the demo
// snapshot, and against a proxy in front of that server that changes one digit of one value.
const smokeScript = join(repoRoot, 'docker/smoke.mjs');
const RIGHT_VALUE = '"value":"383285000000"';
const WRONG_VALUE = '"value":"383285000001"';

interface Finished {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

let demo: DemoSnapshot;
let server: ChildProcess;
let serverOutput = '';
let base: string;
let proxy: Server;
let proxyBase: string;

function collect(child: ChildProcess): () => string {
  let text = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
  return () => text;
}

async function listeningUrl(read: () => string): Promise<string> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(read());
    if (match?.[1] !== undefined) {
      return match[1];
    }
    await delay(20);
  }
  throw new Error(`habitat serve did not start: ${read()}`);
}

function runSmoke(url: string, args: readonly string[] = ['--attempts', '5']): Promise<Finished> {
  const child = spawn(process.execPath, [smokeScript, '--url', url, ...args], {
    env: childEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, out, err });
    });
  });
}

// Forwards every request to the real server and changes the AAPL revenue value in each reply.
function startDigitProxy(target: URL): Promise<Server> {
  const forward = createServer((incoming, outgoing) => {
    const upstream = request(
      {
        host: target.hostname,
        port: target.port,
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: target.host },
      },
      (reply) => {
        const chunks: Buffer[] = [];
        reply.on('data', (chunk: Buffer) => chunks.push(chunk));
        reply.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').replaceAll(RIGHT_VALUE, WRONG_VALUE);
          const headers = { ...reply.headers };
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          outgoing.writeHead(reply.statusCode ?? 502, headers);
          outgoing.end(body);
        });
      },
    );
    upstream.on('error', () => {
      outgoing.writeHead(502).end();
    });
    incoming.pipe(upstream);
  });
  return new Promise((resolve) => {
    forward.listen(0, '127.0.0.1', () => {
      resolve(forward);
    });
  });
}

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  server = spawn(process.execPath, [mainEntry, 'serve', '--snapshot', demo.path, '--port', '0'], {
    env: childEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const read = collect(server);
  base = await listeningUrl(read);
  serverOutput = read();
  proxy = await startDigitProxy(new URL(base));
  proxyBase = `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;
}, 60_000);

afterAll(async () => {
  await new Promise((resolve) => {
    proxy.close(resolve);
  });
  if (server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  demo.remove();
});

describe('docker/smoke.mjs', () => {
  it('passes against habitat serve over the demo snapshot', async () => {
    expect(serverOutput).toMatch(/^habitat serve: listening on http:\/\/127\.0\.0\.1:\d+$/m);
    const result = await runSmoke(base);
    expect(result.err).toBe('');
    expect(result.out).toContain(
      'smoke: facts: AAPL revenue FY2023 = 383285000000 USD, 10-K 0000320193-23-000106\n',
    );
    expect(result.out).toContain(`smoke: passed against ${base}\n`);
    expect(result.code).toBe(0);
  }, 60_000);

  it('fails, naming the value, against a server that answers one wrong digit', async () => {
    const result = await runSmoke(proxyBase);
    expect(result.code).toBe(1);
    expect(result.out).not.toContain('passed');
    expect(result.err).toBe(
      `smoke: FAILED against ${proxyBase}: GET /v1/facts?entities=AAPL&metrics=revenue&periods=FY2023: ` +
        'facts.0.value is "383285000001", expected "383285000000"\n',
    );
  }, 60_000);

  it.each([
    [['--attempts', '0'], '--attempts must be an integer from 1 to 9999'],
    [['--wait'], "unknown option '--wait'"],
    [['--attempts', '-1'], "option '--attempts' argument is ambiguous"],
  ])(
    'exits 2 with one line for the usage mistake %j',
    async (args, message) => {
      const result = await runSmoke(base, args);
      expect(result).toEqual({
        code: 2,
        out: '',
        err: `smoke: ${message}; run node docker/smoke.mjs --help\n`,
      });
    },
    60_000,
  );
});
