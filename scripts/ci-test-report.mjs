#!/usr/bin/env node
/**
 * Build a compact, sanitized CI test report from Vitest's machine-readable outputs.
 *
 * Inputs (defaults match the CI Test step):
 *   - test-results/vitest-report.json       Vitest json reporter
 *   - coverage/coverage-summary.json        v8 json-summary coverage reporter
 *
 * Outputs, uploaded as the test-timing-report artifact:
 *   - test-results/test-timing.md           human summary: package timings, slow tests, coverage
 *   - test-results/test-timing.json         all file/test timings and package coverage totals
 *
 * Only relative repository paths, statuses, timings and aggregate coverage counts are copied.
 * Failure messages, stack traces, coverage maps, source text and environment values are never
 * included. Coverage thresholds remain enforced by Vitest itself; this report is informational.
 *
 * Missing or malformed inputs produce an explicit unavailable section and a warning rather than
 * failing this reporting step, so an upload can still run after a failed test command. The script
 * never changes test outcomes. Exit code is non-zero only when writing its outputs fails or an
 * argument is invalid.
 *
 * Usage:
 *   node scripts/ci-test-report.mjs [--report FILE] [--coverage FILE] [--out-dir DIR]
 *                                   [--slow-threshold MS] [--top N] [--test-outcome OUTCOME]
 *
 * TEST_STEP_OUTCOME (the workflow step's success/failure/cancelled/skipped outcome) is copied
 * when provided; --test-outcome overrides it. This distinguishes a coverage-threshold failure
 * (Vitest JSON still reports assertions as passed) from a passing gate.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const USAGE = 'Usage: node scripts/ci-test-report.mjs [--report FILE] [--coverage FILE] [--out-dir DIR] [--slow-threshold MS] [--top N] [--test-outcome success|failure|cancelled|skipped]\n'
const METRICS = ['statements', 'branches', 'functions', 'lines']

function parseArgs(argv) {
  const options = {
    report: 'test-results/vitest-report.json',
    coverage: 'coverage/coverage-summary.json',
    outDir: 'test-results',
    slowThreshold: 500,
    top: 20,
    testOutcome: process.env.TEST_STEP_OUTCOME,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (raw === '--help' || raw === '-h') {
      process.stdout.write(USAGE)
      process.exit(0)
    }
    let flag = raw
    let inline
    const equals = raw.indexOf('=')
    if (equals > 0) {
      flag = raw.slice(0, equals)
      inline = raw.slice(equals + 1)
    }
    const take = () => {
      if (inline !== undefined) return inline
      index += 1
      if (index >= argv.length) throw new Error('Missing value for ' + flag)
      return argv[index]
    }
    if (flag === '--report') options.report = take()
    else if (flag === '--coverage') options.coverage = take()
    else if (flag === '--out-dir') options.outDir = take()
    else if (flag === '--slow-threshold') options.slowThreshold = Number(take())
    else if (flag === '--top') options.top = Number(take())
    else if (flag === '--test-outcome') options.testOutcome = take()
    else throw new Error('Unknown argument: ' + flag)
  }
  if (!Number.isFinite(options.slowThreshold) || options.slowThreshold < 0) {
    throw new Error('--slow-threshold must be a non-negative number')
  }
  if (!Number.isInteger(options.top) || options.top < 1) throw new Error('--top must be a positive integer')
  return options
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function round(value, digits = 2) {
  if (!isNumber(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function numberOrNull(value) {
  return isNumber(value) ? value : null
}

function normalizeOutcome(outcome) {
  return ['success', 'failure', 'cancelled', 'skipped'].includes(outcome) ? outcome : 'not-provided'
}

function normalizeStatus(status) {
  if (status === 'passed' || status === 'failed') return status
  if (status === 'pending' || status === 'skipped' || status === 'todo' || status === 'disabled') return 'skipped'
  return typeof status === 'string' && status.length > 0 ? status : 'unknown'
}

/** Strip runner-specific absolute prefixes; reports only carry repository-relative paths. */
function repositoryPath(raw) {
  const text = String(raw ?? '')
  const normalized = text.replaceAll('\\', '/')
  const marker = '/packages/'
  const markerAt = normalized.lastIndexOf(marker)
  if (markerAt >= 0) return normalized.slice(markerAt + 1)
  const local = relative(process.cwd(), resolve(text)).replaceAll('\\', '/')
  if (local.length > 0 && !local.startsWith('..')) return local
  const parts = normalized.split('/').filter(Boolean)
  return parts.slice(-2).join('/') || 'unknown'
}

function displayPath(path) {
  const local = relative(process.cwd(), resolve(path)).replaceAll('\\', '/')
  return local.length > 0 && !local.startsWith('..') ? local : path.replaceAll('\\', '/')
}

async function readJson(path, label, warnings) {
  try {
    const text = await readFile(path, 'utf8')
    try {
      return JSON.parse(text)
    } catch {
      warnings.push(label + ' is not valid JSON (' + displayPath(path) + ')')
      return undefined
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'read error'
    warnings.push(label + ' unavailable: ' + code + ' (' + displayPath(path) + ')')
    return undefined
  }
}

function emptyTests() {
  return { passed: 0, failed: 0, skipped: 0, other: 0 }
}

function addStatus(counts, status) {
  if (status === 'passed' || status === 'failed' || status === 'skipped') counts[status] += 1
  else counts.other += 1
}

function buildTiming(raw, slowThreshold) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.testResults)) {
    throw new Error('Vitest timing report has no testResults array')
  }
  const packages = new Map()
  const files = []
  const tests = []
  for (const result of raw.testResults) {
    if (!result || typeof result !== 'object') continue
    const path = repositoryPath(result.name)
    const packageMatch = /^packages\/([^/]+)\//.exec(path)
    const packageName = packageMatch ? packageMatch[1] : 'other'
    let pkg = packages.get(packageName)
    if (!pkg) {
      pkg = {
        name: packageName,
        files: 0,
        passedFiles: 0,
        failedFiles: 0,
        skippedFiles: 0,
        otherFiles: 0,
        tests: emptyTests(),
        slowTests: 0,
        fileDurationMs: 0,
        testDurationMs: 0,
      }
      packages.set(packageName, pkg)
    }
    const counts = emptyTests()
    const assertions = Array.isArray(result.assertionResults) ? result.assertionResults : []
    let testDurationMs = 0
    let slowTests = 0
    for (const assertion of assertions) {
      if (!assertion || typeof assertion !== 'object') continue
      const status = normalizeStatus(assertion.status)
      addStatus(counts, status)
      const durationMs = isNumber(assertion.duration) ? round(assertion.duration) : null
      if (isNumber(assertion.duration) && assertion.duration >= 0) testDurationMs += assertion.duration
      const slow = durationMs !== null && durationMs >= slowThreshold
      if (slow) slowTests += 1
      tests.push({
        package: packageName,
        file: path,
        name: String(assertion.fullName ?? assertion.title ?? '(unnamed)'),
        status,
        durationMs,
        slow,
      })
    }
    const fileStatus = normalizeStatus(result.status)
    const fileDurationMs = isNumber(result.startTime) && isNumber(result.endTime)
      ? round(Math.max(0, result.endTime - result.startTime))
      : null
    files.push({
      package: packageName,
      path,
      status: fileStatus,
      fileDurationMs,
      testDurationMs: round(testDurationMs),
      slowTests,
      tests: counts,
    })
    pkg.files += 1
    if (fileStatus === 'passed') pkg.passedFiles += 1
    else if (fileStatus === 'failed') pkg.failedFiles += 1
    else if (fileStatus === 'skipped') pkg.skippedFiles += 1
    else pkg.otherFiles += 1
    for (const key of Object.keys(counts)) pkg.tests[key] += counts[key]
    pkg.slowTests += slowTests
    if (fileDurationMs !== null) pkg.fileDurationMs += fileDurationMs
    pkg.testDurationMs += testDurationMs
  }
  const packageSummaries = [...packages.values()]
    .map(pkg => ({ ...pkg, fileDurationMs: round(pkg.fileDurationMs), testDurationMs: round(pkg.testDurationMs) }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const totals = {
    files: 0, passedFiles: 0, failedFiles: 0, skippedFiles: 0, otherFiles: 0,
    tests: emptyTests(), slowTests: 0, fileDurationMs: 0, testDurationMs: 0,
  }
  for (const pkg of packageSummaries) {
    totals.files += pkg.files
    totals.passedFiles += pkg.passedFiles
    totals.failedFiles += pkg.failedFiles
    totals.skippedFiles += pkg.skippedFiles
    totals.otherFiles += pkg.otherFiles
    for (const key of Object.keys(totals.tests)) totals.tests[key] += pkg.tests[key]
    totals.slowTests += pkg.slowTests
    totals.fileDurationMs += pkg.fileDurationMs
    totals.testDurationMs += pkg.testDurationMs
  }
  totals.fileDurationMs = round(totals.fileDurationMs)
  totals.testDurationMs = round(totals.testDurationMs)
  return {
    success: raw.success === true,
    reportedTotals: {
      totalSuites: numberOrNull(raw.numTotalTestSuites),
      passedSuites: numberOrNull(raw.numPassedTestSuites),
      failedSuites: numberOrNull(raw.numFailedTestSuites),
      pendingSuites: numberOrNull(raw.numPendingTestSuites),
      totalTests: numberOrNull(raw.numTotalTests),
      passedTests: numberOrNull(raw.numPassedTests),
      failedTests: numberOrNull(raw.numFailedTests),
      pendingTests: numberOrNull(raw.numPendingTests),
      todoTests: numberOrNull(raw.numTodoTests),
    },
    slowThresholdMs: slowThreshold,
    totals,
    packages: packageSummaries,
    files,
    tests,
  }
}

function summarizeCoverage(bucket) {
  const out = {}
  for (const metric of METRICS) {
    const value = bucket && typeof bucket === 'object' ? bucket[metric] : undefined
    const total = isNumber(value?.total) ? value.total : 0
    const covered = isNumber(value?.covered) ? value.covered : 0
    out[metric] = {
      covered,
      total,
      pct: total === 0 ? 100 : round((covered / total) * 100),
    }
  }
  return out
}

function buildCoverage(raw) {
  if (!raw || typeof raw !== 'object' || !raw.total) {
    throw new Error('coverage summary has no total entry')
  }
  const packages = new Map()
  for (const [entryKey, entry] of Object.entries(raw)) {
    if (entryKey === 'total' || !entry || typeof entry !== 'object') continue
    const normalized = entryKey.replaceAll('\\', '/')
    const match = /\/packages\/([^/]+)\//.exec(normalized)
    if (!match) continue
    const name = match[1]
    let bucket = packages.get(name)
    if (!bucket) {
      bucket = {}
      for (const metric of METRICS) bucket[metric] = { covered: 0, total: 0 }
      packages.set(name, bucket)
    }
    for (const metric of METRICS) {
      const value = entry[metric]
      if (!value || typeof value !== 'object') continue
      if (isNumber(value.total)) bucket[metric].total += value.total
      if (isNumber(value.covered)) bucket[metric].covered += value.covered
    }
  }
  return {
    overall: summarizeCoverage(raw.total),
    packages: [...packages.entries()]
      .map(([name, bucket]) => ({ name, ...summarizeCoverage(bucket) }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    note: 'Aggregate percentages from the v8 json-summary report. Vitest per-file thresholds remain the gate.',
  }
}

function formatMs(value) {
  if (!isNumber(value)) return 'n/a'
  if (value >= 1000) return (value / 1000).toFixed(2) + ' s'
  return value.toFixed(1) + ' ms'
}

function formatPercent(metric) {
  return metric.pct.toFixed(2) + '%'
}

function escapeCell(value) {
  return String(value).replaceAll('|', '\\|').replace(/\r?\n/g, ' ')
}

function renderMarkdown(report, options) {
  const lines = []
  lines.push('# CI test timing and coverage report', '')
  lines.push('Generated ' + report.generatedAt + ' by scripts/ci-test-report.mjs.', '')
  if (report.warnings.length > 0) {
    lines.push('Report warnings:', '')
    for (const warning of report.warnings) lines.push('- ' + warning)
    lines.push('')
  }
  lines.push('## Test timing', '')
  const timing = report.timing
  if (!timing) {
    lines.push('_Timing report unavailable._', '')
  } else {
    const reported = timing.reportedTotals
    lines.push('- Test step outcome: **' + report.testStepOutcome + '**')
    lines.push('- Vitest JSON reporter success flag: ' + (timing.success ? 'true' : 'false') + ' (assertions only; per-file coverage thresholds are enforced by the test step exit status).')
    lines.push('- Vitest totals: ' + String(reported.passedTests ?? 'n/a') + ' passed, '
      + String(reported.failedTests ?? 'n/a') + ' failed, '
      + String(reported.pendingTests ?? 'n/a') + ' pending, '
      + String(reported.todoTests ?? 'n/a') + ' todo (total ' + String(reported.totalTests ?? 'n/a') + ').')
    lines.push('- Slow-test marker: ' + timing.slowThresholdMs + ' ms (report-only; it never fails a run).')
    lines.push('- File durations include hooks and setup. Durations summed across parallel files are not wall-clock time.', '')
    lines.push('### By package', '')
    lines.push('| Package | Files | Passed | Failed | Skipped | File time sum | Test time sum | Slow tests |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const pkg of timing.packages) {
      lines.push('| ' + escapeCell(pkg.name) + ' | ' + pkg.files + ' | ' + pkg.tests.passed + ' | ' + pkg.tests.failed
        + ' | ' + pkg.tests.skipped + ' | ' + formatMs(pkg.fileDurationMs) + ' | ' + formatMs(pkg.testDurationMs)
        + ' | ' + pkg.slowTests + ' |')
    }
    const totals = timing.totals
    lines.push('| **Total** | **' + totals.files + '** | **' + totals.tests.passed + '** | **' + totals.tests.failed
      + '** | **' + totals.tests.skipped + '** | **' + formatMs(totals.fileDurationMs) + '** | **'
      + formatMs(totals.testDurationMs) + '** | **' + totals.slowTests + '** |', '')
    const slow = timing.tests
      .filter(test => test.slow)
      .sort((a, b) => (b.durationMs - a.durationMs) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    lines.push('### Slowest tests', '')
    if (slow.length === 0) {
      lines.push('_No recorded test reached ' + timing.slowThresholdMs + ' ms._', '')
    } else {
      lines.push('| Duration | Package | Test |', '| ---: | --- | --- |')
      for (const test of slow.slice(0, options.top)) {
        lines.push('| ' + formatMs(test.durationMs) + ' | ' + escapeCell(test.package) + ' | ' + escapeCell(test.file + ' > ' + test.name) + ' |')
      }
      lines.push('')
      if (slow.length > options.top) lines.push('Showing the slowest ' + options.top + ' of ' + slow.length + ' marked tests; all timings are in test-timing.json.', '')
    }
    lines.push('All per-file and per-test timings are in test-timing.json. Failure messages and coverage maps are intentionally excluded from both artifact files.', '')
  }
  lines.push('## Coverage', '')
  const coverage = report.coverage
  if (!coverage) {
    lines.push('_Coverage summary unavailable._', '')
  } else {
    lines.push('Percentages aggregate covered / total counts for each metric. The coverage gate remains Vitest\'s per-file thresholds; this table is informational.')
    if (timing && !timing.success) lines.push('This run had failures; only coverage collected up to failure is represented.')
    lines.push('')
    lines.push('| Package | Statements | Branches | Functions | Lines |')
    lines.push('| --- | ---: | ---: | ---: | ---: |')
    lines.push('| **All packages** | **' + METRICS.map(metric => formatPercent(coverage.overall[metric]) + '**').join(' | **') + ' |')
    for (const pkg of coverage.packages) {
      lines.push('| ' + escapeCell(pkg.name) + ' | ' + METRICS.map(metric => formatPercent(pkg[metric])).join(' | ') + ' |')
    }
    lines.push('', 'The full HTML and machine-readable coverage reports are uploaded separately as the coverage-report artifact.', '')
  }
  return lines.join('\n') + '\n'
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const warnings = []
  let timing = null
  let coverage = null
  const rawReport = await readJson(options.report, 'Vitest timing report', warnings)
  if (rawReport !== undefined) {
    try {
      timing = buildTiming(rawReport, options.slowThreshold)
    } catch (error) {
      warnings.push('Vitest timing report could not be summarized: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const rawCoverage = await readJson(options.coverage, 'Coverage summary', warnings)
  if (rawCoverage !== undefined) {
    try {
      coverage = buildCoverage(rawCoverage)
    } catch (error) {
      warnings.push('Coverage summary could not be summarized: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    testStepOutcome: normalizeOutcome(options.testOutcome),
    availability: { timing: timing !== null, coverage: coverage !== null },
    inputs: { report: displayPath(options.report), coverage: displayPath(options.coverage) },
    warnings,
    timing,
    coverage,
  }
  await mkdir(options.outDir, { recursive: true })
  const jsonPath = join(options.outDir, 'test-timing.json')
  const markdownPath = join(options.outDir, 'test-timing.md')
  await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  await writeFile(markdownPath, renderMarkdown(report, options), 'utf8')
  for (const warning of warnings) console.error('ci-test-report: warning: ' + warning)
  console.log('ci-test-report: wrote ' + displayPath(markdownPath) + ' and ' + displayPath(jsonPath)
    + ' (timing=' + (timing ? 'available' : 'missing') + ', coverage=' + (coverage ? 'available' : 'missing') + ')')
}

main().catch(error => {
  console.error('ci-test-report: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
