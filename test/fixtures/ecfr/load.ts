import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  sha256Hex,
  type EcfrFixtureFile,
  type EcfrFixtureManifest,
} from '../../../scripts/cut-ecfr-fixtures.ts';

const here = import.meta.dirname;

/** The committed eCFR fixture manifest. */
export function ecfrManifest(): EcfrFixtureManifest {
  return JSON.parse(readFileSync(path.join(here, 'MANIFEST.json'), 'utf8')) as EcfrFixtureManifest;
}

/**
 * One committed eCFR fixture by its manifest name, with its manifest entry. Throws when the name
 * is unknown or the stored bytes do not hash to the manifest's sha256, so a test never runs on a
 * fixture that changed without the manifest.
 */
export function ecfrFixture(name: string): {
  readonly file: EcfrFixtureFile;
  readonly bytes: Uint8Array;
} {
  const file = ecfrManifest().files.find((entry) => entry.name === name);
  if (file === undefined) {
    throw new Error(`no eCFR fixture named ${name}`);
  }
  const bytes = Uint8Array.from(readFileSync(path.join(here, 'blobs', file.sha256)));
  if (sha256Hex(bytes) !== file.sha256) {
    throw new Error(`eCFR fixture ${name} does not match its manifest sha256`);
  }
  return { file, bytes };
}
