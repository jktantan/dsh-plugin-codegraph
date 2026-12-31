import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { writeParseCache } from '../src/cache.ts'
import type { ParseCacheFileSystem } from '../src/cache.ts'
import { walkAndExtract } from '../src/walk.ts'
import { writeProject } from './fixture.ts'

const ctx = new Context()
await ctx.plugin(LocalFileSystem, {})
const fs = (ctx as Context & { readonly fs: ParseCacheFileSystem }).fs
const CONFIG = {
  exclude: ['node_modules', '.git'], respectGitignore: true, skipMinified: true,
  maxFileBytes: 2_000_000, maxFiles: 50_000, concurrency: 4,
  engine: 'js' as const, reuseParsedCache: false, cacheVerify: 'stat' as const,
}

describe('R29 walk auxiliary source retention', () => {
  it('keeps the complete Java source alongside SQL/XML after a fresh candidate shares its text', async () => {
    const java = 'package demo;\n/** Mapper */\npublic class Main { void run() {} }\n'
    const sql = 'select id from main;\n'
    const xml = '<mapper namespace="demo.Main"><select id="one">select 1</select></mapper>\n'
    const root = await writeProject({
      'src/Main.java': java, 'src/query.sql': sql, 'src/mapper.xml': xml, 'src/index.ts': 'export const main = 1\n',
    })
    const walked = await walkAndExtract(root, CONFIG, fs)
    expect(walked.files.map(file => file.path).sort()).toEqual(['src/Main.java', 'src/index.ts'])
    expect(walked.auxiliarySources.filter(source => source.language !== 'java').map(source => source.path)).toEqual(['src/mapper.xml', 'src/query.sql'])
    expect(walked.auxiliarySources.find(source => source.path === 'src/Main.java')).toEqual({ path: 'src/Main.java', language: 'java', text: java })
  })

  it('reads cached Java auxiliary text directly when the candidate did not need a fresh read', async () => {
    const java = 'package demo;\npublic class CachedMain { void run() {} }\n'
    const root = await writeProject({ 'src/CachedMain.java': java, 'src/data.sql': 'select * from cached_main;\n' })
    const reuse = { ...CONFIG, reuseParsedCache: true }
    const first = await walkAndExtract(root, reuse, fs)
    await writeParseCache(fs, root, first.files)
    const target = join(root, 'src/CachedMain.java')
    const before = await import('node:fs/promises').then(({ stat }) => stat(target))
    const second = await walkAndExtract(root, reuse, fs)
    expect(second.filesReused).toBe(1)
    expect(second.files.find(file => file.path === 'src/CachedMain.java')?.modifiedAt).toBe(before.mtimeMs)
    expect(second.auxiliarySources.map(source => source.path)).toEqual(['src/CachedMain.java', 'src/data.sql'])
    expect(second.auxiliarySources.find(source => source.path === 'src/CachedMain.java')?.text).toBe(java)
  })
})
