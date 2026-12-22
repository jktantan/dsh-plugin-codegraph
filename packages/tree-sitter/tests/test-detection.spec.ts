import { describe, expect, it } from 'vitest'
import { isTestDefinition, isTestPath } from '../src/test-detection.ts'

describe('test detection', () => {
  it('recognizes test-named definitions and test paths', () => {
    expect(isTestDefinition('testAdds')).toBe(true)
    expect(isTestDefinition('addsNumbers')).toBe(false)
    expect(isTestPath('src/__tests__/helper.ts')).toBe(true)
    expect(isTestPath('src/helper.ts')).toBe(false)
  })

  it('recognizes test decorators and ignores unrelated decorators', () => {
    expect(isTestDefinition('addsNumbers', ['app.route'])).toBe(false)
    expect(isTestDefinition('addsNumbers', ['pytest.mark.parametrize'])).toBe(false)
    expect(isTestDefinition('addsNumbers', ['app.route', 'fixture'])).toBe(true)
    expect(isTestDefinition('addsNumbers', ['app.route', 'pytest.mark.TestCase'])).toBe(true)
  })
})
