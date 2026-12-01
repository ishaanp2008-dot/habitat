import type { HabitatError } from '../../contracts/errors.ts';
import {
  secEntityKey,
  type Accession,
  type EntityKey,
  type IsoDate,
  type IsoTimestamp,
  type RecordId,
} from '../../contracts/ids.ts';
import {
  RECORD_KINDS,
  conceptAsOf,
  type ConceptDraft,
  type CoverageDraft,
  type EntityDraft,
  type FilingDraft,
  type SlotDraft,
} from '../../contracts/records.ts';
import type { NormalizedUnit } from '../../contracts/source.ts';
import { err, ok, type Result } from '../../core/result.ts';
import { compareFilings, labelCompany, type LabelInput, type LabelOutcome } from './labels.ts';
import type { CompanyFacts, SubmissionRow, Submissions, SubmissionsPage } from './parse.ts';
import { secDraftId, type SecDraft } from './record-id.ts';

/** Everything fetched for one company. Any number of copies of each file, in any order. */
export interface CompanyFiles {
  readonly companyFacts: readonly CompanyFacts[];
  readonly submissions: readonly Submissions[];
  /** Older submissions pages by file name. */
  readonly pages: readonly { readonly name: string; readonly page: SubmissionsPage }[];
}

/** A company's records, with what labelling decided, for `ingest` to report. */
export interface NormalizedCompany {
  readonly unit: NormalizedUnit;
  readonly entity: EntityKey;
  readonly labelling: LabelOutcome;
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

function failure(code: HabitatError['code'], message: string): HabitatError {
  return { code, message: `${code}: ${message}` };
}

function maxString<T extends string>(values: Iterable<T>): T | null {
  let best: T | null = null;
  for (const value of values) {
    if (best === null || value > best) {
      best = value;
    }
  }
  return best;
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
            return err(failure('E_SEC_FISCAL_VARIES', `fy or fp varies within ${row.accn}`));
          }
          if (seen.form !== row.form || seen.filed !== row.filed) {
            return err(failure('E_SEC_FILING_CONFLICT', `form or filed varies within ${row.accn}`));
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
        return err(failure('E_SEC_FILING_CONFLICT', `submissions disagree on ${row.accession}`));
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

function filingDrafts(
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
        failure('E_SEC_ACCESSION_MISSING', `${accession} is in companyfacts, not in submissions`),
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

function midnight(date: IsoDate): IsoTimestamp {
  return `${date}T00:00:00.000Z` as IsoTimestamp;
}

// Every companyfacts copy with the newest `filed` among its rows, which dates its concepts and,
// without submissions, its entity version. A file with no rows dates nothing and is refused.
function datedFacts(
  files: CompanyFiles,
): Result<{ readonly facts: CompanyFacts; readonly newest: IsoDate }[], HabitatError> {
  const dated: { facts: CompanyFacts; newest: IsoDate }[] = [];
  for (const facts of files.companyFacts) {
    const newest = maxString(
      facts.concepts.flatMap((c) => c.units.flatMap((u) => u.rows.map((r) => r.filed))),
    );
    if (newest === null) {
      return err(failure('E_SOURCE_SHAPE', `companyfacts of ${facts.cik} holds no facts`));
    }
    dated.push({ facts, newest });
  }
  return ok(dated);
}

function entityDrafts(
  key: EntityKey,
  files: CompanyFiles,
  facts: readonly { readonly facts: CompanyFacts; readonly newest: IsoDate }[],
): Result<EntityDraft[], HabitatError> {
  if (files.submissions.length === 0) {
    // Without submissions the name comes from companyfacts and the version is dated by its
    // newest filing, at midnight UTC.
    return ok(
      facts.map(({ facts: file, newest }) => ({
        key,
        kind: 'company',
        name: file.entityName,
        tickers: [],
        formerNames: [],
        attrs: [],
        asOf: midnight(newest),
      })),
    );
  }
  const entities: EntityDraft[] = [];
  for (const s of files.submissions) {
    const newest = maxString(s.filings.map((row) => row.accepted));
    if (newest === null) {
      return err(failure('E_SOURCE_SHAPE', `submissions of ${s.cik} list no filings`));
    }
    const attrs: [string, string][] = [];
    if (s.fiscalYearEnd !== null) {
      attrs.push(['fiscalYearEnd', s.fiscalYearEnd]);
    }
    if (s.sic !== null && s.sic !== '') {
      attrs.push(['sic', s.sic]);
    }
    if (s.exchanges.length > 0) {
      attrs.push(['exchanges', s.exchanges.join(',')]);
    }
    entities.push({
      key,
      kind: 'company',
      name: s.name,
      tickers: s.tickers.map((ticker) => ticker.toUpperCase()),
      formerNames: s.formerNames,
      attrs,
      asOf: newest,
    });
  }
  return ok(entities);
}

// One `sec_xbrl` version per entity version, over the 10-K and 10-Q filings accepted no later
// than that version's `asOf`; a filing known only from companyfacts counts from midnight of its
// filing date.
function coverageDrafts(
  key: EntityKey,
  entities: readonly EntityDraft[],
  filings: Iterable<FilingDraft>,
): CoverageDraft[] {
  const periodic = [...filings]
    .filter((f) => /^10-[KQ](\/A)?$/.test(f.form) && f.reportDate !== null)
    .sort(compareFilings);
  return entities.flatMap(({ asOf }) => {
    const known = periodic.filter((f) => (f.accepted ?? midnight(f.filed)) <= asOf);
    const first = known[0];
    if (first === undefined) {
      return [];
    }
    const last = maxString(known.flatMap((f) => (f.reportDate === null ? [] : [f.reportDate])));
    const xbrl: CoverageDraft = {
      scope: key,
      kind: 'sec_xbrl',
      from: first.reportDate,
      to: last,
      detail: [['firstAccession', first.accession]],
      asOf,
    };
    return [xbrl];
  });
}

function isUnsupportedFiler(files: CompanyFiles, filings: Iterable<FilingDraft>): boolean {
  const foreignForm = [...filings].some((f) => /^(20-F|40-F)/.test(f.form));
  const ifrs = files.companyFacts.some((facts) =>
    facts.concepts.some((c) => c.concept.startsWith('ifrs-full:')),
  );
  return foreignForm || ifrs;
}

/**
 * Normalizes one company from every copy of its companyfacts and submissions files: an entity
 * version per submissions copy dated by its newest acceptance time (or per companyfacts copy,
 * dated by its newest filing date at midnight UTC, when there are none), a concept version per
 * concept and companyfacts copy, dated 1 January of the year of that copy's newest filing date
 * (`conceptAsOf`), with an empty label or description stored as null, one filing
 * per accession, one slot per distinct `(concept, unit, start, end)`, one assertion per distinct
 * fact row with `frame` dropped, one `sec_xbrl` coverage version per entity version computed over
 * the 10-K and 10-Q filings accepted no later than that version's `asOf` (none when there are no
 * such filings), and the fiscal labels of every slot. `member` coverage is not emitted here: it
 * belongs to the corpus. A filing takes its form, dates and report date from submissions when its
 * accession is there; otherwise its report date is the latest period end among its facts,
 * cover-page `dei` facts aside unless they are all it has. Fails with `E_SOURCE_SHAPE` for a
 * companyfacts copy with no fact rows or a submissions copy with no filings, which would date
 * nothing; `E_SEC_ACCESSION_MISSING` when every submissions page was fetched and still lacks an
 * accession; `E_SEC_FISCAL_VARIES` when `fy` or `fp` varies within one; and
 * `E_SEC_FILING_CONFLICT` when copies disagree about one. Drafts are unique, ordered by kind and
 * id, so the output is the same for the same files in any order.
 */
export function normalizeCompany(files: CompanyFiles): Result<NormalizedCompany, HabitatError> {
  const ciks = new Set([...files.companyFacts, ...files.submissions].map((f) => f.cik));
  const [cik] = ciks;
  if (cik === undefined || files.companyFacts.length === 0) {
    return err(failure('E_BAD_INPUT', 'a company needs at least one companyfacts file'));
  }
  if (ciks.size > 1) {
    return err(
      failure('E_BAD_INPUT', `files of several companies: ${[...ciks].sort().join(', ')}`),
    );
  }
  const key = secEntityKey(cik);
  if (!key.ok) {
    return err(failure('E_BAD_INPUT', `not a CIK: ${cik}`));
  }
  const dated = datedFacts(files);
  if (!dated.ok) {
    return dated;
  }
  const entities = entityDrafts(key.value, files, dated.value);
  if (!entities.ok) {
    return entities;
  }
  const filings = filingDrafts(cik, files);
  if (!filings.ok) {
    return filings;
  }
  const drafts = new Map<RecordId, SecDraft>();
  const add = (draft: SecDraft): RecordId => {
    const id = secDraftId(draft);
    drafts.set(id, draft);
    return id;
  };
  const filingIds = new Map<Accession, RecordId>();
  for (const [accession, record] of filings.value) {
    filingIds.set(accession, add({ kind: 'filing', record }));
  }
  const slots = new Map<RecordId, { slot: SlotDraft; filings: Map<Accession, FilingDraft> }>();
  for (const { facts, newest } of dated.value) {
    for (const concept of facts.concepts) {
      // The two companies' files differ on shared tags only by "" against null.
      const record: ConceptDraft = {
        key: concept.concept,
        label: concept.label === '' ? null : concept.label,
        description: concept.description === '' ? null : concept.description,
        asOf: conceptAsOf(newest),
      };
      add({ kind: 'concept', record });
      for (const { unit, rows } of concept.units) {
        for (const row of rows) {
          const slot: SlotDraft = {
            entity: key.value,
            concept: concept.concept,
            unit,
            start: row.start,
            end: row.end,
          };
          const slotId = add({ kind: 'slot', record: slot });
          const filing = filings.value.get(row.accn);
          const filingId = filingIds.get(row.accn);
          if (filing === undefined || filingId === undefined) {
            throw new Error(`filing ${row.accn} was collected from these rows`);
          }
          add({ kind: 'assertion', record: { slot: slotId, value: row.val, filing: filingId } });
          const entry = slots.get(slotId) ?? { slot, filings: new Map() };
          entry.filings.set(row.accn, filing);
          slots.set(slotId, entry);
        }
      }
    }
  }
  for (const record of entities.value) {
    add({ kind: 'entity', record });
  }
  for (const record of coverageDrafts(key.value, entities.value, filings.value.values())) {
    add({ kind: 'coverage', record });
  }
  const inputs: LabelInput[] = [...slots].map(([id, entry]) => ({
    id,
    slot: entry.slot,
    filings: [...entry.filings.values()],
  }));
  const labelling = labelCompany(inputs, {
    unsupported: isUnsupportedFiler(files, filings.value.values()),
  });
  const ordered = [...drafts]
    .sort(
      ([idA, a], [idB, b]) =>
        RECORD_KINDS.indexOf(a.kind) - RECORD_KINDS.indexOf(b.kind) || (idA < idB ? -1 : 1),
    )
    .map(([, draft]) => draft);
  return ok({
    entity: key.value,
    labelling,
    unit: {
      drafts: ordered,
      labels: [{ entity: key.value, labels: labelling.labels }],
      chunks: [],
    },
  });
}
