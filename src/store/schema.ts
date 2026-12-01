import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { HabitatError } from '../contracts/errors.ts';
import { STORE_SCHEMA_VERSION } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';

let ddl: string | undefined;

/** The text of `schema.sql`, the only DDL. */
export function schemaSql(): string {
  ddl ??= readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  return ddl;
}

/**
 * Whether `db` holds this schema version. A database without a `meta` table fails, as does one
 * written by another schema version: stores are rebuilt, never migrated.
 */
export function checkSchemaVersion(db: DatabaseSync): Result<void, HabitatError> {
  const table = db
    .prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'meta'")
    .get();
  const row =
    table === undefined
      ? undefined
      : db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  if (row?.value !== String(STORE_SCHEMA_VERSION)) {
    const message = `E_STORE: the database is not a schema version ${String(STORE_SCHEMA_VERSION)} store; rebuild it.`;
    return err({ code: 'E_STORE', message });
  }
  return ok(undefined);
}

/** The text of an unexpected error, for an `E_STORE` message. */
export function storeError(context: string, error: unknown): HabitatError {
  const detail = error instanceof Error ? error.message : String(error);
  return { code: 'E_STORE', message: `E_STORE: ${context}: ${detail}` };
}
