import { describe, expect, it } from 'vitest'
import { languageFor } from '../src/languages.ts'
import type { FileExtraction } from '../src/extract.ts'
import { extractVueFile, extractVueTemplate, scanVueScriptBlocks } from '../src/vue.ts'

const vue = languageFor('.vue')
if (vue?.scriptLanguages === undefined) throw new Error('vue script language map missing')
const SCRIPT_LANGUAGES = vue.scriptLanguages

const EMPTY = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }

const STANDARD_SOURCE = [
  '<template>',
  '  <button @click="inc">{{ count }}</button>',
  '</template>',
  '<script>',
  "import { ref } from 'vue'",
  'const count = ref(0)',
  'function inc() {',
  '  count.value += 1',
  '}',
  'inc()',
  '</script>',
  '<script setup lang="ts">',
  "const label: string = 'count'",
  'function format(value: string): string {',
  '  return value.trim()',
  '}',
  'const output = format(label)',
  '</script>',
  '<style scoped>',
  'button { color: red; }',
  '</style>',
  '',
].join('\n')

describe('Vue SFC extraction', () => {
  it('scans ordinary script and script setup blocks with original-file start positions', () => {
    const scan = scanVueScriptBlocks(STANDARD_SOURCE)
    expect(scan.malformed).toBe(false)
    expect(scan.blocks).toEqual([
      {
        lang: '',
        content: ['', "import { ref } from 'vue'", 'const count = ref(0)', 'function inc() {', '  count.value += 1', '}', 'inc()', ''].join('\n'),
        startLine: 4,
        startColumn: 8,
      },
      {
        lang: 'ts',
        content: ['', "const label: string = 'count'", 'function format(value: string): string {', '  return value.trim()', '}', 'const output = format(label)', ''].join('\n'),
        startLine: 12,
        startColumn: 24,
      },
    ])
  })

  it('normalizes quoted, unquoted, and mixed-case lang attributes without reading data-lang', () => {
    const source = [
      "<script lang='ts'>x</script>",
      '<script lang=TSX>x</script>',
      '<script LANG = " TypeScript " data-note=\'a>b\'>x</script>',
      '<script setup lang="JavaScript">x</script>',
      '<script>x</script>',
      '<script lang="coffee">x</script>',
      '<script lang="jsx" data-x="a>b">x</script>',
      '<Script lang="Ts">x</Script>',
      '<script data-lang="ts">x</script>',
      '<script lang="">x</script>',
    ].join('\n')
    const scan = scanVueScriptBlocks(source)
    expect(scan.malformed).toBe(false)
    expect(scan.blocks.map(block => block.lang)).toEqual(['ts', 'tsx', 'typescript', 'javascript', '', 'coffee', 'jsx', 'ts', '', ''])
    expect(scan.blocks).toHaveLength(10)
  })

  it('skips template, nested template, comments, attribute strings, and style without producing scripts', () => {
    const source = [
      '<!-- <script>hidden()</script> -->',
      '<template>',
      '  <div title="<script>">',
      '    <template v-if="ok"><span /></template>',
      '    <!-- <script>hiddenInComment()</script> -->',
      '  </div>',
      '</template>',
      '<style>.x::after { content: "<script>"; }</style>',
      '<script>const visible = 1</script>',
    ].join('\n')
    const scan = scanVueScriptBlocks(source)
    expect(scan.malformed).toBe(false)
    expect(scan.blocks).toEqual([{ lang: '', content: 'const visible = 1', startLine: 9, startColumn: 8 }])
    expect(scan.blocks[0]?.startColumn).toBe(source.split('\n')[8]?.indexOf('const visible'))

    const nested = scanVueScriptBlocks('<template><template v-if="x">a</template><!-- <template> --></template><script>const b=2</script>')
    expect(nested).toMatchObject({ malformed: false, blocks: [{ content: 'const b=2' }] })

    for (const source of ['<div></div><scripts>hi</scripts>', '<template></template>', '<style>.x{}</style>', '</script>']) {
      expect(scanVueScriptBlocks(source)).toEqual({ blocks: [], malformed: false })
    }
  })

  it('reports unclosed comments, tags, script/style/template blocks as malformed', () => {
    const malformedSources = [
      '<script lang="ts">const x = 1',
      '<script lang="ts"',
      '<script lang="ts" data-note="oops>',
      '<script>const x = 1</script ',
      '<script>const x = 1</script',
      '<script',
      '<script/>',
      '<style>.x {}',
      '<style></style',
      '<style',
      '<!-- unclosed',
      '<template><div />',
      '<template><template v-if="x"></template>',
      '<template><template v-if="x></template>',
      '<template></template ',
      '<template><!-- unclosed',
    ]
    for (const source of malformedSources) {
      expect(scanVueScriptBlocks(source), source).toEqual({ blocks: [], malformed: true })
    }
    const partial = scanVueScriptBlocks('<script>const before = 1</script><script>const unclosed = 1')
    expect(partial.malformed).toBe(true)
    expect(partial.blocks.map(block => block.content)).toEqual(['const before = 1'])
    const templateAfter = scanVueScriptBlocks('<script>const before = 1</script><template><template v-if="x>')
    expect(templateAfter.malformed).toBe(true)
    expect(templateAfter.blocks.map(block => block.content)).toEqual(['const before = 1'])
  })

  it('returns an empty extraction for empty, template-only, and unsupported-lang SFCs', async () => {
    expect(await extractVueFile('', SCRIPT_LANGUAGES)).toEqual({ extraction: EMPTY, parseError: false })
    expect(await extractVueFile('<template><div /></template><style>.x{}</style>', SCRIPT_LANGUAGES))
      .toEqual({ extraction: EMPTY, parseError: false })
    expect(await extractVueFile('<script lang="coffee">const hidden = 1</script>', SCRIPT_LANGUAGES))
      .toEqual({ extraction: EMPTY, parseError: false })
    expect(await extractVueFile('<script lang="foo">const hidden = 1</script>', { foo: 'ghost-language' }))
      .toEqual({ extraction: EMPTY, parseError: false })
  })

  it('reports parse errors for malformed markup and invalid script syntax without throwing', async () => {
    const partial = await extractVueFile('<script>const before = 1</script><template><div>', SCRIPT_LANGUAGES)
    expect(partial.parseError).toBe(true)
    expect(partial.extraction.definitions.map(definition => definition.name)).toEqual(['before'])
    const invalid = await extractVueFile('<script lang="ts">function broken( {</script>', SCRIPT_LANGUAGES)
    expect(invalid.parseError).toBe(true)
  })

  it('maps definitions and calls from both script blocks back to original lines and columns', async () => {
    const { extraction, parseError } = await extractVueFile(STANDARD_SOURCE, SCRIPT_LANGUAGES)
    expect(parseError).toBe(false)
    expect(extraction.definitions.map(definition => [
      definition.kind, definition.name, definition.key, definition.startLine, definition.startColumn, definition.endLine, definition.endColumn,
    ])).toEqual([
      ['variable', 'count', '0:2:6', 6, 6, 6, 20],
      ['function', 'inc', '0:3:0', 7, 0, 9, 1],
      ['variable', 'label', '1:1:6', 13, 6, 13, 29],
      ['function', 'format', '1:2:0', 14, 0, 16, 1],
      ['variable', 'output', '1:5:6', 17, 6, 17, 28],
    ])
    expect(extraction.definitions[1]).toMatchObject({ signature: 'function inc()', container: [], parentKey: null })
    expect(extraction.calls).toEqual([
      { callerKey: '0:2:6', calleeName: 'ref', line: 6, column: 14, isMemberCall: false, argumentCount: 1 },
      { callerKey: null, calleeName: 'inc', line: 10, column: 0, isMemberCall: false, argumentCount: 0 },
      { callerKey: '1:2:0', calleeName: 'trim', line: 15, column: 9, isMemberCall: true, receiverName: 'value', argumentCount: 0 },
      { callerKey: '1:5:6', calleeName: 'format', line: 17, column: 15, isMemberCall: false, argumentCount: 1 },
      { callerKey: null, calleeName: 'inc', line: 2, column: 18, isMemberCall: false },
    ])
    expect(extraction.imports).toEqual([{ localName: 'ref', importedName: 'ref', specifier: 'vue' }])
    expect([extraction.heritage, extraction.instantiations, extraction.typeReferences]).toEqual([[], [], []])
  })

  it('adds the script content column to definitions and calls on the first line of an inline SFC', async () => {
    const source = '<template><div /></template><script>const answer = compute(41)</script>'
    expect(scanVueScriptBlocks(source).blocks).toEqual([
      { lang: '', content: 'const answer = compute(41)', startLine: 1, startColumn: 36 },
    ])
    const { extraction, parseError } = await extractVueFile(source, SCRIPT_LANGUAGES)
    expect(parseError).toBe(false)
    expect(extraction.definitions).toContainEqual(expect.objectContaining({
      kind: 'variable', name: 'answer', key: '0:0:6', startLine: 1, endLine: 1, startColumn: 42, endColumn: 62,
    }))
    expect(extraction.calls).toEqual([
      { callerKey: '0:0:6', calleeName: 'compute', line: 1, column: 51, isMemberCall: false, argumentCount: 1 },
    ])
  })

  it('remaps TypeScript heritage, instantiations, type references, imports, and nested definition keys', async () => {
    const source = [
      '<script setup lang="ts">',
      "import type { Item } from './item'",
      "import { make } from './factory'",
      'interface Named { name: string }',
      'class Base {}',
      'class Card extends Base implements Named {',
      "  name = 'card'",
      '  read(input: Item): Item {',
      '    return input',
      '  }',
      '}',
      'const item = make() as Item',
      'function build(input: Item): Card {',
      '  const card = new Card()',
      '  return card',
      '}',
      'const top = new Card()',
      '</script>',
      '',
    ].join('\n')
    const { extraction, parseError } = await extractVueFile(source, SCRIPT_LANGUAGES)
    expect(parseError).toBe(false)
    expect(extraction.definitions.map(definition => [
      definition.kind, definition.name, definition.key, definition.startLine, definition.startColumn, definition.endLine, definition.endColumn,
    ])).toEqual([
      ['interface', 'Named', '0:3:0', 4, 0, 4, 32],
      ['class', 'Base', '0:4:0', 5, 0, 5, 13],
      ['class', 'Card', '0:5:0', 6, 0, 11, 1],
      ['field', 'name', '0:6:2', 7, 2, 7, 15],
      ['method', 'read', '0:7:2', 8, 2, 10, 3],
      ['variable', 'item', '0:11:6', 12, 6, 12, 27],
      ['function', 'build', '0:12:0', 13, 0, 16, 1],
      ['variable', 'top', '0:16:6', 17, 6, 17, 22],
    ])
    expect(extraction.definitions[4]).toMatchObject({ container: ['Card'], parentKey: '0:5:0' })
    expect(extraction.calls).toEqual([
      { callerKey: '0:11:6', calleeName: 'make', line: 12, column: 13, isMemberCall: false, argumentCount: 0 },
    ])
    expect(extraction.imports).toEqual([
      { localName: 'Item', importedName: 'Item', specifier: './item' },
      { localName: 'make', importedName: 'make', specifier: './factory' },
    ])
    expect(extraction.heritage).toEqual([
      { sourceKey: '0:5:0', targetName: 'Base', relation: 'extends' },
      { sourceKey: '0:5:0', targetName: 'Named', relation: 'implements' },
    ])
    expect(extraction.instantiations).toEqual([
      { sourceKey: '0:12:0', calleeName: 'Card', line: 14, column: 15 },
      { sourceKey: '0:16:6', calleeName: 'Card', line: 17, column: 12 },
    ])
    expect(extraction.typeReferences).toEqual([
      { sourceKey: '0:7:2', targetName: 'Item', line: 8, column: 14, relation: 'references' },
      { sourceKey: '0:7:2', targetName: 'Item', line: 8, column: 21, relation: 'references' },
      { sourceKey: '0:11:6', targetName: 'Item', line: 12, column: 23, relation: 'references' },
      { sourceKey: '0:12:0', targetName: 'Item', line: 13, column: 22, relation: 'references' },
      { sourceKey: '0:12:0', targetName: 'Card', line: 13, column: 29, relation: 'references' },
    ])
  })

  it('routes every supported script lang to a grammar that accepts its syntax', async () => {
    const cases: ReadonlyArray<{ lang: string; source: string; kind: string; name: string }> = [
      { lang: '', source: 'const plain = 1', kind: 'variable', name: 'plain' },
      { lang: 'javascript', source: 'const plain = 1', kind: 'variable', name: 'plain' },
      { lang: 'js', source: 'const plain = 1', kind: 'variable', name: 'plain' },
      { lang: 'typescript', source: 'interface Shape { x: number }', kind: 'interface', name: 'Shape' },
      { lang: 'ts', source: 'type Pair = [number, number]', kind: 'type_alias', name: 'Pair' },
      { lang: 'jsx', source: 'const view = <div />', kind: 'variable', name: 'view' },
      { lang: 'tsx', source: 'const view: unknown = <div />', kind: 'variable', name: 'view' },
    ]
    for (const { lang, source, kind, name } of cases) {
      const attr = lang === '' ? '' : ` lang="${lang}"`
      const { extraction, parseError } = await extractVueFile(`<script${attr}>${source}</script>`, SCRIPT_LANGUAGES)
      expect(parseError, lang).toBe(false)
      expect(extraction.definitions[0], lang).toMatchObject({ kind, name })
    }
  })

  it('extracts template component references and handler/expression calls in original coordinates', () => {
    const source = [
      '<template>',
      '  <div @click="handleClick" :title="format(title)" v-if="ready" v-else-if="other" v-show="visible" v-for="item in items" v-model="model" data-x="ignored">',
      "    <MyComp @input=\"onInput($event)\" v-on:change=\"obj.handle\" @click='single()' />",
      '    <my-widget :value="compute(value)" v-bind:title="title" />',
      '    <my--comp :data="if (ok) go()" />',
      '    <!-- <Ignored @click="nope" /> -->',
      '    {{ format(count) }} {{ obj.method(1) }}',
      '  </div>',
      '</template>',
    ].join('\n')
    const extraction: FileExtraction = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }
    extractVueTemplate(source, extraction)
    expect(extraction.typeReferences.map(ref => ref.targetName)).toEqual(['MyComp', 'MyWidget', 'MyComp'])
    expect(extraction.typeReferences.every(ref => ref.template === true && ref.relation === 'references')).toBe(true)
    expect(extraction.calls.map(call => [call.calleeName, call.isMemberCall, call.receiverName])).toEqual([
      ['handleClick', false, undefined],
      ['format', false, undefined],
      ['onInput', false, undefined],
      ['handle', true, 'obj'],
      ['single', false, undefined],
      ['compute', false, undefined],
      ['go', false, undefined],
      ['format', false, undefined],
      ['method', true, 'obj'],
    ])
    expect(extraction.calls[0]).toMatchObject({ callerKey: null, line: 2, column: 15 })
  })

  it('ignores malformed template markup and covers template range edge shapes', () => {
    const extraction = { definitions: [], calls: [], imports: [], heritage: [], instantiations: [], typeReferences: [] }
    for (const source of [
      '<!-- c --><template>plain</template>',
      '</template><template><!-- inner --><div /></template>',
      '<template>< 5</template>',
      '<template><div</template>',
      '<template><div /></template>',
      '<template',
      '<!-- unclosed',
      '<script>const x = 1',
      '<template><div>',
      '<style>.x {}</style><template><span>ok</span></template>',
    ]) extractVueTemplate(source, extraction as never)
    expect(extraction.calls).toEqual([])
  })

  it('does not throw for new Foo()() in any supported script language', async () => {
    for (const lang of Object.keys(SCRIPT_LANGUAGES)) {
      const attr = lang === '' ? '' : ` lang="${lang}"`
      const { extraction, parseError } = await extractVueFile(`<script${attr}>\nnew Foo()()\n</script>`, SCRIPT_LANGUAGES)
      expect(parseError, lang).toBe(false)
      expect(extraction.calls, lang).toEqual([])
      expect(extraction.instantiations.map(instantiation => instantiation.calleeName), lang).toEqual(['Foo'])
    }
  })
})
