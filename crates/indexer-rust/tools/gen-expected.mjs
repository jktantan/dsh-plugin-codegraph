/**
 * Fixture-expectation generator and drift checker.
 *
 * The JS extractor in `packages/tree-sitter/src/extract.ts` is the behaviour spec this
 * crate is measured against, so every `<fixture>.expected.json` next to a source file
 * below is written by it, never by hand. Re-run after adding a fixture:
 *
 *   node --experimental-strip-types crates/indexer-rust/tools/gen-expected.mjs
 *
 * Pass `--check` to compare in memory without writing anything. It exits non-zero when a
 * fixture, expectation or rule table is missing or stale, so CI can reject hand-edited
 * expectations before the Rust parity tests run. It also checks
 * `tests/fixtures/language-rules.json`, the `LANGUAGE_TABLE` entries for the supported
 * languages, i.e. exactly the `rulesJson` the JS side will pass to `extractWorkspace`.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { LANGUAGE_TABLE, languageFor } from '../../../packages/tree-sitter/src/languages.ts'
import { extractFile } from '../../../packages/tree-sitter/src/extract.ts'
import { createParser } from '../../../packages/tree-sitter/src/grammar.ts'

const args = process.argv.slice(2)
const check = args.length === 1 && args[0] === '--check'
if (args.length > 0 && !check) {
  throw new Error(`unsupported arguments: ${args.join(' ')} (only --check is supported)`)
}

const here = dirname(fileURLToPath(import.meta.url))
const fixturesRoot = join(here, '..', 'tests', 'fixtures')
const SUPPORTED = ['typescript', 'tsx', 'javascript', 'jsx', 'java']
const GROUPS = ['ts', 'tsx', 'js', 'jsx', 'java']

const rules = LANGUAGE_TABLE.filter(spec => SUPPORTED.includes(spec.language))
const outputs = [
  {
    path: join(fixturesRoot, 'language-rules.json'),
    desired: `${JSON.stringify(rules, null, 2)}\n`,
  },
]

const parsers = new Map()
async function parserFor(spec) {
  let parser = parsers.get(spec.language)
  if (parser === undefined) {
    parser = await createParser(spec)
    parsers.set(spec.language, parser)
  }
  return parser
}

let sources = 0
const summaries = []
for (const group of GROUPS) {
  const directory = join(fixturesRoot, group)
  for (const name of readdirSync(directory).sort()) {
    if (name.endsWith('.expected.json')) continue
    const sourcePath = join(directory, name)
    const source = readFileSync(sourcePath, 'utf8')
    const spec = languageFor(name.slice(name.lastIndexOf('.')))
    if (spec === undefined) throw new Error(`no grammar for fixture ${sourcePath}`)
    const parser = await parserFor(spec)
    const tree = parser.parse(source)
    if (tree === null) throw new Error(`parse failed for ${sourcePath}`)
    const extraction = extractFile(tree, spec)
    const expectedPath = sourcePath.replace(/\.[^.]+$/, '.expected.json')
    outputs.push({
      path: expectedPath,
      desired: `${JSON.stringify(extraction, null, 2)}\n`,
    })
    sources += 1
    summaries.push(
      `${expectedPath}: ${extraction.definitions.length} defs, ${extraction.calls.length} calls, ` +
        `${extraction.imports.length} imports, ${extraction.heritage.length} heritage`,
    )
  }
}

if (check) {
  const differences = []
  for (const output of outputs) {
    let actual
    try {
      actual = readFileSync(output.path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') {
        differences.push(`${output.path}: missing`)
        continue
      }
      throw error
    }
    if (actual !== output.desired) differences.push(`${output.path}: out of date`)
  }
  if (differences.length > 0) {
    console.error('fixture parity inputs are not current:')
    for (const difference of differences) console.error(`  ${difference}`)
    console.error('run node --experimental-strip-types crates/indexer-rust/tools/gen-expected.mjs to regenerate')
    process.exitCode = 1
  } else {
    console.log(`ok: ${sources} fixture expectations and ${rules.length} language specs are current`)
  }
} else {
  for (const output of outputs) writeFileSync(output.path, output.desired)
  for (const summary of summaries) console.log(summary)
  console.log(`wrote ${sources} expectations and ${rules.length} language specs`)
}
