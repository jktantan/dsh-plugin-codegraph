/**
 * Root anchor for @jktantan/dsh-plugin-codegraph.
 *
 * The bundle's cordis.patch.yml mounts the five real plugins as independent
 * profile rows (`codegraph`, `codegraph-sqlite`, `codegraph-tree-sitter`,
 * `codegraph-tool`, `codegraph-panel`). This module backs only the separate
 * no-op root row `codegraph-root`, whose name equals the published bundle.
 * DSH Plugin Hub looks for that loaded root entry to decide whether the bundle
 * is running; child entries cannot satisfy the check on their own.
 *
 * Deliberately not a loader Group: children registered here would be hidden
 * from the profile/plugin list and mounted twice alongside the patch rows.
 */
export const name = '@jktantan/dsh-plugin-codegraph'

export function apply() {}
