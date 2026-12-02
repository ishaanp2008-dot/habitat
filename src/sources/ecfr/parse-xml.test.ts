import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ecfrFixture } from '../../../test/fixtures/ecfr/load.ts';
import { canonicalLine, parseSectionXml } from './parse-xml.ts';
import type { SectionText } from './types.ts';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function parsed(name: string, identifier: string): SectionText {
  const result = parseSectionXml(ecfrFixture(name).bytes, identifier);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function failure(xml: string | Uint8Array, expected: string | null = null): string {
  const result = parseSectionXml(typeof xml === 'string' ? encode(xml) : xml, expected);
  expect(result.ok).toBe(false);
  if (result.ok) {
    return '';
  }
  expect(result.error.code).toBe('E_SOURCE_SHAPE');
  return result.error.message;
}

// An independent reading of sections that hold only HEAD, P, I, XREF and CITA: drop the editorial
// elements, take each P's text without tags, decode entities and collapse whitespace.
function oracle(xml: string): { heading: string; paragraphs: string[] } {
  const clean = (text: string): string =>
    text
      .replace(/<[^>]+>/g, '')
      .replace(/&#x([0-9A-Fa-f]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/[\s ]+/g, ' ')
      .trim();
  const body = xml
    .replace(/<XREF[^>]*>[\s\S]*?<\/XREF>/g, '')
    .replace(/<CITA[^>]*>[\s\S]*?<\/CITA>/g, '');
  const heading = clean(/<HEAD>([\s\S]*?)<\/HEAD>/.exec(body)?.[1] ?? '');
  const paragraphs = [...body.matchAll(/<P>([\s\S]*?)<\/P>/g)]
    .map((match) => clean(match[1] ?? ''))
    .filter((text) => text !== '');
  return { heading, paragraphs };
}

const wrap = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<DIV8 N="1.1" TYPE="SECTION"><HEAD>§ 1.1 Test.</HEAD>${body}</DIV8>`;

describe('parseSectionXml', () => {
  it.each([
    ['section-12-1026.43-2021-02-28.xml', '1026.43'],
    ['section-12-1026.43-2021-03-01.xml', '1026.43'],
    ['section-12-1026.10-2026-11-01.xml', '1026.10'],
  ])('reads %s exactly as an independent reading of its P elements', (name, identifier) => {
    const xml = new TextDecoder().decode(ecfrFixture(name).bytes);
    const section = parsed(name, identifier);
    expect({ heading: section.heading, paragraphs: section.paragraphs }).toEqual(oracle(xml));
    expect(section.identifier).toBe(identifier);
  });

  it('takes the heading from the section HEAD and drops XREF links and the CITA source note', () => {
    const section = parsed('section-12-1026.43-2021-02-28.xml', '1026.43');
    expect(section.heading).toBe(
      '§ 1026.43 Minimum standards for transactions secured by a dwelling.',
    );
    expect(section.paragraphs[0]).toBe(
      '(a) Scope. This section applies to any consumer credit transaction that is secured by a dwelling, as defined in § 1026.2(a)(19), including any real property attached to a dwelling, other than:',
    );
    const all = section.paragraphs.join('\n');
    expect(all).not.toContain('Link to an amendment');
    expect(all).not.toContain('[78 FR');
  });

  it('decodes character references in a section cut from a whole part', () => {
    const section = parsed('section-31-1010.100-2026-11-01.xml', '1010.100');
    expect(section.heading).toBe('§ 1010.100 General definitions.');
    expect(section.paragraphs.join('\n')).not.toMatch(/&#x|This amendment was delayed/);
  });

  it('reads notes, examples, footnotes and approval notes as paragraphs in document order', () => {
    expect(parsed('section-31-1010.230-2026-11-01.xml', '1010.230').paragraphs).toContain(
      'Note to paragraph (d):',
    );
    const example = parsed('section-31-1010.330-2026-11-01.xml', '1010.330').paragraphs;
    expect(example[example.indexOf('Example.') + 1]).toMatch(
      /^B, the principal, gives D, an attorney/,
    );
    const footnote = parsed('section-31-1010.410-2026-11-01.xml', '1010.410').paragraphs;
    expect(
      footnote.some((text) =>
        text.startsWith('1 For transmittals of funds effected through the Federal Reserve'),
      ),
    ).toBe(true);
    // The body's footnote reference `<SU>1</SU><FTREF/>` leaves no stray digit behind.
    expect(footnote).toContain(
      '(F) As many of the following items as are received with the transmittal order:',
    );
    expect(footnote.filter((text) => /transmittal order: \d$/.test(text))).toEqual([]);
    expect(parsed('section-31-1010.715-2026-11-01.xml', '1010.715').paragraphs.at(-1)).toBe(
      '(Approved by the Office of Management and Budget under control number 1506-0050)',
    );
  });

  it('drops a superscript only when a footnote reference follows it', () => {
    const xml = wrap('<P>Items: <SU>1</SU>\n<FTREF/></P><P>x<SU>2</SU>y</P>');
    const result = parseSectionXml(encode(xml), '1.1');
    expect(result.ok && result.value.paragraphs).toEqual(['Items:', 'x2y']);
  });

  it('writes each table row as one paragraph with its cells joined by " | "', () => {
    const xml = wrap(
      '<DIV><TABLE><CAPTION><P class="t">Table 1</P></CAPTION><THEAD><TR><TH>Code</TH><TH>Maximum<br/>amount</TH></TR></THEAD><TBODY><TR><TD>12 U.S.C. 1955</TD><TD>$10,000</TD></TR></TBODY></TABLE></DIV>',
    );
    const result = parseSectionXml(encode(xml), '1.1');
    expect(result.ok && result.value.paragraphs).toEqual([
      'Table 1',
      'Code | Maximum amount',
      '12 U.S.C. 1955 | $10,000',
    ]);
  });

  it('rejects a section other than the one asked for', () => {
    expect(failure(ecfrFixture('section-12-1026.10-2026-11-01.xml').bytes, '1026.43')).toContain(
      'expected section 1026.43, found 1026.10',
    );
  });

  it.each([
    [wrap('<P>a</P><TABLE2>x</TABLE2>'), 'DIV8/TABLE2[3]: unexpected element TABLE2'],
    [wrap('<P>a <U>b</U></P>'), 'DIV8/P[2]/U[1]: unexpected element U inside text'],
    [wrap('loose text<P>a</P>'), 'unexpected text between blocks'],
    [wrap('<P>a &nbsp; b</P>'), 'unknown entity or bare ampersand'],
    [wrap('<P>&#xD800;</P>'), 'invalid character reference'],
    [wrap('<HEAD>again</HEAD>'), 'expected one HEAD'],
    [
      '<DIV8 N="1.1" TYPE="SECTION"><P>no heading</P></DIV8>',
      'expected the section to start with HEAD',
    ],
    ['<DIV8 N="1.1" TYPE="APPENDIX"><HEAD>x</HEAD></DIV8>', 'expected TYPE="SECTION"'],
    [
      '<DIV8 N="1.1" TYPE="SECTION"><HEAD>x</HEAD></DIV8><DIV8 N="1.2" TYPE="SECTION"><HEAD>y</HEAD></DIV8>',
      'not well-formed XML',
    ],
    ['<DIV8 N="1.1" TYPE="SECTION"><HEAD>x</HEAD><P>truncated', 'not well-formed XML'],
  ])('rejects %j', (xml, message) => {
    expect(failure(xml)).toContain(message);
  });

  it('rejects bytes that are not UTF-8', () => {
    expect(failure(Uint8Array.of(0x3c, 0xff, 0x3e))).toContain('not UTF-8');
  });
});

describe('parseSectionXml entities and structure', () => {
  it('decodes exactly the five XML entities and numeric references', () => {
    const result = parseSectionXml(
      encode(wrap('<P>&amp;&lt;&gt;&quot;&apos; &#167;&#xA7;</P>')),
      '1.1',
    );
    expect(result.ok && result.value.paragraphs).toEqual(['&<>"\' §§']);
  });

  it('decodes entities in attributes too', () => {
    const xml = '<DIV8 N="1&#46;1" TYPE="SECTION"><HEAD>x</HEAD></DIV8>';
    const result = parseSectionXml(encode(xml), '1.1');
    expect(result.ok && result.value.identifier).toBe('1.1');
  });

  it.each([
    [
      wrap('<DIV><TABLE><TBODY><TR><P>x</P></TR></TBODY></TABLE></DIV>'),
      'expected only TH and TD cells in a table row',
    ],
    ['<DIV5 N="1" TYPE="PART"><HEAD>x</HEAD></DIV5>', 'expected exactly one DIV8 element'],
  ])('rejects %j', (xml, message) => {
    expect(failure(xml)).toContain(message);
  });
});

describe('canonicalLine', () => {
  it('collapses whitespace runs, no-break spaces and line breaks to one space and trims', () => {
    expect(canonicalLine('  (a)  Scope.\n\t This\r\nsection  ')).toBe('(a) Scope. This section');
  });

  it('composes to NFC, so one text has one spelling', () => {
    expect(canonicalLine('Régulation')).toBe('Régulation');
  });

  it('is idempotent and never leaves a line break or an outer space', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 40 }), (text) => {
        const once = canonicalLine(text);
        expect(canonicalLine(once)).toBe(once);
        expect(once).not.toMatch(/\n|^\s|\s$|\s\s/u);
      }),
    );
  });
});
