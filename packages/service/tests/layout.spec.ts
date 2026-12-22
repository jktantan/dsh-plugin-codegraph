import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DATABASE_FILENAME,
  EXTRACTION_CACHE_RELATIVE_PATH,
  GRAPH_DIRECTORY,
  INDEX_FAILURE_RELATIVE_PATH,
  INDEX_STATUS_RELATIVE_PATH,
  INDEX_WATCH_STATE_RELATIVE_PATH,
  LEGACY_DATABASE_FILENAME,
  LEGACY_GRAPH_DIRECTORY,
  graphPaths,
} from '../src/layout.ts'

const roots: string[] = []
async function workspace(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'structgraph-layout-'))
  roots.push(root)
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('graphPaths', () => {
  it('selects the current layout when neither directory exists', async () => {
    const root = await workspace()
    const paths = graphPaths(root)
    expect(paths.layout).toBe('current')
    expect(paths.directoryName).toBe(GRAPH_DIRECTORY)
    expect(paths.directory).toBe(join(root, GRAPH_DIRECTORY))
    expect(paths.database).toBe(join(root, GRAPH_DIRECTORY, DATABASE_FILENAME))
    expect(paths.databaseRelative).toBe(`${GRAPH_DIRECTORY}/${DATABASE_FILENAME}`)
    expect(paths.statusRelative).toBe(INDEX_STATUS_RELATIVE_PATH)
    expect(paths.failureRelative).toBe(INDEX_FAILURE_RELATIVE_PATH)
    expect(paths.watchStateRelative).toBe(INDEX_WATCH_STATE_RELATIVE_PATH)
    expect(paths.cacheRelative).toBe(EXTRACTION_CACHE_RELATIVE_PATH)
    expect(paths.status).toBe(join(root, INDEX_STATUS_RELATIVE_PATH))
    expect(paths.failure).toBe(join(root, INDEX_FAILURE_RELATIVE_PATH))
    expect(paths.watchState).toBe(join(root, INDEX_WATCH_STATE_RELATIVE_PATH))
    expect(paths.cache).toBe(join(root, EXTRACTION_CACHE_RELATIVE_PATH))
  })

  it('selects the complete legacy layout from an existing .codegraph directory', async () => {
    const root = await workspace({ '.codegraph/codegraph.db': '' })
    const paths = graphPaths(root)
    expect(paths.layout).toBe('legacy')
    expect(paths.directory).toBe(join(root, LEGACY_GRAPH_DIRECTORY))
    expect(paths.database).toBe(join(root, '.codegraph', LEGACY_DATABASE_FILENAME))
    expect(paths.status).toBe(join(root, '.codegraph', 'status.json'))
    expect(paths.failure).toBe(join(root, '.codegraph', 'last-error.json'))
    expect(paths.watchState).toBe(join(root, '.codegraph', 'watch-state.json'))
    expect(paths.cache).toBe(join(root, '.codegraph', 'cache', 'extractions.json'))
    expect(paths.databaseRelative).toBe('.codegraph/codegraph.db')
    expect(paths.statusRelative).toBe('.codegraph/status.json')
    expect(paths.failureRelative).toBe('.codegraph/last-error.json')
    expect(paths.watchStateRelative).toBe('.codegraph/watch-state.json')
    expect(paths.cacheRelative).toBe('.codegraph/cache/extractions.json')
  })

  it('keeps the legacy layout even when the new directory also exists', async () => {
    const root = await workspace({ '.codegraph/status.json': '{}', '.structgraph/structgraph.db': '' })
    expect(graphPaths(root).layout).toBe('legacy')
    expect(graphPaths(root).databaseRelative).toBe('.codegraph/codegraph.db')
  })

  it('selects legacy for an empty .codegraph directory, without falling back to a database', async () => {
    const root = await workspace()
    await mkdir(join(root, '.codegraph'))
    const paths = graphPaths(root)
    expect(paths.layout).toBe('legacy')
    expect(paths.database).toBe(join(root, '.codegraph', 'codegraph.db'))
  })

  it('selects current when .codegraph is a file and only .structgraph is a directory', async () => {
    const root = await workspace({ '.codegraph': 'not a directory' })
    await mkdir(join(root, '.structgraph'))
    const paths = graphPaths(root)
    expect(paths.layout).toBe('current')
    expect(paths.database).toBe(join(root, '.structgraph', 'structgraph.db'))
  })
})
