import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderCompact } from '../../../src/answer/compact.ts';
import { serializeEnvelope } from '../../../src/answer/serialize.ts';
import type { OpenedSnapshot } from '../../../src/api/command.ts';
import { openServed } from '../../../src/cli/compose.ts';
import { run } from '../../../src/cli/main.ts';
import { memoryIo } from '../../../src/cli/testing.ts';
import type { Envelope } from '../../../src/contracts/envelope.ts';
import type { HabitatError } from '../../../src/contracts/errors.ts';
import { factsInput, passageInput } from '../../../src/contracts/tools.ts';
import type { Result } from '../../../src/core/result.ts';
import { verifySnapshot } from '../../../src/store/snapshot.ts';
import { goldenRequests } from '../answers/requests.ts';
import {
  buildDemoSnapshot,
  DEMO_SNAPSHOT_ID,
  repoRoot,
  type DemoSnapshot,
} from './demo-snapshot.ts';

// The committed fixtures go through `habitat demo` into a snapshot file, and the file is read
// back through the composition root the server and the MCP command use. The expected values are
// read from the fixture files: Apple's 10-K for fiscal 2023 (accession 0000320193-23-000106), its
// 10-Q for the second quarter of fiscal 2023 (0000320193-23-000064) and the first quarter's 10-Q
// (0000320193-23-000006), and the two saved versions of 12 CFR 1026.43 either side of the
// amendment in force from 1 March 2021.
let demo: DemoSnapshot;
let served: OpenedSnapshot;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  const opened = await openServed(demo.path, {});
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  served = opened.value;
});

afterAll(() => {
  served.close();
  demo.remove();
});

function envelope(result: Result<Envelope, HabitatError>): Envelope {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('the demo snapshot through the real answer service', () => {
  it('is the golden fixture snapshot, served lexically because no model is configured', () => {
    const status = served.service.status();
    expect(status.ok && status.value.snapshot).toBe(DEMO_SNAPSHOT_ID);
    expect(status.ok && status.value.dense).toEqual({
      available: false,
      reason: 'no model directory is configured (HABITAT_MODEL_DIR)',
    });
    expect(served.retrieval).toEqual({ mode: 'lexical' });
  });

  it("answers Apple's fiscal 2023 revenue with the 10-K value", () => {
    const answer = envelope(
      served.service.facts(
        factsInput.parse({ entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] }),
      ),
    );
    const [fact] = answer.facts;
    expect(fact?.value).toBe('383285000000');
    expect(fact?.period).toMatchObject({ start: '2022-09-25', end: '2023-09-30' });
    expect(fact?.source.accession).toBe('0000320193-23-000106');
  });

  it('derives the second quarter of fiscal 2023 operating cash flow as H1 minus Q1, citing both', () => {
    const answer = envelope(
      served.service.facts(
        factsInput.parse({
          entities: ['AAPL'],
          metrics: ['operating_cash_flow'],
          periods: ['Q2 2023'],
        }),
      ),
    );
    const [fact] = answer.facts;
    expect(fact?.value).toBe('28560000000');
    expect(fact?.flags).toEqual(['derived']);
    expect(
      fact?.derived?.inputs.map((input) => [input.periodClass, input.value, input.accession]),
    ).toEqual([
      ['H1', '62565000000', '0000320193-23-000064'],
      ['Q1', '34005000000', '0000320193-23-000006'],
    ]);
  });

  it('reads 12 CFR 1026.43 as in force before its amendment and from the day it took effect', () => {
    const read = (valid: string) =>
      envelope(served.service.passage(passageInput.parse({ citation: '12 CFR 1026.43', valid })))
        .passages[0];
    const before = read('2021-02-28');
    const after = read('2021-03-01');
    expect(before?.validity).toMatchObject({ from: '2021-02-05', to: '2021-03-01' });
    expect(after?.validity).toMatchObject({ from: '2021-03-01', to: null });
    expect(before?.id).not.toBe(after?.id);
    expect(before?.text).not.toBe(after?.text);
    expect(read('2020-01-01')?.validity).toMatchObject({
      from: '2017-01-01',
      fromIsFloor: true,
      to: '2021-02-05',
    });
  });

  it.each(goldenRequests)(
    '%s from the file matches the bytes pinned from the working store',
    (name, request) => {
      const golden = readFileSync(
        join(repoRoot, 'test/integration/answers/golden', `${name}.golden`),
        'utf8',
      );
      const answer = envelope(served.service.facts(factsInput.parse(request)));
      expect(serializeEnvelope(answer)).toBe(golden);
      expect(renderCompact(answer)).toMatch(
        /^habitat snapshot 76a5b1a36e68 \| published 2026-11-06/,
      );
    },
  );
});

describe('snapshot verification', () => {
  it('passes for the demo file and fails for a copy with one byte of a value altered', async () => {
    expect(verifySnapshot(demo.path)).toEqual({ ok: true, value: DEMO_SNAPSHOT_ID });
    const bytes = readFileSync(demo.path);
    const value = Buffer.from('383285000000', 'latin1');
    const at = bytes.indexOf(value);
    expect(at).toBeGreaterThan(0);
    // 383285000000 becomes 383285000001: still a valid decimal, so only the record id check fails.
    bytes[at + value.length - 1] = '1'.charCodeAt(0);
    const altered = join(demo.dir, 'altered');
    mkdirSync(altered);
    const copy = join(altered, basename(demo.path));
    writeFileSync(copy, bytes);
    const result = verifySnapshot(copy);
    expect(result.ok ? undefined : result.error.code).toBe('E_SNAPSHOT_INVALID');
    expect(result.ok ? '' : result.error.message).toMatch(/does not hash to its id/);

    const io = memoryIo(repoRoot);
    expect(await run(['snapshot', 'verify', copy], io)).toBe(1);
    expect(io.err()).toMatch(/^habitat: E_SNAPSHOT_INVALID: /);
    const intact = join(demo.dir, 'intact');
    mkdirSync(intact);
    copyFileSync(demo.path, join(intact, basename(demo.path)));
    const again = memoryIo(repoRoot);
    expect(await run(['snapshot', 'verify', join(intact, basename(demo.path))], again)).toBe(0);
    expect(again.out()).toBe(`ok ${DEMO_SNAPSHOT_ID}\n`);
  });
});
