import { createHash } from 'node:crypto'
import path from 'node:path'
import type { NativeBridgeMethod } from '../launcher/native-submission-control-server.js'
import { computeSourceVersion, type PlatformContinuationNativeTurn } from '../launcher/platform-continuation-history.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import type { CordisXPlatformContinuationSessionRefV1 } from '../platform-continuation.js'
import type { CordisXSessionState } from '../platform-contracts.js'
import type { ServicePlatformContinuationAuthority } from './service-codex-platform-continuation.js'
import { projectionTurnsToContinuationTurns } from './service-continuation-external-helper.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseThreadStatus(value: unknown): {
  readonly status: CordisXSessionState
  readonly activeOrUncertain: boolean
} {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return { status: 'unknown', activeOrUncertain: true }
  }
  if (value.type === 'idle' || value.type === 'notLoaded') {
    return { status: 'active', activeOrUncertain: false }
  }
  if (value.type === 'active') {
    return { status: 'active', activeOrUncertain: true }
  }
  return { status: 'unknown', activeOrUncertain: true }
}

function parseCodexTurns(value: unknown): {
  readonly turns: readonly PlatformContinuationNativeTurn[]
  readonly activeOrUncertain: boolean
} | undefined {
  if (!Array.isArray(value)) return undefined
  let activeOrUncertain = false
  const turns: PlatformContinuationNativeTurn[] = []
  for (const rawTurn of value) {
    const turn = isRecord(rawTurn) ? rawTurn : undefined
    if (!turn) return undefined
    const status = typeof turn.status === 'string' ? turn.status : undefined
    if (status !== 'completed' && status !== 'interrupted' && status !== 'failed') {
      activeOrUncertain = true
    }
    const items = Array.isArray(turn.items) ? turn.items : []
    turns.push({
      ...(typeof turn.id === 'string' ? { id: turn.id } : {}),
      ...(status ? { status } : {}),
      items,
    })
  }
  return { turns, activeOrUncertain }
}

export function createContinuationCodexReader(input: {
  backendInstance: () => string | undefined
  nativeRequest: (method: NativeBridgeMethod, params: Readonly<Record<string, unknown>>) => Promise<unknown>
  authority: Pick<ServicePlatformContinuationAuthority, 'inspectCodexSourceConfiguration'>
  localHistory?: LocalMultiRuntimeHistoryCatalog | undefined
}, isClosed: () => boolean) {
  return async (
    source: CordisXPlatformContinuationSessionRefV1,
  ): Promise<
    | {
      readonly thread: Record<string, unknown>
      readonly cwd: string
      readonly modelId: string
      readonly status: CordisXSessionState
      readonly hasActiveOrUncertainWork: boolean
      readonly turns: readonly PlatformContinuationNativeTurn[]
      readonly configFingerprint: string
      readonly eligible: readonly string[]
      readonly codexConfiguration?: import('../launcher/channel-continuation-config.js').ContinuationConfiguration
      readonly sourceVersion: string
    }
    | undefined
  > => {
    if (isClosed()) return undefined
    const preferRaw = input.localHistory?.shouldPreferRawRead(source) === true
    const beforeInstance = input.backendInstance()
    let rawResponse: unknown
    try {
      rawResponse = await input.nativeRequest('thread/read', {
        threadId: source.remoteSessionId,
        includeTurns: !preferRaw,
      })
    } catch {
      return undefined
    }
    const afterInstance = input.backendInstance()
    if (!beforeInstance || beforeInstance !== afterInstance) {
      return undefined
    }

    const thread = isRecord(rawResponse) && isRecord(rawResponse.thread) ? rawResponse.thread : undefined
    if (
      !thread
      || thread.id !== source.remoteSessionId
      || thread.modelProvider !== source.providerId
      || typeof thread.cwd !== 'string'
      || !path.isAbsolute(thread.cwd)
      || typeof thread.model !== 'string'
      || !thread.model
    ) {
      return undefined
    }

    let parsedTurns = preferRaw ? undefined : parseCodexTurns(thread.turns)
    if (!parsedTurns && input.localHistory) {
      const rawTail = await input.localHistory.read({ session: source, limit: 40 }).catch(() => undefined)
      if (rawTail?.ok) {
        parsedTurns = projectionTurnsToContinuationTurns(rawTail.value.turns)
      }
    }
    if (!parsedTurns) return undefined
    const parsedStatus = parseThreadStatus(thread.status)
    const status: CordisXSessionState = thread.archived === true ? 'archived' : parsedStatus.status
    const hasActiveOrUncertainWork = parsedStatus.activeOrUncertain || parsedTurns.activeOrUncertain

    const proof = await input.authority.inspectCodexSourceConfiguration(source.remoteSessionId, thread)
    const eligible = [
      ...(proof?.compatibleWithAgy ? ['agy', 'aiden'] : []),
      ...(proof?.compatibleWithClaudeHistoryOnly ? ['claude-code'] : []),
      ...(proof?.codexConfiguration ? ['codex'] : []),
    ]
    const configFingerprint = eligible.length && proof?.configFingerprint.trim()
      ? createHash('sha256').update(JSON.stringify([proof.configFingerprint, eligible])).digest('hex')
      : ''

    const sourceVersion = computeSourceVersion({
      session: source,
      status,
      cwd: thread.cwd,
      modelId: thread.model,
      configFingerprint,
      turns: parsedTurns.turns,
    })

    return {
      thread,
      cwd: thread.cwd,
      modelId: thread.model,
      status,
      hasActiveOrUncertainWork,
      turns: parsedTurns.turns,
      configFingerprint,
      eligible,
      ...(proof?.codexConfiguration ? { codexConfiguration: proof.codexConfiguration } : {}),
      sourceVersion,
    }
  }
}
