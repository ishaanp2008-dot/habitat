import { renderCompact, renderStatus } from '../answer/compact.ts';
import { serializeEnvelope, serializeStatus } from '../answer/serialize.ts';
import { createAnswerService, type AnswerServiceOptions } from '../answer/service.ts';
import type { Retrieval } from '../api/app.ts';
import { createServeCommand, type OpenedSnapshot } from '../api/command.ts';
import type { HabitatError } from '../contracts/errors.ts';
import type { SourceId } from '../contracts/ids.ts';
import type { Manifest } from '../contracts/records.ts';
import type { StoreReader } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import { CODE_VERSIONS } from '../ingest/data-dir.ts';
import { createMcpHttpHandler } from '../mcp/http.ts';
import { mcpCommand } from '../mcp/command.ts';
import type { Embedder } from '../search/dense/embedder.ts';
import { ECFR_NORMALIZER_VERSION } from '../sources/ecfr/adapter.ts';
import { SEC_NORMALIZER_VERSION } from '../sources/sec/adapter.ts';
import { openSnapshot, verifySnapshot } from '../store/snapshot.ts';
import { resolvePath, type CliIo, type Command } from './command.ts';
import { DENSE_MODEL_ID, denseOptions, loadDenseModel, type DenseOptions } from './dense.ts';
import { snapshotFileError } from './snapshot-file.ts';

/** The normalizer version of each source in this checkout. */
const NORMALIZER_VERSIONS: ReadonlyMap<SourceId, number> = new Map<SourceId, number>([
  ['ecfr', ECFR_NORMALIZER_VERSION],
  ['sec', SEC_NORMALIZER_VERSION],
]);

function mismatch(field: string, file: string, code: string): HabitatError {
  return {
    code: 'E_SNAPSHOT_CODE_MISMATCH',
    message:
      `E_SNAPSHOT_CODE_MISMATCH: the file's ${field} is ${file} but this code's is ${code}; ` +
      'check out the commit that built it, or rebuild it with habitat ingest and habitat snapshot build.',
  };
}

/**
 * Why a snapshot built by other code may not be served, or undefined when the manifest's encoding
 * version, chunker version, metric map hash and every normalizer version match this checkout.
 */
export function codeMismatch(manifest: Manifest): HabitatError | undefined {
  const fields = [
    ['encodingVersion', manifest.encodingVersion, CODE_VERSIONS.encodingVersion],
    ['chunkerVersion', manifest.chunkerVersion, CODE_VERSIONS.chunkerVersion],
    ['metricMapHash', manifest.metricMapHash, CODE_VERSIONS.metricMapHash],
  ] as const;
  for (const [field, file, code] of fields) {
    if (file !== code) {
      return mismatch(field, String(file), String(code));
    }
  }
  for (const [source, version] of manifest.normalizers) {
    const code = NORMALIZER_VERSIONS.get(source);
    if (code !== version) {
      const running = code === undefined ? 'absent' : String(code);
      return mismatch(`${source} normalizer version`, String(version), running);
    }
  }
  return undefined;
}

// The embedder dense search uses, or why there is none. An embedder is used only when the snapshot
// holds vectors of the model, checked first so a lexical-only snapshot never pays for loading it,
// and the model loads with the same id and dimension.
async function denseSearch(
  reader: StoreReader,
  options: DenseOptions,
): Promise<{ readonly embedder: Embedder } | { readonly missing: string }> {
  if (options.modelDir === undefined) {
    return { missing: 'no model directory is configured (HABITAT_MODEL_DIR)' };
  }
  if (reader.chunkVectors(DENSE_MODEL_ID) === undefined) {
    return {
      missing: `the snapshot holds no vectors for ${DENSE_MODEL_ID}; build it with HABITAT_MODEL_DIR set`,
    };
  }
  const loaded = await loadDenseModel(options.modelDir, options);
  if (!loaded.ok) {
    return { missing: `${loaded.error.code}: ${loaded.error.detail}` };
  }
  const embedder = loaded.value;
  const vectors = reader.chunkVectors(embedder.id);
  return vectors?.dim === embedder.dim
    ? { embedder }
    : {
        missing: `the snapshot holds no ${String(embedder.dim)}-dimension vectors for ${embedder.id}`,
      };
}

/**
 * Opens the snapshot file at `path` read-only and builds the answer service over it: structured
 * resolution and lexical search always, dense search only when `options.modelDir` is given, the
 * model and its optional runtime load, and the snapshot holds vectors for it. Otherwise search is
 * lexical and the status answer says why dense search is unavailable. Fails with
 * `E_SNAPSHOT_NOT_FOUND` when the path is missing or not a file, `E_SNAPSHOT_INVALID` when it is
 * not SQLite, the store's error when the file cannot be opened, and
 * `E_SNAPSHOT_CODE_MISMATCH` (closing the file) when other code built it. Unless `verify` is
 * false it then checks the file as `habitat snapshot verify` does, and fails with that check's
 * `E_SNAPSHOT_INVALID` (closing the file) when a row does not hash to its id, the rows do not give
 * the manifest, or the file is not named after its id. This is the only place the served service
 * is constructed.
 */
export async function openServed(
  path: string,
  options: DenseOptions & { readonly verify?: boolean },
): Promise<Result<OpenedSnapshot, HabitatError>> {
  const notSnapshot = snapshotFileError(path);
  if (notSnapshot !== undefined) {
    return err(notSnapshot);
  }
  const opened = openSnapshot(path);
  if (!opened.ok) {
    return opened;
  }
  const file = opened.value;
  const refused = codeMismatch(file.snapshot().manifest);
  if (refused !== undefined) {
    file.close();
    return err(refused);
  }
  if (options.verify !== false) {
    const verified = verifySnapshot(path);
    if (!verified.ok) {
      file.close();
      return verified;
    }
  }
  const dense = await denseSearch(file, options);
  const serviceOptions: AnswerServiceOptions =
    'embedder' in dense
      ? { embedder: dense.embedder }
      : { embedder: null, embedderMissing: dense.missing };
  const retrieval: Retrieval =
    'embedder' in dense ? { mode: 'fused', vectorId: dense.embedder.id } : { mode: 'lexical' };
  return ok({
    service: createAnswerService(file, serviceOptions),
    retrieval,
    close: () => {
      file.close();
    },
  });
}

// A command whose dependencies read the invoking io (its working directory and environment). The
// name, summary and usage do not depend on the io, so they are read from one built for the help.
// Both commands end cleanly when the signal aborts, so SIGINT and SIGTERM are turned into it.
function perRun(build: (io: Pick<CliIo, 'cwd' | 'env'>) => Command): Command {
  const shown = build({ cwd: '.', env: {} });
  return {
    name: shown.name,
    summary: shown.summary,
    usage: shown.usage,
    stopsOnSignal: true,
    run: (argv, io) => build(io).run(argv, io),
  };
}

// Both transports write the compact text as MCP content and the canonical JSON as structured
// content, so an MCP result carries the same envelope bytes as the HTTP body.
const mcpOutput = {
  renderEnvelope: renderCompact,
  renderStatus,
  serializeEnvelope,
  serializeStatus,
} as const;

/**
 * `habitat serve`: the HTTP API over one snapshot file, with answers in the canonical
 * serialization, and the MCP Streamable HTTP endpoint at `/mcp` on the same server, whose text
 * content is the compact rendering. Relative paths resolve against the working directory.
 */
export const serveCommand: Command = perRun((io) =>
  createServeCommand({
    openSnapshot: (path, { verify }) =>
      openServed(resolvePath(io, path), { ...denseOptions(io), verify }),
    mcpHandler: (service, reach) => createMcpHttpHandler(service, { ...reach, ...mcpOutput }),
    serializeEnvelope,
    serializeStatus,
  }),
);

/**
 * `habitat mcp`: the MCP tools over stdio on one snapshot file, with compact text content and
 * canonical structured content. Serving ends when stdin ends or `io.signal` aborts (stdin is then
 * destroyed), and the snapshot is closed.
 */
export const mcpStdioCommand: Command = perRun((cwdEnv) => {
  let served: OpenedSnapshot | undefined;
  const command = mcpCommand({
    openService: async (path, { verify }) => {
      const opened = await openServed(resolvePath(cwdEnv, path), {
        ...denseOptions(cwdEnv),
        verify,
      });
      if (!opened.ok) {
        return opened;
      }
      served = opened.value;
      return ok(opened.value.service);
    },
    ...mcpOutput,
  });
  return {
    name: command.name,
    summary: command.summary,
    usage: command.usage,
    async run(argv, io) {
      const stop = (): void => {
        io.streams.stdin.destroy();
      };
      io.signal.addEventListener('abort', stop, { once: true });
      try {
        return await command.run(argv, io.streams);
      } finally {
        io.signal.removeEventListener('abort', stop);
        served?.close();
      }
    },
  };
});
