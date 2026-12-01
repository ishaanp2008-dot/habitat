import { ErrorCode, type HabitatError } from '../contracts/errors.ts';

/** Host names that only this machine can send: the defaults of both allow-lists. */
export const LOOPBACK_NAMES: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * Who may reach the server. A `Host` header passes when it names a loopback host (at `port`, when
 * `port` is set) or equals an entry of `allowedHosts`. An `Origin` header passes when its host is
 * a loopback name or it equals an entry of `allowedOrigins`. Entries compare case-insensitively.
 */
export interface ReachPolicy {
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
  /** The port the server is bound to; null accepts a loopback host at any port. */
  readonly port: number | null;
}

/** The headers the reach check reads. */
export interface ReachHeaders {
  readonly host: string | undefined;
  readonly origin: string | undefined;
}

interface HostParts {
  readonly name: string;
  readonly port: number | null;
}

const hostPattern = /^(\[[0-9a-f:.]+\]|[^\s:[\]/@]+)(?::(\d{1,5}))?$/;

function parseHost(value: string): HostParts | null {
  const match = hostPattern.exec(value.toLowerCase());
  const name = match?.[1];
  if (match === null || name === undefined) {
    return null;
  }
  const port = match[2];
  return { name, port: port === undefined ? null : Number(port) };
}

function listed(value: string, entries: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return entries.some((entry) => entry.toLowerCase() === lower);
}

function hostAllowed(host: string, policy: ReachPolicy): boolean {
  if (listed(host, policy.allowedHosts)) {
    return true;
  }
  const parts = parseHost(host);
  if (parts === null || !LOOPBACK_NAMES.includes(parts.name)) {
    return false;
  }
  // A Host header without a port names port 80.
  return policy.port === null || (parts.port ?? 80) === policy.port;
}

function originAllowed(origin: string, policy: ReachPolicy): boolean {
  if (listed(origin, policy.allowedOrigins)) {
    return true;
  }
  if (!URL.canParse(origin)) {
    return false;
  }
  const url = new URL(origin);
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_NAMES.includes(url.hostname)
  );
}

/**
 * Checks a request's `Host` and `Origin` against `policy`; null when it may proceed. A missing
 * `Host` is refused. A missing `Origin` passes: only browsers send one, and a browser page on
 * another site is what the check keeps out (DNS rebinding and cross-site reads).
 */
export function checkReach(headers: ReachHeaders, policy: ReachPolicy): HabitatError | null {
  if (headers.host === undefined || !hostAllowed(headers.host, policy)) {
    return {
      code: ErrorCode.E_BAD_INPUT,
      message: `host ${JSON.stringify(headers.host ?? '')} is not served here; add it to HABITAT_ALLOWED_HOSTS to allow it`,
    };
  }
  if (headers.origin !== undefined && !originAllowed(headers.origin, policy)) {
    return {
      code: ErrorCode.E_BAD_INPUT,
      message: `origin ${JSON.stringify(headers.origin)} is not allowed; add it to HABITAT_ALLOWED_ORIGINS to allow it`,
    };
  }
  return null;
}
