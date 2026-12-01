import { ecfrEntityKey, type EntityKey } from '../../contracts/ids.ts';

/** A CFR section citation, reduced to the section that holds it. */
export interface Citation {
  /** The part, `ecfr:12:1026`. */
  readonly entity: EntityKey;
  readonly title: number;
  /** The section identifier, `1026.43`. */
  readonly section: string;
  /** The passage path of the section, `12 CFR 1026.43`. */
  readonly path: string;
  /** The paragraph designators given after the section, `(c)(2)`, or empty. */
  readonly paragraph: string;
}

const pattern =
  /^(\d{1,2}) ?C\.? ?F\.? ?R\.? ?(?:(?:§|Sec\.|Section) ?)?([1-9]\d{0,5})\.(\d{1,4}[a-z]?)((?:\([0-9A-Za-z]{1,6}\))*)$/i;

/**
 * Parses a whole string as a citation of one numbered CFR section: `12 CFR 1026.43`,
 * `12 C.F.R. § 1026.43`, `31 CFR Section 1010.100`, with optional paragraph designators such as
 * `(c)(2)(i)`. Case and spacing around the parts are loose; nothing else may surround it.
 * Sections are the unit Habitat stores, so a paragraph citation names its section and the
 * designators are kept only as written. Undefined for anything that is not such a citation.
 */
export function parseCitation(text: string): Citation | undefined {
  const match = pattern.exec(text.trim().replace(/\s+/g, ' '));
  if (match === null) {
    return undefined;
  }
  const [, title = '', part = '', rest = '', paragraph = ''] = match;
  const entity = ecfrEntityKey(Number(title), Number(part));
  if (!entity.ok) {
    return undefined;
  }
  const section = `${part}.${rest.toLowerCase()}`;
  return {
    entity: entity.value,
    title: Number(title),
    section,
    path: `${String(Number(title))} CFR ${section}`,
    paragraph,
  };
}
