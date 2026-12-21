import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { publishFileExclusive } from '../launcher/exclusive-file-publish.js'
import {
  type CordisXCreationSettings,
  type CordisXCreationSettingsV1,
  type HostMcpReviewEntry,
  validCreationSettings,
} from '../platform-creation-settings.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import { configuredServers, confirmedToolRestrictions } from './local-creation-settings.js'

const prefix = 'cordisx_restricted_v1_'
type Policy = {
  version: 1
  marker: string
  provider: string
  cwd: string
  settings: CordisXCreationSettingsV1
  preexisting?: string[]
  baseline: { name: string; tools: string[]; transport: HostMcpReviewEntry['transport'] }[]
}
type Metadata = { id?: unknown; threadSource?: unknown; modelProvider?: unknown; cwd?: unknown }
const unavailable = () => Error('The session MCP policy cannot be verified')

async function durableCreate(file: string, value: unknown) {
  const directory = path.dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const ownerDirectory = await open(path.dirname(directory), 'r')
  try {
    await ownerDirectory.sync()
  } finally {
    await ownerDirectory.close()
  }
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = await open(temp, 'wx', 0o600)
  try {
    try {
      await fd.writeFile(JSON.stringify(value))
      await fd.sync()
    } finally {
      await fd.close()
    }
    await publishFileExclusive(temp, file, 0o600, { sync: true })
    const parent = await open(directory, 'r')
    try {
      await parent.sync()
    } finally {
      await parent.close()
    }
  } finally {
    await unlink(temp).catch(() => {})
  }
}
async function readOptional(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const markPattern = /^cordisx_restricted_v1_[0-9a-f]{32}$/u

// Preserve positive evidence of older sessions if a later runtime loses source metadata.
// Only opaque ID hashes survive the scan. An incomplete scan cannot authorize creation.
export async function existingSessions(rpc: CodexAppServerRpc, provider: string) {
  const ids = new Set<string>()
  for (const catalog of ['active', 'archived', 'loaded'] as const) {
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const loaded = catalog === 'loaded'
      const page = await rpc.request<{ data?: unknown[]; nextCursor?: unknown }>(
        loaded ? 'thread/loaded/list' : 'thread/list',
        {
          ...(!loaded ? { archived: catalog === 'archived', modelProviders: [provider] } : {}),
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
      )
      if (
        !Array.isArray(page.data) || page.data.length > 100 || ids.size + page.data.length > 100_000
        || cursors.size >= 1000
      ) throw unavailable()
      for (const item of page.data) {
        const id = loaded ? item : (item as Metadata | null)?.id
        if (typeof id !== 'string' || !id) throw unavailable()
        if (!ids.has(hash(id)) && loaded) {
          const { thread } = await rpc.request<{ thread?: Metadata }>('thread/read', {
            threadId: id,
            includeTurns: false,
          })
          if (thread?.id !== id || typeof thread.modelProvider !== 'string') throw unavailable()
          if (thread.modelProvider !== provider) continue
        }
        ids.add(hash(id))
      }
      if (page.nextCursor == null) break
      if (typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)) throw unavailable()
      cursor = page.nextCursor
      cursors.add(cursor)
    } while (cursor)
  }
  return [...ids]
}
export class SessionMcpPolicies {
  private readonly dir: string
  constructor(home: string, private readonly provider: string) {
    this.dir = path.join(home, 'cordisx-session-mcp.v1')
  }
  private binding(threadId: string) {
    return path.join(
      this.dir,
      createHash('sha256').update(JSON.stringify([this.provider, threadId])).digest('hex') + '.json',
    )
  }
  async prepare(
    cwd: string,
    settings: CordisXCreationSettings,
    disabled: readonly string[],
    catalog: readonly HostMcpReviewEntry[],
    preexisting: string[],
  ) {
    if (!settings.disableMcp && !settings.disableTools) return
    const marker = prefix + randomUUID().replaceAll('-', '')
    const policy: Policy = {
      version: 1,
      marker,
      provider: this.provider,
      cwd,
      settings: {
        contract: 'cordisx.platform-creation-settings/v1',
        schemaVersion: 1,
        ...(disabled.length ? { disableMcp: [...disabled] } : {}),
        ...(settings.disableTools ? { disableTools: settings.disableTools } : {}),
      },
      baseline: catalog.filter(s => settings.disableTools?.some(rule => rule.server === s.name)).map(s => ({
        name: s.name,
        tools: [...s.tools],
        transport: s.transport,
      })),
    }
    if (!validCreationSettings(policy.settings)) throw unavailable()
    await durableCreate(path.join(this.dir, 'policy-' + marker + '.json'), policy)
    await durableCreate(this.pending(marker), { version: 1, marker, provider: this.provider, preexisting })
    return marker
  }
  private pending(marker: string) {
    return path.join(this.dir, 'pending', marker + '.json')
  }
  private async removePending(marker: string) {
    if (!markPattern.test(marker)) throw unavailable()
    try {
      await unlink(this.pending(marker))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const fd = await open(path.join(this.dir, 'pending'), 'r')
    try {
      await fd.sync()
    } finally {
      await fd.close()
    }
  }
  async cancelBeforeDispatch(marker: string) {
    await this.removePending(marker)
    await unlink(path.join(this.dir, 'policy-' + marker + '.json'))
  }
  private async pendingFiles() {
    return await readdir(path.join(this.dir, 'pending')).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  }
  private async assertRecord(file: string, record: Record<string, unknown>) {
    try {
      await durableCreate(file, record)
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST'
        || JSON.stringify(await readOptional(file)) !== JSON.stringify(record)
      ) throw error
    }
  }
  async bind(thread: Metadata, marker: string, cwd: string) {
    if (
      typeof thread.id !== 'string' || !thread.id || !markPattern.test(marker) || thread.threadSource !== marker
      || thread.cwd !== cwd
    ) throw unavailable()
    const record = { version: 1, provider: this.provider, threadId: thread.id, marker }
    await this.assertRecord(path.join(this.dir, 'claim-' + marker + '.json'), record)
    await this.assertRecord(this.binding(thread.id), record)
    await this.assertCompletion(thread.id, marker)
    await this.removePending(marker)
  }
  async recordOrdinary(threadId: string) {
    // A successful unmarked native start is positive evidence for this exact ID.
    // Avoid creating policy storage in accounts that have never requested restrictions.
    if (!(await this.pendingFiles()).length) return
    await this.assertRecord(this.binding(threadId) + '.ordinary', { provider: this.provider, threadId })
  }
  private async checkUnresolved(threadId: string) {
    const ordinary = await readOptional(this.binding(threadId) + '.ordinary') as {
      provider?: string
      threadId?: string
    } | undefined
    if (ordinary && (ordinary.provider !== this.provider || ordinary.threadId !== threadId)) throw unavailable()
    if (await readOptional(this.binding(threadId) + '.done') !== undefined) throw unavailable()
    for (const file of await this.pendingFiles()) {
      if (!file.endsWith('.json') || !markPattern.test(file.slice(0, -5))) continue
      const pending = await readOptional(path.join(this.dir, 'pending', file)) as Policy | undefined
      if (!pending) continue // a concurrent binding may have just removed it
      if (pending.version !== 1 || pending.marker !== file.slice(0, -5) || typeof pending.provider !== 'string') {
        throw unavailable()
      }
      if (pending.provider === this.provider && !ordinary && !pending.preexisting?.includes(hash(threadId))) {
        throw unavailable()
      }
    }
    // Earlier preview records co-located snapshots and policy. Honor them until their owner retires the session.
    const files = await readdir(this.dir).catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const file of files.filter(f => markPattern.test(f.slice(0, -5)) && f.endsWith('.json'))) {
      const marker = file.slice(0, -5)
      const intent = await readOptional(path.join(this.dir, file)) as Policy
      if (!intent || intent.version !== 1 || intent.marker !== marker || typeof intent.provider !== 'string') {
        throw unavailable()
      }
      if (intent.provider !== this.provider) continue
      const done = await readOptional(path.join(this.dir, 'done-' + file)) as {
        threadId?: string
        marker?: string
        provider?: string
      } | undefined
      if (done) {
        if (done.threadId === threadId || !done.threadId || done.marker !== marker || done.provider !== this.provider) {
          throw unavailable()
        }
      } else if (!ordinary && !intent.preexisting?.includes(hash(threadId))) throw unavailable()
    }
    // A binding may have committed between the initial lookup and removal of its pending snapshot.
    if (
      await readOptional(this.binding(threadId)) !== undefined
      || await readOptional(this.binding(threadId) + '.done') !== undefined
    ) throw unavailable()
  }
  /** Read-only discovery. Control dispatch verifies the policy against fresh native metadata again. */
  async permitsDerivedSession(thread: Metadata): Promise<boolean> {
    if (
      typeof thread.id !== 'string' || !thread.id
      || typeof thread.threadSource === 'string' && thread.threadSource.startsWith(prefix)
    ) return false
    try {
      if (await readOptional(this.binding(thread.id)) !== undefined) return false
      await this.checkUnresolved(thread.id)
      return true
    } catch {
      return false
    }
  }
  async read(
    threadId: string,
    rpc: CodexAppServerRpc,
    sourceProvider: string,
    recover = false,
  ): Promise<Policy | undefined> {
    const bound = await readOptional(this.binding(threadId)) as {
      version?: unknown
      marker?: unknown
      provider?: unknown
      threadId?: unknown
    } | undefined
    if (!rpc.creationSourceEcho && bound === undefined) {
      await this.checkUnresolved(threadId)
      return
    }
    const { thread } = await rpc.request<{ thread?: Metadata }>('thread/read', { threadId, includeTurns: false })
    if (thread?.id !== threadId || thread.modelProvider !== sourceProvider || typeof thread.cwd !== 'string') {
      throw unavailable()
    }
    const marker = thread.threadSource ?? bound?.marker
    if (bound === undefined && !(typeof marker === 'string' && marker.startsWith(prefix))) {
      await this.checkUnresolved(threadId)
      return
    }
    if (typeof marker !== 'string' || !markPattern.test(marker)) throw unavailable()
    if (
      bound
      && (bound.version !== 1 || bound.provider !== this.provider || bound.threadId !== threadId
        || bound.marker !== marker)
    ) throw unavailable()
    if (!bound && !recover) throw unavailable()
    if (bound) {
      const claim = await readOptional(path.join(this.dir, 'claim-' + marker + '.json')) as typeof bound
      if (
        claim?.version !== 1 || claim.provider !== this.provider || claim.threadId !== threadId
        || claim.marker !== marker
      ) throw unavailable()
    }
    const policy = (await readOptional(path.join(this.dir, 'policy-' + marker + '.json'))
      ?? await readOptional(path.join(this.dir, marker + '.json'))) as Policy | undefined
    if (
      !policy || policy.version !== 1 || policy.marker !== marker || policy.provider !== this.provider
      || policy.cwd !== thread.cwd
      || !validCreationSettings(policy.settings) || !Array.isArray(policy.baseline)
      || !policy.baseline.every(b =>
        b && typeof b.name === 'string' && Array.isArray(b.tools) && b.tools.every(t => typeof t === 'string')
      )
    ) throw unavailable()
    if (recover && !bound) await this.bind(thread, marker, thread.cwd)
    else if (bound) {
      await this.assertCompletion(threadId, marker)
      await this.removePending(marker)
    }
    return policy
  }
  private async assertCompletion(threadId: string, marker: string) {
    const file = this.binding(threadId) + '.done'
    const record = { version: 1, provider: this.provider, threadId, marker }
    const existing = await readOptional(file)
    if (existing === undefined) await this.assertRecord(file, record)
    else if (JSON.stringify(existing) !== JSON.stringify(record)) throw unavailable()
  }
  async enforced(rpc: CodexAppServerRpc, threadId: string, policy: Policy) {
    const current = await configuredServers(rpc, threadId)
    const disabled = policy.settings.disableMcp
    return (Array.isArray(disabled) ? disabled : []).every(name => current.some(s => s.name === name && s.disabled))
      && confirmedToolRestrictions(
        policy.settings,
        policy.baseline.map(b => ({ ...b, connected: true, disabled: false, catalogComplete: true })),
        current,
      )
  }
}
