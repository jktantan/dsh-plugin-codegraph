/**
 * Deterministic synthetic fixture for the R18 structgraph benchmark.
 *
 * The generator writes three roots (server = Java, web = TypeScript, tools = JavaScript)
 * from a fixed template. File paths and contents depend only on the requested file count,
 * never on the clock or on random state. YAML resources add Spring configuration bindings
 * and auxiliary Java annotations add JPA mapping tables; neither is a code file.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const BENCH_FIXTURE_ID = 'structgraph-r18-multilingual-v1'
export const DEFAULT_BENCH_FILES = 1000
export const MIN_BENCH_FILES = 50

/** Plan the fixed root/file distribution without touching the filesystem. */
export function fixturePlan(files = DEFAULT_BENCH_FILES) {
  if (!Number.isInteger(files) || files < MIN_BENCH_FILES) {
    throw new Error(`bench fixture file count must be an integer >= ${MIN_BENCH_FILES}`)
  }
  const javaUnits = Math.max(4, Math.floor(files * 0.25 / 4))
  const javaFiles = javaUnits * 4
  const javascriptFiles = Math.max(4, Math.floor(files * 0.2))
  const jsUnits = javascriptFiles - 1
  const testFiles = Math.max(2, Math.floor(files * 0.05))
  const sharedTypescriptFiles = 2
  const webUnits = files - javaFiles - javascriptFiles - testFiles - sharedTypescriptFiles
  if (webUnits < 8) throw new Error('bench fixture distribution needs at least eight TypeScript units')
  const typescriptFiles = webUnits + sharedTypescriptFiles + testFiles
  const chainUnit = Math.min(24, Math.max(1, Math.floor(webUnits / 2)))
  const outlineUnit = Math.min(12, webUnits - 1)
  const codeFiles = {
    java: javaFiles,
    typescript: typescriptFiles,
    javascript: javascriptFiles,
    tsx: 0,
  }
  const totalCodeFiles = javaFiles + typescriptFiles + javascriptFiles
  if (totalCodeFiles !== files) throw new Error(`fixture distribution drifted: ${totalCodeFiles} != ${files}`)
  return {
    requestedFiles: files,
    codeFiles,
    testFiles,
    resourceFiles: 2,
    javaUnits,
    webUnits,
    jsUnits,
    totalCodeFiles,
    symbols: {
      hub: 'formatLabel',
      canonicalHub: 'canonicalKey',
      toolHub: 'formatTool',
      javaUnit: javaUnits - 1,
      service: `Service${javaUnits - 1}`,
      controller: `Controller${javaUnits - 1}`,
      chainFunction: `loadUnit${chainUnit}`,
      chainCallee: `normalizeUnit${chainUnit}`,
      outlineUnit,
      outlineFile: `src/units/Unit${outlineUnit}.ts`,
      chainFromFile: `src/units/Unit${chainUnit}.ts`,
    },
  }
}

function javaModel(u) {
  return [
    'package bench.server.model;',
    '',
    'import jakarta.persistence.Column;',
    'import jakarta.persistence.Entity;',
    'import jakarta.persistence.Id;',
    'import jakarta.persistence.Table;',
    '',
    '@Entity',
    `@Table(name = "bench_model_${u}")`,
    `public class Model${u} {`,
    '    @Id',
    '    private Long id;',
    '',
    '    @Column(name = "model_code")',
    '    private String code;',
    '',
    '    @Column(name = "model_status")',
    '    private String status;',
    '',
    `    public String describe${u}() {`,
    '        return code + status;',
    '    }',
    '}',
    '',
  ].join('\n')
}

function javaRepo(u) {
  return [
    'package bench.server.repo;',
    '',
    `import bench.server.model.Model${u};`,
    '',
    `public interface Repo${u} {`,
    `    Model${u} find${u}(String code);`,
    `    String lookup${u}(String input);`,
    '}',
    '',
  ].join('\n')
}

function javaService(u) {
  return [
    'package bench.server.service;',
    '',
    'import org.springframework.beans.factory.annotation.Value;',
    `import bench.server.model.Model${u};`,
    `import bench.server.repo.Repo${u};`,
    '',
    `public class Service${u} {`,
    `    private final Repo${u} repository;`,
    '    private int timeout;',
    '    private int importedTimeout;',
    '',
    `    public Service${u}(Repo${u} repository) {`,
    '        this.repository = repository;',
    '    }',
    '',
    '    @Value("${bench.server.feature' + u + '.timeout}")',
    '    public void setTimeout(int timeout) {',
    '        this.timeout = timeout;',
    '    }',
    '',
    '    @Value("${bench.imported.timeout}")',
    '    public void setImportedTimeout(int importedTimeout) {',
    '        this.importedTimeout = importedTimeout;',
    '    }',
    '',
    `    public String process${u}(String input) {`,
    `        Model${u} model = repository.find${u}(input);`,
    `        return format${u}(model.describe${u}());`,
    '    }',
    '',
    `    private String format${u}(String value) {`,
    '        return value.trim();',
    '    }',
    '}',
    '',
  ].join('\n')
}

function javaController(u) {
  return [
    'package bench.server.web;',
    '',
    'import org.springframework.beans.factory.annotation.Value;',
    `import bench.server.service.Service${u};`,
    '',
    `public class Controller${u} {`,
    `    private final Service${u} service;`,
    '    private boolean enabled;',
    '',
    `    public Controller${u}(Service${u} service) {`,
    '        this.service = service;',
    '    }',
    '',
    '    @Value("${bench.server.feature' + u + '.enabled}")',
    '    public void setEnabled(boolean enabled) {',
    '        this.enabled = enabled;',
    '    }',
    '',
    `    public String handle${u}(String input) {`,
    '        if (!enabled) {',
    '            return input;',
    '        }',
    `        return service.process${u}(input);`,
    '    }',
    '}',
    '',
  ].join('\n')
}

function springApplicationYaml(plan) {
  const lines = [
    'server:',
    '  port: 8080',
    'bench:',
    '  server:',
    '    timeout: "100"',
  ]
  for (let u = 0; u < plan.javaUnits; u++) {
    lines.push(`    feature${u}:`)
    lines.push('      timeout: "100"')
    lines.push('      enabled: "true"')
    lines.push('      mode: "strict"')
  }
  lines.push('spring:')
  lines.push('  config:')
  lines.push('    import:')
  lines.push('      - optional:file:bench-extra.yml')
  lines.push('')
  return lines.join('\n')
}

const springExtraYaml = [
  'bench:',
  '  imported:',
  '    timeout: "50"',
  '    mode: "fast"',
  '',
].join('\n')

function typescriptLabels() {
  return [
    'export function formatLabel(value: string): string {',
    '  return value.trim();',
    '}',
    '',
    'export function canonicalKey(value: string): string {',
    '  return formatLabel(value).toLowerCase();',
    '}',
    '',
  ].join('\n')
}

function typescriptApp() {
  return [
    "import { canonicalKey, formatLabel } from './shared/labels';",
    '',
    'export function bootWeb(value: string): string {',
    '  return canonicalKey(formatLabel(value));',
    '}',
    '',
  ].join('\n')
}

function typescriptUnit(u) {
  const lines = [
    "import { formatLabel } from '../shared/labels';",
  ]
  if (u > 0) lines.push(`import { normalizeUnit${u - 1} } from './Unit${u - 1}';`)
  lines.push('')
  lines.push(`export interface Unit${u}Record {`)
  lines.push('  id: string;')
  lines.push('  name: string;')
  lines.push('}')
  lines.push('')
  lines.push(`export function normalizeUnit${u}(input: string): string {`)
  lines.push('  return formatLabel(input).trim();')
  lines.push('}')
  lines.push('')
  lines.push(`export function loadUnit${u}(record: Unit${u}Record): string {`)
  if (u === 0) {
    lines.push('  return normalizeUnit0(formatLabel(record.name));')
  } else {
    lines.push(`  return normalizeUnit${u}(normalizeUnit${u - 1}(record.name));`)
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

function typescriptTest(i) {
  return [
    "import { formatLabel } from '../src/shared/labels';",
    `import { normalizeUnit${i} } from '../src/units/Unit${i}';`,
    '',
    `export function testBenchUnit${i}(): string {`,
    `  return formatLabel(normalizeUnit${i}('unit-${i}'));`,
    '}',
    '',
  ].join('\n')
}

function javascriptShared() {
  return [
    'export function formatTool(value) {',
    '  return String(value).trim();',
    '}',
    '',
  ].join('\n')
}

function javascriptUnit(u) {
  const lines = [
    "import { formatTool } from '../shared.js';",
  ]
  if (u > 0) lines.push(`import { runTool${u - 1} } from './tool${u - 1}.js';`)
  lines.push('')
  lines.push(`export function runTool${u}(value) {`)
  lines.push(`  return formatTool(value) + '-${u}';`)
  lines.push('}')
  lines.push('')
  lines.push(`export function composeTool${u}(value) {`)
  if (u === 0) lines.push('  return formatTool(runTool0(value));')
  else lines.push(`  return formatTool(runTool${u - 1}(runTool${u}(value)));`)
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

/**
 * Write a fresh deterministic fixture into a temporary workspace.
 * Caller owns the returned workspace and should await cleanup().
 */
export async function createBenchFixture(options = {}) {
  const plan = fixturePlan(options.files ?? DEFAULT_BENCH_FILES)
  const workspace = await mkdtemp(join(tmpdir(), 'structgraph-bench-'))
  const fixtureDir = join(workspace, 'fixture')
  const roots = [
    { name: 'server', label: 'server', path: join(fixtureDir, 'server') },
    { name: 'web', label: 'web', path: join(fixtureDir, 'web') },
    { name: 'tools', label: 'tools', path: join(fixtureDir, 'tools') },
  ]
  const digest = createHash('sha256')
  const directories = new Set()
  let written = 0

  async function emit(rootName, relativePath, text) {
    const destination = join(fixtureDir, rootName, ...relativePath.split('/'))
    const directory = dirname(destination)
    if (!directories.has(directory)) {
      await mkdir(directory, { recursive: true })
      directories.add(directory)
    }
    await writeFile(destination, text, 'utf8')
    digest.update(`${rootName}/${relativePath}\0`)
    digest.update(text)
    digest.update('\0')
    written++
  }

  try {
    await mkdir(fixtureDir, { recursive: true })
    for (let u = 0; u < plan.javaUnits; u++) {
      await emit('server', `src/main/java/bench/server/model/Model${u}.java`, javaModel(u))
      await emit('server', `src/main/java/bench/server/repo/Repo${u}.java`, javaRepo(u))
      await emit('server', `src/main/java/bench/server/service/Service${u}.java`, javaService(u))
      await emit('server', `src/main/java/bench/server/web/Controller${u}.java`, javaController(u))
    }
    await emit('server', 'src/main/resources/application.yml', springApplicationYaml(plan))
    await emit('server', 'src/main/resources/bench-extra.yml', springExtraYaml)
    await emit('web', 'src/shared/labels.ts', typescriptLabels())
    await emit('web', 'src/app.ts', typescriptApp())
    for (let u = 0; u < plan.webUnits; u++) {
      await emit('web', `src/units/Unit${u}.ts`, typescriptUnit(u))
    }
    for (let i = 0; i < plan.testFiles; i++) {
      await emit('web', `tests/bench-unit-${i}.spec.ts`, typescriptTest(i))
    }
    await emit('tools', 'src/shared.js', javascriptShared())
    for (let u = 0; u < plan.jsUnits; u++) {
      await emit('tools', `src/units/tool${u}.js`, javascriptUnit(u))
    }
    const expectedWritten = plan.totalCodeFiles + plan.resourceFiles
    if (written !== expectedWritten) throw new Error(`fixture wrote ${written} files, expected ${expectedWritten}`)
  } catch (error) {
    await rm(workspace, { recursive: true, force: true })
    throw error
  }

  return {
    id: BENCH_FIXTURE_ID,
    plan,
    digest: digest.digest('hex'),
    workspace,
    fixtureDir,
    storeRoot: join(workspace, 'stores'),
    roots,
    cleanup: () => rm(workspace, { recursive: true, force: true }),
  }
}

function parseCliFiles(argv) {
  let files = DEFAULT_BENCH_FILES
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--files') {
      files = Number(argv[++i])
    }
  }
  return files
}

async function main() {
  const fixture = await createBenchFixture({ files: parseCliFiles(process.argv.slice(2)) })
  try {
    console.log(JSON.stringify({
      id: fixture.id,
      digest: fixture.digest,
      workspace: fixture.workspace,
      roots: fixture.roots,
      plan: fixture.plan,
    }, null, 2))
  } finally {
    await fixture.cleanup()
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
