import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { err, ok, type Result } from '../../core/result.ts';
import type { Embedder, EmbedderError } from './embedder.ts';
import type { EmbeddingTensor, FeatureExtractor, TransformersRuntime } from './runtime-types.ts';

/** The optional runtime package, loaded only by `loadLocalModelEmbedder`. */
export const RUNTIME_PACKAGE = '@huggingface/transformers';

/** The files a model folder must hold, relative to it. The full-precision weights are required. */
export const LOCAL_MODEL_FILES: readonly string[] = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model.onnx',
];

/** Where the model is and what to call its vectors. */
export interface LocalModelOptions {
  /** The model folder, for example `<data>/models/Xenova/bge-small-en-v1.5`. */
  readonly modelDir: string;
  /** The embedder id vectors are stored under; it should change whenever the model files do. */
  readonly id: string;
  /** Loads the runtime module; the default imports `RUNTIME_PACKAGE`. Tests pass a stand-in. */
  readonly importRuntime?: () => Promise<unknown>;
}

async function importRuntimePackage(): Promise<unknown> {
  // A computed specifier keeps the package out of static resolution: type checking and bundling
  // work without it installed, and the import runs only when a model is asked for.
  const specifier: string = RUNTIME_PACKAGE;
  const module: unknown = await import(specifier);
  return module;
}

function isRuntime(value: unknown): value is TransformersRuntime {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as { env?: unknown; pipeline?: unknown };
  return (
    typeof candidate.pipeline === 'function' &&
    typeof candidate.env === 'object' &&
    candidate.env !== null
  );
}

// The vector length of a tensor holding `count` vectors, or null when it is not such a tensor.
function tensorDim(value: unknown, count: number): number | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const { dims, data } = value as { dims?: unknown; data?: unknown };
  if (!Array.isArray(dims) || dims.length !== 2 || !(data instanceof Float32Array)) {
    return null;
  }
  const [rows, dim] = dims as unknown[];
  const valid =
    rows === count &&
    typeof dim === 'number' &&
    Number.isSafeInteger(dim) &&
    dim > 0 &&
    data.length === count * dim;
  return valid ? dim : null;
}

interface Embedded {
  readonly dim: number;
  readonly vectors: Float32Array[];
}

async function run(extractor: FeatureExtractor, texts: readonly string[]): Promise<Embedded> {
  const output: EmbeddingTensor = await extractor([...texts], { pooling: 'cls', normalize: true });
  const dim = tensorDim(output, texts.length);
  if (dim === null) {
    throw new Error(`the model returned an output that is not ${String(texts.length)} vectors`);
  }
  const vectors = texts.map((_, i) => output.data.slice(i * dim, (i + 1) * dim));
  return { dim, vectors };
}

class LocalModelEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;
  readonly #extractor: FeatureExtractor;

  constructor(id: string, dim: number, extractor: FeatureExtractor) {
    this.id = id;
    this.dim = dim;
    this.#extractor = extractor;
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    const { dim, vectors } = await run(this.#extractor, texts);
    if (dim !== this.dim) {
      throw new Error(`the model changed dimension after loading (expected ${String(this.dim)})`);
    }
    return vectors;
  }
}

/**
 * Loads a local sentence-embedding model through the optional runtime, with remote models off so
 * nothing is downloaded. Vectors are the first token's (CLS) output scaled to unit length, at full
 * precision, which gives the same vector for a text whatever batch it is in. The dimension is read
 * from one probe embedding. Resolves to an error value, never a rejection, when a file of
 * `LOCAL_MODEL_FILES` is absent (`model_missing`, checked first, so the runtime is never loaded
 * for a missing model), the runtime is not installed (`runtime_unavailable`) or it fails to load or
 * run the model (`model_failed`). After a successful load, `embed` rejects when the runtime fails
 * or returns vectors of a different shape than the probe's.
 */
export async function loadLocalModelEmbedder(
  options: LocalModelOptions,
): Promise<Result<Embedder, EmbedderError>> {
  const modelDir = resolve(options.modelDir);
  const missing = LOCAL_MODEL_FILES.filter((file) => !existsSync(join(modelDir, file)));
  if (missing.length > 0) {
    return err({ code: 'model_missing', detail: `model files missing: ${missing.join(', ')}` });
  }
  let runtime: unknown;
  try {
    runtime = await (options.importRuntime ?? importRuntimePackage)();
  } catch {
    return err({ code: 'runtime_unavailable', detail: `${RUNTIME_PACKAGE} is not installed` });
  }
  if (!isRuntime(runtime)) {
    return err({
      code: 'runtime_unavailable',
      detail: `${RUNTIME_PACKAGE} does not export pipeline and env`,
    });
  }
  runtime.env.allowRemoteModels = false;
  runtime.env.allowLocalModels = true;
  runtime.env.localModelPath = dirname(modelDir);
  try {
    const extractor = await runtime.pipeline('feature-extraction', basename(modelDir), {
      dtype: 'fp32',
      device: 'cpu',
    });
    const { dim } = await run(extractor, ['dimension probe']);
    return ok(new LocalModelEmbedder(options.id, dim, extractor));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return err({ code: 'model_failed', detail: `the model could not be loaded: ${reason}` });
  }
}
