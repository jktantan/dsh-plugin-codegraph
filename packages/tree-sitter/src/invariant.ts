/**
 * Package-owned invariant companion for `@jktantan/dsh-plugin-structgraph-tree-sitter`.
 * @module @jktantan/dsh-plugin-structgraph-tree-sitter/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@jktantan/dsh-plugin-structgraph-tree-sitter'

/** Cordis companion plugin name. */
export const name = 'structgraph-tree-sitter-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: an indexing run is a one-shot, caller-awaited operation, and the optional file
 * watcher this package can start keeps its per-root state (`Watcher` instances, debounce timers,
 * pending-path sets) private to the plugin's own closure — never registered on `ctx` or exposed to
 * another plugin. There is no cross-plugin relation here for an invariant to describe, only
 * process-local bookkeeping the plugin's own `ctx.effect` cleanup already tears down on unload.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
