import { parseIsoDate, type IsoDate } from '../core/date.ts';
import { multiplyDecimals, negateDecimal, parseDecimal, type Decimal } from '../core/decimal.ts';
import { err, ok, type Result } from '../core/result.ts';

/**
 * A submitted number reduced to an exact value in base units. `percent` says how the submission
 * marked it: `true` for a percent sign or word, `false` for an explicit fraction, ratio or decimal
 * unit, `null` when it said neither.
 */
export interface SubmittedNumber {
  readonly value: Decimal;
  readonly percent: boolean | null;
}

/** Why a submitted value could not be read. */
export interface Unreadable {
  readonly code: 'unreadable';
  readonly input: string;
}

// Words match where no letter touches them, so `5m` and `1.2bn` read as scaled numbers.
const scaleWords: readonly (readonly [RegExp, Decimal])[] = [
  [/(?<![a-z])(?:thousands?|k)(?![a-z])/g, '1000' as Decimal],
  [/(?<![a-z])(?:millions?|mn|mm|m)(?![a-z])/g, '1000000' as Decimal],
  [/(?<![a-z])(?:billions?|bn|b)(?![a-z])/g, '1000000000' as Decimal],
  [/(?<![a-z])(?:trillions?|tn)(?![a-z])/g, '1000000000000' as Decimal],
];

const percentSource = '%|(?<![a-z])(?:per\\s*cent|percent(?:age)?|pct)(?![a-z])';
const percentTest = new RegExp(percentSource);
const percentAll = new RegExp(percentSource, 'g');
const fractionWords = /(?<![a-z])(?:fraction|ratio|decimal)(?![a-z])/;
const currencyWords = /us\$|\$|(?<![a-z])(?:usd|dollars?)(?![a-z])/g;
// Minus sign, figure dash, en dash and em dash all read as a minus.
const dashes = /[\u2212\u2012\u2013\u2014]/g;
// Separators people put inside numbers: spaces (including no-break), underscores, quotes.
const separators = /[\s_'\u00a0\u2009\u202f]/g;
// A comma is read only as a thousands separator: between groups of exactly three digits, before
// any decimal point. `1,5` and `1.234,5` are therefore unreadable rather than misread.
const commaGrouped = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?$/;
const numberPattern = /^([+-]?)(\d*)(?:\.(\d*))?$/;

function clean(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(dashes, '-').trim();
}

function strip(text: string): string {
  return text.replace(percentAll, ' ').replace(currencyWords, ' ');
}

// The one scale word in `text`, and the text without it. Two scale words are ambiguous.
function takeScale(text: string): Result<{ scale: Decimal | null; rest: string }, null> {
  let scale: Decimal | null = null;
  let rest = text;
  for (const [pattern, factor] of scaleWords) {
    const matches = rest.match(pattern) ?? [];
    if (matches.length > 0) {
      if (scale !== null || matches.length > 1) {
        return err(null);
      }
      scale = factor;
      rest = rest.replace(pattern, ' ');
    }
  }
  return ok({ scale, rest });
}

/**
 * The scale a gold unit is stated in: 1,000,000 for `USD millions`, 1 for `USD` or `shares`. Read
 * with the same scale words as a submission. Two scale words in one unit are unreadable.
 */
export function readGoldScale(unit: string): Result<Decimal, Unreadable> {
  const read = takeScale(strip(clean(unit)));
  if (!read.ok) {
    return err({ code: 'unreadable', input: unit });
  }
  return ok(read.value.scale ?? ('1' as Decimal));
}

/**
 * Reads a submitted number exactly. Currency signs and words, separators and spaces are dropped;
 * a comma is accepted only between groups of three digits; parentheses around the whole number
 * make it negative; one scale word (thousand, million, billion, trillion and their short forms)
 * multiplies it. A scale word in `value` wins over one in `unit`; `unit` supplies the scale only
 * when `value` has none. When neither names a scale and no unit was given at all, the number is
 * taken to be in `defaultScale` (the scale the question asked for); a unit given without a scale
 * word, such as `USD`, means base units. Any other text, two scale words in one field, or a sign
 * inside parentheses makes the value unreadable.
 */
export function readSubmittedNumber(
  value: string,
  unit?: string,
  defaultScale?: Decimal,
): Result<SubmittedNumber, Unreadable> {
  const unreadable = err({ code: 'unreadable' as const, input: value });
  const valueText = clean(value);
  const unitText = clean(unit ?? '');
  let percent: boolean | null = null;
  if (percentTest.test(valueText) || percentTest.test(unitText)) {
    percent = true;
  } else if (fractionWords.test(unitText)) {
    percent = false;
  }
  const own = takeScale(strip(valueText));
  const fromUnit = takeScale(strip(unitText));
  if (!own.ok || !fromUnit.ok) {
    return unreadable;
  }
  const scale =
    own.value.scale ?? fromUnit.value.scale ?? (unitText === '' ? (defaultScale ?? null) : null);
  let text = own.value.rest.trim();
  const wrapped = /^\((.*)\)$/.exec(text);
  if (wrapped !== null) {
    text = wrapped[1] ?? '';
  }
  let compact = text.replace(separators, '');
  if (compact.includes(',')) {
    if (!commaGrouped.test(compact)) {
      return unreadable;
    }
    compact = compact.replaceAll(',', '');
  }
  const match = numberPattern.exec(compact);
  if (match === null) {
    return unreadable;
  }
  const [, sign = '', integer = '', fraction = ''] = match;
  if ((integer === '' && fraction === '') || (wrapped !== null && sign !== '')) {
    return unreadable;
  }
  const whole = integer.replace(/^0+(?=\d)/, '') || '0';
  const parsed = parseDecimal(fraction === '' ? whole : `${whole}.${fraction}`);
  if (!parsed.ok) {
    return unreadable;
  }
  const scaled = scale === null ? parsed.value : multiplyDecimals(parsed.value, scale);
  const negative = wrapped !== null || sign === '-';
  return ok({ value: negative ? negateDecimal(scaled) : scaled, percent });
}

const months = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/**
 * Reads a submitted date written `YYYY-MM-DD` or `Month D, YYYY` with the month's full English
 * name in any case. Any other form, or a day that does not exist, is unreadable.
 */
export function readSubmittedDate(value: string): Result<IsoDate, Unreadable> {
  const text = value.normalize('NFKC').trim();
  const iso = parseIsoDate(text);
  if (iso.ok) {
    return iso;
  }
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(text);
  const month = match === null ? -1 : months.indexOf((match[1] ?? '').toLowerCase());
  if (match === null || month === -1) {
    return err({ code: 'unreadable', input: value });
  }
  const day = (match[2] ?? '').padStart(2, '0');
  const written = parseIsoDate(`${match[3] ?? ''}-${String(month + 1).padStart(2, '0')}-${day}`);
  return written.ok ? written : err({ code: 'unreadable', input: value });
}

/**
 * Text in the form compared for text answers: Unicode NFKC, lower case, the section sign dropped,
 * `C.F.R.` written `cfr`, runs of whitespace as one space, and no surrounding whitespace or final
 * period.
 */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\u00a7+/g, ' ')
    .replace(/(?<![a-z])c\.\s*f\.\s*r\.?/g, 'cfr')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.$/, '')
    .trim();
}
