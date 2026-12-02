import type { HabitatError } from '../../contracts/errors.ts';
import type { Accession, IsoDate } from '../../contracts/ids.ts';
import type { FilingDraft } from '../../contracts/records.ts';
import { err, ok, type Result } from '../../core/result.ts';
import type { CompanyFacts, SubmissionRow, Submissions, SubmissionsPage } from './parse.ts';

/** Everything fetched for one company. Any number of copies of each file, in any order. */
export interface CompanyFiles {
  readonly companyFacts: readonly CompanyFacts[];
  readonly submissions: readonly Submissions[];
  /** Older submissions pages by file name. */
  readonly pages: readonly { readonly name: string; readonly page: SubmissionsPage }[];
}

interface AccessionFacts {
  readonly form: string;
  readonly filed: IsoDate;
  readonly fy: number | null;
  readonly fp: string | null;
  /** The latest period end among the accession's facts, cover-page (`dei`) facts aside. */
  latestEnd: IsoDate | null;
  latestAnyEnd: IsoDate;
}

/** An error of the SEC source, its message starting with its code. */
export function secError(code: HabitatError['code'], message: string): HabitatError {
  return { code, message: `${code}: ${message}` };
}

function collectAccessions(
  files: CompanyFiles,
): Result<Map<Accession, AccessionFacts>, HabitatError> {
  const accessions = new Map<Accession, AccessionFacts>();
  for (const facts of files.companyFacts) {
    for (const concept of facts.concepts) {
      const cover = concept.concept.startsWith('dei:');
      for (const { rows } of concept.units) {
        for (const row of rows) {
          const seen = accessions.get(row.accn);
          if (seen === undefined) {
            accessions.set(row.accn, {
              form: row.form,
              filed: row.filed,
              fy: row.fy,
              fp: row.fp,
              latestEnd: cover ? null : row.end,
              latestAnyEnd: row.end,
            });
            continue;
          }
          if (seen.fy !== row.fy || seen.fp !== row.fp) {
            return err(secError('E_SEC_FISCAL_VARIES', `fy or fp varies within ${row.accn}`));
          }
          if (seen.form !== row.form || seen.filed !== row.filed) {
            return err(
              secError('E_SEC_FILING_CONFLICT', `form or filed varies within ${row.accn}`),
            );
          }
          if (!cover && (seen.latestEnd === null || row.end > seen.latestEnd)) {
            seen.latestEnd = row.end;
          }
          if (row.end > seen.latestAnyEnd) {
            seen.latestAnyEnd = row.end;
          }
        }
      }
    }
  }
  return ok(accessions);
}

function submissionRows(files: CompanyFiles): Result<Map<Accession, SubmissionRow>, HabitatError> {
  const rows = new Map<Accession, SubmissionRow>();
  const tables = [
    ...files.submissions.map((s) => s.filings),
    ...files.pages.map((p) => p.page.filings),
  ];
  for (const table of tables) {
    for (const row of table) {
      const seen = rows.get(row.accession);
      if (seen === undefined) {
        rows.set(row.accession, row);
      } else if (
        seen.filingDate !== row.filingDate ||
        seen.reportDate !== row.reportDate ||
        seen.accepted !== row.accepted ||
        seen.form !== row.form
      ) {
        return err(secError('E_SEC_FILING_CONFLICT', `submissions disagree on ${row.accession}`));
      }
    }
  }
  return ok(rows);
}

// Submissions are complete when every older page that a copy of the main file names was fetched.
function submissionsComplete(files: CompanyFiles): boolean {
  const held = new Set(files.pages.map((p) => p.name));
  return (
    files.submissions.length > 0 &&
    files.submissions.every((s) => s.olderPages.every((name) => held.has(name)))
  );
}

/**
 * One filing draft per accession in the companyfacts files. A filing takes its form, dates and
 * report date from submissions when its accession is there; otherwise its report date is the
 * latest period end among its facts, cover-page `dei` facts aside unless they are all it has.
 * Fails with `E_SEC_ACCESSION_MISSING` when every submissions page was fetched and still lacks an
 * accession, `E_SEC_FISCAL_VARIES` when `fy` or `fp` varies within one, and
 * `E_SEC_FILING_CONFLICT` when copies disagree about one.
 */
export function filingDrafts(
  cik: string,
  files: CompanyFiles,
): Result<Map<Accession, FilingDraft>, HabitatError> {
  const facts = collectAccessions(files);
  if (!facts.ok) {
    return facts;
  }
  const rows = submissionRows(files);
  if (!rows.ok) {
    return rows;
  }
  const complete = submissionsComplete(files);
  const filings = new Map<Accession, FilingDraft>();
  for (const [accession, fact] of facts.value) {
    const row = rows.value.get(accession);
    if (row === undefined && complete) {
      return err(
        secError('E_SEC_ACCESSION_MISSING', `${accession} is in companyfacts, not in submissions`),
      );
    }
    const common = { accession, cik, fy: fact.fy, fp: fact.fp };
    filings.set(
      accession,
      row === undefined
        ? {
            ...common,
            form: fact.form,
            filed: fact.filed,
            accepted: null,
            reportDate: fact.latestEnd ?? fact.latestAnyEnd,
            reportDateFrom: 'facts',
          }
        : {
            ...common,
            form: row.form,
            filed: row.filingDate,
            accepted: row.accepted,
            reportDate: row.reportDate,
            reportDateFrom: 'submissions',
          },
    );
  }
  return ok(filings);
}
