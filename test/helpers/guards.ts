import fc from 'fast-check';
import net from 'node:net';

// Guards for the test process: tests run offline, never read the real clock and can never reach a
// paid API. vitest.config.ts runs this file before every test file, and the call at its end
// installs them.

/** Environment variables the Anthropic SDK reads a credential from. */
const credentialVariables = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

/**
 * Returns a reason to refuse the test run if `value` could be a real credential, or undefined if
 * the value is absent, empty or the literal "disabled".
 */
export function credentialProblem(name: string, value: string | undefined): string | undefined {
  if (value === undefined || value === '' || value === 'disabled') {
    return undefined;
  }
  return `${name} is set. Tests never call a model: unset it or set it to "disabled".`;
}

/** The message every blocked network connection reports. */
export const networkBlockedMessage =
  'Network access is blocked in tests. Inject an HttpClient that serves fixtures.';

/** The message every read of the real clock reports. */
export const clockBlockedMessage =
  'The real clock is blocked in tests. Inject a Clock, or build a Date from a fixed value.';

/** The fast-check seed used when HABITAT_TEST_SEED is not set, so every run draws the same cases. */
export const defaultPropertySeed = 20261201;

/**
 * The seed for property tests: HABITAT_TEST_SEED if it is set, for exploratory runs, otherwise
 * `defaultPropertySeed`. Throws if the variable is set to anything but a safe integer.
 */
export function propertySeed(value: string | undefined): number {
  if (value === undefined || value === '') {
    return defaultPropertySeed;
  }
  const seed = Number(value);
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(seed)) {
    throw new Error(`HABITAT_TEST_SEED must be an integer, got ${JSON.stringify(value)}.`);
  }
  return seed;
}

const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost']);

// A Windows pipe path on another machine (\\server\pipe\name) is a network connection.
const remotePipePath = /^[\\/]{2}(?![.?][\\/])/;

/**
 * Whether `Socket.prototype.connect` called with `args` stays on this machine: a loopback host
 * (the default when none is given) or a local pipe or socket path.
 */
export function isLocalConnection(args: readonly unknown[]): boolean {
  let first = args[0];
  // net.connect and http pass their already normalized [options, listener] pair as one argument.
  if (Array.isArray(first)) {
    first = (first as unknown[])[0];
  }
  if (typeof first === 'string') {
    return !remotePipePath.test(first);
  }
  if (typeof first === 'number') {
    return isLoopback(args[1]);
  }
  if (typeof first === 'object' && first !== null) {
    const { host, path } = first as { host?: unknown; path?: unknown };
    if (typeof path === 'string') {
      return !remotePipePath.test(path);
    }
    return isLoopback(host);
  }
  return false;
}

function isLoopback(host: unknown): boolean {
  return (
    host === undefined || host === null || (typeof host === 'string' && loopbackHosts.has(host))
  );
}

const installed = Symbol.for('habitat.testGuardsInstalled');

/**
 * Refuses to run with a credential in `env`, then blocks fetch, non-loopback sockets and the real
 * clock, and fixes the fast-check seed. Safe to call more than once.
 */
export function installGuards(env: NodeJS.ProcessEnv): void {
  for (const name of credentialVariables) {
    const problem = credentialProblem(name, env[name]);
    if (problem !== undefined) {
      throw new Error(problem);
    }
  }
  fc.configureGlobal({ ...fc.readConfigureGlobal(), seed: propertySeed(env.HABITAT_TEST_SEED) });

  const scope = globalThis as typeof globalThis & { [installed]?: true };
  if (scope[installed] === true) {
    return;
  }
  scope[installed] = true;

  globalThis.fetch = (): never => {
    throw new Error(networkBlockedMessage);
  };

  // http, https, tls and undici all open their connections through net.Socket. Loopback stays open
  // so that servers a test starts can be called.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- applied below with the socket as this
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
    if (!isLocalConnection(args)) {
      throw new Error(networkBlockedMessage);
    }
    return Reflect.apply(connect, this, args) as net.Socket;
  };

  // Fixed instants (new Date(ms), Date.UTC) stay available as test oracles; only readings of the
  // current time are blocked. performance.now is left alone because vitest times tests with it.
  // eslint-disable-next-line no-restricted-syntax -- the guard has to replace the global Date
  const PlatformDate = globalThis.Date;
  const blockedNow = (): never => {
    throw new Error(clockBlockedMessage);
  };
  // eslint-disable-next-line no-restricted-syntax -- the guard has to replace the global Date
  globalThis.Date = new Proxy(PlatformDate, {
    apply: blockedNow,
    construct(target, args, newTarget) {
      if (args.length === 0) {
        blockedNow();
      }
      return Reflect.construct(target, args, newTarget) as object;
    },
    get(target, property, receiver) {
      return property === 'now' ? blockedNow : (Reflect.get(target, property, receiver) as unknown);
    },
  });
}

installGuards(process.env);
