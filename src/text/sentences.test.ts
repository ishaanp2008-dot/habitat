import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ecfrFixture } from '../../test/fixtures/ecfr/load.ts';
import { parseSectionXml } from '../sources/ecfr/parse-xml.ts';
import { ABBREVIATIONS } from './abbreviations.ts';
import { splitSentences } from './sentences.ts';

function paragraph(fixture: string, index: number): string {
  const parsed = parseSectionXml(ecfrFixture(fixture).bytes, null);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  const text = parsed.value.paragraphs[index];
  if (text === undefined) {
    throw new Error(`no paragraph ${String(index)} in ${fixture}`);
  }
  return text;
}

describe('splitSentences', () => {
  it.each([
    ['', []],
    ['One sentence.', ['One sentence.']],
    ['First. Second.', ['First.', 'Second.']],
    ['Is it? Yes! Done.', ['Is it?', 'Yes!', 'Done.']],
    ['Ends here. (b) Next paragraph.', ['Ends here.', '(b) Next paragraph.']],
    ['The term “Act.” Then more.', ['The term “Act.”', 'Then more.']],
  ])('splits %j at a mark, spaces and a capital or "("', (text, expected) => {
    expect(splitSentences(text)).toEqual(expected);
  });

  it.each([
    ['See 12 CFR 1026.43(c)(2). Next', 'a citation is split only after it'],
    ['under 26 U.S.C. 501(c)(3) of the Code. Next', 'U.S.C. is single capitals'],
    [
      'Pub. L. 107-56, 115 Stat. 307. Next',
      'Pub. and Stat. are abbreviations, L. a single capital',
    ],
    ['at 85 FR 86394, Dec. 29, 2020. Next', 'Dec. is an abbreviation'],
    ['a rate of 1.5 percent. Next', 'a decimal point is not followed by a space'],
    ['social security number (e.g. One or Two). Next', 'no boundary inside parentheses'],
    ['as listed, i.e. The one. Next', 'i.e. is an abbreviation'],
    ['gives D. Within 15 days. Next', 'a single capital letter never ends a sentence'],
    ['under No. 1506 here. Next', 'No. is an abbreviation'],
    ['No. Five is listed. Next', 'an abbreviation at the very start'],
  ])('keeps %j together until its last mark (%s)', (text) => {
    const sentences = splitSentences(text);
    expect(sentences).toEqual([text.slice(0, -' Next'.length), 'Next']);
  });

  it('does not split before a lower-case word or a digit', () => {
    expect(splitSentences('a. b. 1. c')).toEqual(['a. b. 1. c']);
  });

  it('never ends a sentence on a listed abbreviation', () => {
    for (const entry of ABBREVIATIONS) {
      expect(splitSentences(`see ${entry}. Next`)).toEqual([`see ${entry}. Next`]);
    }
  });

  it('splits real regulation paragraphs exactly as the golden lists say', () => {
    expect(splitSentences(paragraph('section-31-1010.100-2026-11-01.xml', 29))).toEqual([
      '(m) Currency.',
      'The coin and paper money of the United States or of any other country that is designated as legal tender and that circulates and is customarily used and accepted as a medium of exchange in the country of issuance.',
      'Currency includes U.S. silver certificates, U.S. notes and Federal Reserve notes.',
      'Currency also includes official foreign bank notes that are customarily used and accepted as a medium of exchange in a foreign country.',
    ]);
    expect(splitSentences(paragraph('section-31-1010.100-2026-11-01.xml', 162))).toEqual([
      '(iii) U.S. person.',
      '(1) A United States citizen; or (2) A person other than an individual (such as a corporation, partnership or trust), that is established or organized under the laws of a State or the United States.',
      'Non-U.S. person means a person that is not a U.S. person.',
    ]);
    expect(splitSentences(paragraph('section-31-1010.330-2026-11-01.xml', 73))).toEqual([
      '(e) Time, manner, and form of reporting—(1) In general.',
      'The reports required by paragraph (a) of this section must be made by filing a Form 8300, as specified in 26 CFR 1.6050I-1(e)(2).',
      'The reports must be filed at the time and in the manner specified in 26 CFR 1.6050I-1(e)(1) and (3) respectively.',
    ]);
    expect(splitSentences(paragraph('section-12-1026.43-2021-03-01.xml', 185))).toEqual([
      '(4) Qualified mortgage defined - other agencies.',
      'Notwithstanding paragraph (e)(2) of this section, a qualified mortgage is a covered transaction that is defined as a qualified mortgage by the U.S. Department of Housing and Urban Development under 24 CFR 201.7 and 24 CFR 203.19, the U.S. Department of Veterans Affairs under 38 CFR 36.4300 and 38 CFR 36.4500, or the U.S. Department of Agriculture under 7 CFR 3555.109.',
    ]);
  });

  it('gives back canonical text exactly when the sentences are joined with one space', () => {
    const word = fc.constantFrom(
      'the',
      'CFR',
      '1026.43(c)(2)',
      'U.S.C.',
      'Pub.',
      'L.',
      'A.',
      '(a)',
      'Yes?',
      'end.',
      'Next',
      '“Act.”',
      '1.5',
    );
    fc.assert(
      fc.property(fc.array(word, { maxLength: 30 }), (words) => {
        const text = words.join(' ');
        const sentences = splitSentences(text);
        expect(sentences.join(' ')).toBe(text);
        expect(sentences.every((sentence) => sentence !== '' && sentence.trim() === sentence)).toBe(
          true,
        );
      }),
    );
  });

  it('never splits inside a CFR citation, whatever surrounds it', () => {
    const citation = fc
      .tuple(
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 1999 }),
        fc.integer({ min: 1, max: 999 }),
        fc.constantFrom('', '(a)', '(c)(2)', '(e)(7)(i)(A)'),
      )
      .map(
        ([title, part, section, path]) =>
          `${String(title)} CFR ${String(part)}.${String(section)}${path}`,
      );
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }),
        citation,
        fc.string({ maxLength: 20 }),
        (before, cited, after) => {
          const text = `${before} ${cited} ${after}`;
          expect(splitSentences(text).some((sentence) => sentence.includes(cited))).toBe(true);
        },
      ),
    );
  });
});
