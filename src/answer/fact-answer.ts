import type {
  FactAnswer,
  FactFlag,
  FactPeriod,
  FactSource,
  TagConflict,
} from '../contracts/envelope.ts';
import type { Decimal } from '../contracts/ids.ts';
import type { StoredEntity, StoredFiling } from '../contracts/records.ts';
import type { DateRange, GroupHead, Known, PeriodKey, StoreReader } from '../contracts/store.ts';
import { PAGE_SIZE } from '../contracts/tools.ts';
import type { CandidateValue } from './fact-groups.ts';

/** The EDGAR index page of a filing. */
export function filingUrl(filing: StoredFiling): string {
  const cik = filing.cik.replace(/^0+(?=\d)/, '');
  const folder = filing.accession.replaceAll('-', '');
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${folder}/${filing.accession}-index.htm`;
}

/** The source block of a fact read from `filing`. */
export function factSource(filing: StoredFiling): FactSource {
  return {
    accession: filing.accession,
    form: filing.form,
    filed: filing.filed,
    accepted: filing.accepted,
    reportDate: filing.reportDate,
    url: filingUrl(filing),
  };
}

function compareRanges(a: DateRange, b: DateRange): number {
  if (a.end !== b.end) {
    return a.end < b.end ? -1 : 1;
  }
  const x = a.start ?? '';
  const y = b.start ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The dates of every slot of a group that holds an assertion counted at `known`, ordered by
 * `(end, start)`, an instant's missing start first. Read through the group's history, so a slot
 * known only after `known` is never listed.
 */
export function variantsAt(reader: StoreReader, key: PeriodKey, known: Known): DateRange[] {
  const seen = new Map<string, DateRange>();
  let cursor: string | null = null;
  do {
    const page = reader.history(key, known, { cursor, limit: PAGE_SIZE });
    if (!page.ok) {
      throw new Error(`history of a group just read failed: ${page.error.message}`);
    }
    for (const row of page.value.rows) {
      seen.set(row.slot.id, { start: row.slot.start, end: row.slot.end });
    }
    cursor = page.value.nextCursor;
  } while (cursor !== null);
  return [...seen.values()].sort(compareRanges);
}

function flagsOf(rescaled: boolean, derived: boolean, conflicts: number): FactFlag[] {
  const flags: FactFlag[] = [];
  if (derived) {
    flags.push('derived');
  }
  if (rescaled) {
    flags.push('rescaled');
  }
  if (conflicts > 0) {
    flags.push('tag_conflict');
  }
  return flags;
}

/** Everything a fact answer is built from besides the reader. */
export interface FactParts {
  readonly entity: StoredEntity;
  readonly metric: string | null;
  readonly value: CandidateValue;
  readonly conflicts: readonly TagConflict[];
  readonly known: Known;
  /** The value at latest knowledge, when the request set hindsight; undefined otherwise. */
  readonly latest: Decimal | undefined;
}

function headPeriod(reader: StoreReader, head: GroupHead, known: Known): FactPeriod {
  const { group } = head;
  const { slot } = head.head;
  return {
    label: group.key.period.by === 'label' ? group.key.period.label : null,
    start: slot.start,
    end: slot.end,
    variants: variantsAt(reader, group.key, known),
    basis: group.basis,
    check: group.check,
  };
}

/**
 * The fact answer for a value one candidate holds. A head answer cites its head assertion; a
 * derived quarter cites both inputs, takes its id, source and change counts from the minuend, and
 * is flagged `derived`. `rescaled` is set when a change counted at `known` was a rescale, and
 * `tag_conflict` when another candidate holds a different value. `laterValueExists` is null
 * unless `latest` was given.
 */
export function buildFactAnswer(reader: StoreReader, parts: FactParts): FactAnswer {
  const { entity, value, conflicts, known, latest } = parts;
  const common = {
    entity: { key: entity.key, name: entity.name, ticker: entity.tickers[0] ?? null },
    metric: parts.metric,
    concept: value.concept,
    conflicts,
  };
  if (value.kind === 'head') {
    const { head } = value;
    const answer = head.head.assertion.value;
    return {
      id: head.head.assertion.id,
      ...common,
      unit: head.group.key.unit,
      value: answer,
      period: headPeriod(reader, head, known),
      source: factSource(head.head.filing),
      changes: head.changes,
      flags: flagsOf(head.changes.rescaled > 0, false, conflicts.length),
      derived: null,
      laterValueExists: latest === undefined ? null : latest !== answer,
    };
  }
  const { quarter, minuend, subtrahend } = value.derivation;
  return {
    id: `${minuend.head.assertion.id}-${subtrahend.head.assertion.id}`,
    ...common,
    unit: minuend.group.key.unit,
    value: quarter.value,
    period: {
      label: {
        fiscalYear: value.derivation.fiscalYear,
        periodClass: quarter.periodClass,
      },
      start: quarter.start,
      end: quarter.end,
      variants: [{ start: quarter.start, end: quarter.end }],
      basis: minuend.group.basis,
      check: null,
    },
    source: factSource(minuend.head.filing),
    changes: minuend.changes,
    flags: flagsOf(
      minuend.changes.rescaled + subtrahend.changes.rescaled > 0,
      true,
      conflicts.length,
    ),
    derived: quarter.derivedFrom,
    laterValueExists: latest === undefined ? null : latest !== quarter.value,
  };
}
