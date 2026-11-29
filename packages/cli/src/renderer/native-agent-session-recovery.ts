import type { AgentTaskContext, AgentTaskResolvedContext } from '@cordisx/protocol/agent-task/v1'
import type { AgentTaskRecord } from '../agent-task-record.js'
import type { TaskContextResolution } from '../launcher/agent-task-context.js'
import {
  type HistoricalAgentDetailProvider,
  NativeSessionDetailReferences,
} from './native-session-detail-references.js'
import type { AgentSetup } from '@cordisx/protocol/agents/v1'
import type { PluginOwnerIdentity } from '@cordisx/protocol/sessions/v1'
import type { CordisXPersistedSession, CordisXSessionEventPersistence } from './agent-session-runtime.js'
import type { BrowserOwnerDocumentBridge, OwnerDocumentPrincipalBinding } from './owner-documents.js'
import { beginAgentToolRecovery } from './plugin-agent-tools.js'

export interface NativeSessionRecoveryStore {
  saveBinding(
    owner: PluginOwnerIdentity,
    input: {
      sessionId: string
      threadId: string
      setup?: AgentSetup
      completedTurns: number
      context?: AgentTaskResolvedContext
      requiredTaskOperationId?: string
    },
  ): Promise<void>
  resolveBinding(
    owner: PluginOwnerIdentity,
    input: { sessionId: string; setup?: AgentSetup },
  ): Promise<{ threadId: string; completedTurns: number; setupDigest: string } | undefined>
}
interface OwnerClient {
  readonly principal: OwnerDocumentPrincipalBinding
  readonly active: () => boolean
  readonly onSessions?: (sessionIds: readonly string[]) => void
}
const ownerKey = (owner: PluginOwnerIdentity): string => JSON.stringify([owner.pluginId, owner.generation])
let current: NativeAgentSessionPersistence | undefined

/** Reuses the runtime's authenticated owner-document transport, never plugin-supplied ownership. */
export class NativeAgentSessionPersistence implements CordisXSessionEventPersistence, NativeSessionRecoveryStore {
  private owners = new Map<string, OwnerClient>()
  private readonly requiredTasks = new Set<string>()
  private readonly sessionTimers = new Set<ReturnType<typeof setInterval>>()
  private sessions = new Map<string, OwnerDocumentPrincipalBinding>()
  readonly details = new NativeSessionDetailReferences()
  private closed = false
  constructor(
    private readonly bridge: BrowserOwnerDocumentBridge,
    private readonly principals: readonly OwnerDocumentPrincipalBinding[],
    private readonly hostToken: string,
  ) {
    current = this
  }
  register(owner: PluginOwnerIdentity, client: OwnerClient): () => void {
    const key = ownerKey(owner)
    this.owners.set(key, client)
    let pending = false
    const refresh = async () => {
      if (pending || this.closed || this.owners.get(key) !== client || !client.active() || !client.onSessions) return
      pending = true
      try {
        const records = await this.call(client.principal, 'native-session-list', {}) as readonly {
          sessionId: string
          requiredTaskOperationId?: string
        }[]
        if (
          this.closed || this.owners.get(key) !== client || !client.active() || !Array.isArray(records)
          || records.length > 48 || records.some(item => typeof item?.sessionId !== 'string' || !item.sessionId)
          || new Set(records.map(item => item.sessionId)).size !== records.length
        ) return
        for (const item of records) {
          const previous = this.sessions.get(item.sessionId)
          if (
            previous && (previous.source !== client.principal.source || previous.pluginId !== client.principal.pluginId)
          ) return
        }
        for (const item of records) {
          this.sessions.set(item.sessionId, client.principal)
          if (item.requiredTaskOperationId !== undefined) this.requiredTasks.add(item.sessionId)
        }
        client.onSessions(records.map(item => item.sessionId))
      } catch {
        /* Retain the last known settings targets during a temporary outage. */
      } finally {
        pending = false
      }
    }
    const timer = client.onSessions ? setInterval(() => void refresh(), 5_000) : undefined
    if (timer !== undefined) this.sessionTimers.add(timer)
    void refresh()
    const releaseDetails = this.details.register(owner, {
      active: () => !this.closed && this.owners.get(key) === client && client.active(),
      read: async sessionId => {
        const value = await this.call(client.principal, 'native-session-detail', { sessionId }) as {
          threadId: string
          revision: number
        } | null
        return value ?? undefined
      },
    })
    return () => {
      if (timer !== undefined) {
        clearInterval(timer)
        this.sessionTimers.delete(timer)
      }
      releaseDetails()
      if (this.owners.get(key) === client) this.owners.delete(key)
    }
  }
  private owner(owner: PluginOwnerIdentity): OwnerClient {
    const client = this.owners.get(ownerKey(owner))
    if (this.closed || client === undefined || !client.active()) throw new Error('native Session owner unavailable')
    return client
  }
  private call(principal: OwnerDocumentPrincipalBinding, operation: string, input: object): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('native Session persistence disposed'))
    return this.bridge.request(principal.token, { ...input, operation, nativeToken: this.hostToken })
  }
  async load(): Promise<readonly CordisXPersistedSession[]> {
    const sessions: CordisXPersistedSession[] = []
    for (const principal of this.principals) {
      const records = await this.call(principal, 'native-session-list', {}) as readonly {
        sessionId: string
        requiredTaskOperationId?: string
        session?: CordisXPersistedSession
      }[]
      for (const record of records) {
        if (this.sessions.has(record.sessionId)) throw new Error('native Session has ambiguous owner')
        this.sessions.set(record.sessionId, principal)
        if (record.requiredTaskOperationId !== undefined) this.requiredTasks.add(record.sessionId)
        if (record.session !== undefined) sessions.push(record.session)
      }
    }
    return sessions
  }
  async saveBinding(
    owner: PluginOwnerIdentity,
    input: {
      sessionId: string
      threadId: string
      setup?: AgentSetup
      completedTurns: number
      context?: AgentTaskResolvedContext
      requiredTaskOperationId?: string
    },
  ): Promise<void> {
    const client = this.owner(owner)
    await this.call(client.principal, 'native-session-save-binding', input)
    if (input.requiredTaskOperationId !== undefined) this.requiredTasks.add(input.sessionId)
    this.sessions.set(input.sessionId, client.principal)
  }
  async resolveBinding(
    owner: PluginOwnerIdentity,
    input: { sessionId: string; setup?: AgentSetup },
  ): Promise<{ threadId: string; completedTurns: number; setupDigest: string } | undefined> {
    const client = this.owner(owner)
    const result = await this.call(client.principal, 'native-session-load', input) as {
      threadId: string
      completedTurns: number
      setupDigest: string
    } | null
    if (result === null) return undefined
    await beginAgentToolRecovery(input.sessionId)
    this.sessions.set(input.sessionId, client.principal)
    return result
  }
  async taskCall(owner: PluginOwnerIdentity, operation: string, input: object): Promise<unknown> {
    return await this.call(this.owner(owner).principal, `native-session-task-${operation}`, input)
  }
  isRequiredTask(owner: PluginOwnerIdentity, sessionId: string): boolean {
    if (!this.requiredTasks.has(sessionId)) return false
    const client = this.owners.get(ownerKey(owner))
    return client !== undefined && client.active() && this.sessions.get(sessionId)?.source === client.principal.source
      && this.sessions.get(sessionId)?.pluginId === client.principal.pluginId
  }
  private principal(sessionId: string): OwnerDocumentPrincipalBinding {
    const principal = this.sessions.get(sessionId)
    if (principal === undefined) throw new Error('native Session mapping must be committed before its ledger')
    return principal
  }
  async create(session: CordisXPersistedSession): Promise<void> {
    await this.call(this.principal(session.id), 'native-session-create', { sessionId: session.id, session })
  }
  async append(input: Parameters<CordisXSessionEventPersistence['append']>[0]): Promise<void> {
    await this.call(this.principal(input.sessionId), 'native-session-append', input)
  }
  async updateSetup(input: Parameters<NonNullable<CordisXSessionEventPersistence['updateSetup']>>[0]): Promise<void> {
    await this.call(this.principal(input.sessionId), 'native-session-update-setup', input)
  }
  dispose(): void {
    this.closed = true
    for (const timer of this.sessionTimers) clearInterval(timer)
    this.sessionTimers.clear()
    this.details.dispose()
    this.owners.clear()
    this.sessions.clear()
    if (current === this) current = undefined
  }
}

export function registerNativeSessionOwner(
  owner: PluginOwnerIdentity,
  principal: OwnerDocumentPrincipalBinding | undefined,
  active: () => boolean,
  onSessions?: (sessionIds: readonly string[]) => void,
): () => void {
  if (current === undefined || principal === undefined) return () => {}
  return current.register(owner, { principal, active, ...(onSessions === undefined ? {} : { onSessions }) })
}
export async function saveNativeSessionBinding(
  owner: PluginOwnerIdentity,
  input: Parameters<NativeSessionRecoveryStore['saveBinding']>[1],
): Promise<void> {
  if (current === undefined) throw new Error('native Session persistence unavailable')
  await current.saveBinding(owner, input)
}
export async function resolveNativeSessionBinding(
  owner: PluginOwnerIdentity,
  input: Parameters<NativeSessionRecoveryStore['resolveBinding']>[1],
): ReturnType<NativeSessionRecoveryStore['resolveBinding']> {
  return await current?.resolveBinding(owner, input)
}
export const nativeSessionRecoveryStore: NativeSessionRecoveryStore = {
  saveBinding: saveNativeSessionBinding,
  resolveBinding: resolveNativeSessionBinding,
}

export function nativeAgentTaskClient(owner: PluginOwnerIdentity) {
  const call = async (operation: string, input: object): Promise<unknown> => {
    if (current === undefined) throw new Error('Native task persistence unavailable')
    return await current.taskCall(owner, operation, input)
  }
  return {
    taskProvenance: async (
      operationId: string,
      stage: 'install' | 'use',
    ): Promise<import('../agent-task-record.js').NativeAgentTaskProvenance | null> =>
      await call('provenance', { operationId, stage }) as
        | import('../agent-task-record.js').NativeAgentTaskProvenance
        | null,
    store: {
      recover: async (operationId: string): Promise<{ claimed: boolean; record: AgentTaskRecord }> =>
        await call('recover', { operationId }) as { claimed: boolean; record: AgentTaskRecord },
      load: async (operationId: string): Promise<AgentTaskRecord | undefined> =>
        (await call('load', { operationId }) as AgentTaskRecord | null) ?? undefined,
      claim: async (record: AgentTaskRecord): Promise<{ claimed: boolean; record: AgentTaskRecord }> =>
        await call('claim', { operationId: record.operationId, record }) as {
          claimed: boolean
          record: AgentTaskRecord
        },
      save: async (record: AgentTaskRecord): Promise<void> => {
        await call('save', { operationId: record.operationId, record })
      },
    },
    resolveProjectContext: async (
      context: AgentTaskContext,
      project: { readonly id: string; readonly roots: readonly string[] },
    ): Promise<TaskContextResolution> =>
      await call('context', {
        context,
        project: { id: project.id, roots: [...project.roots] },
      }) as TaskContextResolution,
    resolveContext: async (context: AgentTaskContext): Promise<TaskContextResolution> =>
      await call('context', { context }) as TaskContextResolution,
  }
}

/** View-only detail capability path; never calls resolveBinding or starts recovery. */
export const historicalNativeSessionDetails: HistoricalAgentDetailProvider = {
  get: async (owner, sessionId, active) =>
    current === undefined
      ? { status: 'unavailable', code: 'unsupported' }
      : await current.details.get(owner, sessionId, active),
  open: async (owner, target, active, authorize, navigate) =>
    current === undefined
      ? { status: 'unavailable', code: 'unsupported' }
      : await current.details.open(owner, target, active, authorize, navigate),
}

export const isNativeRequiredTaskSession = (owner: PluginOwnerIdentity, sessionId: string): boolean =>
  current?.isRequiredTask(owner, sessionId) === true
