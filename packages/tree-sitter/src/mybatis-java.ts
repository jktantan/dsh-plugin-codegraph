/**
 * Small Java lexer and declaration scanner for MyBatis annotations, entity fields and Wrapper bodies.
 * It is intentionally independent of the code-extraction AST: it only reads what the data layer needs.
 */

export interface JToken {
  readonly kind: 'word' | 'string' | 'char' | 'number' | 'symbol'
  readonly value: string
  readonly line: number
  readonly column: number
}

export interface JavaAnnotation {
  readonly name: string
  readonly line: number
  readonly args: readonly JToken[]
}

export interface JavaField {
  readonly name: string
  readonly typeName: string | null
  readonly line: number
  readonly annotations: readonly JavaAnnotation[]
}

export interface JavaMethod {
  readonly name: string
  readonly line: number
  readonly endLine: number
  readonly annotations: readonly JavaAnnotation[]
  readonly bodyStart: number | null
  readonly bodyEnd: number | null
  /** Declared return type as written (qualified and generic types preserved), or null for constructors. */
  readonly returnType: string | null
  /** Declared parameter types as written, with annotations/modifiers/parameter names stripped. */
  readonly parameterTypes: readonly string[]
}

export interface JavaClass {
  readonly name: string
  readonly fqn: string
  readonly kind: string
  readonly line: number
  readonly endLine: number
  readonly annotations: readonly JavaAnnotation[]
  readonly fields: readonly JavaField[]
  readonly methods: readonly JavaMethod[]
  readonly baseMapperEntity: string | null
  /** Direct `extends` and `implements` types in declaration order, with generic arguments. */
  readonly supertypes: readonly JavaTypeRef[]
}

export interface JavaTypeRef {
  /** Qualified or simple type name as written, without generic arguments. */
  readonly name: string
  readonly typeArguments: readonly JavaTypeRef[]
}

export interface JavaFileInfo {
  readonly path: string
  readonly packageName: string
  readonly lineCount: number
  /** Non-static imports; wildcard imports keep their trailing ".*". */
  readonly imports: readonly string[]
  readonly classes: readonly JavaClass[]
  readonly tokens: readonly JToken[]
}

const MODIFIERS = new Set(['public', 'private', 'protected', 'static', 'final', 'abstract', 'native', 'synchronized', 'transient', 'volatile', 'strictfp', 'default', 'sealed', 'non-sealed'])

function unescapeJava(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch !== '\\') { out += ch; continue }
    const next = value[++i] ?? ''
    if (next === 'n') out += '\n'
    else if (next === 't') out += '\t'
    else if (next === 'r') out += '\r'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === 'u') {
      const hex = value.slice(i + 1, i + 5)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4 }
      else out += next
    } else out += next
  }
  return out
}

export function tokenizeJava(text: string): JToken[] {
  const out: JToken[] = []
  const lineStarts = [0]
  for (let k = 0; k < text.length; k++) if (text[k] === '\n') lineStarts.push(k + 1)
  const lineAt = (offset: number): { line: number; column: number } => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (lineStarts[mid]! <= offset) lo = mid; else hi = mid - 1 }
    return { line: lo + 1, column: offset - lineStarts[lo]! }
  }
  let i = 0
  const push = (kind: JToken['kind'], value: string, start: number): void => {
    const pos = lineAt(start)
    out.push({ kind, value, line: pos.line, column: pos.column })
  }
  while (i < text.length) {
    const ch = text[i]!
    const next = text[i + 1]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue }
    if (ch === '"' && text.slice(i, i + 3) === '"""') {
      const start = i
      i += 3
      let value = ''
      while (i < text.length && text.slice(i, i + 3) !== '"""') { value += text[i]; i++ }
      i += 3
      push('string', unescapeJava(value), start)
      continue
    }
    if (ch === '"' || ch === "'") {
      const start = i
      const quote = ch
      i++
      let raw = ''
      while (i < text.length) {
        if (text[i] === '\\') { raw += text[i]! + (text[i + 1] ?? ''); i += 2; continue }
        if (text[i] === quote) { i++; break }
        raw += text[i]; i++
      }
      push(ch === '"' ? 'string' : 'char', ch === '"' ? unescapeJava(raw) : raw, start)
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      let j = i + 1
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++
      push('word', text.slice(i, j), start)
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      let j = i + 1
      while (j < text.length && /[0-9A-Za-z_.]/.test(text[j]!)) j++
      push('number', text.slice(i, j), start)
      i = j
      continue
    }
    const two = text.slice(i, i + 2)
    if (['::', '->', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-='].includes(two)) { push('symbol', two, i); i += 2; continue }
    push('symbol', ch, i)
    i++
  }
  return out
}

function matchToken(tokens: readonly JToken[], start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < tokens.length; i++) {
    const v = tokens[i]!.value
    if (v === open) depth++
    else if (v === close) { depth--; if (depth === 0) return i }
  }
  return -1
}

export function parseAnnotations(tokens: readonly JToken[], start: number, limit = tokens.length): { annotations: JavaAnnotation[]; next: number } {
  const annotations: JavaAnnotation[] = []
  let i = start
  while (i < limit && tokens[i]?.value === '@') {
    const at = tokens[i]!
    i++
    if (tokens[i]?.value === 'interface') break
    let name = ''
    while (i < limit && tokens[i]?.kind === 'word') {
      name = tokens[i]!.value
      i++
      if (tokens[i]?.value === '.') { i++; continue }
      break
    }
    let args: JToken[] = []
    if (tokens[i]?.value === '(') {
      const close = matchToken(tokens, i, '(', ')')
      if (close < 0) { i = limit; break }
      args = tokens.slice(i + 1, close)
      i = close + 1
    }
    annotations.push({ name, line: at.line, args })
  }
  return { annotations, next: i }
}

function splitArgs(args: readonly JToken[]): JToken[][] {
  const out: JToken[][] = []
  let current: JToken[] = []
  let depth = 0
  for (const t of args) {
    if (t.value === '(' || t.value === '{' || t.value === '[') depth++
    else if (t.value === ')' || t.value === '}' || t.value === ']') depth--
    if (depth === 0 && t.value === ',') { out.push(current); current = [] }
    else current.push(t)
  }
  if (current.length > 0) out.push(current)
  return out
}

function namedArgs(annotation: JavaAnnotation): Map<string, JToken[]> {
  const result = new Map<string, JToken[]>()
  for (const part of splitArgs(annotation.args)) {
    if (part.length >= 2 && part[0]!.kind === 'word' && part[1]!.value === '=') result.set(part[0]!.value, part.slice(2))
    else result.set('value', [...(result.get('value') ?? []), ...part])
  }
  return result
}

export function annotationString(annotation: JavaAnnotation, key = 'value'): { value: string | null; constant: boolean } {
  const part = namedArgs(annotation).get(key)
  if (part === undefined || part.length === 0) return { value: null, constant: false }
  let value = ''
  let sawString = false
  for (const t of part) {
    if (t.kind === 'string') { value += t.value; sawString = true; continue }
    if (t.kind === 'symbol' && ['+', ',', '{', '}', '(', ')'].includes(t.value)) { if (t.value === ',') value += '\n'; continue }
    if (t.kind === 'word' && (t.value === 'value' || t.value === 'true' || t.value === 'false')) continue
    return { value: null, constant: true }
  }
  if (!sawString) return { value: null, constant: true }
  return { value, constant: false }
}

export function annotationBoolean(annotation: JavaAnnotation, key: string): boolean | undefined {
  const part = namedArgs(annotation).get(key)
  if (part === undefined || part.length === 0) return undefined
  if (part.length !== 1) return undefined
  const first = part[0]
  if (first?.kind === 'word' && first.value === 'false') return false
  if (first?.kind === 'word' && first.value === 'true') return true
  return undefined
}

export function annotationHasArgument(annotation: JavaAnnotation, key: string): boolean {
  return namedArgs(annotation).has(key)
}

function fieldType(tokens: readonly JToken[], start: number, nameIndex: number): string | null {
  // Read the declared base type from left to right: generic arguments such as List<OrderMapper> or
  // Map<String, Order> are not the field's receiver type, so stop at the first '<' or '['. Only dots
  // continue a qualified type name; other words before the field name are not part of the type.
  let k = start
  while (k < nameIndex && tokens[k]?.kind === 'word' && MODIFIERS.has(tokens[k]!.value)) k++
  let typeName: string | null = null
  while (k < nameIndex) {
    const t = tokens[k]!
    if (t.kind === 'word') {
      if (typeName === null) typeName = t.value
      else if (tokens[k - 1]?.value === '.') typeName = t.value
      else break
      k++
      continue
    }
    if (t.value === '.' && typeName !== null) { k++; continue }
    break
  }
  if (typeName === null || ['byte', 'short', 'int', 'long', 'float', 'double', 'boolean', 'char', 'void'].includes(typeName)) return null
  return typeName
}

function formatTypeTokens(tokens: readonly JToken[], start: number, end: number): string | null {
  let raw = ''
  for (let k = start; k < end; k++) {
    const t = tokens[k]!
    if (t.kind === 'word') {
      if (raw !== '' && !/[.<,?\[]$/.test(raw)) raw += ' '
      raw += t.value
    } else if (['<', '>', ',', '?', '[', ']'].includes(t.value)) {
      raw += t.value
    } else if (t.value === '.') {
      raw += '.'
    }
  }
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

function skipAnnotationTokens(tokens: readonly JToken[], start: number, end: number): number {
  let p = start + 1
  while (p < end && (tokens[p]!.kind === 'word' || tokens[p]!.value === '.')) p++
  if (tokens[p]?.value === '(') {
    let depth = 0
    for (; p < end; p++) {
      const v = tokens[p]!.value
      if (v === '(') depth++
      else if (v === ')') { depth--; if (depth === 0) { p++; break } }
    }
  }
  return p
}

function parseParameterType(tokens: readonly JToken[], start: number, end: number): string | null {
  let p = start
  while (p < end) {
    if (tokens[p]?.value === '@') { p = skipAnnotationTokens(tokens, p, end); continue }
    if (tokens[p]?.kind === 'word' && (tokens[p]!.value === 'final' || MODIFIERS.has(tokens[p]!.value))) { p++; continue }
    break
  }
  let last = end - 1
  while (last >= p && tokens[last]!.kind !== 'word') last--
  if (last <= p) return null
  return formatTypeTokens(tokens, p, last)
}

function methodSignature(tokens: readonly JToken[], memberStart: number, nameIndex: number, openParen: number, closeParen: number): { returnType: string | null; parameterTypes: string[] } {
  let returnStart = memberStart
  if (tokens[returnStart]?.value === '<') {
    let depth = 0
    for (let k = returnStart; k < nameIndex; k++) {
      const v = tokens[k]!.value
      if (v === '<') depth++
      else if (v === '>') { depth--; if (depth === 0) { returnStart = k + 1; break } }
    }
  }
  const returnType = nameIndex > returnStart ? formatTypeTokens(tokens, returnStart, nameIndex) : null
  const parameterTypes: string[] = []
  let depth = 0
  let start = openParen + 1
  for (let k = openParen + 1; k < closeParen; k++) {
    const v = tokens[k]!.value
    if (v === '(' || v === '<' || v === '[') depth++
    else if (v === ')' || v === '>' || v === ']') depth = Math.max(0, depth - 1)
    if (depth === 0 && v === ',') {
      const type = parseParameterType(tokens, start, k)
      if (type !== null) parameterTypes.push(type)
      start = k + 1
    }
  }
  if (closeParen > openParen + 1) {
    const type = parseParameterType(tokens, start, closeParen)
    if (type !== null) parameterTypes.push(type)
  }
  return { returnType, parameterTypes }
}

function scanClassBody(tokens: readonly JToken[], open: number, close: number): { fields: JavaField[]; methods: JavaMethod[] } {
  const fields: JavaField[] = []
  const methods: JavaMethod[] = []
  let i = open + 1
  let annotations: JavaAnnotation[] = []
  // Modifier tokens are skipped before a member starts; remember the two that make a field
  // non-persistent so the field is not added to the entity model at all.
  let ignoredField = false
  while (i < close) {
    const t = tokens[i]!
    if (t.value === ';') { i++; continue }
    if (t.value === '@') {
      const parsed = parseAnnotations(tokens, i, close)
      annotations.push(...parsed.annotations)
      i = parsed.next
      continue
    }
    if (t.kind === 'word' && MODIFIERS.has(t.value)) {
      if (t.value === 'static' || t.value === 'transient') ignoredField = true
      i++
      continue
    }
    if (t.value === '{') {
      const end = matchToken(tokens, i, '{', '}')
      ignoredField = false
      i = end < 0 ? close : end + 1
      continue
    }
    if (t.kind === 'word' && ['class', 'interface', 'enum', 'record'].includes(t.value)) {
      const openNested = tokens.findIndex((tok, idx) => idx > i && tok.value === '{')
      if (openNested < 0 || openNested >= close) break
      const end = matchToken(tokens, openNested, '{', '}')
      ignoredField = false
      i = end < 0 ? close : end + 1
      continue
    }
    const memberStart = i
    let j = i
    let paren = 0
    let bracket = 0
    let angle = 0
    let first: '(' | ';' | '{' | '=' | null = null
    while (j < close) {
      const v = tokens[j]!.value
      if (v === '(' && paren === 0 && bracket === 0 && angle === 0) { first = '('; break }
      if (paren === 0 && bracket === 0 && angle === 0 && (v === ';' || v === '{' || v === '=')) { first = v as ';' | '{' | '='; break }
      if (v === '(') paren++
      else if (v === ')') paren--
      else if (v === '[') bracket++
      else if (v === ']') bracket--
      else if (v === '<') angle++
      else if (v === '>') angle = Math.max(0, angle - 1)
      j++
    }
    if (first === null) break
    if (first === '(') {
      const nameTok = tokens[j - 1]
      if (nameTok === undefined || nameTok.kind !== 'word') { i = j + 1; continue }
      const closeParen = matchToken(tokens, j, '(', ')')
      if (closeParen < 0) break
      let k = closeParen + 1
      let bodyOpen = -1
      let semi = -1
      while (k < close) {
        const v = tokens[k]!.value
        if (v === '{') { bodyOpen = k; break }
        if (v === ';') { semi = k; break }
        k++
      }
      const signature = methodSignature(tokens, memberStart, j - 1, j, closeParen)
      if (bodyOpen >= 0) {
        const bodyClose = matchToken(tokens, bodyOpen, '{', '}')
        const end = bodyClose < 0 ? close - 1 : bodyClose
        methods.push({
          name: nameTok.value, line: nameTok.line, endLine: tokens[end]?.line ?? nameTok.line,
          annotations, bodyStart: bodyOpen + 1, bodyEnd: bodyClose < 0 ? close : bodyClose,
          returnType: signature.returnType, parameterTypes: signature.parameterTypes,
        })
        annotations = []
        ignoredField = false
        i = bodyClose < 0 ? close : bodyClose + 1
      } else {
        const end = semi < 0 ? close - 1 : semi
        methods.push({
          name: nameTok.value, line: nameTok.line, endLine: tokens[end]?.line ?? nameTok.line,
          annotations, bodyStart: null, bodyEnd: null,
          returnType: signature.returnType, parameterTypes: signature.parameterTypes,
        })
        annotations = []
        ignoredField = false
        i = semi < 0 ? close : semi + 1
      }
      continue
    }
    // Field: consume to its terminating top-level semicolon (initializers may contain braces/parens).
    let k = j
    let p = 0
    let b = 0
    let br = 0
    while (k < close) {
      const v = tokens[k]!.value
      if (v === '(') p++
      else if (v === ')') p--
      else if (v === '{') b++
      else if (v === '}') b--
      else if (v === '[') br++
      else if (v === ']') br--
      if (v === ';' && p === 0 && b === 0 && br === 0) break
      k++
    }
    if (k >= close) break
    let endOfDecl = k
    // Name is the last identifier before a top-level '=' or the terminating ';'.
    let depth = 0
    for (let m = memberStart; m < k; m++) {
      const v = tokens[m]!.value
      if (v === '(' || v === '{' || v === '[' || v === '<') depth++
      else if (v === ')' || v === '}' || v === ']' || v === '>') depth = Math.max(0, depth - 1)
      else if (depth === 0 && v === '=') { endOfDecl = m; break }
    }
    let nameIndex = -1
    for (let m = endOfDecl - 1; m >= memberStart; m--) {
      const tok = tokens[m]!
      if (tok.kind === 'word' && !MODIFIERS.has(tok.value)) { nameIndex = m; break }
    }
    // MyBatis-Plus does not map static or transient fields (serialVersionUID, logger constants,
    // caches). Leaving them out of the entity model keeps them from becoming phantom columns or
    // mappings that `mapping` reports as missing from DDL.
    if (nameIndex >= 0 && !ignoredField) {
      const nameTok = tokens[nameIndex]!
      fields.push({ name: nameTok.value, typeName: fieldType(tokens, memberStart, nameIndex), line: nameTok.line, annotations })
    }
    annotations = []
    ignoredField = false
    i = k + 1
  }
  return { fields, methods }
}

function scanImports(tokens: readonly JToken[]): string[] {
  const imports: string[] = []
  let depth = 0
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (t.value === '{') depth++
    else if (t.value === '}') depth = Math.max(0, depth - 1)
    if (depth === 0 && t.kind === 'word' && t.value === 'import') {
      let j = i + 1
      let raw = ''
      while (j < tokens.length && tokens[j]!.value !== ';') {
        raw += tokens[j]!.value
        j++
      }
      i = j + 1
      if (raw !== '' && !raw.startsWith('static')) imports.push(raw)
      continue
    }
    i++
  }
  return imports
}

function parseTypeRefAt(tokens: readonly JToken[], start: number, limit: number): { type: JavaTypeRef; next: number } | null {
  let i = start
  if (i >= limit) return null
  if (tokens[i]!.value === '?') {
    i++
    if (i < limit && (tokens[i]!.value === 'extends' || tokens[i]!.value === 'super')) {
      i++
      const bound = parseTypeRefAt(tokens, i, limit)
      if (bound !== null) i = bound.next
    }
    return { type: { name: '?', typeArguments: [] }, next: i }
  }
  if (tokens[i]!.kind !== 'word') return null
  let name = ''
  while (i < limit && tokens[i]!.kind === 'word') {
    name += tokens[i]!.value
    i++
    if (i < limit && tokens[i]!.value === '.') { name += '.'; i++; continue }
    break
  }
  if (name === '') return null
  const typeArguments: JavaTypeRef[] = []
  if (i < limit && tokens[i]!.value === '<') {
    i++
    while (i < limit) {
      const v = tokens[i]!.value
      if (v === '>') { i++; break }
      if (v === ',') { i++; continue }
      const nested = parseTypeRefAt(tokens, i, limit)
      if (nested === null) break
      typeArguments.push(nested.type)
      i = nested.next
      if (i < limit && tokens[i]!.value === ',') { i++; continue }
      if (i < limit && tokens[i]!.value === '>') { i++; break }
      break
    }
  }
  return { type: { name, typeArguments }, next: i }
}

function parseSupertypes(tokens: readonly JToken[], start: number, end: number): JavaTypeRef[] {
  const supertypes: JavaTypeRef[] = []
  let i = start
  while (i < end) {
    const value = tokens[i]!.value
    if (value === '<') {
      const close = matchToken(tokens, i, '<', '>')
      i = close < 0 || close >= end ? end : close + 1
      continue
    }
    if (tokens[i]!.kind === 'word' && (value === 'extends' || value === 'implements')) {
      i++
      while (i < end) {
        if (tokens[i]!.kind === 'word' && tokens[i]!.value === 'permits') break
        const parsed = parseTypeRefAt(tokens, i, end)
        if (parsed === null) { i++; break }
        supertypes.push(parsed.type)
        i = parsed.next
        if (i < end && tokens[i]!.value === ',') { i++; continue }
        break
      }
      continue
    }
    i++
  }
  return supertypes
}

export function scanJavaFile(path: string, text: string): JavaFileInfo {
  const tokens = tokenizeJava(text)
  let packageName = ''
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.kind === 'word' && tokens[i]!.value === 'package') {
      let pkg = ''
      for (let j = i + 1; j < tokens.length && tokens[j]!.value !== ';'; j++) pkg += tokens[j]!.value
      packageName = pkg
      break
    }
    if (tokens[i]?.value === ';') break
  }
  const classes: JavaClass[] = []
  let pending: JavaAnnotation[] = []
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (t.value === '@' && tokens[i + 1]?.value !== 'interface') {
      const parsed = parseAnnotations(tokens, i)
      pending.push(...parsed.annotations)
      i = parsed.next
      continue
    }
    if (t.kind === 'word' && MODIFIERS.has(t.value)) { i++; continue }
    if (t.kind === 'word' && (t.value === 'class' || t.value === 'interface' || t.value === 'enum' || t.value === 'record') && tokens[i - 1]?.value !== '.') {
      const nameTok = tokens[i + 1]
      if (nameTok === undefined || nameTok.kind !== 'word') { pending = []; i++; continue }
      let open = -1
      let p = 0
      for (let j = i + 2; j < tokens.length; j++) {
        const v = tokens[j]!.value
        if (v === '(') p++
        else if (v === ')') p--
        else if (v === '{' && p === 0) { open = j; break }
        else if (v === ';' && p === 0) break
      }
      if (open < 0) { pending = []; i++; continue }
      const close = matchToken(tokens, open, '{', '}')
      if (close < 0) { pending = []; i = tokens.length; continue }
      let baseMapperEntity: string | null = null
      for (let j = i + 2; j < open; j++) {
        if (tokens[j]?.kind === 'word' && tokens[j]!.value === 'BaseMapper' && tokens[j + 1]?.value === '<') {
          let depth = 0
          for (let k = j + 1; k < open; k++) {
            const v = tokens[k]!.value
            if (v === '<') depth++
            else if (v === '>') { depth--; if (depth === 0) break }
            else if (depth === 1 && tokens[k]!.kind === 'word') {
              if (baseMapperEntity === null) baseMapperEntity = tokens[k]!.value
              else if (tokens[k - 1]?.value === '.') baseMapperEntity += '.' + tokens[k]!.value
            }
          }
          break
        }
      }
      const fqn = packageName === '' ? nameTok.value : packageName + '.' + nameTok.value
      const draft: JavaClass = {
        name: nameTok.value, fqn, kind: t.value, line: tokens[i]!.line, endLine: tokens[close]?.line ?? tokens[i]!.line,
        annotations: pending, fields: [], methods: [], baseMapperEntity, supertypes: parseSupertypes(tokens, i + 2, open),
      }
      pending = []
      const body = scanClassBody(tokens, open, close)
      classes.push({ ...draft, fields: body.fields, methods: body.methods })
      // Continue scanning inside the class for nested type declarations.
      i = open + 1
      continue
    }
    if (t.kind === 'word' && (t.value === 'package' || t.value === 'import')) { pending = []; i++; continue }
    pending = []
    i++
  }
  return { path, packageName, lineCount: text.split('\n').length, imports: scanImports(tokens), classes, tokens }
}
