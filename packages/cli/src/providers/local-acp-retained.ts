import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { channelExternalRuntimeLabel, parseChannelExternalRecords } from '../launcher/channel-external-records.js'
import type { LocalPlatformRuntimeConfig } from './contracts.js'

/** Recover only service identities from Platform-owned stores so history stays readable after a service is removed. */
export async function retainedLocalAcpRuntimes(input: {
  readonly root: string
  readonly configPath: string
}): Promise<LocalPlatformRuntimeConfig[]> {
  const entries = await readdir(input.root, { withFileTypes: true }).catch(() => [])
  const retained: LocalPlatformRuntimeConfig[] = []
  for (const entry of entries) {
    const match = /^(dsh|claude-code|agy)-([a-f0-9]{24})$/u.exec(entry.name)
    if (!entry.isDirectory() || !match) continue
    const runtime = match[1] as 'dsh' | 'claude-code' | 'agy'
    const stateDirectory = path.join(input.root, entry.name)
    const file = path.join(stateDirectory, 'sessions.json')
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) continue
      const state: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (!state || typeof state !== 'object' || Array.isArray(state)) continue
      const row = state as Record<string, unknown>
      if (
        row.contract !== 'cordisx.channel-conversation-store/v1'
        || typeof row.schemaVersion !== 'number' || ![4, 5, 6, 7].includes(row.schemaVersion)
      ) continue
      const records = parseChannelExternalRecords(row.externalSessions, row.externalTurns, row.schemaVersion, true)
      const sessions = Object.values(records.externalSessions)
      if (!sessions.length || sessions.some(session => session.runtime !== runtime)) continue
      const ids = new Set(sessions.map(session => session.providerId))
      if (ids.size !== 1) continue
      const serviceId = sessions[0]!.providerId
      if (!/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(serviceId)) continue
      if (createHash('sha256').update(serviceId).digest('hex').slice(0, 24) !== match[2]) continue
      retained.push({
        id: `acp-${runtime}-${serviceId}`,
        displayName: channelExternalRuntimeLabel(runtime),
        kind: 'local-acp',
        enabled: true,
        stateDirectory,
        runtime,
        serviceId,
        configPath: input.configPath,
      })
    } catch { /* A malformed or unavailable store never becomes an authority. */ }
  }
  return retained
}
