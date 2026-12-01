import type { TagConflict } from '../../contracts/envelope.ts';
import type { ConceptId, Decimal, Sha256Hex } from '../../contracts/ids.ts';
import { isRoundingOf, significantDigits } from '../../core/decimal.ts';
import { Writer } from '../../core/encoding.ts';
import { sha256, toHex } from '../../core/hash.ts';

/** Whether a metric is measured over a period or at an instant. */
export type PeriodKind = 'duration' | 'instant';

/** The kind of unit a metric is reported in: a currency, a currency per share, or shares. */
export type UnitKind = 'currency' | 'per_share' | 'shares';

/** A plain-named measure and the concepts that can report it, most preferred first. */
export interface Metric {
  readonly name: string;
  readonly label: string;
  readonly candidates: readonly ConceptId[];
  readonly periodKind: PeriodKind;
  readonly unitKind: UnitKind;
}

type Row = readonly [string, string, PeriodKind, UnitKind, readonly string[]];

const gaap = (tags: readonly string[]): ConceptId[] =>
  tags.map((tag) => (tag.includes(':') ? tag : `us-gaap:${tag}`) as ConceptId);

const rows: readonly Row[] = [
  [
    'revenue',
    'Revenue',
    'duration',
    'currency',
    [
      'RevenueFromContractWithCustomerExcludingAssessedTax',
      'Revenues',
      'SalesRevenueNet',
      'RevenueFromContractWithCustomerIncludingAssessedTax',
      'SalesRevenueGoodsNet',
    ],
  ],
  [
    'cost_of_revenue',
    'Cost of revenue',
    'duration',
    'currency',
    ['CostOfGoodsAndServicesSold', 'CostOfRevenue', 'CostOfGoodsSold'],
  ],
  ['gross_profit', 'Gross profit', 'duration', 'currency', ['GrossProfit']],
  [
    'research_and_development',
    'Research and development expense',
    'duration',
    'currency',
    ['ResearchAndDevelopmentExpense'],
  ],
  [
    'selling_general_and_administrative',
    'Selling, general and administrative expense',
    'duration',
    'currency',
    ['SellingGeneralAndAdministrativeExpense'],
  ],
  ['operating_income', 'Operating income', 'duration', 'currency', ['OperatingIncomeLoss']],
  ['income_tax', 'Income tax expense', 'duration', 'currency', ['IncomeTaxExpenseBenefit']],
  ['net_income', 'Net income', 'duration', 'currency', ['NetIncomeLoss', 'ProfitLoss']],
  ['eps_basic', 'Basic earnings per share', 'duration', 'per_share', ['EarningsPerShareBasic']],
  [
    'eps_diluted',
    'Diluted earnings per share',
    'duration',
    'per_share',
    ['EarningsPerShareDiluted', 'EarningsPerShareBasicAndDiluted'],
  ],
  [
    'dividends_per_share',
    'Dividends declared per share',
    'duration',
    'per_share',
    ['CommonStockDividendsPerShareDeclared', 'CommonStockDividendsPerShareCashPaid'],
  ],
  [
    'weighted_shares_basic',
    'Weighted average shares, basic',
    'duration',
    'shares',
    ['WeightedAverageNumberOfSharesOutstandingBasic'],
  ],
  [
    'weighted_shares_diluted',
    'Weighted average shares, diluted',
    'duration',
    'shares',
    ['WeightedAverageNumberOfDilutedSharesOutstanding'],
  ],
  [
    'shares_outstanding',
    'Common shares outstanding',
    'instant',
    'shares',
    ['dei:EntityCommonStockSharesOutstanding', 'CommonStockSharesOutstanding'],
  ],
  ['total_assets', 'Total assets', 'instant', 'currency', ['Assets']],
  ['current_assets', 'Current assets', 'instant', 'currency', ['AssetsCurrent']],
  ['total_liabilities', 'Total liabilities', 'instant', 'currency', ['Liabilities']],
  ['current_liabilities', 'Current liabilities', 'instant', 'currency', ['LiabilitiesCurrent']],
  [
    'stockholders_equity',
    "Stockholders' equity",
    'instant',
    'currency',
    [
      'StockholdersEquity',
      'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest',
    ],
  ],
  [
    'cash',
    'Cash and cash equivalents',
    'instant',
    'currency',
    ['CashAndCashEquivalentsAtCarryingValue', 'Cash'],
  ],
  ['accounts_payable', 'Accounts payable', 'instant', 'currency', ['AccountsPayableCurrent']],
  ['inventory', 'Inventory', 'instant', 'currency', ['InventoryNet']],
  [
    'long_term_debt',
    'Long-term debt',
    'instant',
    'currency',
    ['LongTermDebtNoncurrent', 'LongTermDebt'],
  ],
  [
    'operating_cash_flow',
    'Net cash from operating activities',
    'duration',
    'currency',
    [
      'NetCashProvidedByUsedInOperatingActivities',
      'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
    ],
  ],
  [
    'capital_expenditure',
    'Capital expenditure',
    'duration',
    'currency',
    ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
  ],
  [
    'dividends_paid',
    'Dividends paid',
    'duration',
    'currency',
    ['PaymentsOfDividends', 'PaymentsOfDividendsCommonStock'],
  ],
  [
    'share_repurchases',
    'Repurchases of common stock',
    'duration',
    'currency',
    ['PaymentsForRepurchaseOfCommonStock'],
  ],
];

/** The metric map, ordered by name. Names are unique; so are the candidates within a metric. */
export const METRICS: readonly Metric[] = rows
  .map(([name, label, periodKind, unitKind, tags]) => ({
    name,
    label,
    candidates: gaap(tags),
    periodKind,
    unitKind,
  }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

/** The metric with this name, or undefined. Names are lower case with underscores. */
export function findMetric(name: string): Metric | undefined {
  return METRICS.find((metric) => metric.name === name);
}

/** Whether `unit` is one a metric of `kind` is reported in: `USD`, `USD/shares` or `shares`. */
export function unitMatches(kind: UnitKind, unit: string): boolean {
  switch (kind) {
    case 'currency':
      return /^[A-Z]{3}$/.test(unit);
    case 'per_share':
      return /^[A-Z]{3}\/shares$/.test(unit);
    case 'shares':
      return unit === 'shares';
  }
}

/** The record tag the metric map is encoded under; it is not a record kind and shares no tag. */
export const METRIC_MAP_TAG = 0x20;

/**
 * The canonical bytes of a metric map: per metric, in the order given, its name, label, period
 * kind, unit kind and candidates in priority order. Any change to a name, a candidate or its
 * position changes the bytes.
 */
export function encodeMetricMap(metrics: readonly Metric[]): Uint8Array {
  const writer = new Writer(METRIC_MAP_TAG).integer(metrics.length);
  for (const metric of metrics) {
    writer
      .string(metric.name)
      .string(metric.label)
      .string(metric.periodKind)
      .string(metric.unitKind)
      .stringList(metric.candidates);
  }
  return writer.finish();
}

/** The sha256 of `encodeMetricMap(metrics)`, the value a manifest records as `metricMapHash`. */
export function metricMapHash(metrics: readonly Metric[] = METRICS): Sha256Hex {
  return toHex(sha256(encodeMetricMap(metrics))) as Sha256Hex;
}

/** How a metric resolved for one company and period. */
export type MetricResolution =
  | {
      readonly found: true;
      readonly concept: ConceptId;
      readonly value: Decimal;
      /** Later candidates whose value is rescaled or changed against the chosen one, in priority order. */
      readonly conflicts: readonly TagConflict[];
    }
  | { readonly found: false; readonly tried: readonly ConceptId[] };

// The `confirmed` and `rounding` classes of the value-change table: equal values, or two values
// where the one with fewer significant digits, at least two, is the other rounded to that many.
function agrees(a: Decimal, b: Decimal): boolean {
  return (
    a === b || (Math.min(significantDigits(a), significantDigits(b)) >= 2 && isRoundingOf(a, b))
  );
}

/**
 * Resolves a metric for one company and period. `valueOf` gives the value a concept holds for
 * that period, or undefined when it holds none. The first candidate with a value wins. A later
 * candidate with a value is a conflict unless its value equals the chosen one or is a rounding of
 * it in either direction, the value with fewer significant digits having at least two: so
 * `2100000000` against `2062000000` is no conflict, while `2400000000` against `2000000000` is
 * one, as is any rescaled or changed value. When none holds a value, every candidate is listed as
 * tried.
 */
export function resolveMetric(
  metric: Metric,
  valueOf: (concept: ConceptId) => Decimal | undefined,
): MetricResolution {
  let chosen: { concept: ConceptId; value: Decimal } | undefined;
  const conflicts: TagConflict[] = [];
  for (const concept of metric.candidates) {
    const value = valueOf(concept);
    if (value === undefined) {
      continue;
    }
    if (chosen === undefined) {
      chosen = { concept, value };
    } else if (!agrees(chosen.value, value)) {
      conflicts.push({ concept, value });
    }
  }
  return chosen === undefined
    ? { found: false, tried: metric.candidates }
    : { found: true, concept: chosen.concept, value: chosen.value, conflicts };
}
