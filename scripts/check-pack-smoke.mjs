#!/usr/bin/env node
/**
 * Release artifact smoke gate for every publishable package under packages/*.
 *
 * Cleans and rebuilds the TypeScript projects first, so ignored stale artifacts
 * cannot survive from an old checkout and slip into a tarball. Each package is
 * then really packed by pnpm into an OS temporary directory, and the tarball is
 * inspected without extracting it into the worktree:
 *
 *   - no graph-worker.* entry survives anywhere in the archive;
 *   - package.json, main/types, concrete exports targets and wildcard export
 *     matches are present, and tree-sitter also ships its index entry points,
 *     types and every committed grammars/ resource;
 *   - every Node-loadable runtime export exists in the clean build and imports
 *     as a non-empty module namespace. Importing does not start the plugin or a
 *     host service. The panel's ./client export is browser-only by contract
 *     (dsh.client.platform === 'web' and window.__ModuleLoader__ at module load),
 *     so it is checked for presence in the tarball and build, not imported by Node.
 *
 * The tarballs live only under os.tmpdir() and are removed in a finally block.
 * No registry request, lifecycle publish, or workspace manifest rewrite happens.
 *
 * Usage: pnpm run check:pack, or node scripts/check-pack-smoke.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_DIR = join(REPO_ROOT, 'packages')
const TREE_SITTER = 'tree-sitter'
const TARBALL_MANIFEST = 'package/package.json'

/** Launch pnpm directly (never through a shell) so arguments with spaces stay intact. */
function pnpmInvocation(args) {
  const npmExecPath = process.env.npm_execpath
  if (typeof npmExecPath === 'string' && existsSync(npmExecPath)) {
    if (/^pnpm(?:-cli)?\.c?js$/i.test(basename(npmExecPath))) {
      return { executable: process.execPath, args: [npmExecPath, ...args] }
    }
    if (/^pnpm\.exe$/i.test(basename(npmExecPath))) return { executable: npmExecPath, args }
  }
  if (process.platform === 'win32') {
    // The Windows npm shim is pnpm.cmd, whose sibling pnpm.exe is the real
    // launcher. Resolve it from the lifecycle environment or from PATH so
    // spawnSync can pass an argument array without cmd.exe quoting rules.
    const shimPath = typeof npmExecPath === 'string' && /^pnpm\.cmd$/i.test(basename(npmExecPath))
      ? npmExecPath
      : null
    const found = shimPath === null
      ? spawnSync('where.exe', ['pnpm'], { encoding: 'utf8' })
      : null
    const candidates = [
      ...(shimPath === null ? [] : [shimPath]),
      ...(typeof found?.stdout === 'string' ? found.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []),
    ]
    for (const candidate of candidates) {
      if (/pnpm\.exe$/i.test(candidate) && existsSync(candidate)) return { executable: candidate, args }
      if (!/pnpm\.cmd$/i.test(candidate)) continue
      const executable = join(dirname(candidate), 'node_modules', 'pnpm', 'pnpm.exe')
      if (existsSync(executable)) return { executable, args }
    }
    throw new Error('could not locate pnpm.exe; run this gate through pnpm run check:pack')
  }
  return { executable: 'pnpm', args }
}

function runPnpm(args, { cwd = REPO_ROOT, stdio = 'inherit' } = {}) {
  const invocation = pnpmInvocation(args)
  const result = spawnSync(invocation.executable, invocation.args, {
    cwd,
    env: process.env,
    stdio,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw new Error(`could not run pnpm ${args.join(' ')}: ${result.error.message}`)
  if (result.status !== 0) {
    if (stdio !== 'inherit') {
      if (result.stdout) process.stderr.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
    throw new Error(`pnpm ${args.join(' ')} exited with ${result.status ?? result.signal ?? 'an unknown status'}`)
  }
  return typeof result.stdout === 'string' ? result.stdout : ''
}

function runTar(args) {
  const result = spawnSync('tar', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) {
    throw new Error(`could not run tar (${result.error.message}); tar is required to inspect the tarballs`)
  }
  if (result.status !== 0) {
    throw new Error(`tar ${args[0]} failed: ${(result.stderr ?? '').trim() || `status ${result.status}`}`)
  }
  return result.stdout
}

function filesUnder(directory, prefix = '') {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...filesUnder(join(directory, entry.name), relativePath))
    else if (entry.isFile()) files.push(relativePath)
  }
  return files.sort()
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizePackagePath(target) {
  const normalized = target.replace(/^\.\//, '').replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').includes('..')) {
    throw new Error(`unsupported manifest target ${JSON.stringify(target)}`)
  }
  return normalized
}

/** Gather main, types and every string leaf of exports, retaining the export key that named it. */
function collectTargets(value, key, targets) {
  if (typeof value === 'string') {
    const path = normalizePackagePath(value)
    const record = targets.get(path) ?? { keys: new Set() }
    record.keys.add(key)
    targets.set(path, record)
  } else if (Array.isArray(value)) {
    for (const item of value) collectTargets(item, key, targets)
  } else if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) collectTargets(child, key, targets)
  }
}

function manifestTargets(manifest) {
  const targets = new Map()
  if (typeof manifest.main === 'string') collectTargets(manifest.main, null, targets)
  if (typeof manifest.types === 'string') collectTargets(manifest.types, null, targets)
  if (typeof manifest.exports === 'string') collectTargets(manifest.exports, '.', targets)
  else if (manifest.exports !== null && typeof manifest.exports === 'object') {
    for (const [key, value] of Object.entries(manifest.exports)) collectTargets(value, key, targets)
  }
  return targets
}

function browserOnly(manifest, record) {
  return manifest?.dsh?.client?.platform === 'web' && record.keys.has('./client')
}

async function main() {
  console.log('[check:pack] clean + build before packing')
  runPnpm(['run', 'clean'])
  runPnpm(['run', 'build'])

  const treeSitterDir = join(PACKAGES_DIR, TREE_SITTER)
  const treeSitterLib = join(treeSitterDir, 'lib')
  if (!existsSync(join(treeSitterLib, 'index.js')) || !existsSync(join(treeSitterLib, 'index.d.ts'))) {
    throw new Error('the clean build did not produce packages/tree-sitter/lib/index.js and index.d.ts')
  }
  const staleBuildFiles = readdirSync(treeSitterLib).filter(name => name.startsWith('graph-worker.'))
  if (staleBuildFiles.length > 0) {
    throw new Error(`packages/tree-sitter/lib still contains ${staleBuildFiles.join(', ')} after clean + build`)
  }

  const packageDirs = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(PACKAGES_DIR, entry.name, 'package.json')))
    .map(entry => entry.name)
    .sort()
  if (!packageDirs.includes(TREE_SITTER)) throw new Error('packages/tree-sitter was not discovered as a publishable package')

  const grammarFiles = filesUnder(join(treeSitterDir, 'grammars'))
  if (!grammarFiles.some(file => file.endsWith('.wasm'))) {
    throw new Error('packages/tree-sitter/grammars contains no grammar wasm resources')
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'codegraph-pack-smoke-'))
  try {
    const packDir = join(tempDir, 'tarballs')
    mkdirSync(packDir)
    const summaries = []
    const problems = []

    for (const dirName of packageDirs) {
      const packageDir = join(PACKAGES_DIR, dirName)
      const manifestPath = join(packageDir, 'package.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const label = manifest.name ?? `packages/${dirName}`
      if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
        problems.push(`${label}: package.json needs string name and version fields`)
        continue
      }

      const alreadyPacked = new Set(readdirSync(packDir))
      runPnpm(['pack', '--pack-destination', packDir], { cwd: packageDir, stdio: 'pipe' })
      const produced = readdirSync(packDir).filter(name => name.endsWith('.tgz') && !alreadyPacked.has(name))
      if (produced.length !== 1) {
        problems.push(`${label}: pnpm pack produced ${produced.length} new tarballs instead of one`)
        continue
      }
      const tarballName = produced[0]
      const tarballPath = join(packDir, tarballName)

      const rawEntries = runTar(['-tzf', tarballPath]).split(/\r?\n/).filter(Boolean)
      const tarEntries = rawEntries.map(entry => entry.replaceAll('\\', '/'))
      const relativeEntries = []
      for (const entry of tarEntries) {
        if (!entry.startsWith('package/')) {
          problems.push(`${label}: tarball entry escapes package/: ${entry}`)
          continue
        }
        relativeEntries.push(entry.slice('package/'.length))
      }
      const entrySet = new Set(relativeEntries)

      const packedManifest = JSON.parse(runTar(['-xOzf', tarballPath, TARBALL_MANIFEST]))
      if (packedManifest.name !== manifest.name || packedManifest.version !== manifest.version) {
        problems.push(`${label}: packed manifest is ${packedManifest.name}@${packedManifest.version}, expected ${manifest.name}@${manifest.version}`)
      }

      const staleEntries = relativeEntries.filter(entry => /(?:^|\/)graph-worker\.[^/]+$/.test(entry))
      if (staleEntries.length > 0) problems.push(`${label}: tarball contains stale entries: ${staleEntries.join(', ')}`)

      const required = new Set(['package.json'])
      if (dirName === TREE_SITTER) {
        required.add('lib/index.js')
        required.add('lib/index.d.ts')
        for (const grammarFile of grammarFiles) required.add(`grammars/${grammarFile}`)
      }
      for (const target of required) {
        if (!entrySet.has(target)) problems.push(`${label}: tarball is missing ${target}`)
      }

      let imported = 0
      let browserChecked = 0
      for (const [target, record] of manifestTargets(manifest)) {
        if (target.includes('*')) {
          const pattern = new RegExp(`^${target.split('*').map(escapeRegExp).join('[^/]+')}$`)
          if (!relativeEntries.some(entry => pattern.test(entry))) {
            problems.push(`${label}: tarball has no entry matching export target ${target}`)
          }
          continue
        }
        if (!entrySet.has(target)) {
          problems.push(`${label}: tarball is missing manifest target ${target}`)
          continue
        }
        if (!/\.(?:[cm]?js)$/.test(target)) continue

        const builtEntry = resolve(packageDir, target)
        if (!builtEntry.startsWith(packageDir + sep)) {
          problems.push(`${label}: manifest target ${target} resolves outside its package`)
          continue
        }
        if (!existsSync(builtEntry)) {
          problems.push(`${label}: clean build is missing export entry ${target}`)
          continue
        }
        if (browserOnly(manifest, record)) {
          browserChecked += 1
          continue
        }
        try {
          const module = await import(pathToFileURL(builtEntry).href)
          if (Object.keys(module).length === 0) {
            problems.push(`${label}: export ${target} imported but exposes no exports`)
            continue
          }
          imported += 1
        } catch (error) {
          problems.push(`${label}: export ${target} failed to import: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      summaries.push({ label, tarball: tarballName, entries: relativeEntries.length, imported, browserChecked })
    }

    if (problems.length > 0) throw new Error(`pack smoke found ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`)
    for (const summary of summaries) {
      const browserNote = summary.browserChecked > 0 ? `, ${summary.browserChecked} browser-only export checked for presence` : ''
      console.log(`[check:pack] ${summary.label}: ${summary.entries} entries, ${summary.imported} Node imports${browserNote} (${summary.tarball})`)
    }
    console.log(`[check:pack] ok: ${summaries.length} packed packages; no graph-worker.* entries; required files and Node exports verified`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

try {
  await main()
} catch (error) {
  console.error(`[check:pack] failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
