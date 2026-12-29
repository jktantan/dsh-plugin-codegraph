/**
 * Unified schema-v5 graph writer facade. The old schema-v4 writer and its in-place incremental
 * path are gone; every new graph (one or many roots) is built by `writeWorkspaceGraph`. The
 * schema-v5 module owns DDL, validation and the atomic temp-file transaction; these helpers own
 * locking, rename retry and sidecar JSON writes.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/schema
 */
export { WORKSPACE_SCHEMA_VERSION as SCHEMA_VERSION, writeWorkspaceGraph as writeGraph, isWorkspaceDatabaseV5, WORKSPACE_FORMAT } from './schema-v5.ts'
export type { WorkspaceWriteInput as WriteInput } from './schema-v5.ts'
export { ensureGraphDirectory, removeGraphFiles, renameWithRetry, withGraphLock, writeJsonAtomically } from './graph-io.ts'
