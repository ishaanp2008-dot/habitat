import { readFileSync } from 'node:fs';
import type { HabitatError } from '../contracts/errors.ts';
import { RECORD_KINDS } from '../contracts/records.ts';
import { systemClock } from '../core/system-clock.ts';
import { err, ok, type Result } from '../core/result.ts';
import { DiskBlobStore, FetchLog } from '../ingest/blobs.ts';
import { dataPaths, openDataStore } from '../ingest/data-dir.ts';
import { httpClientFromEnv, secUserAgentError, userAgentFrom } from '../ingest/http.ts';
import {
  onlineSource,
  replaySource,
  runIngest,
  type ByteSource,
  type IngestReport,
  type IngestRun,
} from '../ingest/pipeline.ts';
import { readFixtureLog, storeReplayLog } from '../ingest/replay.ts';
import { ecfrIngest, parseCompanyList, parsePartList, secIngest } from '../ingest/sources.ts';
import type { WorkingStore } from '../store/working.ts';
import {
  dataDir,
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
  type Command,
} from './command.ts';

const usage = `Usage: habitat ingest --source sec --companies <file> [options]
       habitat ingest --source ecfr --parts <title:part,...> [options]

Fetches one source, normalizes it and commits the new records to the working store
(<data>/work.db) in one transaction. A run that finds nothing new commits nothing.

Options:
  --source <sec|ecfr>     The source to ingest.
  --companies <file>      SEC only: a file of CIKs, one per line; # starts a comment.
  --parts <list>          eCFR only: parts as title:part, comma-separated (12:1026,31:1010).
  --offline               Fetch nothing: replay a fetch log. Without --fixtures it replays
                          the data directory's own log.
  --fixtures <dir>        With --offline: replay <dir>/MANIFEST.json and <dir>/blobs.
  --skip-missing          With --offline: leave out planned items the log lacks and list
                          them, instead of failing with E_OFFLINE_MISS.
  --data <dir>            The data directory (default: HABITAT_DATA_DIR, else .data).
  -h, --help              Show this message.

Online runs send HABITAT_USER_AGENT as the client identity (habitat-dev/0.1 when unset).
SEC hosts are refused while it is unset: the SEC asks for a contact address in it.
`;

const options = {
  source: { type: 'string' },
  companies: { type: 'string' },
  parts: { type: 'string' },
  offline: { type: 'boolean' },
  fixtures: { type: 'string' },
  'skip-missing': { type: 'boolean' },
  data: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

function parseIngestFlags(argv: readonly string[]) {
  return parseFlags({ args: [...argv], options, allowPositionals: true });
}

/** The option values of `habitat ingest`, typed from its options table. */
export type IngestValues = Extract<
  ReturnType<typeof parseIngestFlags>,
  { ok: true }
>['value']['values'];

type Values = IngestValues;

/** Why the flags do not describe a run, or undefined when they do. */
function flagProblem(values: Values, positionals: readonly string[]): string | undefined {
  if (positionals.length > 0) {
    return `unexpected argument: ${positionals.join(' ')}`;
  }
  if (values.source !== 'sec' && values.source !== 'ecfr') {
    return values.source === undefined
      ? '--source is required'
      : `--source must be sec or ecfr, not ${values.source}`;
  }
  if (values.source === 'sec' && (values.companies === undefined || values.parts !== undefined)) {
    return '--source sec takes --companies <file> and no --parts';
  }
  if (values.source === 'ecfr' && (values.parts === undefined || values.companies !== undefined)) {
    return '--source ecfr takes --parts <list> and no --companies';
  }
  if (
    values.offline !== true &&
    (values.fixtures !== undefined || values['skip-missing'] === true)
  ) {
    return '--fixtures and --skip-missing need --offline';
  }
  return undefined;
}

function readCompanies(io: CliIo, file: string): Result<readonly string[], HabitatError> {
  const path = resolvePath(io, file);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return err({
      code: 'E_BAD_INPUT',
      message: `E_BAD_INPUT: cannot read the companies file ${path}; check --companies.`,
    });
  }
  return parseCompanyList(text);
}

function byteSource(
  io: CliIo,
  values: Values,
  store: WorkingStore,
  root: string,
): Result<ByteSource, HabitatError> {
  const paths = dataPaths(root);
  const blobs = new DiskBlobStore(paths.blobs);
  const log = new FetchLog(store, systemClock);
  if (values.offline !== true) {
    return ok(onlineSource({ http: httpClientFromEnv(io.env), blobs, log }));
  }
  const skipMissing = values['skip-missing'] === true;
  if (values.fixtures === undefined) {
    return ok(replaySource(storeReplayLog(log, blobs, paths.workDb), { skipMissing }));
  }
  const fixtures = readFixtureLog(resolvePath(io, values.fixtures));
  return fixtures.ok ? ok(replaySource(fixtures.value, { skipMissing })) : fixtures;
}

function printReport(io: CliIo, report: IngestReport, offline: boolean): void {
  const held = offline ? 'from the log' : 'already held';
  io.stdout(
    `${report.source}: ${String(report.planned)} planned, ${String(report.requested)} fetched, ` +
      `${String(report.reused)} ${held}, ${String(report.missing.length)} missing, ${String(report.units)} units\n`,
  );
  for (const item of report.missing) {
    io.stdout(`  missing ${item.url} (cursor ${item.cursor})\n`);
  }
  const { commit } = report;
  if (commit.seq === null) {
    io.stdout(`nothing new; snapshot ${commit.snapshot} unchanged\n`);
    return;
  }
  const added = new Map(commit.added);
  const counts = RECORD_KINDS.map((kind) => `${kind} ${String(added.get(kind) ?? 0)}`).join(', ');
  io.stdout(`commit ${String(commit.seq)} added ${counts}\nsnapshot ${commit.snapshot}\n`);
}

/**
 * Runs `run` as `habitat ingest` would with the option values given: it opens the data directory's
 * working store, fetches or replays as the values say, prints the report and resolves to the exit
 * code. The values are not checked for consistency here; `habitat ingest` checks them first.
 */
export async function ingestWith<Config, Parsed>(
  io: CliIo,
  values: Values,
  run: IngestRun<Config, Parsed>,
): Promise<number> {
  const root = dataDir(io, values.data);
  const opened = openDataStore(dataPaths(root));
  if (!opened.ok) {
    return reportError(io, opened.error);
  }
  const store = opened.value;
  try {
    const source = byteSource(io, values, store, root);
    if (!source.ok) {
      return reportError(io, source.error);
    }
    const report = await runIngest(run, { source: source.value, store, clock: systemClock });
    if (!report.ok) {
      return reportError(io, report.error);
    }
    printReport(io, report.value, values.offline === true);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `habitat ingest`: fetch or replay one source and commit its new records. */
export const ingestCommand: Command = {
  name: 'ingest',
  summary: 'Fetch or replay one source and commit its new records.',
  usage,
  async run(argv, io) {
    const parsed = parseIngestFlags(argv);
    if (!parsed.ok) {
      return reportUsage(io, 'ingest', parsed.error);
    }
    const { values, positionals } = parsed.value;
    if (values.help === true) {
      io.stdout(usage);
      return EXIT_OK;
    }
    const problem = flagProblem(values, positionals);
    if (problem !== undefined) {
      return reportUsage(io, 'ingest', problem);
    }
    if (values.source === 'ecfr') {
      const parts = parsePartList(values.parts ?? '');
      if (!parts.ok) {
        // A --parts value that does not parse is a usage mistake, so it exits 2 like the others.
        const what = parts.error.message.replace(/^E_BAD_INPUT: /, '').replace(/[.]$/, '');
        return reportUsage(io, 'ingest', what);
      }
      return ingestWith(io, values, ecfrIngest(parts.value));
    }
    if (values.offline !== true && userAgentFrom(io.env) === undefined) {
      return reportError(io, secUserAgentError('https://data.sec.gov/'));
    }
    const ciks = readCompanies(io, values.companies ?? '');
    const run = ciks.ok ? secIngest(ciks.value) : ciks;
    return run.ok ? ingestWith(io, values, run.value) : reportError(io, run.error);
  },
};
