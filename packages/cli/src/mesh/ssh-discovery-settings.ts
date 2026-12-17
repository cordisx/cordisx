import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const SSH_DISCOVERY_MAX_PROBE_PORTS = 32

const PORT_TOKEN_RE = /^\d{1,5}$/u

export interface SshDiscoverySettings {
  readonly probePorts: readonly number[]
  readonly updatedAt?: string
}

interface StoredSshDiscoverySettingsDocument {
  readonly version: 1
  readonly probePorts: readonly number[]
  readonly updatedAt: string
}

export type ParseProbePortsResult =
  | { readonly ok: true; readonly ports: readonly number[] }
  | { readonly ok: false; readonly message: string }

function parseSinglePortToken(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= 65_535 ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!PORT_TOKEN_RE.test(trimmed)) return null
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : null
  }
  return null
}

/**
 * Strictly parse and deduplicate user-supplied custom CordisX probe ports.
 * Accepts an array of port numbers/strings or a delimiter-separated string
 * (commas, spaces, semicolons, or CJK commas).
 */
export function parseSshProbePortsInput(raw: unknown): ParseProbePortsResult {
  let rawItems: unknown[]
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, ports: [] }
  }
  if (Array.isArray(raw)) {
    rawItems = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, ports: [] }
    rawItems = trimmed.split(/[\s,;，、]+/u).filter(Boolean)
  } else if (typeof raw === 'number') {
    rawItems = [raw]
  } else {
    return { ok: false, message: 'probePorts must be an array of TCP port numbers (1-65535)' }
  }

  const ports: number[] = []
  const seen = new Set<number>()
  for (const item of rawItems) {
    if (typeof item === 'string' && !item.trim()) continue
    const port = parseSinglePortToken(item)
    if (port === null) {
      return {
        ok: false,
        message: `Invalid TCP port "${String(item)}" (expected integer between 1 and 65535)`,
      }
    }
    if (!seen.has(port)) {
      seen.add(port)
      ports.push(port)
      if (ports.length > SSH_DISCOVERY_MAX_PROBE_PORTS) {
        return {
          ok: false,
          message: `At most ${SSH_DISCOVERY_MAX_PROBE_PORTS} custom probe ports may be configured`,
        }
      }
    }
  }
  return { ok: true, ports }
}

/**
 * Leniently sanitize probe ports loaded from persisted disk state or internal callers.
 */
export function sanitizeSshProbePorts(raw: unknown): readonly number[] {
  if (!Array.isArray(raw)) return []
  const ports: number[] = []
  const seen = new Set<number>()
  for (const item of raw) {
    const port = parseSinglePortToken(item)
    if (port !== null && !seen.has(port)) {
      seen.add(port)
      ports.push(port)
      if (ports.length >= SSH_DISCOVERY_MAX_PROBE_PORTS) break
    }
  }
  return ports
}

/**
 * Atomic 0600 store (`<CORDISX_HOME>/mesh/ssh-discovery-settings.json`)
 * persisting user-configured custom CordisX service ports for SSH auto-discovery.
 */
export class MeshSshDiscoverySettingsStore {
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(readonly homeDir: string) {
    this.filePath = path.join(homeDir, 'mesh', 'ssh-discovery-settings.json')
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async load(): Promise<SshDiscoverySettings> {
    return await this.serialized(async () => {
      try {
        const raw = await readFile(this.filePath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<StoredSshDiscoverySettingsDocument>
        if (!parsed || typeof parsed !== 'object') {
          return { probePorts: [] }
        }
        return {
          probePorts: sanitizeSshProbePorts(parsed.probePorts),
          ...(typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim()
            ? { updatedAt: parsed.updatedAt.trim() }
            : {}),
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { probePorts: [] }
        }
        return { probePorts: [] }
      }
    })
  }

  async save(probePorts: readonly number[]): Promise<SshDiscoverySettings> {
    const parsed = parseSshProbePortsInput(probePorts)
    if (!parsed.ok) {
      throw new Error(parsed.message)
    }
    return await this.serialized(async () => {
      const updatedAt = new Date().toISOString()
      const doc: StoredSshDiscoverySettingsDocument = {
        version: 1,
        probePorts: parsed.ports,
        updatedAt,
      }
      const dir = path.dirname(this.filePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700).catch(() => undefined)
      const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
      try {
        await writeFile(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await chmod(tmpPath, 0o600).catch(() => undefined)
        await rename(tmpPath, this.filePath)
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined)
        throw error
      }
      return {
        probePorts: parsed.ports,
        updatedAt,
      }
    })
  }
}
