import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { err, ok } from '../core/result.ts';
import type { Embedder } from '../search/dense/embedder.ts';
import { HashingEmbedder } from '../search/dense/hashing.ts';
import type { LocalModelOptions } from '../search/dense/local.ts';
import { createDemoCommand } from './demo.ts';
import { DENSE_MODEL_ID, DENSE_VECTORS_USAGE } from './dense.ts';
import { run } from './main.ts';
import { createSnapshotCommand } from './snapshot.ts';
import { memoryIo, scratchDir } from './testing.ts';

const FIXTURE_SNAPSHOT = '76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85';

describe('habitat demo', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeAll(() => {
    dir = scratchDir('hab-demo-');
  });
  afterAll(() => {
    dir.remove();
  });

  it('builds the fixture snapshot in .data/demo under the working directory by default', async () => {
    const io = memoryIo(dir.path, { HABITAT_DATA_DIR: join(dir.path, 'elsewhere') });
    expect(await run(['demo'], io)).toBe(0);
    expect(io.err()).toBe('');
    const file = join(dir.path, '.data', 'demo', 'snapshots', `${FIXTURE_SNAPSHOT}.habitat`);
    expect(io.out()).toContain(`built snapshot ${FIXTURE_SNAPSHOT}\nfile ${file}\n`);
    expect(io.out()).toContain(`serve it with: npm run habitat -- serve --snapshot ${file}\n`);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(dir.path, 'elsewhere'))).toBe(false);
  });

  it('commits nothing new when run again and rebuilds the same file', async () => {
    const io = memoryIo(dir.path);
    expect(await run(['demo', '--data', '.data/demo'], io)).toBe(0);
    expect(io.out().match(/^nothing new; snapshot /gm)).toHaveLength(2);
    expect(io.out()).toContain(`built snapshot ${FIXTURE_SNAPSHOT}\n`);
  });

  it('prints its help and refuses arguments it does not take', async () => {
    const help = memoryIo(dir.path);
    expect(await run(['demo', '--help'], help)).toBe(0);
    expect(help.out()).toMatch(/^Usage: habitat demo \[--data <dir>\]/);
    const extra = memoryIo(dir.path);
    expect(await run(['demo', 'now'], extra)).toBe(2);
    expect(extra.err()).toBe(
      'habitat: E_BAD_INPUT: unexpected argument: now; run habitat demo --help.\n',
    );
    const unknown = memoryIo(dir.path);
    expect(await run(['demo', '--fast'], unknown)).toBe(2);
    expect(unknown.err()).toMatch(/^habitat: E_BAD_INPUT: unknown option '--fast'/);
  });
});

// Both commands that build a snapshot decide about vectors the same way.
describe('vectors in habitat demo and habitat snapshot build', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeAll(() => {
    dir = scratchDir('hab-demo-dense-');
  });
  afterAll(() => {
    dir.remove();
  });

  const hashing = new HashingEmbedder(16);
  const standIn: Embedder = { id: DENSE_MODEL_ID, dim: 16, embed: (texts) => hashing.embed(texts) };
  const loads: string[] = [];
  const loader = (result: 'model' | 'no runtime' | 'no model') => (options: LocalModelOptions) => {
    loads.push(options.modelDir);
    if (result === 'model') {
      return Promise.resolve(ok(standIn));
    }
    return Promise.resolve(
      err(
        result === 'no runtime'
          ? ({ code: 'runtime_unavailable', detail: 'the runtime is not installed' } as const)
          : ({ code: 'model_missing', detail: 'model files missing: config.json' } as const),
      ),
    );
  };
  const env = (): Record<string, string> => ({ HABITAT_MODEL_DIR: join(dir.path, 'models') });

  it('say the same thing about vectors in their help', () => {
    for (const command of [createDemoCommand({}), createSnapshotCommand({})]) {
      expect(command.usage.endsWith(DENSE_VECTORS_USAGE)).toBe(true);
    }
  });

  it('embed nothing and never load a model without HABITAT_MODEL_DIR', async () => {
    loads.length = 0;
    const io = memoryIo(dir.path);
    expect(
      await createDemoCommand({ loadEmbedder: loader('model') }).run(['--data', 'a'], io),
    ).toBe(0);
    const build = memoryIo(dir.path);
    const snapshot = createSnapshotCommand({ loadEmbedder: loader('model') });
    expect(await snapshot.run(['build', '--data', 'a'], build)).toBe(0);
    expect(loads).toEqual([]);
    expect(`${io.out()}${build.out()}`).not.toContain('embedded');
  });

  it('say so and embed nothing when the runtime is not installed', async () => {
    const io = memoryIo(dir.path, env());
    expect(
      await createDemoCommand({ loadEmbedder: loader('no runtime') }).run(['--data', 'b'], io),
    ).toBe(0);
    expect(io.out()).toContain('embedded nothing: the runtime is not installed\nbuilt snapshot ');
    const build = memoryIo(dir.path, env());
    const snapshot = createSnapshotCommand({ loadEmbedder: loader('no runtime') });
    expect(await snapshot.run(['build', '--data', 'b'], build)).toBe(0);
    expect(build.out()).toMatch(/^embedded nothing: the runtime is not installed\nsnapshot /);
  });

  it('embed every chunk with the model, and keep the snapshot id, when it loads', async () => {
    loads.length = 0;
    const io = memoryIo(dir.path, env());
    expect(
      await createDemoCommand({ loadEmbedder: loader('model') }).run(['--data', 'c'], io),
    ).toBe(0);
    expect(io.out()).toMatch(
      /\nembedded [1-9]\d* chunks with Xenova\/bge-small-en-v1\.5\nbuilt snapshot /,
    );
    expect(io.out()).toContain(`built snapshot ${FIXTURE_SNAPSHOT}\n`);
    const build = memoryIo(dir.path, env());
    const snapshot = createSnapshotCommand({ loadEmbedder: loader('model') });
    expect(await snapshot.run(['build', '--data', 'c'], build)).toBe(0);
    expect(build.out()).toMatch(/^embedded 0 chunks with /);
    expect(loads).toEqual([
      join(dir.path, 'models', DENSE_MODEL_ID),
      join(dir.path, 'models', DENSE_MODEL_ID),
    ]);
  });

  it('stop before building when the model folder is wrong', async () => {
    const io = memoryIo(dir.path, env());
    expect(
      await createDemoCommand({ loadEmbedder: loader('no model') }).run(['--data', 'd'], io),
    ).toBe(1);
    expect(io.out()).not.toContain('built snapshot');
    expect(io.err()).toMatch(
      /^habitat: E_BAD_INPUT: cannot load Xenova\/bge-small-en-v1\.5 from .* \(model_missing: model files missing: config\.json\); fix HABITAT_MODEL_DIR or unset it to build a lexical-only snapshot\.\n$/,
    );
  });
});
