import type { RecordId } from '../../contracts/ids.ts';
import { RECORD_TYPE_TAGS, type DraftOf, type Draft } from '../../contracts/records.ts';
import { Writer } from '../../core/encoding.ts';
import { recordId, toHex } from '../../core/hash.ts';

type SecKind = 'entity' | 'concept' | 'filing' | 'slot' | 'assertion' | 'coverage';

function encodeEntity(record: DraftOf['entity']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.entity)
    .string(record.key)
    .string(record.kind)
    .string(record.name)
    .stringSet(record.tickers)
    .stringSet(record.formerNames)
    .stringPairs(record.attrs)
    .string(record.asOf)
    .finish();
}

function encodeConcept(record: DraftOf['concept']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.concept)
    .string(record.key)
    .optionalString(record.label)
    .optionalString(record.description)
    .date(record.asOf)
    .finish();
}

function encodeFiling(record: DraftOf['filing']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.filing)
    .string(record.accession)
    .string(record.cik)
    .string(record.form)
    .date(record.filed)
    .optionalString(record.accepted)
    .optionalString(record.reportDate)
    .string(record.reportDateFrom)
    .optional(record.fy, (writer, fy) => writer.integer(fy))
    .optionalString(record.fp)
    .finish();
}

function encodeSlot(record: DraftOf['slot']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.slot)
    .string(record.entity)
    .string(record.concept)
    .string(record.unit)
    .optionalString(record.start)
    .date(record.end)
    .finish();
}

function encodeAssertion(record: DraftOf['assertion']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.assertion)
    .string(record.slot)
    .decimal(record.value)
    .string(record.filing)
    .finish();
}

function encodeCoverage(record: DraftOf['coverage']): Uint8Array {
  return new Writer(RECORD_TYPE_TAGS.coverage)
    .string(record.scope)
    .string(record.kind)
    .optionalString(record.from)
    .optionalString(record.to)
    .stringPairs(record.detail)
    .string(record.asOf)
    .finish();
}

/** A draft of one of the record kinds the SEC source emits. */
export type SecDraft = Extract<Draft, { readonly kind: SecKind }>;

/**
 * The canonical bytes of an SEC draft: version byte, type tag, then the fields of
 * `IDENTITY_FIELDS` in order, written as `records.ts` documents. Equal drafts, and only equal
 * drafts, encode equally.
 */
export function encodeSecDraft(draft: SecDraft): Uint8Array {
  switch (draft.kind) {
    case 'entity':
      return encodeEntity(draft.record);
    case 'concept':
      return encodeConcept(draft.record);
    case 'filing':
      return encodeFiling(draft.record);
    case 'slot':
      return encodeSlot(draft.record);
    case 'assertion':
      return encodeAssertion(draft.record);
    case 'coverage':
      return encodeCoverage(draft.record);
  }
}

/** The record id of an SEC draft: the sha256 of its canonical encoding, as lower-case hex. */
export function secDraftId(draft: SecDraft): RecordId {
  return toHex(recordId(encodeSecDraft(draft))) as RecordId;
}
