#!/usr/bin/env node
/**
 * Vendor the grammar wasm files structgraph ships from the pinned devDependency
 * `tree-sitter-wasm`. The package is deliberately a devDependency: it carries
 * 110 grammars and unpacks to ~134 MB, which is fine on a development machine
 * and far too heavy for every user of the published plugin. This script copies
 * only the grammars the extractor supports into `packages/tree-sitter/grammars`,
 * which that package's `files` already publishes, and records their sizes and
 * SHA-256 hashes so an upgrade is reviewable.
 *
 * Usage:
 *   node scripts/vendor-grammars.mjs [--source <package-dir>] [--check]
 *
 * --source points at an extracted tree-sitter-wasm package root instead of
 * resolving the installed devDependency (useful in a sandboxed checkout).
 * --check writes nothing and fails when a vendored file or the provenance
 * document differs from the pinned package.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_ROOT = join(REPO_ROOT, 'packages', 'tree-sitter')
const GRAMMARS_DIR = join(PACKAGE_ROOT, 'grammars')
const PROVENANCE_FILE = join(GRAMMARS_DIR, 'tree-sitter-wasm.PROVENANCE.md')
const LICENSE_FILE = join(GRAMMARS_DIR, 'tree-sitter-wasm.LICENSE.md')
const SOURCE_PACKAGE = 'tree-sitter-wasm'
const SOURCE_VERSION = '2.0.5'
const SOURCE_LANGUAGES = [
  'python',
  'go',
  'java',
  'c',
  'cpp',
  'c_sharp',
  'php',
  'rust',
  'ruby',
  'zig',
  'kotlin',
  'swift',
  'dart',
  'scala',
  'solidity',
  'rescript',
]

function parseArgs(argv) {
  let source
  let check = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') {
      check = true
    } else if (arg === '--source') {
      source = argv[index + 1]
      if (source === undefined) throw new Error('--source needs a directory')
      index += 1
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return { source, check }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function resolveSource(explicit) {
  if (explicit !== undefined) return resolve(explicit)
  const require = createRequire(import.meta.url)
  return dirname(require.resolve(`${SOURCE_PACKAGE}/manifest.json`))
}

function provenance(files) {
  const rows = files.map(file => `| ${file.language} | ${file.wasmFile} | ${file.size.toLocaleString('en-US')} | \`${file.sha256}\` |`)
  return [
    '# Vendored grammars from tree-sitter-wasm',
    '',
    `These wasm files are unmodified copies from the npm package [\`${SOURCE_PACKAGE}@${SOURCE_VERSION}\`](https://www.npmjs.com/package/${SOURCE_PACKAGE}/v/${SOURCE_VERSION}).`,
    'The package is a devDependency only; the published plugin ships these files',
    'and loads them from this directory, so users do not install the full grammar set.',
    '',
    '- Package version: `' + SOURCE_VERSION + '`',
    '- License: MIT, Copyright (c) 2026 Crysthamus — full text in `tree-sitter-wasm.LICENSE.md`',
    '- The package compiles each grammar from its upstream project; see its README and repository for pinned commits and signing.',
    '- Regenerate with `pnpm --filter @jktantan/dsh-plugin-structgraph-tree-sitter run vendor:grammars`.',
    '- Verify without writing with `pnpm --filter @jktantan/dsh-plugin-structgraph-tree-sitter run check:grammars`.',
    '',
    '| Grammar | File | Bytes | SHA-256 |',
    '|---|---|---:|---|',
    ...rows,
    '',
    'TypeScript/TSX, JavaScript, Lua and Bash are not in this table: they keep their',
    'own vendored assets and provenance notes because their versions are matched to',
    'the Rust addon or fix defects in older aggregate builds.',
    '',
  ].join('\n')
}

function main() {
  const { source, check } = parseArgs(process.argv.slice(2))
  const sourceRoot = resolveSource(source)
  const sourceManifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'))
  if (sourceManifest.name !== SOURCE_PACKAGE || sourceManifest.version !== SOURCE_VERSION) {
    throw new Error(`expected ${SOURCE_PACKAGE}@${SOURCE_VERSION}, found ${sourceManifest.name}@${sourceManifest.version}`)
  }

  const files = SOURCE_LANGUAGES.map((language) => {
    const wasmFile = `tree-sitter-${language}.wasm`
    const bytes = readFileSync(join(sourceRoot, 'out', language, wasmFile))
    return { language, wasmFile, bytes, size: bytes.length, sha256: sha256(bytes) }
  })
  const license = readFileSync(join(sourceRoot, 'LICENSE'))
  const provenanceText = provenance(files)
  const problems = []

  if (!check) mkdirSync(GRAMMARS_DIR, { recursive: true })
  for (const file of files) {
    const dest = join(GRAMMARS_DIR, file.wasmFile)
    if (check) {
      if (!existsSync(dest) || sha256(readFileSync(dest)) !== file.sha256) {
        problems.push(`${file.wasmFile} is missing or differs from ${SOURCE_PACKAGE}@${SOURCE_VERSION}`)
      }
    } else {
      writeFileSync(dest, file.bytes)
    }
  }
  if (check) {
    if (!existsSync(PROVENANCE_FILE) || readFileSync(PROVENANCE_FILE, 'utf8') !== provenanceText) {
      problems.push('tree-sitter-wasm.PROVENANCE.md is missing or stale')
    }
    if (!existsSync(LICENSE_FILE) || sha256(readFileSync(LICENSE_FILE)) !== sha256(license)) {
      problems.push('tree-sitter-wasm.LICENSE.md is missing or differs from the source package')
    }
  } else {
    writeFileSync(PROVENANCE_FILE, provenanceText)
    writeFileSync(LICENSE_FILE, license)
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`vendor-grammars: ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(check
    ? `${files.length} vendored grammars match ${SOURCE_PACKAGE}@${SOURCE_VERSION}`
    : `vendored ${files.length} grammars from ${SOURCE_PACKAGE}@${SOURCE_VERSION} (${(files.reduce((sum, file) => sum + file.size, 0) / 1048576).toFixed(1)} MB)`)
}

main()
