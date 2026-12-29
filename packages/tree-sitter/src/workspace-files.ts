/**
 * The unified file universe for a multi-root workspace graph (SPEC-2 §8.1).
 * Every indexed source file has exactly one physical identity and one (rootId, relPath) identity.
 * @module @jktantan/dsh-plugin-codegraph-tree-sitter/workspace-files
 */
import { posix, win32 } from 'node:path'
import { normalizeRootPath } from '@jktantan/dsh-plugin-codegraph-service'

/** One indexed file addressed in both its root namespace and its physical identity. */
export interface FileRef {
  readonly rootId: string
  /** Root-relative POSIX path. */
  readonly relPath: string
  /** Canonical absolute physical path (normalizeRootPath form). */
  readonly physicalPath: string
}

/** One listed root with its canonical absolute path. */
export interface UniverseRoot {
  readonly rootId: string
  readonly path: string
}

/** Join a root-relative POSIX path onto a root path and canonicalize the result. */
export function physicalPathOf(rootPath: string, relativePath: string): string {
  const useWin32 = /^[A-Za-z]:[\\/]/.test(rootPath) || rootPath.startsWith('\\\\')
  const impl = useWin32 ? win32 : posix
  return normalizeRootPath(impl.resolve(rootPath, ...relativePath.split('/')))
}

/** Internal namespace separator for maps keyed by root + relative path (cannot occur in either). */
export const FILE_KEY_SEPARATOR = '\u0000'

/** Composite map key for one (rootId, relPath) file. */
export function fileKey(rootId: string, relPath: string): string {
  return `${rootId}${FILE_KEY_SEPARATOR}${relPath}`
}

/** The physical-to-file and file-to-physical mapping of every actually indexed file. */
export class SourceFileUniverse {
  private readonly byPhysical = new Map<string, FileRef>()
  private readonly byKey = new Map<string, FileRef>()
  private readonly rootList: readonly UniverseRoot[]
  private readonly refs: readonly FileRef[]

  private constructor(roots: readonly UniverseRoot[], files: readonly { readonly rootId: string; readonly relPath: string }[]) {
    this.rootList = roots.map(root => ({ rootId: root.rootId, path: normalizeRootPath(root.path) }))
    const rootById = new Map(this.rootList.map(root => [root.rootId, root.path]))
    const refs: FileRef[] = []
    for (const file of files) {
      const rootPath = rootById.get(file.rootId)
      if (rootPath === undefined) continue
      const physicalPath = physicalPathOf(rootPath, file.relPath)
      const ref: FileRef = { rootId: file.rootId, relPath: file.relPath, physicalPath }
      const key = fileKey(file.rootId, file.relPath)
      if (this.byKey.has(key) || this.byPhysical.has(physicalPath)) continue
      this.byKey.set(key, ref)
      this.byPhysical.set(physicalPath, ref)
      refs.push(ref)
    }
    this.refs = refs
  }

  /** Build the universe from listed roots and the files that were actually indexed by the walk. */
  static fromIndexed(
    roots: readonly UniverseRoot[],
    files: readonly { readonly rootId: string; readonly relPath: string }[],
  ): SourceFileUniverse {
    return new SourceFileUniverse(roots, files)
  }

  /** Look up a file by any physical path spelling (resolved/normalized before lookup). */
  fromPhysical(physicalPath: string): FileRef | undefined {
    return this.byPhysical.get(normalizeRootPath(physicalPath))
  }

  /** Look up a file by its (rootId, root-relative path) identity. */
  fromKey(rootId: string, relPath: string): FileRef | undefined {
    return this.byKey.get(fileKey(rootId, relPath))
  }

  /** Every indexed file in walk order. */
  all(): readonly FileRef[] {
    return this.refs
  }

  /** The listed roots in their canonical order. */
  roots(): readonly UniverseRoot[] {
    return this.rootList
  }
}