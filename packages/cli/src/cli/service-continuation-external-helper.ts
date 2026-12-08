import { createHash } from 'node:crypto'
import path from 'node:path'
import type { CordisXSessionState, CordisXTurnProjection } from '../contracts.js'
import type { ContinuationConfiguration } from '../launcher/channel-continuation-config.js'
import { computeSourceVersion, type PlatformContinuationNativeTurn } from '../launcher/platform-continuation-history.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import type { CordisXPlatformContinuationSessionRefV1 } from '../platform-continuation.js'
import type { AnyLocalRuntimeConfig, NativeCliRuntimeConfig } from '../providers/contracts.js'
import type { AcpContinuationHistoryBridge } from '../providers/local-acp-owner.js'
import { acquireNativeCliAcpOwner, type NativeCliAcpSharedOwner } from '../providers/native-cli-acp-provider.js'
import type { ServiceContinuationAcpTargets } from './service-continuation-acp-targets.js'

export function defaultCodexContinuationConfiguration(input: {
  readonly cwd: string
  readonly providerId: string
  readonly model: string
}): ContinuationConfiguration {
  return {
    cwd: input.cwd,
    providerId: input.providerId,
    model: input.model,
    serviceTier: null,
    approvalsReviewer: 'user',
    permissionProfile: null,
    sandbox: { type: 'readOnly', networkAccess: false },
    execution: {
      workMode: 'default',
      approval: 'on-request',
      effort: 'inherit',
      execution: 'read-only',
      networkAccess: false,
    },
  }
}

export function projectionTurnsToContinuationTurns(turns: readonly CordisXTurnProjection[]): {
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly activeOrUncertain: boolean
} {
  let activeOrUncertain = false
  const converted: PlatformContinuationNativeTurn[] = []
  for (const turn of turns) {
    if (turn.state !== 'completed' && turn.state !== 'interrupted' && turn.state !== 'failed') {
      activeOrUncertain = true
    }
    const items: Record<string, unknown>[] = []
    for (const item of turn.items) {
      if (item.kind === 'user-message' && item.text) {
        items.push({ type: 'userMessage', content: [{ type: 'text', text: item.text }] })
      } else if (item.kind === 'assistant-message' && item.text) {
        items.push({ type: 'agentMessage', text: item.text })
      }
    }
    converted.push({
      id: turn.id,
      status: turn.state,
      items,
    })
  }
  return { turns: converted, activeOrUncertain }
}

export interface MultiRuntimeContinuationSnapshot {
  readonly cwd: string
  readonly modelId: string
  readonly status: CordisXSessionState
  readonly hasActiveOrUncertainWork: boolean
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly configFingerprint: string
  readonly eligible: readonly string[]
  readonly codexConfiguration: ContinuationConfiguration
  readonly sourceVersion: string
  readonly extraOmissions?: readonly ('unsupported' | 'attachment' | 'raw-reasoning' | 'encrypted-reasoning')[]
}

const ALL_ELIGIBLE_RUNTIMES = ['codex', 'agy', 'claude-code', 'aiden'] as const

function buildExternalSnapshot(input: {
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly cwd: string
  readonly modelId: string
  readonly status: CordisXSessionState
  readonly hasActiveOrUncertainWork: boolean
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly tag: string
}): MultiRuntimeContinuationSnapshot | undefined {
  if (!input.cwd || !path.isAbsolute(input.cwd) || !input.modelId) return undefined
  const codexConfiguration = defaultCodexContinuationConfiguration({
    cwd: input.cwd,
    providerId: input.source.providerId,
    model: input.modelId,
  })
  const configFingerprint = createHash('sha256')
    .update(JSON.stringify([input.tag, input.source.providerId, input.modelId, input.cwd, ALL_ELIGIBLE_RUNTIMES]))
    .digest('hex')
  const sourceVersion = computeSourceVersion({
    session: input.source,
    status: input.status,
    cwd: input.cwd,
    modelId: input.modelId,
    configFingerprint,
    turns: input.turns,
  })
  return {
    cwd: input.cwd,
    modelId: input.modelId,
    status: input.status,
    hasActiveOrUncertainWork: input.hasActiveOrUncertainWork,
    turns: input.turns,
    configFingerprint,
    eligible: ALL_ELIGIBLE_RUNTIMES,
    codexConfiguration,
    sourceVersion,
    extraOmissions: ['unsupported', 'attachment', 'raw-reasoning', 'encrypted-reasoning'],
  }
}

export async function readMultiRuntimeContinuationSource(input: {
  readonly source: CordisXPlatformContinuationSessionRefV1
  readonly acpOwners: ServiceContinuationAcpTargets
  readonly nativeCliOwners: ServiceContinuationNativeCliTargets
  readonly localHistory: LocalMultiRuntimeHistoryCatalog | undefined
  readonly inspectAcpWebSource?: (
    source: CordisXPlatformContinuationSessionRefV1,
    model: string,
  ) => Promise<string | undefined>
}): Promise<MultiRuntimeContinuationSnapshot | undefined> {
  const { source, acpOwners, nativeCliOwners, localHistory, inspectAcpWebSource } = input

  // 1. Live NativeCliAcpProvider session (`claude-code-local` or `acp-aiden`)
  const nativeCliRoute = nativeCliOwners.get(source.providerId)
  if (nativeCliRoute && inspectAcpWebSource) {
    await nativeCliRoute.owner.ensureLoaded()
    const record = nativeCliRoute.owner.record(source.remoteSessionId)
    if (record && await inspectAcpWebSource(source, record.model)) {
      const turns: PlatformContinuationNativeTurn[] = record.turns.map(t => ({
        id: t.id,
        status: t.state,
        items: [
          ...(t.inputText ? [{ type: 'userMessage', content: [{ type: 'text', text: t.inputText }] }] : []),
          ...(t.outputText ? [{ type: 'agentMessage', text: t.outputText }] : []),
        ],
      }))
      const busy = record.state !== 'ready'
        || record.turns.some(t => t.state !== 'completed' && t.state !== 'interrupted' && t.state !== 'failed')
      return buildExternalSnapshot({
        source,
        cwd: record.cwd,
        modelId: record.model,
        status: record.state === 'ready' ? 'active' : 'unknown',
        hasActiveOrUncertainWork: busy,
        turns,
        tag: `native-cli:${nativeCliRoute.runtime}`,
      })
    }
  }

  // 2. Live LocalAcpProvider session (`agy-local`, `acp-agy-*`, `acp-dsh-*`)
  const acpRoute = acpOwners.get(source.providerId)
  if (acpRoute && inspectAcpWebSource) {
    const record = acpRoute.owner.runtime.record(source.remoteSessionId)
    if (record && await inspectAcpWebSource(source, record.model)) {
      const rows = Object.values(acpRoute.owner.store.snapshot().externalTurns ?? {}).filter(
        row => row.sessionId === source.remoteSessionId,
      )
      const turns: PlatformContinuationNativeTurn[] = rows.map(row => ({
        id: row.id,
        status: row.state,
        items: [
          ...(row.inputText ? [{ type: 'userMessage', content: [{ type: 'text', text: row.inputText }] }] : []),
          ...(row.text ? [{ type: 'agentMessage', text: row.text }] : []),
        ],
      }))
      const busy = record.state !== 'ready'
        || !acpRoute.owner.runtime.idle(source.remoteSessionId)
        || rows.some(row => row.state !== 'completed' && row.state !== 'failed')
      return buildExternalSnapshot({
        source,
        cwd: record.cwd,
        modelId: record.model,
        status: record.state === 'ready' ? 'active' : 'unknown',
        hasActiveOrUncertainWork: busy,
        turns,
        tag: `local-acp:${acpRoute.runtime}`,
      })
    }
  }

  // 3. Local multi-runtime transcript catalog (historical Codex, Antigravity, Claude Code, Aiden)
  if (localHistory) {
    const raw = await localHistory.read({ session: source, limit: 40 }).catch(() => undefined)
    if (raw?.ok) {
      const converted = projectionTurnsToContinuationTurns(raw.value.turns)
      return buildExternalSnapshot({
        source,
        cwd: raw.value.cwd,
        modelId: raw.value.model.modelId,
        status: raw.value.state === 'archived' ? 'archived' : 'active',
        hasActiveOrUncertainWork: converted.activeOrUncertain,
        turns: converted.turns,
        tag: `local-history:${raw.value.runtimeId ?? 'codex'}`,
      })
    }
  }

  return undefined
}

export interface NativeCliContinuationTarget {
  readonly config: NativeCliRuntimeConfig
  readonly runtime: 'claude-code' | 'aiden'
  readonly serviceId: string
  readonly owner: NativeCliAcpSharedOwner
  readonly release: () => Promise<void>
  readonly detach: () => void
}

export class ServiceContinuationNativeCliTargets {
  private readonly targets = new Map<string, NativeCliContinuationTarget>()
  private tail: Promise<void> = Promise.resolve()
  private closed = false

  get(providerId: string): NativeCliContinuationTarget | undefined {
    return this.closed ? undefined : this.targets.get(providerId)
  }

  sync(
    configurations: readonly AnyLocalRuntimeConfig[],
    env: NodeJS.ProcessEnv,
    bridge: (id: string) => AcpContinuationHistoryBridge,
  ): Promise<void> {
    const run = this.tail.then(async () => {
      if (this.closed) return
      const eligible = configurations.filter(
        (cfg): cfg is NativeCliRuntimeConfig => cfg.kind === 'native-cli-acp',
      )
      for (const [id, target] of this.targets) {
        if (eligible.some(cfg => cfg.id === id && cfg.stateDirectory === target.config.stateDirectory)) {
          continue
        }
        this.targets.delete(id)
        target.detach()
        await target.release()
      }
      for (const config of eligible) {
        if (this.closed || this.targets.has(config.id)) continue
        const runtime: 'claude-code' | 'aiden' = config.runtime === 'aiden' ? 'aiden' : 'claude-code'
        const serviceId = config.serviceId ?? (runtime === 'aiden' ? 'native:aiden' : 'native:claude-code')
        const lease = await acquireNativeCliAcpOwner(config, env)
        if (this.closed) {
          await lease.release()
          return
        }
        const detach = lease.owner.setContinuationBridge(bridge(config.id))
        this.targets.set(config.id, {
          config,
          runtime,
          serviceId,
          owner: lease.owner,
          release: lease.release,
          detach,
        })
      }
    })
    this.tail = run.catch(() => undefined)
    return run
  }

  async close(): Promise<void> {
    this.closed = true
    await this.tail
    for (const target of this.targets.values()) {
      target.detach()
      await target.release()
    }
    this.targets.clear()
  }
}
