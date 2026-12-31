import { extname } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Node as SyntaxNode, Tree } from 'web-tree-sitter'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import Codegraph from '@jktantan/dsh-plugin-codegraph-service'
import { createParser } from '../src/grammar.ts'
import { extractFile } from '../src/extract.ts'
import type { FileExtraction, RawDefinition } from '../src/extract.ts'
import { languageFor } from '../src/languages.ts'
import { resolveWorkspace } from '../src/resolve.ts'
import type { ExtractedFile, ResolvedGraph } from '../src/resolve.ts'
import * as CodegraphTreeSitter from '../src/index.ts'
import { writeProject } from './fixture.ts'

const NOW = 1700000000000

/** Parse one in-memory source file with its real grammar and return its raw extraction. */
async function extractSource(path: string, text: string): Promise<FileExtraction> {
  const spec = languageFor(extname(path))
  if (spec === undefined) throw new Error(`no grammar for ${path}`)
  const parser = await createParser(spec)
  try {
    const tree = parser.parse(text)
    if (tree === null) throw new Error(`no parse tree for ${path}`)
    return extractFile(tree, spec)
  } finally {
    parser.delete()
  }
}

/** Resolve one in-memory workspace with the real extractor and resolver. */
async function resolveSources(sources: Record<string, string>): Promise<ResolvedGraph> {
  const files: ExtractedFile[] = []
  for (const [path, text] of Object.entries(sources)) {
    const spec = languageFor(extname(path))
    if (spec === undefined) throw new Error(`no grammar for ${path}`)
    files.push({
      path, language: spec.language, size: text.length, modifiedAt: NOW, contentHash: `hash-${path}`,
      lineCount: text.split('\n').length, extraction: await extractSource(path, text),
    })
  }
  return resolveWorkspace(files, NOW)
}

/** One declaration by name, asserting it was extracted. */
function declaration(extraction: FileExtraction, name: string): RawDefinition {
  const found = extraction.definitions.find(def => def.name === name)
  expect(found, `missing declaration ${name}`).toBeDefined()
  return found as RawDefinition
}

describe('declaration contracts', () => {
  it('extracts generic signatures, cleaned JSDoc, visibility, abstract markers, and type parameters', async () => {
    const extraction = await extractSource('contracts.ts', [
      '/**',
      ' * A generic repository.',
      ' * Stores typed values.',
      ' */',
      'export interface Repository<T extends Entity> {',
      '  find(id: string): Promise<T>',
      '}',
      '',
      '/** Base implementation. */',
      'export abstract class BaseService<T> implements Repository<T> {',
      '  /** Cached item. */',
      '  protected abstract current: T',
      '  /**',
      '   * Load an item.',
      '   * Returns async result.',
      '   */',
      '  public async load(id: string): Promise<T> {',
      '    return this.read(id)',
      '  }',
      '  /** Read an item. */',
      '  abstract read(id: string): T',
      '}',
      '',
      '/** Double a number. */',
      'const double = (value: number): number => value * 2',
      '',
    ].join('\n'))
    const repository = declaration(extraction, 'Repository')
    expect(repository).toMatchObject({
      kind: 'interface', isExported: true, visibility: null, isAbstract: false,
      signature: 'export interface Repository<T extends Entity>',
      docstring: 'A generic repository.\nStores typed values.',
      typeParameters: ['T extends Entity'],
    })
    const base = declaration(extraction, 'BaseService')
    expect(base).toMatchObject({
      kind: 'class', isExported: true, visibility: null, isAbstract: true,
      signature: 'export abstract class BaseService<T> implements Repository<T>',
      docstring: 'Base implementation.', typeParameters: ['T'],
      decorators: [],
    })
    const current = declaration(extraction, 'current')
    expect(current).toMatchObject({
      kind: 'field', visibility: 'protected', isAbstract: true,
      signature: 'protected abstract current: T', docstring: 'Cached item.',
    })
    const load = declaration(extraction, 'load')
    expect(load).toMatchObject({
      kind: 'method', visibility: 'public', isAbstract: false,
      signature: 'public async load(id: string): Promise<T>',
      docstring: 'Load an item.\nReturns async result.', typeParameters: [],
    })
    const read = declaration(extraction, 'read')
    expect(read).toMatchObject({
      kind: 'method', visibility: null, isAbstract: true,
      signature: 'abstract read(id: string): T', docstring: 'Read an item.',
    })
    const double = declaration(extraction, 'double')
    expect(double).toMatchObject({
      kind: 'function', isExported: false, visibility: null, isAbstract: false,
      signature: 'const double = (value: number): number', docstring: 'Double a number.',
      typeParameters: [],
    })
  })

  it('extracts only raw type references and bare new expressions from ECMAScript', async () => {
    const extraction = await extractSource('uses.ts', [
      'export function load<T extends Entity>(value: T): Box<Entity> {',
      '  const local: Entity = new Service<Entity>()',
      '  return null',
      '}',
    ].join('\n'))
    expect(extraction.instantiations).toEqual([
      { sourceKey: '0:7', calleeName: 'Service', line: 2, column: 24 },
    ])
    expect(extraction.typeReferences.map(ref => [ref.targetName, ref.relation, ref.sourceKey, ref.line, ref.column])).toEqual([
      ['Entity', 'references', '0:7', 1, 31],
      ['Box', 'references', '0:7', 1, 50],
      ['Entity', 'references', '0:7', 1, 54],
      ['Entity', 'type_of', '0:7', 2, 15],
      ['Entity', 'references', '0:7', 2, 36],
    ])
  })
})

describe('ECMAScript extraction edge branches', () => {
  it('handles multi-declarator statements and non-arrow function values', async () => {
    const extraction = await extractSource('edges.ts', [
      '/** Shared. */',
      'export const first = 1, second = 2',
      'const fn = function () { return 1 }',
    ].join('\n'))
    expect(declaration(extraction, 'first')).toMatchObject({ kind: 'variable', signature: 'first', docstring: null })
    expect(declaration(extraction, 'second')).toMatchObject({ kind: 'variable', signature: 'second', docstring: null })
    expect(declaration(extraction, 'fn')).toMatchObject({ kind: 'function', signature: 'const fn = function ()' })
  })

  it('handles ambient declarations, unusual comments, and empty docstrings', async () => {
    const extraction = await extractSource('edges.ts', [
      '/**/',
      'function slashDoc() {}',
      '/* plain */',
      'function plainBlock() {}',
      '/**',
      'plain text',
      '*/',
      'function plainLines() {}',
      '/** */',
      'function emptyDoc() {}',
      '/**',
      '*compact',
      '*/',
      'function compactDoc() {}',
    ].join('\n'))
    expect(declaration(extraction, 'slashDoc').docstring).toBe('/')
    expect(declaration(extraction, 'plainBlock').docstring).toBeNull()
    expect(declaration(extraction, 'plainLines').docstring).toBe('plain text')
    expect(declaration(extraction, 'emptyDoc').docstring).toBeNull()
    expect(declaration(extraction, 'compactDoc').docstring).toBe('compact')
  })

  it('handles a bodyless function declaration and an empty header', () => {
    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('missing TypeScript grammar')
    const fakeNode = (overrides: Record<string, unknown> & { type: string }): SyntaxNode => ({
      text: '', parent: null, namedChildren: [], childCount: 0, child: () => null, isNamed: true,
      startIndex: 0, endIndex: 0, startPosition: { row: 0, column: 0 }, endPosition: { row: 0, column: 0 },
      previousNamedSibling: null, childrenForFieldName: () => [], childForFieldName: () => null,
      ...overrides,
    } as unknown as SyntaxNode)
    const build = (text: string) => {
      const nameNode = fakeNode({ type: 'identifier', text: 'ambient' })
      const declaration = fakeNode({
        type: 'function_declaration', text, endIndex: text.length, namedChildren: [nameNode],
        childForFieldName: (field: string) => field === 'name' ? nameNode : null,
        childrenForFieldName: (field: string) => field === 'name' ? [nameNode] : [],
      })
      return extractFile({ rootNode: declaration } as unknown as Tree, spec)
    }
    expect(build('function ambient(): void').definitions[0]).toMatchObject({
      name: 'ambient', kind: 'function', signature: 'function ambient(): void',
    })
    expect(build('   ').definitions[0]).toMatchObject({ name: 'ambient', signature: null })
  })

  it('skips a missing named child while walking a declaration tree', () => {
    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('missing TypeScript grammar')
    const nameNode = {
      type: 'identifier', text: 'resilient', parent: null, namedChildren: [], childCount: 0,
      child: () => null, isNamed: true, startIndex: 9, endIndex: 18,
      startPosition: { row: 0, column: 9 }, endPosition: { row: 0, column: 18 },
      previousNamedSibling: null, childrenForFieldName: () => [], childForFieldName: () => null,
    } as unknown as SyntaxNode
    const text = 'function resilient(): void'
    const declaration = {
      type: 'function_declaration', text, parent: null, namedChildren: [null, nameNode], childCount: 2,
      child: () => null, isNamed: true, startIndex: 0, endIndex: text.length,
      startPosition: { row: 0, column: 0 }, endPosition: { row: 0, column: text.length },
      previousNamedSibling: null, childrenForFieldName: () => [nameNode],
      childForFieldName: (field: string) => field === 'name' ? nameNode : null,
    } as unknown as SyntaxNode
    const extraction = extractFile({ rootNode: declaration } as unknown as Tree, spec)
    expect(extraction.definitions).toHaveLength(1)
    expect(extraction.definitions[0]).toMatchObject({
      name: 'resilient', kind: 'function', signature: 'function resilient(): void',
    })
  })

  it('handles a function value with no body and a type parameter with no name', () => {
    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('missing TypeScript grammar')
    const fakeNode = (overrides: Record<string, unknown> & { type: string }): SyntaxNode => ({
      text: '', parent: null, namedChildren: [], childCount: 0, child: () => null, isNamed: true,
      startIndex: 0, endIndex: 0, startPosition: { row: 0, column: 0 }, endPosition: { row: 0, column: 0 },
      previousNamedSibling: null, childrenForFieldName: () => [], childForFieldName: () => null,
      ...overrides,
    } as unknown as SyntaxNode)
    const nameNode = fakeNode({ type: 'identifier', text: 'f' })
    const valueNode = fakeNode({ type: 'function_expression', startIndex: 10 })
    const declarators: SyntaxNode[] = []
    const declaration = fakeNode({ type: 'lexical_declaration', text: 'const f = function ()', namedChildren: declarators, endIndex: 21 })
    const declarator = fakeNode({
      type: 'variable_declarator', text: 'f = function ()', parent: declaration, namedChildren: [nameNode],
      startPosition: { row: 0, column: 6 }, endPosition: { row: 0, column: 21 },
      childForFieldName: (field: string) => field === 'name' ? nameNode : field === 'value' ? valueNode : null,
      childrenForFieldName: (field: string) => field === 'name' ? [nameNode] : [],
    })
    declarators.push(declarator)
    expect(extractFile({ rootNode: declaration } as unknown as Tree, spec).definitions[0]).toMatchObject({
      name: 'f', kind: 'function', signature: 'const f =',
    })

    const missingName = fakeNode({ type: 'type_parameter', text: 'U' })
    const typeParameters = fakeNode({ type: 'type_parameters', namedChildren: [missingName] })
    const functionType = fakeNode({ type: 'function_type', namedChildren: [typeParameters] })
    expect(extractFile({ rootNode: functionType } as unknown as Tree, spec).typeReferences).toEqual([])
  })

  it('handles qualified constructors, top-level references, nested names, and generic function types', async () => {
    const extraction = await extractSource('edges.ts', [
      'new Widget()',
      'new ns.Widget()',
      'foo as Widget',
      'type Qualified = Foo.Bar',
      'type Mapper = <T>(value: T) => T',
    ].join('\n'))
    expect(extraction.instantiations).toEqual([
      { sourceKey: null, calleeName: 'Widget', line: 1, column: 0 },
    ])
    expect(extraction.typeReferences).toEqual([
      { sourceKey: null, targetName: 'Widget', line: 3, column: 7, relation: 'references' },
    ])
  })

  it('ignores a type identifier that has no parent', () => {
    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('missing TypeScript grammar')
    const root = { type: 'type_identifier', text: 'Orphan', parent: null, namedChildren: [] } as unknown as SyntaxNode
    const extraction = extractFile({ rootNode: root } as unknown as Tree, spec)
    expect(extraction.typeReferences).toEqual([])
    expect(extraction.definitions).toEqual([])
  })

  it('skips a type parameter whose name is its own declaration node', () => {
    const spec = languageFor('.ts')
    if (spec === undefined) throw new Error('missing TypeScript grammar')
    const nameNode = {
      type: 'type_identifier', text: 'T', parent: null, startIndex: 0, endIndex: 1, namedChildren: [],
    } as unknown as SyntaxNode & { parent: SyntaxNode | null }
    const param = {
      type: 'type_parameter', text: 'T', parent: null, startIndex: 0, endIndex: 1, namedChildren: [nameNode],
      childForFieldName: (field: string) => field === 'name' ? nameNode : null,
    } as unknown as SyntaxNode
    nameNode.parent = param
    const extraction = extractFile({ rootNode: param } as unknown as Tree, spec)
    expect(extraction.typeReferences).toEqual([])
  })
})

describe('influence edges', () => {
  it('resolves type_of, references, and instantiates only to the unique compatible declaration', async () => {
    const graph = await resolveSources({
      'types.ts': [
        'export interface Widget { id: string }',
        'export class Service<T extends Widget> {',
        '  protected current: Widget',
        '  constructor(private readonly widget: Widget) {}',
        '  read(id: string): T { return this.current as unknown as T }',
        '}',
        'export interface Box<T extends Widget> { item: T }',
        'export interface Circle extends Widget { radius: number }',
        'export function Factory() {}',
      ].join('\n'),
      'consumer.ts': [
        "import { Service, type Widget } from './types'",
        "export const local: Widget = { id: 'one' }",
        'const service = new Service<Widget>()',
        'const factory = new Factory()',
        'const wrong: Factory = null as unknown as Factory',
        'export function use(service: Service<Widget>): Widget { return null }',
      ].join('\n'),
      'dup-a.ts': 'export class Duplicate {}\nexport interface Shared { a: string }',
      'dup-b.ts': 'export class Duplicate {}\nexport interface Shared { b: string }',
      'dup-use.ts': [
        'const duplicate = new Duplicate()',
        'export const shared: Shared = { a: String(duplicate) }',
      ].join('\n'),
    })
    const node = (file: string, name: string) => {
      const found = graph.nodes.find(candidate => candidate.filePath === file && candidate.name === name)
      expect(found, `missing node ${file} ${name}`).toBeDefined()
      return found!
    }
    const edges = (source: string, target: string, kind?: string) => graph.edges.filter(edge =>
      edge.source === source && edge.target === target && (kind === undefined || edge.kind === kind))
    const widget = node('types.ts', 'Widget')
    const service = node('types.ts', 'Service')
    const current = node('types.ts', 'current')
    const local = node('consumer.ts', 'local')
    const serviceVar = node('consumer.ts', 'service')
    const use = node('consumer.ts', 'use')
    const box = node('types.ts', 'Box')
    const circle = node('types.ts', 'Circle')
    const factoryFunction = node('types.ts', 'Factory')
    const factoryVar = node('consumer.ts', 'factory')
    const wrong = node('consumer.ts', 'wrong')

    expect(edges(local.id, widget.id, 'type_of')).toHaveLength(1)
    expect(edges(current.id, widget.id, 'type_of')).toHaveLength(1)
    expect(edges(use.id, widget.id, 'references')).toHaveLength(2)
    expect(edges(service.id, widget.id, 'references')).toHaveLength(1)
    expect(edges(box.id, widget.id, 'references')).toHaveLength(1)
    // `new Service<Widget>()` instantiates the class and references its type argument from the bound value.
    expect(edges(serviceVar.id, service.id, 'instantiates')).toHaveLength(1)
    expect(edges(serviceVar.id, widget.id, 'references')).toHaveLength(1)
    expect(edges(use.id, service.id, 'references')).toHaveLength(1)

    // Heritage clauses already emit extends/implements; the type walker must not duplicate them.
    expect(edges(circle.id, widget.id)).toEqual([expect.objectContaining({ kind: 'extends' })])
    // Type parameters bind locally, so `T` never becomes a reference to an external declaration.
    expect(graph.edges.some(edge => edge.target === widget.id && edge.kind === 'references' && edge.source === service.id)).toBe(true)
    expect(graph.edges.some(edge => edge.target === widget.id && edge.source === box.id && edge.kind !== 'references')).toBe(false)
    // Only indexed classes instantiate; functions and type-only declarations are never targets.
    expect(graph.edges.some(edge => edge.kind === 'instantiates' && edge.target === factoryFunction.id)).toBe(false)
    expect(graph.edges.some(edge => edge.source === factoryVar.id && edge.kind === 'instantiates')).toBe(false)
    expect(graph.edges.some(edge => edge.source === wrong.id && (edge.kind === 'type_of' || edge.kind === 'references'))).toBe(false)
    // The import's interface is ambiguous workspace-wide: no edge is guessed.
    const dupUse = node('dup-use.ts', 'shared')
    expect(graph.edges.some(edge => edge.source === dupUse.id && (edge.kind === 'type_of' || edge.kind === 'references'))).toBe(false)
    expect(graph.edges.some(edge => edge.kind === 'instantiates' && edge.source === node('dup-use.ts', 'duplicate').id)).toBe(false)
  })
})

describe('stored contracts and impact', () => {
  it('exposes signatures and docs through node, and hits interface annotations and new expressions through impact', async () => {
    const root = await writeProject({
      'src/types.ts': [
        '/**',
        ' * Stores one record.',
        ' * Exposes a typed value.',
        ' */',
        'export class Store<T extends Widget> {',
        '  /** Current widget. */',
        '  protected current: Widget',
        '  /** Read the current value. */',
        '  read(id: string): T { return this.current as unknown as T }',
        '}',
        '',
        'export interface Widget { id: string }',
        '',
      ].join('\n'),
      'src/consumer.ts': [
        "import { Store, type Widget } from './types'",
        '/** The active widget. */',
        'export const currentWidget: Widget = { id: "a" }',
        'const store = new Store<Widget>()',
        'export function install(store: Store<Widget>): Widget {',
        '  return { id: "b" }',
        '}',
        '',
      ].join('\n'),
    })
    const ctx = new Context()
    try {
      await ctx.plugin(Codegraph)
      await ctx.plugin(LocalFileSystem, {})
      await ctx.plugin(CodegraphTreeSitter, { watch: false })
      await ctx.codegraph.index(root)
      const CodegraphSqlite = await import('../../sqlite/src/index.ts')
      await ctx.plugin(CodegraphSqlite)

      const found = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'Store', limit: 5 })
      expect(found.node).not.toBeNull()
      expect(found.node).toMatchObject({
        name: 'Store', kind: 'class', isAbstract: false,
        signature: 'export class Store<T extends Widget>',
        docstring: 'Stores one record.\nExposes a typed value.',
        typeParameters: ['T extends Widget'],
      })
      const current = await ctx.codegraph.query({ operation: 'node', projectRoot: root, symbol: 'current', limit: 5 })
      expect(found.node?.visibility).toBeUndefined()
      expect(current.node).toMatchObject({
        name: 'current', kind: 'field', visibility: 'protected',
        signature: 'protected current: Widget', docstring: 'Current widget.',
      })

      const storeImpact = await ctx.codegraph.query({ operation: 'impact', projectRoot: root, symbol: 'Store', depth: 1, limit: 50 })
      expect(storeImpact.entries.find(entry => entry.node.name === 'store')?.via).toBe('instantiates')
      expect(storeImpact.entries.find(entry => entry.node.name === 'install')?.via).toBe('references')
      const widgetImpact = await ctx.codegraph.query({ operation: 'impact', projectRoot: root, symbol: 'Widget', depth: 1, limit: 50 })
      expect(widgetImpact.entries.find(entry => entry.node.name === 'currentWidget')?.via).toBe('type_of')
      expect(widgetImpact.entries.find(entry => entry.node.name === 'install')?.via).toBe('references')
      expect(widgetImpact.entries.find(entry => entry.node.name === 'current')?.via).toBe('type_of')

      const search = await ctx.codegraph.query({ operation: 'search', projectRoot: root, query: 'Exposes a typed value', limit: 10 })
      expect(search.nodes.some(node => node.name === 'Store')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
