// Checks the release bookkeeping of the marketplace: run by CI on every branch, and by
// .github/workflows/opencode-plugin-release.yml before a release.
//
//   node ci/check-versions.mjs                     version fields in step (below)
//   node ci/check-versions.mjs --base origin/master  also compares with <ref>, the branch to merge into
//
// Version fields in step: every version field (the list below) has the same major.minor.patch version,
// the top version section of CHANGELOG.md is that version, and so is softwareVersion in publiccode.yml.
//
// Compared with <ref> (--base):
//   - what the branch changed is the difference to the merge base of HEAD and <ref>: the version, and
//     the dependencies, peerDependencies or optionalDependencies of a plugin's package.json. A change to
//     those needs a new version, because it reaches the plugin's users. devDependencies don't.
//   - a new version must be higher than the version <ref> has now, and must not have a CHANGELOG.md
//     section there yet. <ref> may have released since the branch was cut, so the merge base is not
//     enough for this.
//
// The version fields and the plugin directories are the ones the Renovate release script uses
// (scripts/update-marketplace-release.sh in jeap-renovate-config). Keep both in step: the release script
// has to stay self-contained because Renovate downloads it on its own, and this build shouldn't download
// a script from another repository.

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const MARKETPLACE = ".claude-plugin/marketplace.json"
const CODEX_MARKETPLACE = ".agents/plugins/marketplace.json"
const PLUGIN_FILES = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "package.json"]
const LOCK_FILE = "package-lock.json"
const RELEASED_DEPENDENCY_SECTIONS = ["dependencies", "peerDependencies", "optionalDependencies"]
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/

// Reads a file from the working tree, or from a commit if `rev` is given. Returns null if it doesn't exist.
const readFile = (file, rev) => {
  if (!rev) return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
  try {
    return git("show", `${rev}:${file}`)
  } catch {
    return null
  }
}

const git = (...args) =>
  execFileSync("git", ["-c", "safe.directory=*", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const readJson = (file, rev) => {
  const text = readFile(file, rev)
  return text === null ? null : JSON.parse(text)
}

// "./plugins/x/" -> "plugins/x"; the repository root becomes "".
const normalise = (p) => {
  const normalised = path.posix.normalize(p.replace(/\\/g, "/")).replace(/\/+$/, "")
  return normalised === "." ? "" : normalised.replace(/^\.\//, "")
}

// The local path of a plugin source: a relative path string, or { "source": "local", "path": ... }.
const localSource = (source) => {
  if (typeof source === "string") return /^[a-z][a-z0-9+.-]*:/i.test(source) ? null : source
  if (source && source.source === "local" && typeof source.path === "string") return source.path
  return null
}

const pluginDirs = (marketplace) => [
  ...new Set((marketplace.plugins ?? []).map((plugin) => localSource(plugin.source)).filter((dir) => dir !== null).map(normalise)),
]

// Every version field as { file, label, value }.
const versionFields = () => {
  const fields = []
  const marketplace = readJson(MARKETPLACE)
  const addPlugins = (file, doc) =>
    (doc.plugins ?? []).forEach((plugin, i) =>
      fields.push({ file, label: `plugins[${plugin.name ?? i}].version`, value: plugin.version }))

  fields.push({ file: MARKETPLACE, label: "metadata.version", value: marketplace.metadata?.version })
  addPlugins(MARKETPLACE, marketplace)
  for (const dir of pluginDirs(marketplace)) {
    for (const name of PLUGIN_FILES) {
      const file = path.posix.join(dir, name)
      const doc = readJson(file)
      if (doc) fields.push({ file, label: "version", value: doc.version })
    }
    const lockFile = path.posix.join(dir, LOCK_FILE)
    const lock = readJson(lockFile)
    if (lock) {
      fields.push({ file: lockFile, label: "version", value: lock.version })
      if (lock.packages?.[""]) fields.push({ file: lockFile, label: 'packages[""].version', value: lock.packages[""].version })
    }
  }
  const codexMarketplace = readJson(CODEX_MARKETPLACE)
  if (codexMarketplace) addPlugins(CODEX_MARKETPLACE, codexMarketplace)
  return fields
}

// The version of the top "## [x.y.z]" section of CHANGELOG.md; an "[Unreleased]" section is skipped.
const changelogVersions = (text) =>
  [...(text ?? "").matchAll(/^## \[([^\]]+)\]/gm)].map((match) => match[1]).filter((v) => v.toLowerCase() !== "unreleased")

const publiccodeVersion = (text) => (text ?? "").match(/^softwareVersion:\s*["']?([^"'\s]+)["']?\s*$/m)?.[1]

const compareVersions = (a, b) => {
  const pa = a.match(VERSION_PATTERN).slice(1).map(Number)
  const pb = b.match(VERSION_PATTERN).slice(1).map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}

const errors = []

// --- version fields in step -----------------------------------------------------------------------

if (!fs.existsSync(MARKETPLACE)) {
  console.error(`ERROR: ${MARKETPLACE} not found. Run this from the repository root.`)
  process.exit(2)
}

const fields = versionFields()
const version = fields[0].value
const inStep = typeof version === "string" && VERSION_PATTERN.test(version) && fields.every((field) => field.value === version)
if (!inStep) {
  errors.push(
    "The version fields must all have the same major.minor.patch version:\n" +
      fields.map((field) => `  ${field.file}: ${field.label} = ${typeof field.value === "string" ? field.value : "(missing)"}`).join("\n"),
  )
}

const changelogTop = changelogVersions(readFile("CHANGELOG.md"))[0]
if (changelogTop !== version) {
  errors.push(`The top version section of CHANGELOG.md is ${changelogTop ?? "(missing)"}, expected ${version}.`)
}

const publiccode = readFile("publiccode.yml")
if (publiccode !== null && publiccodeVersion(publiccode) !== version) {
  errors.push(`softwareVersion in publiccode.yml is ${publiccodeVersion(publiccode) ?? "(missing)"}, expected ${version}.`)
}

// --- comparison with the branch to merge into -------------------------------------------------------

const baseIndex = process.argv.indexOf("--base")
if (baseIndex !== -1) {
  const baseRef = process.argv[baseIndex + 1]
  if (!baseRef) {
    console.error("Usage: node ci/check-versions.mjs [--base <ref>]")
    process.exit(2)
  }
  const base = git("merge-base", "HEAD", baseRef).trim()
  const baseMarketplace = readJson(MARKETPLACE, base)
  const baseVersion = baseMarketplace?.metadata?.version
  console.log(`Comparing with the merge base ${base.slice(0, 12)} of HEAD and ${baseRef} (version ${baseVersion ?? "none"})`)

  if (baseMarketplace && typeof baseVersion === "string" && VERSION_PATTERN.test(baseVersion) && inStep) {
    const released = version !== baseVersion
    if (released) {
      // Measured against <ref> as it is now, not against the merge base: <ref> may have released since.
      const target = git("rev-parse", `${baseRef}^{commit}`).trim()
      const targetVersion = readJson(MARKETPLACE, target)?.metadata?.version
      const behind = target === base ? "" : ` ${baseRef} has moved on since the merge base; bring the branch up to date first.`
      if (typeof targetVersion === "string" && VERSION_PATTERN.test(targetVersion) && compareVersions(version, targetVersion) <= 0) {
        errors.push(`The new version ${version} must be higher than ${targetVersion}, the version of ${baseRef}.${behind}`)
      }
      if (changelogVersions(readFile("CHANGELOG.md", target)).includes(version)) {
        errors.push(`CHANGELOG.md of ${baseRef} already has a section for ${version}; add a new section for the new version.${behind}`)
      }
    }

    for (const dir of pluginDirs(readJson(MARKETPLACE))) {
      const file = path.posix.join(dir, "package.json")
      const now = readJson(file)
      const before = readJson(file, base)
      if (!now || !before) continue
      const changed = RELEASED_DEPENDENCY_SECTIONS.filter(
        (section) => JSON.stringify(now[section] ?? {}) !== JSON.stringify(before[section] ?? {}),
      )
      if (changed.length > 0 && !released) {
        errors.push(
          `${changed.join(", ")} of ${file} changed, which reaches the plugin's users, but the version is still ${version}. ` +
            "Bump the version in every version field and add a CHANGELOG.md section.",
        )
      }
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`ERROR: ${error}`)
  process.exit(1)
}
console.log(`Version fields, CHANGELOG.md and publiccode.yml are in step at ${version}.`)
