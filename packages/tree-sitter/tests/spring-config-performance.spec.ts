// Correctness and scale coverage only, not a performance gate: assertions in this file are
// counts and graph invariants, never wall-clock thresholds. The historical filename is kept
// for references; timing measurements belong to scripts/bench/run.mjs (R18).
import { rm } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph, { normalizeRootPath, rootId, rootLabels } from '@jktantan/dsh-plugin-codegraph-service'
import type { CodegraphConfigResult } from '@jktantan/dsh-plugin-codegraph-service'
import * as CodegraphTreeSitter from '../src/index.ts'
import { LANGUAGE_TABLE, languageFor } from '../src/languages.ts'
import { discoverSpringConfig } from '../src/spring-config-discovery.ts'
import { walkAndExtract } from '../src/walk.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { workspaceStore, writeProject } from './fixture.ts'

const WALK = {
  exclude: ['node_modules', '.git'],
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat' as const,
}

function keys(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}.k${index}`)
}

const GROUP_COUNT = 6
const GROUP_WIDTH = 6
const GROUP_KEYS = 60
const LEAF_KEYS = 80
const LEAF_COUNT = GROUP_COUNT * GROUP_WIDTH
const leafKeys = Array.from({ length: LEAF_COUNT }, (_, index) => keys(`app.leaf${index}`, LEAF_KEYS))

function leafPath(group: number, slot: number): string {
  return `src/main/resources/leaf-${group}-${slot}.yml`
}

function groupPath(group: number): string {
  return `src/main/resources/group-${group}.yml`
}

function fixtureFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  const root = [
    'spring.config.import:',
    ...Array.from({ length: GROUP_COUNT }, (_, group) => `  - optional:file:${groupPath(group)}`),
    ...keys('app.root', 100).map((key, index) => `${key}: root-${index}`),
  ].join('\n')
  files['src/main/resources/application.yml'] = root
  for (let group = 0; group < GROUP_COUNT; group++) {
    files[groupPath(group)] = [
      'spring.config.import:',
      ...Array.from({ length: GROUP_WIDTH }, (_, slot) => `  - optional:file:${leafPath(group, slot)}`),
      ...keys(`app.group${group}`, GROUP_KEYS).map((key, index) => `${key}: group-${group}-${index}`),
    ].join('\n')
    for (let slot = 0; slot < GROUP_WIDTH; slot++) {
      const leaf = group * GROUP_WIDTH + slot
      const keysForLeaf = leafKeys[leaf]!
      if (leaf === 0) {
        files[leafPath(group, slot)] = [
          'spring.config.activate.on-profile: dev',
          ...keysForLeaf.slice(0, 40).map((key, index) => `${key}: doc0-${index}`),
          '---',
          ...keysForLeaf.slice(40).map((key, index) => `${key}: doc1-${index}`),
        ].join('\n')
      } else if (leaf === 1) {
        files[leafPath(group, slot)] = [
          ...keysForLeaf.map((key, index) => `${key}: leaf-${index}`),
          '"dot.key": unsupported',
        ].join('\n')
      } else {
        files[leafPath(group, slot)] = keysForLeaf
          .map((key, index) => `${key}: leaf-${index}`).join('\n')
      }
    }
  }
  const allLeafKeys = leafKeys.flat()
  const valueKeys = allLeafKeys.slice(0, 300)
  for (let fileIndex = 0; fileIndex < 3; fileIndex++) {
    const methods: string[] = []
    for (let local = 0; local < 100; local++) {
      const index = fileIndex * 100 + local
      methods.push(`  @Value("\${${valueKeys[index]}}")`, `  public void v${String(index).padStart(3, '0')}(String value) {}`)
    }
    files[`src/main/java/perf/Perf${fileIndex}.java`] = [
      'package perf;',
      'import org.springframework.beans.factory.annotation.Value;',
      `public class Perf${fileIndex} {`,
      ...methods,
      '}',
    ].join('\n')
  }
  const unmatched: string[] = []
  for (let index = 0; index < 10; index++) {
    unmatched.push(`  @Value("\${app.missing.k${index}}")`, `  public void u${index}(String value) {}`)
  }
  files['src/main/java/perf/Missing.java'] = [
    'package perf;',
    'import org.springframework.beans.factory.annotation.Value;',
    'public class Missing {',
    ...unmatched,
    '}',
  ].join('\n')
  files['src/main/java/perf/Leaf2Props.java'] = [
    'package perf;',
    'import org.springframework.boot.context.properties.ConfigurationProperties;',
    '@ConfigurationProperties(prefix = "app.leaf2")',
    'public class Leaf2Props {',
    '  private String k0;',
    '  public String getK0() { return k0; }',
    '}',
  ].join('\n')
  return files
}

function bindingShape(result: CodegraphConfigResult) {
  return {
    sources: result.sources,
    keys: result.keys.map(entry => ({
      key: entry.key,
      definitions: entry.definitions,
      bindings: entry.bindings.map(binding => ({
        source: binding.source.id,
        filePath: binding.filePath,
        line: binding.line,
        column: binding.column,
        bindingKind: binding.bindingKind,
        match: binding.match,
        lookup: binding.lookup,
      })),
    })),
    unmatchedReferences: result.unmatchedReferences.map(reference => ({
      source: reference.source.id,
      filePath: reference.filePath,
      line: reference.line,
      column: reference.column,
      bindingKind: reference.bindingKind,
      lookup: reference.lookup,
    })),
    gaps: result.gaps,
  }
}

describe('Spring configuration scale and correctness envelope (not a performance gate)', () => {
  it('S-01 indexes the 43-source / 3,340-key fixture with 380 bindings and keeps it stable across refresh', async () => {
    const root = await writeProject(fixtureFiles())
    const store = await workspaceStore()
    const ctx = new Context()
    try {
      await ctx.plugin(Codegraph, { workspaceStoreDir: store })
      await ctx.plugin(LocalFileSystem, {})
      await ctx.plugin(CodegraphTreeSitter, { watch: false })
      const first = await ctx.codegraph.index(root)
      expect(first.filesIndexed).toBe(5)
      const CodegraphSqlite = await import('../../sqlite/src/index.ts')
      await ctx.plugin(CodegraphSqlite)

      const queryConfig = async (limit: number) => {
        const result = await ctx.codegraph.query({ operation: 'config', projectRoot: root, limit })
        expect(result.kind).toBe('config')
        return result
      }

      const files = await ctx.codegraph.query({ operation: 'files', projectRoot: root, pattern: '*.yml', limit: 50 })
      expect(files.kind).toBe('files')
      expect(files.files).toEqual([])
      expect(files.total).toBe(0)

      const config = await queryConfig(5000)
      expect(config).toMatchObject({
        available: true,
        coverage: 'partial',
        totalSources: 43,
        totalKeys: 3340,
        totalUnmatchedReferences: 10,
        totalGaps: 1,
        truncated: false,
        sourcesTruncated: false,
        unmatchedReferencesTruncated: false,
        gapsTruncated: false,
      })
      expect(config.keys.reduce((sum, entry) => sum + entry.bindings.length, 0)).toBe(380)
      expect(config.keys).toHaveLength(3340)
      expect(config.gaps.map(gap => gap.kind)).toEqual(['yaml_unsupported_construct'])
      expect(config.gaps[0]?.filePath).toBe(leafPath(0, 1))
      expect(config.unmatchedReferences.map(reference => reference.lookup).sort()).toEqual(
        Array.from({ length: 10 }, (_, index) => `app.missing.k${index}`).sort(),
      )
      expect(config.keys.map(entry => entry.key)).toEqual([...config.keys.map(entry => entry.key)].sort())

      const leaf0k0 = config.keys.find(entry => entry.key === 'app.leaf0.k0')!
      const expectedRootId = rootId(root)
      const expectedRootLabel = rootLabels([{ rootId: expectedRootId, path: normalizeRootPath(root) }]).get(expectedRootId)
      expect(leaf0k0.definitions).toEqual([{
        rootId: expectedRootId,
        rootLabel: expectedRootLabel,
        filePath: leafPath(0, 0),
        line: 2,
        column: 0,
        document: 0,
        onProfile: ['dev'],
      }])
      expect(leaf0k0.bindings.map(binding => binding.source.name)).toEqual(['v000'])
      const leaf0k40 = config.keys.find(entry => entry.key === 'app.leaf0.k40')!
      expect(leaf0k40.definitions).toEqual([{
        rootId: expectedRootId,
        rootLabel: expectedRootLabel,
        filePath: leafPath(0, 0),
        line: 43,
        column: 0,
        document: 1,
      }])

      const bounded = await queryConfig(5)
      expect(bounded).toMatchObject({
        totalKeys: 3340,
        totalSources: 43,
        totalUnmatchedReferences: 10,
        totalGaps: 1,
        truncated: true,
        sourcesTruncated: true,
        unmatchedReferencesTruncated: true,
        gapsTruncated: false,
      })
      expect(bounded.keys).toHaveLength(5)
      expect(bounded.sources).toHaveLength(5)
      expect(bounded.unmatchedReferences).toHaveLength(5)
      expect(bounded.gaps).toHaveLength(1)

      const search = await ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'app.root.k0', limit: 20 })
      expect(search.nodes.some(node => node.kind === 'config_key' && node.name === 'app.root.k0')).toBe(true)
      const node = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'app.leaf0.k0', limit: 50 })
      expect(node.node).toMatchObject({ kind: 'config_key', name: 'app.leaf0.k0', language: 'yaml' })
      expect(node.incoming.map(relation => relation.node.name)).toContain('v000')
      const impact = await ctx.codegraph.query({
        operation: 'impact', projectRoot: root, symbol: 'app.leaf2.k0', depth: 4, limit: 100,
      })
      const reached = impact.entries.map(entry => `${entry.node.kind}:${entry.node.name}`)
      expect(reached).toEqual(expect.arrayContaining(['method:v160', 'class:Leaf2Props']))

      const second = await ctx.codegraph.index(root)
      expect(second.nodeCount).toBe(first.nodeCount)
      expect(second.edgeCount).toBe(first.edgeCount)
      expect(second.filesIndexed).toBe(5)
      const after = await queryConfig(5000)
      expect(bindingShape(after)).toEqual(bindingShape(config))

      const limited = await discoverSpringConfig(root, { limits: { maxSources: 2 } })
      expect(limited.sources).toHaveLength(2)
      expect(limited.sources.map(source => source.path).sort()).toEqual([
        groupPath(0),
        'src/main/resources/application.yml',
      ].sort())
      expect(limited.definitions).toHaveLength(160)
      expect(limited.gaps.filter(gap => gap.kind === 'config_limit_exceeded')).toHaveLength(1)
      expect(limited.gaps[0]).toMatchObject({ kind: 'config_limit_exceeded' })
      expect(limited.sources.find(source => source.path === 'src/main/resources/application.yml')?.status).toBe('partial')
      expect(limited.sources.find(source => source.path === groupPath(0))?.status).toBe('indexed')
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(store, { recursive: true, force: true })
    }
  })

  it('S-01 keeps YAML and XML out of LANGUAGE_TABLE and the generic walk while XML stays an auxiliary source', async () => {
    for (const extension of ['.yaml', '.yml', '.xml']) {
      expect(languageFor(extension)).toBeUndefined()
      expect(LANGUAGE_TABLE.flatMap(spec => spec.extensions)).not.toContain(extension)
    }
    const root = await writeProject({
      'src/app.ts': 'export const value = 1\n',
      'src/Service.java': 'package p; class Service { }\n',
      'src/application.yml': 'app:\n  x: 1\n',
      'src/application.yaml': 'app:\n  y: 1\n',
      'pom.xml': '<project></project>\n',
      'src/mapper.xml': '<mapper namespace="a"></mapper>\n',
    })
    const ctx = new Context()
    try {
      await ctx.plugin(LocalFileSystem, {})
      const fs = (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
      const walk = await walkAndExtract(root, WALK, fs)
      expect(walk.files.map(file => file.path).sort()).toEqual(['src/Service.java', 'src/app.ts'])
      expect(walk.auxiliarySources?.map(source => source.path).sort()).toEqual(['src/Service.java', 'src/mapper.xml'])
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
