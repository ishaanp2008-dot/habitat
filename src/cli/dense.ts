import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HabitatError } from '../contracts/errors.ts';
import type { StoreWriter } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { Embedder, EmbedderError } from '../search/dense/embedder.ts';
import { dataPaths, openDataStore } from '../ingest/data-dir.ts';
import {
  loadLocalModelEmbedder,
  RUNTIME_PACKAGE,
  type LocalModelOptions,
} from '../search/dense/local.ts';
import { resolvePath, type CliIo } from './command.ts';

/**
 * The dense model's folder under `HABITAT_MODEL_DIR`, and the id its chunk vectors are stored
 * under in a snapshot.
 */
export const DENSE_MODEL_ID = 'Xenova/bge-small-en-v1.5';

/** Chunks embedded per call to the model while a snapshot is built. */
export const EMBED_BATCH_SIZE = 32;

/** Where the dense model is. Without `modelDir`, nothing is embedded and search is lexical only. */
export interface DenseOptions {
  /** The folder holding `DENSE_MODEL_ID`, from `HABITAT_MODEL_DIR`. */
  readonly modelDir?: string;
  /**
   * Loads the model named by `options.id`; the default is the optional local runtime. The embedder
   * it returns must carry that id. Tests pass a stand-in.
   */
  readonly loadEmbedder?: (options: LocalModelOptions) => Promise<Result<Embedder, EmbedderError>>;
}

/** The dense options of a run: `HABITAT_MODEL_DIR` resolved against the working directory. */
export function denseOptions(io: Pick<CliIo, 'cwd' | 'env'>): DenseOptions {
  const dir = io.env.HABITAT_MODEL_DIR?.trim();
  return dir === undefined || dir === '' ? {} : { modelDir: resolvePath(io, dir) };
}

/** Loads `DENSE_MODEL_ID` from `modelDir` with the configured loader. */
export function loadDenseModel(
  modelDir: string,
  options: DenseOptions,
): Promise<Result<Embedder, EmbedderError>> {
  const load = options.loadEmbedder ?? loadLocalModelEmbedder;
  return load({ modelDir: join(modelDir, DENSE_MODEL_ID), id: DENSE_MODEL_ID });
}

/**
 * Embeds every chunk of the working store that has no vector for `embedder.id` yet, in batches of
 * `EMBED_BATCH_SIZE`, and stores the vectors under that id. Each batch is written as it is made,
 * so an interrupted run resumes where it stopped. Resolves to the number of chunks embedded; fails
 * with `E_BAD_INPUT` when the model fails on a batch.
 */
export async function embedChunks(
  store: Pick<StoreWriter, 'chunksWithoutVectors' | 'writeChunkVectors'>,
  embedder: Embedder,
): Promise<Result<number, HabitatError>> {
  const chunks = store.chunksWithoutVectors(embedder.id);
  for (let start = 0; start < chunks.length; start += EMBED_BATCH_SIZE) {
    const batch = chunks.slice(start, start + EMBED_BATCH_SIZE);
    let vectors: Float32Array[];
    try {
      vectors = await embedder.embed(batch.map((chunk) => chunk.text));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return err({
        code: 'E_BAD_INPUT',
        message: `E_BAD_INPUT: the dense model failed while embedding chunks (${reason}); check HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot.`,
      });
    }
    store.writeChunkVectors(
      embedder.id,
      batch.map((chunk, i) => ({
        passage: chunk.passage,
        n: chunk.n,
        vector: vectors[i] ?? new Float32Array(0),
      })),
    );
  }
  return ok(chunks.length);
}

/**
 * What `habitat demo` and `habitat snapshot build` print in their help about vectors; both run
 * `embedBeforeBuild`, so it is true of both.
 */
export const DENSE_VECTORS_USAGE = `Vectors: with HABITAT_MODEL_DIR set and the optional ${RUNTIME_PACKAGE} package
installed, the build first embeds every chunk that has no vector with the model in
<HABITAT_MODEL_DIR>/${DENSE_MODEL_ID}, so serve and mcp can rank by meaning as
well as by words. Without the package it says so and embeds nothing; a model folder
that lacks the model files or fails to load stops the build. Without HABITAT_MODEL_DIR
nothing is embedded. Vectors do not change the snapshot id, and search over a snapshot
without them is lexical only.
`;

/**
 * Embeds, before a snapshot is built from the data directory `root`, every chunk of its working
 * store that has no vector for `DENSE_MODEL_ID`, and writes one line to stdout saying what it did.
 * It runs only when `HABITAT_MODEL_DIR` is set and the working store exists. A model runtime that
 * is not installed is reported and nothing is embedded; a model that is missing or fails to load
 * or run fails with `E_BAD_INPUT`, before anything is built.
 */
export async function embedBeforeBuild(
  io: Pick<CliIo, 'cwd' | 'env' | 'stdout'>,
  root: string,
  dense: Pick<DenseOptions, 'loadEmbedder'>,
): Promise<Result<null, HabitatError>> {
  const { modelDir } = denseOptions(io);
  const paths = dataPaths(root);
  // A missing working store is left to the build, which reports it without creating one.
  if (modelDir === undefined || !existsSync(paths.workDb)) {
    return ok(null);
  }
  const loaded = await loadDenseModel(modelDir, dense);
  if (!loaded.ok) {
    if (loaded.error.code === 'runtime_unavailable') {
      io.stdout(`embedded nothing: ${loaded.error.detail}\n`);
      return ok(null);
    }
    return err({
      code: 'E_BAD_INPUT',
      message: `E_BAD_INPUT: cannot load ${DENSE_MODEL_ID} from ${modelDir} (${loaded.error.code}: ${loaded.error.detail}); fix HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot.`,
    });
  }
  const opened = openDataStore(paths);
  if (!opened.ok) {
    return opened;
  }
  try {
    const embedded = await embedChunks(opened.value, loaded.value);
    if (!embedded.ok) {
      return embedded;
    }
    io.stdout(`embedded ${String(embedded.value)} chunks with ${DENSE_MODEL_ID}\n`);
    return ok(null);
  } finally {
    opened.value.close();
  }
}
