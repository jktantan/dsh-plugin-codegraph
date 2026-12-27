#!/usr/bin/env node
/**
 * Release gate: one version for every package a release publishes, and the
 * license files every published package tarball must ship.
 *
 * The shape of a release differs per repo, so nothing here is hardcoded: the
 * published packages are discovered
 *
 *   - JS packages      → `packages/<name>/package.json`
 *   - platform addons  → `crates/<crate>/npm/<target>/package.json`
 *   - addon holders    → any JS package whose `optionalDependencies` pins them
 *
 * and then one version has to agree across all of them plus the two generated
 * files a release so easily forgets:
 *
 *   - `pnpm-lock.yaml`, whose `optionalDependencies` specifiers are the pins the
 *     frozen-lockfile CI install resolves. An addon version can only enter the
 *     lockfile once it exists on the registry, so the release order is: bump,
 *     publish the addons, `pnpm install`, commit the lockfile.
 *   - `pnpm-workspace.yaml`'s `minimumReleaseAgeExclude`. pnpm 11 defaults
 *     `minimumReleaseAge` to 1440 minutes, so an addon published seconds ago is
 *     unresolvable until it is excluded; a stale list kills the release job
 *     *after* the addons are already published.
 *   - `CHANGELOG.md`, which must carry a dated `## [<version>] - YYYY-MM-DD`
 *     section with release notes before any tag can publish that version.
 *
 * A repo with no `crates/*​/npm` (a pure-TypeScript plugin) publishes only the JS
 * packages; the addon, lockfile-pin and exclude checks then simply do not apply.
 * That is a shape, not an exemption: if the repo has no addons, there is nothing
 * to pin.
 *
 * The license half of the gate is repo-shape driven too:
 *
 *   - the root LICENSE is the canonical MIT text; every published JS package and
 *     every native platform package ships a byte-identical copy, so the original
 *     copyright notice and permission text cannot silently drift
 *   - native crate roots ship the source THIRD-PARTY-NOTICES; each platform
 *     package ships the same file and names it in `files`, because npm does not
 *     auto-include a notices file the way it auto-includes LICENSE
 *   - crate package.json and Cargo.toml [package] declare `license = "MIT"`
 *   - every registry crate in a native crate's Cargo.lock is named in
 *     THIRD-PARTY-NOTICES, so a new dependency cannot ship unnoted
 *
 * Deliberately dependency-free and YAML-parser-free: both generated files are
 * scanned line by line. A parser dependency inside a release gate is a worse
 * trade than a few dozen lines of regex, and the blocks read here are short and
 * fixed in shape.
 *
 * Platform packages also have to describe the artifact the loader looks for: the
 * package name is `<napi.packageName>-<target>`, `main` is
 * `<napi.binaryName>.<target>.node`, `os`/`cpu` match the target, and `files`
 * ships that binary. `--require-binaries` additionally makes the gate fail when a
 * package directory does not contain that `.node` file; publish.yml uses it after
 * downloading the build artifacts, while test jobs omit it because they run before
 * the addon is built.
 *
 * Usage: node scripts/check-release-versions.mjs [--require-binaries] [repo-root]
 * Exit 0 prints one line `ok <version>`; any mismatch prints every problem and
 * sets exit code 1.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const cliArguments = process.argv.slice(2)
const REQUIRE_BINARIES = cliArguments.includes('--require-binaries')
const REPO_ROOT = resolve(
  cliArguments.find(argument => !argument.startsWith('--'))
    ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'),
)
const WORKSPACE_FILE = 'pnpm-workspace.yaml'
const LOCKFILE = 'pnpm-lock.yaml'
const EXCLUDE_KEY = 'minimumReleaseAgeExclude'
const LICENSE_FILE = 'LICENSE'
const README_FILE = 'README.md'
const NOTICES_FILE = 'THIRD-PARTY-NOTICES'
const CHANGELOG_FILE = 'CHANGELOG.md'
const MIT_MARKERS = [
  'Permission is hereby granted, free of charge',
  'THE SOFTWARE IS PROVIDED "AS IS"',
]
/** napi-rs target suffix -> the npm `os`/`cpu` pair that platform package targets. */
const ADDON_PLATFORMS = new Map([
  ['darwin-arm64', { os: 'darwin', cpu: 'arm64' }],
  ['darwin-x64', { os: 'darwin', cpu: 'x64' }],
  ['linux-x64-gnu', { os: 'linux', cpu: 'x64' }],
  ['linux-arm64-gnu', { os: 'linux', cpu: 'arm64' }],
  ['win32-x64-msvc', { os: 'win32', cpu: 'x64' }],
])

const problems = []

function complain(message) {
  problems.push(message)
}

/** Directory names directly under `relativePath`, or [] when it does not exist. */
function childDirs(relativePath) {
  try {
    return readdirSync(join(REPO_ROOT, relativePath), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

function readManifest(relativePath) {
  let text
  try {
    text = readFileSync(join(REPO_ROOT, relativePath), 'utf8')
  } catch (error) {
    complain(`${relativePath}: cannot be read (${error.code ?? error.message})`)
    return undefined
  }
  try {
    const manifest = JSON.parse(text)
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      complain(`${relativePath}: expected a JSON object at the top level`)
      return undefined
    }
    return manifest
  } catch (error) {
    complain(`${relativePath}: invalid JSON (${error.message})`)
    return undefined
  }
}

/** One layer of matching YAML quotes stripped from a scalar. */
function unquote(value) {
  const quoted = /^(['"])(.*)\1$/.exec(value)
  return quoted === null ? value : quoted[2]
}

/** The `version` of one manifest, complained about when absent. */
function versionOf(relativePath, manifest) {
  if (manifest === undefined) return undefined
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    complain(`${relativePath}: has no "version" string`)
    return undefined
  }
  return manifest.version
}

/**
 * Validate the release's CHANGELOG.md section. A release must have a dated
 * `## [<version>] - YYYY-MM-DD` heading followed by non-empty notes.
 */
function changelogProblem(version) {
  let text
  try {
    text = readFileSync(join(REPO_ROOT, CHANGELOG_FILE), 'utf8')
  } catch (error) {
    return `cannot be read (${error.code ?? error.message})`
  }
  const header = new RegExp(`^##\\s+\\[${escapeRegExp(version)}\\]\\s+-\\s+\\d{4}-\\d{2}-\\d{2}\\s*$`)
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => header.test(line))
  if (start < 0) {
    return `add a dated "## [${version}] - YYYY-MM-DD" section for this release`
  }
  const body = []
  for (let index = start + 1; index < lines.length && !/^##\s/.test(lines[index]); index += 1) {
    body.push(lines[index])
  }
  if (body.join('\n').trim() === '') {
    return `the "[${version}]" section is empty; describe the release changes`
  }
  return undefined
}

/**
 * The `minimumReleaseAgeExclude` block, parsed as `{name, version}` entries.
 * @returns the entries, or undefined when the file or the key cannot be read.
 */
function readExcludeList() {
  let text
  try {
    text = readFileSync(join(REPO_ROOT, WORKSPACE_FILE), 'utf8')
  } catch (error) {
    complain(`${WORKSPACE_FILE}: cannot be read (${error.code ?? error.message})`)
    return undefined
  }

  const entries = []
  let foundKey = false
  let inBlock = false

  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const where = `${WORKSPACE_FILE}:${index + 1}`
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue

    // An unindented line is a top-level key, which always ends the current block.
    if (!/^\s/.test(line)) {
      inBlock = false
      const header = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (header === null || header[1] !== EXCLUDE_KEY) continue
      foundKey = true
      if (header[2].trim() !== '') {
        complain(`${where}: "${EXCLUDE_KEY}" must be a block list, not an inline value`)
        continue
      }
      inBlock = true
      continue
    }

    if (!inBlock) continue

    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item === null) {
      inBlock = false
      continue
    }

    const value = unquote(item[1].replace(/\s+#.*$/, '').trim())
    if (value === '') {
      complain(`${where}: empty "${EXCLUDE_KEY}" entry`)
      continue
    }
    const separator = value.lastIndexOf('@')
    if (separator <= 0 || separator === value.length - 1) {
      // A bare package name is pnpm's other accepted form and is **not** interchangeable: pinning a
      // version satisfies `pnpm install`'s resolver, while pnpm's lockfile policy check only honors
      // the bare name. A release window therefore needs both, so this list accepts both.
      entries.push({ name: value, version: undefined })
      continue
    }
    entries.push({ name: value.slice(0, separator), version: value.slice(separator + 1) })
  }

  return foundKey ? entries : []
}

/**
 * The `specifier`s one lockfile importer records under `optionalDependencies`.
 * @param importer - the importer path as the lockfile spells it, e.g. `packages/native`.
 * @returns the map, or undefined when the lockfile or that importer cannot be read.
 */
function readLockfileOptionalSpecifiers(importer) {
  let text
  try {
    text = readFileSync(join(REPO_ROOT, LOCKFILE), 'utf8')
  } catch (error) {
    complain(`${LOCKFILE}: cannot be read (${error.code ?? error.message})`)
    return undefined
  }

  const specifiers = new Map()
  let foundImporter = false
  let foundBlock = false
  let inImporter = false
  let inOptional = false
  let currentName

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const indent = /^ */.exec(line)[0].length
    // Importers are the only keys at two spaces; anything shallower ends the section.
    if (indent <= 2) {
      inImporter = indent === 2 && line.trim() === `${importer}:`
      if (inImporter) foundImporter = true
      inOptional = false
      currentName = undefined
      continue
    }
    if (!inImporter) continue
    if (indent === 4) {
      inOptional = /^ {4}optionalDependencies:\s*$/.test(line)
      if (inOptional) foundBlock = true
      currentName = undefined
      continue
    }
    if (!inOptional) continue
    if (indent === 6) {
      const entry = /^ {6}(.+):\s*$/.exec(line)
      currentName = entry === null ? undefined : unquote(entry[1].trim())
      continue
    }
    if (indent === 8 && currentName !== undefined) {
      const entry = /^ {8}specifier:\s*(.*)$/.exec(line)
      if (entry !== null) {
        specifiers.set(currentName, unquote(entry[1].trim()))
        currentName = undefined
      }
    }
  }

  if (!foundImporter) {
    complain(`${LOCKFILE}: has no importer for "${importer}"`)
    return undefined
  }
  if (!foundBlock) {
    complain(`${LOCKFILE}: importer "${importer}" has no optionalDependencies block`)
    return undefined
  }
  return specifiers
}

/** Lines that carry a copyright notice, trimmed; empty when there are none. */
function copyrightLinesOf(text) {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^copyright\b/i.test(line))
}

/** The [package] table of a Cargo.toml, as text (empty when absent). */
function cargoPackageSection(text) {
  let inPackage = false
  const lines = []
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (header !== null) {
      inPackage = header[1].trim() === 'package'
      continue
    }
    if (inPackage) lines.push(line)
  }
  return lines.join('\n')
}

/**
 * The registry packages recorded in a Cargo.lock, as `{name, version}` pairs.
 * The local crate and path/git sources are not third-party registry dependencies.
 */
function lockedRegistryPackages(text) {
  const packages = []
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"\s*$/m.exec(block)
    const version = /^version\s*=\s*"([^"]+)"\s*$/m.exec(block)
    const source = /^source\s*=\s*"([^"]+)"\s*$/m.exec(block)
    if (name === null || version === null || source === null || !source[1].startsWith('registry+')) continue
    packages.push({ name: name[1], version: version[1] })
  }
  return packages
}

/** A literal for use inside a RegExp built from package names and versions. */
function escapeRegExp(text) {
  return text.replace(/[^A-Za-z0-9_]/g, '\\$&')
}

/** Whether a numbered component entry names exactly `name version`. */
function noticeListsPackage(text, name, version) {
  const entry = new RegExp('^[0-9]+[.] ' + escapeRegExp(name) + ' ' + escapeRegExp(version) + '\\s*$', 'm')
  return entry.test(text)
}

function checkMitLicenseField(manifestPath, manifest) {
  if (manifest.license !== 'MIT') {
    complain(`${manifestPath}: "license" must be "MIT" (found ${JSON.stringify(manifest.license)})`)
  }
}

/** Whether a manifest value is a non-empty string. */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Every published npm page needs keywords and README content. The publish
 * workflow uses `npm publish`, because pnpm 11 omitted README metadata from the
 * registry packument even when the tarball contained the file; this gate keeps
 * a release from missing either input in the first place.
 */
function checkRegistryMetadata(manifestPath, relativeDir, manifest) {
  if (manifest === undefined) return
  const keywords = manifest.keywords
  if (!Array.isArray(keywords) || keywords.length === 0 || !keywords.every(isNonEmptyString)) {
    complain(`${manifestPath}: "keywords" must be a non-empty array of non-empty strings so the npm page can list the package`)
  }

  const candidates = [`${relativeDir}/${README_FILE}`]
  // The bundle's README is copied from the repository root at publish time.
  if (relativeDir === 'packages/bundle') candidates.push(README_FILE)
  const readmePath = candidates.find(candidate => existsSync(join(REPO_ROOT, candidate)))
  if (readmePath === undefined) {
    complain(`${candidates[0]}: missing — every published package needs a README.md so npm can render its page`)
    return
  }
  let size
  try {
    size = statSync(join(REPO_ROOT, readmePath)).size
  } catch (error) {
    complain(`${readmePath}: cannot be read (${error.code ?? error.message}) — every published package needs README.md content`)
    return
  }
  if (size === 0) complain(`${readmePath}: is empty — every published package needs README.md content`)
}

/**
 * One package's LICENSE must exist and be the canonical root LICENSE byte for
 * byte: that is what keeps the original copyright line and the MIT permission
 * text intact. Without a canonical file (already complained about) fall back to
 * checking the text markers so a broken copy is still reported.
 */
function checkLicenseCopy(relativeDir, canonicalLicense) {
  const file = `${relativeDir}/${LICENSE_FILE}`
  let bytes
  try {
    bytes = readFileSync(join(REPO_ROOT, file))
  } catch (error) {
    complain(`${file}: cannot be read (${error.code ?? error.message}) — every published package must ship the MIT LICENSE`)
    return
  }
  if (canonicalLicense !== undefined) {
    if (!bytes.equals(canonicalLicense)) {
      complain(`${file}: differs from the root ${LICENSE_FILE} — shipped copies must preserve the original MIT text and copyright notice`)
    }
    return
  }
  const text = bytes.toString('utf8')
  if (copyrightLinesOf(text).length === 0) complain(`${file}: has no Copyright line`)
  for (const marker of MIT_MARKERS) if (!text.includes(marker)) complain(`${file}: missing the MIT license wording "${marker}"`)
}

/** Whether a manifest `files` whitelist lets one package-root file into the tarball. */
function filesWhitelistAllows(files, name) {
  return files.some(entry => typeof entry === 'string' && (entry.replace(/^\.\//, '') === name || entry === '*'))
}

function sameSingleValue(actual, expected) {
  return Array.isArray(actual) && actual.length === 1 && actual[0] === expected
}

/**
 * Checks that a platform manifest names the binary the addon loader resolves on that
 * target. A tarball with a mismatched `main` or `os`/`cpu` still installs, then silently
 * falls back to JS at runtime, so this is a release gate rather than a publishing detail.
 */
function checkAddonManifestShape(crateDir, target, manifestPath, manifest) {
  const platform = ADDON_PLATFORMS.get(target)
  if (platform === undefined) {
    complain(`${manifestPath}: unknown napi-rs target suffix "${target}" — add its os/cpu mapping to the release gate`)
    return
  }

  const crateManifestPath = `${crateDir}/package.json`
  const crateManifest = readJsonQuietly(crateManifestPath)
  const napi = crateManifest?.napi
  const packageName = napi?.packageName
  const binaryName = napi?.binaryName
  if (typeof packageName !== 'string' || packageName === '' || typeof binaryName !== 'string' || binaryName === '') {
    complain(`${crateManifestPath}: needs non-empty "napi.packageName" and "napi.binaryName" strings so the platform package shape can be checked`)
    return
  }

  const expectedName = `${packageName}-${target}`
  const expectedMain = `${binaryName}.${target}.node`
  if (manifest.name !== expectedName) {
    complain(`${manifestPath}: "name" must be "${expectedName}" (found ${JSON.stringify(manifest.name)})`)
  }
  if (manifest.main !== expectedMain) {
    complain(`${manifestPath}: "main" must be "${expectedMain}" (found ${JSON.stringify(manifest.main)})`)
  }
  if (!sameSingleValue(manifest.os, platform.os)) {
    complain(`${manifestPath}: "os" must be [${JSON.stringify(platform.os)}] (found ${JSON.stringify(manifest.os)})`)
  }
  if (!sameSingleValue(manifest.cpu, platform.cpu)) {
    complain(`${manifestPath}: "cpu" must be [${JSON.stringify(platform.cpu)}] (found ${JSON.stringify(manifest.cpu)})`)
  }
  if (!Array.isArray(manifest.files)) {
    complain(`${manifestPath}: "files" must be an array including "${expectedMain}"`)
  } else if (!filesWhitelistAllows(manifest.files, expectedMain)) {
    complain(`${manifestPath}: "files" must include "${expectedMain}" so the npm tarball ships the addon`)
  }

  if (REQUIRE_BINARIES) {
    const binaryPath = `${manifestPath.slice(0, manifestPath.lastIndexOf('/'))}/${expectedMain}`
    try {
      if (!statSync(join(REPO_ROOT, binaryPath)).isFile()) {
        complain(`${binaryPath}: required native binary is not a regular file`)
      }
    } catch (error) {
      complain(`${binaryPath}: required native binary is missing (${error.code ?? error.message})`)
    }
  }
}

/** A tolerant manifest read for files the version pass already reported on. */
function readJsonQuietly(relativePath) {
  try {
    const value = JSON.parse(readFileSync(join(REPO_ROOT, relativePath), 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

function checkLicenseCompliance(jsPackages) {
  let canonicalLicense
  try {
    canonicalLicense = readFileSync(join(REPO_ROOT, LICENSE_FILE))
  } catch (error) {
    complain(`${LICENSE_FILE}: cannot be read (${error.code ?? error.message}) — the canonical MIT license is required`)
  }
  if (canonicalLicense !== undefined) {
    const text = canonicalLicense.toString('utf8')
    if (copyrightLinesOf(text).length === 0) {
      complain(`${LICENSE_FILE}: has no Copyright line — the original copyright notice must be preserved`)
    }
    for (const marker of MIT_MARKERS) {
      if (!text.includes(marker)) complain(`${LICENSE_FILE}: missing the MIT license wording "${marker}"`)
    }
  }

  for (const entry of jsPackages) {
    if (entry.manifest !== undefined) checkMitLicenseField(entry.manifestPath, entry.manifest)
    checkLicenseCopy(entry.dir, canonicalLicense)
  }

  for (const crate of childDirs('crates')) {
    const crateDir = `crates/${crate}`
    const npmDir = `${crateDir}/npm`
    const targets = childDirs(npmDir).filter(target => existsSync(join(REPO_ROOT, npmDir, target, 'package.json')))
    if (targets.length === 0) continue

    const crateManifestPath = `${crateDir}/package.json`
    if (existsSync(join(REPO_ROOT, crateManifestPath))) {
      const manifest = readManifest(crateManifestPath)
      if (manifest !== undefined) checkMitLicenseField(crateManifestPath, manifest)
    } else {
      complain(`${crateManifestPath}: missing — the native crate package must declare its license`)
    }

    const cargoPath = `${crateDir}/Cargo.toml`
    let cargoText
    try {
      cargoText = readFileSync(join(REPO_ROOT, cargoPath), 'utf8')
    } catch (error) {
      complain(`${cargoPath}: cannot be read (${error.code ?? error.message}) — [package] must declare license = "MIT"`)
    }
    if (cargoText !== undefined
      && !cargoPackageSection(cargoText).split(/\r?\n/).some(line => /^\s*license\s*=\s*"MIT"\s*$/.test(line))) {
      complain(`${cargoPath}: [package] must declare license = "MIT"`)
    }

    checkLicenseCopy(crateDir, canonicalLicense)

    const noticesPath = `${crateDir}/${NOTICES_FILE}`
    let notices
    try {
      notices = readFileSync(join(REPO_ROOT, noticesPath))
    } catch (error) {
      complain(`${noticesPath}: cannot be read (${error.code ?? error.message}) — the native crate must ship THIRD-PARTY-NOTICES`)
    }
    if (notices !== undefined) {
      const text = notices.toString('utf8')
      if (text.trim() === '') complain(`${noticesPath}: is empty`)
      if (!text.includes('tree-sitter')) complain(`${noticesPath}: does not mention the bundled tree-sitter dependencies`)
      if (!text.includes('Copyright')) complain(`${noticesPath}: lists no copyright notices`)
      if (!text.includes('Permission is hereby granted, free of charge')) complain(`${noticesPath}: does not include the MIT license text`)

      const cargoLockPath = `${crateDir}/Cargo.lock`
      let cargoLock
      try {
        cargoLock = readFileSync(join(REPO_ROOT, cargoLockPath), 'utf8')
      } catch (error) {
        complain(`${cargoLockPath}: cannot be read (${error.code ?? error.message}) — THIRD-PARTY-NOTICES must cover the locked native dependencies`)
      }
      if (cargoLock !== undefined) {
        const locked = lockedRegistryPackages(cargoLock)
        if (locked.length === 0) complain(`${cargoLockPath}: lists no registry dependencies for ${noticesPath} to cover`)
        for (const dependency of locked) {
          if (!noticeListsPackage(text, dependency.name, dependency.version)) {
            complain(`${noticesPath}: does not list locked dependency ${dependency.name} ${dependency.version} from ${cargoLockPath}`)
          }
        }
      }
    }

    for (const target of targets) {
      const platformDir = `${npmDir}/${target}`
      const manifestPath = `${platformDir}/package.json`
      const manifest = readJsonQuietly(manifestPath)
      if (manifest !== undefined) checkMitLicenseField(manifestPath, manifest)
      checkLicenseCopy(platformDir, canonicalLicense)

      const targetNoticesPath = `${platformDir}/${NOTICES_FILE}`
      let targetNotices
      try {
        targetNotices = readFileSync(join(REPO_ROOT, targetNoticesPath))
      } catch (error) {
        complain(`${targetNoticesPath}: cannot be read (${error.code ?? error.message}) — the platform package must ship THIRD-PARTY-NOTICES`)
      }
      if (targetNotices !== undefined && notices !== undefined && !targetNotices.equals(notices)) {
        complain(`${targetNoticesPath}: differs from ${noticesPath} — every platform package must ship the same notices as the crate root`)
      }

      if (manifest !== undefined && manifest.files !== undefined) {
        if (!Array.isArray(manifest.files)) {
          complain(`${manifestPath}: "files" must be an array when present`)
        } else {
          for (const name of [LICENSE_FILE, NOTICES_FILE]) {
            if (!filesWhitelistAllows(manifest.files, name)) {
              complain(`${manifestPath}: "files" must include "${name}" so the npm tarball ships it`)
            }
          }
        }
      }
    }
  }
}

function main() {
  // --- the published JS packages: one shared version ------------------------
  const jsPackages = childDirs('packages')
    .filter(name => existsSync(join(REPO_ROOT, 'packages', name, 'package.json')))
    .map(name => ({ dir: `packages/${name}`, manifestPath: `packages/${name}/package.json` }))
    .map(entry => ({
      ...entry,
      manifest: readManifest(entry.manifestPath),
    }))

  if (jsPackages.length === 0) {
    complain('no JS package manifest was found under packages/*')
    process.exitCode = 1
    return
  }

  for (const entry of jsPackages) {
    checkRegistryMetadata(entry.manifestPath, entry.dir, entry.manifest)
  }

  const jsVersions = new Map()
  for (const entry of jsPackages) {
    const version = versionOf(entry.manifestPath, entry.manifest)
    if (version !== undefined) jsVersions.set(entry.manifestPath, version)
  }

  // The first readable manifest sets the expected version, so one stray file is
  // reported by name instead of making every other file look wrong.
  const [baselinePath, expected] = jsVersions.entries().next().value ?? []

  if (expected === undefined) {
    complain('no JS package version could be read, so there is no expected release version')
  } else {
    for (const [manifestPath, version] of jsVersions) {
      if (manifestPath !== baselinePath && version !== expected) {
        complain(`${manifestPath}: version "${version}" does not match "${expected}" (from ${baselinePath})`)
      }
    }

    // --- the platform addons: same version as the JS packages ---------------
    const addons = new Map()
    for (const crate of childDirs('crates')) {
      const npmDir = `crates/${crate}/npm`
      for (const target of childDirs(npmDir)) {
        const manifestPath = `${npmDir}/${target}/package.json`
        if (!existsSync(join(REPO_ROOT, manifestPath))) continue
        const manifest = readManifest(manifestPath)
        const version = versionOf(manifestPath, manifest)
        if (manifest === undefined) continue
        checkAddonManifestShape(`crates/${crate}`, target, manifestPath, manifest)
        checkRegistryMetadata(manifestPath, `${npmDir}/${target}`, manifest)

        const name = manifest.name
        if (typeof name !== 'string' || name === '') {
          complain(`${manifestPath}: has no "name" string`)
        } else if (addons.has(name)) {
          complain(`${manifestPath}: duplicate addon package name "${name}" (also ${addons.get(name)})`)
        } else {
          addons.set(name, { manifestPath })
        }

        if (version !== undefined && version !== expected) {
          complain(`${manifestPath}: version "${version}" does not match "${expected}"`)
        }
      }
    }

    if (REQUIRE_BINARIES && addons.size === 0) {
      complain('--require-binaries: no platform addon package manifests were found under crates/*/npm/*')
    }

    // --- every holder pins exactly the addons, at the release version -------
    for (const entry of jsPackages) {
      const optionalDependencies = entry.manifest?.optionalDependencies
      if (optionalDependencies === null || typeof optionalDependencies !== 'object') continue

      const pinnedNames = Object.keys(optionalDependencies)
      const looksLikeHolder = pinnedNames.some(name => addons.has(name))
      if (!looksLikeHolder && addons.size > 0) continue

      if (looksLikeHolder) {
        for (const name of addons.keys()) {
          const pinned = optionalDependencies[name]
          if (pinned === undefined) {
            complain(`${entry.manifestPath}: optionalDependencies is missing "${name}"`)
          } else if (pinned !== expected) {
            complain(`${entry.manifestPath}: optionalDependencies["${name}"] is "${pinned}", must be "${expected}"`)
          }
        }
        for (const name of pinnedNames) {
          if (!addons.has(name)) {
            complain(`${entry.manifestPath}: optionalDependencies pins "${name}", which is not one of the platform packages`)
          }
        }

        // --- the lockfile records the same pins ------------------------------
        const locked = readLockfileOptionalSpecifiers(entry.dir)
        if (locked !== undefined) {
          for (const name of addons.keys()) {
            const pinned = locked.get(name)
            if (pinned === undefined) {
              complain(
                `${LOCKFILE}: importer "${entry.dir}" does not pin "${name}" — the manifest names a`
                + ' version the lockfile cannot resolve (publish the addons, then run pnpm install)',
              )
            } else if (pinned !== expected) {
              complain(
                `${LOCKFILE}: importer "${entry.dir}" pins "${name}@${pinned}", must be "${expected}"`
                + ' — regenerate the lockfile with pnpm install',
              )
            }
          }
          for (const [name, pinned] of locked) {
            if (!addons.has(name)) {
              complain(`${LOCKFILE}: importer "${entry.dir}" pins "${name}@${pinned}", which is not one of the platform packages`)
            }
          }
        }
      }
    }

    // --- pnpm-workspace.yaml excludes every addon at the new version --------
    if (addons.size > 0) {
      const excluded = readExcludeList()
      if (excluded !== undefined) {
        const excludedEntries = new Map()
        for (const entry of excluded) {
          const seen = excludedEntries.get(entry.name)
          // Two pinned entries for one package is a contradiction. A bare name beside a pinned one
          // is the release-window shape this file documents, and the pinned entry wins for the gate.
          if (seen !== undefined && seen.version !== undefined && entry.version !== undefined) {
            complain(`${WORKSPACE_FILE}: "${EXCLUDE_KEY}" lists "${entry.name}" more than once`)
            continue
          }
          if (seen === undefined || entry.version !== undefined) excludedEntries.set(entry.name, entry)
        }

        for (const name of addons.keys()) {
          const entry = excludedEntries.get(name)
          if (entry === undefined) {
            complain(
              `${WORKSPACE_FILE}: "${EXCLUDE_KEY}" is missing "${name}@${expected}" — a freshly published`
              + " addon stays unresolvable under pnpm 11's minimumReleaseAge",
            )
          } else if (entry.version !== undefined && entry.version !== expected) {
            complain(`${WORKSPACE_FILE}: "${EXCLUDE_KEY}" pins "${name}@${entry.version}", must be "${name}@${expected}"`)
          }
        }
        for (const [name, entry] of excludedEntries) {
          if (!addons.has(name)) {
            const listed = entry.version === undefined ? name : `${name}@${entry.version}`
            complain(`${WORKSPACE_FILE}: "${EXCLUDE_KEY}" lists "${listed}", which is not one of the platform packages`)
          }
        }
      }
    }
  }

  // --- license files every release tarball must ship ------------------------
  checkLicenseCompliance(jsPackages)

  // --- every release has a dated changelog section --------------------------
  const changelogIssue = changelogProblem(expected)
  if (changelogIssue !== undefined) complain(`${CHANGELOG_FILE}: ${changelogIssue}`)

  // --- the workspace root stays unpublished ---------------------------------
  const rootManifest = readManifest('package.json')
  if (rootManifest !== undefined && rootManifest.private !== true) {
    complain(
      'package.json: the workspace root must stay "private": true — it is not a published package'
      + ' and carries no release version',
    )
  }

  if (problems.length > 0) {
    console.error(`release version check failed with ${problems.length} problem(s):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    // Set the code instead of calling process.exit(): stdout/stderr are pipes in
    // CI, and an immediate exit can drop the buffered report that says why.
    process.exitCode = 1
    return
  }

  console.log(`ok ${expected}`)
}

main()
