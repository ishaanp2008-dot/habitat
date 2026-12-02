import type { StoreReader } from '../contracts/store.ts';
import type { ReadContext } from './context.ts';
import { readHead, readHistory } from './read-facts.ts';
import { readFiscalPeriods, readGroup, readGroups } from './read-groups.ts';
import {
  readConcept,
  readConceptsOf,
  readCoverage,
  readEntities,
  readEntity,
  readFiling,
} from './read-records.ts';
import {
  readChunkVectors,
  readLexicalTerms,
  readPassage,
  readPassageAt,
  readPassagePaths,
  readPassageVersions,
  readSearchChunks,
  readSearchConcepts,
  readSourceStates,
} from './read-text.ts';

/** A `StoreReader` over one snapshot: every read sees only record rows with `seq <= n`. */
export function createReader(ctx: ReadContext): StoreReader {
  return {
    snapshot: () => ctx.info,
    entity: (key) => readEntity(ctx, key),
    entities: () => readEntities(ctx),
    concept: (key) => readConcept(ctx, key),
    conceptsOf: (entity) => readConceptsOf(ctx, entity),
    filing: (accession) => readFiling(ctx, accession),
    groups: (entity, concept, unit) => readGroups(ctx, entity, concept, unit),
    group: (key) => readGroup(ctx, key),
    head: (key, known) => readHead(ctx, key, known),
    history: (key, known, page) => readHistory(ctx, key, known, page),
    fiscalPeriods: (entity) => readFiscalPeriods(ctx, entity),
    passageVersions: (entity, path) => readPassageVersions(ctx, entity, path),
    passageAt: (entity, path, validAt, known) => readPassageAt(ctx, entity, path, validAt, known),
    passage: (id) => readPassage(ctx, id),
    passagePaths: (entity) => readPassagePaths(ctx, entity),
    coverage: (scope) => readCoverage(ctx, scope),
    lexicalTerms: (text) => readLexicalTerms(ctx, text),
    searchChunks: (query) => readSearchChunks(ctx, query),
    searchConcepts: (query) => readSearchConcepts(ctx, query),
    chunkVectors: (model) => readChunkVectors(ctx, model),
    sourceStates: () => readSourceStates(ctx),
  };
}
