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
  const root = await mkdtemp(join(tmpdir(), 'codegraph-layout-'))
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
  it('selects the canonical layout when neither directory exists', async () => {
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

  it('selects the complete legacy layout from an existing .structgraph directory', async () => {
    const root = await workspace({ '.structgraph/structgraph.db': '' })
    const paths = graphPaths(root)
    expect(paths.layout).toBe('legacy')
    expect(paths.directory).toBe(join(root, LEGACY_GRAPH_DIRECTORY))
    expect(paths.database).toBe(join(root, '.structgraph', LEGACY_DATABASE_FILENAME))
    expect(paths.status).toBe(join(root, '.structgraph', 'status.json'))
    expect(paths.failure).toBe(join(root, '.structgraph', 'last-error.json'))
    expect(paths.watchState).toBe(join(root, '.structgraph', 'watch-state.json'))
    expect(paths.cache).toBe(join(root, '.structgraph', 'cache', 'extractions.json'))
    expect(paths.databaseRelative).toBe('.structgraph/structgraph.db')
    expect(paths.statusRelative).toBe('.structgraph/status.json')
    expect(paths.failureRelative).toBe('.structgraph/last-error.json')
    expect(paths.watchStateRelative).toBe('.structgraph/watch-state.json')
    expect(paths.cacheRelative).toBe('.structgraph/cache/extractions.json')
  })

  it('prefers the canonical .codegraph layout when both directories exist', async () => {
    const root = await workspace({ '.structgraph/status.json': '{}', '.codegraph/codegraph.db': '' })
    expect(graphPaths(root).layout).toBe('current')
    expect(graphPaths(root).databaseRelative).toBe('.codegraph/codegraph.db')
  })

  it('selects legacy for an empty .structgraph directory, without falling back to a database', async () => {
    const root = await workspace()
    await mkdir(join(root, '.structgraph'))
    const paths = graphPaths(root)
    expect(paths.layout).toBe('legacy')
    expect(paths.database).toBe(join(root, '.structgraph', 'structgraph.db'))
  })

  it('selects current when .structgraph is a file and .codegraph is a directory', async () => {
    const root = await workspace({ '.structgraph': 'not a directory' })
    await mkdir(join(root, '.codegraph'))
    const paths = graphPaths(root)
    expect(paths.layout).toBe('current')
    expect(paths.database).toBe(join(root, '.codegraph', 'codegraph.db'))
  })
})
