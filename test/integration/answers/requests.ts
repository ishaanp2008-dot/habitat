import type { FactsInput } from '../../../src/contracts/tools.ts';
import { factsInput } from '../../../src/contracts/tools.ts';

/**
 * The fact requests whose envelope bytes are pinned in `golden/`, each by the name of its file.
 * Every value they return comes from the committed SEC fixtures.
 */
export const goldenRequests: readonly (readonly [string, FactsInput])[] = [
  [
    'apple-revenue-fy2023',
    factsInput.parse({ entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] }),
  ],
  [
    'apple-accounts-payable-fy2017-as-reported',
    factsInput.parse({
      entities: ['Apple'],
      metrics: ['accounts payable'],
      periods: ['FY2017'],
      known: 'as_reported',
      hindsight: true,
    }),
  ],
  [
    'apple-operating-cash-flow-q2-2023',
    factsInput.parse({
      entities: ['AAPL'],
      metrics: ['operating_cash_flow'],
      periods: ['Q2 2023'],
    }),
  ],
];
