import { describe, expect, it } from 'vitest'
import {
  collectWorkspaceChanged,
  collectWorkspaceReview,
} from '../src/changed-files.ts'
import type { GitSpawnPort, GitSpawnSpec } from '../src/changed-files.ts'

interface Script {
  readonly diff?: string
  readonly untracked?: string
  readonly fail?: boolean
}

function gitPort(scripts: Readonly<Record<string, Script>>, failRoots: readonly string[] = []): GitSpawnPort & { readonly specs: GitSpawnSpec[] } {
  const specs: GitSpawnSpec[] = []
  const failed = new Set(failRoots)
  return {
    specs,
    spawn(spec: GitSpawnSpec) {
      specs.push(spec)
      const script = scripts[spec.cwd]
      const isUntracked = spec.argv.includes('ls-files')
      const ok = script !== undefined && script.fail !== true && !failed.has(spec.cwd)
      const text = ok ? (isUntracked ? script.untracked ?? '' : script.diff ?? '') : ''
      return {
        done: Promise.resolve({ exitCode: ok ? 0 : 1, signal: null }),
        collected: { stdout: { readFrom: () => ({ text, lossy: false }) } },
      }
    },
  }
}

describe('collectWorkspaceChanged', () => {
  it('keeps only paths owned by each root and removes nested-root prefixes', async () => {
    const roots = [
      { rootId: 'a', rootLabel: 'Repo', path: '/repo' },
      { rootId: 'b', rootLabel: 'Pkg', path: '/repo/pkg' },
      { rootId: 'd', rootLabel: 'Deep', path: '/repo/pkg/deep' },
      { rootId: 'other', rootLabel: 'Other', path: '/repo-other' },
      { rootId: 'a', rootLabel: 'Duplicate id', path: '/repo/dup' },
      { rootId: 'short', rootLabel: 'Short', path: '/re' },
    ]
    const port = gitPort({
      '/repo': {
        diff: [
          'nested.txt', 'keep.ts', 'pkg', 'pkg/inner.ts', './keep.ts', 'win\\file.ts', 'dir/', '/',
          'pkg-other.ts', 'dup/x.ts', 'same-prefix-extra',
        ].join('\0') + '\0',
        untracked: ['pkg/untracked.ts', 'keep.ts', './', 'extra/', 'pkg/deep/d.ts'].join('\0') + '\0',
      },
      '/repo/pkg': {
        diff: ['inner.ts', 'deep', 'deep/d.ts', 'deep-other.ts', 'sub.ts', './sub.ts'].join('\0') + '\0',
        untracked: ['deep/u.ts', 'deep/leaf/l.ts', './deep/x.ts', ''].join('\0'),
      },
      '/repo/pkg/deep': { diff: 'd.ts\0', untracked: './d2.ts\0' },
      '/repo-other': { diff: 'other.ts\0', untracked: '' },
      '/repo/dup': { diff: 'dup-own.ts\0', untracked: '' },
    }, ['/re'])
    const result = await collectWorkspaceChanged(port, roots)
    expect(result).toHaveLength(6)
    const expectedA = ['dir', 'extra', 'keep.ts', 'nested.txt', 'pkg-other.ts', 'same-prefix-extra', 'win/file.ts', 'dup/x.ts']
      .sort((a, b) => a.localeCompare(b, 'en'))
    expect(result[0]).toEqual({ rootId: 'a', rootLabel: 'Repo', path: '/repo', available: true, files: expectedA })
    const expectedB = ['inner.ts', 'sub.ts', 'deep-other.ts'].sort((a, b) => a.localeCompare(b, 'en'))
    expect(result[1]).toEqual({ rootId: 'b', rootLabel: 'Pkg', path: '/repo/pkg', available: true, files: expectedB })
    expect(result[2]).toMatchObject({ rootId: 'd', available: true, files: ['d.ts', 'd2.ts'] })
    expect(result[3]).toMatchObject({ rootId: 'other', available: true, files: ['other.ts'] })
    expect(result[4]).toMatchObject({ rootId: 'a', path: '/repo/dup', available: true, files: ['dup-own.ts'] })
    expect(result[5]).toEqual({ rootId: 'short', rootLabel: 'Short', path: '/re', available: false, reason: 'git_unavailable', files: [] })
    // One diff plus one untracked listing per available root; the failed root stops after the diff query.
    expect(port.specs.filter(spec => spec.cwd === '/re')).toHaveLength(1)
  })

  it('handles trailing-slash roots and nested prefixes with trailing slashes', async () => {
    const roots = [
      { rootId: 't', rootLabel: 'Trailing', path: '/repo/pkg/' },
      { rootId: 's', rootLabel: 'Sub', path: '/repo/pkg/sub' },
      { rootId: 'sib', rootLabel: 'Sibling', path: '/repo-other-extra' },
    ]
    const port = gitPort({
      '/repo/pkg/': {
        diff: ['sub', 'sub/a.ts', 'subway.ts', 'own.ts', './'].join('\0') + '\0',
        untracked: 'sub/untracked.ts\0own-untracked.ts\0',
      },
      '/repo/pkg/sub': { diff: 'a.ts\0', untracked: 'b.ts\0' },
      '/repo-other-extra': { diff: 'other.ts\0', untracked: '' },
    })
    const result = await collectWorkspaceChanged(port, roots)
    expect(result).toEqual([
      { rootId: 't', rootLabel: 'Trailing', path: '/repo/pkg/', available: true, files: ['own-untracked.ts', 'own.ts', 'subway.ts'].sort((a, b) => a.localeCompare(b, 'en')) },
      { rootId: 's', rootLabel: 'Sub', path: '/repo/pkg/sub', available: true, files: ['a.ts', 'b.ts'] },
      { rootId: 'sib', rootLabel: 'Sibling', path: '/repo-other-extra', available: true, files: ['other.ts'] },
    ])
  })
})

describe('collectWorkspaceReview', () => {
  it('normalizes and filters files, hunks, skipped and untracked per root', async () => {
    const roots = [
      { rootId: 'a', rootLabel: 'Repo', path: '/repo' },
      { rootId: 'b', rootLabel: 'Pkg', path: '/repo/pkg' },
      { rootId: 'd', rootLabel: 'Deep', path: '/repo/pkg/deep' },
      { rootId: 'gone', rootLabel: 'Unavailable', path: '/repo/fail' },
    ]
    const diffA = [
      'diff --git a/keep.ts b/keep.ts',
      '--- a/keep.ts',
      '+++ b/keep.ts',
      '@@ -2,0 +3,2 @@',
      '@@ -5 +6 @@',
      'diff --git a/pkg/inner.ts b/pkg/inner.ts',
      '--- a/pkg/inner.ts',
      '+++ b/pkg/inner.ts',
      '@@ -1 +1 @@',
      'diff --git a/pkg/deep/d.ts b/pkg/deep/d.ts',
      '--- a/pkg/deep/d.ts',
      '+++ b/pkg/deep/d.ts',
      '@@ -1 +1 @@',
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      'diff --git a/pkg/gone.ts b/pkg/gone.ts',
      '--- a/pkg/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      'diff --git a/pkg-other.ts b/pkg-other.ts',
      '--- a/pkg-other.ts',
      '+++ b/pkg-other.ts',
      '@@ -1 +1 @@',
      'diff --git a/win\\old.ts b/win\\new.ts',
      'rename from win\\old.ts',
      'rename to win\\new.ts',
      'diff --git a/pkg/blob.bin b/pkg/blob.bin',
      'Binary files a/pkg/blob.bin and b/pkg/blob.bin differ',
      'diff --git a/win\\review.ts b/win\\review.ts',
      '--- a/win\\review.ts',
      '+++ b/win\\review.ts',
      '@@ -4 +4 @@',
    ].join('\n')
    const diffB = [
      'diff --git a/keepB.ts b/keepB.ts',
      '--- a/keepB.ts',
      '+++ b/keepB.ts',
      '@@ -1 +1 @@',
      'diff --git a/deep/x.ts b/deep/x.ts',
      '--- a/deep/x.ts',
      '+++ b/deep/x.ts',
      '@@ -1 +1 @@',
    ].join('\n')
    const port = gitPort({
      '/repo': {
        diff: diffA,
        untracked: ['pkg/u.ts', './', 'extra/', 'pkg-extra.ts', 'pkg/deep/u.ts'].join('\0') + '\0',
      },
      '/repo/pkg': {
        diff: diffB,
        untracked: ['deep/u.ts', 'b-u.ts', 'deep/leaf/u.ts'].join('\0') + '\0',
      },
      '/repo/pkg/deep': { diff: '', untracked: 'deep-u.ts\0' },
    }, ['/repo/fail'])
    const result = await collectWorkspaceReview(port, roots)
    expect(result).toHaveLength(4)
    const a = result[0]!
    expect(a).toMatchObject({ rootId: 'a', rootLabel: 'Repo', path: '/repo', available: true })
    expect(a.review?.files.map(file => file.path)).toEqual(['keep.ts', 'pkg-other.ts', 'win/review.ts'])
    expect(a.review?.files[0]?.spans).toEqual([{ start: 3, end: 4 }, { start: 6, end: 6 }])
    expect(a.review?.hunks.map(hunk => [hunk.path, hunk.newStart, hunk.newLines])).toEqual([
      ['keep.ts', 3, 2], ['keep.ts', 6, 1], ['pkg-other.ts', 1, 1], ['win/review.ts', 4, 1],
    ])
    expect(a.review?.skipped).toEqual([
      { path: 'gone.ts', reason: 'deleted' },
      { path: 'win/new.ts', reason: 'rename' },
    ])
    expect(a.review?.untracked).toEqual(['extra', 'pkg-extra.ts'])

    const b = result[1]!
    expect(b).toMatchObject({ rootId: 'b', rootLabel: 'Pkg', path: '/repo/pkg', available: true })
    expect(b.review?.files.map(file => file.path)).toEqual(['keepB.ts'])
    expect(b.review?.hunks.map(hunk => hunk.path)).toEqual(['keepB.ts'])
    expect(b.review?.skipped).toEqual([])
    expect(b.review?.untracked).toEqual(['b-u.ts'])

    expect(result[2]).toMatchObject({ rootId: 'd', available: true })
    expect(result[2]?.review).toEqual({ files: [], hunks: [], skipped: [], untracked: ['deep-u.ts'] })
    expect(result[3]).toEqual({ rootId: 'gone', rootLabel: 'Unavailable', path: '/repo/fail', available: false, reason: 'git_unavailable' })
    expect(port.specs.filter(spec => spec.cwd === '/repo/fail')).toHaveLength(1)
  })

  it('handles trailing-slash roots and nested prefixes with trailing slashes', async () => {
    const roots = [
      { rootId: 't', rootLabel: 'Trailing', path: '/repo/pkg/' },
      { rootId: 's', rootLabel: 'Sub', path: '/repo/pkg/sub' },
    ]
    const diffT = [
      'diff --git a/own.ts b/own.ts',
      '--- a/own.ts',
      '+++ b/own.ts',
      '@@ -1 +1 @@',
      'diff --git a/sub/a.ts b/sub/a.ts',
      '--- a/sub/a.ts',
      '+++ b/sub/a.ts',
      '@@ -1 +1 @@',
    ].join('\n')
    const port = gitPort({
      '/repo/pkg/': { diff: diffT, untracked: 'sub/u.ts\0own-u.ts\0' },
      '/repo/pkg/sub': { diff: '', untracked: 's.ts\0' },
    })
    const result = await collectWorkspaceReview(port, roots)
    expect(result[0]).toMatchObject({ rootId: 't', available: true })
    expect(result[0]?.review?.files.map(file => file.path)).toEqual(['own.ts'])
    expect(result[0]?.review?.hunks.map(hunk => hunk.path)).toEqual(['own.ts'])
    expect(result[0]?.review?.untracked).toEqual(['own-u.ts'])
    expect(result[1]).toMatchObject({ rootId: 's', available: true })
    expect(result[1]?.review?.untracked).toEqual(['s.ts'])
  })
})
