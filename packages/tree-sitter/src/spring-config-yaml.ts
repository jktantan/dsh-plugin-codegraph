import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from 'yaml'
import type {
  SpringConfigDeclarationKey,
  SpringConfigGapKind,
  SpringConfigLimitState,
} from './spring-config-model.ts'

export interface ParsedSpringYaml {
  readonly status: 'indexed' | 'partial' | 'failed'
  readonly definitions: Array<{
    key: string
    line: number
    column: number
    document: number
    fileProfile?: string
    onProfile?: readonly string[]
  }>
  readonly declarations: Array<{
    key: SpringConfigDeclarationKey
    line: number
    column: number
    value: string | readonly string[] | undefined
  }>
  readonly gaps: Array<{
    kind: Extract<SpringConfigGapKind, 'yaml_parse_error' | 'yaml_unsupported_construct' | 'config_limit_exceeded'>
    line?: number
    column?: number
    detail: string
  }>
}

const DECLARATION_KEYS: ReadonlySet<string> = new Set([
  'spring.config.import',
  'spring.config.location',
  'spring.config.additional-location',
])
const PROFILE_KEY = 'spring.config.activate.on-profile'
const SEGMENT = /^[A-Za-z0-9_-]+$/

function normalizedSegment(key: string): string {
  return key.replace(/[_-]/g, '').toLowerCase()
}

function hasDecorations(node: { tag?: string; anchor?: string }): boolean {
  return node.tag !== undefined || node.anchor !== undefined
}

type Position = { line: number; column: number }
type YamlGapKind = ParsedSpringYaml['gaps'][number]['kind']
type ParsedControlValue =
  | { readonly kind: 'ok'; readonly value: string | readonly string[] }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'construct' }

/**
 * Parse one Spring YAML file into bounded key definitions and static control declarations.
 * The AST is the only input: no YAML value is retained except static control/path declarations
 * needed by discovery, and errors never include source text or scalar values in a gap detail.
 */
export function parseSpringYaml(
  text: string,
  fileProfile: string | undefined,
  state: SpringConfigLimitState,
): ParsedSpringYaml {
  const lineCounter = new LineCounter()
  let docs: ReturnType<typeof parseAllDocuments>
  try {
    docs = parseAllDocuments(text, {
      schema: 'core',
      uniqueKeys: true,
      version: '1.2',
      lineCounter,
    })
  } catch {
    return {
      status: 'failed',
      definitions: [],
      declarations: [],
      gaps: [{ kind: 'yaml_parse_error', detail: 'Invalid YAML syntax or duplicate key' }],
    }
  }

  const gaps: ParsedSpringYaml['gaps'] = []
  const gapKeys = new Set<string>()
  const addGap = (kind: YamlGapKind, pos: Position | undefined, detail: string): void => {
    const key = kind + '|' + (pos?.line ?? '') + '|' + (pos?.column ?? '')
    if (gapKeys.has(key)) return
    gapKeys.add(key)
    gaps.push({
      kind,
      ...(pos !== undefined ? { line: pos.line, column: pos.column } : {}),
      detail,
    })
  }
  const position = (offset: number | undefined): Position => {
    const safeOffset = Math.min(Math.max(0, offset ?? 0), text.length)
    const pos = lineCounter.linePos(safeOffset)
    return { line: pos.line, column: Math.max(0, pos.col - 1) }
  }
  const nodePosition = (node: unknown): Position => {
    if (typeof node === 'object' && node !== null && 'range' in node) {
      const range = (node as { range?: readonly number[] }).range
      if (range !== undefined) return position(range[0])
    }
    return position(0)
  }

  const errors = docs.flatMap(doc => doc.errors)
  if (errors.length > 0) {
    for (const error of errors) {
      addGap('yaml_parse_error', position(error.pos[0]), 'Invalid YAML syntax or duplicate key')
    }
    return { status: 'failed', definitions: [], declarations: [], gaps }
  }

  const definitions: ParsedSpringYaml['definitions'] = []
  const declarations: ParsedSpringYaml['declarations'] = []

  for (let document = 0; document < docs.length; document++) {
    const doc = docs[document]!
    const root = doc.contents
    if (root === null) continue
    if (isScalar(root) && root.value === null && !hasDecorations(root)) continue
    if (state.stopped) break
    const docTags: string[] = []
    const rootPos = nodePosition(root)
    if (isAlias(root)) {
      addGap('yaml_unsupported_construct', rootPos, 'Unsupported YAML construct')
      continue
    }
    if (!isMap(root)) {
      addGap('yaml_unsupported_construct', rootPos, 'Root YAML node is not a mapping')
      continue
    }
    if (hasDecorations(root)) {
      addGap('yaml_unsupported_construct', rootPos, 'Unsupported YAML construct')
      continue
    }
    if (state.limits.maxNesting < 1) {
      state.stopped = true
      addGap('config_limit_exceeded', rootPos, 'Spring configuration nesting limit exceeded')
      break
    }

    const limitStopped = (pos: Position): void => {
      state.stopped = true
      addGap('config_limit_exceeded', pos, 'Spring configuration limit exceeded')
    }

    const consumeNode = (pos: Position): boolean => {
      if (state.stopped) return false
      if (state.nodes >= state.limits.maxNodes) {
        limitStopped(pos)
        return false
      }
      state.nodes++
      return true
    }

    const addDefinition = (key: string, pos: Position): void => {
      if (state.definitions >= state.limits.maxDefinitions) {
        limitStopped(pos)
        return
      }
      state.definitions++
      definitions.push({
        key,
        line: pos.line,
        column: pos.column,
        document,
        ...(fileProfile !== undefined ? { fileProfile } : {}),
      })
    }

    // Read one control value without expanding aliases or tagged/anchored structures.
    const readControl = (node: unknown): ParsedControlValue => {
      if (isAlias(node)) return { kind: 'construct' }
      if (isScalar(node)) {
        if (hasDecorations(node)) return { kind: 'construct' }
        return typeof node.value === 'string' ? { kind: 'ok', value: node.value } : { kind: 'unsupported' }
      }
      if (isSeq(node)) {
        if (hasDecorations(node)) return { kind: 'construct' }
        const values: string[] = []
        let unsupported = false
        for (const item of node.items) {
          if (isAlias(item)) {
            addGap('yaml_unsupported_construct', nodePosition(item), 'Unsupported YAML construct')
            continue
          }
          if (isScalar(item)) {
            if (hasDecorations(item)) {
              addGap('yaml_unsupported_construct', nodePosition(item), 'Unsupported YAML construct')
              continue
            }
            if (typeof item.value === 'string') {
              values.push(item.value)
            } else {
              unsupported = true
            }
            continue
          }
          addGap('yaml_unsupported_construct', nodePosition(item), 'Unsupported YAML construct')
        }
        if (unsupported && values.length === 0) return { kind: 'unsupported' }
        return { kind: 'ok', value: values }
      }
      return { kind: 'unsupported' }
    }

    const visitContainer = (node: unknown, level: number, prefix: string): void => {
      if (state.stopped) return
      if (isMap(node)) {
        visitMap(node, level, prefix)
        return
      }
      if (isSeq(node)) visitSeq(node, level, prefix)
    }

    const visitMap = (map: unknown, level: number, prefix: string): void => {
      if (!isMap(map) || state.stopped) return
      for (const pair of map.items) {
        if (state.stopped) return
        const keyNode = pair.key
        const keyPos = nodePosition(keyNode)
        if (!consumeNode(keyPos)) return
        const rawKey = isScalar(keyNode) ? keyNode.value : undefined
        const plainDotted = isScalar(keyNode)
          && (keyNode as { type?: string }).type === 'PLAIN'
          && typeof rawKey === 'string'
          && rawKey.includes('.')
        const keySegments = typeof rawKey === 'string'
          ? (plainDotted ? rawKey.split('.') : [rawKey])
          : []
        if (
          !isScalar(keyNode)
          || hasDecorations(keyNode)
          || typeof rawKey !== 'string'
          || keySegments.length === 0
          || keySegments.some(segment => !SEGMENT.test(segment) || normalizedSegment(segment) === '')
        ) {
          addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML key or construct')
          continue
        }
        const keyText = plainDotted ? rawKey : rawKey
        const path = prefix === '' ? keyText : prefix + '.' + keyText
        if (path === 'spring.profiles' || path.startsWith('spring.profiles.')) continue

        if (DECLARATION_KEYS.has(path)) {
          const value = pair.value
          const parsed = readControl(value)
          if (parsed.kind === 'construct') {
            addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
            continue
          }
          declarations.push({
            key: path as SpringConfigDeclarationKey,
            line: keyPos.line,
            column: keyPos.column,
            value: parsed.kind === 'ok' ? parsed.value : undefined,
          })
          continue
        }

        if (path === PROFILE_KEY) {
          const parsed = readControl(pair.value)
          if (parsed.kind === 'construct') {
            addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
            continue
          }
          if (parsed.kind === 'unsupported') {
            addGap('yaml_unsupported_construct', nodePosition(pair.value), 'Invalid profile label')
            continue
          }
          const values = typeof parsed.value === 'string' ? [parsed.value] : parsed.value
          for (const raw of values) {
            const trimmed = raw.trim()
            if (trimmed !== '') docTags.push(trimmed)
          }
          continue
        }

        const value = pair.value
        if (isAlias(value)) {
          addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
          continue
        }
        if (isMap(value) || isSeq(value)) {
          if (hasDecorations(value)) {
            addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
            continue
          }
          if (level + 1 > state.limits.maxNesting) {
            addGap('config_limit_exceeded', nodePosition(value), 'Spring configuration nesting limit exceeded')
            continue
          }
          visitContainer(value, level + 1, path)
          continue
        }
        if (isScalar(value)) {
          if (hasDecorations(value)) {
            addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
            continue
          }
          addDefinition(path, keyPos)
          continue
        }
        addGap('yaml_unsupported_construct', keyPos, 'Unsupported YAML construct')
      }
    }

    const visitSeq = (seq: unknown, level: number, prefix: string): void => {
      if (!isSeq(seq) || state.stopped) return
      for (let index = 0; index < seq.items.length; index++) {
        if (state.stopped) return
        const item = seq.items[index]
        const itemPos = nodePosition(item)
        if (!consumeNode(itemPos)) return
        const path = prefix + '[' + String(index) + ']'
        if (isAlias(item)) {
          addGap('yaml_unsupported_construct', itemPos, 'Unsupported YAML construct')
          continue
        }
        if (isScalar(item)) {
          if (hasDecorations(item)) {
            addGap('yaml_unsupported_construct', itemPos, 'Unsupported YAML construct')
            continue
          }
          addDefinition(path, itemPos)
          continue
        }
        if (isMap(item) || isSeq(item)) {
          if (hasDecorations(item)) {
            addGap('yaml_unsupported_construct', itemPos, 'Unsupported YAML construct')
            continue
          }
          if (level + 1 > state.limits.maxNesting) {
            addGap('config_limit_exceeded', itemPos, 'Spring configuration nesting limit exceeded')
            continue
          }
          visitContainer(item, level + 1, path)
          continue
        }
        addGap('yaml_unsupported_construct', itemPos, 'Unsupported YAML construct')
      }
    }

    // The root mapping is nesting level 1. Each nested mapping or sequence container adds one.
    visitMap(root, 1, '')
    if (docTags.length > 0) {
      for (const definition of definitions) {
        if (definition.document === document) definition.onProfile = [...docTags]
      }
    }
  }

  const status: ParsedSpringYaml['status'] = gaps.length > 0 || state.stopped ? 'partial' : 'indexed'
  return { status, definitions, declarations, gaps }
}
