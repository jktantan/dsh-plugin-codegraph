import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { rootId, rootLabels, workspaceGraphId, workspaceGraphPaths } from '@jktantan/dsh-plugin-codegraph-service'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import type { WalkConfig } from '../src/walk.ts'
import { writeProject } from './fixture.ts'
import { indexWorkspace } from '../src/workspace-index.ts'
import type { WorkspaceIndexRoot } from '../src/workspace-index.ts'

async function localFileSystem(): Promise<ParseCacheFileSystem> {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
}
const fs = await localFileSystem()

const WALK: WalkConfig = {
  exclude: ['node_modules', '.git', '.codegraph', '.structgraph'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: true,
  cacheVerify: 'stat',
}

async function run(paths: readonly string[]) {
  const store = await mkdtemp(join(tmpdir(), 'dsh-codegraph-workspace-resolve-'))
  const refs = paths.map(path => ({ rootId: rootId(path), path }))
  const labels = rootLabels(refs)
  const roots: WorkspaceIndexRoot[] = refs.map((ref, position) => ({ ...ref, label: labels.get(ref.rootId) ?? ref.path, position }))
  const graphId = workspaceGraphId(roots.map(root => root.rootId))
  const report = await indexWorkspace({
    graphId, storeDir: store, roots, config: WALK, fs, indexedAt: 1_700_000_000_000,
  })
  return { report, paths: workspaceGraphPaths(store, graphId), roots }
}

function query<T>(database: string, sql: string): T[] {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

function calls(database: string): { caller: string; sourceRoot: string; callee: string; targetRoot: string }[] {
  return query(database, `
    SELECT s.name AS caller, s.root_id AS sourceRoot, t.name AS callee, t.root_id AS targetRoot
    FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.kind IN ('function', 'method') AND t.kind IN ('function', 'method')
  `)
}

describe('multi-root resolver (workspace graph v5)', () => {
  it('resolves a relative import across two roots through their physical paths', async () => {
    const rootB = await writeProject({ 'src/shared.ts': 'export function shared() { return 1 }\n' })
    const rootA = await writeProject({ 'src/placeholder.ts': 'export const placeholder = 1\n' })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(rootA, 'src/a.ts'), `import { shared } from '../../${basename(rootB)}/src/shared'\nexport function useShared() { return shared() }\n`)
    const { paths } = await run([rootA, rootB])
    expect(calls(paths.database)).toContainEqual({ caller: 'useShared', sourceRoot: rootId(rootA), callee: 'shared', targetRoot: rootId(rootB) })
  })

  it('maps a per-root tsconfig path alias to an absolute target in another root', async () => {
    const rootB = await writeProject({ 'src/shared.ts': 'export function shared() { return 1 }\n' })
    const rootA = await writeProject({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@shared/*': [`../${basename(rootB)}/src/*`] } } }),
      'src/a.ts': "import { shared } from '@shared/shared'\nexport function useAlias() { return shared() }\n",
    })
    const { paths } = await run([rootA, rootB])
    expect(calls(paths.database)).toContainEqual({ caller: 'useAlias', sourceRoot: rootId(rootA), callee: 'shared', targetRoot: rootId(rootB) })
  })

  it('resolves workspace package exports and subpaths across roots', async () => {
    const rootA = await writeProject({
      'packages/lib/package.json': JSON.stringify({
        name: '@ws/lib',
        exports: {
          '.': { import: './src/main.ts' },
          './feature': './src/feature.ts',
        },
      }),
      'packages/lib/src/main.ts': 'export function mainApi() { return 1 }\n',
      'packages/lib/src/feature.ts': 'export function featureApi() { return 2 }\n',
    })
    const rootB = await writeProject({
      'src/app.ts': "import { mainApi } from '@ws/lib'\nimport { featureApi } from '@ws/lib/feature'\nexport function usePackage() { return mainApi() + featureApi() }\n",
    })
    const { paths } = await run([rootA, rootB])
    const edges = calls(paths.database)
    expect(edges).toContainEqual({ caller: 'usePackage', sourceRoot: rootId(rootB), callee: 'mainApi', targetRoot: rootId(rootA) })
    expect(edges).toContainEqual({ caller: 'usePackage', sourceRoot: rootId(rootB), callee: 'featureApi', targetRoot: rootId(rootA) })
  })

  it('treats a package declared by two roots as ambiguous, ignores node_modules and undeclared subpaths', async () => {
    const rootA = await writeProject({
      'packages/dup/package.json': JSON.stringify({ name: '@dup/lib', main: './src/index.ts' }),
      'packages/dup/src/index.ts': 'export function dupA() { return 1 }\n',
      'packages/ok/package.json': JSON.stringify({ name: '@ok/lib', exports: { '.': { require: './src/index.js' } } }),
      'packages/ok/src/index.types.ts': 'export function typesOnly() { return 1 }\n',
      'packages/ok/src/index.js': 'export function requireOnly() { return 1 }\n',
      'node_modules/skip-pkg/package.json': JSON.stringify({ name: 'skip-pkg', main: './index.js' }),
      'node_modules/skip-pkg/index.js': 'export function skipped() { return 1 }\n',
    })
    const rootB = await writeProject({
      'packages/dup/package.json': JSON.stringify({ name: '@dup/lib', main: './src/index.ts' }),
      'packages/dup/src/index.ts': 'export function dupB() { return 1 }\n',
      'src/app.ts': [
        "import { dupA } from '@dup/lib'",
        "import { requireOnly } from '@ok/lib'",
        "import { missing } from '@ok/lib/private'",
        "import { skipped } from 'skip-pkg'",
        'export function useAll() { return dupA() + requireOnly() + missing() + skipped() }',
      ].join('\n') + '\n',
    })
    const { paths } = await run([rootA, rootB])
    const edges = calls(paths.database)
    expect(edges.filter(edge => edge.callee === 'dupA' || edge.callee === 'dupB')).toEqual([])
    expect(edges.filter(edge => edge.callee === 'skipped')).toEqual([])
    expect(edges).toEqual(expect.arrayContaining([
      { caller: 'useAll', sourceRoot: rootId(rootB), callee: 'requireOnly', targetRoot: rootId(rootA) },
    ]))
  })

  it('prefers a same-root Java class, falls back to a unique class in another root, and refuses an ambiguous one', async () => {
    const rootA = await writeProject({
      'src/main/java/com/acme/app/App.java': [
        'package com.acme.app;',
        'import com.acme.util.Helper;',
        'import com.acme.only.Cross;',
        'import com.acme.solo.Solo;',
        'public class App {',
        '  public void execute() { Helper.help(); Cross.go(); Solo.run(); }',
        '}',
      ].join('\n') + '\n',
      'src/main/java/com/acme/util/Helper.java': 'package com.acme.util;\npublic class Helper { public static void help() {} }\n',
    })
    const rootB = await writeProject({
      'src/main/java/com/acme/util/Helper.java': 'package com.acme.util;\npublic class Helper { public static void help() {} }\n',
      'src/main/java/com/acme/only/Cross.java': 'package com.acme.only;\npublic class Cross { public static void go() {} }\n',
    })
    const rootC = await writeProject({
      'src/main/java/com/acme/only/Cross.java': 'package com.acme.only;\npublic class Cross { public static void go() {} }\n',
      'src/main/java/com/acme/solo/Solo.java': 'package com.acme.solo;\npublic class Solo { public static void run() {} }\n',
    })
    const { paths } = await run([rootA, rootB, rootC])
    const edges = calls(paths.database)
    expect(edges).toContainEqual({ caller: 'execute', sourceRoot: rootId(rootA), callee: 'help', targetRoot: rootId(rootA) })
    expect(edges).toContainEqual({ caller: 'execute', sourceRoot: rootId(rootA), callee: 'run', targetRoot: rootId(rootC) })
    expect(edges.filter(edge => edge.callee === 'go')).toEqual([])
  })

  it('resolves repeated ReScript opens across roots while refusing cross-root and cross-directory ambiguity', async () => {
    const rootA = await writeProject({
      'src/App.res': [
        'open Helper',
        'open Helper',
        'open Helper.Nested',
        'open Types',
        'open Dup',
        'open Shared',
        'let answer = 1',
      ].join('\n') + '\n',
      'src/Helper.res': 'let greeting = "hello"\n',
    })
    const rootB = await writeProject({
      'src/Types.resi': 'let answer: int\n',
      'src/a/Dup.res': 'let one = 1\n',
      'src/b/Dup.resi': 'let one: int\n',
      'src/Shared.res': 'let shared = 1\n',
    })
    const rootC = await writeProject({
      'src/Shared.res': 'let shared = 2\n',
    })
    const { paths } = await run([rootA, rootB, rootC])
    const imports = query<{ targetRoot: string; targetId: string }>(paths.database, `
      SELECT t.root_id AS targetRoot, t.id AS targetId
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'imports' AND s.root_id = '${rootId(rootA)}' AND s.kind = 'file'
      ORDER BY targetId
    `)
    expect(imports).toHaveLength(2)
    expect(imports).toEqual(expect.arrayContaining([
      { targetRoot: rootId(rootA), targetId: `${rootId(rootA)}:file:src/Helper.res` },
      { targetRoot: rootId(rootB), targetId: `${rootId(rootB)}:file:src/Types.resi` },
    ]))
  })
  it('keeps one global table/column node with null root_id while XML statements stay owned by their root', async () => {
    const rootA = await writeProject({
      'src/main/resources/mapper/UserMapper.xml': [
        '<?xml version="1.0"?>',
        '<mapper namespace="com.acme.mapper.UserMapper">',
        '  <resultMap id="UserMap" type="com.acme.entity.User">',
        '    <id column="id" property="id"/>',
        '    <result column="name" property="name"/>',
        '  </resultMap>',
        '  <select id="findUser" resultMap="UserMap">SELECT id, name FROM t_user WHERE id = #{id}</select>',
        '</mapper>',
      ].join('\n'),
    })
    const rootB = await writeProject({
      'src/main/java/com/acme/mapper/UserMapper.java': [
        'package com.acme.mapper;',
        'public interface UserMapper {',
        '  User findUser(Long id);',
        '}',
      ].join('\n') + '\n',
      'src/main/java/com/acme/entity/User.java': [
        'package com.acme.entity;',
        '@TableName("t_user")',
        'public class User {',
        '  @TableId("id")',
        '  private Long id;',
        '  @TableField("name")',
        '  private String name;',
        '}',
      ].join('\n') + '\n',
    })
    const { paths } = await run([rootA, rootB])
    const table = query<{ id: string; root_id: string | null }>(paths.database, "SELECT id, root_id FROM nodes WHERE id = 'table:default:t_user'")
    const column = query<{ id: string; root_id: string | null }>(paths.database, "SELECT id, root_id FROM nodes WHERE id = 'column:default:t_user.id'")
    expect(table).toEqual([{ id: 'table:default:t_user', root_id: null }])
    expect(column).toEqual([{ id: 'column:default:t_user.id', root_id: null }])
    const statements = query<{ id: string; root_id: string }>(paths.database, "SELECT id, root_id FROM nodes WHERE kind = 'statement' AND name = 'findUser' AND root_id IS NOT NULL ORDER BY root_id")
    expect(statements.some(row => row.root_id === rootId(rootA) && row.id.includes('UserMapper.xml'))).toBe(true)
    const reads = query<{ source: string; target: string }>(paths.database, "SELECT source, target FROM edges WHERE target = 'column:default:t_user.id'")
    expect(reads.some(row => row.source.startsWith(`${rootId(rootA)}:`) && row.source.includes('UserMapper.xml'))).toBe(true)
  })
})
