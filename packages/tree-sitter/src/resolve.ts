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
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/resolve
 */

import { posix } from 'node:path'
import type { FileExtraction, RawImport } from './extract.ts'
import { isTestDefinition, isTestPath } from './test-detection.ts'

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
function resolveSpecifier(
  fromPath: string,
  specifier: string,
  language: string,
  indexed: ReadonlySet<string>,
): string | undefined {
  // ReScript modules are compile-time paths rooted at a source file, not relative to the importing
  // file. `open Foo.Bar` / `include Helper` names the first module segment and the resolver maps it
  // to a uniquely named `Foo.res`/`Helper.res` in the workspace (see `rescriptModuleTarget`).
  if (language === 'rescript') return rescriptModuleTarget(specifier, indexed)
  const suffixes = RESOLUTION_SUFFIXES[language]
  if (suffixes === undefined) return undefined
  const fromDir = posix.dirname(fromPath)
  const base = language === 'python' ? pythonRelativeBase(fromDir, specifier) : ecmascriptRelativeBase(fromDir, specifier)
  if (base === undefined) return undefined
  if (indexed.has(base)) return base
  for (const suffix of suffixes) {
    const candidate = `${base}${suffix}`
    if (indexed.has(candidate)) return candidate
  }
  return undefined
}

/**
 * Resolve a ReScript module path (`Foo` or `Foo.Bar` from `open`/`include`) to an indexed source
 * file. ReScript resolves modules by their unit name, not relative to the importer, so every indexed
 * basename matching `<first-segment>.res` or `<first-segment>.resi` is a candidate. A unique
 * candidate directory yields the implementation file when both variants exist, otherwise the
 * interface; zero candidates (external package, or a module not in this workspace) and candidates
 * in two directories both yield `undefined` — a missing edge is preferable to guessing a path.
 * This models top-level compilation units only; nested modules, `module type` references, path
 * aliases and compiler build configuration are not inspected.
 */
function rescriptModuleTarget(specifier: string, indexed: ReadonlySet<string>): string | undefined {
  const moduleName = specifier.split('.')[0] as string
  const candidates = [...indexed].filter((path) => {
    const base = posix.basename(path)
    return base === `${moduleName}.res` || base === `${moduleName}.resi`
  })
  if (candidates.length === 0) return undefined
  const directories = new Set(candidates.map(path => posix.dirname(path)))
  if (directories.size !== 1) return undefined
  return candidates.find(path => path.endsWith('.res')) ?? candidates[0]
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
  if (value === undefined) throw new Error(`structgraph-tree-sitter: resolve.ts expected a value for ${String(key)}`)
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

/** One file's import bindings resolved to a workspace file, keyed by the local name they bind. */
interface FileImportBindings {
  readonly byLocalName: ReadonlyMap<string, { readonly targetFile: string; readonly importedName: string }>
  readonly targetFiles: ReadonlySet<string>
}

/** Resolve one file's raw imports against the indexed workspace. */
function resolveImports(
  path: string,
  language: string,
  imports: readonly RawImport[],
  indexed: ReadonlySet<string>,
): FileImportBindings {
  const byLocalName = new Map<string, { targetFile: string; importedName: string }>()
  const targetFiles = new Set<string>()
  for (const binding of imports) {
    const targetFile = resolveSpecifier(path, binding.specifier, language, indexed)
    if (targetFile === undefined) continue
    targetFiles.add(targetFile)
    if (binding.importedName !== '*') byLocalName.set(binding.localName, { targetFile, importedName: binding.importedName })
  }
  return { byLocalName, targetFiles }
}

/**
 * Resolve every file's raw extraction into the workspace graph.
 * @param files - every file this run parsed, with its raw extraction.
 * @param now - epoch milliseconds recorded as every node's `updatedAt`.
 * @returns the resolved nodes, edges, and unresolved call sites.
 */
export function resolveWorkspace(files: readonly ExtractedFile[], now: number): ResolvedGraph {
  const indexed = new Set(files.map(file => file.path))
  const nodesByFile = new Map<string, GraphNode[]>()
  const fileNodeId = new Map<string, string>()
  const defIdByKey = new Map<string, Map<string, string>>()
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []

  for (const file of files) {
    const id = `file:${file.path}`
    fileNodeId.set(file.path, id)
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
      const baseId = `${file.path}:${def.startLine}:${def.startColumn}`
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
            `structgraph-tree-sitter: ${file.path}:${String(def.startLine)}:${String(def.startColumn)} `
              + `${def.name} names a parentKey (${String(def.parentKey)}) that is not open; `
              + 'falling back to the file node',
          )
        } else {
          parentId = parent.id
        }
      }
      openStack.push({ key: def.key, id: nodeId })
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
    nodesByFile.set(file.path, fileNodes)
    defIdByKey.set(file.path, keyToId)
  }

  const nameIndex = buildNameIndex(nodesByFile)
  const typeNameIndex = buildTypeNameIndex(nodesByFile)
  const typeReferenceNameIndex = buildKindNameIndex(nodesByFile, TYPE_REFERENCE_KINDS)
  const classInstantiationNameIndex = buildKindNameIndex(nodesByFile, INSTANTIATION_KINDS)
  const unresolved: UnresolvedRef[] = []

  for (const file of files) {
    const bindings = resolveImports(file.path, file.language, file.extraction.imports, indexed)
    for (const target of bindings.targetFiles) {
      edges.push({ source: mustGet(fileNodeId, file.path), target: mustGet(fileNodeId, target), kind: 'imports', provenance: 'tree-sitter' })
    }

    const keyToId = mustGet(defIdByKey, file.path)
    const importedLocalNames = new Set(file.extraction.imports.map(binding => binding.localName))
    const localByName = indexByName(mustGet(nodesByFile, file.path))
    for (const call of file.extraction.calls) {
      const callerId = call.callerKey === null ? mustGet(fileNodeId, file.path) : mustGet(keyToId, call.callerKey)
      // A member call keeps only the explicit-import tier: its callee names a property of a receiver
      // whose type this resolver cannot track, so the same-file and workspace-unique tiers are
      // skipped (see the module comment). That stops `.get()`/`.set()` in an unrelated file from
      // landing on the one test helper that happens to declare that name.
      const resolved = resolveName(
        call.calleeName,
        bindings,
        nodesByFile,
        call.isMemberCall ? undefined : localByName,
        nameIndex,
        undefined,
        !call.isMemberCall,
      )
      if (resolved === undefined) {
        const likelyExternal = call.isMemberCall || importedLocalNames.has(call.calleeName)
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
      const resolved = resolveName(ref.targetName, bindings, nodesByFile, undefined, typeNameIndex)
      if (resolved === undefined) continue
      edges.push({ source: mustGet(keyToId, ref.sourceKey), target: resolved, kind: ref.relation, provenance: 'tree-sitter' })
    }

    const fileNodes = mustGet(nodesByFile, file.path)
    const localTypeByName = indexByName(fileNodes.filter(node => TYPE_REFERENCE_KINDS.has(node.kind)))
    for (const ref of file.extraction.typeReferences ?? []) {
      const sourceId = ref.sourceKey === null ? mustGet(fileNodeId, file.path) : mustGet(keyToId, ref.sourceKey)
      const resolved = resolveName(ref.targetName, bindings, nodesByFile, localTypeByName, typeReferenceNameIndex, TYPE_REFERENCE_KINDS)
      if (resolved === undefined || resolved === sourceId) continue
      edges.push({ source: sourceId, target: resolved, kind: ref.relation, line: ref.line, col: ref.column, provenance: 'tree-sitter' })
    }

    const localClassByName = indexByName(fileNodes.filter(node => node.kind === 'class'))
    for (const site of file.extraction.instantiations ?? []) {
      const sourceId = site.sourceKey === null ? mustGet(fileNodeId, file.path) : mustGet(keyToId, site.sourceKey)
      const resolved = resolveName(site.calleeName, bindings, nodesByFile, localClassByName, classInstantiationNameIndex, INSTANTIATION_KINDS)
      if (resolved === undefined || resolved === sourceId) continue
      edges.push({ source: sourceId, target: resolved, kind: 'instantiates', line: site.line, col: site.column, provenance: 'tree-sitter' })
    }
  }

  return { nodes, edges, unresolved }
}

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
): string | undefined {
  const bound = bindings.byLocalName.get(calleeName)
  if (bound !== undefined) {
    const allTargetNodes = mustGet(nodesByFile, bound.targetFile)
    const targetNodes = allowedKinds === undefined ? allTargetNodes : allTargetNodes.filter(node => allowedKinds.has(node.kind))
    const candidates = bound.importedName === 'default'
      ? targetNodes.filter(node => node.isExported)
      : targetNodes.filter(node => node.name === bound.importedName)
    if (candidates.length === 1) return candidates[0]?.id
  }
  // Lexical scope before workspace scope: a name this very file declares is the call's declaration
  // whenever exactly one declaration carries it, no matter how many other files reuse the name.
  const local = localByName?.get(calleeName)
  if (local !== undefined && local.length === 1) return local[0]?.id
  if (!allowWorkspaceWide) return undefined
  const workspaceWide = nameIndex.get(calleeName) ?? []
  return workspaceWide.length === 1 ? workspaceWide[0]?.id : undefined
}
