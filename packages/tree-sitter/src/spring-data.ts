/**
 * Conservative parsers for Spring Data JPA query methods. Both parsers only describe proven table
 * and column access: an unsupported construct or an unknown property is reported as an issue so the
 * caller can leave a data gap instead of guessing an edge.
 */

export interface SpringDataIssue {
  readonly kind: string
  readonly detail: string
}

export interface DerivedQueryPlan {
  readonly operation: 'read' | 'write'
  readonly properties: readonly string[]
  readonly issues: readonly SpringDataIssue[]
}

export interface DerivedQueryResolution {
  readonly plan: DerivedQueryPlan | null
  readonly issues: readonly SpringDataIssue[]
}

const PREFIXES = ['find', 'read', 'get', 'query', 'search', 'stream', 'count', 'exists', 'delete', 'remove'] as const

const OPERATOR_WORDS = new Set([
  'Is', 'Not', 'In', 'Like', 'Between', 'Greater', 'Less', 'Than', 'Equal', 'Containing', 'Contains',
  'Starting', 'Ending', 'With', 'Starts', 'Ends', 'After', 'Before', 'Null', 'NotNull', 'True', 'False',
  'Empty', 'Ignore', 'Ignoring', 'Case', 'All', 'Matches', 'Regex', 'Near', 'Within', 'Does',
])

function splitCamel(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .split(/[\s_]+/)
    .filter(Boolean)
}

function isKeywordBoundary(name: string, index: number, length: number): boolean {
  if (index < 0) return false
  const before = index === 0 ? '' : name[index - 1]!
  const after = name[index + length] ?? ''
  return (index === 0 || /[A-Za-z0-9]/.test(before)) && (after === '' || /[A-Z0-9]/.test(after))
}

function findKeyword(name: string, keyword: string, from = 0): number {
  let index = name.indexOf(keyword, from)
  while (index >= 0) {
    if (isKeywordBoundary(name, index, keyword.length)) return index
    index = name.indexOf(keyword, index + 1)
  }
  return -1
}

function findSplitKeyword(criteria: string, from: number): { index: number; length: number } | null {
  const and = findKeyword(criteria, 'And', from)
  const or = findKeyword(criteria, 'Or', from)
  const candidates = [
    ...(and >= 0 ? [{ index: and, length: 3 }] : []),
    ...(or >= 0 ? [{ index: or, length: 2 }] : []),
  ]
  if (candidates.length === 0) return null
  return candidates.sort((a, b) => a.index - b.index)[0]!
}

function validOperator(remainder: string): boolean {
  if (remainder === '') return true
  if (!/^[A-Z0-9]/.test(remainder)) return false
  const words = splitCamel(remainder)
  return words.length > 0 && words.every(word => OPERATOR_WORDS.has(word))
}

function unknownPropertyIssue(name: string, methodName: string): SpringDataIssue {
  return {
    kind: 'spring_data_unknown_property',
    detail: 'unknown property "' + name + '" (' + name.toLowerCase() + ') in derived query "' + methodName + '"',
  }
}

function longestFieldPrefix(value: string, fields: readonly string[]): { field: string; remainder: string } | null {
  const lower = value.toLowerCase()
  for (const field of fields) {
    if (value.length < field.length) continue
    if (lower.slice(0, field.length) === field.toLowerCase()) return { field, remainder: value.slice(field.length) }
  }
  return null
}

/**
 * Parse a derived query method name into table access kind and referenced entity field names.
 * Methods without a By clause are not derived queries and return a null plan without an issue.
 */
export function parseDerivedQuery(methodName: string, entityFields: readonly string[]): DerivedQueryResolution {
  let prefix: (typeof PREFIXES)[number] | null = null
  for (const candidate of PREFIXES) {
    if (methodName.startsWith(candidate) && /^[A-Z]/.test(methodName.slice(candidate.length, candidate.length + 1))) {
      prefix = candidate
      break
    }
  }
  if (prefix === null) return { plan: null, issues: [] }
  const byIndex = findKeyword(methodName, 'By', prefix.length)
  if (byIndex < 0) return { plan: null, issues: [] }
  const operation: DerivedQueryPlan['operation'] = prefix === 'delete' || prefix === 'remove' ? 'write' : 'read'
  const subject = methodName.slice(prefix.length, byIndex)
  if (splitCamel(subject).some(word => word === 'Top' || word === 'First')) {
    return {
      plan: null,
      issues: [{
        kind: 'spring_data_unsupported_query',
        detail: 'Top/First result limiting is not supported in derived query "' + methodName + '"',
      }],
    }
  }

  const issues: SpringDataIssue[] = []
  const properties: string[] = []
  const propertySet = new Set<string>()
  const addProperty = (field: string): void => {
    if (!propertySet.has(field)) { propertySet.add(field); properties.push(field) }
  }
  const fields = [...entityFields].sort((a, b) => b.length - a.length)
  let rest = methodName.slice(byIndex + 2)
  const orderIndex = findKeyword(rest, 'OrderBy')
  let criteria = rest
  let order = ''
  if (orderIndex >= 0) {
    criteria = rest.slice(0, orderIndex)
    order = rest.slice(orderIndex + 'OrderBy'.length)
    if (order === '') issues.push({ kind: 'spring_data_unsupported_query', detail: 'empty OrderBy clause in derived query "' + methodName + '"' })
  } else if (criteria === '') {
    issues.push({ kind: 'spring_data_unsupported_query', detail: 'empty criteria in derived query "' + methodName + '"' })
  }

  if (criteria !== '') {
    const parts: string[] = []
    let start = 0
    let cursor = 0
    let malformed = false
    while (cursor < criteria.length) {
      const split = findSplitKeyword(criteria, cursor)
      if (split === null) break
      if (split.index === start) { malformed = true; break }
      parts.push(criteria.slice(start, split.index))
      start = split.index + split.length
      cursor = start
    }
    if (!malformed) {
      if (start >= criteria.length) malformed = true
      else parts.push(criteria.slice(start))
    }
    if (malformed) issues.push({ kind: 'spring_data_unsupported_query', detail: 'malformed criteria in derived query "' + methodName + '"' })
    for (const part of parts) {
      const matched = longestFieldPrefix(part, fields)
      if (matched === null) {
        issues.push(unknownPropertyIssue(part, methodName))
        continue
      }
      if (validOperator(matched.remainder)) addProperty(matched.field)
      else {
        issues.push({
          kind: 'spring_data_unsupported_query',
          detail: 'unsupported operator "' + matched.remainder + '" for property "' + matched.field + '" in derived query "' + methodName + '"',
        })
      }
    }
  }

  if (order !== '') {
    let cursor = 0
    while (cursor < order.length) {
      const remaining = order.slice(cursor)
      const matched = longestFieldPrefix(remaining, fields)
      if (matched === null) {
        issues.push(unknownPropertyIssue(remaining, methodName))
        break
      }
      cursor += matched.field.length
      if (order.startsWith('Asc', cursor)) { addProperty(matched.field); cursor += 3 }
      else if (order.startsWith('Desc', cursor)) { addProperty(matched.field); cursor += 4 }
      else if (cursor === order.length) addProperty(matched.field)
      else if (cursor < order.length) {
        issues.push(unknownPropertyIssue(order.slice(cursor), methodName))
        break
      }
    }
  }

  return { plan: { operation, properties, issues }, issues }
}

// ----- JPQL single-entity subset -------------------------------------------------------------

export interface JpqlIssue {
  readonly kind: string
  readonly detail: string
}

export interface JpqlReference {
  readonly target: 'table' | 'column'
  readonly table: string
  readonly column?: string
  readonly access: 'reads' | 'writes'
}

export interface JpqlResult {
  readonly kind: 'select' | 'update' | 'delete' | 'unsupported'
  readonly refs: readonly JpqlReference[]
  readonly issues: readonly JpqlIssue[]
}

export interface JpqlEntity {
  readonly name: string
  readonly table: string
  resolveColumn(property: string): string | null
}

export type JpqlEntityResolution = JpqlEntity | null | 'ambiguous'

type JpqlTokenKind = 'word' | 'string' | 'number' | 'param' | 'symbol'

interface JpqlToken {
  readonly kind: JpqlTokenKind
  readonly value: string
  readonly pos: number
}

class JpqlAbort extends Error {
  readonly issue: JpqlIssue
  constructor(kind: string, detail: string) {
    super(detail)
    this.issue = { kind, detail }
  }
}

const COMPARISON_SYMBOLS = new Set(['=', '<>', '!=', '<', '<=', '>', '>='])
const JOIN_WORDS = new Set(['JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS'])
const ALIAS_STOP_WORDS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'ORDER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON',
  'FETCH', 'SET', 'AS', 'UNION', 'INTERSECT', 'EXCEPT', 'USING', 'VALUES', 'RETURNING', 'LIMIT', 'OFFSET',
])

function lexJpql(text: string): JpqlToken[] {
  const tokens: JpqlToken[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'") {
      const start = i
      i++
      let value = ''
      let closed = false
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") { value += "'"; i += 2; continue }
          i++
          closed = true
          break
        }
        value += text[i]!
        i++
      }
      if (!closed) throw new JpqlAbort('jpql_syntax_error', 'unterminated string literal in JPQL')
      tokens.push({ kind: 'string', value, pos: start })
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      i++
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++
      tokens.push({ kind: 'word', value: text.slice(start, i), pos: start })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      i++
      while (i < text.length && /[0-9]/.test(text[i]!)) i++
      if (text[i] === '.' && /[0-9]/.test(text[i + 1] ?? '')) {
        i++
        while (i < text.length && /[0-9]/.test(text[i]!)) i++
      }
      tokens.push({ kind: 'number', value: text.slice(start, i), pos: start })
      continue
    }
    if (ch === ':' || ch === '?') {
      const start = i
      i++
      if (ch === '?' && /[0-9]/.test(text[i] ?? '')) {
        while (i < text.length && /[0-9]/.test(text[i]!)) i++
        tokens.push({ kind: 'param', value: text.slice(start, i), pos: start })
        continue
      }
      if (/[A-Za-z0-9_$]/.test(text[i] ?? '')) {
        while (i < text.length && /[A-Za-z0-9_$]/.test(text[i]!)) i++
        tokens.push({ kind: 'param', value: text.slice(start, i), pos: start })
        continue
      }
      tokens.push({ kind: 'symbol', value: ch, pos: start })
      continue
    }
    const two = text.slice(i, i + 2)
    if (['<>', '!=', '<=', '>=', '||', '&&'].includes(two)) {
      tokens.push({ kind: 'symbol', value: two, pos: i })
      i += 2
      continue
    }
    tokens.push({ kind: 'symbol', value: ch, pos: i })
    i++
  }
  return tokens
}

class JpqlParser {
  private readonly tokens: readonly JpqlToken[]
  private readonly resolveEntity: (name: string) => JpqlEntityResolution
  private pos = 0
  private kind: JpqlResult['kind'] = 'unsupported'
  private readonly aliases = new Map<string, JpqlEntity>()
  private primary: JpqlEntity | null = null
  private readonly references = new Map<string, JpqlReference>()

  constructor(text: string, resolveEntity: (name: string) => JpqlEntityResolution) {
    this.tokens = lexJpql(text)
    this.resolveEntity = resolveEntity
  }

  execute(): JpqlResult {
    try {
      const first = this.tokens[0]
      if (first === undefined || first.kind !== 'word') this.fail('jpql_syntax_error', 'JPQL statement is empty')
      const keyword = first.value.toUpperCase()
      if (keyword === 'SELECT') { this.kind = 'select'; this.parseSelect() }
      else if (keyword === 'UPDATE') { this.kind = 'update'; this.parseUpdate() }
      else if (keyword === 'DELETE') { this.kind = 'delete'; this.parseDelete() }
      else this.fail('jpql_unsupported_statement', 'unsupported JPQL statement "' + first.value + '"')
      if (this.pos < this.tokens.length) this.failRemaining()
      return { kind: this.kind, refs: [...this.references.values()], issues: [] }
    } catch (error) {
      if (error instanceof JpqlAbort) return { kind: this.kind, refs: [], issues: [error.issue] }
      throw error
    }
  }

  private fail(kind: string, detail: string): never {
    throw new JpqlAbort(kind, detail)
  }

  private peek(offset = 0): JpqlToken | undefined {
    return this.tokens[this.pos + offset]
  }

  private atWord(word: string): boolean {
    const token = this.peek()
    return token?.kind === 'word' && token.value.toUpperCase() === word
  }

  private acceptWord(word: string): boolean {
    if (!this.atWord(word)) return false
    this.pos++
    return true
  }

  private expectWord(word: string): void {
    if (!this.acceptWord(word)) {
      const token = this.peek()
      this.fail('jpql_syntax_error', 'expected ' + word + ' in JPQL near "' + (token?.value ?? 'end') + '"')
    }
  }

  private atSymbol(value: string): boolean {
    return this.peek()?.value === value
  }

  private acceptSymbol(value: string): boolean {
    if (!this.atSymbol(value)) return false
    this.pos++
    return true
  }

  private expectSymbol(value: string): void {
    if (!this.acceptSymbol(value)) {
      const token = this.peek()
      this.fail('jpql_syntax_error', 'expected "' + value + '" in JPQL near "' + (token?.value ?? 'end') + '"')
    }
  }

  private failRemaining(): void {
    const token = this.peek()!
    const upper = token.kind === 'word' ? token.value.toUpperCase() : ''
    if (JOIN_WORDS.has(upper) || token.value === ',') this.fail('jpql_join_unsupported', 'JPQL joins are not supported near "' + token.value + '"')
    if (upper === 'UNION' || upper === 'INTERSECT' || upper === 'EXCEPT') this.fail('jpql_unsupported_statement', 'JPQL set operations are not supported')
    this.fail('jpql_syntax_error', 'unexpected JPQL token "' + token.value + '"')
  }

  private markTable(entity: JpqlEntity, access: 'reads' | 'writes'): void {
    const key = ['table', access, entity.table].join('|')
    if (!this.references.has(key)) this.references.set(key, { target: 'table', table: entity.table, access })
  }

  private markColumn(entity: JpqlEntity, property: string, access: 'reads' | 'writes'): void {
    const column = entity.resolveColumn(property)
    if (column === null) this.fail('jpql_unknown_property', 'unknown property "' + property + '" on JPQL entity "' + entity.name + '"')
    const key = ['column', access, entity.table, column].join('|')
    if (!this.references.has(key)) this.references.set(key, { target: 'column', table: entity.table, column, access })
  }

  private parseEntityName(): string {
    const token = this.peek()
    if (token?.kind !== 'word') this.fail('jpql_unknown_entity', 'expected an entity name in JPQL')
    let name = token.value
    this.pos++
    while (this.atSymbol('.')) {
      this.pos++
      const part = this.peek()
      if (part?.kind !== 'word') this.fail('jpql_unknown_entity', 'invalid qualified entity name "' + name + '"')
      name += '.' + part.value
      this.pos++
    }
    return name
  }

  private parseFromEntity(): JpqlEntity {
    const name = this.parseEntityName()
    const resolved = this.resolveEntity(name)
    if (resolved === 'ambiguous') this.fail('jpql_ambiguous_entity', 'ambiguous JPQL entity name "' + name + '"')
    if (resolved === null) this.fail('jpql_unknown_entity', 'unknown JPQL entity "' + name + '"')
    this.primary = resolved
    if (this.acceptWord('AS')) {
      const alias = this.peek()
      if (alias?.kind !== 'word' || ALIAS_STOP_WORDS.has(alias.value.toUpperCase())) {
        this.fail('jpql_syntax_error', 'expected an alias after AS in JPQL FROM clause')
      }
      this.aliases.set(alias.value.toLowerCase(), resolved)
      this.pos++
    } else {
      const alias = this.peek()
      if (alias?.kind === 'word' && !ALIAS_STOP_WORDS.has(alias.value.toUpperCase())) {
        this.aliases.set(alias.value.toLowerCase(), resolved)
        this.pos++
      }
    }
    return resolved
  }

  private parsePathParts(): string[] {
    const first = this.peek()
    if (first?.kind !== 'word') this.fail('jpql_syntax_error', 'expected a property path in JPQL near "' + (first?.value ?? 'end') + '"')
    const parts = [first.value]
    this.pos++
    while (this.atSymbol('.')) {
      this.pos++
      const next = this.peek()
      if (next?.kind !== 'word') this.fail('jpql_syntax_error', 'invalid property path in JPQL')
      parts.push(next.value)
      this.pos++
    }
    return parts
  }

  private resolvePath(parts: readonly string[], access: 'reads' | 'writes'): void {
    if (parts.length === 1) {
      const name = parts[0]!
      if (this.aliases.has(name.toLowerCase())) return
      if (this.primary === null) this.fail('jpql_unknown_property', 'unqualified property "' + name + '" has no primary entity')
      this.markColumn(this.primary, name, access)
      return
    }
    if (parts.length === 2) {
      const alias = this.aliases.get(parts[0]!.toLowerCase())
      if (alias === undefined) this.fail('jpql_unknown_property', 'unknown JPQL alias or property "' + parts.join('.') + '"')
      this.markColumn(alias, parts[1]!, access)
      return
    }
    this.fail('jpql_unsupported', 'nested JPQL property paths are not supported: "' + parts.join('.') + '"')
  }

  private parsePrimary(): void {
    const token = this.peek()
    if (token === undefined) this.fail('jpql_syntax_error', 'unexpected end of JPQL expression')
    if (token.kind === 'string' || token.kind === 'number' || token.kind === 'param') {
      this.pos++
      return
    }
    if (token.kind === 'word') {
      const upper = token.value.toUpperCase()
      if (upper === 'SELECT' || upper === 'EXISTS' && this.peek(1)?.value === '(' && this.peek(2)?.kind === 'word' && this.peek(2)!.value.toUpperCase() === 'SELECT') {
        this.fail('jpql_subquery_unsupported', 'JPQL subqueries are not supported')
      }
      if (['TRUE', 'FALSE', 'NULL', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP'].includes(upper)) {
        this.pos++
        return
      }
      if (upper === 'CASE') this.fail('jpql_unsupported', 'JPQL CASE expressions are not supported')
      if (this.peek(1)?.value === '(') {
        this.parseFunction(token.value)
        return
      }
      const parts = this.parsePathParts()
      this.resolvePath(parts, 'reads')
      return
    }
    if (token.value === '(') {
      this.pos++
      if (this.atWord('SELECT')) this.fail('jpql_subquery_unsupported', 'JPQL subqueries are not supported')
      this.parseExpression()
      this.expectSymbol(')')
      return
    }
    if (token.value === '*') { this.pos++; return }
    this.fail('jpql_syntax_error', 'unexpected token "' + token.value + '" in JPQL expression')
  }

  private parseFunction(name: string): void {
    const upper = name.toUpperCase()
    this.pos++
    this.expectSymbol('(')
    if (upper === 'CAST') {
      this.parseExpression()
      this.expectWord('AS')
      const type = this.peek()
      if (type?.kind !== 'word') this.fail('jpql_syntax_error', 'expected a CAST target type in JPQL')
      this.parsePathParts()
      this.expectSymbol(')')
      return
    }
    if (upper === 'EXTRACT') {
      const part = this.peek()
      if (part?.kind !== 'word') this.fail('jpql_syntax_error', 'expected an EXTRACT field in JPQL')
      this.pos++
      this.expectWord('FROM')
      this.parseExpression()
      this.expectSymbol(')')
      return
    }
    if (upper === 'TRIM') {
      if (this.atWord('LEADING') || this.atWord('TRAILING') || this.atWord('BOTH')) this.pos++
      if (this.acceptWord('FROM')) {
        this.parseExpression()
      } else {
        this.parseExpression()
        if (this.acceptWord('FROM')) this.parseExpression()
      }
      this.expectSymbol(')')
      return
    }
    if (this.acceptWord('DISTINCT') || this.acceptWord('ALL')) { /* aggregate modifier */ }
    if (this.acceptSymbol(')')) return
    this.parseExpression()
    while (this.acceptSymbol(',')) {
      if (this.acceptSymbol('*')) continue
      this.parseExpression()
    }
    this.expectSymbol(')')
  }

  private parseUnary(): void {
    if (this.atSymbol('+') || this.atSymbol('-')) { this.pos++; this.parseUnary(); return }
    this.parsePrimary()
  }

  private parseMultiplicative(): void {
    this.parseUnary()
    while (this.atSymbol('*') || this.atSymbol('/')) {
      this.pos++
      this.parseUnary()
    }
  }

  private parseAdditive(): void {
    this.parseMultiplicative()
    while (this.atSymbol('+') || this.atSymbol('-') || this.atSymbol('||')) {
      this.pos++
      this.parseMultiplicative()
    }
  }

  private parseComparison(): void {
    this.parseAdditive()
    const token = this.peek()
    if (token !== undefined && token.kind === 'symbol' && COMPARISON_SYMBOLS.has(token.value)) {
      this.pos++
      this.parseAdditive()
      return
    }
    if (this.acceptWord('IS')) {
      this.acceptWord('NOT')
      if (this.acceptWord('NULL') || this.acceptWord('TRUE') || this.acceptWord('FALSE') || this.acceptWord('EMPTY') || this.acceptWord('UNKNOWN')) return
      this.fail('jpql_unsupported', 'unsupported JPQL IS predicate near "' + (this.peek()?.value ?? 'end') + '"')
    }
    if (this.acceptWord('NOT') === false) { /* no negation prefix */ }
    else if (this.acceptWord('MEMBER')) {
      this.fail('jpql_unsupported', 'JPQL MEMBER OF is not supported')
    }
    if (this.acceptWord('IN')) {
      if (this.acceptSymbol('(')) {
        if (this.atWord('SELECT')) this.fail('jpql_subquery_unsupported', 'JPQL subqueries are not supported')
        this.parseExpression()
        while (this.acceptSymbol(',')) this.parseExpression()
        this.expectSymbol(')')
      } else {
        this.parseAdditive()
      }
      return
    }
    if (this.acceptWord('LIKE')) {
      this.parseAdditive()
      if (this.acceptWord('ESCAPE')) this.parseAdditive()
      return
    }
    if (this.acceptWord('BETWEEN')) {
      this.parseAdditive()
      this.expectWord('AND')
      this.parseAdditive()
      return
    }
    if (this.atWord('MEMBER')) this.fail('jpql_unsupported', 'JPQL MEMBER OF is not supported')
    if (this.acceptWord('NOT')) this.fail('jpql_syntax_error', 'unexpected NOT in JPQL predicate')
  }

  private parseNot(): void {
    if (this.acceptWord('NOT')) {
      this.parseNot()
      return
    }
    this.parseComparison()
  }

  private parseAnd(): void {
    this.parseNot()
    while (this.acceptWord('AND')) this.parseNot()
  }

  private parseOr(): void {
    this.parseAnd()
    while (this.acceptWord('OR')) this.parseAnd()
  }

  private parseExpression(): void {
    this.parseOr()
  }

  private parseSelect(): void {
    this.expectWord('SELECT')
    const selectStart = this.pos
    if (this.atWord('DISTINCT')) { /* SELECT DISTINCT does not change access */ }
    let depth = 0
    let fromIndex = -1
    for (let i = selectStart; i < this.tokens.length; i++) {
      const token = this.tokens[i]!
      if (token.value === '(') depth++
      else if (token.value === ')') depth = Math.max(0, depth - 1)
      else if (depth === 0 && token.kind === 'word' && token.value.toUpperCase() === 'FROM') { fromIndex = i; break }
    }
    if (fromIndex < 0) this.fail('jpql_unsupported', 'JPQL SELECT without a FROM clause is not supported')
    this.pos = fromIndex + 1
    const entity = this.parseFromEntity()
    this.markTable(entity, 'reads')
    const afterFrom = this.pos
    this.pos = selectStart
    if (this.acceptWord('DISTINCT')) { /* consumed */ }
    if (this.pos >= fromIndex) this.fail('jpql_unsupported', 'JPQL SELECT list must not be empty')
    this.parseSelectItem(fromIndex)
    while (this.pos < fromIndex && this.acceptSymbol(',')) this.parseSelectItem(fromIndex)
    if (this.pos !== fromIndex) this.fail('jpql_syntax_error', 'unexpected token in JPQL SELECT list near "' + (this.peek()?.value ?? 'end') + '"')
    this.pos = afterFrom

    let stage = 0
    while (this.pos < this.tokens.length) {
      const token = this.peek()!
      const upper = token.kind === 'word' ? token.value.toUpperCase() : ''
      if (JOIN_WORDS.has(upper) || token.value === ',') this.fail('jpql_join_unsupported', 'JPQL joins are not supported near "' + token.value + '"')
      if (upper === 'UNION' || upper === 'INTERSECT' || upper === 'EXCEPT') this.fail('jpql_unsupported_statement', 'JPQL set operations are not supported')
      if (this.acceptWord('WHERE')) {
        if (stage >= 1) this.fail('jpql_syntax_error', 'duplicate or out-of-order JPQL WHERE clause')
        stage = 1
        this.parseExpression()
        continue
      }
      if (this.acceptWord('GROUP')) {
        if (stage >= 2) this.fail('jpql_syntax_error', 'duplicate or out-of-order JPQL GROUP BY clause')
        this.expectWord('BY')
        stage = 2
        this.parseExpressionList()
        continue
      }
      if (this.acceptWord('HAVING')) {
        if (stage >= 3) this.fail('jpql_syntax_error', 'duplicate or out-of-order JPQL HAVING clause')
        stage = 3
        this.parseExpression()
        continue
      }
      if (this.acceptWord('ORDER')) {
        if (stage >= 4) this.fail('jpql_syntax_error', 'duplicate or out-of-order JPQL ORDER BY clause')
        this.expectWord('BY')
        stage = 4
        this.parseOrderList()
        continue
      }
      this.fail('jpql_syntax_error', 'unexpected JPQL token "' + token.value + '"')
    }
  }

  private parseSelectItem(limit: number): void {
    if (this.acceptSymbol('*')) { /* wildcard selects entity columns; table access is already recorded */ }
    else this.parseExpression()
    if (this.pos < limit) {
      if (this.acceptWord('AS')) {
        const alias = this.peek()
        if (alias?.kind !== 'word') this.fail('jpql_syntax_error', 'expected a SELECT item alias in JPQL')
        this.pos++
      } else {
        const alias = this.peek()
        if (alias?.kind === 'word' && !['FROM', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'UNION'].includes(alias.value.toUpperCase())) this.pos++
      }
    }
  }

  private parseExpressionList(): void {
    this.parseExpression()
    while (this.acceptSymbol(',')) this.parseExpression()
  }

  private parseOrderList(): void {
    do {
      this.parseExpression()
      if (!this.acceptWord('ASC') && !this.acceptWord('DESC')) { /* default direction */ }
      if (this.acceptWord('NULLS')) {
        if (!this.acceptWord('FIRST') && !this.acceptWord('LAST')) this.fail('jpql_syntax_error', 'expected FIRST or LAST after NULLS in JPQL ORDER BY')
      }
    } while (this.acceptSymbol(','))
  }

  private parseUpdate(): void {
    this.expectWord('UPDATE')
    const entity = this.parseFromEntity()
    this.markTable(entity, 'writes')
    this.expectWord('SET')
    do {
      const target = this.parsePathParts()
      this.resolvePath(target, 'writes')
      this.expectSymbol('=')
      this.parseExpression()
    } while (this.acceptSymbol(','))
    if (this.acceptWord('WHERE')) this.parseExpression()
    if (this.pos < this.tokens.length) this.failRemaining()
  }

  private parseDelete(): void {
    this.expectWord('DELETE')
    this.acceptWord('FROM')
    const entity = this.parseFromEntity()
    this.markTable(entity, 'writes')
    if (this.acceptWord('WHERE')) this.parseExpression()
    if (this.pos < this.tokens.length) this.failRemaining()
  }
}

/**
 * Parse a single-entity JPQL SELECT, UPDATE or DELETE. Any unsupported construct or unknown name
 * returns zero references along with an issue; the caller records the statement and gap.
 */
export function parseJpql(text: string, resolveEntity: (name: string) => JpqlEntityResolution): JpqlResult {
  let parser: JpqlParser
  try {
    parser = new JpqlParser(text, resolveEntity)
  } catch (error) {
    if (error instanceof JpqlAbort) return { kind: 'unsupported', refs: [], issues: [error.issue] }
    throw error
  }
  return parser.execute()
}
