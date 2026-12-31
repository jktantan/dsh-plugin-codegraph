/**
 * Repository parse-health guard: the plugin indexes its own source tree, so a source file that
 * tree-sitter cannot parse (a raw control byte, a reserved word bound as a local, or a
 * TypeScript-only generic call in a plain JavaScript file) must not reappear as a `parse_error`
 * file issue in this repository's own graph.
 */
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { describe, expect, it } from 'vitest'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { DEFAULT_EXCLUDE } from '../src/index.ts'
import { walkAndExtract } from '../src/walk.ts'
import type { WalkConfig } from '../src/walk.ts'

/** This repository's root, three directories above this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** One seam instance for the whole file: the local backend is stateless. */
const fs = await (async (): Promise<ParseCacheFileSystem> => {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem, {})
  return (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
})()

/** Mirror the extraction bounds of a real self-index, without a parse cache or native addon. */
const SELF_INDEX: WalkConfig = {
  exclude: DEFAULT_EXCLUDE,
  respectGitignore: true,
  skipMinified: true,
  maxFileBytes: 2_000_000,
  maxFiles: 50_000,
  concurrency: 4,
  reuseParsedCache: false,
  cacheVerify: 'stat',
}

describe('repository self-index parse health', () => {
  it('extracts this repository with no parse_error file issues', async () => {
    const result = await walkAndExtract(REPO_ROOT, { ...SELF_INDEX, engine: 'js' }, fs)
    expect(result.engine.actual).toBe('js')
    expect(result.files.length).toBeGreaterThan(0)
    expect(result.issues.filter(issue => issue.reason === 'parse_error')).toEqual([])
  }, 60_000)
})
