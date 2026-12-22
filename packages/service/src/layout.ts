/**
 * One resolver for where a workspace's graph and its sidecars live.
 *
 * The plugin was previously published as codegraph and wrote `.codegraph/codegraph.db`.
 * A workspace that still has that directory keeps using the complete legacy layout, without
 * migration or dual writes. Any other workspace uses `.structgraph/structgraph.db`. The choice
 * is made per project root and shared by the store, indexer, prompt reader and panel so they
 * can never disagree about which graph they are describing.
 * @module @jktantan/dsh-plugin-structgraph-service/layout
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'

/** Directory used by indexes built before the rename. Its presence selects the legacy layout. */
export const LEGACY_GRAPH_DIRECTORY = '.codegraph'

/** Directory used for every new index. */
export const GRAPH_DIRECTORY = '.structgraph'

/** Database filename in the legacy layout. */
export const LEGACY_DATABASE_FILENAME = 'codegraph.db'

/** Database filename in the current layout. */
export const DATABASE_FILENAME = 'structgraph.db'

/** Name of the status sidecar, in either layout. */
export const INDEX_STATUS_FILENAME = 'status.json'

/** Name of the last-failure sidecar, in either layout. */
export const INDEX_FAILURE_FILENAME = 'last-error.json'

/** Name of the watcher-state sidecar, in either layout. */
export const INDEX_WATCH_STATE_FILENAME = 'watch-state.json'

/** Relative path of the parse cache, in either layout. */
export const EXTRACTION_CACHE_FILENAME = 'cache/extractions.json'

/** Default relative paths for a workspace with no legacy layout. */
export const DATABASE_RELATIVE_PATH = `${GRAPH_DIRECTORY}/${DATABASE_FILENAME}`
export const INDEX_STATUS_RELATIVE_PATH = `${GRAPH_DIRECTORY}/${INDEX_STATUS_FILENAME}`
export const INDEX_FAILURE_RELATIVE_PATH = `${GRAPH_DIRECTORY}/${INDEX_FAILURE_FILENAME}`
export const INDEX_WATCH_STATE_RELATIVE_PATH = `${GRAPH_DIRECTORY}/${INDEX_WATCH_STATE_FILENAME}`
export const EXTRACTION_CACHE_RELATIVE_PATH = `${GRAPH_DIRECTORY}/${EXTRACTION_CACHE_FILENAME}`

/** Which on-disk layout a workspace uses. */
export type GraphLayout = 'legacy' | 'current'

/** Absolute paths of every file this plugin reads or writes for one workspace. */
export interface GraphPaths {
  readonly layout: GraphLayout
  readonly directoryName: string
  readonly directory: string
  readonly database: string
  readonly status: string
  readonly failure: string
  readonly watchState: string
  readonly cache: string
  readonly databaseRelative: string
  readonly statusRelative: string
  readonly failureRelative: string
  readonly watchStateRelative: string
  readonly cacheRelative: string
}

/** Whether a path is a real directory; any error (including absence) means it is not. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve the graph layout for a project root.
 *
 * A `.codegraph` directory, even one without a database, selects the legacy layout as a
 * whole — never a mix of old and new files. If both directories exist, the legacy one wins.
 * @param projectRoot - absolute (or process-relative) workspace root.
 * @returns absolute paths plus their root-relative forms for diagnostics and reports.
 */
export function graphPaths(projectRoot: string): GraphPaths {
  const legacy = isDirectory(join(projectRoot, LEGACY_GRAPH_DIRECTORY))
  const directoryName = legacy ? LEGACY_GRAPH_DIRECTORY : GRAPH_DIRECTORY
  const databaseName = legacy ? LEGACY_DATABASE_FILENAME : DATABASE_FILENAME
  const directory = join(projectRoot, directoryName)
  const databaseRelative = `${directoryName}/${databaseName}`
  const statusRelative = `${directoryName}/${INDEX_STATUS_FILENAME}`
  const failureRelative = `${directoryName}/${INDEX_FAILURE_FILENAME}`
  const watchStateRelative = `${directoryName}/${INDEX_WATCH_STATE_FILENAME}`
  const cacheRelative = `${directoryName}/${EXTRACTION_CACHE_FILENAME}`
  return {
    layout: legacy ? 'legacy' : 'current',
    directoryName,
    directory,
    database: join(projectRoot, databaseRelative),
    status: join(projectRoot, statusRelative),
    failure: join(projectRoot, failureRelative),
    watchState: join(projectRoot, watchStateRelative),
    cache: join(projectRoot, cacheRelative),
    databaseRelative,
    statusRelative,
    failureRelative,
    watchStateRelative,
    cacheRelative,
  }
}
