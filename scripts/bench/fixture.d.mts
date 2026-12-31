/** Type declarations for the deterministic R18 benchmark fixture generator. */

export const BENCH_FIXTURE_ID: string
export const DEFAULT_BENCH_FILES: number
export const MIN_BENCH_FILES: number

export interface BenchFixturePlan {
  readonly requestedFiles: number
  readonly codeFiles: Readonly<Record<'java' | 'typescript' | 'javascript' | 'tsx', number>>
  readonly testFiles: number
  readonly resourceFiles: number
  readonly javaUnits: number
  readonly webUnits: number
  readonly jsUnits: number
  readonly totalCodeFiles: number
  readonly symbols: {
    readonly hub: string
    readonly canonicalHub: string
    readonly toolHub: string
    readonly javaUnit: number
    readonly service: string
    readonly controller: string
    readonly chainFunction: string
    readonly chainCallee: string
    readonly outlineUnit: number
    readonly outlineFile: string
    readonly chainFromFile: string
  }
}

export interface BenchFixtureRoot {
  readonly name: 'server' | 'web' | 'tools'
  readonly label: 'server' | 'web' | 'tools'
  readonly path: string
}

export interface BenchFixture {
  readonly id: string
  readonly plan: BenchFixturePlan
  readonly digest: string
  readonly workspace: string
  readonly fixtureDir: string
  readonly storeRoot: string
  readonly roots: readonly BenchFixtureRoot[]
  cleanup(): Promise<void>
}

export function fixturePlan(files?: number): BenchFixturePlan
export function createBenchFixture(options?: { readonly files?: number }): Promise<BenchFixture>
