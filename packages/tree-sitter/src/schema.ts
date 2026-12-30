/**
 * Unified schema-v5 graph writer facade. Every graph (one or many roots) is written by
 * `writeWorkspaceGraph`; schema-v5 owns DDL, validation, the in-place transaction for an existing
 * compatible graph, and the full temp-file transaction used for first builds and fallbacks. These
 * helpers own locking, rename retry and sidecar JSON writes.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/schema
 */
export { WORKSPACE_SCHEMA_VERSION as SCHEMA_VERSION, writeWorkspaceGraph as writeGraph, isWorkspaceDatabaseV5, WORKSPACE_FORMAT } from './schema-v5.ts'
export type { WorkspaceWriteInput as WriteInput } from './schema-v5.ts'
export { ensureGraphDirectory, removeGraphFiles, renameWithRetry, withGraphLock, writeJsonAtomically } from './graph-io.ts'
