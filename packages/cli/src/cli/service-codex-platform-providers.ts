import { accessSync, constants } from 'node:fs'
import path from 'node:path'
import type { CordisXExternalProviderAvailabilityStatus } from '../capability-availability-contracts.js'
import type { CordisXSessionSummary } from '../contracts.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import { inferLocalProviderRuntimeId } from '../mesh/http-routes-support.js'
import { type MeshInstalledRuntime, type MeshRuntimeId, parseMeshProviderId } from '../mesh/protocol-v1.js'
import type { AnyLocalRuntimeConfig } from '../providers/contracts.js'
import type { ProviderFleet } from '../providers/fleet.js'
import { notifyTaskCreatedCatalogChange } from './service-codex-realtime.js'

const VALID_MESH_RUNTIME_IDS = new Set<MeshRuntimeId>([
  'codex',
  'claude-code',
  'agy',
  'dsh',
  'aiden',
  'cli-proxy-api',
])

const CLI_RUNTIME_BINARIES: readonly { readonly runtime: MeshRuntimeId; readonly binaries: readonly string[] }[] = [
  { runtime: 'codex', binaries: ['codex'] },
  { runtime: 'claude-code', binaries: ['claude'] },
  { runtime: 'agy', binaries: ['agy', 'antigravity'] },
  { runtime: 'aiden', binaries: ['aiden'] },
  { runtime: 'dsh', binaries: ['dsh'] },
]

let cachedPathKey: string | undefined
let cachedPathRuntimes: readonly MeshRuntimeId[] = []

function isExecutableInPath(binaryName: string, pathDirs: readonly string[]): boolean {
  const candidates = process.platform === 'win32'
    ? [binaryName, `${binaryName}.exe`, `${binaryName}.cmd`, `${binaryName}.bat`]
    : [binaryName]
  for (const dir of pathDirs) {
    if (!dir) continue
    for (const candidate of candidates) {
      try {
        accessSync(path.join(dir, candidate), constants.X_OK)
        return true
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return false
}

function detectPathInstalledRuntimes(env: NodeJS.ProcessEnv = process.env): readonly MeshRuntimeId[] {
  const pathValue = env.PATH ?? ''
  if (cachedPathKey === pathValue) return cachedPathRuntimes
  const dirs = pathValue.split(path.delimiter).filter(Boolean)
  const found: MeshRuntimeId[] = []
  for (const spec of CLI_RUNTIME_BINARIES) {
    if (spec.binaries.some(bin => isExecutableInPath(bin, dirs))) {
      found.push(spec.runtime)
    }
  }
  cachedPathKey = pathValue
  cachedPathRuntimes = found
  return found
}

export function resetDetectedPathRuntimesCacheForTests(): void {
  cachedPathKey = undefined
  cachedPathRuntimes = []
}

function displayNameForLocalProvider(providerId: string): string {
  if (providerId === 'openai' || providerId === 'codex') return 'Codex'
  if (providerId === 'claude-code-local' || providerId === 'claude-code') return 'Claude Code'
  if (providerId === 'agy-local' || providerId === 'agy') return 'AGY'
  if (providerId === 'acp-aiden' || providerId === 'aiden-local' || providerId === 'aiden') return 'Aiden'
  if (providerId.startsWith('acp-dsh-')) return 'DSH'
  if (providerId.startsWith('acp-claude-code-')) return 'Claude Code'
  if (providerId.startsWith('acp-agy-')) return 'AGY'
  return providerId
}

/**
 * Collect all active/available provider statuses for `createServiceCodexPlatform`,
 * merging live `ProviderFleet` statuses, ready local ACP runtimes, and discovered
 * local-history providers so cold remote Mesh nodes always advertise real providers.
 */
export function collectServicePlatformProviderStatuses(input: {
  readonly closed: boolean
  readonly fleet: ProviderFleet | undefined
  readonly localRuntimeConfigs: readonly AnyLocalRuntimeConfig[]
  readonly localHistory: LocalMultiRuntimeHistoryCatalog | undefined
}): readonly CordisXExternalProviderAvailabilityStatus[] {
  if (input.closed) return []
  const byId = new Map<string, CordisXExternalProviderAvailabilityStatus>()

  for (const status of input.fleet?.providerStatuses() ?? []) {
    byId.set(status.providerId, status)
  }

  for (const local of input.localRuntimeConfigs) {
    if (!byId.has(local.id)) {
      byId.set(local.id, {
        providerId: local.id,
        displayName: local.displayName || displayNameForLocalProvider(local.id),
        state: 'ready',
      })
    }
  }

  for (const providerId of input.localHistory?.knownProviderIdsSync() ?? []) {
    if (parseMeshProviderId(providerId) !== null) continue
    const existing = byId.get(providerId)
    if (!existing) {
      byId.set(providerId, {
        providerId,
        displayName: displayNameForLocalProvider(providerId),
        state: 'ready',
      })
    }
  }

  return [...byId.values()].sort((left, right) => left.providerId.localeCompare(right.providerId))
}

/**
 * Derives `MeshInstalledRuntime[]` for Mesh gossip heartbeats from active local providers,
 * local-history runtimes, and PATH-detected runtime CLIs.
 */
export function detectLocalMeshInstalledRuntimes(input: {
  readonly providerStatuses?: readonly { readonly providerId: string; readonly state: string }[]
  readonly localHistory?: LocalMultiRuntimeHistoryCatalog | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly cordisxVersion?: string
  readonly scanPath?: boolean
}): readonly MeshInstalledRuntime[] {
  const versionLabel = input.cordisxVersion?.trim() || 'local'
  const byRuntime = new Map<MeshRuntimeId, MeshInstalledRuntime>()

  const recordProvider = (providerId: string, available: boolean) => {
    if (parseMeshProviderId(providerId) !== null) return
    const inferred = inferLocalProviderRuntimeId(providerId) as MeshRuntimeId
    if (!VALID_MESH_RUNTIME_IDS.has(inferred)) return
    const existing = byRuntime.get(inferred)
    if (!existing || (!existing.available && available)) {
      byRuntime.set(inferred, { runtime: inferred, version: versionLabel, available })
    }
  }

  for (const status of input.providerStatuses ?? []) {
    recordProvider(status.providerId, status.state === 'ready')
  }
  for (const providerId of input.localHistory?.knownProviderIdsSync() ?? []) {
    recordProvider(providerId, true)
  }
  if (input.scanPath !== false) {
    for (const runtime of detectPathInstalledRuntimes(input.env)) {
      if (!byRuntime.has(runtime)) {
        byRuntime.set(runtime, { runtime, version: versionLabel, available: true })
      }
    }
  }

  return [...byRuntime.values()].sort((a, b) => a.runtime.localeCompare(b.runtime))
}

export class ServicePlatformFleetListeners {
  private readonly listeners = new Set<(fleet: ProviderFleet) => Promise<void> | void>()

  subscribe(listener: (fleet: ProviderFleet) => Promise<void> | void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async notify(fleet: ProviderFleet): Promise<void> {
    if (this.listeners.size === 0) return
    await Promise.allSettled([...this.listeners].map(async listener => {
      await listener(fleet)
    }))
  }

  clear(): void {
    this.listeners.clear()
  }
}

export class RecentLiveSummaryStore {
  private readonly items = new Map<string, CordisXSessionSummary>()

  constructor(private readonly realtimeHub?: SessionRealtimeHub) {}

  remember(summary: CordisXSessionSummary, notifyCreated = false): void {
    this.realtimeHub?.rememberSessionProvider(summary.ref.remoteSessionId, summary.ref.providerId)
    if (notifyCreated) notifyTaskCreatedCatalogChange(this.realtimeHub, summary)
    const key = `${summary.ref.providerId}\0${summary.ref.remoteSessionId}`
    this.items.delete(key)
    this.items.set(key, {
      ...summary,
      ...(summary.updatedAt ? {} : { updatedAt: new Date().toISOString() }),
    })
    if (this.items.size > 128) {
      this.items.delete(this.items.keys().next().value!)
    }
  }

  values(): IterableIterator<CordisXSessionSummary> {
    return this.items.values()
  }
}

export const SERVICE_CODEX_NATIVE_METHODS = new Set([
  'thread/list',
  'thread/read',
  'thread/settings/update',
  'thread/start',
  'thread/fork',
  'thread/resume',
  'thread/archive',
  'thread/unarchive',
  'thread/delete',
  'thread/name/set',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
])
