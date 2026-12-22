import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CordisXSessionSummary } from '../contracts.js'
import {
  type ChannelExternalRuntime,
  channelExternalRuntimeLabel,
  parseChannelExternalRecords,
} from '../launcher/channel-external-records.js'
import { workspaceBasename } from '../local-history/types.js'
import type { LocalPlatformRuntimeConfig } from './contracts.js'

export interface PersistedLocalAcpScan {
  readonly sessions: readonly CordisXSessionSummary[]
  readonly shadowedAgyNativeIds: ReadonlySet<string>
}

interface ParsedPersistedAcpStore {
  readonly runtime: ChannelExternalRuntime
  readonly ownerProviderId: string
  readonly serviceId?: string
  readonly mtimeIso: string
  readonly records: ReturnType<typeof parseChannelExternalRecords>
}

async function readPersistedAcpStore(root: string, name: string): Promise<ParsedPersistedAcpStore | undefined> {
  const isNativeAgy = name === 'agy'
  const match = isNativeAgy ? undefined : /^(dsh|claude-code|agy)-([a-f0-9]{24})$/u.exec(name)
  if (!isNativeAgy && !match) return undefined
  const runtime: ChannelExternalRuntime = isNativeAgy ? 'agy' : match![1] as ChannelExternalRuntime
  const file = path.join(root, name, 'sessions.json')
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return undefined
    const state: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined
    const row = state as Record<string, unknown>
    if (
      row.contract !== 'cordisx.channel-conversation-store/v1'
      || typeof row.schemaVersion !== 'number' || ![4, 5, 6, 7].includes(row.schemaVersion)
    ) return undefined
    const records = parseChannelExternalRecords(row.externalSessions, row.externalTurns, row.schemaVersion, true)
    const sessions = Object.values(records.externalSessions)
    if (!sessions.length || sessions.some(session => session.runtime !== runtime)) return undefined
    if (isNativeAgy) {
      return {
        runtime,
        ownerProviderId: 'agy-local',
        mtimeIso: stat.mtime.toISOString(),
        records,
      }
    }
    const ids = new Set(sessions.map(session => session.providerId))
    if (ids.size !== 1) return undefined
    const serviceId = sessions[0]!.providerId
    if (!/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(serviceId)) return undefined
    if (createHash('sha256').update(serviceId).digest('hex').slice(0, 24) !== match![2]) return undefined
    return {
      runtime,
      ownerProviderId: `acp-${runtime}-${serviceId}`,
      serviceId,
      mtimeIso: stat.mtime.toISOString(),
      records,
    }
  } catch {
    /* A malformed or unavailable store never becomes an authority. */
    return undefined
  }
}

/** Recover only service identities from Platform-owned stores so history stays readable after a service is removed. */
export async function retainedLocalAcpRuntimes(input: {
  readonly root: string
  readonly configPath: string
}): Promise<LocalPlatformRuntimeConfig[]> {
  const entries = await readdir(input.root, { withFileTypes: true }).catch(() => [])
  const retained: LocalPlatformRuntimeConfig[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'agy') continue
    const parsed = await readPersistedAcpStore(input.root, entry.name)
    if (!parsed?.serviceId) continue
    retained.push({
      id: parsed.ownerProviderId,
      displayName: channelExternalRuntimeLabel(parsed.runtime),
      kind: 'local-acp',
      enabled: true,
      stateDirectory: path.join(input.root, entry.name),
      runtime: parsed.runtime,
      serviceId: parsed.serviceId,
      configPath: input.configPath,
    })
  }
  return retained
}

/** Read Platform-owned ACP sessions from disk so restarts preserve history and suppress shadowed agy-local rows. */
export async function readPersistedLocalAcpSessions(root: string): Promise<PersistedLocalAcpScan> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  const sessions: CordisXSessionSummary[] = []
  const shadowedAgyNativeIds = new Set<string>()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const parsed = await readPersistedAcpStore(root, entry.name)
    if (!parsed) continue
    const titles = new Map<string, string>()
    for (const turn of Object.values(parsed.records.externalTurns)) {
      if (turn.inputText && !titles.has(turn.sessionId)) titles.set(turn.sessionId, turn.inputText)
    }
    const storeSessions = Object.values(parsed.records.externalSessions).reverse()
    for (const session of storeSessions) {
      if (parsed.runtime === 'agy' && session.nativeId) shadowedAgyNativeIds.add(session.nativeId)
      const first = titles.get(session.id)
      const projectName = workspaceBasename(session.cwd)
      sessions.push({
        contract: 'cordisx.platform-session/v1',
        schemaVersion: 1,
        ...(session.effort ? { reasoningEffort: session.effort } : {}),
        ref: { providerId: parsed.ownerProviderId, remoteSessionId: session.id },
        hostId: parsed.ownerProviderId,
        runtimeId: session.runtime,
        runtime: session.runtime,
        runtimeLabel: channelExternalRuntimeLabel(session.runtime),
        model: { providerId: parsed.ownerProviderId, modelId: session.model },
        state: session.state === 'ready' ? 'active' : 'unknown',
        cwd: session.cwd,
        ...(projectName ? { projectName } : {}),
        ...(first ? { title: first.slice(0, 1000) } : {}),
        updatedAt: parsed.mtimeIso,
      })
    }
  }
  sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return { sessions, shadowedAgyNativeIds }
}
