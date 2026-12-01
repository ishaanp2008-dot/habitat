import { describe, expect, it } from 'vitest';
import type { Accession, ConceptId, Decimal, IsoDate } from '../../contracts/ids.ts';
import { normalizeCompany } from './normalize.ts';
import type { CompanyFacts } from './parse.ts';

// One companyfacts copy of a one-concept company whose single row, from its own accession, was
// filed on `filed`.
function copyFiledOn(filed: string, index: number): CompanyFacts {
  return {
    cik: '0000000001',
    entityName: 'Example Co',
    concepts: [
      {
        concept: 'us-gaap:Revenues' as ConceptId,
        label: 'Revenues',
        description: null,
        units: [
          {
            unit: 'USD',
            rows: [
              {
                start: null,
                end: '2024-03-01' as IsoDate,
                val: '5' as Decimal,
                accn: `0000000001-24-00000${String(index + 1)}` as Accession,
                fy: null,
                fp: null,
                form: '8-K',
                filed: filed as IsoDate,
              },
            ],
          },
        ],
      },
    ],
  };
}

function conceptDates(filedDates: readonly string[]): string[] {
  const result = normalizeCompany({
    companyFacts: filedDates.map(copyFiledOn),
    submissions: [],
    pages: [],
  });
  if (!result.ok) {
    throw new Error(`test setup: ${result.error.message}`);
  }
  return result.value.unit.drafts.flatMap((d) => (d.kind === 'concept' ? [d.record.asOf] : []));
}

describe('concept versions', () => {
  it('date a concept 1 January of the year of its copy’s newest filing date', () => {
    expect(conceptDates(['2024-03-02'])).toEqual(['2024-01-01']);
  });

  it('mint no new version for a copy refreshed later in the same year', () => {
    expect(conceptDates(['2024-03-02', '2024-11-05'])).toEqual(['2024-01-01']);
  });

  it('mint one version per year when copies span two years', () => {
    expect(conceptDates(['2024-03-02', '2025-02-01']).sort()).toEqual(['2024-01-01', '2025-01-01']);
  });
});
