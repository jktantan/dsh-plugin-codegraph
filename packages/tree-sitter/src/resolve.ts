/**
 * Workspace-wide, two-pass call resolution over every file's raw extraction.
 *
 * Pass 1 collects every definition into a name index. Pass 2 resolves each bare call site's callee
 * name, in order: (1) the enclosing file imports that name from a relative specifier resolving to a
 * file this run indexed — that file's matching declaration wins; (2) otherwise exactly one definition
 * **in the calling file itself** carries the name — lexical scope settles it before the workspace gets
 * a say, which is what keeps a helper declared in two test files (or a `render` in two components)
 * from being counted as ambiguous; (3) otherwise exactly one definition workspace-wide carries the
 * name — it wins; (4) otherwise the call is recorded in `unresolved` and no `calls` edge is written.
 * An ambiguous edge is worse than a missing one: the model acts on `callers` output, so a confidently
 * wrong caller sends it to edit the wrong file, while a missing caller merely sends it back to text
 * search.
 *
 * Rules 2 and 3 are restricted to bare calls. A member call (`x.map()`) names a property of a
 * receiver whose type this resolver does not track, so neither a same-file declaration nor a
 * workspace-unique declaration is evidence of its target: letting the workspace-unique tier win was
 * what resolved `.get()`/`.set()` calls in unrelated files and languages onto the one test helper
 * that happened to declare that name. Rule 1 still applies when the file explicitly imports the
 * callee's local name; a member call nothing settles is recorded in `unresolved` (as likely
 * external) and gets no `calls` edge.
 *
 * Rule 4's `unresolved` entries are not one uniform signal. Each carries {@link UnresolvedRef.likelyExternal},
 * which is true for a member call (no type information behind its receiver) or a name the file itself
 * imports (a known external origin the specifier just didn't resolve) — both real code that was never a
 * candidate for a workspace edge, as against a bare, undeclared name, which is the actual gap this
 * resolver's conservative rule leaves behind.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/resolve
 */

import { posix } from 'node:path'
import type { FileExtraction, RawCall, RawImport } from './extract.ts'
import type { AbsolutePathAlias, PathAlias } from './tsconfig-paths.ts'
import { isTestDefinition, isTestPath } from './test-detection.ts'
import { SourceFileUniverse, fileKey, physicalPathOf } from './workspace-files.ts'
import type { FileRef, UniverseRoot } from './workspace-files.ts'
import { WorkspacePackageIndex } from './workspace-packages.ts'

/** One file's extraction, positioned in the workspace. */
export interface ExtractedFile {
  /** Project-relative path, forward-slash separated. */
  readonly path: string
  readonly language: string
  readonly size: number
  readonly modifiedAt: number
  /** SHA-256 of the file's content, hex-encoded. */
  readonly contentHash: string
  /** Total line count, for the synthetic file node's span. */
  readonly lineCount: number
  readonly extraction: FileExtraction
  /** True when the source parse tree contained syntax errors. */
  readonly parseError?: boolean
}

/** One resolved graph node — a file or a declaration. */
export interface GraphNode {
  readonly id: string
  readonly kind: string
  readonly name: string
  readonly qualifiedName: string
  readonly filePath: string
  readonly language: string
  readonly startLine: number
  readonly endLine: number
  readonly startColumn: number
  readonly endColumn: number
  readonly isExported: boolean
  readonly isAsync: boolean
  readonly isStatic: boolean
  /** Explicit abstract declaration marker. */
  readonly isAbstract: boolean
  /** Explicit visibility keyword written on the declaration, or `null`. */
  readonly visibility: string | null
  /** Declaration header signature text, or `null` when unavailable. */
  readonly signature: string | null
  /** Cleaned JSDoc text attached to the declaration, or `null`. */
  readonly docstring: string | null
  /** Declared type parameter texts (ECMAScript), empty otherwise. */
  readonly typeParameters: readonly string[]
  /** Decorator names applied to this declaration — see `RawDefinition.decorators`. Empty for a file
   * node and for every declaration this package does not currently extract decorators from. */
  readonly decorators: readonly string[]
  readonly updatedAt: number
  /** Whether this is a test file or a test declaration. */
  readonly isTest: boolean
}

/** One resolved graph edge. */
export interface GraphEdge {
  readonly source: string
  readonly target: string
  readonly kind: string
  readonly line?: number
  readonly col?: number
  readonly provenance: string
  /** Optional structured attributes, e.g. certainty/source on MyBatis data edges. */
  readonly metadata?: Readonly<Record<string, string>>
}

/** One call site whose callee could not be resolved to exactly one declaration. */
export interface UnresolvedRef {
  readonly source: string
  readonly filePath: string
  readonly calleeName: string
  readonly line: number
  readonly col: number
  /**
   * Whether this site's own shape makes a workspace declaration structurally unlikely, rather than
   * merely unresolved: a member access (`x.map()`, `expect(v).toBe()`) has no type information behind
   * its receiver, and a bare name the file itself imports (`import { expect } from 'vitest'`) already
   * has a known, non-workspace origin even though the specifier never resolved to an indexed file.
   * Neither is a gap in the graph — both are real code that was never a candidate for a workspace edge
   * — so a caller sizing "how much did resolution miss" should discount them.
   */
  readonly likelyExternal: boolean
}

/** The resolved workspace graph. */
export interface ResolvedGraph {
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly unresolved: UnresolvedRef[]
}

/** A walked file placed in a multi-root graph namespace. */
export interface WorkspaceResolverFile extends ExtractedFile {
  readonly rootId: string
}

/** Inputs for multi-root edge resolution (SPEC-2 §8). */
export interface WorkspaceResolverOptions {
  readonly roots: readonly UniverseRoot[]
  /** Per-root tsconfig/jsconfig aliases with absolute targets, keyed by rootId. */
  readonly pathAliases?: ReadonlyMap<string, readonly AbsolutePathAlias[]>
  /** Prebuilt package index; when omitted one is scanned from the roots. */
  readonly packages?: WorkspacePackageIndex
  /** Directory names excluded when scanning package manifests. */
  readonly exclude?: readonly string[]
  /** Cancels resolution between files and between reference-resolution steps. */
  readonly signal?: AbortSignal
}

interface ResolverNamespace {
  key(file: ExtractedFile): string
  prefix(file: ExtractedFile): string
  rootId(file: ExtractedFile): string | undefined
  resolveImport(file: ExtractedFile, specifier: string, language: string, indexed: ReadonlySet<string>, pathAliases: readonly PathAlias[], index: ResolverImportIndex): string | undefined
  resolveJavaImport(file: ExtractedFile, specifier: string, index: ResolverImportIndex): string[]
}

/** File extensions tried, in order, when a relative specifier names no extension of its own. */
const RESOLUTION_SUFFIXES: Record<string, readonly string[]> = {
  typescript: ['.ts', '.tsx', '.d.ts', '/index.ts', '/index.tsx'],
  tsx: ['.tsx', '.ts', '/index.tsx', '/index.ts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs', '/index.js', '/index.jsx'],
  jsx: ['.jsx', '.js', '/index.jsx', '/index.js'],
  python: ['.py', '/__init__.py'],
  // Solidity imports are source-file-relative (`import "./A.sol"` / `import {A} from "../A"`), with
  // the conventional `.sol` suffix when the specifier omits one. `ecmascriptRelativeBase` already
  // implements exactly that dot-relative path join.
  solidity: ['.sol'],
  // Bash `source`/`.` only resolves when its static argument is dot-relative. The join is relative
  // to the importing script's directory; the shell's runtime cwd is unknown to the indexer, so bare
  // `source lib.sh` is recorded as an import reference but never becomes an edge. Extensionless
  // `./lib` tries `.sh` then `.bash`.
  bash: ['.sh', '.bash'],
  // A Vue SFC's script blocks are TypeScript/JavaScript: their own relative imports may name another
  // `.vue` component explicitly (`./Badge.vue`, resolved by the exact-path check first) or omit the
  // extension for a `.ts`/`.js` module next to them. The `.vue` suffix also lets an extensionless
  // component import resolve when no script module shares its name; the script suffixes follow the
  // TypeScript/JavaScript convention this package already uses for those languages.
  vue: ['.vue', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.vue', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'],
}

/**
 * Resolve a relative import specifier to a file this run indexed.
 * @param fromPath - the importing file's project-relative path.
 * @param specifier - the raw specifier text, e.g. `./bar` or `.bar`.
 * @param language - the importing file's seam language label.
 * @param indexed - every project-relative path this run indexed.
 * @returns the resolved path, or `undefined` when the specifier is not relative, the language has no
 * relative-import convention this package resolves, or nothing indexed matches.
 */
const PATH_ALIAS_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'vue'])

/**
 * Resolve a non-relative import through compilerOptions.paths aliases (tsconfig/jsconfig).
 * Targets are already workspace-relative POSIX paths; a matched target is tried exactly and then
 * with the importing language's normal suffixes.
 */
function resolveAliasSpecifier(
  specifier: string,
  language: string,
  pathAliases: readonly PathAlias[],
  indexed: ReadonlySet<string>,
): string | undefined {
  if (!PATH_ALIAS_LANGUAGES.has(language)) return undefined
  const suffixes = RESOLUTION_SUFFIXES[language]!
  for (const alias of pathAliases) {
    const star = alias.pattern.indexOf('*')
    let capture: string | undefined
    if (star === -1) {
      if (specifier !== alias.pattern) continue
    } else {
      const prefix = alias.pattern.slice(0, star)
      const suffix = alias.pattern.slice(star + 1)
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue
      capture = specifier.slice(prefix.length, specifier.length - suffix.length)
    }
    for (const target of alias.targets) {
      const base = capture === undefined ? target : target.replace('*', capture)
      if (indexed.has(base)) return base
      for (const suffix of suffixes) {
        const candidate = `${base}${suffix}`
        if (indexed.has(candidate)) return candidate
      }
    }
  }
  return undefined
}

function resolveSpecifier(
  fromPath: string,
  specifier: string,
  language: string,
  indexed: ReadonlySet<string>,
  pathAliases: readonly PathAlias[],
  importIndex: ResolverImportIndex,
): string | undefined {
  // ReScript modules are compile-time paths rooted at a source file, not relative to the importing
  // file. `open Foo.Bar` / `include Helper` names the first module segment and the resolver maps it
  // to a uniquely named `Foo.res`/`Helper.res` in the workspace (see `rescriptTarget`).
  if (language === 'rescript') return rescriptTarget(specifier, importIndex)
  const suffixes = RESOLUTION_SUFFIXES[language]
  if (suffixes === undefined) return undefined
  const fromDir = posix.dirname(fromPath)
  const base = language === 'python' ? pythonRelativeBase(fromDir, specifier) : ecmascriptRelativeBase(fromDir, specifier)
  if (base !== undefined) {
    if (indexed.has(base)) return base
    for (const suffix of suffixes) {
      const candidate = `${base}${suffix}`
      if (indexed.has(candidate)) return candidate
    }
  }
  return resolveAliasSpecifier(specifier, language, pathAliases, indexed)
}

/** The ECMAScript relative-import base path, or `undefined` when `specifier` is not relative. */
function ecmascriptRelativeBase(fromDir: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  return posix.normalize(posix.join(fromDir, specifier))
}

/** The Python relative-import base path, or `undefined` when `specifier` carries no leading dots. */
function pythonRelativeBase(fromDir: string, specifier: string): string | undefined {
  const match = /^(\.+)(.*)$/.exec(specifier)
  if (match === null) return undefined
  const [, dots = '', rest = ''] = match
  let dir = fromDir
  // One dot means "this package" (no directory change); each additional dot climbs one level, matching
  // Python's relative-import level convention.
  for (let level = 1; level < dots.length; level++) dir = posix.dirname(dir)
  return rest === '' ? dir : posix.normalize(posix.join(dir, rest.replaceAll('.', '/')))
}

/**
 * A map's value for `key`, asserting it is present. Every call site below looks up a key this same
 * function inserted earlier in the same pass, so absence would mean a bug in that bookkeeping, not
 * data this function must tolerate.
 * @param map - the map to read.
 * @param key - the key, guaranteed present by the caller's own construction.
 * @returns the value.
 */
function mustGet<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key)
  /* v8 ignore next 2 -- every call site inserts `key` earlier in this same resolution pass. */
  if (value === undefined) throw new Error(`codegraph-tree-sitter: resolve.ts expected a value for ${String(key)}`)
  return value
}

/** The workspace's global declaration name index: every declaration name to the nodes carrying it. */
function buildNameIndex(nodesByFile: ReadonlyMap<string, GraphNode[]>): Map<string, GraphNode[]> {
  const index = new Map<string, GraphNode[]>()
  for (const nodes of nodesByFile.values()) {
    for (const node of nodes) {
      const existing = index.get(node.name)
      if (existing === undefined) index.set(node.name, [node])
      else existing.push(node)
    }
  }
  return index
}

/**
 * Group one file's own nodes by declaration name, for the same-file tier of call resolution.
 * @param nodes - the nodes declared in one file.
 * @returns every name that file declares, mapped to the nodes carrying it.
 */
function indexByName(nodes: readonly GraphNode[]): Map<string, GraphNode[]> {
  const index = new Map<string, GraphNode[]>()
  for (const node of nodes) {
    const existing = index.get(node.name)
    if (existing === undefined) index.set(node.name, [node])
    else existing.push(node)
  }
  return index
}

/**
 * A name index restricted to `class`/`interface` nodes, for `extends`/`implements` resolution.
 * `extractHeritage` only ever names a base class or interface, never a function or variable — indexing
 * only those kinds keeps a same-named function or module-level `const` (`packages/tree-sitter/src/
 * languages.ts` extracts those now too) from ever winning a heritage reference by coincidence, tighter
 * than `buildNameIndex`'s workspace-wide, any-kind index that call resolution already accepts.
 */
function buildTypeNameIndex(nodesByFile: ReadonlyMap<string, GraphNode[]>): Map<string, GraphNode[]> {
  const index = new Map<string, GraphNode[]>()
  for (const nodes of nodesByFile.values()) {
    for (const node of nodes) {
      if (node.kind !== 'class' && node.kind !== 'interface') continue
      const existing = index.get(node.name)
      if (existing === undefined) index.set(node.name, [node])
      else existing.push(node)
    }
  }
  return index
}

/** Node kinds a `type_of`/`references` edge may land on. */
const TYPE_REFERENCE_KINDS: ReadonlySet<string> = new Set(['class', 'interface', 'type_alias', 'enum'])
/** Kinds that own a member namespace (methods/fields/constructors) for receiver-aware calls. */
const TYPE_CONTAINER_KINDS: ReadonlySet<string> = new Set(['class', 'interface', 'enum', 'struct', 'trait'])
/** Node kinds a `new` expression may instantiate. */
const INSTANTIATION_KINDS: ReadonlySet<string> = new Set(['class'])

/** A workspace name index restricted to `kinds`, for type/instantiation edges that must not hit values. */
function buildKindNameIndex(
  nodesByFile: ReadonlyMap<string, GraphNode[]>,
  kinds: ReadonlySet<string>,
): Map<string, GraphNode[]> {
  const index = new Map<string, GraphNode[]>()
  for (const nodes of nodesByFile.values()) {
    for (const node of nodes) {
      if (!kinds.has(node.kind)) continue
      const existing = index.get(node.name)
      if (existing === undefined) index.set(node.name, [node])
      else existing.push(node)
    }
  }
  return index
}

/**
 * One reusable source index for Java and ReScript imports, built once per resolution pass. Java
 * lookups use precomputed slash-bounded path suffixes and contiguous package paths; repeated
 * imports never rescan every indexed file.
 */
interface ResolverRescriptModule {
  readonly key: string
  readonly rootId: string | undefined
  readonly relPath: string
  readonly directory: string
  readonly implementation: boolean
}

interface JavaImportTargetEntry {
  readonly key: string
  readonly relPath: string
  readonly rootId: string | undefined
}

/** Search structure over one set of Java files (the whole workspace, or one root's files). */
class JavaImportIndex {
  private readonly byFileSuffix = new Map<string, JavaImportTargetEntry[]>()
  private readonly byPackagePath = new Map<string, JavaImportTargetEntry[]>()

  constructor(entries: readonly JavaImportTargetEntry[]) {
    for (const entry of entries) {
      if (!entry.relPath.endsWith('.java')) continue
      const suffixes = new Set<string>()
      suffixes.add(entry.relPath)
      for (let slash = entry.relPath.indexOf('/'); slash >= 0; slash = entry.relPath.indexOf('/', slash + 1)) {
        suffixes.add(entry.relPath.slice(slash + 1))
      }
      for (const suffix of suffixes) this.add(this.byFileSuffix, suffix, entry)

      const directory = posix.dirname(entry.relPath)
      if (directory !== '.' && directory !== '') {
        const segments = directory.split('/')
        const packagePaths = new Set<string>()
        for (let start = 0; start < segments.length; start += 1) {
          let joined = ''
          for (let end = start; end < segments.length; end += 1) {
            joined = joined === '' ? segments[end]! : `${joined}/${segments[end]!}`
            packagePaths.add(joined)
          }
        }
        for (const packagePath of packagePaths) this.add(this.byPackagePath, packagePath, entry)
      }
    }
  }

  private add(bucket: Map<string, JavaImportTargetEntry[]>, lookup: string, entry: JavaImportTargetEntry): void {
    let entries = bucket.get(lookup)
    if (entries === undefined) {
      entries = []
      bucket.set(lookup, entries)
    }
    entries.push(entry)
  }

  /**
   * Same policy as the former linear scan: longest dotted prefix naming one Java file wins; when no
   * prefix is unique, every Java file whose directory path contains the full import path is returned.
   */
  targets(specifier: string): readonly JavaImportTargetEntry[] {
    const parts = specifier.split('.')
    for (let keep = parts.length; keep >= 1; keep -= 1) {
      const candidate = `${parts.slice(0, keep).join('/')}.java`
      const matches = this.byFileSuffix.get(candidate)
      if (matches !== undefined && matches.length === 1) return matches
    }
    return this.byPackagePath.get(parts.join('/')) ?? []
  }
}

interface ResolverImportIndex {
  readonly javaAll: JavaImportIndex
  readonly javaByRoot: ReadonlyMap<string, JavaImportIndex>
  readonly rescriptModules: ReadonlyMap<string, readonly ResolverRescriptModule[]>
}

/** Build the Java language/package and ReScript module indexes once at `resolveCore` entry. */
function buildResolverImportIndex(files: readonly ExtractedFile[], ns: ResolverNamespace, signal?: AbortSignal): ResolverImportIndex {
  const javaEntries: JavaImportTargetEntry[] = []
  const javaByRootEntries = new Map<string, JavaImportTargetEntry[]>()
  const rescriptModules = new Map<string, ResolverRescriptModule[]>()
  const seen = new Set<string>()
  for (const file of files) {
    signal?.throwIfAborted()
    const key = ns.key(file)
    if (seen.has(key)) continue
    seen.add(key)
    const rootId = ns.rootId(file)
    const entry: JavaImportTargetEntry = { key, relPath: file.path, rootId }
    javaEntries.push(entry)
    if (rootId !== undefined) {
      let rootEntries = javaByRootEntries.get(rootId)
      if (rootEntries === undefined) {
        rootEntries = []
        javaByRootEntries.set(rootId, rootEntries)
      }
      rootEntries.push(entry)
    }
    const base = posix.basename(file.path)
    const implementation = base.endsWith('.res')
    const moduleName = implementation ? base.slice(0, -4) : base.endsWith('.resi') ? base.slice(0, -5) : undefined
    if (moduleName === undefined) continue
    const directory = rootId === undefined
      ? posix.dirname(file.path)
      : `${rootId}\u0000${posix.dirname(file.path)}`
    let modules = rescriptModules.get(moduleName)
    if (modules === undefined) {
      modules = []
      rescriptModules.set(moduleName, modules)
    }
    modules.push({ key, rootId, relPath: file.path, directory, implementation })
  }
  const javaByRoot = new Map<string, JavaImportIndex>()
  for (const [rootId, entries] of javaByRootEntries) javaByRoot.set(rootId, new JavaImportIndex(entries))
  return { javaAll: new JavaImportIndex(javaEntries), javaByRoot, rescriptModules }
}

/** Resolve a ReScript module specifier to the winning prebuilt module entry, if unambiguous. */
function rescriptTargetEntry(specifier: string, index: ResolverImportIndex): ResolverRescriptModule | undefined {
  const moduleName = specifier.split('.')[0] as string
  const candidates = index.rescriptModules.get(moduleName)
  if (candidates === undefined || candidates.length === 0) return undefined
  const directory = candidates[0]!.directory
  if (candidates.some(candidate => candidate.directory !== directory)) return undefined
  return candidates.find(candidate => candidate.implementation) ?? candidates[0]!
}

/** Single-root namespace key for the winning ReScript module. */
function rescriptTarget(specifier: string, index: ResolverImportIndex): string | undefined {
  return rescriptTargetEntry(specifier, index)?.key
}

/** One file's import bindings resolved to a workspace file, keyed by the local name they bind. */
interface FileImportBindings {
  readonly byLocalName: ReadonlyMap<string, { readonly targetFile: string; readonly importedName: string }>
  readonly targetFiles: ReadonlySet<string>
}

/** Resolve one file's raw imports against the indexed workspace. */
function resolveImports(
  file: ExtractedFile,
  imports: readonly RawImport[],
  indexed: ReadonlySet<string>,
  pathAliases: readonly PathAlias[],
  ns: ResolverNamespace,
  index: ResolverImportIndex,
): FileImportBindings {
  const byLocalName = new Map<string, { targetFile: string; importedName: string }>()
  const targetFiles = new Set<string>()
  const ownKey = ns.key(file)
  for (const binding of imports) {
    if (file.language === 'java') {
      const targets = ns.resolveJavaImport(file, binding.specifier, index).filter(target => target !== ownKey)
      for (const target of targets) targetFiles.add(target)
      const [only] = targets
      if (binding.localName !== '' && targets.length === 1 && only !== undefined) {
        byLocalName.set(binding.localName, { targetFile: only, importedName: binding.localName })
      }
      continue
    }
    const targetFile = ns.resolveImport(file, binding.specifier, file.language, indexed, pathAliases, index)
    if (targetFile === undefined) continue
    targetFiles.add(targetFile)
    if (binding.importedName !== '*') byLocalName.set(binding.localName, { targetFile, importedName: binding.importedName })
  }
  return { byLocalName, targetFiles }
}

/** Resolve every file's raw extraction into the workspace graph in the given namespace. */
function resolveCore(
  files: readonly ExtractedFile[],
  now: number,
  pathAliases: readonly PathAlias[],
  ns: ResolverNamespace,
  signal?: AbortSignal,
): ResolvedGraph {
  signal?.throwIfAborted()
  const indexed = new Set<string>()
  for (const file of files) {
    signal?.throwIfAborted()
    indexed.add(ns.key(file))
  }
  signal?.throwIfAborted()
  const importIndex = buildResolverImportIndex(files, ns, signal)
  signal?.throwIfAborted()
  const nodesByFile = new Map<string, GraphNode[]>()
  const parameterCounts = new Map<string, number>()
  const fileNodeId = new Map<string, string>()
  const defIdByKey = new Map<string, Map<string, string>>()
  const nodeRootById = new Map<string, string>()
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []

  for (const file of files) {
    signal?.throwIfAborted()
    const fileKeyValue = ns.key(file)
    const prefix = ns.prefix(file)
    const rootId = ns.rootId(file)
    const id = `${prefix}file:${file.path}`
    fileNodeId.set(fileKeyValue, id)
    if (rootId !== undefined) nodeRootById.set(id, rootId)
    const testFile = isTestPath(file.path)
    const fileNode: GraphNode = {
      id,
      kind: 'file',
      name: posix.basename(file.path),
      qualifiedName: file.path,
      filePath: file.path,
      language: file.language,
      startLine: 1,
      endLine: Math.max(1, file.lineCount),
      startColumn: 0,
      endColumn: 0,
      isExported: false,
      isAsync: false,
      isStatic: false,
      isAbstract: false,
      visibility: null,
      signature: null,
      docstring: null,
      typeParameters: [],
      decorators: [],
      updatedAt: now,
      isTest: testFile,
    }
    nodes.push(fileNode)

    // `RawDefinition.key` is `row:column` with no discriminator, and two captured definitions can
    // genuinely share one source position: C/C++'s `struct X { … } y;` captures both the enclosing
    // `declaration`/`field_declaration` (`y`, the whole statement, which starts at the same `struct`
    // keyword) and the nested `struct_specifier` (`X`) there. The second and later definition with the
    // same base id therefore gets a `#N` suffix; the first keeps the bare id, so a file whose keys are
    // all distinct — i.e. essentially every file outside that C/C++ shape — resolves to exactly the
    // same ids (and therefore the same graph) it did before.
    const idCounts = new Map<string, number>()
    // `keyToId` stays last-write-wins: duplicate keys can only ever be *nested* (a source position
    // identifies exactly one node, so two definitions sharing one must be ancestor and descendant),
    // and the definitions are in DFS pre-order, so the last write is the innermost declaration — which
    // is what a call or heritage reference inside it must attribute to.
    const keyToId = new Map<string, string>()
    // Parent resolution deliberately does NOT go through `keyToId`: with a shared key, the map's last
    // write would make the inner definition its own `contains` parent (a self-loop on a node with
    // itself as target). The open definitions form a stack instead, so the outer and inner
    // definitions of one position are two distinct nodes and the nesting is what it is in the source.
    const openStack: { readonly key: string; readonly id: string }[] = []
    const fileNodes: GraphNode[] = []
    for (const def of file.extraction.definitions) {
      const qualifiedName = def.container.length === 0
        ? `${file.path}::${def.name}`
        : `${file.path}::${[...def.container, def.name].join('.')}`
      const baseId = `${prefix}${file.path}:${def.startLine}:${def.startColumn}`
      const occurrence = (idCounts.get(baseId) ?? 0) + 1
      idCounts.set(baseId, occurrence)
      const nodeId = occurrence === 1 ? baseId : `${baseId}#${occurrence}`
      keyToId.set(def.key, nodeId)
      // A top-level definition's parent is the file node, and it also closes every definition still
      // open at that point. Otherwise pop until the definition named by `parentKey` is on top; an
      // unresolvable `parentKey` (a shape `extract.ts` does not produce, since a parent key is taken
      // from the live container stack) falls back to the file node rather than throwing.
      let parentId = id
      if (def.parentKey === null) {
        openStack.length = 0
      } else {
        while (openStack.length > 0 && openStack[openStack.length - 1]?.key !== def.parentKey) openStack.pop()
        const parent = openStack[openStack.length - 1]
        if (parent === undefined) {
          // The file node is a true ancestor, so the edge stays usable — but a `parentKey` that is not
          // open means extraction and resolution disagree, and silently reshaping that into a
          // plausible-looking edge is how a nesting bug survives unnoticed. Record it with the exact
          // position, which is what a reader needs to find the declaration.
          console.error(
            `codegraph-tree-sitter: ${file.path}:${String(def.startLine)}:${String(def.startColumn)} `
              + `${def.name} names a parentKey (${String(def.parentKey)}) that is not open; `
              + 'falling back to the file node',
          )
        } else {
          parentId = parent.id
        }
      }
      openStack.push({ key: def.key, id: nodeId })
      if (def.parameterCount !== undefined) parameterCounts.set(nodeId, def.parameterCount)
      if (rootId !== undefined) nodeRootById.set(nodeId, rootId)
      fileNodes.push({
        id: nodeId,
        kind: def.kind,
        name: def.name,
        qualifiedName,
        filePath: file.path,
        language: file.language,
        startLine: def.startLine,
        endLine: def.endLine,
        startColumn: def.startColumn,
        endColumn: def.endColumn,
        isExported: def.isExported,
        isAsync: def.isAsync,
        isStatic: def.isStatic,
        isAbstract: def.isAbstract,
        visibility: def.visibility,
        signature: def.signature,
        docstring: def.docstring,
        typeParameters: def.typeParameters,
        decorators: def.decorators,
        updatedAt: now,
        isTest: testFile || isTestDefinition(def.name, def.decorators),
      })
      edges.push({ source: parentId, target: nodeId, kind: 'contains', provenance: 'tree-sitter' })
    }
    nodes.push(...fileNodes)
    nodesByFile.set(fileKeyValue, fileNodes)
    defIdByKey.set(fileKeyValue, keyToId)
    signal?.throwIfAborted()
  }

  signal?.throwIfAborted()
  const nameIndex = buildNameIndex(nodesByFile)
  const typeNameIndex = buildTypeNameIndex(nodesByFile)
  const typeReferenceNameIndex = buildKindNameIndex(nodesByFile, TYPE_REFERENCE_KINDS)
  const classInstantiationNameIndex = buildKindNameIndex(nodesByFile, INSTANTIATION_KINDS)
  const unresolved: UnresolvedRef[] = []
  const nodeById = new Map(nodes.map(node => [node.id, node]))
  signal?.throwIfAborted()

  /** The qualified name of the declaration owning `qualifiedName`, or undefined at top level. */
  function qualifiedOwner(qualifiedName: string): string | undefined {
    const separator = qualifiedName.indexOf('::')
    const rest = qualifiedName.slice(separator + 2)
    const lastDot = rest.lastIndexOf('.')
    return lastDot === -1 ? undefined : `${qualifiedName.slice(0, separator + 2)}${rest.slice(0, lastDot)}`
  }

  /** The type-like declaration that encloses a caller, from its qualified name. */
  function enclosingTypeNode(caller: GraphNode, fileNodes: readonly GraphNode[]): GraphNode | undefined {
    const wanted = qualifiedOwner(caller.qualifiedName)
    if (wanted === undefined) return undefined
    return fileNodes.find(node => TYPE_CONTAINER_KINDS.has(node.kind) && node.qualifiedName === wanted)
  }

  /** Pick the sole candidate, or the sole candidate whose declared arity matches the call. */
  function pickCandidate(candidates: readonly GraphNode[], argumentCount?: number): string | undefined {
    if (candidates.length === 1) return candidates[0]!.id
    if (argumentCount === undefined) return undefined
    const matching = candidates.filter(node => parameterCounts.get(node.id) === argumentCount)
    return matching.length === 1 ? matching[0]!.id : undefined
  }

  /** The unique member named `name` directly inside `typeNode`, disambiguated by arity when overloaded. */
  function memberOfType(typeNode: GraphNode, name: string, argumentCount?: number): string | undefined {
    const ownerRoot = nodeRootById.get(typeNode.id)
    const matches = nodes.filter(node => node.qualifiedName === `${typeNode.qualifiedName}.${name}`
      && (ownerRoot === undefined || nodeRootById.get(node.id) === ownerRoot))
    return pickCandidate(matches, argumentCount)
  }

  /**
   * Resolve a member call only when its receiver is provably a type or `this`/`super`. An
   * untyped variable receiver (`obj.method()`) stays unresolved rather than guessing; overloaded
   * members also stay unresolved because the graph has no argument/type information to pick one.
   */
  function resolveMemberCall(
    call: RawCall,
    callerId: string,
    file: ExtractedFile,
    fileNodes: readonly GraphNode[],
    keyToId: ReadonlyMap<string, string>,
    bindings: FileImportBindings,
    localTypeByName: ReadonlyMap<string, GraphNode[]>,
  ): { readonly target: string | undefined; readonly receiverKnown: boolean } {
    const rootId = ns.rootId(file)
    const receiver = call.receiverName
    if (receiver === undefined) return { target: undefined, receiverKnown: false }
    const caller = fileNodes.find(node => node.id === callerId)
    const enclosing = caller === undefined ? undefined : enclosingTypeNode(caller, fileNodes)
    if (receiver === 'this' || receiver === 'super') {
      if (enclosing === undefined) return { target: undefined, receiverKnown: false }
      if (receiver === 'this') return { target: memberOfType(enclosing, call.calleeName, call.argumentCount), receiverKnown: true }
      const enclosingKey = [...keyToId.entries()].find(([, id]) => id === enclosing.id)?.[0] as string
      const baseRef = file.extraction.heritage.find(ref => ref.sourceKey === enclosingKey && ref.relation === 'extends')
      if (baseRef === undefined) return { target: undefined, receiverKnown: true }
      const baseId = resolveName(baseRef.targetName, bindings, nodesByFile, localTypeByName, typeReferenceNameIndex, TYPE_REFERENCE_KINDS, true, undefined, undefined, rootId, nodeRootById)
      const base = baseId === undefined ? undefined : nodeById.get(baseId)
      return { target: base === undefined ? undefined : memberOfType(base, call.calleeName, call.argumentCount), receiverKnown: true }
    }
    const typeId = resolveName(receiver, bindings, nodesByFile, localTypeByName, typeReferenceNameIndex, TYPE_REFERENCE_KINDS, true, undefined, undefined, rootId, nodeRootById)
    if (typeId === undefined) return { target: undefined, receiverKnown: false }
    const typeNode = nodeById.get(typeId) as GraphNode
    return { target: memberOfType(typeNode, call.calleeName, call.argumentCount), receiverKnown: true }
  }

  for (const file of files) {
    signal?.throwIfAborted()
    const fileKeyValue = ns.key(file)
    const rootId = ns.rootId(file)
    const bindings = resolveImports(file, file.extraction.imports, indexed, pathAliases, ns, importIndex)
    for (const target of bindings.targetFiles) {
      edges.push({ source: mustGet(fileNodeId, fileKeyValue), target: mustGet(fileNodeId, target), kind: 'imports', provenance: 'tree-sitter' })
    }

    const keyToId = mustGet(defIdByKey, fileKeyValue)
    const importedLocalNames = new Set(file.extraction.imports.map(binding => binding.localName))
    const fileNodes = mustGet(nodesByFile, fileKeyValue)
    const localByName = indexByName(fileNodes)
    const localTypeByName = indexByName(fileNodes.filter(node => TYPE_REFERENCE_KINDS.has(node.kind)))
    for (const call of file.extraction.calls) {
      signal?.throwIfAborted()
      const callerId = call.callerKey === null ? mustGet(fileNodeId, fileKeyValue) : mustGet(keyToId, call.callerKey)
      // A member call is resolved only when its receiver is provably `this`, `super`, or a known
      // type (`Foo.bar()`). Otherwise it keeps only the explicit-import tier: its callee names a
      // property of a receiver whose type this resolver cannot track, so the same-file and
      // workspace-unique tiers are skipped (see the module comment). That stops `.get()`/`.set()`
      // in an unrelated file from landing on the one test helper that happens to declare that name.
      const member = call.isMemberCall
        ? resolveMemberCall(call, callerId, file, fileNodes, keyToId, bindings, localTypeByName)
        : { target: undefined, receiverKnown: false }
      const resolved = member.target ?? resolveName(
        call.calleeName,
        bindings,
        nodesByFile,
        call.isMemberCall ? undefined : localByName,
        nameIndex,
        undefined,
        !call.isMemberCall,
        call.argumentCount,
        parameterCounts,
        rootId,
        nodeRootById,
        !(importedLocalNames.has(call.calleeName) && !bindings.byLocalName.has(call.calleeName)),
      )
      if (resolved === undefined) {
        const likelyExternal = member.receiverKnown ? false : call.isMemberCall || importedLocalNames.has(call.calleeName)
        unresolved.push({ source: callerId, filePath: file.path, calleeName: call.calleeName, line: call.line, col: call.column, likelyExternal })
        continue
      }
      edges.push({ source: callerId, target: resolved, kind: 'calls', line: call.line, col: call.column, provenance: 'tree-sitter' })
    }

    // An unresolved `extends`/`implements` reference is dropped silently, not routed through
    // `unresolved` — that array (and the `unresolvedCount`/`unresolvedLikelyInternalCount` split built
    // on it) is a calibrated signal specifically about call-resolution gaps; folding in a different edge
    // kind would change what that count measures.
    for (const ref of file.extraction.heritage) {
      signal?.throwIfAborted()
      const resolved = resolveName(ref.targetName, bindings, nodesByFile, undefined, typeNameIndex, undefined, true, undefined, undefined, rootId, nodeRootById)
      if (resolved === undefined) continue
      const sourceId = mustGet(keyToId, ref.sourceKey)
      edges.push({ source: sourceId, target: resolved, kind: ref.relation, provenance: 'tree-sitter' })
      // A subclass/implementation method that shares a name (and, for overloads, arity) with a
      // base/interface method overrides it. The edge points implementation -> declaration so a
      // reverse impact walk from the interface method reaches every implementation.
      const sourceType = nodeById.get(sourceId) as GraphNode
      const targetType = nodeById.get(resolved) as GraphNode
      const sourceRoot = nodeRootById.get(sourceId)
      const targetRoot = nodeRootById.get(resolved)
      const sourcePrefix = `${sourceType.qualifiedName}.`
      const targetPrefix = `${targetType.qualifiedName}.`
      for (const member of nodes) {
        if ((member.kind !== 'method' && member.kind !== 'function') || !member.qualifiedName.startsWith(sourcePrefix)) continue
        if (sourceRoot !== undefined && nodeRootById.get(member.id) !== sourceRoot) continue
        if (member.qualifiedName.slice(sourcePrefix.length).includes('.')) continue
        const targets = nodes.filter(candidate => (candidate.kind === 'method' || candidate.kind === 'function')
          && candidate.name === member.name
          && candidate.qualifiedName.startsWith(targetPrefix)
          && (targetRoot === undefined || nodeRootById.get(candidate.id) === targetRoot)
          && !candidate.qualifiedName.slice(targetPrefix.length).includes('.'))
        if (targets.length === 0) continue
        const matched = targets.length === 1
          ? targets[0]
          : (() => {
              const sourceParams = parameterCounts.get(member.id)
              if (sourceParams === undefined) return undefined
              const same = targets.filter(candidate => parameterCounts.get(candidate.id) === sourceParams)
              return same.length === 1 ? same[0] : undefined
            })()
        if (matched !== undefined) edges.push({ source: member.id, target: matched.id, kind: 'overrides', provenance: 'tree-sitter' })
      }
    }

    for (const ref of file.extraction.typeReferences ?? []) {
      signal?.throwIfAborted()
      const sourceId = ref.sourceKey === null ? mustGet(fileNodeId, fileKeyValue) : mustGet(keyToId, ref.sourceKey)
      const template = ref.template === true
      const resolved = resolveName(
        ref.targetName,
        bindings,
        nodesByFile,
        template ? localByName : localTypeByName,
        template ? nameIndex : typeReferenceNameIndex,
        template ? undefined : TYPE_REFERENCE_KINDS,
        true,
        undefined,
        undefined,
        rootId,
        nodeRootById,
      )
      if (resolved === undefined || resolved === sourceId) continue
      edges.push({ source: sourceId, target: resolved, kind: ref.relation, line: ref.line, col: ref.column, provenance: 'tree-sitter' })
    }

    const localClassByName = indexByName(fileNodes.filter(node => node.kind === 'class'))
    for (const site of file.extraction.instantiations ?? []) {
      signal?.throwIfAborted()
      const sourceId = site.sourceKey === null ? mustGet(fileNodeId, fileKeyValue) : mustGet(keyToId, site.sourceKey)
      const resolved = resolveName(site.calleeName, bindings, nodesByFile, localClassByName, classInstantiationNameIndex, INSTANTIATION_KINDS, true, undefined, undefined, rootId, nodeRootById)
      if (resolved === undefined || resolved === sourceId) continue
      edges.push({ source: sourceId, target: resolved, kind: 'instantiates', line: site.line, col: site.column, provenance: 'tree-sitter' })
    }
    signal?.throwIfAborted()
  }

  return { nodes, edges, unresolved }
}

const SINGLE_ROOT_NAMESPACE: ResolverNamespace = {
  key: file => file.path,
  prefix: () => '',
  rootId: () => undefined,
  resolveImport: (file, specifier, language, indexed, pathAliases, index) => resolveSpecifier(file.path, specifier, language, indexed, pathAliases, index),
  resolveJavaImport: (_file, specifier, index) => index.javaAll.targets(specifier).map(entry => entry.key),
}

/**
 * Resolve every file's raw extraction into the workspace graph.
 * @param files - every file this run parsed, with its raw extraction.
 * @param now - epoch milliseconds recorded as every node's `updatedAt`.
 * @returns the resolved nodes, edges, and unresolved call sites.
 */
export function resolveWorkspace(
  files: readonly ExtractedFile[],
  now: number,
  options?: { readonly pathAliases?: readonly PathAlias[]; readonly signal?: AbortSignal },
): ResolvedGraph {
  return resolveCore(files, now, options?.pathAliases ?? [], SINGLE_ROOT_NAMESPACE, options?.signal)
}

type WorkspaceAliasResult =
  | { readonly status: 'none' }
  | { readonly status: 'resolved'; readonly file: FileRef }
  | { readonly status: 'blocked' }

/** Try every compilerOptions.paths pattern whose pattern matches the specifier; one unique file wins. */
function resolveWorkspaceAlias(
  specifier: string,
  suffixes: readonly string[],
  aliases: readonly AbsolutePathAlias[],
  universe: SourceFileUniverse,
): WorkspaceAliasResult {
  const found = new Map<string, FileRef>()
  let matched = false
  for (const alias of aliases) {
    const star = alias.pattern.indexOf('*')
    let capture: string | undefined
    if (star === -1) {
      if (specifier !== alias.pattern) continue
    } else {
      const prefix = alias.pattern.slice(0, star)
      const suffix = alias.pattern.slice(star + 1)
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue
      capture = specifier.slice(prefix.length, specifier.length - suffix.length)
    }
    matched = true
    for (const target of alias.targets) {
      const base = capture === undefined ? target : target.replace('*', capture)
      const exact = universe.fromPhysical(base)
      if (exact !== undefined) found.set(fileKey(exact.rootId, exact.relPath), exact)
      for (const suffix of suffixes) {
        const candidate = universe.fromPhysical(`${base}${suffix}`)
        if (candidate !== undefined) found.set(fileKey(candidate.rootId, candidate.relPath), candidate)
      }
    }
  }
  if (found.size === 1) return { status: 'resolved', file: [...found.values()][0]! }
  if (found.size > 1 || matched) return { status: 'blocked' }
  return { status: 'none' }
}

/** Resolve a relative/alias/package specifier to one indexed file across every root. */
function resolveWorkspaceImport(
  importerRef: FileRef,
  specifier: string,
  language: string,
  universe: SourceFileUniverse,
  packages: WorkspacePackageIndex | undefined,
  aliases: readonly AbsolutePathAlias[],
  importIndex: ResolverImportIndex,
): FileRef | undefined {
  if (language === 'rescript') {
    const target = rescriptTargetEntry(specifier, importIndex)
    return target === undefined || target.rootId === undefined ? undefined : universe.fromKey(target.rootId, target.relPath)
  }
  const suffixes = RESOLUTION_SUFFIXES[language]
  if (suffixes === undefined) return undefined
  const fromDir = posix.dirname(importerRef.relPath)
  const base = language === 'python' ? pythonRelativeBase(fromDir, specifier) : ecmascriptRelativeBase(fromDir, specifier)
  if (base !== undefined) {
    const root = universe.roots().find(candidate => candidate.rootId === importerRef.rootId)
    if (root !== undefined) {
      const physicalBase = physicalPathOf(root.path, base)
      const exact = universe.fromPhysical(physicalBase)
      if (exact !== undefined) return exact
      for (const suffix of suffixes) {
        const candidate = universe.fromPhysical(`${physicalBase}${suffix}`)
        if (candidate !== undefined) return candidate
      }
    }
  }
  if (!PATH_ALIAS_LANGUAGES.has(language)) return undefined
  const aliasResult = resolveWorkspaceAlias(specifier, suffixes, aliases, universe)
  if (aliasResult.status === 'resolved') return aliasResult.file
  if (aliasResult.status === 'blocked') return undefined
  if (specifier.startsWith('.') || specifier.startsWith('/') || packages === undefined) return undefined
  const resolved = packages.resolve(specifier, importerRef)
  return resolved.kind === 'resolved' ? resolved.file : undefined
}

/** Java resolves inside the importing file's root first, then accepts only a workspace-wide unique match. */
function workspaceJavaTargets(importer: FileRef, specifier: string, importIndex: ResolverImportIndex): string[] {
  const selfKey = fileKey(importer.rootId, importer.relPath)
  const sameRoot = (importIndex.javaByRoot.get(importer.rootId)?.targets(specifier) ?? [])
    .filter(entry => entry.key !== selfKey)
  if (sameRoot.length > 0) return sameRoot.map(entry => entry.key)
  const global = importIndex.javaAll.targets(specifier).filter(entry => entry.key !== selfKey)
  return global.length === 1 ? [global[0]!.key] : []
}

/**
 * Resolve multi-root extractions into one workspace graph. Node ids carry `<rootId>:` and map keys
 * carry the rootId, while file paths and qualified names stay relative to the owning root.
 * @param files - files with their owning rootId and root-relative path.
 * @param now - epoch milliseconds recorded as every node's `updatedAt`.
 * @param options - root universe and per-root/packages resolution inputs.
 * @returns the resolved nodes, edges, and unresolved call sites.
 */
export function resolveWorkspaceEdges(
  files: readonly WorkspaceResolverFile[],
  now: number,
  options: WorkspaceResolverOptions,
): ResolvedGraph {
  options.signal?.throwIfAborted()
  const universe = SourceFileUniverse.fromIndexed(options.roots, files.map(file => ({ rootId: file.rootId, relPath: file.path })))
  const packages = options.packages ?? WorkspacePackageIndex.scan({
    roots: options.roots,
    universe,
    ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
  })
  options.signal?.throwIfAborted()
  const aliasesByRoot = options.pathAliases ?? new Map<string, readonly AbsolutePathAlias[]>()
  const ns: ResolverNamespace = {
    key: file => fileKey((file as WorkspaceResolverFile).rootId, file.path),
    prefix: file => `${(file as WorkspaceResolverFile).rootId}:`,
    rootId: file => (file as WorkspaceResolverFile).rootId,
    resolveImport: (file, specifier, language, _indexed, _pathAliases, importIndex) => {
      const input = file as WorkspaceResolverFile
      const ref = universe.fromKey(input.rootId, input.path)
      if (ref === undefined) return undefined
      const target = resolveWorkspaceImport(ref, specifier, language, universe, packages, aliasesByRoot.get(input.rootId) ?? [], importIndex)
      return target === undefined ? undefined : fileKey(target.rootId, target.relPath)
    },
    resolveJavaImport: (file, specifier, importIndex) => {
      const input = file as WorkspaceResolverFile
      const ref = universe.fromKey(input.rootId, input.path)
      return ref === undefined ? [] : workspaceJavaTargets(ref, specifier, importIndex)
    },
  }
  return resolveCore(files, now, [], ns, options.signal)
}

/**
 * Resolve a name to exactly one declaration, or `undefined` per rule 4 — shared by call resolution
/**
 * Resolve a name to exactly one declaration, or `undefined` per rule 4 — shared by call resolution
 * (against the workspace-wide, any-kind `nameIndex`) and `extends`/`implements` resolution
 * (against the `class`/`interface`-only {@link buildTypeNameIndex}); the rule itself (an imported
 * binding wins if unambiguous in its target file, else a same-file declaration when the caller passes
 * one, else a workspace-wide-unique name wins) does not depend on which candidate pool the caller
 * passes in.
 * @param calleeName - the name at the call or heritage site.
 * @param bindings - the calling file's resolved import bindings.
 * @param nodesByFile - every file's declarations, for the import target lookup.
 * @param localByName - the calling file's own declarations, or `undefined` to skip the same-file tier
 *   (the caller decides: member calls and heritage references do not get it).
 * @param nameIndex - the workspace-wide candidate pool this reference resolves against.
 * @param allowWorkspaceWide - whether the workspace-unique tier may settle this reference; member
 *   calls pass `false` because a unique name says nothing about an untyped receiver's member.
 * @returns the winning declaration's node id, or `undefined` when nothing settles it.
 */
function resolveName(
  calleeName: string,
  bindings: FileImportBindings,
  nodesByFile: ReadonlyMap<string, GraphNode[]>,
  localByName: ReadonlyMap<string, GraphNode[]> | undefined,
  nameIndex: ReadonlyMap<string, GraphNode[]>,
  allowedKinds?: ReadonlySet<string>,
  allowWorkspaceWide = true,
  argumentCount?: number,
  parameterCounts?: ReadonlyMap<string, number>,
  callerRootId?: string,
  nodeRootById?: ReadonlyMap<string, string>,
  allowCrossRootUnique = true,
): string | undefined {
  const pick = (candidates: readonly GraphNode[]): string | undefined => {
    if (candidates.length === 1) return candidates[0]!.id
    if (argumentCount === undefined || parameterCounts === undefined) return undefined
    const matching = candidates.filter(node => parameterCounts.get(node.id) === argumentCount)
    return matching.length === 1 ? matching[0]!.id : undefined
  }
  const bound = bindings.byLocalName.get(calleeName)
  if (bound !== undefined) {
    const allTargetNodes = mustGet(nodesByFile, bound.targetFile)
    const targetNodes = allowedKinds === undefined ? allTargetNodes : allTargetNodes.filter(node => allowedKinds.has(node.kind))
    const candidates = bound.importedName === 'default'
      ? targetNodes.filter(node => node.isExported)
      : targetNodes.filter(node => node.name === bound.importedName)
    const picked = pick(candidates)
    if (picked !== undefined) return picked
  }
  // Lexical scope before workspace scope: a name this very file declares is the call's declaration
  // whenever exactly one declaration carries it (or one overload matches the call arity), no matter
  // how many other files reuse the name.
  const local = localByName?.get(calleeName)
  if (local !== undefined) {
    const picked = pick(local)
    if (picked !== undefined) return picked
  }
  if (!allowWorkspaceWide) return undefined
  const workspaceWide = nameIndex.get(calleeName) ?? []
  if (workspaceWide.length === 1) {
    const only = workspaceWide[0]!
    if (!allowCrossRootUnique && callerRootId !== undefined && nodeRootById !== undefined
      && nodeRootById.get(only.id) !== callerRootId) return undefined
    return only.id
  }
  if (callerRootId === undefined || nodeRootById === undefined) return undefined
  const sameRoot = workspaceWide.filter(node => nodeRootById.get(node.id) === callerRootId)
  return sameRoot.length === 0 ? undefined : pick(sameRoot)
}
