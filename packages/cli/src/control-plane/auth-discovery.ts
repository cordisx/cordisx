import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { processIdentityStatus, processStartIdentity } from '../cli/supervisor-state.js'

export interface ControlPlaneServerRecord {
  readonly version: 1
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly pid: number
  readonly processStartedAt: string
  readonly generation: string
  readonly baseUrl: string
  readonly tokenFile: string
}

export interface DiscoveredControlPlaneEndpoint {
  readonly baseUrl: string
  readonly token: string
  readonly record: ControlPlaneServerRecord
}

const TOKEN_PATTERN = /^cpx_[0-9a-f]{64}$/u

export function controlPlaneRuntimeDir(homeDir: string, appId: string, profileId: string): string {
  return path.join(path.resolve(homeDir), 'run', 'control-plane', appId, profileId)
}

export function controlPlanePaths(homeDir: string, appId: string, profileId: string) {
  const directory = controlPlaneRuntimeDir(homeDir, appId, profileId)
  return {
    directory,
    tokenFile: path.join(directory, 'access-token'),
    serverFile: path.join(directory, 'server.json'),
  }
}

async function assertPrivateFileOrDirectory(target: string, expectedType: 'file' | 'directory'): Promise<void> {
  const stats = await lstat(target)
  if (stats.isSymbolicLink()) {
    throw new Error(`Control plane path must not be a symlink: ${target}`)
  }
  if (expectedType === 'directory' && !stats.isDirectory()) {
    throw new Error(`Control plane runtime directory is invalid: ${target}`)
  }
  if (expectedType === 'file' && !stats.isFile()) {
    throw new Error(`Control plane file is invalid: ${target}`)
  }
  if (process.platform !== 'win32') {
    const uid = process.getuid?.()
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`Control plane path is not owned by the current user: ${target}`)
    }
    if ((stats.mode & 0o077) !== 0) {
      throw new Error(`Control plane path has group/other permissions: ${target}`)
    }
  }
}

export async function ensureOwnerControlPlaneToken(
  homeDir: string,
  appId: string,
  profileId: string,
): Promise<
  { readonly directory: string; readonly tokenFile: string; readonly serverFile: string; readonly token: string }
> {
  const paths = controlPlanePaths(homeDir, appId, profileId)
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(paths.directory, 0o700).catch(() => undefined)
  }
  await assertPrivateFileOrDirectory(paths.directory, 'directory')

  let token: string | undefined
  try {
    await assertPrivateFileOrDirectory(paths.tokenFile, 'file')
    const existing = (await readFile(paths.tokenFile, 'utf8')).trim()
    if (TOKEN_PATTERN.test(existing)) token = existing
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      await rm(paths.tokenFile, { force: true }).catch(() => undefined)
    }
  }

  if (!token) {
    token = `cpx_${randomBytes(32).toString('hex')}`
    const temp = `${paths.tokenFile}.${process.pid}.tmp`
    await writeFile(temp, `${token}\n`, { mode: 0o600 })
    await rename(temp, paths.tokenFile)
    if (process.platform !== 'win32') {
      await chmod(paths.tokenFile, 0o600)
    }
    await assertPrivateFileOrDirectory(paths.tokenFile, 'file')
  }

  return { ...paths, token }
}

export async function publishControlPlaneServerRecord(input: {
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly generation: string
  readonly baseUrl: string
  readonly tokenFile: string
}): Promise<ControlPlaneServerRecord> {
  const paths = controlPlanePaths(input.homeDir, input.appId, input.profileId)
  const startedAt = (await processStartIdentity(process.pid)) ?? new Date().toISOString()
  const record: ControlPlaneServerRecord = {
    version: 1,
    appId: input.appId,
    profileId: input.profileId,
    configPath: path.resolve(input.configPath),
    pid: process.pid,
    processStartedAt: startedAt,
    generation: input.generation,
    baseUrl: input.baseUrl,
    tokenFile: input.tokenFile,
  }
  const temp = `${paths.serverFile}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, paths.serverFile)
  if (process.platform !== 'win32') {
    await chmod(paths.serverFile, 0o600)
  }
  return record
}

export async function removeControlPlaneServerRecord(
  homeDir: string,
  appId: string,
  profileId: string,
  generation: string,
): Promise<void> {
  const paths = controlPlanePaths(homeDir, appId, profileId)
  try {
    const raw = JSON.parse(await readFile(paths.serverFile, 'utf8')) as Partial<ControlPlaneServerRecord>
    if (raw.generation === generation) {
      await rm(paths.serverFile, { force: true })
    }
  } catch {
    // Already removed or replaced by a newer owner generation.
  }
}

export function verifyControlPlaneBearerToken(authorizationHeader: string | undefined, expectedToken: string): boolean {
  if (!authorizationHeader || !TOKEN_PATTERN.test(expectedToken)) return false
  const match = /^Bearer\s+(\S+)$/u.exec(authorizationHeader.trim())
  if (!match?.[1]) return false
  const supplied = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

export function isLoopbackControlPlaneUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
  } catch {
    return false
  }
}

export async function discoverControlPlaneEndpoint(input: {
  readonly homeDir: string
  readonly configPath: string
  readonly appId: string
  readonly profileId: string
  readonly skipProcessIdentityCheck?: boolean
}): Promise<DiscoveredControlPlaneEndpoint | undefined> {
  const paths = controlPlanePaths(input.homeDir, input.appId, input.profileId)
  try {
    await assertPrivateFileOrDirectory(paths.directory, 'directory')
    await assertPrivateFileOrDirectory(paths.serverFile, 'file')
    const raw = JSON.parse(await readFile(paths.serverFile, 'utf8')) as Partial<ControlPlaneServerRecord>
    if (
      raw.version !== 1
      || raw.appId !== input.appId
      || raw.profileId !== input.profileId
      || typeof raw.configPath !== 'string'
      || path.resolve(raw.configPath) !== path.resolve(input.configPath)
      || typeof raw.pid !== 'number'
      || typeof raw.processStartedAt !== 'string'
      || typeof raw.generation !== 'string'
      || typeof raw.baseUrl !== 'string'
      || !isLoopbackControlPlaneUrl(raw.baseUrl)
      || typeof raw.tokenFile !== 'string'
      || path.resolve(raw.tokenFile) !== path.resolve(paths.tokenFile)
    ) {
      return undefined
    }
    if (!input.skipProcessIdentityCheck) {
      const alive = await processIdentityStatus(raw.pid, raw.processStartedAt)
      if (alive !== 'alive') return undefined
    }
    await assertPrivateFileOrDirectory(paths.tokenFile, 'file')
    const token = (await readFile(paths.tokenFile, 'utf8')).trim()
    if (!TOKEN_PATTERN.test(token)) return undefined
    return {
      baseUrl: raw.baseUrl,
      token,
      record: raw as ControlPlaneServerRecord,
    }
  } catch {
    return undefined
  }
}
