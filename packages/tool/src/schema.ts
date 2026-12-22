/**
 * The `structgraph` tool's model-facing schemas: the parameter spec the model fills in and the
 * canonical output union each operation returns.
 *
 * The output is a closed `oneOf` keyed on `operation`, not one loose object with every field
 * optional, so a Code Mode program that switches on `operation` gets exactly the fields that
 * operation produces and nothing it must test for. Members are built from shared field groups
 * because every operation's hand-written member would otherwise duplicate a symbol projection.
 * @module @jktantan/dsh-plugin-structgraph-tool/schema
 */

import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'

/**
 * Operations the primary `structgraph` tool accepts. Thirteen map to a seam query; `explore` and `context`
 * compose. `index` is deliberately absent: it runs through the dedicated `structgraph_index` tool, which
 * carries its own (much larger) timeout budget instead of this tool's query-sized one.
 */
const QUERY_OPERATIONS = [
  'search',
  'node',
  'callers',
  'callees',
  'impact',
  'changed',
  'tests',
  'trace',
  'files',
  'status',
  'outline',
  'symbol_at',
  'unresolved',
  'explore',
  'context',
] as const

/** Every operation the tool family exposes, across both the query tool and the dedicated index tool. */
export const STRUCTGRAPH_OPERATIONS = [...QUERY_OPERATIONS, 'index'] as const

/** One operation name. */
export type StructgraphToolOperation = (typeof STRUCTGRAPH_OPERATIONS)[number]

/** The model-facing projection of one declaration. */
const SYMBOL = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    qualified_name: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    end_line: { type: 'integer', required: true },
    language: { type: 'string', required: true },
    exported: { type: 'boolean', required: true },
    is_test: { type: 'boolean' },
    signature: { type: 'string' },
    docstring: { type: 'string' },
  },
} as const

/** A symbol reached through an edge, carrying how it was reached. */
const RELATION = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...SYMBOL.properties,
    via: { type: 'string', required: true },
    site_line: { type: 'integer' },
    site_count: { type: 'integer', required: true },
    site_path: { type: 'string' },
    site_code: { type: 'string' },
    site_code_truncated: { type: 'boolean' },
  },
} as const

/** One hop of a traced path; the first hop of a path carries no `via`. */
const HOP = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...SYMBOL.properties,
    via: { type: 'string' },
    site_line: { type: 'integer' },
    site_path: { type: 'string' },
    site_code: { type: 'string' },
    site_code_truncated: { type: 'boolean' },
  },
} as const

/** Where one edge's call site sits in the source. */
const IMPACT_SITE = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    path: { type: 'string', required: true },
    line: { type: 'integer' },
    column: { type: 'integer' },
  },
} as const

/** A symbol reached by a transitive walk, with its call site and the route that reached it. */
const AFFECTED = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...SYMBOL.properties,
    via: { type: 'string', required: true },
    distance: { type: 'integer', required: true },
    site: IMPACT_SITE,
    route: { type: 'array', required: true, items: HOP },
    site_code: { type: 'string' },
    site_code_truncated: { type: 'boolean' },
  },
} as const

/** One indexed file. */
const FILE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    language: { type: 'string', required: true },
    size: { type: 'integer', required: true },
    symbol_count: { type: 'integer', required: true },
    is_test: { type: 'boolean' },
  },
} as const

/** A file path the indexer skipped, excluded or could not fully extract, with the reason. */
const FILE_ISSUE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    reason: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    indexed: { type: 'boolean', required: true },
  },
} as const

/** One file from the current workspace change set and the declarations it contains. */
const CHANGED_FILE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    indexed: { type: 'boolean', required: true },
    is_test: { type: 'boolean' },
    symbols: { type: 'array', required: true, items: SYMBOL },
  },
} as const

/** Counts of unindexed paths by reason for `status`. */
const FILE_ISSUE_COUNTS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    excluded: { type: 'integer' },
    unsupported_language: { type: 'integer' },
    too_large: { type: 'integer' },
    max_files: { type: 'integer' },
    minified: { type: 'integer' },
    unreadable: { type: 'integer' },
    parse_error: { type: 'integer' },
  },
} as const

/** One file's declarations plus the source text backing them. */
const EXPLORED_FILE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    symbols: { type: 'array', required: true, items: SYMBOL },
    code: { required: true, oneOf: [{ type: 'null' }, { type: 'string' }] },
    code_start_line: { type: 'integer' },
    truncated: { type: 'boolean', required: true },
  },
} as const

/** A nullable symbol: the honest answer when a requested name matches no declaration. */
const MAYBE_SYMBOL = { required: true, oneOf: [{ type: 'null' }, SYMBOL] } as const

/** One language's share of an indexed or newly-indexed workspace. Shared by `status` and `index`. */
const LANGUAGE_COUNT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    language: { type: 'string', required: true },
    file_count: { type: 'integer', required: true },
  },
} as const

/**
 * The last indexing attempt that failed, as `status` reports it.
 *
 * Optional on every `status` answer, not only the unindexed one: a workspace can hold a usable graph
 * from an earlier run and a failed refresh after it, and "the index is here but its newest rebuild
 * broke" is a different state from both "no index" and "the index is current".
 */
const INDEX_FAILURE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    failed_at: { type: 'integer', required: true },
    message: { type: 'string', required: true },
    source: { type: 'string', required: true },
  },
} as const

/**
 * Whether live rebuilding is running for the workspace, as `status` reports it.
 *
 * Present only when the watcher has degraded: "watching is on" is the default a caller already
 * assumes, while "watching stopped" is the fact it cannot otherwise learn — the watcher writes a
 * sidecar precisely because this answer used to exist nowhere but a process's stderr.
 */
const WATCH_STATE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    degraded: { type: 'boolean', required: true },
    code: { type: 'string' },
    at: { type: 'integer', required: true },
  },
} as const

/**
 * Which extraction engine(s) one indexing run requested and actually used, with the fallback counts
 * that explain any file the native addon did not parse. Optional on both answers it accompanies, so
 * an index built before this telemetry existed stays valid.
 */
const ENGINE_USAGE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    requested: { type: 'string', required: true },
    actual: { type: 'string', required: true },
    native_files: { type: 'integer', required: true },
    fallback: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        disabled: { type: 'integer', required: true },
        unavailable: { type: 'integer', required: true },
        call_failed: { type: 'integer', required: true },
        invalid_response: { type: 'integer', required: true },
        declined: { type: 'integer', required: true },
        unsupported_language: { type: 'integer', required: true },
      },
    },
  },
} as const

/** Bounds every truncatable member reports, so a capped answer is never read as a complete one. */
const COUNTS = {
  total: { type: 'integer', required: true },
  truncated: { type: 'boolean', required: true },
} as const

/**
 * Freshness of the graph that answered a query. Attached by the tool (not the store) after a
 * best-effort status read, so a model can tell a current answer from one based on a graph that is
 * stale or being rebuilt. `live_rebuild` is false when the watcher is known to have degraded.
 */
const FRESHNESS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    indexed_at: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    stale_files: { type: 'integer', required: true },
    stale_files_truncated: { type: 'boolean', required: true },
    rebuilding: { type: 'boolean', required: true },
    live_rebuild: { type: 'boolean', required: true },
  },
} as const

/** One call site whose callee could not be resolved to a declaration. */
const UNRESOLVED_SITE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    file: { type: 'string', required: true },
    line: { type: 'integer' },
    column: { type: 'integer' },
    name: { type: 'string', required: true },
    source: { type: 'string', required: true },
    likely_external: { type: 'boolean', required: true },
  },
} as const

/**
 * Build one `oneOf` member for a fixed operation name.
 *
 * Both type parameters are `const` so the member keeps its literal types: without them the helper
 * would widen `operation` to the whole union and erase each member's own fields, and `InferValue`
 * would produce one shapeless object instead of a discriminated union.
 * @param operation - the literal `operation` value discriminating this member.
 * @param properties - the fields this operation returns beyond the shared two.
 * @returns the member's value schema.
 */
function member<const O extends StructgraphToolOperation, const P extends Record<string, unknown>>(
  operation: O,
  properties: P,
) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      operation: { type: 'string', required: true, const: operation },
      project_path: { type: 'string', required: true },
      ...properties,
    },
  } as const
}

/** The canonical value every `structgraph` call returns, discriminated by `operation`. */
export const STRUCTGRAPH_OUTPUT_SCHEMA = {
  oneOf: [
    member('search', {
      symbols: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('node', {
      symbol: MAYBE_SYMBOL,
      incoming: { type: 'array', required: true, items: RELATION },
      outgoing: { type: 'array', required: true, items: RELATION },
      alternatives: { type: 'array', required: true, items: SYMBOL },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      code: { required: true, oneOf: [{ type: 'null' }, { type: 'string' }] },
      freshness: FRESHNESS,
    }),
    member('callers', {
      symbol: MAYBE_SYMBOL,
      relations: { type: 'array', required: true, items: RELATION },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('callees', {
      symbol: MAYBE_SYMBOL,
      relations: { type: 'array', required: true, items: RELATION },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('impact', {
      symbol: MAYBE_SYMBOL,
      affected: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      production_count: { type: 'integer', required: true },
      test_count: { type: 'integer', required: true },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('changed', {
      source: { type: 'string', required: true },
      files: { type: 'array', required: true, items: CHANGED_FILE },
      affected: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      production_count: { type: 'integer', required: true },
      test_count: { type: 'integer', required: true },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('tests', {
      symbol: MAYBE_SYMBOL,
      tests: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('trace', {
      from: MAYBE_SYMBOL,
      to: MAYBE_SYMBOL,
      paths: { type: 'array', required: true, items: { type: 'array', items: HOP } },
      ambiguous: { type: 'boolean', required: true },
      from_candidates: { type: 'array', required: true, items: SYMBOL },
      to_candidates: { type: 'array', required: true, items: SYMBOL },
      freshness: FRESHNESS,
    }),
    member('files', {
      files: { type: 'array', required: true, items: FILE },
      issues: { type: 'array', items: FILE_ISSUE },
      issue_total: { type: 'integer' },
      issues_truncated: { type: 'boolean' },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('status', {
      // Only `indexed` is required: when no store claims the root, none of the other fields have an
      // honest value to report, and the tool answers `{ indexed: false }` rather than failing.
      indexed: { type: 'boolean', required: true },
      file_count: { type: 'integer' },
      symbol_count: { type: 'integer' },
      edge_count: { type: 'integer' },
      format_version: { type: 'integer' },
      indexed_at: { oneOf: [{ type: 'null' }, { type: 'integer' }] },
      languages: { type: 'array', items: LANGUAGE_COUNT },
      stale_file_count: { type: 'integer' },
      stale_file_count_truncated: { type: 'boolean' },
      file_issue_count: { type: 'integer' },
      file_issue_counts: FILE_ISSUE_COUNTS,
      last_failure: INDEX_FAILURE,
      watch: WATCH_STATE,
      engine: ENGINE_USAGE,
    }),
    member('outline', {
      file: { type: 'string', required: true },
      symbols: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('symbol_at', {
      file: { type: 'string', required: true },
      line: { type: 'integer', required: true },
      symbol: MAYBE_SYMBOL,
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      freshness: FRESHNESS,
    }),
    member('unresolved', {
      sites: { type: 'array', required: true, items: UNRESOLVED_SITE },
      likely_internal_total: { type: 'integer', required: true },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('explore', {
      files: { type: 'array', required: true, items: EXPLORED_FILE },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    member('context', {
      task: { type: 'string', required: true },
      entry_points: { type: 'array', required: true, items: SYMBOL },
      related: { type: 'array', required: true, items: RELATION },
      files: { type: 'array', required: true, items: EXPLORED_FILE },
      ...COUNTS,
      freshness: FRESHNESS,
    }),
    // A background run answers before it has anything to report, so `index` is two members rather than
    // one object with optional counts. The started member carries only what the call honestly knows —
    // a job id — and the report member keeps every count required, so a renderer never has to invent a
    // zero for a report that has not been written yet: "0 files indexed" and "not indexed yet" are
    // different answers and must stay distinguishable.
    member('index', {
      status: { type: 'string', required: true, const: 'started' },
      job_id: { type: 'string', required: true },
    }),
    member('index', {
      files_indexed: { type: 'integer', required: true },
      files_skipped: { type: 'integer', required: true },
      files_minified: { type: 'integer', required: true },
      symbol_count: { type: 'integer', required: true },
      edge_count: { type: 'integer', required: true },
      unresolved_count: { type: 'integer', required: true },
      unresolved_likely_internal_count: { type: 'integer', required: true },
      languages: { type: 'array', required: true, items: LANGUAGE_COUNT },
      engine: ENGINE_USAGE,
    }),
  ],
} as const

/** The parameters the model fills in. Which ones apply depends on `operation`. */
export const STRUCTGRAPH_PARAMETERS = {
  operation: {
    type: 'string',
    required: true,
    enum: [...QUERY_OPERATIONS],
    description:
      'search (find declarations by name), node (one symbol with its callers and callees), callers, callees, impact (what a change reaches, with call sites and routes, grouping production callers and test callers), changed (map the current workspace changes — git diff when git is available, else files changed since indexing — to declarations and affected callers), tests (indexed tests that depend on one symbol), trace (call path from one symbol to another), files (indexed file list, plus skipped, excluded or failed paths and their reasons), status (index size, freshness and skipped-file reason counts), outline (every declaration in one file, in order), symbol_at (innermost declaration at a file:line), unresolved (call sites the indexer could not resolve, i.e. possible missing edges), explore (several related symbols with their source), context (everything relevant to a task). To build or refresh the index itself, call the structgraph_index tool instead.',
  },
  symbol: {
    type: 'string',
    description: 'The symbol name for node, callers, callees, impact and tests. Simple or qualified.',
  },
  query: {
    type: 'string',
    description: 'The search text for search and explore. Matches names, qualified names, signatures, and documentation.',
  },
  task: {
    type: 'string',
    description: 'The task, bug, or feature to gather context for. Required by context.',
  },
  from: { type: 'string', description: 'The symbol a traced flow starts at. Required by trace.' },
  to: { type: 'string', description: 'The symbol a traced flow should reach. Required by trace.' },
  path: {
    type: 'string',
    description: 'Restrict the lookup to a project-relative file or directory. Applies to search, explore, files, unresolved, changed, and the symbol lookup of node/callers/callees/impact/tests. Narrows ambiguous names when the same symbol is declared in several files.',
  },
  from_path: { type: 'string', description: 'Restrict the trace origin lookup to this project-relative file or directory.' },
  to_path: { type: 'string', description: 'Restrict the trace destination lookup to this project-relative file or directory.' },
  file: { type: 'string', description: 'Project-relative file path. Required by outline and symbol_at.' },
  line: { type: 'number', description: 'One-based line in file. Required by symbol_at.' },
  column: { type: 'number', description: 'Zero-based column in file, for symbol_at; narrows a tie at one source position.' },
  pattern: { type: 'string', description: 'Restrict files to paths matching this glob, e.g. src/pages/*.tsx.' },
  kind: { type: 'string', description: 'Restrict search to one declaration kind, e.g. function, class, interface.' },
  language: { type: 'string', description: 'Restrict search to one language, e.g. typescript, python, go.' },
  limit: { type: 'number', description: 'Largest number of results to return.' },
  depth: { type: 'number', description: 'Hops to traverse for impact, changed, tests and trace.' },
  include_code: { type: 'boolean', description: 'Include source text for node. explore and context always include it.' },
  project_path: {
    type: 'string',
    description: 'Absolute path of another indexed project to query. Defaults to this session\'s workspace.',
  },
} as const

/**
 * The parameters the dedicated `structgraph_index` tool takes: only the project to (re)index. It
 * needs no `operation` — building the index is the only thing this tool does — and none of the
 * query-side fields (`symbol`, `query`, `limit`, …), which an index run has no use for.
 */
export const STRUCTGRAPH_INDEX_PARAMETERS = {
  project_path: {
    type: 'string',
    description: 'Absolute path of the project to index. Defaults to this session\'s workspace.',
  },
} as const

/** The canonical value, inferred from {@link STRUCTGRAPH_OUTPUT_SCHEMA} so the two cannot drift. */
export type StructgraphToolValue = InferValue<typeof STRUCTGRAPH_OUTPUT_SCHEMA>

/** The validated arguments, inferred from {@link STRUCTGRAPH_PARAMETERS}. */
export type StructgraphToolArgs = InferArgs<typeof STRUCTGRAPH_PARAMETERS>

/** The validated arguments, inferred from {@link STRUCTGRAPH_INDEX_PARAMETERS}. */
export type StructgraphIndexToolArgs = InferArgs<typeof STRUCTGRAPH_INDEX_PARAMETERS>

/** The canonical value for one operation. */
export type StructgraphValueFor<O extends StructgraphToolOperation> =
  Extract<StructgraphToolValue, { operation: O }>
