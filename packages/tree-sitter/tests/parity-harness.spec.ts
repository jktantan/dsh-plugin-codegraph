/**
 * Runs the real-workspace parity harness with a stand-in async addon, so its own protocol
 * (awaiting AsyncTask results, JS baseline, portable output) stays exercised on a machine
 * that cannot build the native module. The native binary itself is covered only by
 * rust-parity.spec.ts where an artifact exists.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { extractFile } from '../src/extract.ts'
import type { FileExtraction } from '../src/extract.ts'
import { createParser } from '../src/grammar.ts'
import { languageFor } from '../src/languages.ts'

const harnessPath = fileURLToPath(new URL('../../../crates/indexer-rust/tools/parity-adx.mjs', import.meta.url))
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('native parity harness', () => {
  it('awaits async addon results, compares them with the JS baseline and writes portable outputs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'structgraph-parity-harness-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    const output = join(root, 'output')
    const source = 'export function add(a: number, b: number): number { return a + b }\n'
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'source.ts'), source)

    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('TypeScript grammar is missing')
    const parser = await createParser(spec)
    const tree = parser.parse(source)
    if (tree === null) throw new Error('TypeScript parser returned no tree')
    let extraction: FileExtraction
    try {
      extraction = extractFile(tree, spec)
    } finally {
      tree.delete()
      parser.delete()
    }
    expect(extraction.definitions.length).toBeGreaterThan(0)
    const extractionPath = join(root, 'extraction.json')
    writeFileSync(extractionPath, JSON.stringify(extraction))
    const addonPath = join(root, 'stand-in-addon.cjs')
    writeFileSync(addonPath, [
      "const { readFileSync } = require('node:fs')",
      "const expected = JSON.parse(readFileSync(process.env.STRUCTGRAPH_FAKE_EXTRACTION, 'utf8'))",
      'exports.extractWorkspace = async (inputs) => JSON.stringify({',
      "  supported: ['typescript'],",
      '  results: inputs.map(input => ({',
      '    path: input.path,',
      "    extraction: process.env.STRUCTGRAPH_FAKE_BREAK === '1' ? { ...expected, definitions: [] } : expected,",
      '  })),',
      '})',
      '',
    ].join('\n'))

    const run = (breakParity = false) => spawnSync(
      process.execPath,
      ['--experimental-strip-types', harnessPath, workspace],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          STRUCTGRAPH_PARITY_ADDON: addonPath,
          STRUCTGRAPH_PARITY_OUTPUT_DIR: output,
          STRUCTGRAPH_FAKE_EXTRACTION: extractionPath,
          ...(breakParity ? { STRUCTGRAPH_FAKE_BREAK: '1' } : {}),
        },
        timeout: 30_000,
      },
    )

    const accepted = run()
    expect(accepted.error).toBeUndefined()
    expect(accepted.stderr, accepted.stdout).toBe('')
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0)
    expect(accepted.stdout).toContain('parity: returned 1/1 equal; omitted 0')
    expect(accepted.stdout).toContain('timing js   :')
    expect(accepted.stdout).toContain('timing rust :')
    for (const name of ['structgraph-adx-inputs.json', 'structgraph-adx-everything.json', 'structgraph-adx-omitted.txt']) {
      expect(existsSync(join(output, name)), name).toBe(true)
    }
    expect(JSON.parse(readFileSync(join(output, 'structgraph-adx-inputs.json'), 'utf8'))).toHaveLength(1)

    const rejected = run(true)
    expect(rejected.status, rejected.stdout + rejected.stderr).toBe(1)
    expect(rejected.stdout).toContain('parity: returned 1/1 equal; omitted 0')
    expect(rejected.stdout).toContain('FAILURES (1)')
  })
})
