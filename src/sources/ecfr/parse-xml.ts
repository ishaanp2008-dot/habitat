import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { HabitatError } from '../../contracts/errors.ts';
import { err, type Result } from '../../core/result.ts';
import { readShape, shapeError, ShapeFailure } from './shape.ts';
import type { SectionText } from './types.ts';

const document = 'eCFR section XML';

// Editorial links (XREF), source notes (CITA), footnote markers and images carry no rule text.
const dropped = new Set(['XREF', 'CITA', 'FTREF', 'img']);
// Each of these is one paragraph of text.
const paragraphs = new Set(['P', 'FP', 'HED', 'PSPACE', 'APPRO']);
// These only hold other blocks.
const containers = new Set([
  'NOTE',
  'EXAMPLE',
  'FTNT',
  'DIV',
  'TABLE',
  'THEAD',
  'TBODY',
  'CAPTION',
]);
// Italic, emphasis, superscript and fraction runs inside a paragraph keep their text.
const inline = new Set(['I', 'E', 'SU', 'FR']);
const cells = new Set(['TH', 'TD']);

/**
 * The canonical form of one line of source text: every run of whitespace (including no-break
 * spaces and other Unicode spaces) becomes one space, leading and trailing whitespace is removed,
 * and the result is in Unicode normalization form NFC. The result never contains a line break,
 * so lines joined by `\n` can be split apart again. The function is idempotent.
 */
export function canonicalLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().normalize('NFC');
}

interface Element {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly Node[];
}

type Node = { readonly text: string } | Element;

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  processEntities: false,
  htmlEntities: false,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreDeclaration: true,
});

const entityPattern = /&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g;
const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as const;

// Entities are decoded here rather than by the parser, so exactly the five XML entities and
// numeric references are accepted and anything else is a shape error, not silently kept.
function decode(raw: string, path: string): string {
  const decoded = raw.replace(entityPattern, (_match, body: string) => {
    if (!body.startsWith('#')) {
      return named[body as keyof typeof named];
    }
    const point = body.startsWith('#x') ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new ShapeFailure(path, `invalid character reference &${body};`);
    }
    return String.fromCodePoint(point);
  });
  if (raw.replace(entityPattern, '').includes('&')) {
    throw new ShapeFailure(path, 'unknown entity or bare ampersand');
  }
  return decoded;
}

// fast-xml-parser's preserveOrder output: each entry holds one tag name, or `#text` with a
// string, plus `:@` with string attributes for an element that has any.
type Preserved = Readonly<Record<string, unknown>>;

function toNodes(entries: readonly Preserved[], path: string): readonly Node[] {
  return entries.map((entry) => {
    const [name = ''] = Object.keys(entry).filter((key) => key !== ':@');
    if (name === '#text') {
      return { text: decode(entry[name] as string, path) };
    }
    const attributes = Object.fromEntries(
      Object.entries((entry[':@'] ?? {}) as Readonly<Record<string, string>>).map(
        ([key, value]) => [key, decode(value, `${path}/${name}@${key}`)],
      ),
    );
    return { name, attributes, children: toNodes(entry[name] as Preserved[], `${path}/${name}`) };
  });
}

function isElement(node: Node): node is Element {
  return 'name' in node;
}

function isBlank(node: Node): boolean {
  return !isElement(node) && node.text.trim() === '';
}

// Paths name each element with its position among its parent's element children: DIV8/P[3].
function childPaths(parent: string, nodes: readonly Node[]): readonly [Node, string][] {
  let position = 0;
  return nodes.map((node) => {
    if (!isElement(node)) {
      return [node, parent];
    }
    position += 1;
    return [node, `${parent}/${node.name}[${String(position)}]`];
  });
}

// A footnote reference is written `<SU>1</SU><FTREF/>`: the superscript is the marker's only text.
function marksFootnote(nodes: readonly Node[], index: number): boolean {
  const next = nodes.slice(index + 1).find((node) => !isBlank(node));
  return next !== undefined && isElement(next) && next.name === 'FTREF';
}

function flatten(nodes: readonly Node[], path: string): string {
  return childPaths(path, nodes)
    .map(([node, at], index) => {
      if (!isElement(node)) {
        return node.text;
      }
      if (node.name === 'br') {
        return ' ';
      }
      if (dropped.has(node.name) || (node.name === 'SU' && marksFootnote(nodes, index))) {
        return '';
      }
      if (inline.has(node.name)) {
        return flatten(node.children, at);
      }
      throw new ShapeFailure(at, `unexpected element ${node.name} inside text`);
    })
    .join('');
}

function row(element: Element, path: string): string {
  return childPaths(path, element.children)
    .filter(([node]) => !isBlank(node))
    .map(([node, at]) => {
      if (!isElement(node) || !cells.has(node.name)) {
        throw new ShapeFailure(at, 'expected only TH and TD cells in a table row');
      }
      return canonicalLine(flatten(node.children, at));
    })
    .join(' | ');
}

function blocks(children: readonly (readonly [Node, string])[], out: string[]): void {
  for (const [node, at] of children) {
    if (isBlank(node) || (isElement(node) && dropped.has(node.name))) {
      continue;
    }
    if (!isElement(node)) {
      throw new ShapeFailure(at, 'unexpected text between blocks');
    }
    if (paragraphs.has(node.name)) {
      out.push(canonicalLine(flatten(node.children, at)));
    } else if (node.name === 'TR') {
      out.push(row(node, at));
    } else if (containers.has(node.name)) {
      blocks(childPaths(at, node.children), out);
    } else {
      throw new ShapeFailure(at, `unexpected element ${node.name}`);
    }
  }
}

function section(nodes: readonly Node[], expected: string | null): SectionText {
  const roots = nodes.filter((node) => !isBlank(node));
  const root = roots[0];
  if (roots.length !== 1 || root === undefined || !isElement(root) || root.name !== 'DIV8') {
    throw new ShapeFailure('/', 'expected exactly one DIV8 element');
  }
  const identifier = root.attributes.N ?? '';
  if (root.attributes.TYPE !== 'SECTION' || identifier === '') {
    throw new ShapeFailure('DIV8', 'expected TYPE="SECTION" and a section number in N');
  }
  if (expected !== null && identifier !== expected) {
    throw new ShapeFailure('DIV8', `expected section ${expected}, found ${identifier}`);
  }
  const body = childPaths('DIV8', root.children).filter(([node]) => !isBlank(node));
  const first = body[0];
  if (first === undefined || !isElement(first[0]) || first[0].name !== 'HEAD') {
    throw new ShapeFailure('DIV8', 'expected the section to start with HEAD');
  }
  const heading = canonicalLine(flatten(first[0].children, first[1]));
  const rest = body.slice(1);
  const head = rest.find(([node]) => isElement(node) && node.name === 'HEAD');
  if (head !== undefined) {
    throw new ShapeFailure(head[1], 'expected one HEAD');
  }
  const out: string[] = [];
  blocks(rest, out);
  return { kind: 'section', identifier, heading, paragraphs: out.filter((text) => text !== '') };
}

/**
 * Parses the XML of one section (`full/{date}/title-{T}.xml?part={P}&section={S}`), or a section
 * element cut from a whole part, into its heading and paragraphs. Strict: the bytes must be
 * well-formed UTF-8 XML holding exactly one `DIV8 TYPE="SECTION"` that starts with its `HEAD`,
 * and every element must be one the parser knows. `XREF`, `CITA`, footnote markers (an `FTREF`
 * and the `SU` superscript just before it) and images are dropped with their content; table rows
 * become one paragraph each, cells joined by ` | `.
 * When `expected` is given, the section number must match it. Failures are `E_SOURCE_SHAPE`
 * naming the element path.
 */
export function parseSectionXml(
  bytes: Uint8Array,
  expected: string | null,
): Result<SectionText, HabitatError> {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return err(shapeError(document, '/', 'not UTF-8'));
  }
  // The parser accepts truncated and mismatched documents silently, so well-formedness is checked
  // first. The validator's replacement is a separate package that is not a dependency.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const valid = XMLValidator.validate(xml);
  if (valid !== true) {
    return err(shapeError(document, `line ${String(valid.err.line)}`, 'not well-formed XML'));
  }
  return readShape(document, () =>
    section(toNodes(parser.parse(xml) as Preserved[], ''), expected),
  );
}
