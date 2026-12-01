import fc from 'fast-check';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { describe, expect, it } from 'vitest';
import {
  clockBlockedMessage,
  credentialProblem,
  defaultPropertySeed,
  isLocalConnection,
  networkBlockedMessage,
  propertySeed,
} from './helpers/guards.ts';

// 192.0.2.0/24 is reserved for documentation, so nothing answers there even if a guard fails.
const unroutable = '192.0.2.1';

describe('network guard', () => {
  it('global fetch throws before any request is made', () => {
    expect(() => fetch('https://example.com/')).toThrow(networkBlockedMessage);
  });

  it('http.get to a remote host throws synchronously', () => {
    expect(() => http.get(`http://${unroutable}/`)).toThrow(networkBlockedMessage);
  });

  it('https.get, tls.connect and net.connect to a remote host throw synchronously', () => {
    expect(() => https.get(`https://${unroutable}/`)).toThrow(networkBlockedMessage);
    expect(() => tls.connect(443, unroutable)).toThrow(networkBlockedMessage);
    expect(() => net.connect(80, unroutable)).toThrow(networkBlockedMessage);
    expect(() => net.connect({ host: 'example.com', port: 80 })).toThrow(networkBlockedMessage);
  });

  it.each<[string, unknown[]]>([
    ['loopback IPv4', [{ host: '127.0.0.1', port: 80 }]],
    ['loopback IPv6', [{ host: '::1', port: 80 }]],
    ['localhost', [80, 'localhost']],
    ['no host, which defaults to localhost', [80]],
    ['options with no host', [{ port: 80 }]],
    ['a normalized [options, listener] pair', [[{ host: '127.0.0.1', port: 80 }, null]]],
    ['a Unix socket path', ['/tmp/habitat.sock']],
    ['a local Windows pipe', [{ path: '\\\\.\\pipe\\habitat' }]],
  ])('allows %s', (_name, args) => {
    expect(isLocalConnection(args)).toBe(true);
  });

  it.each<[string, unknown[]]>([
    ['a public address', [{ host: '93.184.215.14', port: 80 }]],
    ['a host name', [443, 'example.com']],
    ['a normalized pair to a remote host', [[{ host: unroutable, port: 80 }, null]]],
    ['a pipe on another machine', [{ path: '\\\\server\\pipe\\habitat' }]],
    ['no arguments', []],
  ])('blocks %s', (_name, args) => {
    expect(isLocalConnection(args)).toBe(false);
  });
});

describe('clock guard', () => {
  it('Date.now(), new Date() and Date() throw', () => {
    // eslint-disable-next-line no-restricted-properties -- checks that the guard blocks this read
    expect(() => Date.now()).toThrow(clockBlockedMessage);
    // eslint-disable-next-line no-restricted-syntax -- checks that the guard blocks this read
    expect(() => new Date()).toThrow(clockBlockedMessage);
    // eslint-disable-next-line no-restricted-syntax -- checks that the guard blocks this read
    expect(() => Date()).toThrow(clockBlockedMessage);
  });

  it('dates built from a fixed value still work', () => {
    // eslint-disable-next-line no-restricted-syntax -- a fixed instant, not a clock read
    const fixed = new Date(Date.UTC(2026, 11, 1));
    expect(fixed.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(fixed).toBeInstanceOf(Date);
  });
});

describe('property test seed', () => {
  it('is fixed for every property test in the run', () => {
    expect(fc.readConfigureGlobal().seed).toBe(propertySeed(process.env.HABITAT_TEST_SEED));
  });

  it.each([
    [undefined, defaultPropertySeed],
    ['', defaultPropertySeed],
    ['42', 42],
    ['-7', -7],
  ])('HABITAT_TEST_SEED=%j gives seed %i', (value, seed) => {
    expect(propertySeed(value)).toBe(seed);
  });

  it.each(['1.5', 'abc', ' 42', '9007199254740993'])('HABITAT_TEST_SEED=%j is refused', (value) => {
    expect(() => propertySeed(value)).toThrow(/HABITAT_TEST_SEED must be an integer/);
  });
});

describe('credential guard', () => {
  it.each([undefined, '', 'disabled'])('accepts ANTHROPIC_API_KEY=%j', (value) => {
    expect(credentialProblem('ANTHROPIC_API_KEY', value)).toBeUndefined();
  });

  it.each(['not-a-real-key', 'DISABLED', ' disabled', 'disabled '])(
    'refuses ANTHROPIC_API_KEY=%j',
    (value) => {
      expect(credentialProblem('ANTHROPIC_API_KEY', value)).toMatch(/ANTHROPIC_API_KEY is set/);
    },
  );

  it('names the variable it refuses', () => {
    expect(credentialProblem('ANTHROPIC_AUTH_TOKEN', 'x')).toMatch(/^ANTHROPIC_AUTH_TOKEN is set/);
  });
});
