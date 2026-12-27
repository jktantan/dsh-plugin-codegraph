import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scriptPath = join(repoRoot, 'scripts', 'release-prepare.mjs')
const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeFile(root: string, relativePath: string, text: string): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
}

function writeJson(root: string, relativePath: string, value: unknown): void {
  writeFile(root, relativePath, JSON.stringify(value, null, 2) + '\n')
}

function writePackage(root: string, relativePath: string, a: string, b: string): void {
  writeJson(root, relativePath, { name: a, version: b, license: 'MIT' })
}

const WORKSPACE = [
  'packages:',
  "  - 'packages/*'",
  'minimumReleaseAgeExclude:',
  "  - '@jktantan/demo-indexer-darwin@1.0.0'",
  "  - '@jktantan/demo-indexer-linux@1.0.0'",
  "  - '@jktantan/demo-indexer-darwin'",
  "  - '@jktantan/demo-indexer-linux'",
  'onlyBuiltDependencies:',
  "  - '@jktantan/demo-indexer-darwin'",
  "  - '@jktantan/demo-indexer-linux'",
  '',
].join('\n')

/** A scoped workspace fixture: one JS package and two native platform addons. */
function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-release-prepare-'))
  tempRoots.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(scriptPath, join(root, 'scripts', 'release-prepare.mjs'))
  writeFile(root, 'pnpm-workspace.yaml', WORKSPACE)
  writeJson(root, 'packages/demo/package.json', {
    name: '@jktantan/demo',
    version: '1.0.0',
    optionalDependencies: {
      '@jktantan/demo-indexer-darwin': '1.0.0',
      '@jktantan/demo-indexer-linux': '1.0.0',
    },
  })
  writePackage(root, 'crates/indexer/npm/darwin/package.json', '@jktantan/demo-indexer-darwin', '1.0.0')
  writePackage(root, 'crates/indexer/npm/linux/package.json', '@jktantan/demo-indexer-linux', '1.0.0')
  writeFile(root, 'CHANGELOG.md', '# Changelog\n\n## [1.0.1] - 2026-01-02\n\n- Next release.\n\n## [1.0.0] - 2026-01-01\n\n- Initial release.\n')
  return root
}

function runPrepare(root: string) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'release-prepare.mjs'), '1.0.1'], {
    cwd: root,
    encoding: 'utf8',
  })
}

describe('release-prepare scoped workspaces', () => {
  it('quotes every scoped minimumReleaseAgeExclude entry and keeps bare names bare', () => {
    const root = makeFixture()
    const result = runPrepare(root)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
    const exclude = workspace.slice(workspace.indexOf('minimumReleaseAgeExclude:'), workspace.indexOf('onlyBuiltDependencies:'))
    expect(exclude).toContain("  - '@jktantan/demo-indexer-darwin@1.0.1'")
    expect(exclude).toContain("  - '@jktantan/demo-indexer-linux@1.0.1'")
    expect(exclude).toContain("  - '@jktantan/demo-indexer-darwin'")
    expect(exclude).toContain("  - '@jktantan/demo-indexer-linux'")
    expect(exclude).not.toMatch(/^\s+-\s+@jktantan/m)
    expect(JSON.parse(readFileSync(join(root, 'packages/demo/package.json'), 'utf8')).optionalDependencies)
      .toEqual({ '@jktantan/demo-indexer-darwin': '1.0.1', '@jktantan/demo-indexer-linux': '1.0.1' })
  })

  it('rejects an unknown scoped optionalDependency even when no addon name matches', () => {
    const root = makeFixture()
    const manifestPath = join(root, 'packages/demo/package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.optionalDependencies = { '@jktantan/demo-indexer-solaris': '1.0.0' }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

    const result = runPrepare(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('packages/demo/package.json')
    expect(result.stderr).toContain('@jktantan/demo-indexer-solaris')
    expect(result.stderr).toContain('has no addon manifest')
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).version).toBe('1.0.0')
  })

  it('rejects a bump when CHANGELOG.md has no dated section for the target version', () => {
    const root = makeFixture()
    writeFile(root, 'CHANGELOG.md', '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- Initial release.\n')

    const result = runPrepare(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('CHANGELOG.md')
    expect(result.stderr).toContain('## [1.0.1] - YYYY-MM-DD')
    expect(JSON.parse(readFileSync(join(root, 'packages/demo/package.json'), 'utf8')).version).toBe('1.0.0')
  })
})
