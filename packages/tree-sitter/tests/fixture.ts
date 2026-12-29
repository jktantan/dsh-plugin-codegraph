// Real source trees on disk, written to a temp directory: every test exercises the actual
// tree-sitter grammars and the actual filesystem walk, so a grammar version bump that renames a node
// type fails a test instead of quietly emptying the graph.
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scopeForRoots, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { WorkspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'

/**
 * Write a project directory holding the given files.
 * @param files - project-relative path to file content.
 * @returns the absolute project root.
 */
export async function writeProject(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codegraph-tree-sitter-'))
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, content)
  }
  return root
}

/**
 * Create a directory entry that is neither a file nor a directory, for the walker's skip branch.
 * On POSIX a plain symlink to an empty directory is enough. Windows only grants symlink creation
 * to elevated or Developer-Mode sessions, so there the same Dirent shape comes from a directory
 * junction: a reparse point Node reports as a symbolic link, creatable without any privilege.
 * @param linkPath - absolute path of the entry to create.
 */
export async function writeDirectoryLink(linkPath: string): Promise<void> {
  const target = await mkdtemp(join(tmpdir(), 'dsh-codegraph-link-'))
  await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : undefined)
}

/**
 * Create an isolated central workspace-graph store for one test, so v5 graphs never land in the
 * real $DSH_HOME store or in a source root.
 * @returns the absolute temporary store directory.
 */
export async function workspaceStore(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dsh-codegraph-store-'))
}

/**
 * Resolve the central v5 graph paths for one root inside an isolated store.
 * @param root - the absolute project root.
 * @param store - the store directory from {@link workspaceStore}.
 */
export function graphPaths(root: string, store: string): WorkspaceGraphPaths {
  return workspaceGraphPaths(store, scopeForRoots([root], store).graphId)
}
