import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeMismatch, openServed } from '../../../src/cli/compose.ts';
import { DENSE_MODEL_ID } from '../../../src/cli/dense.ts';
import { createSnapshotCommand } from '../../../src/cli/snapshot.ts';
import { run } from '../../../src/cli/main.ts';
import { memoryIo } from '../../../src/cli/testing.ts';
import type { Manifest } from '../../../src/contracts/records.ts';
import type { SourceId } from '../../../src/contracts/ids.ts';
import { searchInput } from '../../../src/contracts/tools.ts';
import { err, ok } from '../../../src/core/result.ts';
import type { Embedder } from '../../../src/search/dense/embedder.ts';
import { HashingEmbedder } from '../../../src/search/dense/hashing.ts';
import { openSnapshot } from '../../../src/store/snapshot.ts';
import { buildDemoSnapshot, repoRoot, type DemoSnapshot } from './demo-snapshot.ts';

let demo: DemoSnapshot;
let manifest: Manifest;

// A stand-in for the dense model: hashing vectors stored under the real model's id.
const hashing = new HashingEmbedder(16);
const standIn: Embedder = { id: DENSE_MODEL_ID, dim: 16, embed: (texts) => hashing.embed(texts) };

const modelMissing = () =>
  Promise.resolve(
    err({ code: 'model_missing', detail: 'model files missing: config.json' } as const),
  );

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  const file = openSnapshot(demo.path);
  if (!file.ok) {
    throw new Error(file.error.message);
  }
  manifest = file.value.snapshot().manifest;
  file.value.close();
});

afterAll(() => {
  demo.remove();
});

const statusOf = async (path: string, options: Parameters<typeof openServed>[1]) => {
  const opened = await openServed(path, options);
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  try {
    const status = opened.value.service.status();
    return { retrieval: opened.value.retrieval, dense: status.ok ? status.value.dense : null };
  } finally {
    opened.value.close();
  }
};

describe('codeMismatch', () => {
  it('accepts a snapshot this checkout built', () => {
    expect(codeMismatch(manifest)).toBeUndefined();
  });

  it.each([
    ['encodingVersion', { encodingVersion: 99 }],
    ['chunkerVersion', { chunkerVersion: 99 }],
    ['metricMapHash', { metricMapHash: '0'.repeat(64) }],
    ['sec normalizer version', { normalizers: [['sec', 99]] }],
    ['other normalizer version', { normalizers: [['other', 1]] }],
  ] as const)('refuses a snapshot whose %s differs', (field, change) => {
    const refused = codeMismatch({ ...manifest, ...change } as Manifest);
    expect(refused?.code).toBe('E_SNAPSHOT_CODE_MISMATCH');
    expect(refused?.message).toContain(`the file's ${field} is `);
  });

  it('names a source this checkout has no normalizer for as absent', () => {
    const normalizers: Manifest['normalizers'] = [['other' as SourceId, 1]];
    expect(codeMismatch({ ...manifest, normalizers })?.message).toContain("this code's is absent");
  });
});

describe('openServed', () => {
  it('refuses a missing path, a folder and a file that is not SQLite before the store sees them', async () => {
    const missing = join(demo.dir, 'missing.habitat');
    const opened = await openServed(missing, {});
    expect(opened.ok ? undefined : opened.error).toEqual({
      code: 'E_SNAPSHOT_NOT_FOUND',
      message: `E_SNAPSHOT_NOT_FOUND: ${missing} does not exist; pass a .habitat file written by habitat snapshot build.`,
    });
    const text = join(demo.dir, 'notes.habitat');
    writeFileSync(text, 'not a database');
    const invalid = await openServed(text, {});
    expect(invalid.ok ? undefined : invalid.error.code).toBe('E_SNAPSHOT_INVALID');
    const folder = await openServed(demo.dir, {});
    expect(folder.ok ? undefined : folder.error.message).toContain('is not a file');
  });

  it('refuses a copy whose rows were edited, unless told not to verify, and so do serve and mcp', async () => {
    const folder = join(demo.dir, 'tampered');
    mkdirSync(folder, { recursive: true });
    const copy = join(folder, basename(demo.path));
    copyFileSync(demo.path, copy);
    chmodSync(copy, 0o644);
    const db = new DatabaseSync(copy);
    const row = db.prepare('SELECT id, value FROM assertion ORDER BY id LIMIT 1').get() as {
      id: Uint8Array;
      value: string;
    };
    const { value } = row;
    const changed = value.startsWith('9') ? `8${value.slice(1)}` : `9${value.slice(1)}`;
    db.prepare('UPDATE assertion SET value = ? WHERE id = ?').run(changed, row.id);
    db.close();
    const id = Buffer.from(row.id).toString('hex');

    const refused = await openServed(copy, {});
    expect(refused.ok ? undefined : refused.error).toEqual({
      code: 'E_SNAPSHOT_INVALID',
      message: `E_SNAPSHOT_INVALID: the assertion row ${id} does not hash to its id.`,
    });
    const trusted = await openServed(copy, { verify: false });
    expect(trusted.ok).toBe(true);
    if (trusted.ok) {
      trusted.value.close();
    }
    for (const args of [
      ['serve', '--snapshot', copy, '--port', '0'],
      ['mcp', '--snapshot', copy],
    ]) {
      const io = memoryIo(repoRoot, {});
      expect(await run(args, io)).toBe(1);
      expect(io.err()).toBe(
        `habitat: E_SNAPSHOT_INVALID: the assertion row ${id} does not hash to its id.
`,
      );
      expect(io.out()).toBe('');
    }
  });

  it.each([
    [
      'chunk',
      "UPDATE chunk SET text = 'Edited text.' WHERE rowid = 1",
      'the chunk row 1 is not chunk 0 of passage [0-9a-f]{64} as the chunker cuts it',
    ],
    [
      'chunk_fts',
      `INSERT INTO chunk_fts (chunk_fts, rowid, heading, text)
       SELECT 'delete', rowid, heading, text FROM chunk WHERE rowid = 1`,
      'the chunk_fts index does not hold exactly the terms of chunk row 1',
    ],
  ])(
    'refuses a copy whose %s table was edited, and so do serve and mcp',
    async (name, sql, why) => {
      const folder = join(demo.dir, `tampered-${name}`);
      mkdirSync(folder, { recursive: true });
      const copy = join(folder, basename(demo.path));
      copyFileSync(demo.path, copy);
      chmodSync(copy, 0o644);
      const db = new DatabaseSync(copy);
      db.exec(sql);
      db.close();
      const message = `E_SNAPSHOT_INVALID: ${why}\\.`;

      const refused = await openServed(copy, {});
      expect(refused.ok ? undefined : refused.error.message).toMatch(new RegExp(`^${message}$`));
      for (const args of [
        ['serve', '--snapshot', copy, '--port', '0'],
        ['mcp', '--snapshot', copy],
      ]) {
        const io = memoryIo(repoRoot, {});
        expect(await run(args, io)).toBe(1);
        expect(io.err()).toMatch(new RegExp(`^habitat: ${message}\\n$`));
        expect(io.out()).toBe('');
      }
    },
  );

  it('never loads the model for a snapshot that holds no vectors of it', async () => {
    const asked: string[] = [];
    const result = await statusOf(demo.path, {
      modelDir: join(demo.dir, 'models'),
      loadEmbedder: (options) => {
        asked.push(options.id);
        return Promise.resolve(ok(standIn));
      },
    });
    expect(asked).toEqual([]);
    expect(result).toEqual({
      retrieval: { mode: 'lexical' },
      dense: {
        available: false,
        reason: `the snapshot holds no vectors for ${DENSE_MODEL_ID}; build it with HABITAT_MODEL_DIR set`,
      },
    });
  });
});

// These run last: building with a model writes vectors into the demo's working store, and the
// rebuilt file replaces the demo file, whose snapshot id the vectors do not change.
describe('a snapshot built with HABITAT_MODEL_DIR set', () => {
  let built: string;
  const modelDir = (): string => join(demo.dir, 'models');
  const build = (command: ReturnType<typeof createSnapshotCommand>) => {
    const io = memoryIo(repoRoot, { HABITAT_MODEL_DIR: modelDir() });
    return { io, code: command.run(['build', '--data', join(demo.dir, 'd')], io) };
  };

  beforeAll(async () => {
    const asked: string[] = [];
    const command = createSnapshotCommand({
      loadEmbedder: (options) => {
        asked.push(options.modelDir, options.id);
        return Promise.resolve(ok(standIn));
      },
    });
    const first = build(command);
    expect(await first.code).toBe(0);
    expect(asked).toEqual([join(modelDir(), DENSE_MODEL_ID), DENSE_MODEL_ID]);
    expect(first.io.out()).toMatch(
      /^embedded [1-9]\d* chunks with Xenova\/bge-small-en-v1\.5\nsnapshot [0-9a-f]{64}\n/,
    );
    built = /^file (.+)$/m.exec(first.io.out())?.[1] ?? '';
    const again = build(command);
    expect(await again.code).toBe(0);
    expect(again.io.out()).toMatch(/^embedded 0 chunks with /);
  });

  it('fails the build, writing nothing, when the model does not load', async () => {
    const { io, code } = build(createSnapshotCommand({ loadEmbedder: modelMissing }));
    expect(await code).toBe(1);
    expect(io.out()).toBe('');
    expect(io.err()).toBe(
      `habitat: E_BAD_INPUT: cannot load ${DENSE_MODEL_ID} from ${modelDir()} (model_missing: model files missing: config.json); fix HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot.\n`,
    );
  });

  it('searches lexically and says why when the model does not load at serve time', async () => {
    expect(await statusOf(built, { modelDir: modelDir(), loadEmbedder: modelMissing })).toEqual({
      retrieval: { mode: 'lexical' },
      dense: { available: false, reason: 'model_missing: model files missing: config.json' },
    });
  });

  it('searches lexically when the loaded model has another dimension', async () => {
    const narrow = new HashingEmbedder(8);
    const other: Embedder = { id: DENSE_MODEL_ID, dim: 8, embed: (texts) => narrow.embed(texts) };
    const result = await statusOf(built, {
      modelDir: modelDir(),
      loadEmbedder: () => Promise.resolve(ok(other)),
    });
    expect(result.dense).toEqual({
      available: false,
      reason: `the snapshot holds no 8-dimension vectors for ${DENSE_MODEL_ID}`,
    });
  });

  it('fuses dense and lexical ranks over the vectors the build wrote', async () => {
    const options = { modelDir: modelDir(), loadEmbedder: () => Promise.resolve(ok(standIn)) };
    expect(await statusOf(built, options)).toEqual({
      retrieval: { mode: 'fused', vectorId: DENSE_MODEL_ID },
      dense: { available: true, reason: null },
    });
    const opened = await openServed(built, options);
    if (!opened.ok) {
      throw new Error(opened.error.message);
    }
    try {
      const answer = await opened.value.service.search(
        searchInput.parse({ query: 'ability to repay qualified mortgage' }),
      );
      const hits = answer.ok ? answer.value.hits : [];
      expect(hits[0]?.ref).toBe('12 CFR 1026.43');
      expect(hits.some((hit) => hit.match.denseRank !== null)).toBe(true);
    } finally {
      opened.value.close();
    }
  });
});
