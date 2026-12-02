import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ECFR_IMPORT_IN_PROGRESS_DETAIL } from '../contracts/store.ts';
import { parseTitles } from '../sources/ecfr/parse-json.ts';
import { TITLES_URL } from '../sources/ecfr/plan.ts';
import { secAdapter } from '../sources/sec/adapter.ts';
import { blobName } from './blobs.ts';
import { ecfrIngest, parseCompanyList, parsePartList, secIngest } from './sources.ts';

describe('parseCompanyList', () => {
  it('reads one CIK per line, skipping blanks and # comments', () => {
    expect(parseCompanyList('# fixtures\r\n0000320193\n\n  98677  \n')).toEqual({
      ok: true,
      value: ['0000320193', '98677'],
    });
  });

  it('refuses a file that lists nothing', () => {
    const result = parseCompanyList('# none\n\n');
    expect(result.ok ? undefined : result.error.message).toBe(
      'E_BAD_INPUT: the companies file lists no CIK; put one per line.',
    );
  });
});

describe('parsePartList', () => {
  it('reads title:part pairs in order, dropping duplicates', () => {
    expect(parsePartList('12:1026, 31:1010,12:1026')).toEqual({
      ok: true,
      value: [
        { title: 12, part: 1026 },
        { title: 31, part: 1010 },
      ],
    });
  });

  it.each(['12', '12:', ':1026', '012:1026', '12:1026:1', '0:5', '12-1026', ''])(
    'refuses %j',
    (text) => {
      const result = parsePartList(text);
      expect(result.ok ? undefined : result.error.code).toBe('E_BAD_INPUT');
    },
  );
});

describe('secIngest', () => {
  it('pads CIKs to ten digits for the SEC adapter', () => {
    const run = secIngest(['320193']);
    expect(run.ok && run.value.adapter).toBe(secAdapter);
    expect(run.ok && run.value.config).toEqual({ ciks: ['0000320193'] });
  });

  it('refuses an entry that is not a CIK', () => {
    const run = secIngest(['320193', 'AAPL']);
    expect(run.ok ? undefined : run.error.message).toBe(
      'E_BAD_INPUT: not a CIK: "AAPL"; a CIK is 1 to 10 digits, one per line.',
    );
  });
});

describe('ecfrIngest', () => {
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../test/fixtures/ecfr/MANIFEST.json'), 'utf8'),
  ) as { files: { name: string; sha256: string }[] };
  const titlesBlob = manifest.files.find((f) => f.name === 'titles.json')?.sha256 ?? '';
  const titlesText = readFileSync(
    join(import.meta.dirname, '../../test/fixtures/ecfr/blobs', titlesBlob),
    'utf8',
  );

  function fetchedTitles(text: string) {
    const bytes = new TextEncoder().encode(text);
    const parsed = parseTitles(bytes);
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    return {
      item: { url: TITLES_URL, cursor: '-', unit: null },
      blob: blobName(bytes),
      parsed: parsed.value,
    };
  }

  it('plans the parts it was given', () => {
    const run = ecfrIngest([{ title: 12, part: 1026 }]);
    expect(run.config).toEqual({ parts: [{ title: 12, part: 1026 }] });
    expect(run.adapter.id).toBe('ecfr');
  });

  it('lets a run continue while titles.json reports no import', () => {
    expect(ecfrIngest([]).check?.([fetchedTitles(titlesText)])).toEqual({
      ok: true,
      value: undefined,
    });
    expect(ecfrIngest([]).check?.([])).toEqual({ ok: true, value: undefined });
  });

  it('stops a run while the newest titles.json reports an import in progress', () => {
    const importing = titlesText.replace('"import_in_progress":false', '"import_in_progress":true');
    expect(importing).not.toBe(titlesText);
    const result = ecfrIngest([]).check?.([fetchedTitles(importing)]);
    expect(result?.ok === false ? result.error.code : undefined).toBe('E_ECFR_IMPORT_IN_PROGRESS');
  });

  it('records the newest titles.json import flag for snapshot build, and none without one', () => {
    const importing = titlesText.replace('"import_in_progress":false', '"import_in_progress":true');
    const { detail } = ecfrIngest([]);
    expect(detail?.([fetchedTitles(titlesText)])).toEqual([
      [ECFR_IMPORT_IN_PROGRESS_DETAIL, 'false'],
    ]);
    expect(detail?.([fetchedTitles(importing)])).toEqual([
      [ECFR_IMPORT_IN_PROGRESS_DETAIL, 'true'],
    ]);
    expect(detail?.([])).toEqual([]);
  });
});
