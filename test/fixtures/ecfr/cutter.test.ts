import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkKeeps,
  cutEcfrFixtures,
  cutSectionElement,
  CUTTER_VERSION,
  inForceVersion,
  responseDay,
  sha256Hex,
  trimVersionsList,
} from '../../../scripts/cut-ecfr-fixtures.ts';
import { parseIsoDate } from '../../../src/core/date.ts';
import { parseVersions } from '../../../src/sources/ecfr/parse-json.ts';
import { ecfrFixture, ecfrManifest } from './load.ts';

const samples = path.resolve(import.meta.dirname, '../../../.data/samples/ecfr');

describe('the eCFR fixture cutter', () => {
  it('keeps the committed fixtures small and every blob matching its manifest hash', () => {
    const manifest = ecfrManifest();
    expect(manifest.cutterVersion).toBe(CUTTER_VERSION);
    const total = manifest.files.reduce(
      (sum, file) => sum + ecfrFixture(file.name).bytes.length,
      0,
    );
    expect(total).toBeLessThan(500 * 1024);
    expect(manifest.files.map((file) => file.name)).toEqual(
      manifest.files.map((file) => file.name).sort(),
    );
  });

  it('cuts a section element byte for byte, and only a section that is there', () => {
    const whole = ecfrFixture('section-12-1026.43-2021-03-01.xml').bytes;
    const cut = cutSectionElement(whole, '1026.43');
    const text = new TextDecoder().decode(cut);
    expect(text.startsWith('<DIV8 N="1026.43" TYPE="SECTION"')).toBe(true);
    expect(text.endsWith('</DIV8>')).toBe(true);
    expect(new TextDecoder().decode(whole)).toContain(text);
    expect(() => cutSectionElement(whole, '1026.44')).toThrow('not in the part');
  });

  it('trims a versions list idempotently and keeps its count true', () => {
    const list = ecfrFixture('versions-31-1010.json').bytes;
    const keep = [{ identifier: '1010.330' }, { identifier: '1010.655', dates: ['2020-08-10'] }];
    const once = trimVersionsList(list, keep);
    expect(trimVersionsList(once, keep)).toEqual(once);
    const parsed = parseVersions(once);
    expect(
      parsed.ok && parsed.value.rows.map((row) => `${row.identifier}@${row.amendmentDate}`),
    ).toEqual(['1010.330@2016-12-23', '1010.330@2016-12-23', '1010.655@2020-08-10']);
  });

  it("refuses a cut that drops a section's first version or keeps a version with no text", () => {
    const parsed = parseVersions(ecfrFixture('versions-12-1026.json').bytes);
    const removed = parseVersions(ecfrFixture('versions-31-1010.json').bytes);
    if (!parsed.ok || !removed.ok) {
      throw new Error('fixtures do not parse');
    }
    const both = new Map([['1026.43', new Set(['2017-01-01', '2021-02-05'])]]);
    const floorOnly = new Map([['1026.43', new Set(['2017-01-01'])]]);
    expect(() => {
      checkKeeps(parsed.value, [{ identifier: '1026.43', dates: ['2021-02-05'] }], both);
    }).toThrow('1026.43 is cut without its first version, 2017-01-01');
    const twoDates = [{ identifier: '1026.43', dates: ['2017-01-01', '2021-02-05'] }];
    expect(() => {
      checkKeeps(parsed.value, twoDates, floorOnly);
    }).toThrow('1026.43 keeps 2021-02-05 but no text of it is cut');
    expect(() => {
      checkKeeps(parsed.value, twoDates, both);
    }).not.toThrow();
    // A section with no cut text at all is left out of the corpus, so its rows need no text.
    expect(() => {
      checkKeeps(removed.value, [{ identifier: '1010.655' }], new Map());
    }).not.toThrow();
    expect(() => {
      checkKeeps(parsed.value, [{ identifier: '1026.99' }], new Map());
    }).toThrow('no row of 1026.99');
  });

  it('names the version a dated response shows, refusing an ambiguous one', () => {
    const parsed = parseVersions(ecfrFixture('versions-12-1026.json').bytes);
    const on = parseIsoDate('2021-02-28');
    const early = parseIsoDate('2017-06-01');
    if (!parsed.ok || !on.ok || !early.ok) {
      throw new Error('fixtures do not parse');
    }
    expect(inForceVersion(parsed.value, '1026.43', on.value)).toEqual({
      amendmentDate: '2021-02-05',
      issueDate: '2021-02-05',
    });
    // 1026.10 was reissued on 2023-03-29, after this date, so the response's issue is unknown.
    expect(() => inForceVersion(parsed.value, '1026.10', early.value)).toThrow(
      'no unambiguous version',
    );
  });

  it('reads the response day from saved headers', () => {
    expect(responseDay('HTTP/1.1 200 OK\r\nDate: Tue, 01 Dec 2026 18:48:27 GMT\r\n')).toBe(
      '2026-12-01',
    );
    expect(() => responseDay('HTTP/1.1 200 OK\n')).toThrow('no Date line');
  });

  // The samples are not committed, so this check runs where they are present.
  it.skipIf(!existsSync(samples))(
    'reproduces the committed fixtures exactly from the saved samples',
    () => {
      const { manifest, blobs } = cutEcfrFixtures((name) =>
        Uint8Array.from(readFileSync(path.join(samples, name))),
      );
      expect(manifest).toEqual(ecfrManifest());
      for (const file of manifest.files) {
        const bytes = blobs.get(file.sha256);
        expect(bytes && sha256Hex(bytes)).toBe(file.sha256);
      }
    },
  );
});
