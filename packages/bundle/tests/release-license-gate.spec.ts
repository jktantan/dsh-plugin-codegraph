import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scriptPath = join(repoRoot, 'scripts', 'check-release-versions.mjs')
const rootLicense = readFileSync(join(repoRoot, 'LICENSE'), 'utf8')

// A minimal third-party notice that satisfies the gate's content check without
// depending on the repository's real notice file (so these tests stay isolated).
const FIXTURE_NOTICES = [
  'Third-party notices for the fixture package.',
  '',
  '1. COMPONENTS (1)',
  '------------------',
  '',
  '1. tree-sitter 0.25.0',
  '   License (Cargo.toml): MIT OR Apache-2.0',
  '   Copyright (c) 2018 Max Brunsfeld, tree-sitter contributors',
  '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
  'of this software and associated documentation files (the "Software"), to deal',
  'in the Software without restriction.',
  '',
].join('\n')

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeJson(root: string, relativePath: string, value: unknown): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(value, null, 2) + '\n')
}

function writeFixtureFile(root: string, relativePath: string, text: string): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

/**
 * A miniature release-shaped tree: one JS package and one native platform
 * package, with every version and license file in the state the gate should
 * accept. The release script is copied into the fixture and pointed at it
 * through argv, exactly as a release check would run.
 */
function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'structgraph-release-gate-'))
  tempRoots.push(root)

  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(scriptPath, join(root, 'scripts', 'check-release-versions.mjs'))
  writeJson(root, 'package.json', { name: 'fixture-root', version: '0.0.0', private: true, license: 'MIT' })
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'minimumReleaseAgeExclude:\n  - demo-target@1.0.0\n  - demo-target\n')
  writeFixtureFile(root, 'LICENSE', rootLicense)

  writeJson(root, 'packages/demo/package.json', {
    name: 'demo',
    version: '1.0.0',
    license: 'MIT',
    files: ['lib/index.js'],
  })
  writeFixtureFile(root, 'packages/demo/LICENSE', rootLicense)

  writeFixtureFile(root, 'crates/native/Cargo.toml', '[package]\nname = "native"\nversion = "1.0.0"\nlicense = "MIT"\n')
  writeFixtureFile(root, 'crates/native/Cargo.lock', [
    'version = 4',
    '',
    '[[package]]',
    'name = "native"',
    'version = "1.0.0"',
    '',
    '[[package]]',
    'name = "tree-sitter"',
    'version = "0.25.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    'checksum = "fixture"',
    '',
  ].join('\n'))
  writeJson(root, 'crates/native/package.json', { name: 'native', version: '1.0.0', private: true, license: 'MIT' })
  writeFixtureFile(root, 'crates/native/LICENSE', rootLicense)
  writeFixtureFile(root, 'crates/native/THIRD-PARTY-NOTICES', FIXTURE_NOTICES)

  const addonDir = 'crates/native/npm/demo-target'
  writeJson(root, `${addonDir}/package.json`, {
    name: 'demo-target',
    version: '1.0.0',
    license: 'MIT',
    files: ['demo.node', 'LICENSE', 'THIRD-PARTY-NOTICES'],
  })
  writeFixtureFile(root, `${addonDir}/LICENSE`, rootLicense)
  writeFixtureFile(root, `${addonDir}/THIRD-PARTY-NOTICES`, FIXTURE_NOTICES)
  writeFixtureFile(root, `${addonDir}/demo.node`, 'not a real binary')

  return root
}

function runGate(root?: string) {
  const args = [scriptPath]
  if (root !== undefined) args.push(root)
  return spawnSync(process.execPath, args, { encoding: 'utf8' })
}

function expectFailure(stderr: string, ...needles: string[]): void {
  for (const needle of needles) expect(stderr).toContain(needle)
}

describe('release license gate', () => {
  it('passes on the real repository', () => {
    const result = runGate()
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/^ok /)
  })

  it('accepts a fixture where every required license file is present', () => {
    const fixture = makeFixture()
    const result = runGate(fixture)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('ok 1.0.0')
  })

  it('fails when a published JS package loses its LICENSE', () => {
    const fixture = makeFixture()
    rmSync(join(fixture, 'packages/demo/LICENSE'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'packages/demo/LICENSE')
  })

  it('fails when a published JS package LICENSE no longer carries the original copyright line', () => {
    const fixture = makeFixture()
    writeFixtureFile(fixture, 'packages/demo/LICENSE', rootLicense.replace('CC ZHAO', 'Somebody Else'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'packages/demo/LICENSE')
  })

  it('fails when a published JS package drops its MIT license field', () => {
    const fixture = makeFixture()
    writeJson(fixture, 'packages/demo/package.json', {
      name: 'demo',
      version: '1.0.0',
      files: ['lib/index.js'],
    })
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'packages/demo/package.json', 'license')
  })

  it('fails when a native platform package loses its LICENSE', () => {
    const fixture = makeFixture()
    rmSync(join(fixture, 'crates/native/npm/demo-target/LICENSE'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/npm/demo-target/LICENSE')
  })

  it('fails when a native platform package loses THIRD-PARTY-NOTICES', () => {
    const fixture = makeFixture()
    rmSync(join(fixture, 'crates/native/npm/demo-target/THIRD-PARTY-NOTICES'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/npm/demo-target/THIRD-PARTY-NOTICES')
  })

  it('fails when the platform files whitelist would omit the notices from the tarball', () => {
    const fixture = makeFixture()
    writeJson(fixture, 'crates/native/npm/demo-target/package.json', {
      name: 'demo-target',
      version: '1.0.0',
      license: 'MIT',
      files: ['demo.node'],
    })
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/npm/demo-target/package.json', 'THIRD-PARTY-NOTICES')
  })

  it('fails when a platform THIRD-PARTY-NOTICES drifts from the crate-root copy', () => {
    const fixture = makeFixture()
    writeFixtureFile(fixture, 'crates/native/npm/demo-target/THIRD-PARTY-NOTICES', FIXTURE_NOTICES + 'extra\n')
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/npm/demo-target/THIRD-PARTY-NOTICES')
  })

  it('fails when the crate root loses the source THIRD-PARTY-NOTICES', () => {
    const fixture = makeFixture()
    rmSync(join(fixture, 'crates/native/THIRD-PARTY-NOTICES'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/THIRD-PARTY-NOTICES')
  })

  it('fails when the crate Cargo.toml has no MIT license field', () => {
    const fixture = makeFixture()
    writeFixtureFile(fixture, 'crates/native/Cargo.toml', '[package]\nname = "native"\nversion = "1.0.0"\n')
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/Cargo.toml', 'license')
  })

  it('fails when THIRD-PARTY-NOTICES omits a crate locked into the native binary', () => {
    const fixture = makeFixture()
    const lockPath = join(fixture, 'crates/native/Cargo.lock')
    writeFileSync(lockPath, readFileSync(lockPath, 'utf8') + [
      '',
      '[[package]]',
      'name = "unlisted-dependency"',
      'version = "9.9.9"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'checksum = "fixture"',
      '',
    ].join('\n'))
    const result = runGate(fixture)
    expect(result.status).toBe(1)
    expectFailure(result.stderr, 'crates/native/THIRD-PARTY-NOTICES', 'does not list locked dependency unlisted-dependency 9.9.9')
  })
})
