/**
 * Trusted Spring Java annotation bindings for configuration keys.
 *
 * This is a source-only scanner over tokenizeJava output. It never resolves constants, annotations
 * from wildcard imports, classpath metadata, or runtime expressions.
 */
import { scanJavaFile } from './mybatis-java.ts'
import type { JToken } from './mybatis-java.ts'
import type { MyBatisSource } from './mybatis.ts'
import type { SpringConfigGapFact } from './spring-config-model.ts'

/** Minimal graph-node view needed to attach a binding to its Java declaration. */
export interface SpringBindingNode {
  readonly id: string
  readonly kind: string
  readonly name: string
  readonly filePath: string
  readonly startLine: number
  readonly endLine: number
}

export interface SpringConfigJavaBinding {
  readonly sourceNodeId: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly bindingKind: 'value' | 'configuration-properties'
  readonly lookup: string
  readonly match: 'exact' | 'prefix'
}

export interface SpringConfigJavaResult {
  readonly bindings: readonly SpringConfigJavaBinding[]
  readonly gaps: readonly SpringConfigGapFact[]
}

const VALUE_FQN = 'org.springframework.beans.factory.annotation.Value'
const CONFIGURATION_PROPERTIES_FQN = 'org.springframework.boot.context.properties.ConfigurationProperties'
const BEAN_FQN = 'org.springframework.context.annotation.Bean'

interface ParsedAnnotation {
  readonly name: string
  fqn: string | undefined
  readonly line: number
  readonly column: number
  readonly startIndex: number
  readonly args: readonly JToken[]
}

type TargetKind = 'field' | 'method' | 'class' | 'interface' | 'enum' | 'other'

interface AnnotationTarget {
  readonly kind: TargetKind
  readonly typeKeyword?: string
  readonly name: string
  readonly line: number
  readonly parameter: boolean
  readonly hasBean: boolean
}

interface Context {
  readonly filePath: string
  readonly nodes: readonly SpringBindingNode[]
  readonly imports: ReadonlyMap<string, string>
  readonly bindings: SpringConfigJavaBinding[]
  readonly bindingIds: Set<string>
  readonly gaps: SpringConfigGapFact[]
  readonly gapIds: Set<string>
  readonly handled: Set<number>
}

function matchGroup(tokens: readonly JToken[], openIndex: number, open: string, close: string): number {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i++) {
    const value = tokens[i]!.value
    if (value === open) depth++
    else if (value === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function importMap(imports: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const raw of imports) {
    if (raw.endsWith('.*') || raw.includes('*')) continue
    const simple = raw.slice(raw.lastIndexOf('.') + 1)
    if (simple !== '') map.set(simple, raw)
  }
  return map
}

function resolveAnnotationName(name: string, imports: ReadonlyMap<string, string>): string | undefined {
  if (name.includes('.')) return name
  return imports.get(name)
}

function parseAnnotationAt(tokens: readonly JToken[], atIndex: number): { annotation: ParsedAnnotation; next: number } | null {
  const at = tokens[atIndex]
  if (at?.value !== '@') return null
  let i = atIndex + 1
  if (tokens[i]?.value === 'interface' || tokens[i]?.kind !== 'word') return null
  let name = tokens[i]!.value
  i++
  while (tokens[i]?.value === '.' && tokens[i + 1]?.kind === 'word') {
    name += '.' + tokens[i + 1]!.value
    i += 2
  }
  let args: JToken[] = []
  if (tokens[i]?.value === '(') {
    const close = matchGroup(tokens, i, '(', ')')
    if (close < 0) return null
    args = tokens.slice(i + 1, close)
    i = close + 1
  }
  return {
    annotation: { name, fqn: undefined, line: at.line, column: at.column, startIndex: atIndex, args },
    next: i,
  }
}

function splitTopLevel(tokens: readonly JToken[], delimiter = ','): JToken[][] {
  const parts: JToken[][] = []
  let current: JToken[] = []
  let depth = 0
  for (const token of tokens) {
    const value = token.value
    if (value === '(' || value === '[' || value === '{') depth++
    else if (value === ')' || value === ']' || value === '}') depth = Math.max(0, depth - 1)
    if (depth === 0 && value === delimiter) {
      parts.push(current)
      current = []
    } else current.push(token)
  }
  if (current.length > 0 || parts.length > 0) parts.push(current)
  return parts
}

/** Concatenation of string literals only. Any other token makes the expression non-constant. */
function literalString(tokens: readonly JToken[]): { ok: true; value: string } | { ok: false } {
  if (tokens.length === 0) return { ok: false }
  if (tokens.length % 2 === 0) return { ok: false }
  let value = ''
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (i % 2 === 0) {
      if (token.kind !== 'string') return { ok: false }
      value += token.value
    } else if (token.value !== '+') return { ok: false }
  }
  return { ok: true, value }
}

interface NamedArgument {
  readonly name: string | undefined
  readonly tokens: JToken[]
}

function namedArguments(tokens: readonly JToken[]): NamedArgument[] | null {
  const parts = splitTopLevel(tokens)
  if (parts.length === 0) return []
  const result: NamedArgument[] = []
  for (const part of parts) {
    if (part.length === 0) return null
    if (part[0]!.kind === 'word' && part[1]?.value === '=') {
      result.push({ name: part[0]!.value, tokens: part.slice(2) })
    } else {
      if (part.length >= 2 && part[0]!.kind === 'word' && part[1]!.value === '=') return null
      result.push({ name: undefined, tokens: part })
    }
  }
  return result
}

function valueExpression(args: readonly JToken[]): { ok: true; value: string } | { ok: false } {
  const parts = namedArguments(args)
  if (parts === null || parts.length !== 1) return { ok: false }
  const part = parts[0]!
  if (part.name !== undefined && part.name !== 'value') return { ok: false }
  return literalString(part.tokens)
}

function prefixExpression(args: readonly JToken[]): { ok: true; value: string } | { ok: false } {
  const parts = namedArguments(args)
  if (parts === null) return { ok: false }
  let prefix: JToken[] | undefined
  let value: JToken[] | undefined
  for (const part of parts) {
    if (part.name === undefined) {
      if (value !== undefined) return { ok: false }
      value = part.tokens
    } else if (part.name === 'prefix') {
      if (prefix !== undefined) return { ok: false }
      prefix = part.tokens
    } else if (part.name === 'value') {
      if (value !== undefined) return { ok: false }
      value = part.tokens
    }
  }
  if ((prefix === undefined) === (value === undefined)) return { ok: false }
  const chosen = prefix ?? value
  if (chosen === undefined) return { ok: false }
  return literalString(chosen)
}

function validPrefix(prefix: string): boolean {
  if (prefix === '' || prefix.startsWith('.') || prefix.endsWith('.') || prefix.includes('..')) return false
  for (const segment of prefix.split('.')) {
    if (!/^[A-Za-z0-9_-]+$/.test(segment)) return false
    if (segment.replace(/[_-]/g, '').toLowerCase() === '') return false
  }
  return true
}

type PlaceholderResult =
  | { readonly fatal: true }
  | { readonly fatal: false; readonly keys: string[]; readonly badKey: boolean }

function placeholderKeys(literal: string): PlaceholderResult {
  const keys: string[] = []
  let badKey = false
  let i = 0
  while (i < literal.length - 1) {
    if (literal[i] !== '$' || literal[i + 1] !== '{') { i++; continue }
    let depth = 1
    let j = i + 2
    let colon = -1
    for (; j < literal.length && depth > 0; j++) {
      const ch = literal[j]!
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) break
      } else if (ch === ':' && depth === 1 && colon < 0) colon = j
    }
    if (depth !== 0) return { fatal: true }
    const key = literal.slice(i + 2, colon >= 0 ? colon : j)
    if (key === '' || /\s/.test(key) || /[\u0000-\u001f\u007f]/.test(key) || key.includes('${') || key.includes('#{')) {
      badKey = true
    } else if (!keys.includes(key)) {
      keys.push(key)
    }
    i = j + 1
  }
  return { fatal: false, keys, badKey }
}

function addGap(ctx: Context, kind: SpringConfigGapFact['kind'], line: number, column: number, detail: string): void {
  const id = kind + '|' + ctx.filePath + '|' + line + '|' + column
  if (ctx.gapIds.has(id)) return
  ctx.gapIds.add(id)
  ctx.gaps.push({ kind, filePath: ctx.filePath, line, column, detail })
}

function findNode(ctx: Context, nodeKind: string, name: string, line: number): SpringBindingNode | undefined {
  const candidates = ctx.nodes.filter(node =>
    node.filePath === ctx.filePath
    && node.kind === nodeKind
    && node.name === name
    && node.startLine <= line
    && node.endLine >= line)
  candidates.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine) || a.startLine - b.startLine)
  return candidates[0]
}

function handleValue(ctx: Context, annotation: ParsedAnnotation, target: AnnotationTarget): void {
  const literal = valueExpression(annotation.args)
  if (!literal.ok) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  if (!literal.value.includes('${')) return
  const supportedTarget = target.kind === 'field' || target.kind === 'method'
  if (!supportedTarget) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  const nodeKind = target.kind === 'field' ? 'field' : 'method'
  const node = findNode(ctx, nodeKind, target.name, target.line)
  if (node === undefined) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  const placeholders = placeholderKeys(literal.value)
  if (placeholders.fatal) {
    addGap(ctx, 'config_placeholder_unsupported', annotation.line, annotation.column, 'Unsupported Spring placeholder')
    return
  }
  if (placeholders.badKey) addGap(ctx, 'config_placeholder_unsupported', annotation.line, annotation.column, 'Unsupported Spring placeholder')
  for (const lookup of placeholders.keys) {
    const id = node.id + '|' + ctx.filePath + '|' + annotation.line + '|' + annotation.column + '|value|' + lookup
    if (ctx.bindingIds.has(id)) continue
    ctx.bindingIds.add(id)
    ctx.bindings.push({
      sourceNodeId: node.id,
      filePath: ctx.filePath,
      line: annotation.line,
      column: annotation.column,
      bindingKind: 'value',
      lookup,
      match: 'exact',
    })
  }
}

function handleConfigurationProperties(ctx: Context, annotation: ParsedAnnotation, target: AnnotationTarget): void {
  const prefix = prefixExpression(annotation.args)
  if (!prefix.ok || !validPrefix(prefix.value)) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  const supported = target.kind === 'class'
    ? target.typeKeyword === 'class' || target.typeKeyword === 'record'
    : target.kind === 'method' && target.hasBean
  if (!supported) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  const node = findNode(ctx, target.kind === 'class' ? 'class' : 'method', target.name, target.line)
  if (node === undefined) {
    addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    return
  }
  const id = node.id + '|' + ctx.filePath + '|' + annotation.line + '|' + annotation.column + '|configuration-properties|' + prefix.value
  if (ctx.bindingIds.has(id)) return
  ctx.bindingIds.add(id)
  ctx.bindings.push({
    sourceNodeId: node.id,
    filePath: ctx.filePath,
    line: annotation.line,
    column: annotation.column,
    bindingKind: 'configuration-properties',
    lookup: prefix.value,
    match: 'prefix',
  })
}

function handleAnnotations(ctx: Context, annotations: readonly ParsedAnnotation[], target: AnnotationTarget): void {
  for (const annotation of annotations) {
    ctx.handled.add(annotation.startIndex)
    const fqn = annotation.fqn ?? resolveAnnotationName(annotation.name, ctx.imports)
    annotation.fqn = fqn
    if (fqn === VALUE_FQN) handleValue(ctx, annotation, target)
    else if (fqn === CONFIGURATION_PROPERTIES_FQN) handleConfigurationProperties(ctx, annotation, target)
  }
}

function parseAnnotation(tokens: readonly JToken[], index: number, imports: ReadonlyMap<string, string>): { annotation: ParsedAnnotation; next: number } | null {
  const parsed = parseAnnotationAt(tokens, index)
  if (parsed === null) return null
  parsed.annotation.fqn = resolveAnnotationName(parsed.annotation.name, imports)
  return parsed
}

const MODIFIERS = new Set(['public', 'protected', 'private', 'static', 'final', 'abstract', 'native', 'synchronized', 'transient', 'volatile', 'strictfp', 'default', 'sealed', 'non-sealed'])

function collectLeading(tokens: readonly JToken[], start: number, end: number, imports: ReadonlyMap<string, string>): { annotations: ParsedAnnotation[]; next: number } {
  const annotations: ParsedAnnotation[] = []
  let i = start
  while (i < end) {
    const value = tokens[i]!.value
    if (value === '@') {
      if (tokens[i + 1]?.value === 'interface') break
      const parsed = parseAnnotation(tokens, i, imports)
      if (parsed === null) break
      annotations.push(parsed.annotation)
      i = parsed.next
      continue
    }
    if (tokens[i]!.kind === 'word' && MODIFIERS.has(value)) { i++; continue }
    break
  }
  return { annotations, next: i }
}

function springAnnotation(annotation: ParsedAnnotation): boolean {
  return annotation.fqn === VALUE_FQN || annotation.fqn === CONFIGURATION_PROPERTIES_FQN || annotation.fqn === BEAN_FQN
}

function scanSource(ctx: Context, tokens: readonly JToken[]): void {
  const typeParse = (keywordIndex: number, leading: readonly ParsedAnnotation[], enclosingEnd: number): number => {
    const keyword = tokens[keywordIndex]!.value
    const nameToken = tokens[keywordIndex + 1]
    if (nameToken === undefined || nameToken.kind !== 'word') return keywordIndex + 1
    const name = nameToken.value
    let open = -1
    let paren = 0
    let angle = 0
    for (let k = keywordIndex + 2; k < enclosingEnd; k++) {
      const v = tokens[k]!.value
      if (v === '(') paren++
      else if (v === ')') paren = Math.max(0, paren - 1)
      else if (v === '<') angle++
      else if (v === '>') angle = Math.max(0, angle - 1)
      else if (v === '{' && paren === 0) { open = k; break }
      else if (v === ';' && paren === 0) return k + 1
    }
    if (open < 0) return enclosingEnd
    const close = matchGroup(tokens, open, '{', '}')
    const bodyEnd = close < 0 ? enclosingEnd : close
    const targetKind: TargetKind = keyword === 'interface' ? 'interface' : keyword === 'enum' ? 'enum' : 'class'
    const typeTarget: AnnotationTarget = {
      kind: targetKind,
      typeKeyword: keyword,
      name,
      line: nameToken.line,
      parameter: false,
      hasBean: false,
    }
    handleAnnotations(ctx, leading, typeTarget)
    if (keyword !== 'enum') parseClassBody(open + 1, bodyEnd)
    return close < 0 ? enclosingEnd : close + 1
  }

  const parseClassBody = (start: number, end: number): void => {
    let i = start
    while (i < end) {
      if (tokens[i]!.value === ';') { i++; continue }
      const leading = collectLeading(tokens, i, end, ctx.imports)
      i = leading.next
      if (i >= end) {
        handleAnnotations(ctx, leading.annotations, { kind: 'other', name: '', line: tokens[start]!.line, parameter: false, hasBean: false })
        break
      }
      const t = tokens[i]!
      if (t.kind === 'word' && (t.value === 'class' || t.value === 'interface' || t.value === 'enum' || t.value === 'record') && tokens[i - 1]?.value !== '.') {
        i = typeParse(i, leading.annotations, end)
        continue
      }
      if (t.value === '{') {
        const close = matchGroup(tokens, i, '{', '}')
        handleAnnotations(ctx, leading.annotations, { kind: 'other', name: '', line: t.line, parameter: false, hasBean: false })
        i = close < 0 ? end : close + 1
        continue
      }
      // Find the first top-level delimiter that decides whether this member is callable or a field.
      let j = i
      let p = 0
      let b = 0
      let angle = 0
      let first: string | undefined
      while (j < end) {
        const v = tokens[j]!.value
        if (v === '(' && p === 0 && b === 0) { first = '('; break }
        if (p === 0 && b === 0 && angle === 0 && (v === '=' || v === ';' || v === '{')) { first = v; break }
        if (v === '(') p++
        else if (v === ')') p = Math.max(0, p - 1)
        else if (v === '[') b++
        else if (v === ']') b = Math.max(0, b - 1)
        else if (v === '<') angle++
        else if (v === '>') angle = Math.max(0, angle - 1)
        j++
      }
      if (first === '(') {
        const closeParen = matchGroup(tokens, j, '(', ')')
        if (closeParen < 0) break
        const nameToken = tokens[j - 1]
        let hasBean = false
        for (const annotation of leading.annotations) {
          if (annotation.fqn === BEAN_FQN) hasBean = true
        }
        const callableTarget: AnnotationTarget = {
          kind: 'method',
          name: nameToken?.kind === 'word' ? nameToken.value : '',
          line: nameToken?.line ?? t.line,
          parameter: false,
          hasBean,
        }
        handleAnnotations(ctx, leading.annotations, callableTarget)
        // Parameter annotations belong to this callable; @Value is supported, @ConfigurationProperties is not.
        for (let k = j + 1; k < closeParen; k++) {
          if (tokens[k]!.value !== '@') continue
          const parsed = parseAnnotation(tokens, k, ctx.imports)
          if (parsed === null) continue
          const parameterTarget: AnnotationTarget = { ...callableTarget, parameter: true }
          if (!springAnnotation(parsed.annotation)) ctx.handled.add(parsed.annotation.startIndex)
          else handleAnnotations(ctx, [parsed.annotation], parsed.annotation.fqn === VALUE_FQN ? parameterTarget : { ...parameterTarget, hasBean: false })
          k = parsed.next - 1
        }
        let k = closeParen + 1
        let body = -1
        let semi = -1
        while (k < end) {
          const v = tokens[k]!.value
          if (v === '{') { body = k; break }
          if (v === ';') { semi = k; break }
          k++
        }
        if (body >= 0) {
          const close = matchGroup(tokens, body, '{', '}')
          i = close < 0 ? end : close + 1
        } else i = semi < 0 ? end : semi + 1
        continue
      }
      // Field declaration: annotations on a field support @Value only. Find its declared name.
      let endDecl = j
      if (first === ';') endDecl = j
      else if (first === '=' || first === '{') endDecl = j
      let nameToken: JToken | undefined
      for (let k = endDecl - 1; k >= i; k--) {
        const token = tokens[k]!
        if (token.kind === 'word' && !MODIFIERS.has(token.value) && !['new', 'true', 'false', 'null'].includes(token.value)) {
          nameToken = token
          break
        }
      }
      const fieldTarget: AnnotationTarget = {
        kind: 'field',
        name: nameToken?.value ?? '',
        line: nameToken?.line ?? t.line,
        parameter: false,
        hasBean: false,
      }
      if (first === '{') {
        const close = matchGroup(tokens, j, '{', '}')
        handleAnnotations(ctx, leading.annotations, { kind: 'other', name: '', line: t.line, parameter: false, hasBean: false })
        i = close < 0 ? end : close + 1
        continue
      }
      handleAnnotations(ctx, leading.annotations, fieldTarget)
      // Skip a field declaration to its terminating top-level semicolon (initializers may contain braces/parens).
      let k = j
      let pd = 0
      let bd = 0
      let ad = 0
      while (k < end) {
        const v = tokens[k]!.value
        if (v === '(') pd++
        else if (v === ')') pd = Math.max(0, pd - 1)
        else if (v === '{') bd++
        else if (v === '}') bd = Math.max(0, bd - 1)
        else if (v === '[') ad++
        else if (v === ']') ad = Math.max(0, ad - 1)
        if (v === ';' && pd === 0 && bd === 0 && ad === 0) break
        k++
      }
      i = k >= end ? end : k + 1
    }
  }

  let i = 0
  while (i < tokens.length) {
    const value = tokens[i]!.value
    if (value === ';') { i++; continue }
    if ((value === 'package' || value === 'import') && tokens[i]!.kind === 'word') {
      while (i < tokens.length && tokens[i]!.value !== ';') i++
      i++
      continue
    }
    if (value === '@' && tokens[i + 1]?.value === 'interface') {
      // Annotation type declarations are not Spring configuration targets.
      const leading = collectLeading(tokens, i, tokens.length, ctx.imports)
      i = leading.next
      if (tokens[i]?.kind === 'word' && tokens[i]!.value === 'interface') {
        i = typeParse(i, [], tokens.length)
      }
      continue
    }
    const leading = collectLeading(tokens, i, tokens.length, ctx.imports)
    i = leading.next
    if (i >= tokens.length) {
      handleAnnotations(ctx, leading.annotations, { kind: 'other', name: '', line: 1, parameter: false, hasBean: false })
      break
    }
    const t = tokens[i]!
    if (t.kind === 'word' && (t.value === 'class' || t.value === 'interface' || t.value === 'enum' || t.value === 'record')) {
      i = typeParse(i, leading.annotations, tokens.length)
      continue
    }
    // Top-level annotations that do not attach to a type declaration are unsupported targets.
    handleAnnotations(ctx, leading.annotations, { kind: 'other', name: '', line: t.line, parameter: false, hasBean: false })
    while (i < tokens.length && tokens[i]!.value !== ';') i++
    i++
  }

  // Anything not attached to a supported declaration (locals, type uses, record components, ...) is unsupported.
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k]!.value !== '@' || tokens[k + 1]?.value === 'interface' || ctx.handled.has(k)) continue
    const parsed = parseAnnotation(tokens, k, ctx.imports)
    if (parsed === null) continue
    const annotation = parsed.annotation
    if (annotation.fqn === VALUE_FQN || annotation.fqn === CONFIGURATION_PROPERTIES_FQN) {
      addGap(ctx, 'config_binding_unsupported', annotation.line, annotation.column, 'Unsupported Spring configuration binding')
    }
    k = parsed.next - 1
  }
}

/**
 * Extract trusted, static Spring configuration bindings from indexed Java auxiliary sources.
 * @param javaSources raw Java sources that survived the index walk; entries with other languages are ignored.
 * @param nodes all graph nodes, including Java declarations and auxiliary nodes.
 * @returns deduplicated bindings and gaps in source order.
 */
export function extractSpringConfigJavaBindings(
  javaSources: readonly MyBatisSource[],
  nodes: readonly SpringBindingNode[],
): SpringConfigJavaResult {
  const bindings: SpringConfigJavaBinding[] = []
  const gaps: SpringConfigGapFact[] = []
  const ordered = [...javaSources].filter(source => source.language === 'java').sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  for (const source of ordered) {
    const info = scanJavaFile(source.path, source.text)
    const imports = importMap(info.imports)
    const ctx: Context = {
      filePath: source.path,
      nodes,
      imports,
      bindings,
      bindingIds: new Set<string>(),
      gaps,
      gapIds: new Set(gaps.map(gap => gap.kind + '|' + (gap.filePath ?? '') + '|' + (gap.line ?? '') + '|' + (gap.column ?? ''))),
      handled: new Set<number>(),
    }
    // scanJavaFile already tokenizes; use its tokens to make positions identical to the graph extractor.
    scanSource(ctx, info.tokens)
  }
  return { bindings, gaps }
}
