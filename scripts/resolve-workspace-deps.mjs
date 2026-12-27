#!/usr/bin/env node
/**
 * Publish-time helper: replace pnpm's `workspace:` dependency ranges with the
 * concrete versions in this workspace so the packages can be published with
 * `npm publish`.
 *
 * The release workflow must use npm rather than pnpm: pnpm 11's publish omits
 * README metadata from the npm registry packument even though the tarball
 * contains the file. npm publish sends the README, but it does not understand
 * pnpm's `workspace:` protocol, so this step resolves the ranges first.
 *
 * Manifests are edited in place because this runs in the disposable CI checkout
 * immediately before publishing. Nothing is written unless every `workspace:`
 * range resolves.
 *
 * Usage: node scripts/resolve-workspace-deps.mjs [repo-root]
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(
  process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'),
)
const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
const problems = []

function complain(message) {
  problems.push(message)
}

/** Directory names directly under `relativePath`, or [] when it does not exist. */
function childDirs(relativePath) {
  try {
    return readdirSync(join(REPO_ROOT, relativePath), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

/** Every publishable package directory in this workspace. */
function workspacePackageDirs() {
  const dirs = []
  for (const name of childDirs('packages')) {
    if (existsSync(join(REPO_ROOT, 'packages', name, 'package.json'))) dirs.push(`packages/${name}`)
  }
  for (const crate of childDirs('crates')) {
    const npmDir = `crates/${crate}/npm`
    for (const target of childDirs(npmDir)) {
      if (existsSync(join(REPO_ROOT, npmDir, target, 'package.json'))) dirs.push(`${npmDir}/${target}`)
    }
  }
  return dirs
}

function readManifest(relativePath) {
  let text
  try {
    text = readFileSync(join(REPO_ROOT, relativePath), 'utf8')
  } catch (error) {
    complain(`${relativePath}: cannot be read (${error.code ?? error.message})`)
    return undefined
  }
  try {
    const manifest = JSON.parse(text)
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      complain(`${relativePath}: expected a JSON object at the top level`)
      return undefined
    }
    return manifest
  } catch (error) {
    complain(`${relativePath}: invalid JSON (${error.message})`)
    return undefined
  }
}

/**
 * Translate one `workspace:` specifier into the equivalent npm range.
 * @returns the resolved range, or undefined after recording why it cannot resolve.
 */
function resolveWorkspaceRange(manifestPath, field, dependency, requested, versions) {
  const targetVersion = versions.get(dependency)
  if (targetVersion === undefined) {
    complain(`${manifestPath}: ${field}["${dependency}"] uses "${requested}" but no workspace package is named "${dependency}"`)
    return undefined
  }
  const range = requested.slice('workspace:'.length)
  if (range === '^') return `^${targetVersion}`
  if (range === '~') return `~${targetVersion}`
  if (range === '*') return targetVersion
  if (/^[0-9]/.test(range) || /^[~^][0-9]/.test(range)) return range
  complain(`${manifestPath}: ${field}["${dependency}"] has unsupported workspace range "${requested}"`)
  return undefined
}

function main() {
  const entries = workspacePackageDirs().map(dir => {
    const manifestPath = `${dir}/package.json`
    return { dir, manifestPath, manifest: readManifest(manifestPath) }
  })

  const versions = new Map()
  for (const entry of entries) {
    if (entry.manifest === undefined) continue
    if (typeof entry.manifest.name !== 'string' || entry.manifest.name === '') {
      complain(`${entry.manifestPath}: has no "name" string`)
      continue
    }
    if (typeof entry.manifest.version !== 'string' || entry.manifest.version.trim() === '') {
      complain(`${entry.manifestPath}: has no "version" string`)
      continue
    }
    versions.set(entry.manifest.name, entry.manifest.version)
  }

  const updates = []
  for (const entry of entries) {
    if (entry.manifest === undefined) continue
    let changed = false
    for (const field of DEPENDENCY_FIELDS) {
      const dependencies = entry.manifest[field]
      if (dependencies === undefined) continue
      if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
        complain(`${entry.manifestPath}: "${field}" must be an object when present`)
        continue
      }
      for (const [dependency, requested] of Object.entries(dependencies)) {
        if (typeof requested !== 'string' || !requested.startsWith('workspace:')) continue
        const resolved = resolveWorkspaceRange(entry.manifestPath, field, dependency, requested, versions)
        if (resolved === undefined) continue
        dependencies[dependency] = resolved
        changed = true
      }
    }
    if (changed) {
      updates.push({ manifestPath: entry.manifestPath, text: JSON.stringify(entry.manifest, null, 2) + '\n' })
    }
  }

  if (problems.length > 0) {
    console.error(`workspace dependency resolution failed with ${problems.length} problem(s):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = 1
    return
  }

  for (const update of updates) writeFileSync(join(REPO_ROOT, update.manifestPath), update.text)
  console.log(updates.length === 0
    ? 'no workspace protocol ranges needed resolving'
    : `resolved workspace protocol ranges in ${updates.length} manifest(s)`)
}

main()
