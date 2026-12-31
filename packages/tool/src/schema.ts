/**
 * The `codegraph` tool's model-facing schemas: the parameter spec the model fills in and the
 * canonical output union each operation returns.
 *
 * The output is a closed `oneOf` keyed on `operation`, not one loose object with every field
 * optional, so a Code Mode program that switches on `operation` gets exactly the fields that
 * operation produces and nothing it must test for. Members are built from shared field groups
 * because every operation's hand-written member would otherwise duplicate a symbol projection.
 * @module @jktantan/dsh-plugin-codegraph-tool/schema
 */

import type { InferArgs, InferValue } from '@deepseek-ai/dsh-tools'

/**
* Operations the primary `codegraph` tool accepts. Eighteen map to a seam query (including
 * `overview`, `review` and `explain`); `explore` and `context` compose on top of seam queries. `index` is deliberately absent: it runs through the dedicated `codegraph_index` tool, which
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
  'overview',
  'mapping',
  'config',
  'review',
  'explain',
] as const

/** Every operation the tool family exposes, across both the query tool and the dedicated index tool. */
export const CODEGRAPH_OPERATIONS = [...QUERY_OPERATIONS, 'index'] as const

/** One operation name. */
export type CodegraphToolOperation = (typeof CODEGRAPH_OPERATIONS)[number]

/** One query operation (every operation except the dedicated indexing tool's `index`). */
export type CodegraphQueryOperation = Exclude<CodegraphToolOperation, 'index'>

/**
 * Runtime bounds and defaults for the tool's numeric arguments. The host's tool-parameter DSL
 * accepts `integer` and `default` annotations but not JSON Schema `minimum`/`maximum`, so these
 * bounds are stated in each argument description, enforced by `bounded()`/`requireInteger()` and
 * exported here as the machine-readable contract for tests and callers.
 */
export const CODEGRAPH_NUMERIC_ARGUMENTS = {
  line: { minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1, configurable: false, clamped: false },
  column: { minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, configurable: false, clamped: false },
  limit: { minimum: 1, maximum: 200, default: 20, configurable: true, clamped: true },
  depth: { minimum: 1, maximum: 6, default: 2, configurable: true, clamped: true },
  max_source_files: { minimum: 1, maximum: 5, default: 3, configurable: true, clamped: true },
  max_source_chars: { minimum: 1, maximum: 8000, default: 4000, configurable: true, clamped: true },
} as const

/** Which clamped bounds each query operation actually consumes and echoes when they differ. */
export const CODEGRAPH_APPLIED_BOUNDS = {
  search: ['limit'], node: ['limit'], callers: ['limit'], callees: ['limit'],
  impact: ['limit', 'depth'], changed: ['limit', 'depth'], tests: ['limit', 'depth'], explain: ['limit', 'depth'],
  trace: ['depth'], files: ['limit'], status: [], outline: ['limit'], symbol_at: [], unresolved: ['limit'],
  explore: ['limit'], context: ['limit'], overview: ['limit'], mapping: ['limit'], config: ['limit'], review: ['limit', 'depth'],
} as const satisfies Record<CodegraphQueryOperation, readonly ('limit' | 'depth')[]>

/** Root provenance attached to an item in a schema-v5 workspace graph. */
const ROOT_STAMP = {
  root_id: { type: 'string' },
  root_label: { type: 'string' },
} as const

/** Per-root git availability summary for workspace changed/review. */
const GIT_ROOT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root_id: { type: 'string', required: true },
    root_label: { type: 'string', required: true },
    path: { type: 'string', required: true },
    available: { type: 'boolean', required: true },
    reason: { type: 'string', enum: ['git_unavailable'] },
    files: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

/** Workspace scope carried by every schema-v5 query result. */
const WORKSPACE_SCOPE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'graph' },
    graphId: { type: 'string', required: true },
    legacy: { type: 'boolean', required: true },
    legacyAvailable: { type: 'boolean' },
    partial: { type: 'boolean', required: true },
    roots: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootId: { type: 'string', required: true },
          label: { type: 'string', required: true },
          path: { type: 'string', required: true },
          coverage: { type: 'string', required: true, enum: ['indexed', 'unindexed', 'unavailable'] },
          unavailableReason: { type: 'string', enum: ['missing', 'unreadable'] },
          filesIndexed: { type: 'integer' },
        },
      },
    },
  },
} as const

/** Overview symbol filter (production excludes test declarations); distinct from the graph scope. */
const SYMBOL_SCOPE = { type: 'string', enum: ['production', 'all'] } as const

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
    ...ROOT_STAMP,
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
    site_code_omitted: { type: 'string', enum: ['output_budget', 'unreadable'] },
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
    site_code_omitted: { type: 'string', enum: ['output_budget', 'unreadable'] },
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
    ...ROOT_STAMP,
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
    site_code_omitted: { type: 'string', enum: ['output_budget', 'unreadable'] },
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
    ...ROOT_STAMP,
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
    ...ROOT_STAMP,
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
    symbols_total: { type: 'integer', required: true },
    symbols_truncated: { type: 'boolean', required: true },
    ...ROOT_STAMP,
  },
} as const

/** One file whose declarations intersect supplied diff hunks. */
const REVIEW_FILE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...CHANGED_FILE.properties,
    spans: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          start: { type: 'integer', required: true },
          end: { type: 'integer', required: true },
        },
      },
    },
    spans_total: { type: 'integer' },
    spans_truncated: { type: 'boolean' },
  },
} as const

/** One zero-context hunk with optional new-side source. */
const REVIEW_HUNK = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    old_start: { type: 'integer', required: true },
    old_lines: { type: 'integer', required: true },
    new_start: { type: 'integer', required: true },
    new_lines: { type: 'integer', required: true },
    code: { type: 'string' },
    code_start_line: { type: 'integer' },
    code_truncated: { type: 'boolean' },
    source_omitted: { type: 'string', enum: ['deletion_only', 'budget', 'unreadable', 'brief', 'output_budget'] },
    ...ROOT_STAMP,
  },
} as const

/** A tracked path the diff path set aside, with why it was not matched to hunks. */
const REVIEW_SKIP = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    reason: { type: 'string', required: true, enum: ['binary', 'rename', 'deleted', 'hunkless', 'unparsed'] },
    ...ROOT_STAMP,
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
    source_omitted: { type: 'string', enum: ['test', 'generated', 'budget', 'output_budget'] },
    ...ROOT_STAMP,
  },
} as const

/** One entity field mapped onto a SQL table or column. */
const MAPPING_FIELD = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    qualified_name: { type: 'string', required: true },
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    source: { type: 'string', required: true },
    ...ROOT_STAMP,
  },
} as const

/** One entity class mapped onto a SQL table. */
const MAPPING_ENTITY = MAPPING_FIELD

/** One SQL column with the entity fields mapped onto it and whether DDL defines it. */
const MAPPING_COLUMN = {
  type: 'object',
  additionalProperties: false,
  properties: {
    column: { type: 'string', required: true },
    has_ddl: { type: 'boolean', required: true },
    fields: { type: 'array', required: true, items: MAPPING_FIELD },
    fields_total: { type: 'integer' },
    fields_truncated: { type: 'boolean' },
  },
} as const

/** One SQL table with its entities and columns. */
const MAPPING_TABLE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    database: { type: 'string' },
    table: { type: 'string', required: true },
    entities: { type: 'array', required: true, items: MAPPING_ENTITY },
    entities_total: { type: 'integer' },
    entities_truncated: { type: 'boolean' },
    columns: { type: 'array', required: true, items: MAPPING_COLUMN },
    columns_total: { type: 'integer' },
    columns_truncated: { type: 'boolean' },
  },
} as const

/** A mapping consistency issue. */
const MAPPING_ISSUE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    database: { type: 'string' },
    dialect: { type: 'string', enum: ['mysql', 'postgres', 'generic'] },
    table: { type: 'string' },
    column: { type: 'string' },
    path: { type: 'string' },
    line: { type: 'integer' },
    symbol: { type: 'string' },
    detail: { type: 'string', required: true },
    ...ROOT_STAMP,
  },
} as const

/** A data-layer extraction gap. */
const MAPPING_GAP = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    database: { type: 'string' },
    dialect: { type: 'string', enum: ['mysql', 'postgres', 'generic'] },
    path: { type: 'string' },
    line: { type: 'integer' },
    symbol: { type: 'string' },
    detail: { type: 'string', required: true },
    ...ROOT_STAMP,
  },
} as const

/** Where one Spring configuration YAML source entered discovery. */
const CONFIG_ORIGIN = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: ['start', 'import', 'location', 'additional-location'] },
    declared_by: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', required: true },
        line: { type: 'integer', required: true },
        column: { type: 'integer', required: true },
      },
    },
  },
} as const

/** One YAML source read or attempted by configuration discovery. */
const CONFIG_SOURCE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    origins: { type: 'array', required: true, items: CONFIG_ORIGIN },
    status: { type: 'string', required: true, enum: ['indexed', 'partial', 'failed'] },
    ...ROOT_STAMP,
  },
} as const

/** One key definition position. Configuration values are never stored. */
const CONFIG_DEFINITION = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    column: { type: 'integer', required: true },
    document: { type: 'integer', required: true },
    file_profile: { type: 'string' },
    on_profile: { type: 'array', items: { type: 'string' } },
    ...ROOT_STAMP,
  },
} as const

/** One resolved Java annotation binding site for a configuration key. */
const CONFIG_BINDING = {
  type: 'object',
  additionalProperties: false,
  properties: {
    source: { ...SYMBOL, required: true },
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    column: { type: 'integer', required: true },
    binding_kind: { type: 'string', required: true, enum: ['value', 'configuration-properties'] },
    match: { type: 'string', required: true, enum: ['exact', 'prefix'] },
    lookup: { type: 'string', required: true },
    ...ROOT_STAMP,
  },
} as const

/** One configuration key with all definitions and matched Java bindings. */
const CONFIG_KEY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    key: { type: 'string', required: true },
    node: { ...SYMBOL, required: true },
    definitions: { type: 'array', required: true, items: CONFIG_DEFINITION },
    bindings: { type: 'array', required: true, items: CONFIG_BINDING },
    ...ROOT_STAMP,
  },
} as const

/** A valid Java binding whose lookup matched no configuration key. */
const CONFIG_UNMATCHED = {
  type: 'object',
  additionalProperties: false,
  properties: {
    source: { ...SYMBOL, required: true },
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    column: { type: 'integer', required: true },
    binding_kind: { type: 'string', required: true, enum: ['value', 'configuration-properties'] },
    lookup: { type: 'string', required: true },
    ...ROOT_STAMP,
  },
} as const

/** One recorded Spring configuration extraction gap. */
const CONFIG_GAP = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: [
      'config_start_file_skipped', 'config_import_unsupported', 'config_import_outside_workspace',
      'config_import_missing', 'config_import_excluded', 'config_limit_exceeded', 'yaml_parse_error',
      'yaml_unsupported_construct', 'config_binding_unsupported', 'config_placeholder_unsupported',
    ] },
    path: { type: 'string' },
    line: { type: 'integer' },
    column: { type: 'integer' },
    detail: { type: 'string', required: true },
    ...ROOT_STAMP,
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

/** Bounded engine diagnostics persisted by a recent run; absent for older graphs. */
const ENGINE_DIAGNOSTICS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    native_files: { type: 'integer', required: true },
    declined_files: { type: 'integer', required: true },
    fallback_files: { type: 'integer', required: true },
    fallback_reasons: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', required: true }, count: { type: 'integer', required: true } } } },
  },
} as const

/** Bounded path/reason sample of skipped or failed files, with the run's real total. */
const STATUS_FILE_ISSUES = {
  type: 'object',
  additionalProperties: false,
  properties: {
    items: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { root_id: { type: 'string', required: true }, path: { type: 'string', required: true }, reason: { type: 'string', required: true }, skipped: { type: 'boolean', required: true } } } },
    total: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
  },
} as const

/** Measured phases and comparable counts for the build that wrote this graph. */
const LAST_BUILD = {
  type: 'object',
  additionalProperties: false,
  properties: {
    finished_at: { type: 'integer', required: true },
    duration_ms: { type: 'integer', required: true },
    stages: { type: 'object', required: true, additionalProperties: false, properties: { walk_ms: { type: 'integer', required: true }, extract_ms: { type: 'integer', required: true }, resolve_ms: { type: 'integer', required: true }, write_ms: { type: 'integer', required: true } } },
    files: { type: 'integer', required: true },
    nodes: { type: 'integer', required: true },
    reused_files: { type: 'integer', required: true },
    native_files: { type: 'integer', required: true },
    declined_files: { type: 'integer', required: true },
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
    ...ROOT_STAMP,
  },
} as const

/** One directory-grouped module with resolved cross-module edge counts, split by edge family. */
const OVERVIEW_MODULE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    module: { type: 'string', required: true },
    files: { type: 'integer', required: true },
    symbols: { type: 'integer', required: true },
    exported: { type: 'integer', required: true },
    out_calls: { type: 'integer', required: true },
    out_imports: { type: 'integer', required: true },
    out_references: { type: 'integer', required: true },
    out_type_of: { type: 'integer', required: true },
    out_other: { type: 'integer', required: true },
    in_calls: { type: 'integer', required: true },
    in_imports: { type: 'integer', required: true },
    in_references: { type: 'integer', required: true },
    in_type_of: { type: 'integer', required: true },
    in_other: { type: 'integer', required: true },
    ...ROOT_STAMP,
  },
} as const

/** One symbol ranked by resolved incoming edges in the overview. */
const OVERVIEW_HUB = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    qualified_name: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    path: { type: 'string', required: true },
    line: { type: 'integer', required: true },
    exported: { type: 'boolean', required: true },
    is_test: { type: 'boolean' },
    incoming: { type: 'integer', required: true },
    incoming_calls: { type: 'integer', required: true },
    outgoing: { type: 'integer', required: true },
    ...ROOT_STAMP,
  },
} as const

/** Test-presence clues from graph metadata; never a coverage measurement. */
const OVERVIEW_TESTS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    files: { type: 'integer', required: true },
    symbols: { type: 'integer', required: true },
    production_targets: { type: 'integer', required: true },
    edges: { type: 'integer', required: true },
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
function member<const O extends CodegraphToolOperation, const P extends Record<string, unknown>>(
  operation: O,
  properties: P,
) {
  return {
    type: 'object',
    additionalProperties: false,
  properties: {
    operation: { type: 'string', required: true, const: operation },
    project_path: { type: 'string', required: true },
    scope: WORKSPACE_SCOPE,
    ...properties,
  },
} as const
}

/** The `oneOf` members of the query tool's value, discriminated by `operation`. */
const RISK = {
  type: 'object',
  additionalProperties: false,
  properties: {
    test_metadata: { type: 'boolean', required: true },
    exported: { type: 'boolean' },
    direct_production: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    transitive_production: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    indexed_tests: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    direct_tests: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    transitive_tests: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    direct_callers_without_indexed_test: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    direct_callers_checked: { type: 'integer', required: true },
    walk_exhausted: { type: 'boolean', required: true },
    unresolved_likely_internal: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
    changed_symbols: { type: 'integer' },
    changed_exported: { type: 'integer' },
    changed_production_symbols: { oneOf: [{ type: 'null' }, { type: 'integer' }] },
    symbols_without_indexed_test: { oneOf: [{ type: 'null' }, { type: 'integer' }] },
  },
} as const

/** Applied numeric bounds echoed only when runtime clamping changed the requested value. */
const APPLIED = {
  limit_applied: { type: 'integer' },
  depth_applied: { type: 'integer' },
} as const

/** Optional output metadata shared by query members: clamped bounds and budget trimming. */
const BUDGET = {
  ...APPLIED,
  truncated_by: { type: 'string', const: 'budget' },
  budget_reason: { type: 'string', enum: ['render', 'json', 'both'] },
  budget_omitted: { type: 'array', items: { type: 'string' } },
  budget_exceeded: { type: 'boolean' },
} as const

/** The `oneOf` members of the query tool's value, discriminated by `operation`. */
const QUERY_OUTPUT_MEMBERS = [
    member('search', {
      symbols: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      ...BUDGET,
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
      code_truncated: { type: 'boolean' },
      code_omitted: { type: 'string', enum: ['output_budget'] },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('callers', {
      symbol: MAYBE_SYMBOL,
      relations: { type: 'array', required: true, items: RELATION },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('callees', {
      symbol: MAYBE_SYMBOL,
      relations: { type: 'array', required: true, items: RELATION },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('impact', {
      symbol: MAYBE_SYMBOL,
      affected: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      production_count: { type: 'integer', required: true },
      test_count: { type: 'integer', required: true },
      risk: RISK,
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('changed', {
      source: { type: 'string', required: true },
      files: { type: 'array', required: true, items: CHANGED_FILE },
      git_roots: { type: 'array', items: GIT_ROOT },
      affected: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      production_count: { type: 'integer', required: true },
      test_count: { type: 'integer', required: true },
      files_total: { type: 'integer' },
      files_truncated: { type: 'boolean' },
      risk: RISK,
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('tests', {
      symbol: MAYBE_SYMBOL,
      tests: { type: 'array', required: true, items: AFFECTED },
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      risk: RISK,
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('explain', {
      symbol: MAYBE_SYMBOL,
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      candidates_total: { type: 'integer', required: true },
      candidates_truncated: { type: 'boolean', required: true },
      test_metadata: { type: 'boolean', required: true },
      callers: { type: 'array', required: true, items: RELATION },
      callers_total: { type: 'integer', required: true },
      callers_truncated: { type: 'boolean', required: true },
      test_callers: { required: true, oneOf: [{ type: 'null' }, { type: 'array', items: RELATION }] },
      test_callers_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      test_callers_truncated: { required: true, oneOf: [{ type: 'null' }, { type: 'boolean' }] },
      callees: { type: 'array', required: true, items: RELATION },
      callees_total: { type: 'integer', required: true },
      callees_truncated: { type: 'boolean', required: true },
      test_callees: { required: true, oneOf: [{ type: 'null' }, { type: 'array', items: RELATION }] },
      test_callees_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      test_callees_truncated: { required: true, oneOf: [{ type: 'null' }, { type: 'boolean' }] },
      tests: { required: true, oneOf: [{ type: 'null' }, { type: 'array', items: AFFECTED }] },
      tests_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      tests_truncated: { required: true, oneOf: [{ type: 'null' }, { type: 'boolean' }] },
      risk: RISK,
      ...APPLIED,
      brief: { type: 'boolean' },
      brief_budget_exceeded: { type: 'boolean' },
      brief_trimmed: { type: 'array', items: { type: 'string', enum: ['candidates', 'callers', 'test_callers', 'callees', 'test_callees', 'tests'] } },
      freshness: FRESHNESS,
    }),
    member('trace', {
      from: MAYBE_SYMBOL,
      to: MAYBE_SYMBOL,
      paths: { type: 'array', required: true, items: { type: 'array', items: HOP } },
      paths_total: { type: 'integer' },
      paths_truncated: { type: 'boolean' },
      ambiguous: { type: 'boolean', required: true },
      from_candidates: { type: 'array', required: true, items: SYMBOL },
      to_candidates: { type: 'array', required: true, items: SYMBOL },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('files', {
      files: { type: 'array', required: true, items: FILE },
      issues: { type: 'array', items: FILE_ISSUE },
      issue_total: { type: 'integer' },
      issues_truncated: { type: 'boolean' },
      ...COUNTS,
      ...BUDGET,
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
      languages_total: { type: 'integer' },
      languages_truncated: { type: 'boolean' },
      stale_file_count: { type: 'integer' },
      stale_file_count_truncated: { type: 'boolean' },
      file_issue_count: { type: 'integer' },
      file_issue_counts: FILE_ISSUE_COUNTS,
      last_failure: INDEX_FAILURE,
      watch: WATCH_STATE,
      engine: ENGINE_USAGE,
      engine_diagnostics: ENGINE_DIAGNOSTICS,
      file_issues: STATUS_FILE_ISSUES,
      last_build: LAST_BUILD,
      ...BUDGET,
    }),
    member('outline', {
      file: { type: 'string', required: true },
      symbols: { type: 'array', required: true, items: SYMBOL },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('symbol_at', {
      file: { type: 'string', required: true },
      line: { type: 'integer', required: true },
      symbol: MAYBE_SYMBOL,
      ambiguous: { type: 'boolean', required: true },
      candidates: { type: 'array', required: true, items: SYMBOL },
      candidates_total: { type: 'integer' },
      candidates_truncated: { type: 'boolean' },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('unresolved', {
      sites: { type: 'array', required: true, items: UNRESOLVED_SITE },
      likely_internal_total: { type: 'integer', required: true },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('explore', {
      files: { type: 'array', required: true, items: EXPLORED_FILE },
      files_total: { type: 'integer', required: true },
      files_truncated: { type: 'boolean', required: true },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('context', {
      task: { type: 'string', required: true },
      entry_points: { type: 'array', required: true, items: SYMBOL },
      entry_points_total: { type: 'integer' },
      entry_points_truncated: { type: 'boolean' },
      related: { type: 'array', required: true, items: RELATION },
      related_total: { type: 'integer' },
      related_truncated: { type: 'boolean' },
      files: { type: 'array', required: true, items: EXPLORED_FILE },
      files_total: { type: 'integer', required: true },
      files_truncated: { type: 'boolean', required: true },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('overview', {
      test_metadata: { type: 'boolean', required: true },
      scope: { ...WORKSPACE_SCOPE, required: true },
      symbol_scope: { ...SYMBOL_SCOPE, required: true },
      root: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root_id: { type: 'string', required: true },
          root_label: { type: 'string', required: true },
        },
      },
      cross_root_edges_excluded: { type: 'integer' },
      graph_files: { type: 'integer', required: true },
      graph_nodes: { type: 'integer', required: true },
      graph_edges: { type: 'integer', required: true },
      files: { type: 'integer', required: true },
      symbols: { type: 'integer', required: true },
      exported: { type: 'integer', required: true },
      modules: { type: 'array', required: true, items: OVERVIEW_MODULE },
      module_total: { type: 'integer', required: true },
      modules_truncated: { type: 'boolean', required: true },
      hubs: { type: 'array', required: true, items: OVERVIEW_HUB },
      hub_total: { type: 'integer', required: true },
      hubs_truncated: { type: 'boolean', required: true },
      limit: { type: 'integer', required: true },
      unresolved_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      unresolved_likely_internal: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      tests: { required: true, oneOf: [{ type: 'null' }, OVERVIEW_TESTS] },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('mapping', {
      symbol: { type: 'string' },
      database: { type: 'string' },
      tables: { type: 'array', required: true, items: MAPPING_TABLE },
      total_tables: { type: 'integer', required: true },
      truncated: { type: 'boolean', required: true },
      tables_total: { type: 'integer' },
      tables_truncated: { type: 'boolean' },
      columns_total: { type: 'integer' },
      columns_truncated: { type: 'boolean' },
      entities_total: { type: 'integer' },
      entities_truncated: { type: 'boolean' },
      issues: { type: 'array', required: true, items: MAPPING_ISSUE },
      issues_total: { type: 'integer' },
      issues_truncated: { type: 'boolean' },
      gaps: { type: 'array', required: true, items: MAPPING_GAP },
      gaps_total: { type: 'integer' },
      gaps_truncated: { type: 'boolean' },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('config', {
      available: { type: 'boolean', required: true },
      reason: { type: 'string', enum: ['config-not-indexed'] },
      coverage: { type: 'string', enum: ['complete', 'partial'] },
      key: { type: 'string' },
      path: { type: 'string' },
      sources: { type: 'array', required: true, items: CONFIG_SOURCE },
      total_sources: { type: 'integer', required: true },
      sources_truncated: { type: 'boolean', required: true },
      keys: { type: 'array', required: true, items: CONFIG_KEY },
      total_keys: { type: 'integer', required: true },
      truncated: { type: 'boolean', required: true },
      unmatched_references: { type: 'array', required: true, items: CONFIG_UNMATCHED },
      total_unmatched_references: { type: 'integer', required: true },
      unmatched_references_truncated: { type: 'boolean', required: true },
      gaps: { type: 'array', required: true, items: CONFIG_GAP },
      total_gaps: { type: 'integer', required: true },
      gaps_truncated: { type: 'boolean', required: true },
      ...BUDGET,
      freshness: FRESHNESS,
    }),
    member('review', {
      mode: { type: 'string', required: true, enum: ['hunks', 'changed'] },
      fallback_reason: { type: 'string', enum: ['git_unavailable', 'empty_diff', 'no_hunks'] },
      source: { type: 'string', required: true },
      git_roots: { type: 'array', items: GIT_ROOT },
      files: { type: 'array', required: true, items: REVIEW_FILE },
      hunks: { type: 'array', required: true, items: REVIEW_HUNK },
      hunks_total: { type: 'integer', required: true },
      hunks_truncated: { type: 'boolean', required: true },
      affected: { type: 'array', required: true, items: AFFECTED },
      tests: { required: true, oneOf: [{ type: 'null' }, { type: 'array', items: AFFECTED }] },
      tests_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      tests_truncated: { required: true, oneOf: [{ type: 'null' }, { type: 'boolean' }] },
      skipped: { type: 'array', required: true, items: REVIEW_SKIP },
      skipped_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      skipped_truncated: { type: 'boolean', required: true },
      untracked: { type: 'array', required: true, items: { type: 'string' } },
      untracked_total: { required: true, oneOf: [{ type: 'null' }, { type: 'integer' }] },
      untracked_truncated: { type: 'boolean', required: true },
      symbols_total: { type: 'integer', required: true },
      symbols_truncated: { type: 'boolean', required: true },
      production_count: { type: 'integer', required: true },
      test_count: { type: 'integer', required: true },
      risk: RISK,
      brief: { type: 'boolean' },
      brief_budget_exceeded: { type: 'boolean' },
      affected_total: { type: 'integer' },
      brief_trimmed: { type: 'array', items: { type: 'string', enum: ['symbols', 'spans', 'hunks', 'hunk_source', 'affected', 'tests', 'skipped', 'untracked'] } },
      ...COUNTS,
      ...BUDGET,
      freshness: FRESHNESS,
    }),
] as const

/**
 * The dedicated index tool's value: a background job that has started, or the finished run's report.
 * A background run answers before it has anything to report, so `index` is two members rather than
 * one object with optional counts. The started member carries only what the call honestly knows —
 * a job id — and the report member keeps every count required, so a renderer never has to invent a
 * zero for a report that has not been written yet: "0 files indexed" and "not indexed yet" are
 * different answers and must stay distinguishable.
 */
const INDEX_OUTPUT_MEMBERS = [
    member('index', {
      status: { type: 'string', required: true, const: 'started' },
      job_id: { type: 'string', required: true },
      scope: WORKSPACE_SCOPE,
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
      scope: WORKSPACE_SCOPE,
    }),
] as const

/** The canonical value every query `codegraph` call returns, discriminated by `operation`. */
export const CODEGRAPH_QUERY_OUTPUT_SCHEMA = { oneOf: QUERY_OUTPUT_MEMBERS } as const

/** The canonical value `codegraph_index` returns: a started job, or the finished run's report. */
export const CODEGRAPH_INDEX_OUTPUT_SCHEMA = { oneOf: INDEX_OUTPUT_MEMBERS } as const

/**
 * The full tool-family value union. Kept as a public export for callers and renderers that handle both
 * tools; each registered tool carries only its own half so the model is not shown the other's types.
 */
export const CODEGRAPH_OUTPUT_SCHEMA = { oneOf: [...QUERY_OUTPUT_MEMBERS, ...INDEX_OUTPUT_MEMBERS] } as const

/** The parameters the model fills in. Which ones apply depends on `operation`. */
export const CODEGRAPH_PARAMETERS = {
  operation: {
    type: 'string',
    required: true,
    enum: [...QUERY_OPERATIONS],
    description: 'Operation to run; use codegraph_index to build or refresh the index.',
  },
  symbol: {
    type: 'string',
    description: 'Symbol, table/column or entity name for node/callers/callees/impact/tests/explain/mapping.',
  },
  key: {
    type: 'string',
    description: 'Exact configuration key prefix filter for config (matches whole segment or index boundaries).',
  },
  database: {
    type: 'string',
    description: 'Logical database group filter for mapping; omitted reports every group.',
  },
  query: {
    type: 'string',
    description: 'Search text for search/explore (names, signatures, docs).',
  },
  task: {
    type: 'string',
    description: 'Task, bug or feature for context.',
  },
  from: { type: 'string', description: 'Trace start symbol (trace).' },
  to: { type: 'string', description: 'Trace target symbol (trace).' },
  path: {
    type: 'string',
    description: 'Project-relative file/dir; narrows ambiguous lookups (including explain) and filters search/explore/files/unresolved/changed/review; config filters configuration facts by file or directory.',
  },
  from_path: { type: 'string', description: 'Project-relative trace origin path.' },
  to_path: { type: 'string', description: 'Project-relative trace destination path.' },
  file: { type: 'string', description: 'Project-relative file (outline, symbol_at).' },
  line: { type: 'integer', default: 1, description: 'One-based line (symbol_at); integer >= 1; required for symbol_at.' },
  column: { type: 'integer', default: 0, description: 'Zero-based column; disambiguates a tie (symbol_at); integer >= 0.' },
  pattern: { type: 'string', description: 'Path glob filter (files), e.g. src/pages/*.tsx.' },
  kind: { type: 'string', description: 'Declaration kind filter (search/explore).' },
  language: { type: 'string', description: 'Language filter (search/explore).' },
  limit: { type: 'integer', default: 20, description: 'Max results to return; integer in [1, maxLimit] (default defaultLimit=20, maxLimit=200; both configurable). Values outside the range are clamped and the effective value is echoed as limit_applied. For context it also caps each related callers/callees query and the merged related list; overview caps modules and hubs independently; mapping caps table groups; review caps callers and tests independently; explain uses DEFAULT_EXPLAIN_LIMIT=5 per list (still capped by maxLimit); config caps each of its four top-level lists independently and must be a positive integer within the range.' },
  depth: { type: 'integer', default: 2, description: 'Traversal hops (impact/changed/review/tests/trace/explain); integer in [1, maxDepth] (default defaultDepth=2, maxDepth=6; both configurable). Values outside the range are clamped and the effective value is echoed as depth_applied.' },
  include_code: { type: 'boolean', description: 'Include source for node (explore/context read source by default).' },
  include_docstrings: {
    type: 'boolean',
    description: 'Docstrings: on by default for node/outline/symbol_at and the explain subject, off elsewhere; true/false overrides.',
  },
  include_symbols: {
    oneOf: [{ type: 'boolean' }, { type: 'string', const: 'full' }],
    description: 'changed/review file symbols: default caps each file at 10; "full" expands all; false omits the lists.',
  },
  full: {
    type: 'boolean',
    description: 'Keep full pre-brief detail for budgeted queries, but still within a finite hard cap of 4x the configured output budget (and limit, include_symbols, path and source caps). Over that cap the same budget trimming applies and reports budget_exceeded. For review, true returns the pre-brief detail within that cap; for explain there is no full switch.',
  },
  max_source_files: {
    type: 'integer', default: 3,
    description: 'explore/context source files to read; integer in [1, maxSourceFiles] (default min(3, maxSourceFiles), configurable maxSourceFiles default 5). Clamped to that range; one answer also caps the total source.',
  },
  max_source_chars: {
    type: 'integer', default: 4000,
    description: 'explore/context source characters per file; integer in [1, maxSourceChars] (default min(4000, maxSourceChars), configurable maxSourceChars default 8000). Clamped to that range; one answer also has a total source cap.',
  },
  include_tests: { type: 'boolean', description: 'Include tests: source for test files in explore/context, or test code in overview module/hub figures (off by default).' },
  include_generated: { type: 'boolean', description: 'Include source for generated/vendored paths in explore/context (off by default).' },
  project_path: {
    type: 'string',
    description: 'Absolute path selecting an independent explicit single-root graph target. It does not change or replace the session target and can coexist with a multi-root session workspace, which is why explicit project_path plus root are rejected: root selects within a target. No prebuilt index is needed to select the target; query operations report an unindexed/empty state until codegraph_index builds it. Defaults to the session workspace.',
  },
  root: {
    type: 'string',
    description: 'Workspace root selector (root id or display label) within a multi-root session graph; cannot be combined with project_path. Successful results use scope.roots[].rootId, rootLabel fields, and item fields root_id/root_label (snake_case), while root and scope.roots[] use camelCase rootId: this naming mismatch is documented for compatibility, not renamed. For search/files/overview/config it restricts the query to that root; relation operations use it only to qualify relative paths and still traverse all roots. Unknown or ambiguous labels return actionable candidates/root ids in the error.',
  },
} as const

/**
 * The parameters the dedicated `codegraph_index` tool takes: only the project to (re)index. It
 * needs no `operation` — building the index is the only thing this tool does — and none of the
 * query-side fields (`symbol`, `query`, `limit`, …), which an index run has no use for.
 */
export const CODEGRAPH_INDEX_PARAMETERS = {
  project_path: {
    type: 'string',
    description: 'Absolute path of the project to index; defaults to the workspace.',
  },
  root: {
    type: 'string',
    description: 'Workspace root selector (root id or label) validated against a multi-root session graph; indexing always refreshes the whole session graph.',
  },
} as const

/** The canonical value, inferred from {@link CODEGRAPH_OUTPUT_SCHEMA} so the two cannot drift. */
export type CodegraphToolValue = InferValue<typeof CODEGRAPH_OUTPUT_SCHEMA>

/** The canonical value of the query tool, inferred from {@link CODEGRAPH_QUERY_OUTPUT_SCHEMA}. */
export type CodegraphQueryValue = InferValue<typeof CODEGRAPH_QUERY_OUTPUT_SCHEMA>

/** The canonical value of the index tool, inferred from {@link CODEGRAPH_INDEX_OUTPUT_SCHEMA}. */
export type CodegraphIndexValue = InferValue<typeof CODEGRAPH_INDEX_OUTPUT_SCHEMA>

/** The validated arguments, inferred from {@link CODEGRAPH_PARAMETERS}. */
export type CodegraphToolArgs = InferArgs<typeof CODEGRAPH_PARAMETERS>

/** The validated arguments, inferred from {@link CODEGRAPH_INDEX_PARAMETERS}. */
export type CodegraphIndexToolArgs = InferArgs<typeof CODEGRAPH_INDEX_PARAMETERS>

/** The canonical value for one operation. */
export type CodegraphValueFor<O extends CodegraphToolOperation> =
  Extract<CodegraphToolValue, { operation: O }>
