import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverSpringConfig } from '../src/spring-config-discovery.ts'

const roots: string[] = []
afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function project(files: Record<string, string>, root?: string): Promise<string> {
  const dir = root ?? await mkdtemp(join(tmpdir(), 'sg-config-discovery-'))
  if (root === undefined) roots.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'))
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, text, 'utf8')
  }
  return dir
}

describe('Spring config discovery', () => {
  it('D-01 discovers only four lowercase start patterns anywhere and accepts empty files', async () => {
    const root = await project({
      'application.yml': 'app.name: a\n',
      'nested/application-dev.yaml': '',
      'bootstrap.yaml': '# comment\n',
      'deep/bootstrap-test.yml': 'app.port: 1\n',
      'Application-other.yml': 'wrong.case: 1\n',
      'application-other.YML': 'wrong.ext: 1\n',
      'app.yml': 'wrong.name: 1\n',
      'application.properties': 'wrong.properties=1\n',
    })
    const result = await discoverSpringConfig(root)
    expect(result.sources).toEqual([
      { path: 'application.yml', origins: [{ kind: 'start' }], status: 'indexed' },
      { path: 'bootstrap.yaml', origins: [{ kind: 'start' }], status: 'indexed' },
      { path: 'deep/bootstrap-test.yml', origins: [{ kind: 'start' }], status: 'indexed' },
      { path: 'nested/application-dev.yaml', origins: [{ kind: 'start' }], status: 'indexed' },
    ])
    expect(result.definitions.map(d => d.key)).toEqual(['app.name', 'app.port'])
    expect(result.gaps).toEqual([])
  })

  it('D-03 skips excluded, minified, oversized and outside start files', async () => {
    const outside = await project({ 'outside/application.yml': 'secret: x\n' })
    const root = await project({
      '.gitignore': 'ignored-app.yml\n',
      'ignored-app.yml': 'a: 1\n',
      'application.min.yml': 'a: 1\n',
      'application-big.yml': 'long.key: ' + 'x'.repeat(400) + '\n',
      'application-ok.yml': 'ok: 1\n',
    })
    const linked = await symlink(join(outside, 'outside', 'application.yml'), join(root, 'application-link.yml')).then(() => true, () => false)
    const result = await discoverSpringConfig(root, { maxFileBytes: 100, exclude: ['application-ok.yml'] })
    expect(result.sources).toEqual([])
    expect(result.definitions).toEqual([])
    const expected = [
      ['config_start_file_skipped', 'application-big.yml'],
      ['config_start_file_skipped', 'application.min.yml'],
    ]
    if (linked) expected.push(['config_start_file_skipped', 'application-link.yml'])
    expect(result.gaps.map(g => [g.kind, g.filePath]).sort()).toEqual(expected.sort())
  })

  it('D-04 tracks scalar, sequence, comma and optional imports through locations', async () => {
    const root = await project({
      'application.yml': [
        'spring.config.import: optional:file:./a.yml, file:./b.yaml',
        'spring.config.location:',
        '  - file:./c.yml',
        'spring.config.additional-location: file:./d.yml',
        'app.top: 1',
      ].join('\n'),
      'a.yml': 'spring.config.import: file:./sub/e.yaml\na.key: 1\n',
      'b.yaml': 'b.key: 1\n',
      'c.yml': 'c.key: 1\n',
      'd.yml': 'd.key: 1\n',
      'sub/e.yaml': 'e: {key: 1}\n',
    })
    const result = await discoverSpringConfig(root)
    expect(result.sources.map(s => s.path)).toEqual(['application.yml', 'a.yml', 'b.yaml', 'c.yml', 'd.yml', 'sub/e.yaml'])
    expect(result.sources[0]).toMatchObject({ status: 'indexed', origins: [{ kind: 'start' }] })
    expect(result.sources[1]!.origins).toEqual([{ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } }])
    expect(result.gaps).toEqual([])
    expect(result.definitions.map(d => d.key).sort()).toEqual(['a.key', 'app.top', 'b.key', 'c.key', 'd.key', 'e.key'])
  })

  it('D-05 deduplicates cycles and merges all origins without looping', async () => {
    const root = await project({
      'application.yml': 'spring.config.import: file:./a.yml, file:./b.yml\n',
      'bootstrap.yml': 'spring.config.import: file:./b.yml\n',
      'a.yml': 'a: 1\n',
      'b.yml': 'spring.config.import: file:./a.yml\nb: 1\n',
    })
    const result = await discoverSpringConfig(root)
    expect(result.sources.map(s => s.path)).toEqual(['application.yml', 'bootstrap.yml', 'a.yml', 'b.yml'])
    expect(result.gaps).toEqual([])
    const a = result.sources.find(s => s.path === 'a.yml')!
    expect(a.origins).toContainEqual({ kind: 'import', declaredBy: { filePath: 'application.yml', line: 1, column: 0 } })
    expect(a.origins).toContainEqual({ kind: 'import', declaredBy: { filePath: 'b.yml', line: 1, column: 0 } })
    expect(result.sources.find(s => s.path === 'b.yml')!.origins).toHaveLength(2)
  })

  it('D-06 reports unsupported, missing, excluded and outside declarations while keeping valid siblings', async () => {
    const root = await project({
      'application.yml': [
        'spring.config.import:',
        '  - classpath:other.yml',
        '  - http://example.com/a.yml',
        '  - file:./*.yml',
        '  - file:./${PLACEHOLDER}.yml',
        '  - file:./[a].yml',
        '  - other.yml',
        '  - file:./missing.yml',
        '  - file:./dir.yml',
        '  - file:./notes.txt',
        '  - 42',
        '  - file:./ok.yml',
        'spring.config.location:',
        '  - file:./../outside.yml',
        '  - optional:file:./absent.yml',
        '  - optional:file:./ok.yml',
      ].join('\n'),
      'dir.yml/keep.txt': 'x',
      'notes.txt': 'x',
      'ok.yml': 'ok.key: 1\n',
    })
    const result = await discoverSpringConfig(root)
    expect(result.sources.map(s => s.path)).toEqual(['application.yml', 'ok.yml'])
    expect(result.definitions.map(d => d.key)).toEqual(['ok.key'])
    expect(result.gaps.filter(g => g.kind === 'config_import_missing')).toHaveLength(1)
    expect(result.gaps.filter(g => g.kind === 'config_import_excluded')).toHaveLength(1)
    expect(result.gaps.filter(g => g.kind === 'config_import_outside_workspace')).toHaveLength(1)
    expect(result.gaps.filter(g => g.kind === 'config_import_unsupported').length).toBeGreaterThanOrEqual(1)
    for (const gap of result.gaps) expect(gap.detail).not.toContain('PLACEHOLDER')
  })

  it('D-07 resolves relative paths from the workspace root, accepts absolute and internal symlinks, rejects escape', async () => {
    const outside = await project({
      'outside.yml': 'outside.secret: 1\n',
      'application.yml': 'should.not.import: 1\n',
    })
    const root = await project({ 'shared/extra.yml': 'extra.key: 1\n' })
    await mkdir(join(root, 'sub'), { recursive: true })
    const canLink = await symlink(join(root, 'shared', 'extra.yml'), join(root, 'sub', 'linked.yml')).then(() => true, () => false)
    const escapeLinked = canLink && await symlink(join(outside, 'outside.yml'), join(root, 'escape-link.yml')).then(() => true, () => false)
    const imports = ['file:./shared/extra.yml', 'file:./../outside.yml', 'file:' + join(outside, 'outside.yml').replaceAll('\\', '/')]
    if (canLink) imports.push('optional:file:./sub/linked.yml')
    if (escapeLinked) imports.push('optional:file:./escape-link.yml')
    await writeFile(join(root, 'sub', 'application-dev.yml'), [
      'spring.config.import: ' + imports.join(', '),
      'spring.config.location: file:' + join(root, 'shared', 'extra.yml').replaceAll('\\', '/'),
    ].join('\n'), 'utf8')
    const result = await discoverSpringConfig(root, { exclude: ['node_modules'] })
    expect(result.sources.map(s => s.path)).toEqual(['sub/application-dev.yml', 'shared/extra.yml'])
    expect(result.definitions).toEqual([
      { key: 'extra.key', filePath: 'shared/extra.yml', line: 1, column: 0, document: 0 },
    ])
    // All escapes on line 1 share one source position, so gap dedup reports one entry there.
    expect(result.gaps.filter(g => g.kind === 'config_import_outside_workspace')).toHaveLength(1)
  })

  it('D-08 accepts an absolute internal location spelled through a workspace alias while rejecting each outside declaration', async () => {
    const outside = await project({ 'outside.yml': 'SENTINEL.secret: SENTINEL\n' })
    const root = await project({ 'shared/extra.yml': 'extra.key: 1\n' })
    const aliasParent = await mkdtemp(join(tmpdir(), 'sg-config-alias-'))
    roots.push(aliasParent)
    const alias = join(aliasParent, 'workspace')
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(root, 'application.yml'), [
      'spring.config.location: file:' + join(alias, 'shared', 'extra.yml').replaceAll('\\', '/'),
      'spring.config.import: file:./../outside.yml',
      'spring.config.additional-location: file:' + join(outside, 'outside.yml').replaceAll('\\', '/'),
    ].join('\n'), 'utf8')
    const result = await discoverSpringConfig(alias, { exclude: ['node_modules'] })
    expect(result.sources.map(s => s.path)).toEqual(['application.yml', 'shared/extra.yml'])
    expect(result.definitions).toEqual([
      { key: 'extra.key', filePath: 'shared/extra.yml', line: 1, column: 0, document: 0 },
    ])
    expect(result.gaps
      .filter(g => g.kind === 'config_import_outside_workspace')
      .map(g => [g.filePath, g.line, g.column])).toEqual([
      ['application.yml', 2, 0],
      ['application.yml', 3, 0],
    ])
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
  })

  it('D-09 rejects an escaping directory link without reading outside sentinel YAML', async () => {
    const outside = await project({ 'secret.yml': 'SENTINEL.secret: SENTINEL\n' })
    const root = await project({
      'application.yml': 'spring.config.import: optional:file:./escape-dir/secret.yml\n',
    })
    await symlink(outside, join(root, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')
    const result = await discoverSpringConfig(root, { exclude: ['node_modules'] })
    expect(result.sources.map(s => s.path)).toEqual(['application.yml'])
    expect(result.definitions).toEqual([])
    expect(result.gaps.map(g => [g.kind, g.filePath, g.line, g.column])).toEqual([
      ['config_import_outside_workspace', 'application.yml', 1, 0],
    ])
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
  })

  it('E-04 never reads outside sentinel YAML through traversal, absolute, symlink or remote declarations', async () => {
    const outside = await project({ 'secret.yml': 'SENTINEL.secret: SENTINEL\n' })
    const root = await project({ 'allowed.yml': 'valid.key: 1\n' })
    const linked = await symlink(join(outside, 'secret.yml'), join(root, 'escape.yml')).then(() => true, () => false)
    const imports = [
      '  - file:./' + relative(root, join(outside, 'secret.yml')).replaceAll('\\', '/'),
      '  - file:' + join(outside, 'secret.yml').replaceAll('\\', '/'),
      '  - https://example.invalid/secret.yml',
      '  - classpath:secret.yml',
    ]
    if (linked) imports.splice(2, 0, '  - file:./escape.yml')
    await writeFile(join(root, 'application.yml'), ['spring.config.import:', ...imports, 'ok: yes'].join('\n'), 'utf8')
    const result = await discoverSpringConfig(root, { respectGitignore: true })
    expect(result.definitions.map(d => d.key)).not.toContain('SENTINEL.secret')
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
    expect(result.sources.map(s => s.path)).toEqual(['application.yml'])
    expect(result.gaps.map(g => g.kind)).toEqual(expect.arrayContaining(['config_import_outside_workspace', 'config_import_unsupported']))
  })

  it('E-02 applies source, byte, depth, nesting, node and definition limits', async () => {
    const sourcesRoot = await project({ 'application-a.yml': 'a: 1\n', 'application-b.yml': 'b: 1\n' })
    const sources = await discoverSpringConfig(sourcesRoot, { limits: { maxSources: 1 } })
    expect(sources.sources.map(s => s.path)).toEqual(['application-a.yml'])
    expect(sources.definitions.map(d => d.key)).toEqual(['a'])
    expect(sources.gaps.map(g => g.kind)).toEqual(['config_limit_exceeded'])

    const bytesRoot = await project({ 'application.yml': 'a: 1\n' })
    const bytes = await discoverSpringConfig(bytesRoot, { limits: { maxTotalBytes: 2 } })
    expect(bytes.sources).toEqual([])
    expect(bytes.gaps.map(g => g.kind)).toEqual(['config_limit_exceeded'])

    const depthRoot = await project({
      'application.yml': 'spring.config.import: file:./chain.yml\n',
      'chain.yml': 'spring.config.import: file:./deep.yml\nchain: 1\n',
      'deep.yml': 'deep: 1\n',
    })
    const depth = await discoverSpringConfig(depthRoot, { limits: { maxImportDepth: 2 } })
    expect(depth.sources.map(s => s.path)).toEqual(['application.yml', 'chain.yml'])
    expect(depth.definitions.map(d => d.key)).toEqual(['chain'])
    expect(depth.gaps.map(g => g.kind)).toEqual(['config_limit_exceeded'])

    const nestRoot = await project({ 'application.yml': 'app:\n  child: 1\n  other: 2\n' })
    const nest = await discoverSpringConfig(nestRoot, { limits: { maxNesting: 1 } })
    expect(nest.definitions).toEqual([])
    expect(nest.sources[0]?.status).toBe('partial')
    expect(nest.gaps.map(g => g.kind)).toEqual(['config_limit_exceeded'])

    const nodesRoot = await project({ 'application.yml': 'a: 1\nb: 2\n' })
    const nodes = await discoverSpringConfig(nodesRoot, { limits: { maxNodes: 1 } })
    expect(nodes.definitions.map(d => d.key)).toEqual(['a'])
    expect(nodes.sources[0]?.status).toBe('partial')

    const defsRoot = await project({ 'application.yml': 'a: 1\nb: 2\n' })
    const defs = await discoverSpringConfig(defsRoot, { limits: { maxDefinitions: 1 } })
    expect(defs.definitions.map(d => d.key)).toEqual(['a'])
    expect(defs.sources[0]?.status).toBe('partial')
  })

  it('honours an aborted signal without reading sources', async () => {
    const root = await project({ 'application.yml': 'a: 1\n' })
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(discoverSpringConfig(root, { signal: controller.signal })).rejects.toThrow('cancelled')
  })
})