import {
  notFoundFamily,
  type NotFound,
  type NotFoundCode,
  type NotFoundDetail,
} from '../contracts/errors.ts';

/**
 * A not-found answer with its family fixed by its code, so a coverage statement can never be
 * filed as an in-coverage answer or the other way round.
 */
export function notFound<C extends NotFoundCode>(
  code: C,
  query: string,
  detail: NotFoundDetail[C],
): NotFound {
  // The mapped union cannot be narrowed by a generic code; the family is computed from the code.
  return { family: notFoundFamily(code), code, query, detail } as NotFound;
}
