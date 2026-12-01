import type { HabitatError } from '../contracts/errors.ts';
import type { PassageDraft } from '../contracts/records.ts';
import { ECFR_IMPORT_IN_PROGRESS_DETAIL } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';
import { createEcfrAdapter } from '../sources/ecfr/adapter.ts';
import {
  currentTitles,
  refuseDuringImport,
  type EcfrConfig,
  type EcfrPart,
} from '../sources/ecfr/plan.ts';
import type { EcfrParsed } from '../sources/ecfr/types.ts';
import { secAdapter, secConfig, type SecConfig, type SecParsed } from '../sources/sec/adapter.ts';
import { recordIdOf } from '../store/identity.ts';
import type { IngestRun } from './pipeline.ts';

function badInput(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

/**
 * The CIKs listed in a companies file: one per line, surrounding blanks ignored, with empty lines
 * and lines starting with `#` skipped. Fails with `E_BAD_INPUT` when no CIK is listed; whether
 * each entry is a CIK is checked by `secIngest`.
 */
export function parseCompanyList(text: string): Result<readonly string[], HabitatError> {
  const ciks = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return ciks.length === 0
    ? err(badInput('the companies file lists no CIK; put one per line.'))
    : ok(ciks);
}

/**
 * Parts written `title:part` and separated by commas (`12:1026,31:1010`), each number a positive
 * integer without leading zeros, duplicates dropped, in the order given. Fails with `E_BAD_INPUT`
 * naming the first entry that does not parse.
 */
export function parsePartList(text: string): Result<readonly EcfrPart[], HabitatError> {
  const parts: EcfrPart[] = [];
  for (const entry of text.split(',')) {
    const match = /^([1-9]\d{0,3}):([1-9]\d{0,5})$/.exec(entry.trim());
    if (match === null) {
      return err(
        badInput(`--parts entry ${JSON.stringify(entry)} is not title:part, as in 12:1026.`),
      );
    }
    const part = { title: Number(match[1]), part: Number(match[2]) };
    if (!parts.some((p) => p.title === part.title && p.part === part.part)) {
      parts.push(part);
    }
  }
  return ok(parts);
}

/** An SEC ingest of the CIKs given. Fails with `E_BAD_INPUT` naming every entry that is not a CIK. */
export function secIngest(
  ciks: readonly string[],
): Result<IngestRun<SecConfig, SecParsed>, HabitatError> {
  const config = secConfig(ciks);
  return config.ok ? ok({ adapter: secAdapter, config: config.value }) : config;
}

const ecfrAdapter = createEcfrAdapter({
  passageId: (record: PassageDraft) => recordIdOf({ kind: 'passage', record }),
});

/**
 * An eCFR ingest of the parts given, with passage ids from the store's encoder. It stops with
 * `E_ECFR_IMPORT_IN_PROGRESS`, committing nothing, when the newest `titles.json` fetched reports
 * an import in progress. Its source state records that flag under
 * `ECFR_IMPORT_IN_PROGRESS_DETAIL` (`true` or `false`), which `snapshot build` reads; a run
 * that fetched no `titles.json` records no flag.
 */
export function ecfrIngest(parts: readonly EcfrPart[]): IngestRun<EcfrConfig, EcfrParsed> {
  return {
    adapter: ecfrAdapter,
    config: { parts },
    check: (fetched) => {
      const titles = currentTitles(fetched);
      return titles === undefined ? ok(undefined) : refuseDuringImport(titles);
    },
    detail: (fetched) => {
      const titles = currentTitles(fetched);
      return titles === undefined
        ? []
        : [[ECFR_IMPORT_IN_PROGRESS_DETAIL, String(titles.importInProgress)]];
    },
  };
}
