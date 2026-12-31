/**
 * SQL fragments shared by the store's queries: the column projections the row mappers expect, the
 * ranking expressions that decide which declaration a bare symbol name means, and the escaping that
 * makes an arbitrary model-supplied string a safe FTS5 query.
 *
 * Ranking is expressed in SQL rather than in TypeScript so ordering and truncation happen in the
 * same statement: a `LIMIT` must keep the most relevant matches, which it can only do if the
 * database already knows the order.
 * @module @jktantan/dsh-plugin-codegraph-sqlite/sql
 */

/** Every `nodes` column {@link toNode} reads, aliased `n`. */
export const NODE_COLUMNS = [
  'n.id',
  'n.kind',
  'n.name',
  'n.qualified_name',
  'n.file_path',
  'n.language',
  'n.start_line',
  'n.end_line',
  'n.start_column',
  'n.end_column',
  'n.docstring',
  'n.signature',
  'n.visibility',
  'n.is_exported',
  'n.is_async',
  'n.is_static',
  'n.is_abstract',
  'n.decorators',
  'n.type_parameters',
  'n.updated_at',
].join(', ')

/**
 * Relevance among declarations that share a name. A bare name in a query means the thing that
 * declares behaviour, so callable and type declarations outrank the values and re-exports that
 * merely mention the same identifier: an `import { parse }` node must never win over the `parse`
 * function it imports, and a `file` node never wins at all.
 */
export const KIND_RANK_CASE = `CASE n.kind
  WHEN 'function' THEN 0
  WHEN 'method' THEN 0
  WHEN 'class' THEN 1
  WHEN 'component' THEN 1
  WHEN 'struct' THEN 1
  WHEN 'interface' THEN 2
  WHEN 'trait' THEN 2
  WHEN 'protocol' THEN 2
  WHEN 'type_alias' THEN 3
  WHEN 'enum' THEN 3
  WHEN 'route' THEN 3
  WHEN 'constant' THEN 4
  WHEN 'variable' THEN 4
  WHEN 'property' THEN 5
  WHEN 'field' THEN 5
  WHEN 'enum_member' THEN 5
  WHEN 'parameter' THEN 6
  WHEN 'namespace' THEN 6
  WHEN 'module' THEN 6
  WHEN 'import' THEN 7
  WHEN 'export' THEN 7
  WHEN 'file' THEN 8
  ELSE 6
END`

/**
 * How exactly a candidate matched the requested symbol: a fully qualified name beats a
 * case-sensitive simple name, which beats a case-insensitive one. Binds the symbol three times.
 */
export const SYMBOL_TIER_CASE = `CASE
  WHEN n.qualified_name = ? THEN 0
  WHEN n.name = ? THEN 1
  WHEN lower(n.name) = lower(?) THEN 2
  ELSE 3
END`

/**
 * How a candidate matched a free-text search: an exact name beats a case-insensitive one, which
 * beats a prefix, which beats any other match (a substring, or a documentation or signature hit).
 * Binds the query four times.
 */
export const SEARCH_TIER_CASE = `CASE
  WHEN n.name = ? THEN 0
  WHEN lower(n.name) = lower(?) THEN 1
  WHEN lower(n.name) LIKE lower(?) || '%' THEN 2
  WHEN lower(n.qualified_name) LIKE '%' || lower(?) || '%' THEN 3
  ELSE 4
END`

/**
 * Order candidates for a symbol lookup: match exactness first, then declaration relevance, then
 * exported over internal, then file and line so equally ranked results never reorder between runs.
 * Binds the symbol three times, ahead of any other parameter in the statement.
 */
export const SYMBOL_ORDER = `${SYMBOL_TIER_CASE}, ${KIND_RANK_CASE}, n.is_exported DESC, n.file_path, n.start_line, n.id`

/**
 * Order symbol candidates by the score components the resolver reads back as columns. Unlike
 * {@link SYMBOL_ORDER} this binds no parameters, because the score expressions were already
 * evaluated in the SELECT list as `symbol_tier` and `kind_rank`. The tie-breaking columns after
 * `is_exported` are deterministic presentation order only — callers must compare the first three
 * components to detect ambiguity rather than trusting the first row.
 */
export const SYMBOL_SCORE_ORDER = 'symbol_tier, kind_rank, n.is_exported DESC, n.file_path, n.start_line, n.id'

/** Order candidates for a free-text search. Binds the query four times. */
export const SEARCH_ORDER = `${SEARCH_TIER_CASE}, ${KIND_RANK_CASE}, n.is_exported DESC, n.file_path, n.start_line, n.id`

/**
 * Turn a model-supplied string into an FTS5 prefix query that cannot be misread as FTS syntax.
 * Doubling the quote characters and wrapping the whole value in quotes makes it one literal phrase,
 * so `AND`, `*`, `:` and parentheses in a symbol name search for themselves instead of changing the
 * query's meaning.
 * @param query - the raw search text.
 * @returns an FTS5 MATCH expression matching the text as a prefix phrase.
 */
export function ftsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"*`
}

/**
 * A literal phrase for the trigram FTS table. Unlike {@link ftsPhrase} it carries no prefix star:
 * the trigram tokenizer already matches arbitrary substrings, and the reader rechecks the original
 * LIKE expressions so Unicode case folding cannot widen a match.
 */
export function trigramPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`
}

/**
 * Escape the `LIKE` wildcard characters in a raw string so it matches literally. The result is
 * meant for `LIKE ? ESCAPE '\'`; it does not add any `%` wildcards of its own.
 * @param text - the raw string to escape.
 * @returns the escaped text.
 */
export function escapeLike(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/**
 * SQL condition restricting nodes to one file or to every file under a directory prefix. Binds
 * two parameters: the exact path and its directory-prefix `LIKE` pattern. The caller normalizes
 * the prefix and appends `/%` to its escaped form.
 */
export const FILE_SCOPE_CLAUSE = `(n.file_path = ? OR n.file_path LIKE ? ESCAPE '\\')`

/**
 * Normalize a project-relative location filter: backslashes become slashes, a leading `./` and
 * trailing slashes are dropped. An empty value or `.` means the whole project, so no filter.
 * @param path - the caller-supplied file or directory prefix, or undefined.
 * @returns the normalized prefix, or undefined when the filter names the whole project.
 */
export function normalizeScope(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  let normalized = path.replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/, '')
  return normalized === '' || normalized === '.' ? undefined : normalized
}

/**
 * The two bound parameters of {@link FILE_SCOPE_CLAUSE} for a normalized prefix: the file itself
 * and every file beneath it. Directory matching requires the slash, so `src/util` never matches
 * `src/utility.ts`.
 * @param prefix - the normalized project-relative file or directory prefix.
 * @returns the exact-path and directory-prefix `LIKE` parameters, in binding order.
 */
export function fileScopeParams(prefix: string): [string, string] {
  return [prefix, `${escapeLike(prefix)}/%`]
}

/**
 * Wrap a raw string as a SQL `LIKE` pattern matching it anywhere, escaping the wildcard characters
 * so a symbol containing `%` or `_` matches literally.
 * @param query - the raw search text.
 * @returns the escaped pattern, for use with `LIKE ? ESCAPE '\\'`.
 */
export function likeAnywhere(query: string): string {
  return `%${escapeLike(query).toLowerCase()}%`
}
