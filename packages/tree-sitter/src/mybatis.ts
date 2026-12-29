/**
 * MyBatis / MyBatis-Plus data layer: derives table, column, SQL statement and ORM mapping edges
 * from SQL migrations, mapper XML, Java annotations and Wrapper declarations.
 */
import type { GraphEdge, GraphNode } from './resolve.ts'
import { parseMapperXml } from './mybatis-xml.ts'
import type { ParsedMapperXml, XmlResultMap } from './mybatis-xml.ts'
import { parseSql, splitSqlStatements, tokenizeSql, snakeCase, canonicalSqlName } from './mybatis-sql.ts'
import { scanJavaFile, annotationString, annotationBoolean, annotationHasArgument } from './mybatis-java.ts'
import type { JavaAnnotation, JavaClass, JavaField, JavaFileInfo, JavaMethod, JToken } from './mybatis-java.ts'
import { DEFAULT_SQL_CONFIG, resolveSqlSource, DEFAULT_JPA_NAMING } from './sql-config.ts'
import type { JpaNaming, SqlDatabaseConfig, SqlDialect } from './sql-config.ts'
import { parseDerivedQuery, parseJpql } from './spring-data.ts'
import type { JpqlEntity, JpqlEntityResolution, JpqlReference, SpringDataIssue } from './spring-data.ts'

export interface MyBatisSource {
  readonly path: string
  readonly language: string
  readonly text: string
}

export interface MyBatisGap {
  readonly kind: string
  readonly filePath: string
  readonly detail: string
  readonly line?: number
  readonly symbol?: string
  readonly database: string
  readonly dialect: SqlDialect
}

export interface MyBatisData {
  readonly nodes: GraphNode[]
  readonly edges: GraphEdge[]
  readonly gaps: MyBatisGap[]
}

export interface MyBatisExtractionOptions {
  /** Override the default relative-path SQL routing (used by multi-root callers with namespaced paths). */
  readonly resolveSource?: (path: string) => { readonly database: string; readonly dialect: SqlDialect }
}

interface Origin {
  readonly filePath: string
  readonly language: string
  readonly line: number
}

interface EntityField {
  readonly fieldName: string
  readonly column: string | null
  /** Raw explicit annotation identifier before dialect normalization; null for conventions and unresolved constants. */
  readonly rawColumn: string | null
  readonly source: 'annotation' | 'convention'
  readonly fieldNodeId: string | null
  readonly line: number
}

interface EntityInfo {
  readonly cls: JavaClass
  readonly info: JavaFileInfo
  readonly javaPath: string
  readonly table: string
  /** Raw explicit @TableName string before dialect normalization; null for snake_case convention names. */
  readonly rawTable: string | null
  readonly unresolvedTable: boolean
  readonly fields: Map<string, EntityField>
  readonly tableSource: 'annotation' | 'convention'
  /** Database groups of mapper sources that reference this entity. */
  readonly mapperGroups: Set<string>
  /** Database groups in which this entity's table/column maps edges have been materialized. */
  readonly groups: Set<string>
  /** Mapping dialect that produced this entity: MyBatis annotations or JPA annotations. */
  readonly framework: 'mybatis' | 'jpa'
  /** JPQL entity name from @Entity(name); null when the annotation name is not a string literal. */
  readonly jpaName: string | null
}

interface EntityReference {
  readonly typeName: string
  /** Java file where the type name is written, for import/package disambiguation; absent for XML. */
  readonly info: JavaFileInfo | undefined
  /** Database group of the source that contains the reference, used for disambiguation. */
  readonly database: string
  /** Whether an unannotated scanned class may be treated as a convention entity. */
  readonly allowForce: boolean
}

interface PendingStatement {
  readonly id: string
  readonly name: string
  readonly qualifiedName: string
  readonly filePath: string
  readonly language: string
  readonly line: number
  readonly endLine: number
  readonly signature: string | null
  readonly sql: string
  readonly possibleLines: ReadonlySet<number>
  readonly methodIds: readonly string[]
  readonly origin: Origin
  readonly database: string
  readonly dialect: SqlDialect
  readonly dynamicScript?: boolean
}

const SQL_ANNOTATIONS = new Set(['Select', 'Insert', 'Update', 'Delete'])
const WRAPPER_TYPES = new Set(['LambdaQueryWrapper', 'LambdaUpdateWrapper', 'QueryWrapper', 'UpdateWrapper'])
const FILTER_METHODS = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'like', 'notLike', 'likeLeft', 'likeRight', 'between', 'notBetween', 'in', 'notIn', 'isNull', 'isNotNull'])
const READ_ALL_METHODS = new Set(['select', 'groupBy', 'orderByAsc', 'orderByDesc', 'orderBy'])
const WRITE_FIRST_METHODS = new Set(['set', 'setIncrBy', 'setDecrBy'])
const RAW_SQL_METHODS = new Set(['setSql', 'apply', 'last', 'exists', 'notExists', 'inSql', 'notInSql', 'having'])
const SPRING_REPOSITORY_INTERFACES: ReadonlySet<string> = new Set([
  'org.springframework.data.repository.Repository',
  'org.springframework.data.repository.CrudRepository',
  'org.springframework.data.repository.ListCrudRepository',
  'org.springframework.data.repository.PagingAndSortingRepository',
  'org.springframework.data.repository.ListPagingAndSortingRepository',
  'org.springframework.data.jpa.repository.JpaRepository',
])

interface StatementDialectResolution {
  readonly dialect: SqlDialect
  /** Original databaseId value when it has no dialect mapping and falls back to generic. */
  readonly unsupportedDatabaseId?: string
}

/**
 * Resolve the effective dialect of one XML statement. A statement-level MyBatis databaseId overrides
 * only the dialect resolved from the source path; the database group is always the XML path rule's.
 * `mysql` maps to the MySQL adapter, `postgresql`/`postgres` to the PostgreSQL adapter, and every
 * other value falls back to the conservative generic dialect while reporting the original value.
 */
function resolveStatementDialect(sourceDialect: SqlDialect, databaseId: string | undefined): StatementDialectResolution {
  if (databaseId === undefined || databaseId.trim() === '') return { dialect: sourceDialect }
  if (databaseId === 'mysql') return { dialect: 'mysql' }
  if (databaseId === 'postgresql' || databaseId === 'postgres') return { dialect: 'postgres' }
  return { dialect: 'generic', unsupportedDatabaseId: databaseId }
}

function node(id: string, kind: string, name: string, qualifiedName: string, origin: Origin, endLine: number, now: number, extra?: Partial<GraphNode>): GraphNode {
  return {
    id, kind, name, qualifiedName, filePath: origin.filePath, language: origin.language,
    startLine: origin.line, endLine, startColumn: 0, endColumn: 0,
    isExported: true, isAsync: false, isStatic: false, isAbstract: false,
    visibility: null, signature: null, docstring: null, typeParameters: [], decorators: [],
    updatedAt: now, isTest: false, ...extra,
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')
}

function lineHasIdentifier(sql: string, lines: ReadonlySet<number>, identifier: string): boolean {
  if (lines.size === 0) return false
  const parts = sql.split('\n')
  const re = new RegExp('(^|[^A-Za-z0-9_$])' + escapeRegExp(identifier) + '($|[^A-Za-z0-9_$])', 'i')
  for (const line of lines) {
    if (re.test(parts[line - 1] ?? '')) return true
  }
  return false
}

function splitTokenArgs(tokens: readonly JToken[]): JToken[][] {
  const out: JToken[][] = []
  let current: JToken[] = []
  let depth = 0
  for (const t of tokens) {
    if (t.value === '(' || t.value === '{' || t.value === '[') depth++
    else if (t.value === ')' || t.value === '}' || t.value === ']') depth--
    if (depth === 0 && t.value === ',') { out.push(current); current = [] }
    else current.push(t)
  }
  if (current.length > 0) out.push(current)
  return out
}

function matchToken(tokens: readonly JToken[], start: number, open: string, close: string, limit = tokens.length): number {
  let depth = 0
  for (let i = start; i < limit; i++) {
    const v = tokens[i]!.value
    if (v === open) depth++
    else if (v === close) { depth--; if (depth === 0) return i }
  }
  return -1
}

function annotationByName(annotations: readonly JavaAnnotation[], simpleName: string): JavaAnnotation | undefined {
  return annotations.find(a => a.name === simpleName || a.name.endsWith('.' + simpleName))
}

function decapitalize(name: string): string {
  if (name.length === 0) return name
  if (name.length > 1 && name[0] === name[0]!.toUpperCase() && name[1] === name[1]!.toUpperCase()) return name
  return name[0]!.toLowerCase() + name.slice(1)
}

function propertyFromLambdaGetter(getter: string): string {
  if (getter.startsWith('get') && getter.length > 3) return decapitalize(getter.slice(3))
  if (getter.startsWith('is') && getter.length > 2) return decapitalize(getter.slice(2))
  return decapitalize(getter)
}

interface WrapperVar {
  readonly varName: string
  readonly wrapperType: string
  readonly entityType: string | null
  readonly line: number
}

interface WrapperCall {
  readonly name: string
  readonly args: readonly JToken[]
  readonly line: number
}

export function extractMyBatisData(sources: readonly MyBatisSource[], existingNodes: readonly GraphNode[], now: number, sqlConfig?: SqlDatabaseConfig, jpaNaming: JpaNaming = DEFAULT_JPA_NAMING, options?: MyBatisExtractionOptions): MyBatisData {
  const config = sqlConfig ?? DEFAULT_SQL_CONFIG
  const resolvedSources = new Map<string, ReturnType<typeof resolveSqlSource>>()
  function resolveSource(path: string): ReturnType<typeof resolveSqlSource> {
    let resolved = resolvedSources.get(path)
    if (resolved === undefined) {
      resolved = options?.resolveSource?.(path) ?? resolveSqlSource(path, config)
      resolvedSources.set(path, resolved)
    }
    return resolved
  }
  function tableKey(database: string, table: string): string { return database + '\u0000' + table }
  function tableId(database: string, table: string): string { return 'table:' + database + ':' + table }
  function columnId(database: string, table: string, column: string): string { return 'column:' + database + ':' + table + '.' + column }
  function columnQualifiedName(table: string, column: string): string { return 'column:' + table + '.' + column }
  function dialectForDatabase(database: string): SqlDialect {
    for (const rule of config.rules) if (rule.database === database) return rule.dialect
    return 'generic'
  }
  /** Normalize one explicit identifier with the dialect of the database group being materialized. */
  function entityTableName(entity: EntityInfo, dialect: SqlDialect): string {
    return entity.rawTable === null ? entity.table : canonicalSqlName(entity.rawTable, dialect)
  }
  function entityFieldColumn(field: EntityField, dialect: SqlDialect): string | null {
    if (field.column === null) return null
    return field.rawColumn === null ? field.column : canonicalSqlName(field.rawColumn, dialect)
  }
  const nodes: GraphNode[] = []
  const nodeById = new Map<string, GraphNode>()
  const edges: GraphEdge[] = []
  const gaps: MyBatisGap[] = []
  const colKeySet = new Map<string, Set<string>>()
  const ddlColumns = new Map<string, Set<string>>()
  const retiredColumns = new Map<string, { database: string; table: string; column: string }>()
  const pendingStatements: PendingStatement[] = []
  const resultMapOwners: { xml: ParsedMapperXml; map: XmlResultMap }[] = []

  function addNode(next: GraphNode): GraphNode {
    if (!nodeById.has(next.id)) {
      nodes.push(next)
      nodeById.set(next.id, next)
    }
    return nodeById.get(next.id)!
  }

  function addEdge(edge: GraphEdge): void {
    const certainty = edge.metadata?.certainty
    const source = edge.metadata?.source
    const resultMap = edge.metadata?.resultMap
    const key = [edge.source, edge.target, edge.kind, certainty ?? '', source ?? '', resultMap ?? ''].join('|')
    const existingIndex = edges.findIndex(e => [e.source, e.target, e.kind, e.metadata?.certainty ?? '', e.metadata?.source ?? '', e.metadata?.resultMap ?? ''].join('|') === key)
    if (existingIndex >= 0) return
    if (edge.kind === 'reads' || edge.kind === 'writes') {
      const baseKey = [edge.source, edge.target, edge.kind].join('|')
      const possibleIndex = edges.findIndex(e => [e.source, e.target, e.kind].join('|') === baseKey && e.metadata?.certainty === 'possible')
      if (possibleIndex >= 0 && certainty === 'certain') { edges[possibleIndex] = edge; return }
      if (possibleIndex >= 0 && certainty === 'possible') return
    }
    edges.push(edge)
  }

  function ensureTable(database: string, table: string, origin: Origin): void {
    const id = tableId(database, table)
    if (table === '' || nodeById.has(id)) return
    addNode(node(id, 'table', table, table, origin, origin.line, now))
  }

  function setColumnDdl(database: string, table: string, column: string, declared: boolean): void {
    const id = columnId(database, table, column)
    if (declared) retiredColumns.delete(id)
    const existing = nodeById.get(id)
    if (existing === undefined) return
    const has = existing.decorators.includes('ddl')
    if (has === declared) return
    const decorators = declared ? [...existing.decorators, 'ddl'] : existing.decorators.filter(decorator => decorator !== 'ddl')
    const updated: GraphNode = { ...existing, decorators }
    const index = nodes.findIndex(n => n.id === id)
    if (index >= 0) nodes[index] = updated
    nodeById.set(id, updated)
  }

  function ensureColumn(database: string, table: string, column: string, origin: Origin, ddl = false, provenance = 'mybatis'): void {
    ensureTable(database, table, origin)
    const key = tableKey(database, table)
    let cols = colKeySet.get(key)
    if (cols === undefined) { cols = new Set(); colKeySet.set(key, cols) }
    cols.add(column)
    const id = columnId(database, table, column)
    if (ddl) {
      retiredColumns.delete(id)
      let ddlCols = ddlColumns.get(key)
      if (ddlCols === undefined) { ddlCols = new Set(); ddlColumns.set(key, ddlCols) }
      ddlCols.add(column)
    }
    if (!nodeById.has(id)) {
      // The `ddl` decorator records that the column was declared by SQL DDL, not merely named by
      // a query or entity mapping; mapping diagnostics use it to tell a missing DDL column apart.
      addNode(node(id, 'column', column, columnQualifiedName(table, column), origin, origin.line, now, ddl ? { decorators: ['ddl'] } : undefined))
      addEdge({ source: tableId(database, table), target: id, kind: 'defines', line: origin.line, provenance, metadata: { database } })
    } else if (ddl) {
      setColumnDdl(database, table, column, true)
    }
  }

  // ----- Phase 1: SQL files -------------------------------------------------
  const sqlSources = sources.filter(s => s.language === 'sql' || s.path.toLowerCase().endsWith('.sql'))

  function recordSqlIssues(issues: readonly { kind: string; detail: string; line?: number }[], baseLine: number, origin: Origin, database: string, dialect: SqlDialect, symbol?: string): void {
    for (const issue of issues) {
      gaps.push({ kind: issue.kind, detail: issue.detail, filePath: origin.filePath, line: baseLine + (issue.line ?? 1) - 1, ...symbol === undefined ? {} : { symbol }, database, dialect })
    }
  }

  for (const source of sqlSources) {
    const { database, dialect } = resolveSource(source.path)
    const segments = splitSqlStatements(source.text, dialect)
    let sqlOrdinal = 0
    for (const segment of segments) {
      const trimmed = segment.text.trim()
      if (trimmed === '') continue
      const parsed = parseSql(segment.text, { dialect })
      const origin: Origin = { filePath: source.path, language: source.language, line: segment.startLine }
      if (parsed.kind === 'ddl' && parsed.ddl !== undefined) {
        const table = parsed.ddl.table
        ensureTable(database, table, origin)
        const key = tableKey(database, table)
        for (const action of parsed.ddl.actions) {
          if (action.kind === 'add' || action.kind === 'modify') {
            ensureColumn(database, table, action.column, origin, true)
          } else if (action.kind === 'change') {
            const ddlCols = ddlColumns.get(key)
            if (action.newColumn !== undefined) {
              ensureColumn(database, table, action.newColumn, origin, true)
              if (action.column !== action.newColumn) {
                ddlCols?.delete(action.column)
                setColumnDdl(database, table, action.column, false)
                retiredColumns.set(columnId(database, table, action.column), { database, table, column: action.column })
              }
            } else ensureColumn(database, table, action.column, origin, true)
          } else if (action.kind === 'drop') {
            ddlColumns.get(key)?.delete(action.column)
            setColumnDdl(database, table, action.column, false)
            retiredColumns.set(columnId(database, table, action.column), { database, table, column: action.column })
          }
        }
        if (parsed.issues.length > 0) recordSqlIssues(parsed.issues, segment.startLine, origin, database, dialect)
        continue
      }
      if (parsed.kind === 'invalid') {
        if (parsed.issues.length > 0) recordSqlIssues(parsed.issues, segment.startLine, origin, database, dialect)
        else gaps.push({ kind: 'sql_syntax_error', detail: 'SQL statement could not be parsed', filePath: source.path, line: segment.startLine, database, dialect })
        continue
      }
      if (parsed.kind === 'dml') {
        sqlOrdinal++
        const id = 'statement:' + source.path + '#sql:' + sqlOrdinal
        pendingStatements.push({
          id, name: 'sql:' + sqlOrdinal, qualifiedName: source.path + '#sql:' + sqlOrdinal,
          filePath: source.path, language: source.language, line: segment.startLine, endLine: segment.startLine + segment.text.split('\n').length - 1,
          signature: parsed.type ?? null, sql: segment.text, possibleLines: new Set(), methodIds: [], origin, database, dialect,
        })
        continue
      }
      // Standalone files also carry views, session directives and migration control statements. They
      // are outside the v1 data model, so report them rather than silently dropping or guessing at them.
      if (parsed.kind === 'other' && tokenizeSql(segment.text, dialect).length > 0) {
        gaps.push({ kind: 'unsupported_sql_statement', detail: 'SQL statement shape is not supported by the v1 data extractor', filePath: source.path, line: segment.startLine, database, dialect })
      }
    }
  }

  // ----- Phase 2: Java scan and entities ------------------------------------
  const javaInfos: JavaFileInfo[] = []
  for (const source of sources) {
    if (source.language !== 'java' && !source.path.endsWith('.java')) continue
    javaInfos.push(scanJavaFile(source.path, source.text))
  }
  const classByName = new Map<string, { info: JavaFileInfo; cls: JavaClass }>()
  const classByFqn = new Map<string, { info: JavaFileInfo; cls: JavaClass }>()
  const classesBySimple = new Map<string, { info: JavaFileInfo; cls: JavaClass }[]>()
  for (const info of javaInfos) {
    for (const cls of info.classes) {
      if (!classByName.has(cls.name)) classByName.set(cls.name, { info, cls })
      if (!classByFqn.has(cls.fqn)) classByFqn.set(cls.fqn, { info, cls })
      const sameSimple = classesBySimple.get(cls.name) ?? []
      sameSimple.push({ info, cls })
      classesBySimple.set(cls.name, sameSimple)
    }
  }
  const entityByClass = new Map<JavaClass, EntityInfo>()
  const entitiesBySimple = new Map<string, EntityInfo[]>()
  const entitiesByFqn = new Map<string, EntityInfo>()
  const resolvedEntities: EntityInfo[] = []
  /** Spring Data repository interfaces discovered after entity resolution; included in typed-field calls. */
  const springRepositoryClasses = new Set<JavaClass>()

  function existingClassNode(info: JavaFileInfo, cls: JavaClass): GraphNode | undefined {
    const candidates = existingNodes.filter(n => n.filePath === info.path && n.name === cls.name && ['class', 'interface', 'enum', 'record', 'struct'].includes(n.kind))
    if (candidates.length === 0) return undefined
    return candidates.slice().sort((a, b) => Math.abs(a.startLine - cls.line) - Math.abs(b.startLine - cls.line))[0]
  }

  function existingFieldNode(info: JavaFileInfo, cls: JavaClass, fieldName: string, line: number): GraphNode | undefined {
    const candidates = existingNodes.filter(n => n.filePath === info.path && n.name === fieldName && ['field', 'property', 'variable'].includes(n.kind) && (n.qualifiedName.includes('.' + cls.name + '.') || n.qualifiedName.includes('::' + cls.name + '.') || n.qualifiedName.includes('::' + fieldName)))
    if (candidates.length === 0) {
      const loose = existingNodes.filter(n => n.filePath === info.path && n.name === fieldName && ['field', 'property', 'variable'].includes(n.kind))
      if (loose.length === 0) return undefined
      return loose.slice().sort((a, b) => Math.abs(a.startLine - line) - Math.abs(b.startLine - line))[0]
    }
    return candidates.slice().sort((a, b) => Math.abs(a.startLine - line) - Math.abs(b.startLine - line))[0]
  }

  function existingMethodNode(info: JavaFileInfo, methodName: string, line: number): GraphNode | undefined {
    const candidates = existingNodes.filter(n => n.filePath === info.path && n.name === methodName && n.kind === 'method')
    if (candidates.length === 0) return undefined
    return candidates.slice().sort((a, b) => Math.abs(a.startLine - line) - Math.abs(b.startLine - line))[0]
  }

  function registerEntity(entity: EntityInfo): EntityInfo {
    entityByClass.set(entity.cls, entity)
    resolvedEntities.push(entity)
    if (!entitiesByFqn.has(entity.cls.fqn)) entitiesByFqn.set(entity.cls.fqn, entity)
    const list = entitiesBySimple.get(entity.cls.name) ?? []
    list.push(entity)
    entitiesBySimple.set(entity.cls.name, list)
    return entity
  }

  // Resolve an entity's table and field metadata once. Materializing it into a database group is a
  // separate step: the same code nodes may map into several groups without being duplicated.
  function resolveEntityDescriptor(info: JavaFileInfo, cls: JavaClass, force: boolean): EntityInfo | null {
    const known = entityByClass.get(cls)
    if (known !== undefined) return known
    const own = resolveSource(info.path)
    const tableAnn = annotationByName(cls.annotations, 'TableName')
    const hasFieldAnn = cls.fields.some(f => annotationByName(f.annotations, 'TableField') !== undefined || annotationByName(f.annotations, 'TableId') !== undefined)
    const entityAnn = annotationByName(cls.annotations, 'Entity')
    if (entityAnn !== undefined) {
      // A bare @Entity is accepted as JPA for source-only fixtures, but a conflicting MyBatis @TableName/@TableField
      // wins unless an import proves this annotation is jakarta/javax.persistence.Entity.
      const persistenceImport = info.imports.some(name => name === 'jakarta.persistence.Entity' || name === 'javax.persistence.Entity' || name === 'jakarta.persistence.*' || name === 'javax.persistence.*')
      const persistencePackage = info.packageName === 'jakarta.persistence' || info.packageName === 'javax.persistence'
      if (persistenceImport || persistencePackage || (tableAnn === undefined && !hasFieldAnn)) return resolveJpaEntityDescriptor(info, cls)
    }
    if (tableAnn === undefined && !hasFieldAnn && !force) return null
    if (tableAnn !== undefined) {
      const parsed = annotationString(tableAnn)
      if (parsed.constant || parsed.value === null || parsed.value.trim() === '') {
        gaps.push({ kind: 'entity_table_constant', detail: 'table name in @TableName is not a string literal', filePath: info.path, line: tableAnn.line, symbol: cls.name, database: own.database, dialect: own.dialect })
        return registerEntity({ cls, info, javaPath: info.path, table: '', rawTable: null, unresolvedTable: true, fields: new Map(), tableSource: 'annotation', mapperGroups: new Set(), groups: new Set(), framework: 'mybatis', jpaName: null })
      }
    }
    const rawTable = tableAnn === undefined ? null : annotationString(tableAnn).value ?? ''
    const table = rawTable === null ? snakeCase(cls.name) : canonicalSqlName(rawTable)
    const fields = new Map<string, EntityField>()
    const entity: EntityInfo = {
      cls, info, javaPath: info.path, table, rawTable, unresolvedTable: false, fields,
      tableSource: tableAnn !== undefined ? 'annotation' : 'convention', mapperGroups: new Set(), groups: new Set(), framework: 'mybatis', jpaName: null,
    }
    registerEntity(entity)
    for (const field of cls.fields) {
      const tableFieldAnn = annotationByName(field.annotations, 'TableField')
      const tableIdAnn = annotationByName(field.annotations, 'TableId')
      const explicitAnn = tableFieldAnn ?? tableIdAnn
      if (tableFieldAnn !== undefined && annotationBoolean(tableFieldAnn, 'exist') === false) continue
      let column: string | null = null
      let rawColumn: string | null = null
      let source: 'annotation' | 'convention' = 'convention'
      if (explicitAnn !== undefined) {
        const parsed = annotationString(explicitAnn)
        if (parsed.constant) {
          gaps.push({ kind: 'entity_column_constant', detail: 'column name in @' + explicitAnn.name + ' is not a string literal', filePath: info.path, line: explicitAnn.line, symbol: cls.name + '.' + field.name, database: own.database, dialect: own.dialect })
          fields.set(field.name, { fieldName: field.name, column: null, rawColumn: null, source: 'annotation', fieldNodeId: null, line: field.line })
          continue
        }
        if (parsed.value !== null && parsed.value.trim() !== '') {
          rawColumn = parsed.value
          column = canonicalSqlName(parsed.value)
          source = 'annotation'
        } else column = snakeCase(field.name)
      } else column = snakeCase(field.name)
      const fieldNode = existingFieldNode(info, cls, field.name, field.line)
      fields.set(field.name, { fieldName: field.name, column, rawColumn, source, fieldNodeId: fieldNode?.id ?? null, line: field.line })
    }
    return entity
  }

  /** Build one entity's table/column nodes and maps edges inside a single database group. */
  function materializeEntity(entity: EntityInfo, database: string, mapperReference: boolean): void {
    if (entity.unresolvedTable) return
    if (mapperReference) entity.mapperGroups.add(database)
    if (entity.groups.has(database)) return
    entity.groups.add(database)
    const dialect = dialectForDatabase(database)
    const table = entityTableName(entity, dialect)
    const origin: Origin = { filePath: entity.javaPath, language: 'java', line: entity.cls.line }
    const definesProvenance = entity.framework === 'jpa' ? 'jpa-mapping' : 'mybatis'
    const mappingProvenance = entity.framework === 'jpa' ? 'jpa-mapping' : 'mybatis-mapping'
    ensureTable(database, table, origin)
    for (const field of entity.fields.values()) {
      const column = entityFieldColumn(field, dialect)
      if (column === null) continue
      ensureColumn(database, table, column, origin, false, definesProvenance)
      if (field.fieldNodeId !== null) {
        addEdge({ source: field.fieldNodeId, target: columnId(database, table, column), kind: 'maps', line: field.line, provenance: mappingProvenance, metadata: { source: field.source, database } })
      }
    }
    const classNode = existingClassNode(entity.info, entity.cls)
    if (classNode !== undefined) {
      addEdge({ source: classNode.id, target: tableId(database, table), kind: 'maps', line: entity.cls.line, provenance: mappingProvenance, metadata: { source: entity.tableSource, database } })
    }
  }

  // ----- JPA entity descriptors ---------------------------------------------
  function jpaConventionName(name: string): string {
    return canonicalSqlName(jpaNaming === 'literal' ? name : snakeCase(name))
  }

  /** Own fields plus fields inherited through @MappedSuperclass ancestors. */
  function jpaFieldOwners(info: JavaFileInfo, cls: JavaClass, visited: Set<JavaClass>, reportInheritance: boolean): { info: JavaFileInfo; cls: JavaClass; field: JavaField }[] {
    if (visited.has(cls)) return []
    visited.add(cls)
    const out: { info: JavaFileInfo; cls: JavaClass; field: JavaField }[] = []
    const own = resolveSource(info.path)
    for (const supertype of cls.supertypes) {
      const resolved = resolveClassReference(supertype.name, own.database, info)
      if (resolved === null) continue
      if (annotationByName(resolved.cls.annotations, 'MappedSuperclass') !== undefined) {
        out.push(...jpaFieldOwners(resolved.info, resolved.cls, visited, reportInheritance))
      } else if (reportInheritance && annotationByName(resolved.cls.annotations, 'Entity') !== undefined) {
        gaps.push({ kind: 'jpa_entity_inheritance_unsupported', detail: 'fields of @Entity superclass ' + resolved.cls.name + ' are not inherited; only @MappedSuperclass is mapped', filePath: info.path, line: cls.line, symbol: cls.name, database: own.database, dialect: own.dialect })
      }
    }
    for (const field of cls.fields) out.push({ info, cls, field })
    return out
  }

  /**
   * Build a JPA entity descriptor. Only fields with a statically known column participate;
   * embedded/association mappings outside the phase-1 subset either record a gap or stay unmapped.
   */
  function resolveJpaEntityDescriptor(info: JavaFileInfo, cls: JavaClass): EntityInfo {
    const own = resolveSource(info.path)
    const entityAnn = annotationByName(cls.annotations, 'Entity')!
    let jpaName: string | null = cls.name
    const parsedName = annotationString(entityAnn, 'name')
    if (parsedName.constant) {
      gaps.push({ kind: 'entity_name_constant', detail: 'entity name in @Entity is not a string literal', filePath: info.path, line: entityAnn.line, symbol: cls.name, database: own.database, dialect: own.dialect })
      jpaName = null
    } else if (parsedName.value !== null && parsedName.value.trim() !== '') jpaName = parsedName.value
    const tableAnn = annotationByName(cls.annotations, 'Table')
    let rawTable: string | null = null
    let tableSource: 'annotation' | 'convention' = 'convention'
    let unresolvedTable = false
    if (tableAnn !== undefined) {
      const parsed = annotationString(tableAnn, 'name')
      if (parsed.constant) {
        gaps.push({ kind: 'entity_table_constant', detail: 'table name in @Table is not a string literal', filePath: info.path, line: tableAnn.line, symbol: cls.name, database: own.database, dialect: own.dialect })
        unresolvedTable = true
      } else if (parsed.value !== null && parsed.value.trim() !== '') {
        rawTable = parsed.value
        tableSource = 'annotation'
      }
    }
    const table = rawTable === null ? jpaConventionName(cls.name) : canonicalSqlName(rawTable)
    const fields = new Map<string, EntityField>()
    const entity: EntityInfo = {
      cls, info, javaPath: info.path, table, rawTable, unresolvedTable, fields, tableSource,
      mapperGroups: new Set(), groups: new Set(), framework: 'jpa', jpaName,
    }
    registerEntity(entity)
    if (unresolvedTable) return entity
    for (const owner of jpaFieldOwners(info, cls, new Set(), true)) {
      const field = owner.field
      if (annotationByName(field.annotations, 'Transient') !== undefined) continue
      const embedded = annotationByName(field.annotations, 'Embedded') ?? annotationByName(field.annotations, 'EmbeddedId') ?? annotationByName(field.annotations, 'ElementCollection')
      if (embedded !== undefined) {
        gaps.push({ kind: embedded.name.endsWith('ElementCollection') ? 'jpa_collection_unsupported' : 'jpa_embedded_unsupported', detail: '@' + embedded.name + ' field ' + cls.name + '.' + field.name + ' is not flattened in phase 1', filePath: info.path, line: embedded.line, symbol: cls.name + '.' + field.name, database: own.database, dialect: own.dialect })
        continue
      }
      const toMany = annotationByName(field.annotations, 'OneToMany') ?? annotationByName(field.annotations, 'ManyToMany')
      if (toMany !== undefined) continue
      const toOne = annotationByName(field.annotations, 'ManyToOne') ?? annotationByName(field.annotations, 'OneToOne')
      let explicitAnn: JavaAnnotation | undefined
      if (toOne !== undefined) {
        const joinColumn = annotationByName(field.annotations, 'JoinColumn')
        if (joinColumn === undefined) continue
        const parsed = annotationString(joinColumn, 'name')
        if (parsed.constant) {
          gaps.push({ kind: 'entity_column_constant', detail: 'column name in @JoinColumn is not a string literal', filePath: info.path, line: joinColumn.line, symbol: cls.name + '.' + field.name, database: own.database, dialect: own.dialect })
          fields.set(field.name, { fieldName: field.name, column: null, rawColumn: null, source: 'annotation', fieldNodeId: null, line: field.line })
          continue
        }
        if (parsed.value === null || parsed.value.trim() === '') continue
        explicitAnn = joinColumn
      } else {
        explicitAnn = annotationByName(field.annotations, 'Column')
      }
      let column: string | null = null
      let rawColumn: string | null = null
      let source: 'annotation' | 'convention' = 'convention'
      if (explicitAnn !== undefined) {
        const parsed = annotationString(explicitAnn, 'name')
        if (parsed.constant) {
          gaps.push({ kind: 'entity_column_constant', detail: 'column name in @' + explicitAnn.name + ' is not a string literal', filePath: info.path, line: explicitAnn.line, symbol: cls.name + '.' + field.name, database: own.database, dialect: own.dialect })
          fields.set(field.name, { fieldName: field.name, column: null, rawColumn: null, source: 'annotation', fieldNodeId: null, line: field.line })
          continue
        }
        if (parsed.value !== null && parsed.value.trim() !== '') {
          rawColumn = parsed.value
          column = canonicalSqlName(parsed.value)
          source = 'annotation'
        } else column = jpaConventionName(field.name)
      } else column = jpaConventionName(field.name)
      const fieldNode = existingFieldNode(owner.info, owner.cls, field.name, field.line)
      fields.set(field.name, { fieldName: field.name, column, rawColumn, source, fieldNodeId: fieldNode?.id ?? null, line: field.line })
    }
    return entity
  }

  function simpleImportFqn(info: JavaFileInfo | undefined, simple: string): string | null {
    if (info === undefined) return null
    for (const imported of info.imports) {
      if (imported.endsWith('.*')) continue
      if ((imported.split('.').pop() ?? imported) === simple) return imported
    }
    return null
  }

  function wildcardImportPackages(info: JavaFileInfo | undefined): string[] {
    if (info === undefined) return []
    return info.imports.filter(imported => imported.endsWith('.*')).map(imported => imported.slice(0, -2))
  }

  function chooseTypeCandidate<T extends { readonly info: JavaFileInfo; readonly cls: JavaClass }>(
    candidates: readonly T[],
    typeName: string,
    preferredDatabase: string | undefined,
    fromInfo: JavaFileInfo | undefined,
    groupsOf?: (candidate: T) => ReadonlySet<string>,
  ): T | null {
    if (candidates.length === 0) return null
    const simple = typeName.split('.').pop() ?? typeName
    let pool = candidates.slice()
    if (fromInfo !== undefined) {
      const explicit = simpleImportFqn(fromInfo, simple)
      if (explicit !== null) {
        const matched = pool.filter(candidate => candidate.cls.fqn === explicit)
        if (matched.length === 0) return null
        pool = matched
      }
    }
    const wildcards = wildcardImportPackages(fromInfo)
    const samePackageFqn = fromInfo === undefined ? null : (fromInfo.packageName === '' ? simple : fromInfo.packageName + '.' + simple)
    let bestScore = -1
    const winners: T[] = []
    for (const candidate of pool) {
      let score = 0
      if (fromInfo !== undefined) {
        if (candidate.cls.fqn === samePackageFqn) score = Math.max(score, 4)
        else if (wildcards.some(pkg => pkg + '.' + simple === candidate.cls.fqn)) score = Math.max(score, 3)
      }
      if (preferredDatabase !== undefined && resolveSource(candidate.info.path).database === preferredDatabase) score = Math.max(score, 2)
      if (preferredDatabase !== undefined && groupsOf !== undefined && groupsOf(candidate).has(preferredDatabase)) score = Math.max(score, 1)
      if (score > bestScore) { bestScore = score; winners.length = 0; winners.push(candidate) }
      else if (score === bestScore) winners.push(candidate)
    }
    if (bestScore <= 0) return pool.length === 1 ? pool[0]! : null
    return winners.length === 1 ? winners[0]! : null
  }

  function resolveClassReference(typeName: string, preferredDatabase: string | undefined, fromInfo?: JavaFileInfo): { info: JavaFileInfo; cls: JavaClass } | null {
    const normalized = typeName.replace(/<[\s\S]*>$/, '').trim()
    if (normalized === '') return null
    if (normalized.includes('.')) return classByFqn.get(normalized) ?? null
    return chooseTypeCandidate(classesBySimple.get(normalized) ?? [], normalized, preferredDatabase, fromInfo)
  }

  const noDatabaseGroups: ReadonlySet<string> = new Set()

  /**
   * Resolve an entity descriptor for a type reference without materializing ownership. A qualified
   * name must match exactly; a simple name is disambiguated by the referencing file's imports/package
   * first, then by whether the candidate's own Java path belongs to the reference's database group.
   * Unannotated classes that a forced convention lookup could build compete with registered entities so
   * an entity in another database group cannot capture the reference just by being the only registered
   * candidate for its simple name.
   */
  function findEntityByType(typeName: string, preferredDatabase?: string, fromInfo?: JavaFileInfo, allowForce = true): EntityInfo | null {
    const normalized = typeName.replace(/<[\s\S]*>$/, '').trim()
    if (normalized === '') return null
    if (normalized.includes('.')) {
      const exact = entitiesByFqn.get(normalized)
      if (exact !== undefined) return exact
      if (!allowForce) return null
      const found = classByFqn.get(normalized)
      return found === undefined ? null : resolveEntityDescriptor(found.info, found.cls, true)
    }
    const simple = normalized
    const candidates: { info: JavaFileInfo; cls: JavaClass; entity?: EntityInfo }[] = (entitiesBySimple.get(simple) ?? [])
      .map(entity => ({ info: entity.info, cls: entity.cls, entity }))
    if (allowForce) {
      for (const candidate of classesBySimple.get(simple) ?? []) {
        if (entityByClass.has(candidate.cls)) continue
        candidates.push(candidate)
      }
    }
    const chosen = chooseTypeCandidate(
      candidates, simple, preferredDatabase, fromInfo,
      candidate => candidate.entity?.groups ?? noDatabaseGroups,
    )
    if (chosen === null) return null
    return chosen.entity ?? resolveEntityDescriptor(chosen.info, chosen.cls, true)
  }

  /** A mapper reference makes the entity belong to the referencing source's database group. */
  function referenceEntityForMapper(reference: EntityReference, database: string): EntityInfo | null {
    const entity = findEntityByType(reference.typeName, reference.database, reference.info, reference.allowForce)
    if (entity === null) return null
    materializeEntity(entity, database, true)
    return entity
  }

  /** Look up a Wrapper's entity descriptor without materializing ownership maps in any group. */
  function referenceEntityForUsage(reference: EntityReference): EntityInfo | null {
    return findEntityByType(reference.typeName, reference.database, reference.info, reference.allowForce)
  }

  function materializeFallbacks(): void {
    for (const entity of resolvedEntities) {
      if (entity.unresolvedTable || entity.mapperGroups.size > 0) continue
      materializeEntity(entity, resolveSource(entity.javaPath).database, false)
    }
  }

  for (const info of javaInfos) {
    for (const cls of info.classes) resolveEntityDescriptor(info, cls, false)
  }

  // ----- Phase 3: Mapper XML (resultMap + statements) ------------------------
  const xmlMappers: ParsedMapperXml[] = []
  for (const source of sources) {
    if (source.language !== 'xml' && !source.path.endsWith('.xml')) continue
    if (!/<mapper\b/.test(source.text)) continue
    const xml = parseMapperXml(source.path, source.text)
    xmlMappers.push(xml)
    const { database, dialect } = resolveSource(xml.path)
    for (const gap of xml.gaps) {
      if (gap.kind === 'dynamic_sql') continue
      gaps.push({ kind: gap.kind, detail: gap.detail, filePath: xml.path, line: gap.line, ...gap.symbol === undefined ? {} : { symbol: gap.symbol }, database, dialect })
    }
    for (const map of xml.resultMaps) resultMapOwners.push({ xml, map })
  }

  // ----- Entity type references from mapper sources -------------------------
  function typeNamesIn(type: string | null | undefined): string[] {
    if (type === null || type === undefined) return []
    const names: string[] = []
    const re = /[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/g
    let match: RegExpExecArray | null
    while ((match = re.exec(type)) !== null) {
      const name = match[0].replace(/\s+/g, '')
      if (['void', 'boolean', 'byte', 'short', 'int', 'long', 'float', 'double', 'char', 'var', 'extends', 'super', 'final'].includes(name)) continue
      if (!names.includes(name)) names.push(name)
    }
    return names
  }

  function javaTypeReferences(info: JavaFileInfo, types: readonly (string | null | undefined)[], allowForce: boolean): EntityReference[] {
    const database = resolveSource(info.path).database
    const refs: EntityReference[] = []
    for (const type of types) {
      for (const typeName of typeNamesIn(type)) refs.push({ typeName, info, database, allowForce })
    }
    return refs
  }

  function xmlResultMapEntityReferences(xml: ParsedMapperXml): EntityReference[] {
    const database = resolveSource(xml.path).database
    return xml.resultMaps.filter(map => map.type !== undefined && map.type !== '').map(map => ({ typeName: map.type, info: undefined, database, allowForce: true }))
  }

  function xmlStatementEntityReferences(xml: ParsedMapperXml): EntityReference[] {
    const database = resolveSource(xml.path).database
    const refs: EntityReference[] = []
    for (const statement of xml.statements) {
      for (const typeName of [...typeNamesIn(statement.resultType), ...typeNamesIn(statement.parameterType)]) {
        refs.push({ typeName, info: undefined, database, allowForce: false })
      }
    }
    return refs
  }

  function dedupeEntityReferences(refs: readonly EntityReference[]): EntityReference[] {
    const out: EntityReference[] = []
    const seen = new Set<string>()
    for (const ref of refs) {
      const key = [ref.typeName, ref.info?.path ?? '', ref.database, ref.allowForce ? '1' : '0'].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(ref)
    }
    return out
  }

  function annotationEntityReferences(info: JavaFileInfo, cls: JavaClass): EntityReference[] {
    const types: (string | null | undefined)[] = []
    for (const method of cls.methods) {
      if (!method.annotations.some(annotation => SQL_ANNOTATIONS.has(annotation.name))) continue
      types.push(method.returnType)
      types.push(...method.parameterTypes)
    }
    return types.length === 0 ? [] : javaTypeReferences(info, types, false)
  }

  function mapperEntityReferences(info: JavaFileInfo, cls: JavaClass): EntityReference[] {
    const refs: EntityReference[] = []
    if (cls.baseMapperEntity !== null) {
      refs.push({ typeName: cls.baseMapperEntity, info, database: resolveSource(info.path).database, allowForce: true })
    }
    refs.push(...annotationEntityReferences(info, cls))
    for (const xml of xmlMappers) {
      if (xml.namespace !== null && xml.namespace === cls.fqn) refs.push(...xmlResultMapEntityReferences(xml), ...xmlStatementEntityReferences(xml))
    }
    return dedupeEntityReferences(refs)
  }

  function xmlMapperEntityReferencesForType(typeName: string, preferredDatabase: string, fromInfo: JavaFileInfo | undefined): EntityReference[] {
    const normalized = typeName.replace(/<[\s\S]*>$/, '').trim()
    if (normalized === '') return []
    const simple = normalized.split('.').pop() ?? normalized
    const exactNames: string[] = []
    if (normalized.includes('.')) exactNames.push(normalized)
    else {
      const imported = simpleImportFqn(fromInfo, normalized)
      if (imported !== null) exactNames.push(imported)
      else if (fromInfo !== undefined && fromInfo.packageName !== '') exactNames.push(fromInfo.packageName + '.' + normalized)
    }
    for (const exactName of exactNames) {
      const matched = xmlMappers.filter(xml => xml.namespace === exactName)
      if (matched.length > 0) return dedupeEntityReferences(matched.flatMap(xml => [...xmlResultMapEntityReferences(xml), ...xmlStatementEntityReferences(xml)]))
    }
    if (normalized.includes('.') || simpleImportFqn(fromInfo, normalized) !== null) return []
    const candidates = xmlMappers.filter(xml => xml.namespace !== null && (xml.namespace.split('.').pop() ?? xml.namespace) === simple)
    if (candidates.length === 0) return []
    const namespaces = new Set(candidates.map(xml => xml.namespace ?? ''))
    let chosen = candidates
    if (namespaces.size > 1) {
      const preferred = candidates.filter(xml => resolveSource(xml.path).database === preferredDatabase)
      const preferredNamespaces = new Set(preferred.map(xml => xml.namespace ?? ''))
      if (preferredNamespaces.size !== 1) return []
      const only = [...preferredNamespaces][0]
      chosen = preferred.filter(xml => (xml.namespace ?? '') === only)
    }
    return dedupeEntityReferences(chosen.flatMap(xml => [...xmlResultMapEntityReferences(xml), ...xmlStatementEntityReferences(xml)]))
  }

  function mapperReferencesForFieldType(typeName: string, preferredDatabase: string, fromInfo: JavaFileInfo): EntityReference[] {
    const normalized = typeName.replace(/<[\s\S]*>$/, '').trim()
    if (normalized === '') return []
    const mapper = resolveClassReference(normalized, preferredDatabase, fromInfo)
    if (mapper !== null) return mapperEntityReferences(mapper.info, mapper.cls)
    return xmlMapperEntityReferencesForType(normalized, preferredDatabase, fromInfo)
  }

  // Mapper references decide which database groups an entity belongs to. The entity Java file's
  // own path is only a fallback when no mapper source references it.
  for (const info of javaInfos) {
    const database = resolveSource(info.path).database
    for (const cls of info.classes) {
      if (cls.baseMapperEntity !== null) {
        referenceEntityForMapper({ typeName: cls.baseMapperEntity, info, database, allowForce: true }, database)
      }
      if (cls.kind === 'interface') {
        for (const ref of annotationEntityReferences(info, cls)) referenceEntityForMapper(ref, database)
      }
      for (const field of cls.fields) {
        if (field.typeName === null) continue
        for (const ref of mapperReferencesForFieldType(field.typeName, database, info)) {
          referenceEntityForMapper(ref, database)
        }
      }
    }
  }
  for (const xml of xmlMappers) {
    const xmlDatabase = resolveSource(xml.path).database
    if (xml.namespace !== null) {
      const mapper = resolveClassReference(xml.namespace, xmlDatabase)
      if (mapper?.cls.baseMapperEntity != null) {
        referenceEntityForMapper({ typeName: mapper.cls.baseMapperEntity, info: mapper.info, database: resolveSource(mapper.info.path).database, allowForce: true }, xmlDatabase)
      }
    }
    for (const ref of xmlStatementEntityReferences(xml)) referenceEntityForMapper(ref, xmlDatabase)
  }

  function mappingChain(xml: ParsedMapperXml, map: XmlResultMap, seen: Set<string>): { column: string; property: string; line: number; owner: string }[] {
    const { database, dialect } = resolveSource(xml.path)
    if (seen.has(map.id)) {
      gaps.push({ kind: 'result_map_cycle', detail: 'resultMap extends cycle at ' + map.id, filePath: xml.path, line: map.line, symbol: map.id, database, dialect })
      return []
    }
    seen.add(map.id)
    const out: { column: string; property: string; line: number; owner: string }[] = []
    if (map.extendsId !== undefined && map.extendsId !== '') {
      const parent = xml.resultMaps.find(m => m.id === map.extendsId)
      if (parent === undefined) gaps.push({ kind: 'result_map_extends_missing', detail: 'resultMap ' + map.id + ' extends unknown ' + map.extendsId, filePath: xml.path, line: map.line, symbol: map.id, database, dialect })
      else out.push(...mappingChain(xml, parent, seen))
    }
    for (const mapping of map.mappings) out.push({ ...mapping, owner: map.id })
    return out
  }

  for (const owner of resultMapOwners) {
    const { xml, map } = owner
    const { database, dialect } = resolveSource(xml.path)
    if (map.type === undefined || map.type === '') {
      gaps.push({ kind: 'result_map_missing_type', detail: 'resultMap ' + map.id + ' has no type', filePath: xml.path, line: map.line, symbol: map.id, database, dialect })
      continue
    }
    const entity = referenceEntityForMapper({ typeName: map.type, info: undefined, database, allowForce: true }, database)
    if (entity === null) {
      gaps.push({ kind: 'result_map_unknown_type', detail: 'resultMap type ' + map.type + ' has no scanned Java class', filePath: xml.path, line: map.line, symbol: map.id, database, dialect })
      continue
    }
    if (entity.unresolvedTable) continue
    const table = entityTableName(entity, dialect)
    const chain = mappingChain(xml, map, new Set())
    for (const mapping of chain) {
      const field = entity.fields.get(mapping.property)
      if (field === undefined) {
        gaps.push({ kind: 'result_map_unknown_property', detail: 'property ' + mapping.property + ' is not a field of ' + entity.cls.name, filePath: xml.path, line: mapping.line, symbol: map.id + '.' + mapping.property, database, dialect })
        continue
      }
      if (field.fieldNodeId === null) continue
      const column = canonicalSqlName(mapping.column, dialect)
      ensureColumn(database, table, column, { filePath: entity.javaPath, language: 'java', line: entity.cls.line })
      addEdge({ source: field.fieldNodeId, target: columnId(database, table, column), kind: 'maps', line: field.line, provenance: 'mybatis-mapping', metadata: { source: 'resultMap', resultMap: mapping.owner, database } })
    }
  }

  materializeFallbacks()

  function findMapperMethod(namespace: string | null, statementId: string): GraphNode | undefined {
    const qualified = namespace ?? ''
    const simple = qualified.split('.').pop() ?? qualified
    const exact = existingNodes.filter(n => n.kind === 'method' && n.name === statementId && n.qualifiedName.includes(simple + '.' + statementId))
    if (exact.length > 0) return exact[0]
    const cls = classByName.get(simple)
    if (cls !== undefined) {
      const candidates = existingNodes.filter(n => n.kind === 'method' && n.name === statementId && n.filePath === cls.info.path)
      if (candidates.length > 0) return candidates[0]
    }
    return undefined
  }

  for (const xml of xmlMappers) {
    const { database, dialect: sourceDialect } = resolveSource(xml.path)
    let index = 0
    for (const statement of xml.statements) {
      index++
      const id = 'statement:' + xml.path + '#xml:' + statement.id + ':' + index
      const { dialect, unsupportedDatabaseId } = resolveStatementDialect(sourceDialect, statement.databaseId)
      if (unsupportedDatabaseId !== undefined) {
        gaps.push({
          kind: 'unsupported_database_id',
          detail: 'unsupported databaseId "' + unsupportedDatabaseId + '" on <' + statement.tag + ' id="' + statement.id + '">: parsed with the generic dialect',
          filePath: xml.path, line: statement.line, symbol: statement.id, database, dialect,
        })
      }
      const method = findMapperMethod(xml.namespace, statement.id)
      if (method === undefined) {
        gaps.push({ kind: 'missing_mapper_method', detail: 'no indexed method ' + xml.namespace + '.' + statement.id + ' for XML statement', filePath: xml.path, line: statement.line, symbol: statement.id, database, dialect })
      }
      const possible = statement.dynamic && statement.possibleLines.size > 0 ? statement.possibleLines : new Set<number>()
      pendingStatements.push({
        id, name: statement.id, qualifiedName: xml.namespace + '.' + statement.id,
        filePath: xml.path, language: 'xml', line: statement.line, endLine: statement.line + statement.sql.split('\n').length - 1,
        signature: statement.tag, sql: statement.sql, possibleLines: possible,
        methodIds: method !== undefined ? [method.id] : [], origin: { filePath: xml.path, language: 'xml', line: statement.line }, database, dialect,
      })
    }
  }

  // ----- Phase 4: Java SQL annotations --------------------------------------
  for (const info of javaInfos) {
    const { database, dialect } = resolveSource(info.path)
    for (const cls of info.classes) {
      for (const method of cls.methods) {
        for (const annotation of method.annotations) {
          if (!SQL_ANNOTATIONS.has(annotation.name)) continue
          const parsed = annotationString(annotation)
          if (parsed.constant || parsed.value === null || parsed.value.trim() === '') {
            gaps.push({ kind: 'annotation_sql_constant', detail: '@' + annotation.name + ' SQL is not a compile-time string literal', filePath: info.path, line: annotation.line, symbol: cls.name + '.' + method.name, database, dialect })
            continue
          }
          const sql = parsed.value
          const dynamicScript = /<\s*script\b/i.test(sql)
          if (dynamicScript) {
            gaps.push({ kind: 'annotation_sql_dynamic_script', detail: '@' + annotation.name + ' uses dynamic <script> SQL, not parsed in v1', filePath: info.path, line: annotation.line, symbol: cls.name + '.' + method.name, database, dialect })
          }
          const qualified = cls.fqn + '.' + method.name
          const methodNode = existingMethodNode(info, method.name, method.line)
          if (methodNode === undefined) {
            gaps.push({ kind: 'missing_java_method', detail: 'no indexed method node for ' + qualified, filePath: info.path, line: method.line, symbol: method.name, database, dialect })
          }
          const id = 'statement:' + info.path + '#annotation:' + annotation.name + ':' + cls.name + '.' + method.name + ':' + annotation.line
          pendingStatements.push({
            id, name: method.name, qualifiedName: qualified,
            filePath: info.path, language: 'java', line: annotation.line, endLine: method.endLine,
            signature: annotation.name, sql, possibleLines: new Set(), dynamicScript,
            methodIds: methodNode !== undefined ? [methodNode.id] : [], origin: { filePath: info.path, language: 'java', line: annotation.line }, database, dialect,
          })
        }
      }
    }
  }

  // ----- Phase 5: materialize statements and parse their SQL ----------------
  function knownColumnsFor(database: string): ReadonlyMap<string, ReadonlySet<string>> {
    const known = new Map<string, ReadonlySet<string>>()
    const prefix = database + '\u0000'
    for (const [key, columns] of colKeySet) {
      if (key.startsWith(prefix)) known.set(key.slice(prefix.length), columns)
    }
    return known
  }

  function recordStatementSql(item: PendingStatement): string {
    const nodeId = item.id
    let statementNode = nodeById.get(nodeId)
    if (statementNode === undefined) {
      statementNode = addNode(node(nodeId, 'statement', item.name, item.qualifiedName, item.origin, item.endLine, now, { signature: item.signature, language: item.language }))
    }
    for (const methodId of item.methodIds) {
      addEdge({ source: methodId, target: statementNode.id, kind: 'calls', line: item.line, provenance: 'mybatis', metadata: { source: item.language === 'xml' ? 'xml-statement' : 'annotation' } })
    }
    if (item.dynamicScript === true) return statementNode.id
    const database = item.database
    const dialect = item.dialect
    const parsed = parseSql(item.sql, { dialect, known: knownColumnsFor(database) })
    if (parsed.issues.length > 0) recordSqlIssues(parsed.issues, item.line, item.origin, database, dialect, item.name)
    if (parsed.kind === 'invalid') return statementNode.id
    if (parsed.kind === 'other' && item.sql.trim() !== '') {
      gaps.push({ kind: 'unsupported_sql_statement', detail: 'SQL statement shape is not supported by the v1 data extractor', filePath: item.filePath, line: item.line, symbol: item.name, database, dialect })
      return statementNode.id
    }
    if (parsed.kind !== 'dml' && parsed.kind !== 'ddl') return statementNode.id
    for (const ref of parsed.refs) {
      const origin: Origin = { filePath: item.filePath, language: item.language, line: item.line }
      if (ref.target === 'table') {
        const table = ref.table
        ensureTable(database, table, origin)
        const certainty = item.possibleLines.size > 0 && lineHasIdentifier(item.sql, item.possibleLines, table) ? 'possible' : 'certain'
        addEdge({ source: statementNode.id, target: tableId(database, table), kind: ref.access, line: item.line, provenance: 'mybatis', metadata: { certainty, database, dialect } })
      } else if (ref.target === 'column' && ref.column !== undefined) {
        const table = ref.table
        const column = ref.column
        ensureColumn(database, table, column, origin)
        const certainty = item.possibleLines.size > 0 && lineHasIdentifier(item.sql, item.possibleLines, column) ? 'possible' : 'certain'
        addEdge({ source: statementNode.id, target: columnId(database, table, column), kind: ref.access, line: item.line, provenance: 'mybatis', metadata: { certainty, database, dialect } })
      }
    }
    return statementNode.id
  }

  for (const item of pendingStatements) recordStatementSql(item)

  // ----- Phase 5.5: Spring Data JPA repositories ----------------------------
  /** Only Spring's own repository contracts count, not a local interface that happens to share a simple name. */
  function isSpringRepositorySupertype(info: JavaFileInfo, name: string): boolean {
    if (SPRING_REPOSITORY_INTERFACES.has(name)) return true
    if (name.includes('.')) return false
    const fqn = [...SPRING_REPOSITORY_INTERFACES].find(candidate => candidate.endsWith('.' + name))
    if (fqn === undefined) return false
    const declaredHere = (info.packageName === '' ? '' : info.packageName + '.') + name
    if (declaredHere === fqn) return true
    return info.imports.some(imported => imported === fqn || (imported.endsWith('.*') && fqn.startsWith(imported.slice(0, -1))))
  }

  function isSpringRepository(info: JavaFileInfo, cls: JavaClass): boolean {
    if (cls.kind !== 'interface') return false
    return cls.supertypes.some(supertype => isSpringRepositorySupertype(info, supertype.name))
  }

  /** Resolve the first generic argument of the standard Spring Data repository superinterface(s). */
  function springRepositoryEntity(info: JavaFileInfo, cls: JavaClass, database: string): EntityInfo | null {
    const dialect = resolveSource(info.path).dialect
    let resolved: EntityInfo | null = null
    let sawStandard = false
    for (const supertype of cls.supertypes) {
      if (!isSpringRepositorySupertype(info, supertype.name)) continue
      sawStandard = true
      const argument = supertype.typeArguments[0]
      if (argument === undefined || argument.name === '?' || argument.name === '') {
        gaps.push({ kind: 'repository_entity_unresolved', detail: 'repository ' + cls.name + ' does not declare a concrete entity type argument', filePath: info.path, line: cls.line, symbol: cls.name, database, dialect })
        return null
      }
      const candidate = findEntityByType(argument.name, database, info, false)
      if (candidate === null || candidate.framework !== 'jpa') {
        gaps.push({ kind: 'repository_entity_unresolved', detail: 'repository entity ' + argument.name + ' is not an @Entity class', filePath: info.path, line: cls.line, symbol: cls.name, database, dialect })
        return null
      }
      if (resolved !== null && resolved !== candidate) {
        gaps.push({ kind: 'repository_entity_unresolved', detail: 'repository ' + cls.name + ' declares conflicting entity type arguments', filePath: info.path, line: cls.line, symbol: cls.name, database, dialect })
        return null
      }
      resolved = candidate
    }
    return sawStandard ? resolved : null
  }

  function jpaEntityForJpql(entity: EntityInfo, dialect: SqlDialect): JpqlEntity | null {
    if (entity.framework !== 'jpa' || entity.unresolvedTable || entity.jpaName === null) return null
    return {
      name: entity.jpaName,
      table: entityTableName(entity, dialect),
      resolveColumn: property => {
        const field = entity.fields.get(property)
        if (field === undefined) return null
        return entityFieldColumn(field, dialect)
      },
    }
  }

  function resolveJpqlEntity(name: string, database: string, dialect: SqlDialect): JpqlEntityResolution {
    // A repository's JPQL is resolved against entities materialized in, or owned by, its own
    // database group. Matching the global name registry would report a false ambiguity when two
    // groups define the same simple entity name.
    const candidates = resolvedEntities.filter(entity => entity.framework === 'jpa' &&
      (entity.groups.has(database) || resolveSource(entity.info.path).database === database) &&
      (name.includes('.') ? entity.cls.fqn === name || entity.jpaName === name : entity.jpaName === name))
    if (candidates.length === 0) return null
    if (candidates.length > 1) return 'ambiguous'
    return jpaEntityForJpql(candidates[0]!, dialect)
  }

  function recordSpringIssues(issues: readonly SpringDataIssue[], info: JavaFileInfo, method: JavaMethod, database: string, dialect: SqlDialect, line = method.line): void {
    for (const issue of issues) {
      gaps.push({ kind: issue.kind, detail: issue.detail, filePath: info.path, line, symbol: method.name, database, dialect })
    }
  }

  function addSpringStatement(info: JavaFileInfo, cls: JavaClass, method: JavaMethod, database: string, dialect: SqlDialect, signature: string, source: string): string {
    const id = 'statement:' + info.path + '#spring-data:' + cls.name + '.' + method.name + ':' + method.line
    let statementNode = nodeById.get(id)
    if (statementNode === undefined) {
      statementNode = addNode(node(id, 'statement', method.name, cls.fqn + '.' + method.name, { filePath: info.path, language: 'java', line: method.line }, method.endLine, now, { signature, language: 'java' }))
    }
    const methodNode = existingMethodNode(info, method.name, method.line)
    if (methodNode === undefined) {
      gaps.push({ kind: 'missing_java_method', detail: 'no indexed method node for ' + cls.fqn + '.' + method.name, filePath: info.path, line: method.line, symbol: method.name, database, dialect })
    } else {
      addEdge({ source: methodNode.id, target: statementNode.id, kind: 'calls', line: method.line, provenance: 'spring-data', metadata: { source } })
    }
    return statementNode.id
  }

  function recordSpringRefs(statementId: string, refs: readonly JpqlReference[], info: JavaFileInfo, method: JavaMethod, database: string, dialect: SqlDialect): void {
    const origin: Origin = { filePath: info.path, language: 'java', line: method.line }
    for (const ref of refs) {
      if (ref.target === 'table') {
        ensureTable(database, ref.table, origin)
        addEdge({ source: statementId, target: tableId(database, ref.table), kind: ref.access, line: method.line, provenance: 'spring-data', metadata: { certainty: 'certain', database, dialect } })
      } else if (ref.column !== undefined) {
        ensureColumn(database, ref.table, ref.column, origin, false, 'spring-data')
        addEdge({ source: statementId, target: columnId(database, ref.table, ref.column), kind: ref.access, line: method.line, provenance: 'spring-data', metadata: { certainty: 'certain', database, dialect } })
      }
    }
  }

  for (const info of javaInfos) {
    const { database, dialect } = resolveSource(info.path)
    for (const cls of info.classes) {
      if (!isSpringRepository(info, cls)) continue
      springRepositoryClasses.add(cls)
      const entity = springRepositoryEntity(info, cls, database)
      if (entity === null) continue
      materializeEntity(entity, database, true)
      for (const method of cls.methods) {
        if (method.bodyStart !== null) continue
        const queryAnn = annotationByName(method.annotations, 'Query')
        if (queryAnn !== undefined) {
          const parsedQuery = annotationString(queryAnn, 'value')
          if (parsedQuery.constant) {
            gaps.push({ kind: 'spring_query_constant', detail: '@Query JPQL is not a compile-time string literal', filePath: info.path, line: queryAnn.line, symbol: method.name, database, dialect })
            continue
          }
          if (parsedQuery.value === null || parsedQuery.value.trim() === '') {
            gaps.push({ kind: 'spring_query_constant', detail: '@Query has no literal JPQL value', filePath: info.path, line: queryAnn.line, symbol: method.name, database, dialect })
            continue
          }
          const sql = parsedQuery.value
          if (sql.includes('#{')) {
            gaps.push({ kind: 'spring_query_dynamic', detail: '@Query contains a SpEL expression and is not parsed statically', filePath: info.path, line: queryAnn.line, symbol: method.name, database, dialect })
            continue
          }
          const nativeQuery = annotationBoolean(queryAnn, 'nativeQuery')
          if (nativeQuery === undefined && annotationHasArgument(queryAnn, 'nativeQuery')) {
            gaps.push({ kind: 'spring_query_constant', detail: 'nativeQuery in @Query is not a literal boolean; the query dialect is unresolved', filePath: info.path, line: queryAnn.line, symbol: method.name, database, dialect })
            continue
          }
          if (nativeQuery === true) {
            const statementId = addSpringStatement(info, cls, method, database, dialect, '@Query(nativeQuery=true)', 'native-query')
            const parsedSql = parseSql(sql, { dialect, known: knownColumnsFor(database) })
            const origin: Origin = { filePath: info.path, language: 'java', line: method.line }
            if (parsedSql.issues.length > 0) recordSqlIssues(parsedSql.issues, method.line, origin, database, dialect, method.name)
            if (parsedSql.kind === 'invalid') continue
            if (parsedSql.kind === 'other' && sql.trim() !== '') {
              gaps.push({ kind: 'unsupported_sql_statement', detail: 'SQL statement shape is not supported by the v1 data extractor', filePath: info.path, line: method.line, symbol: method.name, database, dialect })
              continue
            }
            if (parsedSql.kind !== 'dml' && parsedSql.kind !== 'ddl') continue
            recordSpringRefs(statementId, parsedSql.refs, info, method, database, dialect)
            continue
          }
          const statementId = addSpringStatement(info, cls, method, database, dialect, '@Query', 'query-annotation')
          const result = parseJpql(sql, name => resolveJpqlEntity(name, database, dialect))
          if (result.issues.length > 0) {
            recordSpringIssues(result.issues, info, method, database, dialect, queryAnn.line)
            continue
          }
          recordSpringRefs(statementId, result.refs, info, method, database, dialect)
          continue
        }
        // A derived query depends on the entity's table identity. If @Table(name=CONSTANT) was unresolved,
        // emitting the convention table would invent a data edge for a class that has no known mapping.
        if (entity.unresolvedTable) continue
        const resolution = parseDerivedQuery(method.name, [...entity.fields.keys()])
        if (resolution.plan === null) {
          recordSpringIssues(resolution.issues, info, method, database, dialect)
          continue
        }
        const statementId = addSpringStatement(info, cls, method, database, dialect, 'derived-query', 'derived-query')
        recordSpringIssues(resolution.issues, info, method, database, dialect)
        const table = entityTableName(entity, dialect)
        const origin: Origin = { filePath: info.path, language: 'java', line: method.line }
        ensureTable(database, table, origin)
        addEdge({ source: statementId, target: tableId(database, table), kind: resolution.plan.operation === 'write' ? 'writes' : 'reads', line: method.line, provenance: 'spring-data', metadata: { certainty: 'certain', database, dialect } })
        const refs: JpqlReference[] = []
        for (const property of resolution.plan.properties) {
          const field = entity.fields.get(property)
          if (field === undefined) {
            gaps.push({ kind: 'spring_data_unknown_property', detail: 'property "' + property + '" is not a field of ' + entity.cls.name, filePath: info.path, line: method.line, symbol: method.name, database, dialect })
            continue
          }
          const column = entityFieldColumn(field, dialect)
          if (column === null) {
            gaps.push({ kind: 'spring_data_unmapped_property', detail: 'property "' + property + '" has no statically known column on ' + entity.cls.name, filePath: info.path, line: method.line, symbol: method.name, database, dialect })
            continue
          }
          refs.push({ target: 'column', table, column, access: 'reads' })
        }
        recordSpringRefs(statementId, refs, info, method, database, dialect)
      }
    }
  }

  // ----- Phase 6: Wrapper statements ----------------------------------------
  function mapperEntityForWrapper(cls: JavaClass, info: JavaFileInfo, tokens: readonly JToken[], bodyStart: number, bodyEnd: number, varName: string, database: string): EntityReference | null {
    for (let i = bodyStart; i < bodyEnd; i++) {
      if (tokens[i]?.kind !== 'word') continue
      if (tokens[i + 1]?.value !== '.') continue
      if (tokens[i + 2]?.kind !== 'word' || tokens[i + 3]?.value !== '(') continue
      const open = i + 3
      const close = matchToken(tokens, open, '(', ')', bodyEnd)
      if (close < 0) continue
      let contains = false
      for (let k = open + 1; k < close; k++) if (tokens[k]?.kind === 'word' && tokens[k]!.value === varName) { contains = true; break }
      if (!contains) continue
      const mapperName = tokens[i]!.value
      const field = cls.fields.find(f => f.name === mapperName)
      if (field !== undefined && field.typeName !== null) {
        for (const ref of mapperReferencesForFieldType(field.typeName, database, info)) {
          if (referenceEntityForUsage(ref) !== null) return ref
        }
      }
    }
    return null
  }

  function wrapperColumnFromArg(arg: readonly JToken[]): { property: string; typeName: string | null } | { column: string } | null {
    for (let i = 0; i + 2 < arg.length; i++) {
      if (arg[i]!.kind === 'word' && arg[i + 1]!.value === '::' && arg[i + 2]!.kind === 'word') {
        let typeName = arg[i]!.value
        let start = i
        while (start >= 2 && arg[start - 1]?.value === '.' && arg[start - 2]?.kind === 'word') {
          typeName = arg[start - 2]!.value + '.' + typeName
          start -= 2
        }
        return { typeName, property: propertyFromLambdaGetter(arg[i + 2]!.value) }
      }
    }
    // Raw string: the caller normalizes it with the wrapper source's dialect.
    if (arg.length === 1 && arg[0]!.kind === 'string') return { column: arg[0]!.value }
    return null
  }

  for (const info of javaInfos) {
    const { database, dialect } = resolveSource(info.path)
    const tokens = info.tokens
    for (const cls of info.classes) {
      for (const method of cls.methods) {
        if (method.bodyStart === null || method.bodyEnd === null) continue
        const bodyStart = method.bodyStart
        const bodyEnd = method.bodyEnd
        const decls: WrapperVar[] = []
        for (let i = bodyStart; i < bodyEnd; i++) {
          const t = tokens[i]!
          if (t.kind !== 'word' || !WRAPPER_TYPES.has(t.value)) continue
          let j = i + 1
          let entityType: string | null = null
          if (tokens[j]?.value === '<') {
            let depth = 0
            let k = j
            for (; k < bodyEnd; k++) {
              const v = tokens[k]!.value
              if (v === '<') depth++
              else if (v === '>') { depth--; if (depth === 0) break }
              else if (depth === 1 && tokens[k]!.kind === 'word' && entityType === null) {
                entityType = tokens[k]!.value
                while (k + 2 < bodyEnd && tokens[k + 1]?.value === '.' && tokens[k + 2]?.kind === 'word') {
                  entityType += '.' + tokens[k + 2]!.value
                  k += 2
                }
              }
            }
            j = k + 1
          }
          // Any initializer is accepted: besides `new LambdaQueryWrapper<>()`, projects commonly use
          // factory helpers such as `Wrappers.lambdaQuery()`; the declared wrapper generic carries the entity.
          if (tokens[j]?.kind === 'word' && tokens[j + 1]?.value === '=') {
            decls.push({ varName: tokens[j]!.value, wrapperType: t.value, entityType, line: t.line })
          }
        }
        if (decls.length === 0) continue
        let ordinal = 0
        for (const decl of decls) {
          ordinal++
          let entityType = decl.entityType
          let entity: EntityInfo | null = entityType !== null
            ? referenceEntityForUsage({ typeName: entityType, info, database, allowForce: true })
            : null
          if (entityType === null) {
            const inferred = mapperEntityForWrapper(cls, info, tokens, bodyStart, bodyEnd, decl.varName, database)
            if (inferred !== null) {
              entityType = inferred.typeName
              entity = referenceEntityForUsage(inferred)
            }
          }
          const calls: WrapperCall[] = []
          for (let i = bodyStart; i < bodyEnd; i++) {
            if (tokens[i]?.kind !== 'word' || tokens[i]!.value !== decl.varName) continue
            let k = i + 1
            while (tokens[k]?.value === '.' && tokens[k + 1]?.kind === 'word' && tokens[k + 2]?.value === '(') {
              const name = tokens[k + 1]!.value
              const line = tokens[k + 1]!.line
              const open = k + 2
              const close = matchToken(tokens, open, '(', ')', bodyEnd)
              if (close < 0) break
              calls.push({ name, args: tokens.slice(open + 1, close), line })
              k = close + 1
            }
          }
          if (entityType === null) {
            for (const call of calls) {
              for (const arg of splitTokenArgs(call.args)) {
                const col = wrapperColumnFromArg(arg)
                if (col !== null && 'property' in col && col.typeName !== null) { entityType = col.typeName; break }
              }
              if (entityType !== null) break
            }
            if (entityType !== null) entity = referenceEntityForUsage({ typeName: entityType, info, database, allowForce: true })
          }
          const ename = method.name + (ordinal === 1 ? '#wrapper' : '#wrapper:' + ordinal)
          const id = 'statement:' + info.path + '#wrapper:' + cls.name + '.' + method.name + ':' + ordinal
          const origin: Origin = { filePath: info.path, language: 'java', line: decl.line }
          if (entity === null || entity.unresolvedTable) {
            gaps.push({ kind: 'wrapper_unknown_table', detail: 'wrapper ' + decl.varName + ' has no resolvable entity table', filePath: info.path, line: decl.line, symbol: cls.name + '.' + method.name, database, dialect })
          }
          const statementNode = addNode(node(id, 'statement', ename, cls.fqn + '.' + method.name + (ordinal === 1 ? '#wrapper' : '#wrapper:' + ordinal), origin, method.endLine, now, { signature: decl.wrapperType }))
          const methodNode = existingMethodNode(info, method.name, method.line)
          if (methodNode !== undefined) addEdge({ source: methodNode.id, target: statementNode.id, kind: 'calls', line: decl.line, provenance: 'mybatis', metadata: { source: 'wrapper' } })
          else gaps.push({ kind: 'missing_java_method', detail: 'no indexed method node for ' + cls.fqn + '.' + method.name, filePath: info.path, line: method.line, symbol: method.name, database, dialect })
          let hasWrites = false
          for (const call of calls) {
            if (RAW_SQL_METHODS.has(call.name)) {
              gaps.push({ kind: 'wrapper_raw_sql', detail: 'Wrapper.' + call.name + ' embeds raw SQL not parsed in v1', filePath: info.path, line: call.line, symbol: cls.name + '.' + method.name, database, dialect })
              continue
            }
            let isWrite = false
            let useAll = false
            if (WRITE_FIRST_METHODS.has(call.name)) { isWrite = true }
            else if (FILTER_METHODS.has(call.name)) { }
            else if (READ_ALL_METHODS.has(call.name)) { useAll = true }
            else continue
            let args = splitTokenArgs(call.args)
            if (!useAll && args[0]?.length === 1 && args[0]![0]!.kind === 'word' && (args[0]![0]!.value === 'true' || args[0]![0]!.value === 'false')) args = args.slice(1)
            const columnArgs = useAll ? args : args.slice(0, 1)
            for (const arg of columnArgs) {
              const extracted = wrapperColumnFromArg(arg)
              if (extracted === null) continue
              if (entity === null || entity.unresolvedTable) continue
              let column: string | null = null
              if ('column' in extracted) column = canonicalSqlName(extracted.column, dialect)
              else {
                let targetEntity = entity
                if (extracted.typeName !== null && extracted.typeName !== entity.cls.name) {
                  const other = referenceEntityForUsage({ typeName: extracted.typeName, info, database, allowForce: true })
                  if (other !== null && !other.unresolvedTable) targetEntity = other
                }
                const field = targetEntity.fields.get(extracted.property)
                const mappedColumn = field === undefined ? null : entityFieldColumn(field, dialect)
                if (field === undefined || mappedColumn === null) {
                  gaps.push({ kind: 'wrapper_unknown_property', detail: 'wrapper property ' + extracted.property + ' is not mapped on ' + targetEntity.cls.name, filePath: info.path, line: call.line, symbol: cls.name + '.' + method.name, database, dialect })
                  continue
                }
                column = mappedColumn
                entity = targetEntity
              }
              if (column === null) continue
              const table = entityTableName(entity, dialect)
              const colOrigin: Origin = { filePath: info.path, language: 'java', line: call.line }
              ensureColumn(database, table, column, colOrigin)
              if (isWrite) hasWrites = true
              addEdge({ source: statementNode.id, target: columnId(database, table, column), kind: isWrite ? 'writes' : 'reads', line: call.line, provenance: 'mybatis-wrapper', metadata: { certainty: 'certain', database, dialect } })
            }
          }
          if (entity !== null && !entity.unresolvedTable) {
            const table = entityTableName(entity, dialect)
            ensureTable(database, table, origin)
            const isUpdateWrapper = decl.wrapperType.includes('Update') || hasWrites
            const access = isUpdateWrapper ? 'writes' : 'reads'
            addEdge({ source: statementNode.id, target: tableId(database, table), kind: access, line: decl.line, provenance: 'mybatis-wrapper', metadata: { certainty: 'certain', database, dialect } })
          }
        }
      }
    }
  }

  materializeFallbacks()

  // ----- Phase 7: typed mapper-field calls ---------------------------------
  // General Java call resolution does not type arbitrary variable receivers, so a service holding
  // `private OrderMapper orderMapper` would otherwise leave `orderMapper.updateStatus(...)`
  // unresolved and the mapper method (and its service caller) unreachable from column impact. A
  // field whose declared type is unambiguously a scanned MyBatis mapper or Spring Data repository
  // interface is a proven receiver; add the call only when the named method is unique on that
  // interface, keeping the resolver's "missing edge over wrong edge" policy.
  const xmlNamespaces = new Set(xmlMappers.map(xml => xml.namespace).filter((value): value is string => value !== null))
  function isMapperClass(cls: JavaClass): boolean {
    if (cls.kind !== 'interface') return false
    if (springRepositoryClasses.has(cls)) return true
    if (cls.baseMapperEntity !== null || xmlNamespaces.has(cls.fqn)) return true
    return cls.methods.some(method => method.annotations.some(annotation => SQL_ANNOTATIONS.has(annotation.name)))
  }
  const mapperByName = new Map<string, { info: JavaFileInfo; cls: JavaClass }[]>()
  for (const info of javaInfos) {
    for (const cls of info.classes) {
      if (!isMapperClass(cls)) continue
      const list = mapperByName.get(cls.name) ?? []
      list.push({ info, cls })
      mapperByName.set(cls.name, list)
      mapperByName.set(cls.fqn, [...(mapperByName.get(cls.fqn) ?? []), { info, cls }])
    }
  }
  for (const info of javaInfos) {
    for (const cls of info.classes) {
      if (isMapperClass(cls)) continue
      const typedFields: { fieldName: string; mapper: JavaFileInfo; mapperClass: JavaClass }[] = []
      for (const field of cls.fields) {
        if (field.typeName === null) continue
        const typeName = field.typeName.replace(/<[\s\S]*>$/, '').trim()
        const candidates = mapperByName.get(typeName)
        if (candidates === undefined || candidates.length !== 1) continue
        if (field.name === candidates[0]!.cls.name) continue
        typedFields.push({ fieldName: field.name, mapper: candidates[0]!.info, mapperClass: candidates[0]!.cls })
      }
      if (typedFields.length === 0) continue
      const tokens = info.tokens
      for (const method of cls.methods) {
        if (method.bodyStart === null || method.bodyEnd === null) continue
        const callerNode = existingMethodNode(info, method.name, method.line)
        if (callerNode === undefined) continue
        for (const typed of typedFields) {
          if (typed.fieldName === method.name) continue
          for (let i = method.bodyStart; i < method.bodyEnd - 3; i++) {
            if (tokens[i]?.kind !== 'word' || tokens[i]!.value !== typed.fieldName) continue
            if (tokens[i + 1]?.value !== '.' || tokens[i + 2]?.kind !== 'word' || tokens[i + 3]?.value !== '(') continue
            const calleeName = tokens[i + 2]!.value
            const targets = typed.mapperClass.methods.filter(candidate => candidate.name === calleeName)
            if (targets.length !== 1) continue
            const targetNode = existingMethodNode(typed.mapper, targets[0]!.name, targets[0]!.line)
            if (targetNode === undefined) continue
            const repository = springRepositoryClasses.has(typed.mapperClass)
            addEdge({
              source: callerNode.id,
              target: targetNode.id,
              kind: 'calls',
              line: tokens[i]!.line,
              provenance: repository ? 'spring-data' : 'mybatis-mapping',
              metadata: { source: repository ? 'repository-field' : 'mapper-field' },
            })
          }
        }
      }
    }
  }

  // A DDL DROP/CHANGE retires old columns. If nothing else references them (no entity map or SQL
  // read/write), remove their provisional nodes so mapping describes only the final schema; a
  // still-referenced retired column keeps its node with the ddl decorator removed, so the mismatch shows.
  for (const [id, ref] of retiredColumns) {
    if (!nodeById.has(id) || ddlColumns.get(tableKey(ref.database, ref.table))?.has(ref.column) === true) continue
    if (edges.some(edge => edge.target === id && edge.kind !== 'defines')) continue
    nodeById.delete(id)
    const index = nodes.findIndex(n => n.id === id)
    if (index >= 0) nodes.splice(index, 1)
    for (let i = edges.length - 1; i >= 0; i--) if (edges[i]!.target === id) edges.splice(i, 1)
  }

  return { nodes, edges, gaps }
}
