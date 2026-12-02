import { describe, expect, it } from 'vitest';
import {
  ecfrEntityKey,
  isPeriodClass,
  parseAccession,
  parseConceptId,
  parseCanonicalDecimal,
  parseEntityKey,
  parseRecordId,
  parseSha256Hex,
  parseSnapshotId,
  PERIOD_CLASSES,
  secEntityKey,
} from './ids.ts';

const hex64 = 'a'.repeat(64);

describe('entity keys', () => {
  it.each(['sec:cik:0000320193', 'ecfr:12:1026', 'ecfr:31:1010'])('accepts %s', (key) => {
    expect(parseEntityKey(key)).toEqual({ ok: true, value: key });
  });

  it.each([
    'sec:cik:320193',
    'ecfr:012:1026',
    'ecfr:12:01026',
    'SEC:cik:0000320193',
    ' ecfr:12:1026',
  ])('rejects %j, so one entity has one key', (key) => {
    expect(parseEntityKey(key)).toEqual({
      ok: false,
      error: { code: 'entity_key_malformed', input: key },
    });
  });

  it('pads a CIK to ten digits and rejects a CIK that is not digits', () => {
    expect(secEntityKey('320193')).toEqual({ ok: true, value: 'sec:cik:0000320193' });
    expect(secEntityKey('0000320193')).toEqual({ ok: true, value: 'sec:cik:0000320193' });
    expect(secEntityKey('32O193').ok).toBe(false);
    expect(secEntityKey('12345678901').ok).toBe(false);
  });

  it('builds eCFR keys from numbers and rejects non-positive ones', () => {
    expect(ecfrEntityKey(12, 1026)).toEqual({ ok: true, value: 'ecfr:12:1026' });
    expect(ecfrEntityKey(0, 1026).ok).toBe(false);
    expect(ecfrEntityKey(12, 1.5).ok).toBe(false);
  });
});

describe('other identifiers', () => {
  it('accepts taxonomy-qualified concepts only', () => {
    expect(parseConceptId('us-gaap:Revenues').ok).toBe(true);
    expect(parseConceptId('dei:EntityCommonStockSharesOutstanding').ok).toBe(true);
    expect(parseConceptId('Revenues').ok).toBe(false);
    expect(parseConceptId('US-GAAP:Revenues').ok).toBe(false);
  });

  it('accepts lower-case 64-character hex for record ids, snapshot ids and digests only', () => {
    for (const parse of [parseRecordId, parseSnapshotId, parseSha256Hex]) {
      expect(parse(hex64).ok).toBe(true);
      expect(parse(hex64.toUpperCase()).ok).toBe(false);
      expect(parse(hex64.slice(1)).ok).toBe(false);
      expect(parse(`${hex64}0`).ok).toBe(false);
    }
  });

  it('accepts accessions in the dashed form only', () => {
    expect(parseAccession('0000320193-23-000106').ok).toBe(true);
    expect(parseAccession('000032019323000106').ok).toBe(false);
  });

  it('recognizes exactly the eight period classes', () => {
    expect(PERIOD_CLASSES).toHaveLength(8);
    expect(PERIOD_CLASSES.every(isPeriodClass)).toBe(true);
    expect(isPeriodClass('I-FY')).toBe(false);
    expect(isPeriodClass('fy')).toBe(false);
  });
});

describe('canonical decimals', () => {
  it.each(['0', '7', '-7', '0.1', '-0.0001', '383285000000', '9007199254740993', '2.97'])(
    'accepts %s',
    (value) => {
      expect(parseCanonicalDecimal(value).ok).toBe(true);
    },
  );

  it.each(['-0', '0.0', '0.10', '1.', '.5', '007', '+1', '1E+3', '1e3', '', ' 1', '1,000'])(
    'rejects %j, so equal numbers have equal strings',
    (value) => {
      expect(parseCanonicalDecimal(value)).toEqual({
        ok: false,
        error: { code: 'decimal_not_canonical', input: value },
      });
    },
  );
});
