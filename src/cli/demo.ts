import { fileURLToPath } from 'node:url';
import { ecfrIngest, secIngest } from '../ingest/sources.ts';
import {
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
  type Command,
} from './command.ts';
import { DENSE_VECTORS_USAGE, embedBeforeBuild, type DenseOptions } from './dense.ts';
import { ingestWith, type IngestValues } from './ingest.ts';
import { buildFile } from './snapshot.ts';

/** The companies cut into `test/fixtures/sec`: Apple and Tootsie Roll. */
const DEMO_COMPANIES: readonly string[] = ['0000320193', '0000098677'];

/** The regulation parts cut into `test/fixtures/ecfr`: 12 CFR Part 1026 and 31 CFR Part 1010. */
const DEMO_PARTS = [
  { title: 12, part: 1026 },
  { title: 31, part: 1010 },
] as const;

/** Where the demo writes when `--data` is not given. */
const DEMO_DATA_DIR = '.data/demo';

const fixtures = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));

const usage = `Usage: habitat demo [--data <dir>]

Builds a real snapshot from the fixtures committed in test/fixtures, with no network:
ingests the SEC fixtures (Apple and Tootsie Roll) and the eCFR fixtures (12 CFR Part
1026 and 31 CFR Part 1010) offline, builds the snapshot of the latest commit and prints
its id and path. Fixture files the plans name but the fixtures do not hold are listed
as missing and left out. Running it again commits nothing new and rebuilds the same file.

Options:
  --data <dir>  The data directory to write (default ${DEMO_DATA_DIR}). HABITAT_DATA_DIR is
                not read, so the demo never mixes fixtures into a store of live data.
  -h, --help    Show this message.

${DENSE_VECTORS_USAGE}`;

/**
 * `habitat demo`: ingest the committed fixtures offline, embed their chunks as `embedBeforeBuild`
 * decides (with `dense.loadEmbedder`, by default the optional local runtime), and build their
 * snapshot.
 */
export function createDemoCommand(dense: Pick<DenseOptions, 'loadEmbedder'>): Command {
  return {
    name: 'demo',
    summary: 'Build a snapshot from the committed fixtures, offline.',
    usage,
    run: (argv, io) => runDemo(argv, io, dense),
  };
}

/** `habitat demo` with the optional local runtime as its dense model loader. */
export const demoCommand: Command = createDemoCommand({});

async function runDemo(
  argv: readonly string[],
  io: CliIo,
  dense: Pick<DenseOptions, 'loadEmbedder'>,
): Promise<number> {
  const parsed = parseFlags({
    args: [...argv],
    options: { data: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'demo', parsed.error);
  }
  const { values, positionals } = parsed.value;
  if (values.help === true) {
    io.stdout(usage);
    return EXIT_OK;
  }
  if (positionals.length > 0) {
    return reportUsage(io, 'demo', `unexpected argument: ${positionals.join(' ')}`);
  }
  const root = resolvePath(io, values.data ?? DEMO_DATA_DIR);
  const offline = (source: 'sec' | 'ecfr'): IngestValues => ({
    source,
    offline: true,
    fixtures: `${fixtures}${source}`,
    'skip-missing': true,
    data: root,
  });
  const sec = secIngest(DEMO_COMPANIES);
  if (!sec.ok) {
    return reportError(io, sec.error);
  }
  const secCode = await ingestWith(io, offline('sec'), sec.value);
  if (secCode !== EXIT_OK) {
    return secCode;
  }
  const ecfrCode = await ingestWith(io, offline('ecfr'), ecfrIngest(DEMO_PARTS));
  if (ecfrCode !== EXIT_OK) {
    return ecfrCode;
  }
  const embedded = await embedBeforeBuild(io, root, dense);
  if (!embedded.ok) {
    return reportError(io, embedded.error);
  }
  const built = buildFile(root, undefined);
  if (!built.ok) {
    return reportError(io, built.error);
  }
  const { id, path, bytes } = built.value;
  io.stdout(
    `built snapshot ${id}\nfile ${path}\nsize ${String(bytes)} bytes\n` +
      `serve it with: npm run habitat -- serve --snapshot ${path}\n`,
  );
  return EXIT_OK;
}
