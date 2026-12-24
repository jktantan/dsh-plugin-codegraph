import { describe, expect, it } from 'vitest'
import { loadPathAliases } from '../src/tsconfig-paths.ts'
import { writeProject } from './fixture.ts'

describe('loadPathAliases', () => {
  it('returns no aliases when neither tsconfig.json nor jsconfig.json exists', async () => {
    const root = await writeProject({ 'src/a.ts': 'export const a = 1\n' })
    expect(loadPathAliases(root)).toEqual([])
  })

  it('loads paths and baseUrl from JSONC tsconfig, dropping targets outside the workspace', async () => {
    const root = await writeProject({
      'tsconfig.json': [
        '{',
        '  // line comment',
        '  "compilerOptions": {',
        '    /* block comment */',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@/*": ["src/*"],',
        '      "@config": ["src/config.ts"],',
        '      "@out": ["../outside/*", "."],',
        '      "@note": ["src/a\\\"b/*"]',
        '    },',
        '  },',
        '}',
      ].join('\n'),
      'src/a.ts': 'export const a = 1\n',
    })
    expect(loadPathAliases(root)).toEqual([
      { pattern: '@/*', targets: ['src/*'] },
      { pattern: '@config', targets: ['src/config.ts'] },
      { pattern: '@note', targets: ['src/a"b/*'] },
    ])
  })

  it('falls back to jsconfig.json, honours baseUrl, and tolerates invalid or path-less configs', async () => {
    const js = await writeProject({
      'jsconfig.json': '{"compilerOptions":{"baseUrl":"src","paths":{"~/*":["lib/*"]}}}',
      'src/a.js': 'export const a = 1\n',
    })
    expect(loadPathAliases(js)).toEqual([{ pattern: '~/*', targets: ['src/lib/*'] }])
    const noBaseUrl = await writeProject({
      'tsconfig.json': '{"compilerOptions":{"paths":{"#/*":["src/*"]}}}',
    })
    expect(loadPathAliases(noBaseUrl)).toEqual([{ pattern: '#/*', targets: ['src/*'] }])
    const noPaths = await writeProject({ 'tsconfig.json': '{"compilerOptions":{"strict":true}}' })
    expect(loadPathAliases(noPaths)).toEqual([])
    const invalid = await writeProject({ 'tsconfig.json': '{ not json' })
    expect(loadPathAliases(invalid)).toEqual([])
    const unclosedComment = await writeProject({ 'tsconfig.json': '{"compilerOptions":{/* unclosed' })
    expect(loadPathAliases(unclosedComment)).toEqual([])
  })

  it('follows relative extends chains, lets the child replace paths, and resolves baseUrl from its declaring config', async () => {
    const root = await writeProject({
      'configs/base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["src/*"],"@drop/*":["outside/*"]}}}',
      'configs/mid.json': '{"extends":"./base","compilerOptions":{"paths":{"~/*":["lib/*"]}}}',
      'tsconfig.json': '{"extends":"./configs/mid.json"}',
      'lib/a.ts': 'export const a = 1\n',
    })
    expect(loadPathAliases(root)).toEqual([{ pattern: '~/*', targets: ['lib/*'] }])
  })

  it('follows absolute extends paths and installed package extends, including exports-hidden fallback', async () => {
    const absoluteRoot = await writeProject({
      'configs/base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["src/*"]}}}',
      'src/a.ts': 'export const a = 1\n',
    })
    const { writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    await writeFile(join(absoluteRoot, 'tsconfig.json'), JSON.stringify({ extends: join(absoluteRoot, 'configs/base.json') }))
    expect(loadPathAliases(absoluteRoot)).toEqual([{ pattern: '@/*', targets: ['src/*'] }])

    const packageRoot = await writeProject({
      'node_modules/shared-config/package.json': '{"name":"shared-config","version":"1.0.0","main":"index.js"}',
      'node_modules/shared-config/index.js': '',
      'node_modules/shared-config/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["../../src/*"]}}}',
      'node_modules/hidden/package.json': '{"name":"hidden","version":"1.0.0","exports":{".":"./index.js"}}',
      'node_modules/hidden/index.js': '',
      'node_modules/hidden/tsconfig.json': '{"compilerOptions":{"paths":{"!/*":["../../src/*"]}}}',
      'tsconfig.json': '{"extends":["shared-config/tsconfig.json","hidden/tsconfig.json"]}',
      'src/a.ts': 'export const a = 1\n',
    })
    expect(loadPathAliases(packageRoot)).toEqual([{ pattern: '!/*', targets: ['src/*'] }])
  })

  it('terminates cyclic extends chains and ignores missing or invalid parents', async () => {
    const cyclic = await writeProject({
      'tsconfig.json': '{"extends":"./a.json"}',
      'a.json': '{"extends":"./b.json","compilerOptions":{"paths":{"@/*":["src/*"]}}}',
      'b.json': '{"extends":"./a.json"}',
      'src/a.ts': 'export const a = 1\n',
    })
    expect(loadPathAliases(cyclic)).toEqual([{ pattern: '@/*', targets: ['src/*'] }])
    const broken = await writeProject({
      'tsconfig.json': '{"extends":["./missing","./broken.json"],"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
      'broken.json': '{ bad',
      'src/a.ts': 'export const a = 1\n',
    })
    expect(loadPathAliases(broken)).toEqual([{ pattern: '@/*', targets: ['src/*'] }])
  })
})

