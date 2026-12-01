import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { SnapshotInfo } from '../contracts/store.ts';
import { dataPaths, openDataStore } from '../ingest/data-dir.ts';
import {
  buildSnapshot,
  openSnapshot,
  SNAPSHOT_EXTENSION,
  verifySnapshot,
} from '../store/snapshot.ts';
import {
  dataDir,
  EXIT_FAILURE,
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
  type Command,
} from './command.ts';
import {
  DENSE_MODEL_ID,
  denseOptions,
  embedChunks,
  loadDenseModel,
  type DenseOptions,
} from './dense.ts';
import { fileSize, notSqlite, SNAPSHOT_FILE_FIX } from './snapshot-file.ts';

const usage = `Usage: habitat snapshot build [--seq <n>] [--data <dir>]
       habitat snapshot verify <file>
       habitat snapshot list [--data <dir>]

build    Writes commit <n> of the working store (the latest by default) to
         <data>/snapshots/<id>.habitat, a read-only file named by its snapshot id, and
         prints the id, the path and the size. With HABITAT_MODEL_DIR set, it first
         embeds every chunk that has no vector with the dense model in that folder, so
         serve and mcp can rank by meaning as well as by words.
verify   Recomputes every record id, the digest, the manifest and the snapshot id of a
         file and checks them against the file and its name. Exits 0 when they match
         and 1 when they do not.
list     Lists the files in <data>/snapshots: id, commit, published date, records and
         size, oldest commit first.

Options:
  --seq <n>     build: the commit to export.
  --data <dir>  The data directory (default: HABITAT_DATA_DIR, else .data).
  -h, --help    Show this message.
`;

function badSeq(io: CliIo, text: string): number {
  return reportUsage(io, 'snapshot', `--seq must be a commit number, not ${text}`);
}

async function build(
  io: CliIo,
  argv: readonly string[],
  dense: Pick<DenseOptions, 'loadEmbedder'>,
): Promise<number> {
  const parsed = parseFlags({
    args: [...argv],
    options: { seq: { type: 'string' }, data: { type: 'string' } },
    allowPositionals: true,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'snapshot', parsed.error);
  }
  const { values, positionals } = parsed.value;
  if (positionals.length > 0) {
    return reportUsage(io, 'snapshot', `unexpected argument: ${positionals.join(' ')}`);
  }
  if (values.seq !== undefined && !/^[1-9]\d{0,9}$/.test(values.seq)) {
    return badSeq(io, values.seq);
  }
  const seq = values.seq === undefined ? undefined : Number(values.seq);
  const root = dataDir(io, values.data);
  const { modelDir } = denseOptions(io);
  // A missing working store is left to buildFile, which reports it without creating one.
  if (modelDir !== undefined && existsSync(dataPaths(root).workDb)) {
    const embedded = await embedStore(root, modelDir, dense);
    if (!embedded.ok) {
      return reportError(io, embedded.error);
    }
    io.stdout(`embedded ${String(embedded.value)} chunks with ${DENSE_MODEL_ID}\n`);
  }
  const built = buildFile(root, seq);
  if (!built.ok) {
    return reportError(io, built.error);
  }
  const { id, path, bytes } = built.value;
  io.stdout(`snapshot ${id}\nfile ${path}\nsize ${String(bytes)} bytes\n`);
  return EXIT_OK;
}

// Loads the dense model and embeds every chunk of the working store in `root` that has no vector.
async function embedStore(
  root: string,
  modelDir: string,
  dense: Pick<DenseOptions, 'loadEmbedder'>,
): Promise<Result<number, HabitatError>> {
  const loaded = await loadDenseModel(modelDir, dense);
  if (!loaded.ok) {
    return err({
      code: 'E_BAD_INPUT',
      message: `E_BAD_INPUT: cannot load ${DENSE_MODEL_ID} from ${modelDir} (${loaded.error.code}: ${loaded.error.detail}); fix HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot.`,
    });
  }
  const opened = openDataStore(dataPaths(root));
  if (!opened.ok) {
    return opened;
  }
  try {
    return await embedChunks(opened.value, loaded.value);
  } finally {
    opened.value.close();
  }
}

/** A snapshot file `buildFile` wrote: its id, its path and its size in bytes. */
export interface BuiltFile {
  readonly id: string;
  readonly path: string;
  readonly bytes: number;
}

/**
 * Writes commit `seq` (the latest when undefined) of the working store in the data directory
 * `root` to `<root>/snapshots/<id>.habitat`. Fails with `E_SNAPSHOT_NOT_FOUND`, creating nothing,
 * when there is no working store or nothing is committed, and otherwise with the store's error.
 */
export function buildFile(root: string, seq: number | undefined): Result<BuiltFile, HabitatError> {
  const paths = dataPaths(root);
  // Opening would create the directory and an empty store; a mistyped --data must not leave one.
  if (!existsSync(paths.workDb)) {
    return err({
      code: 'E_SNAPSHOT_NOT_FOUND',
      message: `E_SNAPSHOT_NOT_FOUND: no working store at ${paths.workDb}; run habitat ingest first or pass --data.`,
    });
  }
  const opened = openDataStore(paths);
  if (!opened.ok) {
    return opened;
  }
  const store = opened.value;
  try {
    const at = seq ?? store.latestSeq();
    if (at === 0) {
      return err({
        code: 'E_SNAPSHOT_NOT_FOUND',
        message: `E_SNAPSHOT_NOT_FOUND: nothing is committed in ${paths.workDb}; run habitat ingest first.`,
      });
    }
    const built = buildSnapshot(store, at, paths.snapshots);
    if (!built.ok) {
      return built;
    }
    return ok({
      id: built.value.id,
      path: built.value.path,
      bytes: statSync(built.value.path).size,
    });
  } finally {
    store.close();
  }
}

function verify(io: CliIo, argv: readonly string[]): number {
  const parsed = parseFlags({ args: [...argv], options: {}, allowPositionals: true });
  if (!parsed.ok) {
    return reportUsage(io, 'snapshot', parsed.error);
  }
  const [file, ...extra] = parsed.value.positionals;
  if (file === undefined || extra.length > 0) {
    return reportUsage(io, 'snapshot', 'snapshot verify takes exactly one file');
  }
  const path = resolvePath(io, file);
  const size = fileSize(path, SNAPSHOT_FILE_FIX);
  if (!size.ok) {
    return reportError(io, size.error);
  }
  const wrongKind = notSqlite(path);
  if (wrongKind !== undefined) {
    return reportError(io, wrongKind);
  }
  const verified = verifySnapshot(path);
  if (!verified.ok) {
    return reportError(io, verified.error);
  }
  io.stdout(`ok ${verified.value}\n`);
  return EXIT_OK;
}

interface Listed {
  readonly name: string;
  readonly info: SnapshotInfo;
  readonly bytes: number;
}

function list(io: CliIo, argv: readonly string[]): number {
  const parsed = parseFlags({
    args: [...argv],
    options: { data: { type: 'string' } },
    allowPositionals: true,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'snapshot', parsed.error);
  }
  if (parsed.value.positionals.length > 0) {
    return reportUsage(
      io,
      'snapshot',
      `unexpected argument: ${parsed.value.positionals.join(' ')}`,
    );
  }
  const dir = dataPaths(dataDir(io, parsed.value.values.data)).snapshots;
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(SNAPSHOT_EXTENSION));
  } catch {
    names = [];
  }
  if (names.length === 0) {
    io.stdout(`no snapshots in ${dir}\n`);
    return EXIT_OK;
  }
  const listed: Listed[] = [];
  let failed = false;
  for (const name of names) {
    const path = join(dir, name);
    const size = fileSize(path, `remove it from ${dir}`);
    if (!size.ok) {
      reportError(io, size.error);
      failed = true;
      continue;
    }
    const wrongKind = notSqlite(path);
    const opened =
      wrongKind === undefined ? openSnapshot(path) : { ok: false as const, error: wrongKind };
    if (!opened.ok) {
      reportError(io, opened.error);
      failed = true;
      continue;
    }
    listed.push({ name, info: opened.value.snapshot(), bytes: size.value });
    opened.value.close();
  }
  listed.sort(
    (a, b) => a.info.seq - b.info.seq || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  for (const { info, bytes } of listed) {
    const records = info.manifest.counts.reduce((sum, [, count]) => sum + count, 0);
    io.stdout(
      `${info.id}  commit ${String(info.seq)}  published ${info.published ?? 'none'}  ` +
        `${String(records)} records  ${String(bytes)} bytes\n`,
    );
  }
  return failed ? EXIT_FAILURE : EXIT_OK;
}

/**
 * `habitat snapshot build | verify | list`: export, check and list snapshot files. With
 * `HABITAT_MODEL_DIR` set, `build` first embeds every chunk that has no vector with the dense
 * model loaded through `dense.loadEmbedder` (by default the optional local runtime).
 */
export function createSnapshotCommand(dense: Pick<DenseOptions, 'loadEmbedder'>): Command {
  const actions = new Map<string, Action>([
    ['build', (io, argv) => build(io, argv, dense)],
    ['verify', verify],
    ['list', list],
  ]);
  return {
    name: 'snapshot',
    summary: 'Build, verify and list snapshot files.',
    usage,
    run: (argv, io) => runAction(actions, argv, io),
  };
}

/** `habitat snapshot` with the optional local runtime as its dense model loader. */
export const snapshotCommand: Command = createSnapshotCommand({});

type Action = (io: CliIo, argv: readonly string[]) => number | Promise<number>;

function runAction(
  actions: ReadonlyMap<string, Action>,
  argv: readonly string[],
  io: CliIo,
): Promise<number> {
  const [action, ...rest] = argv;
  if (action === '-h' || action === '--help' || rest.includes('-h') || rest.includes('--help')) {
    io.stdout(usage);
    return Promise.resolve(EXIT_OK);
  }
  const handler = action === undefined ? undefined : actions.get(action);
  if (handler === undefined) {
    const given = action === undefined ? 'no action given' : `unknown action: ${action}`;
    return Promise.resolve(reportUsage(io, 'snapshot', `${given}; use build, verify or list`));
  }
  return Promise.resolve(handler(io, rest));
}
