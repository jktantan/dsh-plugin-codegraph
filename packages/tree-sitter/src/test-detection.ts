/**
 * Test-code classification shared by index-time node marking and the resolver. The heuristic is
 * deliberately path- and name-based: a graph without runtime test metadata can still tell a test
 * caller from production code, and a declaration in a test file is always test code.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/test-detection
 */

/** Directory segments whose files are test code. */
const TEST_DIRECTORY = /(^|\/)(__tests__|tests?|specs?|e2e|__mocks__)\//i

/** Filename conventions: foo.test.ts, foo.spec.js, test_x.py, x_test.go, FooTest.java, … */
const TEST_BASENAME = [
  /(?:^|[._-])(?:test|tests|spec|specs)\.[^.]+$/i,
  /^test_[^/]+$/i,
  /_test\.[^.]+$/i,
  /_spec\.[^.]+$/i,
  /(?:Test|Tests|IT|Spec)\.(?:java|kt|kts|scala|cs|swift|php)$/,
]

/** Test-runner annotations/decorators recognised when extraction records decorator names. */
const TEST_DECORATOR = /^(?:test|tests|testcase|testfactory|testmethod|testtemplate|parameterizedtest|repeatedtest|pytest\.fixture|fixture)$/

/** Names that conventionally declare a test entry point (Python test_*, Go TestX, JS testX). */
const TEST_FUNCTION_NAME = /^(?:test(?:_|$)|test[A-Z0-9]|Test[A-Z0-9_]|Test$)/

/**
 * Whether a project-relative path follows a test-file convention.
 * @param path - project-relative path with forward slashes.
 * @returns true when the path is test code.
 */
export function isTestPath(path: string): boolean {
  if (TEST_DIRECTORY.test(path)) return true
  const base = path.slice(path.lastIndexOf('/') + 1)
  return TEST_BASENAME.some(pattern => pattern.test(base))
}

/**
 * Whether a declaration is a test entry point by name, or carries a test decorator.
 * @param name - declared name.
 * @param decorators - decorator names as extracted (without the leading @).
 * @returns true when the declaration itself is test code.
 */
export function isTestDefinition(name: string, decorators: readonly string[] = []): boolean {
  if (TEST_FUNCTION_NAME.test(name)) return true
  return decorators.some((decorator) => {
    const last = decorator.slice(decorator.lastIndexOf('.') + 1).toLowerCase()
    return TEST_DECORATOR.test(last) || TEST_DECORATOR.test(decorator.toLowerCase())
  })
}
