import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { IsoDate } from '../../contracts/ids.ts';
import type { PassageDraft } from '../../contracts/records.ts';
import { parseIsoDate } from '../../core/date.ts';
import { sectionCursor } from './keys.ts';
import { normalizeSection } from './normalize-section.ts';
import { passageInForce } from './passage-at.ts';
import type { SectionText, VersionRow } from './types.ts';

function day(text: string): IsoDate {
  const parsed = parseIsoDate(text);
  if (!parsed.ok) {
    throw new Error(text);
  }
  return parsed.value;
}

// Chains drawn from a tiny domain so that reissues, reverts, removals, re-additions and issues
// that list a removal before or after the text collide.
const dates = ['2017-01-01', '2018-01-01', '2019-01-01', '2020-01-01', '2021-01-01'].map(day);
const contents = [
  { heading: 'H', paragraphs: ['A.'] },
  { heading: 'H', paragraphs: ['A.', 'B.'] },
  { heading: 'H2', paragraphs: ['A.'] },
];
const chain = fc
  .uniqueArray(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 4 })
  .chain((amendments) =>
    fc.tuple(
      ...amendments.map((a) =>
        fc.record({
          amendment: fc.constant(a),
          issues: fc.uniqueArray(fc.integer({ min: a, max: 4 }), { minLength: 1, maxLength: 3 }),
          removed: fc.boolean(),
          earlierRemoved: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
          fetched: fc.array(fc.tuple(fc.nat(2), fc.nat(2)), { minLength: 1, maxLength: 3 }),
        }),
      ),
    ),
  );

const base: VersionRow = {
  title: 12,
  part: 1026,
  identifier: '1026.99',
  name: 'x',
  type: 'section',
  amendmentDate: day('2017-01-01'),
  issueDate: day('2017-01-01'),
  substantive: true,
  removed: false,
  subpart: null,
};

describe('normalizeSection laws (property)', () => {
  it('reproduces every observation at its amendment and known date, adds no redundant version and ignores row order', () => {
    fc.assert(
      fc.property(chain, fc.nat(), (keys, rotate) => {
        const rows: VersionRow[] = [];
        const texts = new Map<string, SectionText>();
        const observations: {
          amendment: IsoDate;
          known: IsoDate;
          content: (typeof contents)[number] | null;
        }[] = [];
        for (const key of keys) {
          const amendment = dates[key.amendment] ?? base.amendmentDate;
          const issues = key.issues.map((i) => dates[i] ?? base.issueDate).sort();
          const last = issues.length - 1;
          const removedAt = issues.map((_, i) =>
            i === last ? key.removed && keys.length > 1 : (key.earlierRemoved[i] ?? false),
          );
          issues.forEach((issue, i) =>
            rows.push({
              ...base,
              amendmentDate: amendment,
              issueDate: issue,
              removed: removedAt[i] ?? false,
            }),
          );
          // Text is only ever fetched at an issue that listed text.
          const textIssues = issues.filter((_, i) => removedAt[i] !== true);
          const cursors =
            removedAt[last] === true
              ? [{ issue: issues[last] ?? amendment, content: null }]
              : [
                  ...new Map(
                    key.fetched.map(([i, c]) => [
                      textIssues[Math.min(i, textIssues.length - 1)] ?? amendment,
                      contents[c] ?? null,
                    ]),
                  ).entries(),
                ]
                  .sort(([a], [b]) => (a < b ? -1 : 1))
                  .map(([issue, content]) => ({ issue, content }));
          // Independent statement of the known-date rule: the first issue after the previous
          // fetch, up to this one, whose row shows what this observation shows.
          let previous: IsoDate | undefined;
          for (const cursor of cursors) {
            const shows = (i: number): boolean =>
              (removedAt[i] === true) === (cursor.content === null);
            const index = issues.findIndex(
              (issue, i) =>
                (previous === undefined || issue > previous) && issue <= cursor.issue && shows(i),
            );
            observations.push({
              amendment,
              known: issues[index] ?? cursor.issue,
              content: cursor.content,
            });
            if (cursor.content !== null) {
              texts.set(sectionCursor(amendment, cursor.issue), {
                kind: 'section',
                identifier: '1026.99',
                ...cursor.content,
              });
            }
            previous = cursor.issue;
          }
        }
        const floor = dates[0] ?? base.amendmentDate;
        const shift = rotate % rows.length;
        const rotated = [...rows.slice(shift), ...rows.slice(0, shift)];
        const result = normalizeSection(rows, texts, floor);
        const again = normalizeSection(rotated.reverse(), texts, floor);
        expect(again).toEqual(result);
        if (!result.ok) {
          throw new Error(result.error.message);
        }
        const passages = result.value.map((v) => v.passage);
        for (const observation of observations) {
          const read = passageInForce(passages, observation.amendment, observation.known);
          const shown =
            read === undefined || read.removed ? null : { heading: read.heading, text: read.text };
          const want =
            observation.content === null
              ? null
              : {
                  heading: observation.content.heading,
                  text: observation.content.paragraphs.join('\n'),
                };
          expect(shown).toEqual(want);
        }
        passages.forEach((passage: PassageDraft, i) => {
          // No look-ahead: what a version holds was observed for its amendment date by the date
          // it is known from.
          const seen = observations.some(
            (o) =>
              o.amendment === passage.validFrom &&
              o.known <= passage.knownFrom &&
              (o.content === null
                ? passage.removed
                : !passage.removed &&
                  o.content.heading === passage.heading &&
                  o.content.paragraphs.join('\n') === passage.text),
          );
          expect(seen).toBe(true);
          const others = passages.filter((_, j) => j !== i);
          const without = passageInForce(others, passage.validFrom, passage.knownFrom);
          const same =
            without === undefined || without.removed
              ? passage.removed
              : !passage.removed &&
                without.heading === passage.heading &&
                without.text === passage.text;
          expect(same).toBe(false);
          expect(passage.validFromIsFloor).toBe(passage.validFrom === floor);
        });
      }),
    );
  });
});
