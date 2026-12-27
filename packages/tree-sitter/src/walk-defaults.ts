/**
 * Walker defaults shared by the plugin entry and standalone harnesses.
 *
 * Kept in a leaf module with no `node:sqlite` dependency: `index.ts` wires the plugin and
 * imports `schema.ts` (which loads `node:sqlite`), so scripts that only need the walk
 * configuration must not import the plugin entry under Node 22 and trigger its
 * `ExperimentalWarning` on stderr.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/walk-defaults
 */
import { GRAPH_DIRECTORY, LEGACY_GRAPH_DIRECTORY } from '@jktantan/dsh-plugin-codegraph-service'

/**
 * Directory segments never descended into by default. Includes both on-disk layout directories —
 * without them, a watcher would treat its own `writeGraph()` as an in-scope change and rebuild forever.
 *
 * `target` is here for a reason that cost real file descriptors to learn: this plugin is developed
 * in its own repository, and `crates/indexer-rust/target/` holds thousands of cargo artefacts
 * across ~1000 directories. Without the exclusion the walk descends into every one of them, and on
 * macOS each watched file pins a descriptor — a single workspace accumulated 9.7k open handles,
 * which is what makes a host's `spawn()` fail with `EBADF` long before any real limit is reached.
 * `.scratch` and `vendor` cover the same shape of accident for working copies and dependency
 * checkouts.
 */
export const DEFAULT_EXCLUDE = [
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  LEGACY_GRAPH_DIRECTORY,
  GRAPH_DIRECTORY,
  'target',
  '.scratch',
  'vendor',
]

/** Default ceiling on a single file's size before it is skipped. */
export const DEFAULT_MAX_FILE_BYTES = 2_000_000

/** Default ceiling on how many files one run indexes. */
export const DEFAULT_MAX_FILES = 50_000

/** Default number of files parsed concurrently. */
export const DEFAULT_CONCURRENCY = 4
