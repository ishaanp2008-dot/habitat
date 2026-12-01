import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from './main.ts';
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
    expect(io.out()).toContain(`serve it with: habitat serve --snapshot ${file}\n`);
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
    expect(unknown.err()).toMatch(/^habitat: E_BAD_INPUT: Unknown option '--fast'/);
  });
});
