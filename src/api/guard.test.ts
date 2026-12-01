import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../contracts/errors.ts';
import { checkReach, type ReachPolicy } from './guard.ts';

const open: ReachPolicy = { allowedHosts: [], allowedOrigins: [], port: null };
const bound: ReachPolicy = { ...open, port: 8787 };

const passes = (host: string | undefined, origin?: string, policy: ReachPolicy = bound) =>
  checkReach({ host, origin }, policy) === null;

describe('checkReach', () => {
  it('passes the loopback names at the bound port, in any case', () => {
    for (const host of ['127.0.0.1:8787', 'localhost:8787', 'LocalHost:8787', '[::1]:8787']) {
      expect(passes(host)).toBe(true);
    }
  });

  it('refuses a loopback name at another port, or with no port (port 80)', () => {
    expect(passes('localhost:8788')).toBe(false);
    expect(passes('localhost')).toBe(false);
    expect(passes('localhost', undefined, { ...open, port: 80 })).toBe(true);
  });

  it('with no bound port, passes a loopback name at any port', () => {
    expect(passes('localhost:1', undefined, open)).toBe(true);
    expect(passes('127.0.0.1', undefined, open)).toBe(true);
  });

  it('refuses names that only look like loopback, and a missing or malformed Host', () => {
    for (const host of [
      'localhost.evil.example:8787',
      '127.0.0.1.nip.io:8787',
      'evil.example:8787',
      'user@localhost:8787',
      'localhost:8787:1',
      '',
      undefined,
    ]) {
      expect(passes(host)).toBe(false);
    }
  });

  it('passes a listed Host exactly, ignoring case', () => {
    const policy = { ...bound, allowedHosts: ['habitat:8787'] };
    expect(passes('HABITAT:8787', undefined, policy)).toBe(true);
    expect(passes('habitat:8788', undefined, policy)).toBe(false);
    expect(passes('habitat', undefined, policy)).toBe(false);
  });

  it('passes a request without Origin and a loopback origin at any port', () => {
    expect(passes('localhost:8787', undefined)).toBe(true);
    expect(passes('localhost:8787', 'http://localhost:5173')).toBe(true);
    expect(passes('localhost:8787', 'https://127.0.0.1')).toBe(true);
    expect(passes('localhost:8787', 'http://[::1]:3000')).toBe(true);
  });

  it('refuses any other origin unless listed', () => {
    for (const origin of [
      'https://evil.example',
      'null',
      'file://',
      'http://localhost.evil.example',
    ]) {
      expect(passes('localhost:8787', origin)).toBe(false);
    }
    const policy = { ...bound, allowedOrigins: ['https://app.example'] };
    expect(passes('localhost:8787', 'https://APP.example', policy)).toBe(true);
  });

  it('a refusal is E_BAD_INPUT naming the setting that would allow it', () => {
    expect(checkReach({ host: 'evil.example', origin: undefined }, bound)).toEqual({
      code: ErrorCode.E_BAD_INPUT,
      message: expect.stringContaining('HABITAT_ALLOWED_HOSTS') as unknown,
    });
    expect(checkReach({ host: 'localhost:8787', origin: 'https://evil.example' }, bound)).toEqual({
      code: ErrorCode.E_BAD_INPUT,
      message: expect.stringContaining('HABITAT_ALLOWED_ORIGINS') as unknown,
    });
  });
});
