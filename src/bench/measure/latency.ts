import { Agent, request } from 'node:http';
import type { StoreReader } from '../../contracts/store.ts';
import { addDays, daysBetween } from '../../core/date.ts';
import { createRng } from '../../core/rng.ts';
import type { MonotonicClock } from '../../agent/model.ts';
import { METRICS } from '../../sources/sec/metrics.ts';
import { cikOf, labelQuery } from '../tasks/fact-reads.ts';
import { formatCount, formatMs, percentiles, type Percentiles } from './common.ts';

/** The answer routes a latency mix calls. */
export const REQUEST_KINDS = ['facts', 'search', 'passage', 'history'] as const;

/** One answer route. */
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** One request of the mix: its route and its path with the query string. */
export interface MixRequest {
  readonly kind: RequestKind;
  readonly path: string;
}

function query(path: string, params: Readonly<Record<string, string>>): string {
  return `${path}?${new URLSearchParams(params).toString()}`;
}

/**
 * A fixed mix of `perKind` requests of each route, drawn by `seed` from what the snapshot holds
 * and shuffled together: facts for a company, a metric it reports and one of its fiscal periods;
 * search for a section heading, a section's first sentence or a metric label; a passage by
 * citation on a day within its part's coverage; history for a fact cell or a section. Draws are
 * with replacement, so a pass can repeat a request. Throws a RangeError when the snapshot holds
 * no company or no regulation section.
 */
export function requestMix(reader: StoreReader, seed: string, perKind: number): MixRequest[] {
  const rng = createRng(seed).fork('latency-mix');
  const cells: Record<string, string>[] = [];
  const sections: {
    citation: string;
    from: string;
    days: number;
    heading: string;
    first: string;
  }[] = [];
  for (const entity of reader.entities()) {
    const cik = cikOf(entity);
    if (cik !== undefined) {
      const reported = new Set<string>(reader.conceptsOf(entity.key));
      const periods = reader.fiscalPeriods(entity.key);
      for (const metric of METRICS.filter((m) => m.candidates.some((c) => reported.has(c)))) {
        for (const { label } of periods) {
          if ((label.periodClass === 'instant') === (metric.periodKind === 'instant')) {
            cells.push({ entity: String(cik), metric: metric.name, period: labelQuery(label) });
          }
        }
      }
      continue;
    }
    const part = reader.coverage(entity.key).find((entry) => entry.kind === 'ecfr_part');
    if (part?.from === null || part?.from === undefined || part.to === null) {
      continue;
    }
    for (const citation of reader.passagePaths(entity.key)) {
      const current = reader.passageVersions(entity.key, citation).at(-1);
      const heading = (current?.heading ?? citation).replace(/^§\s*[\d.]+\s*/, '');
      const first = (current?.text ?? '').split('\n')[0]?.slice(0, 200) ?? '';
      sections.push({
        citation,
        from: part.from,
        days: daysBetween(part.from, part.to),
        heading,
        first,
      });
    }
  }
  if (cells.length === 0 || sections.length === 0) {
    throw new RangeError('a latency mix needs a snapshot with a company and a regulation section');
  }
  const pick = <T>(items: readonly T[]): T => items[rng.int(0, items.length - 1)] as T;
  const searches = [
    ...sections.flatMap((s) => [s.heading, s.first].filter((text) => text.trim() !== '')),
    ...METRICS.map((metric) => metric.label),
  ];
  const mix: MixRequest[] = [];
  for (let i = 0; i < perKind; i++) {
    const cell = pick(cells);
    mix.push({
      kind: 'facts',
      path: query('/v1/facts', {
        entities: cell.entity ?? '',
        metrics: cell.metric ?? '',
        periods: cell.period ?? '',
      }),
    });
    mix.push({ kind: 'search', path: query('/v1/search', { q: pick(searches) }) });
    const section = pick(sections);
    const valid = addDays(section.from as Parameters<typeof addDays>[0], rng.int(0, section.days));
    mix.push({
      kind: 'passage',
      path: query('/v1/passages', { citation: section.citation, valid }),
    });
    mix.push({
      kind: 'history',
      path:
        i % 2 === 0
          ? query('/v1/history', pick(cells))
          : query('/v1/history', { citation: pick(sections).citation }),
    });
  }
  return rng.shuffle(mix);
}

/** One timed request: its route, its HTTP status and its time from send to the last body byte. */
export interface TimedRequest {
  readonly kind: RequestKind;
  readonly status: number;
  readonly ms: number;
}

function get(agent: Agent, port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        agent,
        headers: { host: `127.0.0.1:${String(port)}` },
      },
      (res) => {
        res.on('data', () => undefined);
        res.on('end', () => {
          resolve(res.statusCode ?? 0);
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Sends `mix` to a server on 127.0.0.1:`port` one request at a time over one keep-alive
 * connection, timing each on `clock`. Resolves with every timing in order and the pass's total
 * time; rejects when a request fails below HTTP.
 */
export async function timeMix(
  port: number,
  mix: readonly MixRequest[],
  clock: MonotonicClock,
): Promise<{ readonly timed: TimedRequest[]; readonly totalMs: number }> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const timed: TimedRequest[] = [];
  const began = clock.nowMs();
  try {
    for (const item of mix) {
      const start = clock.nowMs();
      const status = await get(agent, port, item.path);
      timed.push({ kind: item.kind, status, ms: clock.nowMs() - start });
    }
  } finally {
    agent.destroy();
  }
  return { timed, totalMs: clock.nowMs() - began };
}

/** Latency of one phase: percentiles per route and over all routes, and HTTP statuses seen. */
export interface PhaseLatency {
  readonly byKind: Readonly<Record<RequestKind | 'all', Percentiles>>;
  readonly statuses: Readonly<Record<string, number>>;
}

/** The percentiles of a phase's timings, per route and over all of them. */
export function phaseLatency(timed: readonly TimedRequest[]): PhaseLatency {
  const of = (kind: RequestKind): Percentiles =>
    percentiles(timed.filter((t) => t.kind === kind).map((t) => t.ms));
  const statuses: Record<string, number> = {};
  for (const t of timed) {
    statuses[String(t.status)] = (statuses[String(t.status)] ?? 0) + 1;
  }
  return {
    byKind: {
      facts: of('facts'),
      search: of('search'),
      passage: of('passage'),
      history: of('history'),
      all: percentiles(timed.map((t) => t.ms)),
    },
    statuses,
  };
}

/** The latency results: the cold pass, the warm passes and warm requests per second. */
export interface LatencyResults {
  readonly cold: PhaseLatency;
  readonly warm: PhaseLatency;
  readonly warmRequestsPerSecond: number;
}

/** The latency table as Markdown: one row per phase and route. */
export function renderLatency(results: LatencyResults): string {
  const rows: string[] = [];
  // Nearest rank over fewer than 100 timings makes p99 the slowest one.
  let fewest: number | null = null;
  for (const phase of ['cold', 'warm'] as const) {
    for (const kind of [...REQUEST_KINDS, 'all'] as const) {
      const p = results[phase].byKind[kind];
      if (p.n > 0 && p.n < 100) {
        fewest = Math.min(fewest ?? p.n, p.n);
      }
      rows.push(
        `| ${phase} | ${kind} | ${formatCount(p.n)} | ${formatMs(p.p50)} | ${formatMs(p.p95)} | ${formatMs(p.p99)} |`,
      );
    }
  }
  const statuses = (phase: PhaseLatency): string =>
    Object.entries(phase.statuses)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([status, n]) => `${status} x ${formatCount(n)}`)
      .join(', ');
  return [
    '| Phase | Route | Requests | p50 ms | p95 ms | p99 ms |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
    ...rows,
    '',
    ...(fewest === null
      ? []
      : [
          'Percentiles are nearest-rank, so on a row with fewer than 100 requests (the smallest ' +
            `here has ${formatCount(fewest)}) p99 is the slowest request.`,
        ]),
    `Warm requests per second, one client, one request at a time: ${formatCount(results.warmRequestsPerSecond)}.`,
    `HTTP statuses: cold ${statuses(results.cold)}; warm ${statuses(results.warm)}.`,
  ].join('\n');
}
