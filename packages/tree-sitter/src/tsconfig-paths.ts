import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** One compilerOptions.paths entry with targets already normalised to workspace-relative POSIX paths. */
export interface PathAlias {
  readonly pattern: string
  readonly targets: readonly string[]
}

/** One compilerOptions.paths entry with absolute target paths (multi-root resolution). */
export interface AbsolutePathAlias {
  readonly pattern: string
  readonly targets: readonly string[]
}

interface RawConfig {
  readonly extends?: string | readonly string[]
  readonly compilerOptions?: {
    readonly baseUrl?: string
    readonly paths?: Record<string, readonly string[]>
  }
}

interface ConfigLayer {
  readonly dir: string
  readonly baseUrl?: string
  readonly paths?: Record<string, readonly string[]>
}

/** Strip // and /* *\/ comments and trailing commas from a tsconfig-style JSONC document. */
function stripJsonc(text: string): string {
  let out = ''
  let index = 0
  let inString = false
  while (index < text.length) {
    const ch = text[index]
    const next = text[index + 1]
    if (inString) {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        index += 2
        continue
      }
      if (ch === '"') inString = false
      index += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      index += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    out += ch
    index += 1
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function readConfig(file: string): RawConfig | undefined {
  try {
    return JSON.parse(stripJsonc(readFileSync(file, 'utf8'))) as RawConfig
  } catch {
    return undefined
  }
}

/** Resolve one `extends` specifier: a relative/absolute JSON file or an installed package path. */
function resolveExtendsFile(specifier: string, fromDir: string): string | undefined {
  if (specifier.startsWith('.') || isAbsolute(specifier)) {
    const base = resolve(fromDir, specifier)
    return [base, `${base}.json`].find(candidate => existsSync(candidate))
  }
  const require = createRequire(join(fromDir, 'tsconfig.json'))
  try {
    return require.resolve(specifier)
  } catch {
    // Fall through to direct node_modules paths for packages whose exports map hides this file.
  }
  const direct = join(fromDir, 'node_modules', specifier)
  return [direct, `${direct}.json`].find(candidate => existsSync(candidate))
}

/**
 * Load one config and its `extends` ancestors in evaluation order (base first, child last), skipping
 * already-visited files so a cyclic `extends` chain terminates instead of recursing forever.
 */
function loadLayers(file: string, visited: Set<string>, layers: ConfigLayer[]): void {
  const absolute = resolve(file)
  if (visited.has(absolute)) return
  visited.add(absolute)
  const config = readConfig(absolute)
  if (config === undefined) return
  const dir = dirname(absolute)
  const extended = config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends]
  for (const specifier of extended) {
    const parent = resolveExtendsFile(specifier, dir)
    if (parent !== undefined) loadLayers(parent, visited, layers)
  }
  const options = config.compilerOptions
  layers.push({
    dir,
    ...(options?.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options?.paths === undefined ? {} : { paths: options.paths }),
  })
}

/**
 * Load `compilerOptions.baseUrl` / `compilerOptions.paths` from the workspace's
 * `tsconfig.json` (or `jsconfig.json` when there is no tsconfig), following `extends` chains
 * through relative files, absolute paths, and installed packages. Later configs override earlier
 * ones; `paths` is replaced as a whole (TypeScript semantics), while `baseUrl` resolves relative
 * to the config file that declared it. Targets are made workspace-relative so the resolver can
 * match them against indexed files. A missing, unreadable or invalid config simply yields no
 * aliases: path aliases are an enhancement, never a reason for indexing to fail.
 * @param projectRoot - absolute workspace root.
 * @returns aliases in effective config order, with non-workspace targets dropped.
 */
export function loadPathAliases(projectRoot: string): PathAlias[] {
  const file = ['tsconfig.json', 'jsconfig.json']
    .map(name => join(projectRoot, name))
    .find(candidate => existsSync(candidate))
  if (file === undefined) return []
  const layers: ConfigLayer[] = []
  loadLayers(file, new Set(), layers)
  let pathsLayer: ConfigLayer | undefined
  let baseLayer: ConfigLayer | undefined
  for (const layer of layers) {
    if (layer.paths !== undefined) pathsLayer = layer
    if (layer.baseUrl !== undefined) baseLayer = layer
  }
  if (pathsLayer === undefined) return []
  const baseDir = baseLayer === undefined ? pathsLayer.dir : resolve(baseLayer.dir, baseLayer.baseUrl as string)
  const aliases: PathAlias[] = []
  for (const [pattern, targets] of Object.entries(pathsLayer.paths as Record<string, readonly string[]>)) {
    const normalized: string[] = []
    for (const target of targets) {
      const rel = relative(projectRoot, resolve(baseDir, target)).replaceAll('\\', '/')
      if (rel === '' || rel.startsWith('../')) continue
      normalized.push(rel)
    }
    if (normalized.length > 0) aliases.push({ pattern, targets: normalized })
  }
  return aliases
}
/**
 * Load effective path aliases with absolute targets. Each root's config is read on its own; an
 * `extends` chain may leave the root, and targets/baseUrl are resolved relative to the declaring
 * config. Multi-root resolution maps these physical targets through the file universe.
 */
export function loadAbsolutePathAliases(projectRoot: string): AbsolutePathAlias[] {
  const file = ['tsconfig.json', 'jsconfig.json']
    .map(name => join(projectRoot, name))
    .find(candidate => existsSync(candidate))
  if (file === undefined) return []
  const layers: ConfigLayer[] = []
  loadLayers(file, new Set(), layers)
  let pathsLayer: ConfigLayer | undefined
  let baseLayer: ConfigLayer | undefined
  for (const layer of layers) {
    if (layer.paths !== undefined) pathsLayer = layer
    if (layer.baseUrl !== undefined) baseLayer = layer
  }
  if (pathsLayer === undefined) return []
  const baseDir = baseLayer === undefined ? pathsLayer.dir : resolve(baseLayer.dir, baseLayer.baseUrl as string)
  const aliases: AbsolutePathAlias[] = []
  for (const [pattern, targets] of Object.entries(pathsLayer.paths as Record<string, readonly string[]>)) {
    const normalized = targets.map(target => resolve(baseDir, target))
    if (normalized.length > 0) aliases.push({ pattern, targets: normalized })
  }
  return aliases
}
