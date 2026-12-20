import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

const baseSha = process.argv[2] ?? process.env.BASE_SHA
const headSha = process.argv[3] ?? process.env.HEAD_SHA

function gitText(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

function showAt(sha, file) {
  return gitText(['show', `${sha}:${file}`])
}

function isReleaseManifestPath(file) {
  return file === 'package.json'
    || file === 'package-lock.json'
    || /^packages\/[^/]+\/package\.json$/u.test(file)
    || /^packages\/plugin-[^/]+\/cordisx(?:-package|\.plugin)\.json$/u.test(file)
    || file === 'scripts/check-release-metadata.mjs'
    || file === 'scripts/check-installed-channel.mjs'
}

function isAllowedPath(file) {
  return isReleaseManifestPath(file) || /\.(?:md|markdown)$/u.test(file)
}

function normalizeCordisxSources(sources) {
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return sources
  const normalized = {}
  for (const [key, value] of Object.entries(sources)) {
    if (typeof value === 'string' && /^github:cordisx\/[^#]+#[a-f0-9]{40}$/u.test(value)) {
      normalized[key] = value.replace(/#[a-f0-9]{40}$/u, '#<commit>')
    } else {
      normalized[key] = value
    }
  }
  return normalized
}

function verifyPackageJsonBump(baseText, headText, file) {
  const baseJson = JSON.parse(baseText)
  const headJson = JSON.parse(headText)
  if (typeof baseJson.version !== 'string' || typeof headJson.version !== 'string') return false
  delete baseJson.version
  delete headJson.version
  if (file === 'package.json' || file === 'packages/cli/package.json') {
    if ('cordisxSources' in baseJson || 'cordisxSources' in headJson) {
      baseJson.cordisxSources = normalizeCordisxSources(baseJson.cordisxSources)
      headJson.cordisxSources = normalizeCordisxSources(headJson.cordisxSources)
    }
  }
  return isDeepStrictEqual(baseJson, headJson)
}

function verifyLockfileBump(baseText, headText) {
  const baseJson = JSON.parse(baseText)
  const headJson = JSON.parse(headText)
  if (typeof baseJson.version !== 'string' || typeof headJson.version !== 'string') return false
  baseJson.version = ''
  headJson.version = ''
  const basePackages = baseJson.packages
  const headPackages = headJson.packages
  if (!basePackages || !headPackages || typeof basePackages !== 'object' || typeof headPackages !== 'object') {
    return false
  }
  for (const [key, pkg] of Object.entries(basePackages)) {
    if ((key === '' || /^packages\/[^/]+$/u.test(key)) && pkg && typeof pkg === 'object' && 'version' in pkg) {
      if (typeof pkg.version !== 'string') return false
      pkg.version = ''
    }
  }
  for (const [key, pkg] of Object.entries(headPackages)) {
    if ((key === '' || /^packages\/[^/]+$/u.test(key)) && pkg && typeof pkg === 'object' && 'version' in pkg) {
      if (typeof pkg.version !== 'string') return false
      pkg.version = ''
    }
  }
  return isDeepStrictEqual(baseJson, headJson)
}

function verifyLineAllowlist(baseText, headText, allowedLinePattern) {
  const baseLines = baseText.split(/\r?\n/u)
  const headLines = headText.split(/\r?\n/u)
  if (baseLines.length !== headLines.length) return false
  for (let i = 0; i < baseLines.length; i++) {
    if (baseLines[i] === headLines[i]) continue
    if (!allowedLinePattern.test(baseLines[i]) || !allowedLinePattern.test(headLines[i])) return false
  }
  return true
}

export function isReleaseBumpOnly(base, head) {
  if (!base || !head) return false
  const records = gitText(['diff', '--no-renames', '--name-status', '-z', `${base}...${head}`])
    .split('\0')
    .filter(Boolean)
  if (records.length === 0 || records.length % 2 !== 0) return false

  let sawReleaseManifest = false
  for (let i = 0; i < records.length; i += 2) {
    const status = records[i]
    const file = records[i + 1]
    if (!isAllowedPath(file)) return false
    if (!isReleaseManifestPath(file)) continue
    sawReleaseManifest = true
    if (status !== 'M') return false

    try {
      const baseText = showAt(base, file)
      const headText = showAt(head, file)
      if (file === 'package.json' || /^packages\/[^/]+\/package\.json$/u.test(file)) {
        if (!verifyPackageJsonBump(baseText, headText, file)) return false
      } else if (file === 'package-lock.json') {
        if (!verifyLockfileBump(baseText, headText)) return false
      } else if (/^packages\/plugin-[^/]+\/cordisx(?:-package|\.plugin)\.json$/u.test(file)) {
        if (!verifyPackageJsonBump(baseText, headText, file)) return false
      } else if (file === 'scripts/check-release-metadata.mjs') {
        const pattern =
          /^const (?:expectedVersion = '[^']+'|expectedCliProxySource = 'github:cordisx\/plugin-cli-proxy-api#[a-f0-9]{40}')$/u
        if (!verifyLineAllowlist(baseText, headText, pattern)) return false
      } else if (file === 'scripts/check-installed-channel.mjs') {
        const pattern = /^const CHANNEL_COMMIT = '[a-f0-9]{40}'$/u
        if (!verifyLineAllowlist(baseText, headText, pattern)) return false
      } else {
        return false
      }
    } catch {
      return false
    }
  }
  return sawReleaseManifest
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('ci-release-bump-only.mjs')) {
  process.stdout.write(isReleaseBumpOnly(baseSha, headSha) ? 'true\n' : 'false\n')
}
