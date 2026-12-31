import { describe, expect, it, vi } from 'vitest'
import { resolveWorkspace } from '../src/resolve.ts'
import type { ExtractedFile } from '../src/resolve.ts'
import type { FileExtraction, RawCall, RawDefinition, RawHeritageRef, RawImport } from '../src/extract.ts'

const NOW = 1700000000000

function def(overrides: Partial<RawDefinition> & Pick<RawDefinition, 'key' | 'name'>): RawDefinition {
  return {
    parentKey: null,
    kind: 'function',
    container: [],
    startLine: 1,
    endLine: 2,
    startColumn: 0,
    endColumn: 1,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    visibility: null,
    signature: null,
    docstring: null,
    typeParameters: [],
    decorators: [],
    ...overrides,
  }
}

function file(
  path: string,
  definitions: RawDefinition[],
  calls: RawCall[] = [],
  imports: RawImport[] = [],
  heritage: RawHeritageRef[] = [],
): ExtractedFile {
  return {
    path,
    language: 'typescript',
    size: 100,
    modifiedAt: NOW,
    contentHash: 'hash',
    lineCount: 10,
    extraction: { definitions, calls, imports, heritage, instantiations: [], typeReferences: [] },
  }
}

function javaFile(
  path: string,
  definitions: RawDefinition[],
  calls: RawCall[] = [],
  imports: RawImport[] = [],
  extra: Partial<FileExtraction> = {},
): ExtractedFile {
  const base = file(path, definitions, calls, imports)
  return { ...base, language: 'java', extraction: { ...base.extraction, ...extra } }
}

describe('resolveWorkspace', () => {
  it('writes a file node and a contains edge for each top-level definition', () => {
    const files = [file('a.ts', [def({ key: '1:0', name: 'foo' })])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.nodes).toContainEqual(expect.objectContaining({ id: 'file:a.ts', kind: 'file' }))
    expect(graph.edges).toContainEqual({ source: 'file:a.ts', target: 'a.ts:1:0', kind: 'contains', provenance: 'tree-sitter' })
  })

  it('writes a contains edge from a definition to its nested definition', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'MathHelper', kind: 'class', startLine: 1, startColumn: 0 }),
      def({ key: '2:2', name: 'calc', kind: 'method', parentKey: '1:0', container: ['MathHelper'], startLine: 2, startColumn: 2 }),
    ])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual({ source: 'a.ts:1:0', target: 'a.ts:2:2', kind: 'contains', provenance: 'tree-sitter' })
  })

  it('builds a qualifiedName from the container chain', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'MathHelper', kind: 'class', startLine: 1, startColumn: 0 }),
      def({ key: '2:2', name: 'calc', kind: 'method', parentKey: '1:0', container: ['MathHelper'], startLine: 2, startColumn: 2 }),
    ])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.nodes.find(node => node.id === 'a.ts:2:2')?.qualifiedName).toBe('a.ts::MathHelper.calc')
  })

  it('resolves an import specifier that already names the exact indexed path, with no suffix needed', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'bar', specifier: './b.ts' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'b.ts:1:0', kind: 'calls' }))
  })

  it('resolves rule 1: a call whose import resolves to a workspace file matches that file\'s declaration', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'bar', specifier: './b' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:a.ts', target: 'b.ts:1:0', kind: 'calls' }))
    expect(graph.unresolved).toEqual([])
  })

  it('resolves a default import to the target file\'s sole exported declaration', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'Def', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'Def', importedName: 'default', specifier: './b' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'baz' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:a.ts', target: 'b.ts:1:0', kind: 'calls' }))
  })

  it('falls through to rule 2 when the imported name does not match any declaration in the target file', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'notThere', specifier: './b' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'somethingElse' })]),
      file('c.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:a.ts', target: 'c.ts:1:0', kind: 'calls' }))
  })

  it('resolves rule 2: a call with no matching import but exactly one workspace-wide declaration', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'unique', line: 1, column: 0, isMemberCall: false }]),
      file('b.ts', [def({ key: '1:0', name: 'unique' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'b.ts:1:0', kind: 'calls' }))
  })

  it('resolves a call the calling file itself declares, even when other files reuse the name', () => {
    const files = [
      file('a.ts', [def({ key: '1:0', name: 'helper' })], [
        { callerKey: null, calleeName: 'helper', line: 3, column: 1, isMemberCall: false },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'helper' })]),
      file('c.ts', [def({ key: '1:0', name: 'helper' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:a.ts', target: 'a.ts:1:0', kind: 'calls' }))
    expect(graph.unresolved).toEqual([])
  })

  it('attributes a same-file call to its enclosing declaration, not to the file node', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'outer', kind: 'function' }),
      def({ key: '2:2', name: 'inner', kind: 'function', parentKey: '1:0', container: ['outer'], startLine: 2, startColumn: 2 }),
    ], [
      { callerKey: '1:0', calleeName: 'inner', line: 2, column: 2, isMemberCall: false },
    ])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'a.ts:1:0', target: 'a.ts:2:2', kind: 'calls' }))
  })

  it('does not apply the same-file tier to a member call, whose receiver it cannot type', () => {
    const files = [
      file('a.ts', [def({ key: '1:0', name: 'map' })], [
        { callerKey: null, calleeName: 'map', line: 3, column: 1, isMemberCall: true },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'map' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'map', line: 3, col: 1, likelyExternal: true },
    ])
  })

  it.each(['get', 'set', 'fn'])('does not let a workspace-unique %s win a member call from another file', (name) => {
    const files = [
      file('src/caller.ts', [], [
        { callerKey: null, calleeName: name, line: 4, column: 8, isMemberCall: true },
      ]),
      file('tests/helpers.spec.ts', [def({ key: '1:0', name })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toEqual([
      { source: 'file:src/caller.ts', filePath: 'src/caller.ts', calleeName: name, line: 4, col: 8, likelyExternal: true },
    ])
  })

  it('still resolves a member call through an explicit import binding', () => {
    const files = [
      file('a.ts', [], [
        { callerKey: null, calleeName: 'bar', line: 3, column: 4, isMemberCall: true },
      ], [
        { localName: 'bar', importedName: 'bar', specifier: './b' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:a.ts', target: 'b.ts:1:0', kind: 'calls' }))
    expect(graph.unresolved).toEqual([])
  })

  it('does not let a workspace-unique same-file declaration win a member call', () => {
    const files = [
      file('a.ts', [def({ key: '1:0', name: 'get' })], [
        { callerKey: null, calleeName: 'get', line: 3, column: 1, isMemberCall: true },
      ]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'get', line: 3, col: 1, likelyExternal: true },
    ])
  })

  it('keeps the workspace-unique tier for a bare call, including one into a test file', () => {
    const files = [
      file('src/caller.ts', [], [
        { callerKey: null, calleeName: 'get', line: 4, column: 8, isMemberCall: false },
        { callerKey: null, calleeName: 'unique', line: 5, column: 2, isMemberCall: false },
      ]),
      file('tests/helpers.spec.ts', [def({ key: '1:0', name: 'get' })]),
      file('src/other.ts', [def({ key: '1:0', name: 'unique' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([
      expect.objectContaining({ source: 'file:src/caller.ts', target: 'tests/helpers.spec.ts:1:0', kind: 'calls' }),
      expect.objectContaining({ source: 'file:src/caller.ts', target: 'src/other.ts:1:0', kind: 'calls' }),
    ])
    expect(graph.unresolved).toEqual([])
  })

  it('falls through to the workspace-wide rule when the calling file declares the name twice', () => {
    const files = [
      file('a.ts', [
        def({ key: '1:0', name: 'dup' }),
        def({ key: '5:0', name: 'dup' }),
      ], [
        { callerKey: null, calleeName: 'dup', line: 9, column: 0, isMemberCall: false },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'other' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toHaveLength(1)
  })

  it('rule 3: a same-named twin in another module leaves the call unresolved with no calls edge', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'ambiguous', line: 3, column: 1, isMemberCall: false }]),
      file('b.ts', [def({ key: '1:0', name: 'ambiguous' })]),
      file('c.ts', [def({ key: '1:0', name: 'ambiguous' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'ambiguous', line: 3, col: 1, likelyExternal: false },
    ])
  })

  it('rule 3: a call to a name that matches nothing is unresolved and not flagged as likely external', () => {
    const files = [file('a.ts', [], [{ callerKey: null, calleeName: 'nowhere', line: 1, column: 0, isMemberCall: false }])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'nowhere', line: 1, col: 0, likelyExternal: false },
    ])
  })

  it('flags an unresolved member call as likely external: no type information backs its receiver', () => {
    const files = [file('a.ts', [], [{ callerKey: null, calleeName: 'parse', line: 1, column: 0, isMemberCall: true }])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'parse', line: 1, col: 0, likelyExternal: true },
    ])
  })

  it('flags an unresolved bare call as likely external when the file itself imports that name', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'expect', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'expect', importedName: 'expect', specifier: 'vitest' },
      ]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.unresolved).toEqual([
      { source: 'file:a.ts', filePath: 'a.ts', calleeName: 'expect', line: 1, col: 0, likelyExternal: true },
    ])
  })

  it('writes an imports edge between files whose relative specifier resolves', () => {
    const files = [
      file('a.ts', [], [], [{ localName: 'bar', importedName: 'bar', specifier: './b' }]),
      file('b.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual({ source: 'file:a.ts', target: 'file:b.ts', kind: 'imports', provenance: 'tree-sitter' })
  })

  it('writes an imports edge for a resolved namespace import, without binding it to a specific symbol', () => {
    const files = [
      file('a.ts', [], [{ callerKey: null, calleeName: 'ns', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'ns', importedName: '*', specifier: './b' },
      ]),
      file('b.ts', [def({ key: '1:0', name: 'bar' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual({ source: 'file:a.ts', target: 'file:b.ts', kind: 'imports', provenance: 'tree-sitter' })
    // A namespace binding is never a rule-1 candidate, so a call to the namespace's local name itself
    // is unresolved rather than matched against something in the target file.
    expect(graph.unresolved).toContainEqual(expect.objectContaining({ calleeName: 'ns' }))
  })

  it('writes no imports edge for a specifier that does not resolve to an indexed file', () => {
    const files = [file('a.ts', [], [], [{ localName: 'x', importedName: 'x', specifier: 'some-package' }])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'imports')).toEqual([])
  })

  it('resolves a Python relative import (one leading dot: same package)', () => {
    const files = [
      { ...file('a.py', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'bar', specifier: '.bar' },
      ]), language: 'python' },
      { ...file('bar.py', [def({ key: '1:0', name: 'bar' })]), language: 'python' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'bar.py:1:0', kind: 'calls' }))
  })

  it('resolves a Python relative import climbing one parent level (two leading dots)', () => {
    const files = [
      { ...file('pkg/sub/a.py', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'bar', specifier: '..bar' },
      ]), language: 'python' },
      { ...file('pkg/bar.py', [def({ key: '1:0', name: 'bar' })]), language: 'python' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'pkg/bar.py:1:0', kind: 'calls' }))
  })

  it('writes no imports edge for a relative specifier that matches no indexed file, even after trying every suffix', () => {
    const files = [
      file('a.ts', [], [], [{ localName: 'x', importedName: 'x', specifier: './missing' }]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'imports')).toEqual([])
  })

  it('does not resolve a Python absolute (non-relative) import as a relative specifier', () => {
    const files = [
      { ...file('a.py', [], [{ callerKey: null, calleeName: 'path', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'path', importedName: 'path', specifier: 'os' },
      ]), language: 'python' },
      { ...file('os.py', [def({ key: '1:0', name: 'path' })]), language: 'python' },
    ]
    const graph = resolveWorkspace(files, NOW)
    // Rule 1 never applies (the specifier is not relative); rule 2 still resolves it, since the name
    // is workspace-wide unique.
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'os.py:1:0', kind: 'calls' }))
    expect(graph.edges.filter(edge => edge.kind === 'imports')).toEqual([])
  })

  it('resolves a Python relative import with nothing after the dots (climbing with no module name)', () => {
    const files = [
      { ...file('pkg/sub/a.py', [], [{ callerKey: null, calleeName: 'bar', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'bar', importedName: 'bar', specifier: '..' },
      ]), language: 'python' },
      { ...file('pkg/bar.py', [def({ key: '1:0', name: 'bar' })]), language: 'python' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'pkg/bar.py:1:0', kind: 'calls' }))
  })

  it('resolves a Java class import to its package file and uses it for instantiations and type references', () => {
    const files = [
      javaFile(
        'src/main/java/com/app/Use.java',
        [],
        [],
        [{ localName: 'Widget', importedName: '*', specifier: 'com.app.Widget' }],
        {
          instantiations: [{ sourceKey: null, calleeName: 'Widget', line: 4, column: 10 }],
          typeReferences: [{ sourceKey: null, targetName: 'Widget', line: 3, column: 10, relation: 'references' }],
        },
      ),
      javaFile('src/main/java/com/app/Widget.java', [def({ key: '0:0', name: 'Widget', kind: 'class' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:src/main/java/com/app/Use.java', target: 'file:src/main/java/com/app/Widget.java', kind: 'imports' }))
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:src/main/java/com/app/Use.java', target: 'src/main/java/com/app/Widget.java:1:0', kind: 'instantiates' }))
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:src/main/java/com/app/Use.java', target: 'src/main/java/com/app/Widget.java:1:0', kind: 'references' }))
  })

  it('resolves a Java static method import and a nested-class import to the declaring file', () => {
    const files = [
      javaFile(
        'src/main/java/com/app/Use.java',
        [],
        [{ callerKey: null, calleeName: 'make', line: 5, column: 4, isMemberCall: false }],
        [
          { localName: 'make', importedName: '*', specifier: 'com.app.Widget.make' },
          { localName: 'Inner', importedName: '*', specifier: 'com.app.Widget.Inner' },
        ],
        {
          instantiations: [{ sourceKey: null, calleeName: 'Inner', line: 7, column: 10 }],
        },
      ),
      javaFile('src/main/java/com/app/Widget.java', [
        def({ key: '1:0', name: 'Widget', kind: 'class', startLine: 1, startColumn: 0 }),
        def({ key: '2:2', name: 'make', kind: 'method', parentKey: '1:0', container: ['Widget'], startLine: 2, startColumn: 2 }),
        def({ key: '3:2', name: 'Inner', kind: 'class', parentKey: '1:0', container: ['Widget'], startLine: 3, startColumn: 2 }),
      ]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:src/main/java/com/app/Use.java', target: 'src/main/java/com/app/Widget.java:2:2', kind: 'calls' }))
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'file:src/main/java/com/app/Use.java', target: 'src/main/java/com/app/Widget.java:3:2', kind: 'instantiates' }))
  })

  it('resolves a Java wildcard package import to every indexed Java file in that package', () => {
    const files = [
      javaFile('src/main/java/com/app/Use.java', [], [], [{ localName: '', importedName: '*', specifier: 'com.app' }]),
      javaFile('src/main/java/com/app/Widget.java', [def({ key: '0:0', name: 'Widget', kind: 'class' })]),
      javaFile('src/main/java/com/app/Other.java', [def({ key: '0:0', name: 'Other', kind: 'class' })]),
      javaFile('src/main/java/com/other/Widget.java', [def({ key: '0:0', name: 'Widget', kind: 'class' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    const imports = graph.edges.filter(edge => edge.kind === 'imports').map(edge => edge.target).sort()
    expect(imports).toEqual(['file:src/main/java/com/app/Other.java', 'file:src/main/java/com/app/Widget.java'])
  })

  it('keeps repeated Java class, member, and wildcard imports bound consistently across callers', () => {
    const helper = 'src/main/java/com/acme/util/Helper.java'
    const extra = 'src/main/java/com/acme/util/Extra.java'
    const callers: ExtractedFile[] = Array.from({ length: 12 }, (_, index) => javaFile(
      `src/main/java/com/acme/caller${index}/Use${index}.java`,
      [],
      [{ callerKey: null, calleeName: 'make', line: 4, column: 4, isMemberCall: false }],
      [
        { localName: 'Helper', importedName: '*', specifier: 'com.acme.util.Helper' },
        { localName: 'Helper', importedName: '*', specifier: 'com.acme.util.Helper' },
        { localName: 'make', importedName: '*', specifier: 'com.acme.util.Helper.make' },
      ],
    ))
    const files: ExtractedFile[] = [
      ...callers,
      javaFile('src/main/java/com/acme/app/Use.java', [], [], [
        { localName: 'Helper', importedName: '*', specifier: 'com.acme.util.Helper' },
        { localName: '', importedName: '*', specifier: 'com.acme.util' },
        { localName: '', importedName: '*', specifier: 'com.acme.util' },
      ]),
      javaFile(helper, [
        def({ key: '0:0', name: 'Helper', kind: 'class' }),
        def({ key: '2:2', name: 'make', kind: 'method', parentKey: '0:0', container: ['Helper'], startLine: 2, startColumn: 2 }),
      ]),
      javaFile(extra, [def({ key: '0:0', name: 'Extra', kind: 'class' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    const imports = graph.edges.filter(edge => edge.kind === 'imports')
    for (const caller of callers) {
      const source = `file:${caller.path}`
      expect(imports.filter(edge => edge.source === source).map(edge => edge.target).sort()).toEqual([
        `file:${helper}`,
      ])
      expect(graph.edges.filter(edge => edge.source === source && edge.kind === 'calls').map(edge => edge.target)).toEqual([
        `${helper}:2:2`,
      ])
    }
    expect(imports.filter(edge => edge.source === 'file:src/main/java/com/acme/app/Use.java').map(edge => edge.target).sort()).toEqual([
      `file:${extra}`,
      `file:${helper}`,
    ])
    // Each dependency edge is emitted once per importing file, even when the import is repeated.
    expect(imports.filter(edge => edge.source === 'file:src/main/java/com/acme/app/Use.java')).toHaveLength(2)
  })
  it('resolves this, super, and known-type member calls without guessing untyped receivers', () => {
    const files = [
      file('a.ts', [
        def({ key: '1:0', name: 'Base', kind: 'class', startLine: 1, startColumn: 0 }),
        def({ key: '2:2', name: 'baseMethod', kind: 'method', parentKey: '1:0', container: ['Base'], startLine: 2, startColumn: 2 }),
        def({ key: '3:0', name: 'Child', kind: 'class', startLine: 3, startColumn: 0 }),
        def({ key: '4:2', name: 'run', kind: 'method', parentKey: '3:0', container: ['Child'], startLine: 4, startColumn: 2 }),
        def({ key: '5:2', name: 'helper', kind: 'method', parentKey: '3:0', container: ['Child'], startLine: 5, startColumn: 2 }),
      ], [
        { callerKey: '4:2', calleeName: 'helper', line: 5, column: 4, isMemberCall: true, receiverName: 'this' },
        { callerKey: '4:2', calleeName: 'baseMethod', line: 6, column: 4, isMemberCall: true, receiverName: 'super' },
        { callerKey: '4:2', calleeName: 'helper', line: 7, column: 4, isMemberCall: true, receiverName: 'Child' },
        { callerKey: '4:2', calleeName: 'missing', line: 8, column: 4, isMemberCall: true, receiverName: 'this' },
        { callerKey: '4:2', calleeName: 'unknown', line: 9, column: 4, isMemberCall: true, receiverName: 'obj' },
      ], [], [
        { sourceKey: '3:0', targetName: 'Base', relation: 'extends' },
      ]),
    ]
    const graph = resolveWorkspace(files, NOW)
    const calls = graph.edges.filter(edge => edge.kind === 'calls').map(edge => edge.target)
    expect(calls).toEqual(['a.ts:5:2', 'a.ts:2:2', 'a.ts:5:2'])
    expect(graph.unresolved).toEqual([
      expect.objectContaining({ calleeName: 'missing', likelyExternal: false }),
      expect.objectContaining({ calleeName: 'unknown', likelyExternal: true }),
    ])
  })

  it('resolves Java this and static-type receiver calls through imports', () => {
    const files = [
      javaFile(
        'src/main/java/com/app/Use.java',
        [
          def({ key: '1:0', name: 'Use', kind: 'class', startLine: 1, startColumn: 0 }),
          def({ key: '2:2', name: 'run', kind: 'method', parentKey: '1:0', container: ['Use'], startLine: 2, startColumn: 2 }),
          def({ key: '3:2', name: 'helper', kind: 'method', parentKey: '1:0', container: ['Use'], startLine: 3, startColumn: 2 }),
        ],
        [
          { callerKey: '2:2', calleeName: 'helper', line: 4, column: 4, isMemberCall: true, receiverName: 'this' },
          { callerKey: '2:2', calleeName: 'staticCall', line: 5, column: 4, isMemberCall: true, receiverName: 'Bar' },
        ],
        [{ localName: 'Bar', importedName: '*', specifier: 'com.app.Bar' }],
      ),
      javaFile('src/main/java/com/app/Bar.java', [
        def({ key: '1:0', name: 'Bar', kind: 'class', startLine: 1, startColumn: 0 }),
        def({ key: '2:2', name: 'staticCall', kind: 'method', parentKey: '1:0', container: ['Bar'], startLine: 2, startColumn: 2 }),
      ]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls').map(edge => edge.target)).toEqual([
      'src/main/java/com/app/Use.java:3:2',
      'src/main/java/com/app/Bar.java:2:2',
    ])
    expect(graph.unresolved).toEqual([])
  })

  it('keeps known-receiver misses internal without guessing unresolved super or top-level receivers', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'Base', kind: 'class', startLine: 1, startColumn: 0 }),
      def({ key: '2:0', name: 'NoBase', kind: 'class', startLine: 2, startColumn: 0 }),
      def({ key: '3:2', name: 'run', kind: 'method', parentKey: '2:0', container: ['NoBase'], startLine: 3, startColumn: 2 }),
      def({ key: '4:0', name: 'ExtUnknown', kind: 'class', startLine: 4, startColumn: 0 }),
      def({ key: '5:2', name: 'run', kind: 'method', parentKey: '4:0', container: ['ExtUnknown'], startLine: 5, startColumn: 2 }),
      def({ key: '6:0', name: 'ExtBase', kind: 'class', startLine: 6, startColumn: 0 }),
      def({ key: '7:2', name: 'run', kind: 'method', parentKey: '6:0', container: ['ExtBase'], startLine: 7, startColumn: 2 }),
      def({ key: '8:0', name: 'top', kind: 'function', startLine: 8, startColumn: 0 }),
    ], [
      { callerKey: '3:2', calleeName: 'missing', line: 3, column: 4, isMemberCall: true, receiverName: 'super' },
      { callerKey: '5:2', calleeName: 'missing', line: 5, column: 4, isMemberCall: true, receiverName: 'super' },
      { callerKey: '7:2', calleeName: 'missing', line: 7, column: 4, isMemberCall: true, receiverName: 'super' },
      { callerKey: '8:0', calleeName: 'orphan', line: 8, column: 4, isMemberCall: true, receiverName: 'this' },
      { callerKey: null, calleeName: 'orphanTop', line: 9, column: 0, isMemberCall: true, receiverName: 'this' },
    ], [], [
      { sourceKey: '4:0', targetName: 'MissingBase', relation: 'extends' },
      { sourceKey: '6:0', targetName: 'Base', relation: 'extends' },
    ])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls')).toEqual([])
    expect(graph.unresolved).toEqual([
      expect.objectContaining({ calleeName: 'missing', likelyExternal: false }),
      expect.objectContaining({ calleeName: 'missing', likelyExternal: false }),
      expect.objectContaining({ calleeName: 'missing', likelyExternal: false }),
      expect.objectContaining({ calleeName: 'orphan', likelyExternal: true }),
      expect.objectContaining({ calleeName: 'orphanTop', likelyExternal: true }),
    ])
  })

  it('disambiguates overloaded same-file functions and members by argument count', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'over', kind: 'function', startLine: 1, startColumn: 0, parameterCount: 1 }),
      def({ key: '2:0', name: 'over', kind: 'function', startLine: 2, startColumn: 0, parameterCount: 2 }),
      def({ key: '3:0', name: 'Foo', kind: 'class', startLine: 3, startColumn: 0 }),
      def({ key: '4:2', name: 'run', kind: 'method', parentKey: '3:0', container: ['Foo'], startLine: 4, startColumn: 2, parameterCount: 0 }),
      def({ key: '5:2', name: 'calc', kind: 'method', parentKey: '3:0', container: ['Foo'], startLine: 5, startColumn: 2, parameterCount: 1 }),
      def({ key: '6:2', name: 'calc', kind: 'method', parentKey: '3:0', container: ['Foo'], startLine: 6, startColumn: 2, parameterCount: 2 }),
    ], [
      { callerKey: '4:2', calleeName: 'over', line: 4, column: 4, isMemberCall: false, argumentCount: 2 },
      { callerKey: '4:2', calleeName: 'calc', line: 5, column: 4, isMemberCall: true, receiverName: 'this', argumentCount: 1 },
      { callerKey: '4:2', calleeName: 'calc', line: 6, column: 4, isMemberCall: true, receiverName: 'this', argumentCount: 3 },
      { callerKey: '4:2', calleeName: 'over', line: 7, column: 4, isMemberCall: false, argumentCount: 4 },
    ])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'calls').map(edge => edge.target)).toEqual(['a.ts:2:0', 'a.ts:5:2'])
    expect(graph.unresolved).toEqual([
      expect.objectContaining({ calleeName: 'calc', likelyExternal: false }),
      expect.objectContaining({ calleeName: 'over', likelyExternal: false }),
    ])
  })

  it('emits overrides edges from implementation methods to base/interface methods and pairs overloads by arity', () => {
    const files = [file('a.ts', [
      def({ key: '1:0', name: 'Iface', kind: 'interface', startLine: 1, startColumn: 0 }),
      def({ key: '2:2', name: 'run', kind: 'method', parentKey: '1:0', container: ['Iface'], startLine: 2, startColumn: 2, parameterCount: 0 }),
      def({ key: '3:2', name: 'calc', kind: 'method', parentKey: '1:0', container: ['Iface'], startLine: 3, startColumn: 2, parameterCount: 1 }),
      def({ key: '4:2', name: 'calc', kind: 'method', parentKey: '1:0', container: ['Iface'], startLine: 4, startColumn: 2, parameterCount: 2 }),
      def({ key: '5:2', name: 'ambiguous', kind: 'method', parentKey: '1:0', container: ['Iface'], startLine: 5, startColumn: 2, parameterCount: 1 }),
      def({ key: '6:2', name: 'ambiguous', kind: 'method', parentKey: '1:0', container: ['Iface'], startLine: 6, startColumn: 2, parameterCount: 2 }),
      def({ key: '7:0', name: 'Impl', kind: 'class', startLine: 7, startColumn: 0 }),
      def({ key: '8:2', name: 'run', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 8, startColumn: 2, parameterCount: 0 }),
      def({ key: '9:2', name: 'calc', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 9, startColumn: 2, parameterCount: 1 }),
      def({ key: '10:2', name: 'calc', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 10, startColumn: 2, parameterCount: 2 }),
      def({ key: '11:2', name: 'calc', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 11, startColumn: 2, parameterCount: 3 }),
      def({ key: '12:2', name: 'unique', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 12, startColumn: 2, parameterCount: 0 }),
      def({ key: '13:2', name: 'ambiguous', kind: 'method', parentKey: '7:0', container: ['Impl'], startLine: 13, startColumn: 2 }),
      def({ key: '14:2', name: 'Inner', kind: 'class', parentKey: '7:0', container: ['Impl'], startLine: 14, startColumn: 2 }),
      def({ key: '15:4', name: 'run', kind: 'method', parentKey: '14:2', container: ['Impl', 'Inner'], startLine: 15, startColumn: 4, parameterCount: 0 }),
    ], [], [], [{ sourceKey: '7:0', targetName: 'Iface', relation: 'implements' }])]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'overrides').map(edge => [edge.source, edge.target])).toEqual([
      ['a.ts:8:2', 'a.ts:2:2'],
      ['a.ts:9:2', 'a.ts:3:2'],
      ['a.ts:10:2', 'a.ts:4:2'],
    ])
  })

  it('resolves tsconfig/jsconfig path aliases for ECMAScript imports and ignores them for other languages', () => {
    const files = [
      file('src/app.ts', [], [
        { callerKey: null, calleeName: 'util', line: 1, column: 0, isMemberCall: false },
        { callerKey: null, calleeName: 'config', line: 2, column: 0, isMemberCall: false },
      ], [
        { localName: 'util', importedName: 'util', specifier: '@/lib/util' },
        { localName: 'config', importedName: 'config', specifier: '@config' },
        { localName: 'thing', importedName: 'thing', specifier: '@/nope' },
        { localName: 'other', importedName: 'other', specifier: 'other-alias' },
      ]),
      file('src/lib/util.ts', [def({ key: '1:0', name: 'util' })]),
      file('src/config.ts', [def({ key: '1:0', name: 'config' })]),
      file('py/app.py', [], [], [{ localName: 'x', importedName: 'x', specifier: '@/lib/util' }]),
    ]
    files[3] = { ...files[3]!, language: 'python' }
    const aliases = [
      { pattern: '@/*', targets: ['src/*'] },
      { pattern: '@/*.json', targets: ['src/*.json'] },
      { pattern: '@config', targets: ['src/config.ts'] },
      { pattern: '@/nope', targets: ['src/missing/*'] },
    ]
    const graph = resolveWorkspace(files, NOW, { pathAliases: aliases })
    expect(graph.edges.filter(edge => edge.kind === 'imports').map(edge => [edge.source, edge.target]).sort()).toEqual([
      ['file:src/app.ts', 'file:src/config.ts'],
      ['file:src/app.ts', 'file:src/lib/util.ts'],
    ])
    expect(graph.edges.filter(edge => edge.kind === 'calls').map(edge => edge.target).sort()).toEqual(['src/config.ts:1:0', 'src/lib/util.ts:1:0'])
    expect(graph.unresolved).toEqual([])
  })

  it('resolves Vue template component references through script imports and declarations', () => {
    const app = { ...file('src/App.vue', [], [], [{ localName: 'MyComp', importedName: 'MyComp', specifier: './MyComp' }]), language: 'vue' }
    app.extraction.typeReferences.push({ sourceKey: null, targetName: 'MyComp', line: 1, column: 1, relation: 'references', template: true })
    const files = [app, { ...file('src/MyComp.vue', [def({ key: '1:0', name: 'MyComp', kind: 'variable' })]), language: 'vue' }]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: 'file:src/App.vue', target: 'src/MyComp.vue:1:0', kind: 'references', line: 1, col: 1,
    }))
  })

  it('never resolves a Go package import to a specific declaration (importedName "*")', () => {
    const files = [
      { ...file('a.go', [], [{ callerKey: null, calleeName: 'Helper', line: 1, column: 0, isMemberCall: false }], [
        { localName: 'pkg', importedName: '*', specifier: './pkg' },
      ]), language: 'go' },
      { ...file('pkg/util.go', [def({ key: '1:0', name: 'Helper' })]), language: 'go' },
    ]
    const graph = resolveWorkspace(files, NOW)
    // No relative-import resolution is attempted for Go, but the name is workspace-wide unique, so
    // rule 2 still resolves it.
    expect(graph.edges).toContainEqual(expect.objectContaining({ target: 'pkg/util.go:1:0', kind: 'calls' }))
  })

  it('attributes a nested call to its enclosing definition, not the file', () => {
    const files = [
      file('a.ts', [def({ key: '1:0', name: 'outer' })], [{ callerKey: '1:0', calleeName: 'unique', line: 2, column: 2, isMemberCall: false }]),
      file('b.ts', [def({ key: '1:0', name: 'unique' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'a.ts:1:0', target: 'b.ts:1:0', kind: 'calls', line: 2, col: 2 }))
  })

  // `RawDefinition.key` is `row:column`, so a nested declaration that starts on the same row and
  // column as the declaration enclosing it is indistinguishable *by key*: C/C++'s
  // `struct X { … } y;` captures both the enclosing `declaration`/`field_declaration` (`y`) and the
  // nested `struct_specifier` (`X`) at the same source position. Two such definitions used to take the
  // same `path:row:col` node id (`UNIQUE constraint failed: nodes.id` on write) and, because the parent
  // lookup went through a last-write-wins key map, the inner one also became its own `contains` parent.
  describe('two definitions sharing one source position', () => {
    /** The real C shape, as `extract.ts` reports it: outer `variable`/`field` at 120:4, inner `struct` there too. */
    function duplicateKeyFile(): ExtractedFile {
      return file('x.c', [
        def({ key: '120:4', name: 'dec', kind: 'variable', startLine: 120, startColumn: 4, endLine: 130, endColumn: 6 }),
        def({ key: '120:4', name: 'xz_dec', kind: 'struct', parentKey: '120:4', container: ['dec'], startLine: 120, startColumn: 4, endLine: 130, endColumn: 6 }),
        def({ key: '200:0', name: 'sink', kind: 'function', startLine: 200, startColumn: 0 }),
      ])
    }

    it('gives them distinct ids, keeping the bare id for the first occurrence', () => {
      const graph = resolveWorkspace([duplicateKeyFile()], NOW)
      const ids = graph.nodes.filter(node => node.filePath === 'x.c').map(node => node.id).sort()
      expect(ids).toEqual(['file:x.c', 'x.c:120:4', 'x.c:120:4#2', 'x.c:200:0'])
    })

    it('never emits a duplicate node id', () => {
      const graph = resolveWorkspace([duplicateKeyFile()], NOW)
      expect(new Set(graph.nodes.map(node => node.id)).size).toBe(graph.nodes.length)
    })

    it('nests inner under outer instead of pointing both at the inner one', () => {
      const graph = resolveWorkspace([duplicateKeyFile()], NOW)
      expect(graph.edges).toContainEqual({ source: 'file:x.c', target: 'x.c:120:4', kind: 'contains', provenance: 'tree-sitter' })
      expect(graph.edges).toContainEqual({ source: 'x.c:120:4', target: 'x.c:120:4#2', kind: 'contains', provenance: 'tree-sitter' })
      // The regression itself: with a key-only parent lookup the inner def's parent resolved to the
      // inner def's own id, i.e. a node containing itself.
      expect(graph.edges.filter(edge => edge.kind === 'contains' && edge.source === edge.target)).toEqual([])
    })

    it('attributes a call whose callerKey names the shared position to the inner declaration', () => {
      const graph = resolveWorkspace([
        file('x.c', [
          def({ key: '120:4', name: 'dec', kind: 'variable', startLine: 120, startColumn: 4 }),
          def({ key: '120:4', name: 'xz_dec', kind: 'struct', parentKey: '120:4', container: ['dec'], startLine: 120, startColumn: 4 }),
          def({ key: '200:0', name: 'sink', kind: 'function', startLine: 200, startColumn: 0 }),
        ], [
          { callerKey: '120:4', calleeName: 'sink', line: 125, column: 8, isMemberCall: false },
        ]),
      ], NOW)
      expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'x.c:120:4#2', target: 'x.c:200:0', kind: 'calls' }))
    })

    it('attributes a heritage reference whose sourceKey names the shared position to the inner declaration', () => {
      const graph = resolveWorkspace([
        file('x.c', [
          def({ key: '120:4', name: 'dec', kind: 'variable', startLine: 120, startColumn: 4 }),
          def({ key: '120:4', name: 'xz_dec', kind: 'struct', parentKey: '120:4', container: ['dec'], startLine: 120, startColumn: 4 }),
        ], [], [], [{ sourceKey: '120:4', targetName: 'Base', relation: 'extends' }]),
        file('b.ts', [def({ key: '1:0', name: 'Base', kind: 'class' })]),
      ], NOW)
      expect(graph.edges).toContainEqual(expect.objectContaining({ source: 'x.c:120:4#2', target: 'b.ts:1:0', kind: 'extends' }))
    })

    it('numbers the third occurrence with its own suffix', () => {
      const graph = resolveWorkspace([
        file('x.c', [
          def({ key: '120:4', name: 'dec', kind: 'variable', startLine: 120, startColumn: 4 }),
          def({ key: '120:4', name: 'xz_dec', kind: 'struct', parentKey: '120:4', container: ['dec'], startLine: 120, startColumn: 4 }),
          def({ key: '120:4', name: 'inner', kind: 'struct', parentKey: '120:4', container: ['dec', 'xz_dec'], startLine: 120, startColumn: 4 }),
        ]),
      ], NOW)
      expect(graph.nodes.map(node => node.id)).toContain('x.c:120:4#3')
      expect(new Set(graph.nodes.map(node => node.id)).size).toBe(graph.nodes.length)
      expect(graph.edges.filter(edge => edge.kind === 'contains')).toEqual([
        { source: 'file:x.c', target: 'x.c:120:4', kind: 'contains', provenance: 'tree-sitter' },
        { source: 'x.c:120:4', target: 'x.c:120:4#2', kind: 'contains', provenance: 'tree-sitter' },
        { source: 'x.c:120:4#2', target: 'x.c:120:4#3', kind: 'contains', provenance: 'tree-sitter' },
      ])
    })

    it('leaves the id of a definition whose position is unique in the old `path:row:col` form', () => {
      const graph = resolveWorkspace([file('a.ts', [def({ key: '1:0', name: 'foo' })])], NOW)
      expect(graph.nodes.map(node => node.id)).toEqual(['file:a.ts', 'a.ts:1:0'])
    })
  })

  describe('stack-based parent reconstruction', () => {
    it('reaches a grandparent that is no longer the immediately preceding definition', () => {
      const graph = resolveWorkspace([file('a.ts', [
        def({ key: '1:0', name: 'A', kind: 'class' }),
        def({ key: '2:2', name: 'B', kind: 'method', parentKey: '1:0', container: ['A'], startLine: 2, startColumn: 2 }),
        def({ key: '3:4', name: 'C', kind: 'variable', parentKey: '2:2', container: ['A', 'B'], startLine: 3, startColumn: 4 }),
        // A sibling of `B`: `B`'s subtree is finished, so this pops back to `A`.
        def({ key: '5:2', name: 'D', kind: 'method', parentKey: '1:0', container: ['A'], startLine: 5, startColumn: 2 }),
      ])], NOW)
      expect(graph.edges).toContainEqual({ source: 'a.ts:1:0', target: 'a.ts:5:2', kind: 'contains', provenance: 'tree-sitter' })
      expect(graph.edges.filter(edge => edge.source === edge.target)).toEqual([])
    })

    it('falls back to the file node for an unresolvable parentKey instead of throwing', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const graph = resolveWorkspace([file('a.ts', [def({ key: '1:0', name: 'orphan', parentKey: '9:9', container: ['ghost'] })])], NOW)
        expect(graph.edges).toContainEqual({ source: 'file:a.ts', target: 'a.ts:1:0', kind: 'contains', provenance: 'tree-sitter' })
        // The fallback keeps the graph usable, which is exactly why it has to be recorded: a dangling
        // parent key is an extraction/resolution disagreement, and the log is the only place it shows.
        expect(errorSpy).toHaveBeenCalledTimes(1)
        const logged = String(errorSpy.mock.calls[0]?.[0])
        expect(logged).toContain('a.ts:1:0')
        expect(logged).toContain('9:9')
      } finally {
        errorSpy.mockRestore()
      }
    })
  })

  describe('extends/implements resolution', () => {
    it('resolves rule 1: an extends target imported from a workspace file', () => {
      const files = [
        file(
          'a.ts',
          [def({ key: '1:0', name: 'Foo', kind: 'class' })],
          [],
          [{ localName: 'Base', importedName: 'Base', specifier: './b' }],
          [{ sourceKey: '1:0', targetName: 'Base', relation: 'extends' }],
        ),
        file('b.ts', [def({ key: '1:0', name: 'Base', kind: 'class' })]),
      ]
      const graph = resolveWorkspace(files, NOW)
      expect(graph.edges).toContainEqual({ source: 'a.ts:1:0', target: 'b.ts:1:0', kind: 'extends', provenance: 'tree-sitter' })
    })

    it('resolves rule 2: an implements target with no matching import but a workspace-wide-unique name', () => {
      const files = [
        file(
          'a.ts',
          [def({ key: '1:0', name: 'Foo', kind: 'class' })],
          [],
          [],
          [{ sourceKey: '1:0', targetName: 'IThing', relation: 'implements' }],
        ),
        file('b.ts', [def({ key: '1:0', name: 'IThing', kind: 'interface' })]),
      ]
      const graph = resolveWorkspace(files, NOW)
      expect(graph.edges).toContainEqual({ source: 'a.ts:1:0', target: 'b.ts:1:0', kind: 'implements', provenance: 'tree-sitter' })
    })

    it('rule 3: an ambiguous heritage target is silently dropped, not routed through `unresolved`', () => {
      const files = [
        file(
          'a.ts',
          [def({ key: '1:0', name: 'Foo', kind: 'class' })],
          [],
          [],
          [{ sourceKey: '1:0', targetName: 'Base', relation: 'extends' }],
        ),
        file('b.ts', [def({ key: '1:0', name: 'Base', kind: 'class' })]),
        file('c.ts', [def({ key: '1:0', name: 'Base', kind: 'class' })]),
      ]
      const graph = resolveWorkspace(files, NOW)
      expect(graph.edges.filter(edge => edge.kind === 'extends')).toEqual([])
      expect(graph.unresolved).toEqual([])
    })

    it('does not let a same-named function win a heritage reference (type-only name index)', () => {
      const files = [
        file(
          'a.ts',
          [def({ key: '1:0', name: 'Foo', kind: 'class' })],
          [],
          [],
          [{ sourceKey: '1:0', targetName: 'Base', relation: 'extends' }],
        ),
        file('b.ts', [def({ key: '1:0', name: 'Base', kind: 'function' })]),
      ]
      const graph = resolveWorkspace(files, NOW)
      expect(graph.edges.filter(edge => edge.kind === 'extends')).toEqual([])
    })
  })
})

describe('test marking', () => {
  it('marks files under test paths and test-named or decorated functions as test nodes', () => {
    const files = [
      file('src/__tests__/helpers.ts', [def({ key: '1:0', name: 'makeUser' })]),
      file('tests/math.spec.ts', [
        def({ key: '1:0', name: 'addsNumbers', kind: 'function' }),
        def({ key: '2:0', name: 'testAdds', kind: 'function', startLine: 2 }),
        def({ key: '3:0', name: 'checksPytest', kind: 'function', startLine: 3, decorators: ['pytest.mark.parametrize'] }),
      ]),
      file('src/math.ts', [def({ key: '1:0', name: 'addsNumbers', kind: 'function' })]),
    ]
    const graph = resolveWorkspace(files, NOW)
    const test = (id: string) => graph.nodes.find(node => node.id === id)?.isTest
    expect(test('file:src/__tests__/helpers.ts')).toBe(true)
    expect(test('src/__tests__/helpers.ts:1:0')).toBe(true)
    expect(test('tests/math.spec.ts:1:0')).toBe(true)
    expect(test('tests/math.spec.ts:2:0')).toBe(true)
    expect(test('tests/math.spec.ts:3:0')).toBe(true)
    expect(test('file:src/math.ts')).toBe(false)
    expect(test('src/math.ts:1:0')).toBe(false)
  })
})

describe('influence edge defaults', () => {
  it('links file-level type references and instantiations when the source key is null', () => {
    const widget = def({ key: '1:0', name: 'Widget', kind: 'class' })
    const service = def({ key: '2:0', name: 'Service', kind: 'class', startLine: 2 })
    const consumer = file('b.ts', [])
    const consumerExtraction: {
      typeReferences: FileExtraction['typeReferences']
      instantiations: FileExtraction['instantiations']
    } = consumer.extraction
    consumerExtraction.typeReferences = [
      { sourceKey: null, targetName: 'Widget', line: 1, column: 0, relation: 'references' },
    ]
    consumerExtraction.instantiations = [
      { sourceKey: null, calleeName: 'Service', line: 2, column: 0 },
    ]
    const graph = resolveWorkspace([file('a.ts', [widget, service]), consumer], NOW)
    expect(graph.edges).toContainEqual({
      source: 'file:b.ts', target: 'a.ts:1:0', kind: 'references', line: 1, col: 0, provenance: 'tree-sitter',
    })
    expect(graph.edges).toContainEqual({
      source: 'file:b.ts', target: 'a.ts:2:0', kind: 'instantiates', line: 2, col: 0, provenance: 'tree-sitter',
    })
  })

  it('treats an extraction without the optional influence arrays as having none', () => {
    const legacy = file('c.ts', [def({ key: '1:0', name: 'Legacy' })])
    const legacyExtraction: { extraction: FileExtraction } = legacy
    legacyExtraction.extraction = { definitions: legacy.extraction.definitions, calls: [], imports: [], heritage: [] } as unknown as FileExtraction
    const graph = resolveWorkspace([legacy], NOW)
    expect(graph.edges.filter(edge => edge.kind === 'references' || edge.kind === 'instantiates')).toEqual([])
  })

  it('resolves extensionless Bash source paths to a sibling .sh file, preferring .sh over .bash', () => {
    const files = [
      { ...file('scripts/main.sh', [], [], [{ localName: '', importedName: '*', specifier: './lib' }]), language: 'bash' },
      { ...file('scripts/lib.sh', [def({ key: '1:0', name: 'helper' })]), language: 'bash' },
      { ...file('scripts/lib.bash', [def({ key: '1:0', name: 'other' })]), language: 'bash' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual({
      source: 'file:scripts/main.sh', target: 'file:scripts/lib.sh', kind: 'imports', provenance: 'tree-sitter',
    })
  })

  it('resolves a parent-relative Bash source path to a .bash file when no .sh file exists', () => {
    const files = [
      { ...file('src/main.bash', [], [], [{ localName: '', importedName: '*', specifier: '../lib/helpers' }]), language: 'bash' },
      { ...file('lib/helpers.bash', [def({ key: '1:0', name: 'helper' })]), language: 'bash' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges).toContainEqual({
      source: 'file:src/main.bash', target: 'file:lib/helpers.bash', kind: 'imports', provenance: 'tree-sitter',
    })
  })

  it('never resolves a bare or absolute Bash source specifier to an indexed file', () => {
    const files = [
      {
        ...file('scripts/main.sh', [], [], [
          { localName: '', importedName: '*', specifier: 'lib.sh' },
          { localName: '', importedName: '*', specifier: '/tmp/abs.sh' },
          { localName: '', importedName: '*', specifier: './missing' },
        ]),
        language: 'bash',
      },
      { ...file('scripts/lib.sh', [def({ key: '1:0', name: 'helper' })]), language: 'bash' },
      { ...file('tmp/abs.sh', [def({ key: '1:0', name: 'absolute' })]), language: 'bash' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.filter(edge => edge.kind === 'imports')).toEqual([])
  })
})

describe('Vue SFC script import resolution', () => {
  it('resolves explicit .vue imports and script modules, preferring a sibling .vue component before .ts', () => {
    const files = [
      {
        ...file('src/App.vue', [], [], [
          { localName: 'Counter', importedName: 'default', specifier: './Counter.vue' },
          { localName: 'format', importedName: 'format', specifier: './format' },
          { localName: 'Widget', importedName: 'default', specifier: './Widget' },
          { localName: 'shared', importedName: 'shared', specifier: './shared' },
          { localName: 'missing', importedName: 'missing', specifier: './missing' },
        ]),
        language: 'vue',
      },
      { ...file('src/Counter.vue', [def({ key: '1:0', name: 'Counter' })]), language: 'vue' },
      { ...file('src/Widget.vue', [def({ key: '1:0', name: 'Widget' })]), language: 'vue' },
      { ...file('src/format.ts', [def({ key: '1:0', name: 'format' })]), language: 'typescript' },
      { ...file('src/shared.vue', [def({ key: '1:0', name: 'shared' })]), language: 'vue' },
      { ...file('src/shared.ts', [def({ key: '1:0', name: 'shared' })]), language: 'typescript' },
    ]
    const graph = resolveWorkspace(files, NOW)
    const imports = graph.edges.filter(edge => edge.kind === 'imports').map(edge => `${edge.source} -> ${edge.target}`)
    expect(imports).toEqual([
      'file:src/App.vue -> file:src/Counter.vue',
      'file:src/App.vue -> file:src/format.ts',
      'file:src/App.vue -> file:src/Widget.vue',
      'file:src/App.vue -> file:src/shared.vue',
    ])
  })
})

describe('ReScript module import resolution', () => {
  it('resolves open/include module paths by unique source name, preferring .res and falling back to .resi', () => {
    const files: ExtractedFile[] = [
      {
        ...file('src/App.res', [], [], [
          { localName: '', importedName: '*', specifier: 'Helper' },
          { localName: '', importedName: '*', specifier: 'Types' },
          { localName: '', importedName: '*', specifier: 'Unique.Nested' },
          { localName: '', importedName: '*', specifier: 'Dup' },
          { localName: '', importedName: '*', specifier: 'Missing' },
        ]),
        language: 'rescript',
      },
      { ...file('src/Helper.res', [def({ key: '1:0', name: 'greet' })]), language: 'rescript' },
      { ...file('src/Helper.resi', []), language: 'rescript' },
      { ...file('src/Types.resi', []), language: 'rescript' },
      { ...file('src/a/Dup.res', []), language: 'rescript' },
      { ...file('src/b/Dup.resi', []), language: 'rescript' },
      { ...file('src/Unique.res', []), language: 'rescript' },
      { ...file('src/Note.txt', []), language: 'text' },
    ]
    const graph = resolveWorkspace(files, NOW)
    const imports = graph.edges.filter(edge => edge.kind === 'imports').map(edge => `${edge.source} -> ${edge.target}`)
    expect(imports).toEqual([
      'file:src/App.res -> file:src/Helper.res',
      'file:src/App.res -> file:src/Types.resi',
      'file:src/App.res -> file:src/Unique.res',
    ])
  })

  it('keeps repeated ReScript module opens deduplicated and resolves later imports of the same modules', () => {
    const appImports: RawImport[] = [
      { localName: '', importedName: '*', specifier: 'Helper' },
      { localName: '', importedName: '*', specifier: 'Helper.Nested' },
      { localName: '', importedName: '*', specifier: 'Helper' },
      { localName: '', importedName: '*', specifier: 'Types' },
      { localName: '', importedName: '*', specifier: 'Dup' },
      { localName: '', importedName: '*', specifier: 'Types' },
    ]
    const files: ExtractedFile[] = [
      { ...file('src/App.res', [], [], appImports), language: 'rescript' },
      { ...file('src/Other.res', [], [], [
        { localName: '', importedName: '*', specifier: 'Types' },
        { localName: '', importedName: '*', specifier: 'Helper' },
      ]), language: 'rescript' },
      { ...file('src/Helper.res', [def({ key: '1:0', name: 'greet' })]), language: 'rescript' },
      { ...file('src/Helper.resi', []), language: 'rescript' },
      { ...file('src/Types.resi', []), language: 'rescript' },
      { ...file('src/a/Dup.res', []), language: 'rescript' },
      { ...file('src/b/Dup.resi', []), language: 'rescript' },
    ]
    const graph = resolveWorkspace(files, NOW)
    const imports = graph.edges.filter(edge => edge.kind === 'imports').map(edge => `${edge.source} -> ${edge.target}`)
    expect(imports).toEqual([
      'file:src/App.res -> file:src/Helper.res',
      'file:src/App.res -> file:src/Types.resi',
      'file:src/Other.res -> file:src/Types.resi',
      'file:src/Other.res -> file:src/Helper.res',
    ])
  })
  it('does not bind bare callees through a wildcard open, so an ambiguous shared name stays unresolved', () => {
    const files: ExtractedFile[] = [
      {
        ...file('src/App.res', [def({ key: '1:0', name: 'run' })], [
          { callerKey: '1:0', calleeName: 'shared', line: 2, column: 2, isMemberCall: false },
        ], [
          { localName: '', importedName: '*', specifier: 'Helper' },
        ]),
        language: 'rescript',
      },
      { ...file('src/Helper.res', [def({ key: '1:0', name: 'shared' })]), language: 'rescript' },
      { ...file('src/Other.res', [def({ key: '1:0', name: 'shared' })]), language: 'rescript' },
    ]
    const graph = resolveWorkspace(files, NOW)
    expect(graph.edges.some(edge => edge.kind === 'imports' && edge.source === 'file:src/App.res' && edge.target === 'file:src/Helper.res')).toBe(true)
    expect(graph.edges.filter(edge => edge.kind === 'calls' && edge.source === 'file:src/App.res')).toEqual([])
    expect(graph.unresolved).toContainEqual(expect.objectContaining({
      filePath: 'src/App.res', calleeName: 'shared', likelyExternal: false,
    }))
  })
})
