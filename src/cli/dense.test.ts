import { describe, expect, it } from 'vitest';
import type { RecordId } from '../contracts/ids.ts';
import type { ChunkDraft, ChunkVector } from '../contracts/store.ts';
import { HashingEmbedder } from '../search/dense/hashing.ts';
import { denseOptions, EMBED_BATCH_SIZE, embedChunks } from './dense.ts';

const passage = 'a'.repeat(64) as RecordId;

function chunks(count: number): ChunkDraft[] {
  return Array.from({ length: count }, (_, n) => ({
    passage,
    n,
    heading: 'Heading',
    text: `chunk text ${String(n)}`,
    tokens: 3,
  }));
}

// A store holding `count` chunks without vectors, recording every write.
function store(count: number) {
  const written: { model: string; rows: readonly ChunkVector[] }[] = [];
  return {
    written,
    chunksWithoutVectors: () => chunks(count),
    writeChunkVectors: (model: string, rows: readonly ChunkVector[]) => {
      written.push({ model, rows });
    },
  };
}

describe('embedChunks', () => {
  it('embeds every chunk without a vector in batches and writes each batch as it is made', async () => {
    const target = store(EMBED_BATCH_SIZE + 1);
    const embedder = new HashingEmbedder(8);
    expect(await embedChunks(target, embedder)).toEqual({ ok: true, value: EMBED_BATCH_SIZE + 1 });
    expect(target.written.map((batch) => [batch.model, batch.rows.length])).toEqual([
      ['hashing-v1-8', EMBED_BATCH_SIZE],
      ['hashing-v1-8', 1],
    ]);
    const [last] = target.written[1]?.rows ?? [];
    expect(last?.vector).toEqual(embedder.embedOne(`chunk text ${String(EMBED_BATCH_SIZE)}`));
  });

  it('fails with E_BAD_INPUT, keeping the batches already written, when the model fails', async () => {
    const target = store(EMBED_BATCH_SIZE + 1);
    const hashing = new HashingEmbedder(8);
    let calls = 0;
    const failing = {
      id: hashing.id,
      dim: hashing.dim,
      embed: (texts: readonly string[]) => {
        calls += 1;
        return calls === 1 ? hashing.embed(texts) : Promise.reject(new Error('out of memory'));
      },
    };
    const result = await embedChunks(target, failing);
    expect(result.ok ? undefined : result.error).toEqual({
      code: 'E_BAD_INPUT',
      message:
        'E_BAD_INPUT: the dense model failed while embedding chunks (out of memory); check HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot.',
    });
    expect(target.written).toHaveLength(1);
  });
});

describe('denseOptions', () => {
  it('reads HABITAT_MODEL_DIR against the working directory, and treats empty as unset', () => {
    expect(denseOptions({ cwd: '/work', env: {} })).toEqual({});
    expect(denseOptions({ cwd: '/work', env: { HABITAT_MODEL_DIR: ' ' } })).toEqual({});
    const { modelDir } = denseOptions({ cwd: '/work', env: { HABITAT_MODEL_DIR: 'models' } });
    expect(modelDir?.endsWith('models')).toBe(true);
  });
});
