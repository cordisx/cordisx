import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CONFIG_KEY_PATTERN,
  CONFIG_NAMESPACE_PATTERN,
  type ConfigLayerContext,
  type ConfigLayerData,
  type ConfigLayerProvider,
  LayeredConfigEngine,
  type LayeredConfigNamespaceSpec,
} from './layered-config.js'

const VALID_USER_CONFIG_ACCOUNT_ID = /^(?:local-owner|[A-Za-z0-9_-]{8,64})$/u

interface PlatformNamespaceDocument {
  readonly values: Readonly<Record<string, unknown>>
  readonly lockedKeys?: readonly string[]
  readonly updatedAt?: string
}

interface PlatformConfigStoreFile {
  readonly version: 1
  readonly namespaces: Readonly<Record<string, PlatformNamespaceDocument>>
}

interface UserConfigStoreFile {
  readonly version: 1
  readonly accountId: string
  readonly updatedAt: string
  readonly namespaces: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function writeAtomicPrivateJson(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export function isValidUserConfigAccountId(accountId: string): boolean {
  return VALID_USER_CONFIG_ACCOUNT_ID.test(accountId)
}

/** Atomic `0600` platform-layer config store (`<CORDISX_HOME>/platform-configs.json`). */
export class PlatformConfigLayerStore implements ConfigLayerProvider {
  readonly layer = 'platform' as const
  readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'platform-configs.json')
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readAll(): Promise<Record<string, PlatformNamespaceDocument>> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = asRecord(JSON.parse(raw) as unknown)
      if (!parsed || parsed.version !== 1) return Object.create(null) as Record<string, PlatformNamespaceDocument>
      const namespaces = asRecord(parsed.namespaces)
      if (!namespaces) return Object.create(null) as Record<string, PlatformNamespaceDocument>
      const result: Record<string, PlatformNamespaceDocument> = Object.create(null) as Record<
        string,
        PlatformNamespaceDocument
      >
      for (const [ns, rawEntry] of Object.entries(namespaces)) {
        if (!CONFIG_NAMESPACE_PATTERN.test(ns)) continue
        const entry = asRecord(rawEntry)
        if (!entry) continue
        const values = asRecord(entry.values) ?? {}
        const lockedKeys = Array.isArray(entry.lockedKeys)
          ? [
            ...new Set(
              entry.lockedKeys.filter((k): k is string => typeof k === 'string' && CONFIG_KEY_PATTERN.test(k)),
            ),
          ]
          : undefined
        result[ns] = {
          values: { ...values },
          ...(lockedKeys && lockedKeys.length > 0 ? { lockedKeys } : {}),
          ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
        }
      }
      return result
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return Object.create(null) as Record<string, PlatformNamespaceDocument>
      }
      throw error
    }
  }

  async read(ctx: ConfigLayerContext): Promise<ConfigLayerData | undefined> {
    if (!CONFIG_NAMESPACE_PATTERN.test(ctx.namespace)) return undefined
    const all = await this.readAll()
    const entry = all[ctx.namespace]
    if (!entry) return undefined
    return {
      values: entry.values,
      ...(entry.lockedKeys ? { lockedKeys: entry.lockedKeys } : {}),
    }
  }

  async setNamespace(
    namespace: string,
    patch: {
      readonly values?: Readonly<Record<string, unknown>>
      readonly unsetKeys?: readonly string[]
      readonly lockedKeys?: readonly string[]
    },
  ): Promise<ConfigLayerData> {
    if (!CONFIG_NAMESPACE_PATTERN.test(namespace)) {
      throw new Error(`Invalid config namespace: ${namespace}`)
    }
    return await this.serialized(async () => {
      const all = await this.readAll()
      const current = all[namespace]
      const nextValues: Record<string, unknown> = { ...(current?.values ?? {}) }
      if (patch.values) {
        for (const [k, v] of Object.entries(patch.values)) {
          if (CONFIG_KEY_PATTERN.test(k)) nextValues[k] = v
        }
      }
      if (patch.unsetKeys) {
        for (const k of patch.unsetKeys) {
          delete nextValues[k]
        }
      }
      const nextLockedKeys = patch.lockedKeys !== undefined
        ? [...new Set(patch.lockedKeys.filter(k => CONFIG_KEY_PATTERN.test(k)))].sort()
        : (current?.lockedKeys ?? [])
      const nextEntry: PlatformNamespaceDocument = {
        values: nextValues,
        ...(nextLockedKeys.length > 0 ? { lockedKeys: nextLockedKeys } : {}),
        updatedAt: new Date().toISOString(),
      }
      all[namespace] = nextEntry
      const filePayload: PlatformConfigStoreFile = {
        version: 1,
        namespaces: { ...all },
      }
      await writeAtomicPrivateJson(this.filePath, filePayload)
      return {
        values: nextEntry.values,
        ...(nextEntry.lockedKeys ? { lockedKeys: nextEntry.lockedKeys } : {}),
      }
    })
  }
}

/**
 * Atomic `0600` per-account user-layer config store (`<CORDISX_HOME>/user-configs/<accountId>.json`).
 * Strictly validates `accountId` to prevent path traversal and isolates every account's overrides.
 */
export class UserConfigLayerStore implements ConfigLayerProvider {
  readonly layer = 'user' as const
  readonly rootDir: string
  private readonly writeQueues = new Map<string, Promise<void>>()

  constructor(homeDir: string) {
    this.rootDir = path.join(homeDir, 'user-configs')
  }

  filePathForAccount(accountId: string): string {
    if (!isValidUserConfigAccountId(accountId)) {
      throw new Error(`Invalid accountId for user config store: ${accountId}`)
    }
    const resolved = path.resolve(this.rootDir, `${accountId}.json`)
    const rootWithSep = this.rootDir.endsWith(path.sep) ? this.rootDir : `${this.rootDir}${path.sep}`
    if (!resolved.startsWith(rootWithSep)) {
      throw new Error(`Path traversal rejected for accountId: ${accountId}`)
    }
    return resolved
  }

  private serialized<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(accountId) ?? Promise.resolve()
    const next = prev.then(operation, operation)
    this.writeQueues.set(accountId, next.then(() => undefined, () => undefined))
    return next
  }

  private async readAccountDocument(accountId: string): Promise<Record<string, Record<string, unknown>>> {
    const filePath = this.filePathForAccount(accountId)
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = asRecord(JSON.parse(raw) as unknown)
      if (!parsed || parsed.version !== 1) return Object.create(null) as Record<string, Record<string, unknown>>
      const namespaces = asRecord(parsed.namespaces)
      if (!namespaces) return Object.create(null) as Record<string, Record<string, unknown>>
      const result: Record<string, Record<string, unknown>> = Object.create(null) as Record<
        string,
        Record<string, unknown>
      >
      for (const [ns, rawValues] of Object.entries(namespaces)) {
        if (!CONFIG_NAMESPACE_PATTERN.test(ns)) continue
        const obj = asRecord(rawValues)
        if (!obj) continue
        const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>
        for (const [k, v] of Object.entries(obj)) {
          if (CONFIG_KEY_PATTERN.test(k)) clean[k] = v
        }
        result[ns] = clean
      }
      return result
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return Object.create(null) as Record<string, Record<string, unknown>>
      }
      throw error
    }
  }

  async read(ctx: ConfigLayerContext): Promise<ConfigLayerData | undefined> {
    if (!ctx.accountId || !isValidUserConfigAccountId(ctx.accountId) || !CONFIG_NAMESPACE_PATTERN.test(ctx.namespace)) {
      return undefined
    }
    const namespaces = await this.readAccountDocument(ctx.accountId)
    const values = namespaces[ctx.namespace]
    return values ? { values } : undefined
  }

  async setUserValues(
    accountId: string,
    namespace: string,
    values: Readonly<Record<string, unknown>>,
  ): Promise<ConfigLayerData> {
    const filePath = this.filePathForAccount(accountId)
    if (!CONFIG_NAMESPACE_PATTERN.test(namespace)) {
      throw new Error(`Invalid config namespace: ${namespace}`)
    }
    return await this.serialized(accountId, async () => {
      const namespaces = await this.readAccountDocument(accountId)
      const nextNs: Record<string, unknown> = { ...(namespaces[namespace] ?? {}) }
      for (const [k, v] of Object.entries(values)) {
        if (CONFIG_KEY_PATTERN.test(k)) nextNs[k] = v
      }
      namespaces[namespace] = nextNs
      const payload: UserConfigStoreFile = {
        version: 1,
        accountId,
        updatedAt: new Date().toISOString(),
        namespaces: { ...namespaces },
      }
      await writeAtomicPrivateJson(filePath, payload)
      return { values: nextNs }
    })
  }

  async deleteUserKey(accountId: string, namespace: string, key: string): Promise<boolean> {
    const filePath = this.filePathForAccount(accountId)
    if (!CONFIG_NAMESPACE_PATTERN.test(namespace) || !CONFIG_KEY_PATTERN.test(key)) {
      return false
    }
    return await this.serialized(accountId, async () => {
      const namespaces = await this.readAccountDocument(accountId)
      const currentNs = namespaces[namespace]
      if (!currentNs || !Object.hasOwn(currentNs, key)) return false
      delete currentNs[key]
      if (Object.keys(currentNs).length === 0) {
        delete namespaces[namespace]
      }
      const payload: UserConfigStoreFile = {
        version: 1,
        accountId,
        updatedAt: new Date().toISOString(),
        namespaces: { ...namespaces },
      }
      await writeAtomicPrivateJson(filePath, payload)
      return true
    })
  }
}

export function createHostLayeredConfigSystem(input: {
  readonly homeDir: string
  readonly namespaces?: readonly LayeredConfigNamespaceSpec[]
  readonly teamProvider?: ConfigLayerProvider
}): {
  readonly engine: LayeredConfigEngine
  readonly platformStore: PlatformConfigLayerStore
  readonly userStore: UserConfigLayerStore
} {
  const platformStore = new PlatformConfigLayerStore(input.homeDir)
  const userStore = new UserConfigLayerStore(input.homeDir)
  const engine = new LayeredConfigEngine({
    ...(input.namespaces ? { namespaces: input.namespaces } : {}),
    platformProvider: platformStore,
    ...(input.teamProvider ? { teamProvider: input.teamProvider } : {}),
    userProvider: userStore,
  })
  return { engine, platformStore, userStore }
}
