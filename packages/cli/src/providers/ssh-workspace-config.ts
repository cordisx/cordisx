import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import type { LocalCodexProviderConfig } from './contracts.js'

export const SSH_WORKSPACES_FILENAME = 'ssh-workspaces.v1.json'

export interface SshWorkspace {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly hostKey: string
  readonly clientPublicKey: string
  readonly agentSocket?: string
  readonly cwd: string
}

export interface SshWorkspaceEntry {
  readonly label: string
  readonly host: string
  readonly port: number
  readonly user: string
  readonly hostKey: string
  readonly clientPublicKey: string
  readonly agentSocket?: string
  readonly cwd: string
  readonly modelProvider: string
}

export interface SshWorkspacesFile {
  readonly version: 1
  readonly workspaces: readonly SshWorkspaceEntry[]
}

export function sshWorkspacesPath(directory: string): string {
  return path.join(directory, SSH_WORKSPACES_FILENAME)
}

export function toSshWorkspaceEntry(config: LocalCodexProviderConfig): SshWorkspaceEntry {
  const remote = config.remoteWorkspace
  if (!remote) throw invalid()
  return {
    label: config.displayName,
    host: remote.host,
    port: remote.port,
    user: remote.user,
    hostKey: remote.hostKey,
    clientPublicKey: remote.clientPublicKey,
    ...(remote.agentSocket ? { agentSocket: remote.agentSocket } : {}),
    cwd: remote.cwd,
    modelProvider: config.sourceProviderId,
  }
}

const invalid = () => new Error('Invalid Host SSH workspace configuration')

function publicKey(value: unknown): string {
  if (typeof value !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(value)) throw invalid()
  const bytes = Buffer.from(value.slice(12), 'base64')
  if (
    bytes.length !== 51 || bytes.readUInt32BE(0) !== 11 || bytes.toString('ascii', 4, 15) !== 'ssh-ed25519'
    || bytes.readUInt32BE(15) !== 32
  ) throw invalid()
  return value
}

export function parseSshWorkspaces(raw: unknown, directory: string): LocalCodexProviderConfig[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid()
  const { version, workspaces } = raw as Record<string, unknown>
  if (
    version !== 1 || !Array.isArray(workspaces) || workspaces.length > 8
    || Object.keys(raw).some(k => k !== 'version' && k !== 'workspaces')
  ) throw invalid()
  const ids = new Set<string>()
  return workspaces.map((entry: unknown) => {
    if (
      !entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(k =>
        !['label', 'host', 'port', 'user', 'hostKey', 'clientPublicKey', 'agentSocket', 'cwd', 'modelProvider']
          .includes(k)
      )
    ) throw invalid()
    const e = entry as Record<string, unknown>
    const socket = e.agentSocket
    if (
      socket !== undefined && (typeof socket !== 'string' || !path.isAbsolute(socket)
        || socket.length > 1024 || /[\u0000-\u001f\u007f]/u.test(socket))
    ) throw invalid()
    if (
      typeof e.label !== 'string' || !e.label.trim() || e.label.length > 128 || /[\x00-\x1f\x7f]/u.test(e.label)
      || typeof e.host !== 'string' || e.host.length > 253
      || !e.host.split('.').every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part))
      || typeof e.port !== 'number' || !Number.isInteger(e.port) || e.port < 1 || e.port > 65535
      || typeof e.user !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(e.user)
      || typeof e.modelProvider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(e.modelProvider)
      || typeof e.cwd !== 'string' || !path.posix.isAbsolute(e.cwd) || /[\x00-\x1f\x7f]/u.test(e.cwd)
      || path.posix.normalize(e.cwd) !== e.cwd || e.cwd.length > 4096 || e.cwd !== '/' && e.cwd.endsWith('/')
    ) throw invalid()
    const remoteWorkspace = {
      host: e.host.toLowerCase(),
      port: e.port,
      user: e.user,
      cwd: e.cwd,
      hostKey: publicKey(e.hostKey),
      clientPublicKey: publicKey(e.clientPublicKey),
    }
    const id = 'ssh-codex-'
      + createHash('sha256').update(JSON.stringify([remoteWorkspace, e.modelProvider])).digest('hex').slice(0, 32)
    if (ids.has(id)) throw invalid()
    ids.add(id)
    return {
      id,
      kind: 'local-codex',
      sourceProviderId: e.modelProvider,
      codexHome: path.join(directory, id),
      codexExecutable: 'codex',
      enabled: true,
      timeoutMs: 15000,
      displayName: e.label.trim(),
      remoteWorkspace: socket ? { ...remoteWorkspace, agentSocket: socket } : remoteWorkspace,
    }
  })
}

/** Read only the operator-owned profile file. Renderer and plugin requests cannot supply connection parameters. */
export async function readSshWorkspaces(directory: string): Promise<LocalCodexProviderConfig[]> {
  const file = await open(sshWorkspacesPath(directory), constants.O_RDONLY | constants.O_NOFOLLOW)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  if (!file) return []
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() || stat.size > 65536 || (stat.mode & 0o022) !== 0
      || (process.getuid && stat.uid !== process.getuid())
    ) throw invalid()
    return parseSshWorkspaces(JSON.parse(await file.readFile('utf8')), directory)
  } finally {
    await file.close()
  }
}

/** Validate and atomically write the operator-owned SSH workspaces configuration with owner-only permissions. */
export async function writeSshWorkspaces(
  directory: string,
  raw: SshWorkspacesFile,
): Promise<LocalCodexProviderConfig[]> {
  const parsed = parseSshWorkspaces(raw, directory)
  const canonical: SshWorkspacesFile = {
    version: 1,
    workspaces: parsed.map(toSshWorkspaceEntry),
  }
  const serialized = `${JSON.stringify(canonical, null, 2)}\n`
  if (Buffer.byteLength(serialized, 'utf8') > 65536) throw invalid()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const target = sshWorkspacesPath(directory)
  const temp = path.join(directory, `.${SSH_WORKSPACES_FILENAME}.${randomUUID()}.tmp`)
  try {
    await writeFile(temp, serialized, { flag: 'wx', mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return parsed
}
