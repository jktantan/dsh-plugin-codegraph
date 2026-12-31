import { describe, expect, it } from 'vitest'
import { createParser } from '../src/grammar.ts'
import { languageFor } from '../src/languages.ts'
import type { DefinitionRule, LanguageSpec } from '../src/languages.ts'
import { extractFile } from '../src/extract.ts'

/** Rule lookup is indexed by node type but must keep original within-type priority and shape predicates. */
describe('R29 extraction definition-rule index', () => {
  it('keeps ordered same-nodeType predicates and generic scope extraction identical to the language table', async () => {
    const base = languageFor('.ts')
    if (base === undefined) throw new Error('no TypeScript spec')
    const parser = await createParser(base)
    const source = [
      'export function identity<T extends Box>(value: T): T {',
      '  function nested() { return helper(value) }',
      '  const arrow = (input: T) => helper(input)',
      '  const variable = value',
      '  return arrow(variable ?? nested())',
      '}',
      'const topLevel = 1',
      'const { destructured } = data',
      'class Box {',
      '  method<U>(arg: U): U { return new Box() as unknown as U }',
      '}',
    ].join('\n')
    try {
      const tree = parser.parse(source)
      if (tree === null) throw new Error('parse failed')
      try {
        const customRules: DefinitionRule[] = [
          { nodeType: 'variable_declarator', kind: 'wrong-value', nameField: 'name', value: { field: 'value', types: ['string'] } },
          { nodeType: 'function_declaration', kind: 'wrong-parent', nameField: 'name', parentType: 'class_body' },
          { nodeType: 'function_declaration', kind: 'wrong-name', nameField: 'name', nameNodeTypes: ['string'] },
          { nodeType: 'variable_declarator', kind: 'function', nameField: 'name', value: { field: 'value', types: ['arrow_function', 'function_expression', 'generator_function'] } },
          { nodeType: 'function_declaration', kind: 'function', nameField: 'name' },
          { nodeType: 'variable_declarator', kind: 'variable', nameField: 'name', nameNodeTypes: ['identifier'], scopeRestricted: true },
          ...base.definitions.filter(rule => rule.nodeType !== 'variable_declarator' && rule.nodeType !== 'function_declaration'),
        ]
        const custom: LanguageSpec = { ...base, definitions: customRules }
        const expected = extractFile(tree, base)
        const actual = extractFile(tree, custom)
        expect(actual).toStrictEqual(expected)
        expect(actual.definitions.map(definition => [definition.name, definition.kind])).toEqual([
          ['identity', 'function'], ['nested', 'function'], ['arrow', 'function'], ['topLevel', 'variable'], ['Box', 'class'], ['method', 'method'],
        ])
        expect(actual.definitions.find(definition => definition.name === 'identity')?.typeParameters).toEqual(['T extends Box'])
        expect(actual.definitions.find(definition => definition.name === 'method')?.typeParameters).toEqual(['U'])
        expect(actual.calls.filter(call => call.calleeName === 'helper')).toHaveLength(2)
      } finally {
        tree.delete()
      }
    } finally {
      parser.delete()
    }
  })
})
