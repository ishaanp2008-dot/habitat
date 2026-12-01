import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Embedder } from './embedder.ts';
import { LOCAL_MODEL_FILES, loadLocalModelEmbedder } from './local.ts';

interface Call {
  readonly task: string;
  readonly model: string;
  readonly options: unknown;
}

// A stand-in for the runtime module. Each text becomes [length, 1, 0, 0] (or wider), so tests can
// tell the vectors apart and see which options reached the pipeline.
function fakeRuntime(dims: (count: number) => number[] = (count) => [count, 4]) {
  const calls: Call[] = [];
  const extractions: unknown[] = [];
  const env = { allowRemoteModels: true, allowLocalModels: false, localModelPath: '' };
  const runtime = {
    env,
    pipeline: (task: string, model: string, options: unknown) => {
      calls.push({ task, model, options });
      return Promise.resolve((texts: string[], extractOptions: unknown) => {
        extractions.push({ texts, extractOptions });
        const shape = dims(texts.length);
        const width = shape[1] ?? 0;
        const data = new Float32Array(texts.length * width);
        texts.forEach((text, i) => {
          data[i * width] = text.length;
          data[i * width + 1] = 1;
        });
        return Promise.resolve({ dims: shape, data });
      });
    },
  };
  return { runtime, calls, extractions, env };
}

let root = '';
let modelDir = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'habitat-model-'));
  modelDir = join(root, 'models', 'test-model');
  mkdirSync(join(modelDir, 'onnx'), { recursive: true });
  for (const file of LOCAL_MODEL_FILES) {
    writeFileSync(join(modelDir, file), '');
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('loadLocalModelEmbedder', () => {
  it('returns runtime_unavailable when the runtime cannot be imported', async () => {
    const result = await loadLocalModelEmbedder({
      modelDir,
      id: 'm',
      importRuntime: () => Promise.reject(new Error('Cannot find package')),
    });
    expect(result).toEqual({
      ok: false,
      error: { code: 'runtime_unavailable', detail: '@huggingface/transformers is not installed' },
    });
  });

  it('returns runtime_unavailable when the module lacks pipeline or env', async () => {
    for (const module of [null, {}, { pipeline: () => undefined }, { env: {}, pipeline: 1 }]) {
      const result = await loadLocalModelEmbedder({
        modelDir,
        id: 'm',
        importRuntime: () => Promise.resolve(module),
      });
      expect(result.ok ? null : result.error.code).toBe('runtime_unavailable');
    }
  });

  it('returns model_missing naming each absent file, before importing the runtime', async () => {
    const { runtime, calls } = fakeRuntime();
    let imports = 0;
    const result = await loadLocalModelEmbedder({
      modelDir: join(root, 'nowhere'),
      id: 'm',
      importRuntime: () => {
        imports++;
        return Promise.resolve(runtime);
      },
    });
    expect(imports).toBe(0);
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'model_missing',
        detail: `model files missing: ${LOCAL_MODEL_FILES.join(', ')}`,
      },
    });
    expect(calls).toEqual([]);
  });

  it('loads offline from the model folder with CLS pooling, normalization and full precision', async () => {
    const { runtime, calls, extractions, env } = fakeRuntime();
    const result = await loadLocalModelEmbedder({
      modelDir,
      id: 'test-model@fp32',
      importRuntime: () => Promise.resolve(runtime),
    });
    expect(result.ok).toBe(true);
    const embedder = (result as { value: Embedder }).value;
    expect(env).toEqual({
      allowRemoteModels: false,
      allowLocalModels: true,
      localModelPath: join(root, 'models'),
    });
    expect(calls).toEqual([
      {
        task: 'feature-extraction',
        model: 'test-model',
        options: { dtype: 'fp32', device: 'cpu' },
      },
    ]);
    expect([embedder.id, embedder.dim]).toEqual(['test-model@fp32', 4]);
    const vectors = await embedder.embed(['ab', 'abcd']);
    expect(vectors.map((vector) => [...vector])).toEqual([
      [2, 1, 0, 0],
      [4, 1, 0, 0],
    ]);
    expect(extractions.at(-1)).toEqual({
      texts: ['ab', 'abcd'],
      extractOptions: { pooling: 'cls', normalize: true },
    });
    const before = extractions.length;
    expect(await embedder.embed([])).toEqual([]);
    expect(extractions).toHaveLength(before);
  });

  it('returns model_failed when the runtime cannot load the model or returns a bad shape', async () => {
    const failing = {
      env: {},
      pipeline: () => Promise.reject(new Error('Protobuf parsing failed')),
    };
    const loadWith = (module: unknown) =>
      loadLocalModelEmbedder({ modelDir, id: 'm', importRuntime: () => Promise.resolve(module) });
    expect(await loadWith(failing)).toEqual({
      ok: false,
      error: {
        code: 'model_failed',
        detail: 'the model could not be loaded: Protobuf parsing failed',
      },
    });
    for (const dims of [() => [1], () => [2, 4], () => [1, 0]]) {
      const result = await loadWith(fakeRuntime(dims).runtime);
      expect(result.ok ? null : result.error.code).toBe('model_failed');
    }
    const nothing = { env: {}, pipeline: () => Promise.resolve(() => Promise.resolve(null)) };
    expect(await loadWith(nothing)).toEqual({
      ok: false,
      error: {
        code: 'model_failed',
        detail: 'the model could not be loaded: the model returned an output that is not 1 vectors',
      },
    });
  });

  it('rejects an embed call when the runtime changes dimension after loading', async () => {
    let width = 4;
    const { runtime } = fakeRuntime((count) => [count, width]);
    const result = await loadLocalModelEmbedder({
      modelDir,
      id: 'm',
      importRuntime: () => Promise.resolve(runtime),
    });
    width = 3;
    const embedder = (result as { value: Embedder }).value;
    await expect(embedder.embed(['x'])).rejects.toThrow('changed dimension');
  });

  it('imports the real runtime package by default and never throws on an unusable model', async () => {
    // The model files exist but are empty: the runtime, when installed, fails to load them.
    const result = await loadLocalModelEmbedder({ modelDir, id: 'm' });
    expect(result.ok ? null : result.error.code).toMatch(/^(runtime_unavailable|model_failed)$/);
  }, 60_000);
});

// Runs only when HABITAT_MODEL_DIR points at a bge-small-en-v1.5 folder (with onnx/model.onnx).
const realModelDir = process.env.HABITAT_MODEL_DIR ?? '';

describe.skipIf(realModelDir === '')('the real local model', () => {
  it('embeds 384 floats per text and ranks a paraphrase above an unrelated sentence', async () => {
    const result = await loadLocalModelEmbedder({ modelDir: realModelDir, id: 'bge-small' });
    if (!result.ok) {
      throw new Error(`${result.error.code}: ${result.error.detail}`);
    }
    const [query, paraphrase, unrelated] = await result.value.embed([
      'How much revenue did the company report for its last fiscal year?',
      'Total net sales for the most recent fiscal year were reported in the annual filing.',
      'A creditor must make a reasonable determination of a consumer ability to repay a loan.',
    ]);
    const cosine = (a: Float32Array | undefined, b: Float32Array | undefined): number =>
      Array.from(a ?? []).reduce((sum, x, i) => sum + x * (b?.[i] ?? 0), 0);
    expect(result.value.dim).toBe(384);
    expect(query).toHaveLength(384);
    expect(cosine(query, query)).toBeCloseTo(1, 4);
    expect(cosine(query, paraphrase)).toBeGreaterThan(cosine(query, unrelated));
  }, 60_000);
});
