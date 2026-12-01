// Free text to FTS5 query syntax. Pure: the database work lives in lexical.ts.

// Letters, digits and private-use characters: the token characters of FTS5's unicode61 tokenizer
// with its default categories. Everything else separates tokens, so no FTS5 operator character
// (quote, star, caret, colon, parenthesis, brace, plus, minus) can survive into a token.
const tokenPattern = /[\p{L}\p{N}\p{Co}]+/gu;

/** The candidate terms of a free-text query, as written, in order, duplicates kept. */
export function queryTokens(text: string): string[] {
  return text.match(tokenPattern) ?? [];
}

/**
 * `token` as an FTS5 string: in double quotes, with any double quote doubled. FTS5 reads a quoted
 * string as a phrase of plain terms, so words such as NEAR, AND or NOT and characters such as `*`
 * or `:` inside it are never operators.
 */
export function quoteTerm(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

/**
 * The MATCH expression for `tokens`: each quoted with `quoteTerm`, joined with AND or OR. The
 * expression has no other syntax, so its shape depends only on the number of tokens and the mode.
 * Throws a RangeError for an empty list, which FTS5 would reject.
 */
export function matchExpression(tokens: readonly string[], mode: 'and' | 'or'): string {
  if (tokens.length === 0) {
    throw new RangeError('a MATCH expression needs at least one term');
  }
  return tokens.map(quoteTerm).join(mode === 'and' ? ' AND ' : ' OR ');
}
