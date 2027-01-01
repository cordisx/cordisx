import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readlink, rename, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { type MeshInstalledPluginSummary, type MeshSystemUpdateExecutor, SEMVER_RE } from './system-update-types.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_NPMJS_REGISTRY = 'https://registry.npmjs.org'
export const DEFAULT_RESTART_DELAY_MS = 600
export const DEFAULT_SECONDARY_CORDISX_LINKS: readonly string[] = process.platform === 'win32'
  ? []
  : ['/opt/homebrew/bin/cordisx', '/usr/local/bin/cordisx']

function parsePluginListOutput(stdout: string): readonly MeshInstalledPluginSummary[] {
  const parsed = JSON.parse(stdout) as unknown
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object'
      ? ((parsed as Record<string, unknown>).plugins ?? (parsed as Record<string, unknown>).items ?? [])
      : [])
  if (!Array.isArray(list)) return []
  const result: MeshInstalledPluginSummary[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : (typeof rec.pluginId === 'string' ? rec.pluginId : '')
    const version = typeof rec.version === 'string' ? rec.version : ''
    if (!id || !version) continue
    result.push({ id, version, enabled: rec.enabled !== false })
  }
  return result
}

async function resolveDefaultCliEntry(): Promise<string> {
  const candidate = process.argv[1]
  if (candidate && /cli\.(?:js|mjs|ts)$/u.test(candidate)) return candidate
  return 'cordisx'
}

export function buildUpdatedPath(
  currentPath: string | undefined,
  execPath: string,
  extraDirs: readonly string[] = [],
): string {
  const prefixDirs = [path.dirname(execPath), ...extraDirs].filter(Boolean)
  const existingDirs = (currentPath ?? '').split(path.delimiter).filter(Boolean)
  const seen = new Set<string>()
  const result: string[] = []
  for (const dir of [...prefixDirs, ...existingDirs]) {
    if (seen.has(dir)) continue
    seen.add(dir)
    result.push(dir)
  }
  return result.join(path.delimiter)
}

export function isRegistrySyncTargetError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const rec = error as { readonly message?: unknown; readonly stderr?: unknown; readonly stdout?: unknown }
  const combined = [rec.message, rec.stderr, rec.stdout]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase()
  return (
    combined.includes('etarget')
    || combined.includes('notarget')
    || combined.includes('no matching version found')
    || combined.includes('e404')
    || combined.includes('404 not found')
  )
}

function isIgnorableSymlinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
}

async function atomicReplaceSymlink(target: string, linkPath: string): Promise<void> {
  await mkdir(path.dirname(linkPath), { recursive: true })
  const tmpLink = `${linkPath}.tmp-${randomUUID().slice(0, 8)}`
  await symlink(target, tmpLink)
  await rename(tmpLink, linkPath)
}

export async function syncManagedCordisxSymlinks(
  binPath: string,
  options: {
    readonly primaryLink: string
    readonly secondaryLinks?: readonly string[]
  },
): Promise<{ readonly updated: readonly string[]; readonly skipped: readonly string[] }> {
  const updated: string[] = []
  const skipped: string[] = []

  // Primary link (~/.local/bin/cordisx): swap when missing or already managed under cordisx-versions.
  let canSwapPrimary = false
  try {
    const existingTarget = await readlink(options.primaryLink)
    if (existingTarget.includes('cordisx-versions')) canSwapPrimary = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') canSwapPrimary = true
  }
  if (canSwapPrimary) {
    await atomicReplaceSymlink(binPath, options.primaryLink)
    updated.push(options.primaryLink)
  } else {
    skipped.push(options.primaryLink)
  }

  // Secondary links (/opt/homebrew/bin/cordisx, /usr/local/bin/cordisx):
  // swap ONLY when already a symlink pointing under cordisx-versions. Never create new ones.
  for (const linkPath of options.secondaryLinks ?? []) {
    if (!linkPath || linkPath === options.primaryLink) continue
    let existingTarget: string
    try {
      existingTarget = await readlink(linkPath)
    } catch {
      skipped.push(linkPath)
      continue
    }
    if (!existingTarget.includes('cordisx-versions')) {
      skipped.push(linkPath)
      continue
    }
    try {
      await atomicReplaceSymlink(binPath, linkPath)
      updated.push(linkPath)
    } catch (err) {
      if (isIgnorableSymlinkError(err)) {
        skipped.push(linkPath)
        continue
      }
      throw err
    }
  }

  return { updated, skipped }
}

export async function resolveCliEntryFromBinPath(binPath?: string): Promise<string | null> {
  if (!binPath) return null
  const normalized = path.normalize(binPath)
  const suffix = path.join('node_modules', '.bin', 'cordisx')
  if (!normalized.endsWith(suffix)) return null
  const prefixDir = normalized.slice(0, normalized.length - suffix.length)
  const cliJs = path.join(prefixDir, 'node_modules', 'cordisx', 'dist', 'src', 'cli.js')
  try {
    await lstat(cliJs)
    return cliJs
  } catch {
    return null
  }
}

export interface DetachedRestartPayload {
  readonly delayMs: number
  readonly logPath: string
  readonly primary: { readonly command: string; readonly args: readonly string[] }
  readonly fallback?: { readonly command: string; readonly args: readonly string[] }
}

export function buildDetachedRestartScript(): string {
  return [
    'const { spawnSync } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const payload = JSON.parse(process.argv[1]);',
    'function appendLog(text) {',
    '  try {',
    '    fs.mkdirSync(path.dirname(payload.logPath), { recursive: true });',
    '    fs.appendFileSync(payload.logPath, text, "utf8");',
    '  } catch {}',
    '}',
    'function formatResult(label, cmd, args, res) {',
    '  const lines = [',
    '    `[${new Date().toISOString()}] ${label}: ${cmd} ${args.join(" ")}`,',
    '    `status=${res.status ?? "null"} signal=${res.signal ?? "null"} error=${res.error ? res.error.message : "none"}`,',
    '  ];',
    '  if (res.stdout) lines.push(`stdout: ${String(res.stdout).trim()}`);',
    '  if (res.stderr) lines.push(`stderr: ${String(res.stderr).trim()}`);',
    '  return lines.join("\\n") + "\\n";',
    '}',
    'setTimeout(() => {',
    '  const primary = payload.primary;',
    '  try {',
    '    fs.mkdirSync(path.dirname(payload.logPath), { recursive: true });',
    '    fs.writeFileSync(payload.logPath, "", "utf8");',
    '  } catch {}',
    '  const primaryRes = spawnSync(primary.command, primary.args, { env: process.env, encoding: "utf8", timeout: 90_000 });',
    '  appendLog(formatResult("primary", primary.command, primary.args, primaryRes));',
    '  if ((primaryRes.error || primaryRes.status !== 0) && payload.fallback) {',
    '    const fb = payload.fallback;',
    '    const fbRes = spawnSync(fb.command, fb.args, { env: process.env, encoding: "utf8", timeout: 60_000 });',
    '    appendLog(formatResult("fallback", fb.command, fb.args, fbRes));',
    '  }',
    '}, Math.max(0, Number(payload.delayMs) || 0));',
  ].join('\n')
}

export interface DefaultMeshSystemUpdateExecutorOptions {
  readonly versionsRoot?: string
  readonly primaryLink?: string
  readonly secondaryLinks?: readonly string[]
  readonly execFileImpl?: (
    file: string,
    args: readonly string[],
    options: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number },
  ) => Promise<{ readonly stdout: string; readonly stderr?: string }>
  readonly spawnImpl?: typeof spawn
  readonly delayMs?: number
  readonly currentCliEntry?: string
}

export function createDefaultMeshSystemUpdateExecutor(
  homeDir: string,
  options: DefaultMeshSystemUpdateExecutorOptions = {},
): MeshSystemUpdateExecutor {
  const homeRoot = os.homedir()
  const versionsRoot = options.versionsRoot ?? path.join(homeRoot, '.local', 'share', 'cordisx-versions')
  const primaryLink = options.primaryLink ?? path.join(homeRoot, '.local', 'bin', 'cordisx')
  const secondaryLinks = options.secondaryLinks ?? DEFAULT_SECONDARY_CORDISX_LINKS
  const execFileRunner = options.execFileImpl
    ?? (async (file, args, execOptions) => await execFileAsync(file, [...args], execOptions))
  const spawnRunner = options.spawnImpl ?? spawn
  const delayMs = options.delayMs ?? DEFAULT_RESTART_DELAY_MS

  const buildCommandEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    CORDISX_HOME: homeDir,
    PATH: buildUpdatedPath(process.env.PATH, process.execPath, [path.join(homeRoot, '.local', 'bin')]),
  })

  const runSelfCli = async (args: readonly string[], timeoutMs = 120_000): Promise<string> => {
    const cliEntry = options.currentCliEntry ?? await resolveDefaultCliEntry()
    const env = buildCommandEnv()
    if (cliEntry === 'cordisx') {
      const { stdout } = await execFileRunner('cordisx', [...args], { env, timeout: timeoutMs })
      return stdout
    }
    const { stdout } = await execFileRunner(process.execPath, [cliEntry, ...args], { env, timeout: timeoutMs })
    return stdout
  }

  return {
    async resolveLatestHostVersion() {
      try {
        const res = await fetch(`${DEFAULT_NPMJS_REGISTRY}/cordisx/latest`, {
          signal: AbortSignal.timeout(8_000),
          headers: { accept: 'application/json' },
        })
        if (res.ok) {
          const data = await res.json() as { version?: unknown }
          if (typeof data.version === 'string' && SEMVER_RE.test(data.version)) {
            return data.version
          }
        }
      } catch {
        // Fall through to `npm view`.
      }
      const { stdout } = await execFileRunner('npm', ['view', 'cordisx', 'version'], {
        env: buildCommandEnv(),
        timeout: 20_000,
      })
      const version = stdout.trim()
      if (!SEMVER_RE.test(version)) {
        throw new Error(`Unexpected cordisx latest version output: ${version || '(empty)'}`)
      }
      return version
    },

    async listPlugins() {
      try {
        const stdout = await runSelfCli(['plugin', 'list', '--json'], 20_000)
        return parsePluginListOutput(stdout)
      } catch {
        return []
      }
    },

    async updatePlugin(pluginId: string) {
      const stdout = await runSelfCli(['plugin', 'update', pluginId, '--yes', '--json'], 180_000)
      try {
        const data = JSON.parse(stdout) as Record<string, unknown>
        const pkg = (data.lifecycle as Record<string, unknown> | undefined)?.package as
          | Record<string, unknown>
          | undefined
        const req = data.request as Record<string, unknown> | undefined
        const nextVersion = typeof pkg?.version === 'string'
          ? pkg.version
          : (typeof req?.version === 'string' ? req.version : undefined)
        return nextVersion ? { nextVersion } : {}
      } catch {
        return {}
      }
    },

    async installHostVersion(version: string) {
      const targetDir = path.join(versionsRoot, version)
      await mkdir(targetDir, { recursive: true })
      const env = buildCommandEnv()
      const baseArgs = ['install', '--no-audit', '--no-fund', '--prefix', targetDir, `cordisx@${version}`]
      try {
        await execFileRunner('npm', baseArgs, { env, timeout: 240_000 })
      } catch (err) {
        if (!isRegistrySyncTargetError(err)) throw err
        await execFileRunner('npm', [...baseArgs, `--registry=${DEFAULT_NPMJS_REGISTRY}`], {
          env,
          timeout: 240_000,
        })
      }
      const binPath = path.join(targetDir, 'node_modules', '.bin', 'cordisx')
      await lstat(binPath)
      const pkgPath = path.join(targetDir, 'node_modules', 'cordisx', 'package.json')
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: unknown }
      if (pkg.version !== version) {
        throw new Error(`Installed cordisx version mismatch: expected ${version}, got ${String(pkg.version ?? '')}`)
      }
      await syncManagedCordisxSymlinks(binPath, { primaryLink, secondaryLinks })
      return { binPath }
    },

    async scheduleServiceRestart(binPath?: string) {
      const env = buildCommandEnv()
      const currentCliEntry = options.currentCliEntry ?? await resolveDefaultCliEntry()
      const nextCliJs = await resolveCliEntryFromBinPath(binPath)
      let primary: { readonly command: string; readonly args: readonly string[] }
      if (nextCliJs) {
        primary = { command: process.execPath, args: [nextCliJs, 'restart', '--mode', 'service'] }
      } else if (binPath) {
        primary = { command: binPath, args: ['restart', '--mode', 'service'] }
      } else if (currentCliEntry === 'cordisx') {
        primary = { command: 'cordisx', args: ['restart', '--mode', 'service'] }
      } else {
        primary = { command: process.execPath, args: [currentCliEntry, 'restart', '--mode', 'service'] }
      }

      const isConcretePrevCli = currentCliEntry !== 'cordisx'
      const fallback = isConcretePrevCli && currentCliEntry !== primary.args[0]
        ? { command: process.execPath, args: [currentCliEntry, 'start', '--mode', 'service'] }
        : undefined

      const payload: DetachedRestartPayload = {
        delayMs,
        logPath: path.join(homeDir, 'mesh', 'last-restart.log'),
        primary,
        ...(fallback ? { fallback } : {}),
      }
      const child = spawnRunner(
        process.execPath,
        ['-e', buildDetachedRestartScript(), JSON.stringify(payload)],
        { stdio: 'ignore', detached: true, env },
      )
      child.unref()
      return true
    },
  }
}
