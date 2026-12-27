import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scriptPath = join(repoRoot, 'scripts', 'resolve-workspace-deps.mjs')
const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeJson(root: string, relativePath: string, value: unknown): void {
  const target = join(root, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(value, null, 2) + '\n')
}

function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'codegraph-workspace-deps-'))
  tempRoots.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  copyFileSync(scriptPath, join(root, 'scripts', 'resolve-workspace-deps.mjs'))
  writeJson(root, 'packages/core/package.json', { name: '@fixture/core', version: '1.2.3' })
  writeJson(root, 'packages/consumer/package.json', {
    name: '@fixture/consumer',
    version: '2.0.0',
    dependencies: { '@fixture/core': 'workspace:^', 'left-pad': '^1.3.0' },
    devDependencies: { '@fixture/core': 'workspace:*' },
    peerDependencies: { '@fixture/core': 'workspace:~' },
    optionalDependencies: { '@fixture/native-win32-x64-msvc': 'workspace:^' },
  })
  writeJson(root, 'crates/native/npm/win32-x64-msvc/package.json', {
    name: '@fixture/native-win32-x64-msvc',
    version: '2.0.0',
  })
  return root
}

function runScript(root: string) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'resolve-workspace-deps.mjs'), root], {
    encoding: 'utf8',
  })
}

describe('resolve-workspace-deps publish helper', () => {
  it('replaces workspace protocol ranges with the matching package versions', () => {
    const root = makeFixture()
    const result = runScript(root)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)

    const consumer = JSON.parse(readFileSync(join(root, 'packages/consumer/package.json'), 'utf8'))
    expect(consumer.dependencies).toEqual({
      '@fixture/core': '^1.2.3',
      'left-pad': '^1.3.0',
    })
    expect(consumer.devDependencies).toEqual({ '@fixture/core': '1.2.3' })
    expect(consumer.peerDependencies).toEqual({ '@fixture/core': '~1.2.3' })
    expect(consumer.optionalDependencies).toEqual({ '@fixture/native-win32-x64-msvc': '^2.0.0' })
  })

  it('leaves the original manifest untouched when a workspace dependency is unknown', () => {
    const root = makeFixture()
    const manifestPath = join(root, 'packages/consumer/package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies['@fixture/missing'] = 'workspace:^'
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const before = readFileSync(manifestPath, 'utf8')

    const result = runScript(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('packages/consumer/package.json')
    expect(result.stderr).toContain('@fixture/missing')
    expect(readFileSync(manifestPath, 'utf8')).toBe(before)
  })
})
