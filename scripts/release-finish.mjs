#!/usr/bin/env node
/**
 * Release verification helper: refresh the lockfile and prove the release is
 * consistent.
 *
 * The native platform packages are workspace members (`linkWorkspacePackages:
 * true`), so the lockfile can be synced before publishing with
 * `pnpm install --lockfile-only --config.minimumReleaseAge=0`. This helper
 * refreshes the lockfile and re-runs the release gate after that change (or
 * after a publication) as an optional verification step.
 *
 * What it does, in order:
 *
 *   1. `pnpm install` — writes the addon pins into `pnpm-lock.yaml`. Without
 *      the pinned specifiers, the frozen-lockfile gate fails before publishing.
 *   2. `pnpm run check:versions` — re-runs the same gate CI runs, so the state
 *      that is about to be committed is the state CI will accept.
 *
 * Deliberately does not commit: the commit message and the decision to include
 * the lockfile belong to the human (and the diff is worth looking at).
 *
 * Usage:
 *   node scripts/release-finish.mjs
 *
 * Exit 0 when the lockfile regenerated and the gate passes; exit 1 quoting the
 * failing command otherwise.
 */

import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Run one command in the repo root, inheriting stdio so the human sees what the
 * tool printed rather than a summary of it.
 * @param command - the executable.
 * @param args - its arguments.
 * @returns true when it exited 0.
 */
function run(command, args) {
  try {
    execFileSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' })
    return true
  } catch (error) {
    console.error(`release finish failed: \`${command} ${args.join(' ')}\` did not succeed (${error.code ?? error.message})`)
    return false
  }
}

function main() {
  console.log('refreshing the lockfile and verifying the release state')
  if (!run('pnpm', ['install'])) {
    console.error(
      'If pnpm cannot reach the registry, check network access or wait for the GitHub Release publish'
      + ' workflow to finish, then run this again.',
    )
    process.exitCode = 1
    return
  }

  console.log('\nrunning the same version gate CI runs')
  if (!run('node', ['scripts/check-release-versions.mjs'])) {
    console.error('The release is inconsistent; fix the reported problems before committing.')
    process.exitCode = 1
    return
  }

  console.log('\nDone. If the lockfile changed, review it and commit it with the release; otherwise no action is needed.')
  console.log('Publishing still happens only when a stable GitHub Release is published.')
}

main()
