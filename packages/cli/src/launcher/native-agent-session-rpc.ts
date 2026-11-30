import { type AgentTaskRecord, canonicalTaskJson, type NativeAgentTaskProvenance } from '../agent-task-record.js'
import { agentTaskStoreKey, handleAgentTaskStore } from './agent-task-store.js'
import type { AgentTaskResolvedContext } from '@cordisx/protocol/agent-task/v1'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { AgentSetup } from '@cordisx/protocol/agents/v1'
import type { CordisXJsonValue } from '../contracts.js'
import type { CordisXPersistedSession } from '../renderer/agent-session-runtime.js'
import { nativeAgentInstructions } from '../renderer/codex-desktop-agent-setup.js'
import type { NativeAgentApprovalAuthority } from './native-agent-approval-authority.js'
import { validatePersistedAgentSession } from '../playground/agent-session-store.js'
import { type OwnerDocumentPrincipal, verifyOwnerDocumentPrincipalToken } from './owner-document-rpc.js'
import { type OwnerDocumentIdentity, OwnerDocumentStore, type OwnerDocumentStoreScope } from './owner-document-store.js'

const CONTRACT = 'cordisx.native-agent-session/v1'
const INDEX = 'native-session-index'
const policySessionCache = new Map<
  string,
  { readonly revision: number; readonly checkedAt: number; readonly ids: readonly string[] }
>()
export function issueNativeSessionHostToken(input: { secret: string; profileId: string; generation: string }): string {
  return createHmac('sha256', input.secret).update(
    JSON.stringify(['cordisx.native-session-host/v1', input.profileId, input.generation]),
  ).digest('hex')
}
/** Native binding facts are Host-owned, not writable through a plugin's documents service. */
export function nativeSessionStoreScope(profileId: string, identity: OwnerDocumentIdentity): OwnerDocumentStoreScope {
  const owner = createHash('sha256').update(JSON.stringify([identity.source, identity.pluginId])).digest('hex')
  return { profileId, identity: { source: `file:///cordisx-native-session-owners/${owner}/host`, pluginId: 'host' } }
}
export interface NativeAgentSessionRecord {
  readonly contract: typeof CONTRACT
  readonly sessionId: string
  readonly threadId: string
  readonly setupDigest: string
  readonly setup?: AgentSetup
  readonly context?: AgentTaskResolvedContext
  readonly requiredTaskOperationId?: string
  readonly completedTurns: number
  readonly session?: CordisXPersistedSession
  /** Explicit one-time restoration evidence, never fabricated old SessionEvents. */
  readonly recoveryEvidence?: Readonly<Record<string, string | number>>
}
const key = (id: string): string => `native-session.${createHash('sha256').update(id).digest('hex').slice(0, 40)}`
const digest = (setup?: AgentSetup): string =>
  createHash('sha256').update(nativeAgentInstructions(setup) ?? '').digest('hex')
const json = (value: unknown): CordisXJsonValue => JSON.parse(JSON.stringify(value)) as CordisXJsonValue
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid native Session request')
  return value as Record<string, unknown>
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 512) {
    throw new Error('invalid native Session identity')
  }
  return value
}
function turns(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('invalid native turn checkpoint')
  return value as number
}
function parsed(value: unknown, sessionId: string): NativeAgentSessionRecord {
  const valueRecord = record(value)
  if (valueRecord.contract !== CONTRACT || valueRecord.sessionId !== sessionId) {
    throw new Error('native Session scope mismatch')
  }
  if (valueRecord.requiredTaskOperationId !== undefined) id(valueRecord.requiredTaskOperationId)
  id(valueRecord.threadId)
  turns(valueRecord.completedTurns)
  if (valueRecord.setupDigest !== digest(valueRecord.setup as AgentSetup | undefined)) {
    throw new Error('native Session setup digest mismatch')
  }
  if (valueRecord.session !== undefined) {
    const session = validatePersistedAgentSession(valueRecord.session)
    if (session.id !== sessionId || digest(session.setup) !== valueRecord.setupDigest) {
      throw new Error('native Session ledger mismatch')
    }
  }
  return valueRecord as unknown as NativeAgentSessionRecord
}

async function taskBindingMatches(input: {
  readonly store: OwnerDocumentStore
  readonly scope: OwnerDocumentStoreScope
  readonly task: AgentTaskRecord
  readonly definition: unknown
  readonly current: () => boolean
}): Promise<boolean> {
  const saved = await input.store.load(input.scope, key(id(input.task.sessionId)))
  if (saved.status !== 'loaded') return false
  const binding = parsed(saved.snapshot.value, input.task.sessionId)
  if (
    binding.setup?.definition === undefined
    || canonicalTaskJson(binding.setup.definition) !== canonicalTaskJson(input.definition)
    || binding.requiredTaskOperationId !== undefined && binding.requiredTaskOperationId !== input.task.operationId
  ) return false
  const documents = await input.store.readDocuments(input.scope, 'native-task.')
  const matches = Object.entries(documents).filter(([, snapshot]) => {
    const value = record(snapshot.value)
    return value.bindingPolicy === 'required' && value.sessionId === input.task.sessionId
  })
  return matches.length === 1 && matches[0]![0] === agentTaskStoreKey(input.task.operationId) && input.current()
}

/** Owner-private verification; this is task provenance, never a live resolver lease. */
export async function nativeSessionOwnerTaskProvenance(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: OwnerDocumentIdentity
  readonly operationId: string
  readonly current: () => boolean
}): Promise<NativeAgentTaskProvenance | null> {
  try {
    if (!input.current()) return null
    const store = new OwnerDocumentStore(input.homeDir)
    const scope = nativeSessionStoreScope(input.profileId, input.identity)
    const result = await handleAgentTaskStore({
      operation: 'native-session-task-provenance',
      operationId: input.operationId,
      stage: 'use',
    }, {
      load: async documentId => {
        const loaded = await store.load(scope, documentId)
        return loaded.status === 'loaded' ? loaded.snapshot : undefined
      },
      write: async () => {
        throw new Error('read-only task provenance')
      },
      context: async () => undefined,
      bindingMatches: async (task, definition) =>
        await taskBindingMatches({
          store,
          scope,
          task,
          definition,
          current: input.current,
        }),
    })
    return input.current() ? result as NativeAgentTaskProvenance | null : null
  } catch {
    return null
  }
}

/** The service can verify a Session belongs to this plugin without exposing its ledger. */
export async function nativeSessionOwnerHasSession(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: OwnerDocumentIdentity
  readonly sessionId: string
}): Promise<boolean> {
  try {
    const sessionId = id(input.sessionId)
    const store = new OwnerDocumentStore(input.homeDir)
    const scope = nativeSessionStoreScope(input.profileId, input.identity)
    const index = await store.load(scope, INDEX)
    if (index.status !== 'loaded') return false
    const entries = record(index.snapshot.value).sessionIds
    if (!Array.isArray(entries) || entries.length > 48 || !entries.includes(sessionId)) return false
    const saved = await store.load(scope, key(sessionId))
    if (saved.status !== 'loaded') return false
    parsed(saved.snapshot.value, sessionId)
    return true
  } catch {
    return false
  }
}

/** Fail closed if the owner's Session index or target cannot be read. */
export async function nativeSessionOwnerCanCreate(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: OwnerDocumentIdentity
  readonly sessionId: string
}): Promise<boolean> {
  try {
    const sessionId = id(input.sessionId)
    const store = new OwnerDocumentStore(input.homeDir)
    const scope = nativeSessionStoreScope(input.profileId, input.identity)
    const index = await store.load(scope, INDEX)
    if (index.status !== 'missing' && index.status !== 'loaded') return false
    if (index.status === 'loaded') {
      const entries = record(index.snapshot.value).sessionIds
      if (
        !Array.isArray(entries) || entries.length >= 48 || entries.some(value => typeof value !== 'string')
        || new Set(entries).size !== entries.length || entries.includes(sessionId)
      ) return false
    }
    return (await store.load(scope, key(sessionId))).status === 'missing'
  } catch {
    return false
  }
}

/** Confirm an authority Session's saved Agent definition without returning its binding. */
export async function nativeSessionOwnerMatchesDefinition(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: OwnerDocumentIdentity
  readonly sessionId: string
  readonly definition: unknown
}): Promise<boolean> {
  try {
    if (!await nativeSessionOwnerHasSession(input)) return false
    const store = new OwnerDocumentStore(input.homeDir)
    const saved = await store.load(nativeSessionStoreScope(input.profileId, input.identity), key(id(input.sessionId)))
    if (saved.status !== 'loaded') return false
    const binding = parsed(saved.snapshot.value, input.sessionId)
    return binding.setup?.definition !== undefined
      && canonicalTaskJson(binding.setup.definition) === canonicalTaskJson(input.definition)
  } catch {
    return false
  }
}

/** Settings-only owner Session IDs, cached briefly; permission writes revalidate each binding. */
export async function nativeSessionOwnerSessionIds(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly identity: OwnerDocumentIdentity
}): Promise<readonly string[]> {
  try {
    const store = new OwnerDocumentStore(input.homeDir)
    const scope = nativeSessionStoreScope(input.profileId, input.identity)
    const index = await store.load(scope, INDEX)
    if (index.status !== 'loaded') return []
    const entries = record(index.snapshot.value).sessionIds
    if (!Array.isArray(entries) || entries.length > 48) return []
    const ids = entries.map(value => id(value))
    if (new Set(ids).size !== ids.length) return []
    const cacheKey = createHash('sha256').update(JSON.stringify([
      input.homeDir,
      input.profileId,
      input.identity.source,
      input.identity.pluginId,
    ])).digest('hex')
    const cached = policySessionCache.get(cacheKey)
    const age = cached ? Date.now() - cached.checkedAt : -1
    if (cached && cached.revision === index.snapshot.revision && age >= 0 && age < 30_000) {
      return [...cached.ids]
    }
    const valid: string[] = []
    let complete = true
    for (const sessionId of ids) {
      const saved = await store.load(scope, key(sessionId))
      if (saved.status !== 'loaded') {
        complete = false
        continue
      }
      try {
        parsed(saved.snapshot.value, sessionId)
        valid.push(sessionId)
      } catch {
        complete = false /* An incomplete or corrupt Session is not a policy target. */
      }
    }
    if (complete) {
      if (!policySessionCache.has(cacheKey) && policySessionCache.size >= 256) {
        policySessionCache.delete(policySessionCache.keys().next().value!)
      }
      policySessionCache.set(cacheKey, { revision: index.snapshot.revision, checkedAt: Date.now(), ids: [...valid] })
    }
    return valid
  } catch {
    return []
  }
}
export function isNativeAgentSessionRequest(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'operation' in value
    && String(value.operation).startsWith('native-session-')
}

/** Bootstrap may restore its own Session index before renderer admission. */
export function isNativeSessionBootstrapRead(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).operation === 'native-session-list'
}

/** One owner-scoped native Session record, backed by the existing locked CAS document store. */
export class NativeAgentSessionBridge {
  private queue: Promise<unknown> = Promise.resolve()
  constructor(
    private readonly input: {
      readonly secret: string
      readonly profileId: string
      readonly generation: string
      readonly store: OwnerDocumentStore
      readonly principalAllowed: (principal: OwnerDocumentPrincipal) => boolean
      /** Service owner checks current future-creation denials before binding a new Session. */
      readonly authorizeNewSession?: (principal: OwnerDocumentPrincipal, sessionId: string) => Promise<boolean>
      readonly approvals?: {
        readonly authority: NativeAgentApprovalAuthority
        readonly current: () => boolean
        readonly signal?: AbortSignal
      }
    },
  ) {}

  handle(value: unknown): Promise<unknown> {
    const result = this.queue.then(() => this.execute(value))
    this.queue = result.catch(() => undefined)
    return result
  }

  private async execute(value: unknown): Promise<unknown> {
    const request = record(value)
    const hostToken = request.nativeToken
    if (
      typeof hostToken !== 'string' || !/^[a-f0-9]{64}$/.test(hostToken)
      || !timingSafeEqual(Buffer.from(hostToken, 'hex'), Buffer.from(issueNativeSessionHostToken(this.input), 'hex'))
    ) {
      throw new Error('Host native Session authority unavailable')
    }
    if (request.version !== 1 || typeof request.requestId !== 'string') {
      throw new Error('native Session envelope invalid')
    }
    const principal = verifyOwnerDocumentPrincipalToken(
      this.input.secret,
      typeof request.token === 'string' ? request.token : '',
    )
    if (
      principal === undefined || principal.profileId !== this.input.profileId
      || principal.generation !== this.input.generation
      || !this.input.principalAllowed(principal)
    ) throw new Error('native Session principal is stale')
    const scope = nativeSessionStoreScope(principal.profileId, principal.identity)
    const load = async (documentId: string) => {
      const result = await this.input.store.load(scope, documentId)
      if (result.status === 'missing') return undefined
      if (result.status !== 'loaded') throw new Error('native Session store unavailable')
      return result.snapshot
    }
    const write = async (documentId: string, revision: number, value: unknown) => {
      if (!this.input.principalAllowed(principal)) throw new Error('native Session principal replaced')
      const result = await this.input.store.replace({
        scope,
        documentId,
        expectedRevision: revision,
        schemaVersion: 1,
        value: json(value),
        commitAllowed: () => this.input.principalAllowed(principal),
      })
      if (result.status !== 'accepted') throw new Error('native Session checkpoint conflict')
    }
    if (String(request.operation).startsWith('native-session-task-')) {
      return await handleAgentTaskStore(request, {
        load,
        write,
        context: async sessionId => {
          const saved = await load(key(id(sessionId)))
          return saved === undefined ? undefined : parsed(saved.value, sessionId).context
        },
        bindingMatches: async (task, definition) =>
          await taskBindingMatches({
            store: this.input.store,
            scope,
            task,
            definition,
            current: () => this.input.principalAllowed(principal),
          }),
      })
    }
    if (request.operation === 'native-session-list' && request.projection !== undefined) {
      if (request.projection !== 'policy-targets') throw new Error('native Session projection invalid')
      const index = await load(INDEX)
      const entries = index === undefined ? [] : record(index.value).sessionIds
      if (!Array.isArray(entries) || entries.length > 48) throw new Error('native Session index invalid')
      const ids = entries.map(value => id(value))
      if (new Set(ids).size !== ids.length || !this.input.principalAllowed(principal)) {
        throw new Error('native Session index invalid')
      }
      // Settings targets are only hints. The owner checks the actual binding
      // again before accepting any permission decision.
      return ids.map(sessionId => ({ sessionId }))
    }
    // Older interrupted creates may have committed the binding before its required
    // marker. Read the existing Host-owned intents to restore only that restriction.
    // No permission source, resolver or authority lease is recovered from these facts.
    const requiredTasks = new Map<string, string>()
    for (const [documentId, snapshot] of Object.entries(await this.input.store.readDocuments(scope, 'native-task.'))) {
      const task = record(snapshot.value)
      if (task.bindingPolicy !== 'required') continue
      const operationId = id(task.operationId)
      const taskSessionId = id(task.sessionId)
      if (documentId !== agentTaskStoreKey(operationId) || requiredTasks.has(taskSessionId)) {
        throw new Error('Required task provenance is ambiguous')
      }
      requiredTasks.set(taskSessionId, operationId)
    }
    const withTaskRestriction = (binding: NativeAgentSessionRecord): NativeAgentSessionRecord => {
      const requiredTaskOperationId = requiredTasks.get(binding.sessionId)
      if (requiredTaskOperationId === undefined) return binding
      if (
        binding.requiredTaskOperationId !== undefined && binding.requiredTaskOperationId !== requiredTaskOperationId
      ) {
        throw new Error('Required task provenance conflicts with native binding')
      }
      return { ...binding, requiredTaskOperationId }
    }
    if (request.operation === 'native-session-list') {
      const index = await load(INDEX)
      const entries = index === undefined ? [] : record(index.value).sessionIds
      if (!Array.isArray(entries) || entries.length > 48) throw new Error('native Session index invalid')
      const records = []
      for (const sessionId of entries) {
        const documentId = key(id(sessionId))
        const snapshot = await load(documentId)
        if (snapshot === undefined) continue
        let binding = withTaskRestriction(parsed(snapshot.value, sessionId))
        if (binding.session && this.input.approvals) {
          const abandoned = this.input.approvals.authority.abandoned(principal, sessionId, binding.session.events)
          if (abandoned.length > 0) {
            const events = abandoned.map((approvalId, index) => ({
              $schema:
                'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/session-event.v1.schema.json',
              contract: 'cordisx.session-event/v1',
              schemaVersion: 1,
              sessionId,
              seq: binding.session!.events.length + index,
              time: Date.now(),
              type: 'approval/decided',
              data: { id: approvalId, outcome: 'unavailable' },
            }))
            const session = validatePersistedAgentSession({
              ...binding.session,
              events: [...binding.session.events, ...events],
            })
            binding = { ...binding, session }
            await write(documentId, snapshot.revision, binding)
          }
        }
        records.push(binding)
      }
      return records
    }
    const sessionId = id(request.sessionId)
    const documentId = key(sessionId)
    const snapshot = await load(documentId)
    const existing = snapshot === undefined ? undefined : withTaskRestriction(parsed(snapshot.value, sessionId))
    if (request.operation === 'native-session-detail') {
      if (!this.input.principalAllowed(principal)) throw new Error('native Session principal replaced')
      return existing === undefined ? null : { threadId: existing.threadId, revision: snapshot!.revision }
    }
    if (request.operation === 'native-session-load') {
      if (existing === undefined) return null
      if (digest(request.setup as AgentSetup | undefined) !== existing.setupDigest) {
        throw new Error('native Session definition changed')
      }
      return { threadId: existing.threadId, completedTurns: existing.completedTurns, setupDigest: existing.setupDigest }
    }
    if (request.operation === 'native-session-save-binding') {
      if (
        existing === undefined && this.input.authorizeNewSession !== undefined && (
          !await this.input.authorizeNewSession(principal, sessionId) || !this.input.principalAllowed(principal)
        )
      ) throw new Error('Native Session creation is denied')
      const requiredTaskOperationId = request.requiredTaskOperationId === undefined
        ? existing?.requiredTaskOperationId
        : id(request.requiredTaskOperationId)
      if (
        existing?.requiredTaskOperationId !== undefined && requiredTaskOperationId !== existing.requiredTaskOperationId
      ) throw new Error('Native task provenance immutable')
      if (requiredTaskOperationId !== undefined) {
        const task = (await load(agentTaskStoreKey(requiredTaskOperationId)))?.value as AgentTaskRecord | undefined
        if (
          task?.bindingPolicy !== 'required' || task.operationId !== requiredTaskOperationId
          || task.sessionId !== sessionId
        ) throw new Error('Required task intent does not match native binding')
        const definition = (JSON.parse(task.fingerprint) as { definition?: unknown }).definition
        if (
          canonicalTaskJson(definition)
            !== canonicalTaskJson((request.setup as AgentSetup | undefined)?.definition ?? existing?.setup?.definition)
        ) throw new Error('Required task definition does not match native binding')
      }
      if (
        existing?.context !== undefined && request.context !== undefined
        && JSON.stringify(existing.context) !== JSON.stringify(request.context)
      ) throw new Error('Native execution context is immutable')
      const threadId = id(request.threadId)
      const setup = request.setup as AgentSetup | undefined
      const setupDigest = digest(setup)
      const completedTurns = turns(request.completedTurns)
      if (
        existing !== undefined && (existing.threadId !== threadId || existing.setupDigest !== setupDigest
          || completedTurns < existing.completedTurns)
      ) throw new Error('native Session binding conflict')
      if (existing === undefined) {
        const index = await load(INDEX)
        const entries = index === undefined ? [] : record(index.value).sessionIds
        if (!Array.isArray(entries) || entries.length >= 48) throw new Error('native Session index full')
        if (!entries.includes(sessionId)) {
          await write(INDEX, index?.revision ?? 0, { sessionIds: [...entries, sessionId] })
        }
      }
      await write(documentId, snapshot?.revision ?? 0, {
        ...existing,
        contract: CONTRACT,
        sessionId,
        threadId,
        setupDigest,
        ...(setup === undefined ? {} : { setup }),
        completedTurns,
        ...(requiredTaskOperationId === undefined ? {} : { requiredTaskOperationId }),
        ...(request.context === undefined ? {} : { context: request.context }),
      })
      return null
    }
    if (existing === undefined) throw new Error('native Session mapping unavailable')
    let session: CordisXPersistedSession
    let approvalCommit: { commit(): void } | undefined
    if (request.operation === 'native-session-create') {
      session = validatePersistedAgentSession(request.session)
      if (
        this.input.approvals
        && session.events.some(event => event.type === 'approval/asked' || event.type === 'approval/decided')
      ) throw new Error('native Session cannot create approval history')
      if (existing.session !== undefined && JSON.stringify(existing.session) !== JSON.stringify(session)) {
        throw new Error('native Session already exists')
      }
    } else if (request.operation === 'native-session-append') {
      if (
        existing.session === undefined || request.sessionGeneration !== existing.session.generation
        || !Number.isSafeInteger(request.expectedSeq) || !Array.isArray(request.events)
      ) throw new Error('native Session cursor invalid')
      const expectedSeq = request.expectedSeq as number
      if (expectedSeq !== existing.session.events.length) {
        if (
          JSON.stringify(existing.session.events.slice(expectedSeq, expectedSeq + request.events.length))
            === JSON.stringify(request.events)
        ) {
          this.input.approvals?.authority.assertReplay({
            principal,
            connectionSecret: this.input.secret,
            ...(this.input.approvals.signal === undefined ? {} : { signal: this.input.approvals.signal }),
            sessionId,
            events: existing.session.events.slice(expectedSeq, expectedSeq + request.events.length),
          })
          return null
        }
        throw new Error('native Session cursor conflict')
      }
      session = validatePersistedAgentSession({
        ...existing.session,
        events: [...existing.session.events, ...request.events],
      })
      const appended = session.events.slice(expectedSeq)
      if (
        this.input.approvals
        && appended.some(event => event.type === 'approval/asked' || event.type === 'approval/decided')
      ) {
        approvalCommit = this.input.approvals.authority.prepare({
          principal,
          connectionSecret: this.input.secret,
          current: this.input.approvals.current,
          ...(this.input.approvals.signal === undefined ? {} : { signal: this.input.approvals.signal }),
          sessionId,
          existing: existing.session.events,
          events: appended,
        })
      }
    } else if (request.operation === 'native-session-update-setup') {
      if (
        existing.session === undefined || request.sessionGeneration !== existing.session.generation
        || digest(request.setup as AgentSetup) !== existing.setupDigest
      ) throw new Error('native Session setup conflict')
      session = validatePersistedAgentSession({ ...existing.session, setup: request.setup })
    } else throw new Error('unsupported native Session operation')
    if (session.id !== sessionId || digest(session.setup) !== existing.setupDigest) {
      throw new Error('native Session identity mismatch')
    }
    await write(documentId, snapshot!.revision, { ...existing, session })
    approvalCommit?.commit()
    return null
  }
}
