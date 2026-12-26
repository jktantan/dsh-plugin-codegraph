/**
 * MyBatis mapper XML reader. It builds an element tree, resolves <include> fragments and
 * flattens dynamic tags into one SQL text while recording which lines are conditional.
 */

export interface XmlGap {
  readonly kind: string
  readonly detail: string
  readonly line: number
  readonly symbol?: string
}

export interface XmlStatement {
  readonly id: string
  readonly tag: 'select' | 'insert' | 'update' | 'delete'
  readonly line: number
  readonly sql: string
  readonly possibleLines: ReadonlySet<number>
  readonly dynamic: boolean
  /** Declared resultType / parameterType attributes, when present and non-empty. */
  readonly resultType?: string
  readonly parameterType?: string
  /** MyBatis statement-level databaseId attribute, preserved verbatim when non-blank. */
  readonly databaseId?: string
}

export interface XmlResultMapping {
  readonly column: string
  readonly property: string
  readonly line: number
}

export interface XmlResultMap {
  readonly id: string
  readonly type: string
  readonly extendsId?: string
  readonly line: number
  readonly mappings: readonly XmlResultMapping[]
}

export interface ParsedMapperXml {
  readonly path: string
  readonly namespace: string | null
  readonly lineCount: number
  readonly statements: readonly XmlStatement[]
  readonly fragments: readonly string[]
  readonly resultMaps: readonly XmlResultMap[]
  readonly gaps: readonly XmlGap[]
}

interface XmlText { readonly type: 'text'; readonly text: string; readonly line: number; readonly cdata: boolean }
interface XmlElement { readonly type: 'element'; readonly name: string; readonly attrs: Record<string, string>; readonly line: number; readonly children: XmlNode[] }
type XmlNode = XmlText | XmlElement

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'amp') return '&'
    if (e === 'quot') return '"'
    if (e === 'apos') return "'"
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16))
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10))
    return _m
  })
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) attrs[m[1]!] = decodeXml(m[2] ?? m[3] ?? '')
  return attrs
}

/** Return an attribute value verbatim when present and non-blank, otherwise undefined. */
function presentAttr(attrs: Record<string, string>, name: string): string | undefined {
  const value = attrs[name]
  return value === undefined || value.trim() === '' ? undefined : value
}

interface Builder {
  text: string
  readonly ranges: Array<{ start: number; end: number }>
}

function append(b: Builder, text: string, conditional: boolean): void {
  if (text === '') return
  const start = b.text.length
  b.text += text
  if (conditional) b.ranges.push({ start, end: b.text.length })
}

interface FlattenContext {
  readonly fragments: ReadonlyMap<string, XmlElement>
  readonly gaps: XmlGap[]
  readonly stack: string[]
}

function flattenChildren(children: readonly XmlNode[], b: Builder, conditional: boolean, ctx: FlattenContext, statementId: string): void {
  for (const child of children) {
    if (child.type === 'text') {
      append(b, child.cdata ? child.text : decodeXml(child.text), conditional)
      continue
    }
    const name = child.name.toLowerCase()
    const mark = (): void => { ctx.gaps.push({ kind: 'dynamic_sql', detail: 'dynamic SQL construct <' + child.name + '> makes its contents possible', line: child.line, symbol: statementId }) }
    if (name === 'if' || name === 'when' || name === 'otherwise') {
      mark()
      flattenChildren(child.children, b, true, ctx, statementId)
    } else if (name === 'choose') {
      flattenChildren(child.children, b, conditional, ctx, statementId)
    } else if (name === 'foreach') {
      mark()
      append(b, child.attrs.open ?? '', true)
      flattenChildren(child.children, b, true, ctx, statementId)
      append(b, child.attrs.close ?? '', true)
    } else if (name === 'where') {
      append(b, ' WHERE ', conditional)
      flattenChildren(child.children, b, conditional, ctx, statementId)
    } else if (name === 'set') {
      append(b, ' SET ', conditional)
      flattenChildren(child.children, b, conditional, ctx, statementId)
    } else if (name === 'trim') {
      const prefix = child.attrs.prefix
      if (prefix !== undefined && prefix !== '') append(b, ' ' + prefix + ' ', conditional)
      flattenChildren(child.children, b, conditional, ctx, statementId)
      const suffix = child.attrs.suffix
      if (suffix !== undefined && suffix !== '') append(b, ' ' + suffix + ' ', conditional)
    } else if (name === 'include') {
      // databaseId on <include> does not participate in fragment variant selection; keep flattening the
      // referenced fragment as before and report the unsupported selector.
      const includeDatabaseId = presentAttr(child.attrs, 'databaseId')
      if (includeDatabaseId !== undefined) {
        ctx.gaps.push({ kind: 'unsupported_sql_database_id', detail: '<include databaseId="' + includeDatabaseId + '"> is ignored: fragment variants are not selected and the included fragment is flattened as-is', line: child.line, symbol: statementId })
      }
      const refid = child.attrs.refid
      if (refid === undefined || refid === '') {
        ctx.gaps.push({ kind: 'missing_include_refid', detail: '<include> has no refid', line: child.line, symbol: statementId })
        continue
      }
      if (ctx.stack.includes(refid)) {
        ctx.gaps.push({ kind: 'include_cycle', detail: 'cyclic <include refid="' + refid + '">', line: child.line, symbol: statementId })
        continue
      }
      const fragment = ctx.fragments.get(refid)
      if (fragment === undefined) {
        ctx.gaps.push({ kind: 'missing_include', detail: '<include refid="' + refid + '"> references an unknown fragment', line: child.line, symbol: statementId })
        continue
      }
      ctx.stack.push(refid)
      flattenChildren(fragment.children, b, conditional, ctx, statementId)
      ctx.stack.pop()
    } else if (name === 'bind' || name === 'selectkey') {
      // Not SQL text in the enclosing statement.
    } else {
      ctx.gaps.push({ kind: 'unknown_xml_tag', detail: 'unrecognized SQL tag <' + child.name + '> is treated as possible', line: child.line, symbol: statementId })
      flattenChildren(child.children, b, true, ctx, statementId)
    }
  }
}

function conditionalLines(text: string, ranges: readonly { start: number; end: number }[]): Set<number> {
  const lines = new Set<number>()
  for (const r of ranges) {
    if (r.end <= r.start) continue
    let line = 1
    for (let i = 0; i < r.start; i++) if (text[i] === '\n') line++
    lines.add(line)
    for (let i = r.start; i < r.end; i++) {
      if (text[i] === '\n') { line++; lines.add(line) }
    }
  }
  return lines
}

export function parseMapperXml(path: string, source: string): ParsedMapperXml {
  const gaps: XmlGap[] = []
  const lineStarts = [0]
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1)
  const lineAt = (offset: number): number => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (lineStarts[mid]! <= offset) lo = mid; else hi = mid - 1 }
    return lo + 1
  }
  const lineCount = lineStarts.length
  const top: XmlNode[] = []
  const stack: XmlElement[] = []
  const addNode = (node: XmlNode): void => {
    const parent = stack[stack.length - 1]
    if (parent !== undefined) parent.children.push(node)
    else top.push(node)
  }
  const tagRe = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE\b[^>]*>|<\/\s*([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g
  let cursor = 0
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(source)) !== null) {
    if (m.index > cursor) {
      const raw = source.slice(cursor, m.index)
      if (raw.includes('<') && !/^\s*$/.test(raw)) {
        // A bare '<' that is not a tag is illegal XML; flag the line when it is not inside CDATA.
        gaps.push({ kind: 'xml_parse_error', detail: 'unexpected text or unclosed tag near: ' + raw.trim().slice(0, 60), line: lineAt(cursor) })
        break
      }
      addNode({ type: 'text', text: raw, line: lineAt(cursor), cdata: false })
    }
    const rawTag = m[0]
    if (m[1] !== undefined) {
      addNode({ type: 'text', text: m[1], line: lineAt(m.index), cdata: true })
    } else if (rawTag.startsWith('<!--') || rawTag.startsWith('<?') || rawTag.startsWith('<!DOCTYPE')) {
      // metadata/comment
    } else if (m[2] !== undefined) {
      const name = m[2]
      let idx = stack.length - 1
      while (idx >= 0 && stack[idx]!.name.toLowerCase() !== name.toLowerCase()) idx--
      if (idx < 0) gaps.push({ kind: 'xml_parse_error', detail: 'unexpected closing tag </' + name + '>', line: lineAt(m.index) })
      else {
        if (idx !== stack.length - 1) gaps.push({ kind: 'xml_parse_error', detail: 'unclosed tag <' + stack[stack.length - 1]!.name + '> before </' + name + '>', line: lineAt(m.index) })
        stack.splice(idx)
      }
    } else if (m[3] !== undefined) {
      const name = m[3]
      let attrsRaw = m[4] ?? ''
      let selfClosing = false
      if (/\/\s*$/.test(attrsRaw)) { selfClosing = true; attrsRaw = attrsRaw.replace(/\/\s*$/, '') }
      const element: XmlElement = { type: 'element', name, attrs: parseAttrs(attrsRaw), line: lineAt(m.index), children: [] }
      addNode(element)
      if (!selfClosing) stack.push(element)
    }
    cursor = tagRe.lastIndex
  }
  if (cursor < source.length) {
    const rest = source.slice(cursor)
    if (rest.trim() !== '') {
      if (rest.includes('<')) gaps.push({ kind: 'xml_parse_error', detail: 'unterminated tag or markup near end of file', line: lineAt(cursor) })
      else addNode({ type: 'text', text: rest, line: lineAt(cursor), cdata: false })
    }
  }
  for (const open of stack) gaps.push({ kind: 'xml_parse_error', detail: 'unclosed tag <' + open.name + '>', line: open.line })
  const elements = top.filter((n): n is XmlElement => n.type === 'element')
  const root = elements[0]
  if (root === undefined) {
    gaps.push({ kind: 'xml_parse_error', detail: 'no root element', line: 1 })
    return { path, namespace: null, lineCount, statements: [], fragments: [], resultMaps: [], gaps }
  }
  if (root.name.toLowerCase() !== 'mapper') {
    gaps.push({ kind: 'unsupported_xml_root', detail: 'root element is <' + root.name + '>, not a MyBatis <mapper>', line: root.line })
    return { path, namespace: null, lineCount, statements: [], fragments: [], resultMaps: [], gaps }
  }
  const namespaceRaw = root.attrs.namespace?.trim()
  const namespace = namespaceRaw !== undefined && namespaceRaw !== '' ? namespaceRaw : null
  if (namespace === null) gaps.push({ kind: 'missing_mapper_namespace', detail: '<mapper> has no namespace', line: root.line })
  const fragments = new Map<string, XmlElement>()
  const resultMaps: XmlResultMap[] = []
  const statements: XmlStatement[] = []
  const statementKeys = new Set<string>()
  for (const child of root.children) {
    if (child.type !== 'element') continue
    const tag = child.name.toLowerCase()
    if (tag === 'sql') {
      const id = child.attrs.id
      // databaseId on <sql> never selects between fragment variants; fragments remain keyed by id alone.
      const sqlDatabaseId = presentAttr(child.attrs, 'databaseId')
      if (sqlDatabaseId !== undefined) {
        gaps.push({ kind: 'unsupported_sql_database_id', detail: '<sql databaseId="' + sqlDatabaseId + '"> is ignored: fragment variants are not selected and the fragment is flattened as-is', line: child.line, ...id !== undefined && id !== '' ? { symbol: id } : {} })
      }
      if (id === undefined || id === '') gaps.push({ kind: 'missing_fragment_id', detail: '<sql> fragment has no id', line: child.line })
      else if (fragments.has(id)) gaps.push({ kind: 'duplicate_fragment_id', detail: 'duplicate <sql id="' + id + '"> ignored', line: child.line })
      else fragments.set(id, child)
    } else if (tag === 'resultmap') {
      const id = child.attrs.id
      const type = child.attrs.type
      if (id === undefined || id === '' || type === undefined || type === '') {
        gaps.push({ kind: 'invalid_result_map', detail: '<resultMap> needs both id and type', line: child.line })
        continue
      }
      const mappings: XmlResultMapping[] = []
      for (const sub of child.children) {
        if (sub.type !== 'element') continue
        const subName = sub.name.toLowerCase()
        if (subName === 'id' || subName === 'result') {
          const column = sub.attrs.column
          const property = sub.attrs.property
          if (column === undefined || column === '' || property === undefined || property === '') {
            gaps.push({ kind: 'invalid_result_mapping', detail: '<' + sub.name + '> needs both column and property', line: sub.line, symbol: id })
            continue
          }
          mappings.push({ column, property, line: sub.line })
        } else if (subName === 'association' || subName === 'collection') {
          gaps.push({ kind: 'nested_result_map', detail: '<' + sub.name + '> nested mappings are not analysed', line: sub.line, symbol: id })
        }
      }
      resultMaps.push({ id, type, ...(child.attrs.extends !== undefined && child.attrs.extends !== '' ? { extendsId: child.attrs.extends } : {}), line: child.line, mappings })
    } else if (tag === 'select' || tag === 'insert' || tag === 'update' || tag === 'delete') {
      const id = child.attrs.id
      if (id === undefined || id === '') { gaps.push({ kind: 'missing_statement_id', detail: '<' + tag + '> statement has no id', line: child.line }); continue }
      const databaseId = presentAttr(child.attrs, 'databaseId')
      // Statements sharing an id but carrying different databaseId values are distinct variants and are
      // all kept; only an identical id+databaseId pair is a duplicate.
      const statementKey = id + '\u0000' + (databaseId ?? '')
      if (statementKeys.has(statementKey)) {
        gaps.push({ kind: 'duplicate_statement_id', detail: 'duplicate statement id ' + id + (databaseId === undefined ? '' : ' for databaseId "' + databaseId + '"') + ' ignored', line: child.line, symbol: id })
        continue
      }
      statementKeys.add(statementKey)
      const builder: Builder = { text: '', ranges: [] }
      flattenChildren(child.children, builder, false, { fragments, gaps, stack: [] }, id)
      const possibleLines = conditionalLines(builder.text, builder.ranges)
      const resultType = child.attrs.resultType?.trim()
      const parameterType = child.attrs.parameterType?.trim()
      statements.push({
        id, tag, line: child.line, sql: builder.text, possibleLines, dynamic: builder.ranges.length > 0,
        ...resultType !== undefined && resultType !== '' ? { resultType } : {},
        ...parameterType !== undefined && parameterType !== '' ? { parameterType } : {},
        ...databaseId !== undefined ? { databaseId } : {},
      })
    } else if (tag === 'cache' || tag === 'cache-ref') {
      // not SQL
    } else {
      gaps.push({ kind: 'unknown_xml_tag', detail: 'unrecognized top-level mapper tag <' + child.name + '>', line: child.line })
    }
  }
  return { path, namespace, lineCount, statements, fragments: [...fragments.keys()], resultMaps, gaps }
}
