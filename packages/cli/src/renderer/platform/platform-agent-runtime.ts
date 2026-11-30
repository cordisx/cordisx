import type { AgentTaskScopeSource } from '../agent-task-permission-scope.js'
import { PlatformPermissionBrokerBase } from './platform-permission-broker-base.js'
import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import type {
  CordisXCapabilityDeclaration,
  CordisXPermissionDecision,
  CordisXPlatformCapability,
  CordisXPluginIdentity,
} from '../../contracts.js'
import type { PluginGenerationView } from '../generation-visibility.js'
import type { CordisXPermissionPolicyRecordV4, CordisXPermissionPolicyV2 } from '../../permission-contracts.js'
import { permissionRecordKeyV4 } from '../../permission-model-v4.js'
import {
  isAgentCreatePolicy,
  isPermissionPolicyRecordV4,
  persistedPermissionRecordKey,
} from '../../permission-persistence.js'
import { type AgentCreatePolicy, agentCreatePolicyForRequest } from '../../agent-create-policy.js'
import { agentRuntimePolicyRecord } from '../../agent-runtime-policy.js'
import type { StandaloneDomPolicyAdoption } from '../../standalone-permission-contract.js'

import { object } from './platform-manifest.js'
import {
  agentPolicySessionRoute,
  agentPolicyTaskCommand,
  AgentRuntimeAuthorization,
  AgentRuntimeConnection,
  agentRuntimeIdentityKey,
  AgentRuntimePermissionFence,
  AgentRuntimeRouteScope,
  AgentRuntimeScopeSource,
  DevelopmentAgentRuntimePolicySeedAuthority,
  isAgentRuntimePermission,
  isApprovalAuthorityRequesterRouteScope,
  isHostRouteSessionScopeBinding,
  PlaygroundScenarioAgentRuntimeRouteAuthority,
  Registration,
  sameAgentRuntimeConnection,
  sameAgentRuntimeRoute,
  validAgentRuntimeConnection,
  validAgentRuntimeOpaqueId,
  validAgentRuntimeRoute,
  validAgentRuntimeSessionId,
} from './platform-permission-types.js'

export abstract class PlatformAgentRuntimeBroker extends PlatformPermissionBrokerBase {
  private readonly observedAgentRoutes = new Map<string, Set<string>>()
  private ownerAgentOnce?: (input: {
    readonly moduleGeneration: string
    readonly artifact: { readonly version: string; readonly integrity: `sha256:${string}` }
    readonly record: CordisXPermissionPolicyRecordV4
    readonly taskScope?: AgentTaskScopeSource
    readonly createScope?: Extract<AgentRuntimeScopeSource, { readonly kind: 'host-create' }>
    readonly persistentCreateFingerprint?: `sha256:${string}`
  }) => Promise<boolean>
  /** Installed by the native Host before plugin code executes. */
  bindOwnerAgentRuntimeOnce(review: NonNullable<PlatformAgentRuntimeBroker['ownerAgentOnce']>): boolean {
    if (this.ownerAgentOnce) return false
    this.ownerAgentOnce = review
    return true
  }
  private taskScopeValidator?: (
    identity: CordisXPluginIdentity,
    capability: AgentRuntimeCapability,
    sessionId: string,
    source: AgentTaskScopeSource,
  ) => boolean

  private taskScopeReadback?: (
    identity: CordisXPluginIdentity,
    capability: AgentRuntimeCapability,
    sessionId: string,
    source: AgentTaskScopeSource,
  ) => Promise<boolean>
  /** Settings-only owner readback; this never activates a route or grants a lease. */
  observeOwnerAgentSessions(identity: CordisXPluginIdentity, sessionIds: readonly string[]): void {
    const registration = this.registration(identity)
    if (
      !registration || registration.manifest.schemaVersion === 1 || !Array.isArray(sessionIds)
      || sessionIds.length > 48 || !sessionIds.every(validAgentRuntimeSessionId)
      || new Set(sessionIds).size !== sessionIds.length
    ) throw new Error('Agent Session policy projection is invalid')
    let changed = false
    for (const declaration of registration.manifest.capabilities) {
      if (!isAgentRuntimePermission(declaration.name)) continue
      const scope = declaration.scope as Record<string, unknown>
      const route = agentPolicySessionRoute(declaration.name, scope)
      const task = agentPolicyTaskCommand(declaration.name, scope)
      for (const name of [route, task && `\u0001task:${task.commandId}`]) {
        if (!name) continue
        const key = `${agentRuntimeIdentityKey({ source: identity.source, pluginId: identity.id })}\u0000${name}`
        if (!this.observedAgentRoutes.has(key) && this.observedAgentRoutes.size >= 256) {
          this.observedAgentRoutes.delete(this.observedAgentRoutes.keys().next().value!)
        }
        const sessions = this.observedAgentRoutes.get(key) ?? new Set<string>()
        for (const id of sessionIds) {
          if (sessions.has(id)) continue
          if (sessions.size >= 128) sessions.delete(sessions.values().next().value!)
          sessions.add(id)
          changed = true
        }
        this.observedAgentRoutes.set(key, sessions)
      }
    }
    if (changed) this.changed()
  }

  protected agentRuntimePolicySessionIds(
    registration: Registration,
    capability: AgentRuntimeCapability,
    ownerSession?: string,
  ): readonly string[] {
    if (registration.manifest.schemaVersion === 1) return []
    const declaration = registration.manifest.capabilities.find(item => item.name === capability)
    const scope = declaration?.scope as Record<string, unknown> | undefined
    if (!scope) return []
    if (
      Array.isArray(scope.sessionIds) && scope.task === undefined && scope.taskRequester === undefined
      && scope.authorityRequester === undefined
    ) return scope.sessionIds.filter(validAgentRuntimeSessionId)
    const route = agentPolicySessionRoute(capability, scope)
    if (!route) return []
    const identity = registration.identity
    const key = `${agentRuntimeIdentityKey({ source: identity.source, pluginId: identity.id })}\u0000${route}`
    const ids = new Set(this.observedAgentRoutes.get(key) ?? [])
    if (ownerSession && validAgentRuntimeSessionId(ownerSession)) ids.add(ownerSession)
    for (const record of this.policyRecords.values()) {
      if (
        !isPermissionPolicyRecordV4(record) || record.key.profileId !== this.profileId
        || record.key.identity.source !== identity.source || record.key.identity.pluginId !== identity.id
        || record.key.capability !== capability || !Array.isArray(record.key.scope.sessionIds)
        || record.key.scope.sessionIds.length !== 1
      ) continue
      const sessionId = record.key.scope.sessionIds[0]
      if (!validAgentRuntimeSessionId(sessionId)) continue
      const expected = this.agentRuntimePolicyRecord(registration, capability, sessionId, record.policy)
      if (permissionRecordKeyV4(expected) === permissionRecordKeyV4(record)) ids.add(sessionId)
    }
    return [...ids]
  }
  /** Include task-command policies as separate settings from any route policy. */
  protected agentRuntimePolicyTargets(
    registration: Registration,
    capability: AgentRuntimeCapability,
    policy: CordisXPermissionPolicyV2,
    ownerSession?: string,
  ): readonly {
    readonly record: CordisXPermissionPolicyRecordV4 | AgentCreatePolicy
    readonly taskCommand?: string
  }[] {
    const targets: { record: CordisXPermissionPolicyRecordV4 | AgentCreatePolicy; taskCommand?: string }[] = this
      .agentRuntimePolicySessionIds(registration, capability, ownerSession).map(sessionId => ({
        record: this.agentRuntimePolicyRecord(registration, capability, sessionId, policy),
      }))
    const declaration = registration.manifest.capabilities.find(item => item.name === capability)
    const create = agentCreatePolicyForRequest(
      this.profileId,
      registration.identity,
      declaration,
      'host-create',
      policy,
    )
    if (create) targets.unshift({ record: create })
    const task = declaration && agentPolicyTaskCommand(capability, declaration.scope as Record<string, unknown>)
    if (!task) return targets
    const identity = registration.identity
    const key = `${
      agentRuntimeIdentityKey({ source: identity.source, pluginId: identity.id })
    }\u0000\u0001task:${task.commandId}`
    const ids = new Set(this.observedAgentRoutes.get(key) ?? [])
    if (ownerSession && validAgentRuntimeSessionId(ownerSession)) ids.add(ownerSession)
    for (const existing of this.policyRecords.values()) {
      if (
        !isPermissionPolicyRecordV4(existing) || existing.key.profileId !== this.profileId
        || existing.key.identity.source !== identity.source || existing.key.identity.pluginId !== identity.id
        || existing.key.capability !== capability || !Array.isArray(existing.key.scope.sessionIds)
        || existing.key.scope.sessionIds.length !== 1
      ) continue
      const sessionId = existing.key.scope.sessionIds[0]
      if (!validAgentRuntimeSessionId(sessionId)) continue
      const expected = this.agentRuntimeTaskPolicyRecord(registration, capability, sessionId, existing.policy)
      if (permissionRecordKeyV4(expected) === permissionRecordKeyV4(existing)) ids.add(sessionId)
    }
    return [
      ...targets,
      ...[...ids].map(sessionId => ({
        record: this.agentRuntimeTaskPolicyRecord(registration, capability, sessionId, policy),
        taskCommand: task.commandId,
      })),
    ]
  }
  /** Review one declared Session without granting its route or task lease. */
  reviewScopedAgentRuntimePolicy(
    identity: CordisXPluginIdentity,
    capability: AgentRuntimeCapability,
    fingerprint: string,
    policy: CordisXPermissionPolicyV2,
  ) {
    const registration = this.registration(identity)
    if (!registration || registration.manifest.schemaVersion === 1 || !isAgentRuntimePermission(capability)) {
      throw new Error('Agent Session permission is unavailable')
    }
    if (!['ask', 'allow-persistent', 'deny-persistent'].includes(policy)) {
      throw new Error('Agent Session permission is unavailable')
    }
    const candidates = this.agentRuntimePolicyTargets(registration, capability, policy).map(item => item.record)
      .filter(record => record.key.securityFingerprint === fingerprint)
    if (candidates.length !== 1) throw new Error('Agent Session permission is unavailable')
    const record = candidates[0]!
    const previous = this.policyRecords.get(persistedPermissionRecordKey(record))
    return {
      record,
      observed: isPermissionPolicyRecordV4(previous) || isAgentCreatePolicy(previous)
        ? previous.policy
        : 'ask' as const,
    }
  }

  async setScopedAgentRuntimePolicy(
    identity: CordisXPluginIdentity,
    capability: AgentRuntimeCapability,
    fingerprint: string,
    policy: CordisXPermissionPolicyV2,
  ): Promise<void> {
    const registration = this.registration(identity)
    if (!registration) throw new Error('Agent Session permission is unavailable')
    const { record } = this.reviewScopedAgentRuntimePolicy(identity, capability, fingerprint, policy)
    const key = persistedPermissionRecordKey(record), previous = this.policyRecords.get(key)
    const publish = () => {
      this.policyRecords.set(key, record)
      this.fenceAgentRuntime(identity, 'permission-revoked', registration.token)
    }
    const assertCurrent = () => {
      if (!this.isRegistered(registration) || this.policyRecords.get(key) !== previous) {
        throw new Error('Agent Session permission was invalidated')
      }
    }
    if (isAgentCreatePolicy(record) && this.store.canAdoptStandaloneV6 !== undefined) {
      await this.commitAgentCreatePolicyRecords([record], publish, assertCurrent)
      return
    }
    if (isPermissionPolicyRecordV4(record) && this.store.canAdoptStandaloneV4 !== undefined) {
      await this.commitHostDomPolicyRecords([record], publish, assertCurrent)
      return
    }
    publish()
    this.changed()
    try {
      if (isAgentCreatePolicy(record)) {
        if (!this.store.writeV6) throw new Error('Agent creation policy persistence is unavailable')
        await this.store.writeV6([record])
      } else await this.persistV4([record])
    } catch (error) {
      if (previous === undefined) this.policyRecords.delete(key)
      else this.policyRecords.set(key, previous)
      this.fenceAgentRuntime(identity, 'permission-revoked', registration.token)
      this.changed()
      throw error
    }
  }

  /** Adopt a service-confirmed exact Session policy and retire old Agent leases. */
  async adoptOwnerScopedAgentRuntimePolicy(
    input: StandaloneDomPolicyAdoption & { readonly signal?: AbortSignal; readonly onUnknown?: () => void },
  ): Promise<boolean> {
    try {
      if (
        input.signal?.aborted || typeof input.origin !== 'boolean' || !/^[A-Za-z0-9._:-]{1,160}$/u.test(input.requestId)
        || input.updates.length !== 1 || input.expected.length > 1 || input.candidate.length !== 1
      ) return false
      const registration = this.registration(input.identity)
      if (!registration || registration.generation.moduleGeneration !== input.moduleGeneration) return false
      if (!input.origin) await this.hostDomPolicyCommitTail
      if (input.signal?.aborted || !this.isRegistered(registration)) return false
      const update = input.updates[0]
      if (
        !isAgentCreatePolicy(update)
        && (!isPermissionPolicyRecordV4(update) || !isAgentRuntimePermission(update.key.capability))
      ) return false
      const sessions = isAgentCreatePolicy(update) ? undefined : update.key.scope.sessionIds
      if (
        !isAgentCreatePolicy(update)
        && (!Array.isArray(sessions) || sessions.length !== 1 || !validAgentRuntimeSessionId(sessions[0]))
      ) return false
      const candidates = this.agentRuntimePolicyTargets(
        registration,
        update.key.capability as AgentRuntimeCapability,
        update.policy,
        Array.isArray(sessions) ? sessions[0] : undefined,
      )
      if (
        !candidates.some(item => JSON.stringify(item.record) === JSON.stringify(update))
        || JSON.stringify(input.candidate[0]) !== JSON.stringify(update)
      ) return false
      const key = persistedPermissionRecordKey(update)
      const current = this.policyRecords.get(key)
      if (JSON.stringify(input.expected) !== JSON.stringify(current === undefined ? [] : [current])) return false
      if (input.origin) {
        return !!input.onUnknown && (isAgentCreatePolicy(update)
          ? this.adoptPendingStandaloneAgentCreatePolicy(input.requestId, [update], input.onUnknown)
          : this.adoptPendingStandaloneHostDomPolicy(input.requestId, [update], () => {}, input.onUnknown))
      }
      this.policyRecords.set(key, update)
      this.fenceAgentRuntime(input.identity, 'permission-revoked', registration.token)
      this.changed()
      return true
    } catch {
      return false
    }
  }
  /** Connected by the Host runtime only; plugins never receive the broker. */
  setAgentTaskScopeValidator(
    validate: NonNullable<typeof this.taskScopeValidator>,
    readback: NonNullable<typeof this.taskScopeReadback>,
  ): void {
    this.taskScopeValidator = validate
    this.taskScopeReadback = readback
  }

  /** Installs the current opaque transport generation. Replacing it fences every lease. */
  replaceAgentRuntimeConnection(connection: AgentRuntimeConnection): void {
    if (!validAgentRuntimeConnection(connection)) throw new Error('Agent Session runtime connection is invalid')
    if (sameAgentRuntimeConnection(this.agentRuntimeConnection, connection)) return
    this.agentRuntimeConnection = Object.freeze({ ...connection })
    this.fenceAgentRuntime(undefined, 'connection-replaced')
    this.playgroundScenarioAgentRuntimeRoutes.clear()
  }

  clearAgentRuntimeConnection(): void {
    if (this.agentRuntimeConnection === undefined) return
    this.agentRuntimeConnection = undefined
    this.fenceAgentRuntime(undefined, 'connection-replaced')
    this.playgroundScenarioAgentRuntimeRoutes.clear()
  }

  /** Host Router only: records the active same-plugin route projection. */
  replaceAgentRuntimeRouteScope(scope: AgentRuntimeRouteScope): void {
    if (!validAgentRuntimeRoute(scope)) throw new Error('Agent Session runtime route scope is invalid')
    const routeKey = `${agentRuntimeIdentityKey(scope.owner)}\u0000${scope.routeId}`
    if (!this.observedAgentRoutes.has(routeKey) && this.observedAgentRoutes.size >= 256) {
      this.observedAgentRoutes.delete(this.observedAgentRoutes.keys().next().value!)
    }
    const sessions = this.observedAgentRoutes.get(routeKey) ?? new Set<string>()
    const newlyObserved = !sessions.has(scope.params.sessionId)
    if (!sessions.has(scope.params.sessionId) && sessions.size >= 128) sessions.delete(sessions.values().next().value!)
    sessions.add(scope.params.sessionId)
    this.observedAgentRoutes.set(routeKey, sessions)
    const key = agentRuntimeIdentityKey(scope.owner)
    const previous = this.agentRuntimeRoutes.get(key)
    const next = Object.freeze({
      ...scope,
      owner: Object.freeze({ ...scope.owner }),
      params: Object.freeze({ ...scope.params }),
    })
    if (previous !== undefined && !sameAgentRuntimeRoute(previous, next)) {
      this.agentRuntimeRoutes.set(key, next)
      this.clearPlaygroundScenarioAgentRuntimeRoutes(previous.routeInstanceId)
      this.fenceAgentRuntime({ source: previous.owner.source, id: previous.owner.pluginId }, 'route-replaced')
      if (newlyObserved) this.changed()
      return
    }
    this.agentRuntimeRoutes.set(key, next)
    if (newlyObserved) this.changed()
  }

  revokeAgentRuntimeRoute(routeInstanceId: string): void {
    if (!validAgentRuntimeOpaqueId(routeInstanceId)) return
    for (const [key, route] of this.agentRuntimeRoutes) {
      if (route.routeInstanceId !== routeInstanceId) continue
      this.agentRuntimeRoutes.delete(key)
      this.clearPlaygroundScenarioAgentRuntimeRoutes(route.routeInstanceId)
      this.fenceAgentRuntime({ source: route.owner.source, id: route.owner.pluginId }, 'route-replaced')
    }
  }

  /** Scope-checked, revocable authorization using the shared development default. */
  async authorizeAgentRuntime(
    input: Readonly<{
      identity: CordisXPluginIdentity
      capability: AgentRuntimeCapability
      sessionId: string
      scopeSource: AgentRuntimeScopeSource
      connection: AgentRuntimeConnection
      view?: PluginGenerationView
    }>,
  ): Promise<AgentRuntimeAuthorization> {
    const registration = this.registration(input.identity, input.view)
    if (
      registration === undefined || !validAgentRuntimeSessionId(input.sessionId)
      || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
      || (registration.manifest.schemaVersion !== 5 && registration.manifest.schemaVersion !== 6
        && registration.manifest.schemaVersion !== 7 && registration.manifest.schemaVersion !== 8
        && registration.manifest.schemaVersion !== 9 && registration.manifest.schemaVersion !== 10
        && registration.manifest.schemaVersion !== 11 && registration.manifest.schemaVersion !== 12
        && registration.manifest.schemaVersion !== 13 && registration.manifest.schemaVersion !== 16)
    ) return Object.freeze({ authorized: false })
    if (
      registration.manifest.$schema
        !== `https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v${registration.manifest.schemaVersion}.schema.json`
    ) return Object.freeze({ authorized: false })
    const declaration = registration.manifest.capabilities.find((
      item,
    ): item is Extract<typeof item, { readonly name: AgentRuntimeCapability }> => (
      item.name === input.capability && isAgentRuntimePermission(item.name)
    ))
    if (declaration === undefined) return Object.freeze({ authorized: false })
    const declaredSessionIds = 'sessionIds' in declaration.scope ? declaration.scope.sessionIds : undefined
    const authorityRequester = 'authorityRequester' in declaration.scope
      ? declaration.scope.authorityRequester
      : undefined
    const rationale = 'rationale' in declaration ? declaration.rationale : undefined
    let revision = this.policyRecords.revision
    if (!await this.agentRuntimeScopeCurrent(registration, input, declaredSessionIds, authorityRequester)) {
      return Object.freeze({ authorized: false })
    }
    if (
      !this.isAuthorizationCurrent(registration, revision)
      || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
    ) {
      return Object.freeze({ authorized: false })
    }
    const policyKey = this.agentRuntimePolicyKey(registration, input.capability, input.sessionId, input.scopeSource)
    const policy = this.policyRecords.get(policyKey)
    if (isPermissionPolicyRecordV4(policy) && policy.policy === 'deny-persistent') {
      return Object.freeze({ authorized: false })
    }
    const futurePolicy = agentCreatePolicyForRequest(
      this.profileId,
      registration.identity,
      declaration,
      input.scopeSource.kind,
    )
    const future = futurePolicy && this.policyRecords.get(persistedPermissionRecordKey(futurePolicy))
    if (isAgentCreatePolicy(future) && future.policy === 'deny-persistent') return Object.freeze({ authorized: false })
    const persistentCreate = isAgentCreatePolicy(future) && future.policy === 'allow-persistent' ? future : undefined
    if (persistentCreate) {
      const moduleGeneration = registration.generation.moduleGeneration
      const artifact = registration.artifact
      if (!this.ownerAgentOnce || !moduleGeneration || !artifact || input.scopeSource.kind !== 'host-create') {
        return Object.freeze({ authorized: false })
      }
      let accepted = false
      try {
        accepted = await this.ownerAgentOnce({
          moduleGeneration,
          artifact: { version: artifact.version, integrity: artifact.integrity },
          record: this.agentRuntimePolicyRecord(registration, input.capability, input.sessionId, 'ask'),
          createScope: input.scopeSource,
          persistentCreateFingerprint: persistentCreate.key.securityFingerprint,
        })
      } catch { /* Only the owner can authorize the use of its persistent policy. */ }
      if (
        !accepted || !this.isAuthorizationCurrent(registration, revision)
        || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
        || !await this.agentRuntimeScopeCurrent(registration, input, declaredSessionIds, authorityRequester)
        || !this.isAuthorizationCurrent(registration, revision)
      ) return Object.freeze({ authorized: false })
    }
    const development = this.developmentPermission(registration, input.capability)
    if (
      !development && !persistentCreate && (!isPermissionPolicyRecordV4(policy) || policy.policy !== 'allow-persistent')
    ) {
      const task = input.scopeSource.kind === 'host-agent-task'
        ? input.scopeSource
        : input.scopeSource.kind === 'host-agent-task-authority'
        ? input.scopeSource.lease.taskSource
        : undefined
      const display = (value: string): string => value.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 512)
      const taskReason = task === undefined ? undefined : Object.freeze({
        namespace: 'permission',
        key: 'agent-runtime.task-approval',
        fallback: `${input.capability} for command ${display(task.commandId)}; operation ${
          display(task.operationId)
        }; requester Session ${display(task.sessionId)}${
          input.capability === 'approvals.answer' ? `; authority Session ${display(input.sessionId)}` : ''
        }`,
      })
      const promptDeclaration: CordisXCapabilityDeclaration = Object.freeze({
        name: input.capability as CordisXPlatformCapability,
        required: declaration.required,
        reason: taskReason ?? rationale?.description ?? Object.freeze({
          namespace: 'permission',
          key: `agent-runtime.${input.capability}`,
          fallback: `${input.capability} for one exact Agent Session`,
        }),
        scope: Object.freeze({ sessionIds: Object.freeze([input.sessionId]) }),
      })
      let decision: Exclude<CordisXPermissionDecision, 'ask'> | 'timeout' | 'cancelled'
      let timer: ReturnType<typeof setTimeout> | undefined
      const abort = new AbortController()
      const pending = Object.freeze({ identity: registration.identity, registrationToken: registration.token, abort })
      this.pendingAgentRuntimePrompts.add(pending)
      try {
        decision = await Promise.race([
          this.prompt.request({
            identity: input.identity,
            declaration: promptDeclaration,
            requested: Object.freeze({ agentSessionId: input.sessionId }),
            signal: abort.signal,
          }),
          new Promise<'timeout'>(resolve => {
            timer = setTimeout(() => resolve('timeout'), this.promptTimeoutMs)
          }),
          new Promise<'cancelled'>(resolve =>
            abort.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
          ),
        ])
      } catch {
        decision = 'deny'
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        this.pendingAgentRuntimePrompts.delete(pending)
        abort.abort()
      }
      if (decision !== 'allow' && decision !== 'allow-once') return Object.freeze({ authorized: false })
      if (
        !this.isAuthorizationCurrent(registration, revision)
        || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
        || !await this.agentRuntimeScopeCurrent(registration, input, declaredSessionIds, authorityRequester)
        || !this.isAuthorizationCurrent(registration, revision)
        || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
      ) {
        return Object.freeze({ authorized: false })
      }
      const scope = declaration.scope as Record<string, unknown>
      const ownerEligible = Array.isArray(declaredSessionIds) && declaredSessionIds.includes(input.sessionId)
          && scope.task === undefined && scope.taskRequester === undefined && scope.authorityRequester === undefined
        || input.scopeSource.kind === 'host-route' && agentPolicySessionRoute(input.capability, scope) !== undefined
        || declaredSessionIds === undefined && input.scopeSource.kind === 'host-exact'
          && agentPolicySessionRoute(input.capability, scope)?.startsWith('unbound:') === true
      const taskScope = input.scopeSource.kind === 'host-agent-task'
          || input.scopeSource.kind === 'host-agent-task-authority'
        ? input.scopeSource
        : undefined
      const createScope = input.scopeSource.kind === 'host-create' ? input.scopeSource : undefined
      if (
        decision === 'allow-once' && this.ownerAgentOnce
        && (ownerEligible || taskScope !== undefined || createScope !== undefined)
      ) {
        const moduleGeneration = registration.generation.moduleGeneration
        const artifact = registration.artifact
        if (!moduleGeneration || !artifact) return Object.freeze({ authorized: false })
        const record = this.agentRuntimePolicyRecord(registration, input.capability, input.sessionId, 'ask', taskScope)
        let accepted = false
        try {
          accepted = await this.ownerAgentOnce({
            moduleGeneration,
            artifact: { version: artifact.version, integrity: artifact.integrity },
            record,
            ...(taskScope === undefined ? {} : { taskScope }),
            ...(createScope === undefined ? {} : { createScope }),
          })
        } catch { /* Owner review failure never grants a lease. */ }
        if (
          !accepted || !this.isAuthorizationCurrent(registration, revision)
          || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
          || !await this.agentRuntimeScopeCurrent(registration, input, declaredSessionIds, authorityRequester)
          || !this.isAuthorizationCurrent(registration, revision)
          || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
        ) return Object.freeze({ authorized: false })
      }
      if (decision === 'allow') {
        const record = taskScope === undefined
          ? this.agentRuntimePolicyRecord(registration, input.capability, input.sessionId, 'allow-persistent')
          : this.agentRuntimeTaskPolicyRecord(registration, input.capability, input.sessionId, 'allow-persistent')
        try {
          await this.persistV4([record])
        } catch {
          return Object.freeze({ authorized: false })
        }
        if (
          !this.isAuthorizationCurrent(registration, revision)
          || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
          || !await this.agentRuntimeScopeCurrent(registration, input, declaredSessionIds, authorityRequester)
          || !this.isAuthorizationCurrent(registration, revision)
          || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
        ) {
          return Object.freeze({ authorized: false })
        }
        this.policyRecords.set(permissionRecordKeyV4(record), record)
        revision++
        this.changed()
      }
    }
    if (
      !this.isAuthorizationCurrent(registration, revision)
      || !sameAgentRuntimeConnection(this.agentRuntimeConnection, input.connection)
    ) return Object.freeze({ authorized: false })
    const taskSource =
      input.scopeSource.kind === 'host-agent-task' || input.scopeSource.kind === 'host-agent-task-authority'
        ? input.scopeSource
        : undefined
    const existing = [...this.agentRuntimeLeases.values()].find(item => (
      item.taskSource === taskSource
      && item.identity.source === input.identity.source && item.identity.id === input.identity.id
      && item.capability === input.capability && item.lease.sessionId === input.sessionId
      && sameAgentRuntimeConnection(item.connection, input.connection)
      && item.routeInstanceId
        === (input.scopeSource.kind === 'host-route' ? input.scopeSource.routeInstanceId : undefined)
      && item.moduleGeneration === registration.generation.moduleGeneration
    ))
    if (existing !== undefined) return Object.freeze({ authorized: true, lease: existing.lease })
    const lease = Object.freeze({ leaseId: crypto.randomUUID(), sessionId: input.sessionId })
    this.agentRuntimeLeases.set(
      lease.leaseId,
      Object.freeze({
        lease,
        identity: Object.freeze({ ...input.identity }),
        capability: input.capability,
        ...(taskSource === undefined ? {} : { taskSource }),
        connection: Object.freeze({ ...input.connection }),
        ...(input.scopeSource.kind === 'host-route'
          ? { routeInstanceId: input.scopeSource.routeInstanceId, routeSessionId: input.scopeSource.params.sessionId }
          : {}),
        ...(registration.generation.moduleGeneration === undefined
          ? {}
          : { moduleGeneration: registration.generation.moduleGeneration }),
      }),
    )
    return Object.freeze({ authorized: true, lease })
  }

  isAgentRuntimeLeaseActive(identity: CordisXPluginIdentity, leaseId: string, view?: PluginGenerationView): boolean {
    const lease = this.agentRuntimeLeases.get(leaseId)
    const registration = this.registration(identity, view)
    return lease !== undefined && registration !== undefined
      && lease.identity.source === identity.source && lease.identity.id === identity.id
      && lease.moduleGeneration === registration.generation.moduleGeneration
      && sameAgentRuntimeConnection(lease.connection, this.agentRuntimeConnection)
      && (lease.taskSource === undefined
        || this.taskScopeValidator?.(identity, lease.capability, lease.lease.sessionId, lease.taskSource) === true)
      && (lease.routeInstanceId === undefined || this.agentRuntimeRouteValues().some(route => (
        route.routeInstanceId === lease.routeInstanceId
        && route.params.sessionId === (lease.routeSessionId ?? lease.lease.sessionId)
        && route.owner.source === identity.source && route.owner.pluginId === identity.id
      )))
  }

  subscribeAgentRuntimePermissionFences(listener: (fence: AgentRuntimePermissionFence) => void): () => void {
    this.agentRuntimeFenceListeners.add(listener)
    return () => this.agentRuntimeFenceListeners.delete(listener)
  }

  /** Development composition receives this opaque authority; production does not create one. */
  createDevelopmentAgentRuntimePolicySeedAuthority(): DevelopmentAgentRuntimePolicySeedAuthority {
    const authority = Object.freeze({})
    this.developmentAgentRuntimeSeeds.add(authority)
    return authority
  }

  /** Host Playground only: mint authority for an exact scenario route beside the visible Room route. */
  createPlaygroundScenarioAgentRuntimeRouteAuthority(): PlaygroundScenarioAgentRuntimeRouteAuthority {
    const authority = Object.freeze({})
    this.playgroundScenarioAgentRuntimeRouteAuthorities.add(authority)
    return authority
  }

  /**
   * Add one temporary exact route to this broker without replacing the visible
   * Room route. Cleanup is idempotent and fences only leases from this route.
   */
  activatePlaygroundScenarioAgentRuntimeRoute(
    authority: PlaygroundScenarioAgentRuntimeRouteAuthority,
    baseRouteInstanceId: string,
    scope: AgentRuntimeRouteScope,
  ): () => void {
    if (!this.playgroundScenarioAgentRuntimeRouteAuthorities.has(authority)) {
      throw new Error('Playground scenario Agent Session route authority is invalid')
    }
    if (!validAgentRuntimeOpaqueId(baseRouteInstanceId) || !validAgentRuntimeRoute(scope)) {
      throw new Error('Playground scenario Agent Session route scope is invalid')
    }
    const primary = this.agentRuntimeRoutes.get(agentRuntimeIdentityKey(scope.owner))
    if (
      primary === undefined || primary.routeInstanceId !== baseRouteInstanceId
      || primary.owner.source !== scope.owner.source || primary.owner.pluginId !== scope.owner.pluginId
      || primary.routeId !== scope.routeId || primary.path !== scope.path
      || scope.routeInstanceId === baseRouteInstanceId
    ) {
      throw new Error('Playground scenario Agent Session route does not match the active Room route')
    }
    if (this.playgroundScenarioAgentRuntimeRoutes.has(scope.routeInstanceId)) {
      throw new Error('Playground scenario Agent Session route instance is already active')
    }
    const record = Object.freeze({
      route: Object.freeze({
        ...scope,
        owner: Object.freeze({ ...scope.owner }),
        params: Object.freeze({ ...scope.params }),
      }),
      baseRouteInstanceId,
    })
    this.playgroundScenarioAgentRuntimeRoutes.set(scope.routeInstanceId, record)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.playgroundScenarioAgentRuntimeRoutes.get(scope.routeInstanceId) !== record) return
      this.playgroundScenarioAgentRuntimeRoutes.delete(scope.routeInstanceId)
      this.fenceAgentRuntimeRouteInstance(scope.routeInstanceId, 'route-replaced')
    }
  }

  /** Host Playground Shell only: mount an exact route from a captured Room binding. */
  activateCapturedPlaygroundScenarioAgentRuntimeRoute(
    authority: PlaygroundScenarioAgentRuntimeRouteAuthority,
    scope: AgentRuntimeRouteScope,
  ): () => void {
    if (!this.playgroundScenarioAgentRuntimeRouteAuthorities.has(authority)) {
      throw new Error('Playground scenario Agent Session route authority is invalid')
    }
    if (!validAgentRuntimeRoute(scope) || this.playgroundScenarioAgentRuntimeRoutes.has(scope.routeInstanceId)) {
      throw new Error('Playground scenario captured Agent Session route scope is invalid')
    }
    const record = Object.freeze({
      route: Object.freeze({
        ...scope,
        owner: Object.freeze({ ...scope.owner }),
        params: Object.freeze({ ...scope.params }),
      }),
      baseRouteInstanceId: scope.routeInstanceId,
    })
    this.playgroundScenarioAgentRuntimeRoutes.set(scope.routeInstanceId, record)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.playgroundScenarioAgentRuntimeRoutes.get(scope.routeInstanceId) !== record) return
      this.playgroundScenarioAgentRuntimeRoutes.delete(scope.routeInstanceId)
      this.fenceAgentRuntimeRouteInstance(scope.routeInstanceId, 'route-replaced')
    }
  }

  async seedAgentRuntimePolicies(
    authority: DevelopmentAgentRuntimePolicySeedAuthority,
    identity: CordisXPluginIdentity,
    entries: readonly Readonly<
      {
        capability: AgentRuntimeCapability
        sessionIds: readonly [string, ...string[]]
        policy: CordisXPermissionPolicyV2
      }
    >[],
  ): Promise<void> {
    if (!this.developmentAgentRuntimeSeeds.has(authority)) {
      throw new Error('Agent Session policy seed authority is invalid')
    }
    const records = entries.map(entry => {
      if (entry.sessionIds.length !== 1 || !validAgentRuntimeSessionId(entry.sessionIds[0])) {
        throw new Error('Agent Session seed requires one exact SessionId')
      }
      if (!isAgentRuntimePermission(entry.capability)) throw new Error('Agent Session seed capability is unsupported')
      return this.agentRuntimePolicyRecordForIdentity(identity, entry.capability, entry.sessionIds[0]!, entry.policy)
    })
    for (const record of records) this.policyRecords.set(permissionRecordKeyV4(record), record)
    this.fenceAgentRuntime(identity, 'permission-revoked')
    this.changed()
    await this.persistV4(records)
  }

  private async agentRuntimeScopeCurrent(
    registration: Registration,
    input: {
      identity: CordisXPluginIdentity
      sessionId: string
      capability: AgentRuntimeCapability
      scopeSource: AgentRuntimeScopeSource
    },
    declaredScope: unknown,
    authorityRequester: unknown,
  ): Promise<boolean> {
    if (!this.validAgentRuntimeScopeSource(registration, input, declaredScope, authorityRequester)) return false
    if (input.scopeSource.kind !== 'host-agent-task' && input.scopeSource.kind !== 'host-agent-task-authority') {
      return true
    }
    try {
      return await this.taskScopeReadback?.(input.identity, input.capability, input.sessionId, input.scopeSource)
          === true && this.validAgentRuntimeScopeSource(registration, input, declaredScope, authorityRequester)
    } catch {
      return false
    }
  }

  protected validAgentRuntimeScopeSource(
    registration: Registration,
    input: Readonly<{ sessionId: string; capability: AgentRuntimeCapability; scopeSource: AgentRuntimeScopeSource }>,
    declaredScope: unknown,
    authorityRequester: unknown,
  ): boolean {
    const declaration = registration.manifest.capabilities.find(item => item.name === input.capability)
    const taskScope = declaration !== undefined && 'task' in declaration.scope ? declaration.scope.task : undefined
    const taskRequester = declaration !== undefined && 'taskRequester' in declaration.scope
      ? declaration.scope.taskRequester
      : undefined
    if (input.scopeSource.kind === 'host-agent-task' || input.scopeSource.kind === 'host-agent-task-authority') {
      if (
        registration.manifest.schemaVersion !== 12 && registration.manifest.schemaVersion !== 13
          && registration.manifest.schemaVersion !== 16
        || declaredScope !== undefined && input.scopeSource.kind === 'host-agent-task-authority'
      ) return false
      const source = input.scopeSource.kind === 'host-agent-task'
        ? input.scopeSource
        : input.scopeSource.lease.taskSource
      const selector = input.scopeSource.kind === 'host-agent-task' ? taskScope : taskRequester
      return selector !== undefined && selector.kind === 'agent-task-command' && selector.commandId === source.commandId
        && source.owner.pluginId === `${registration.identity.source}:${registration.identity.id}`
        && this.taskScopeValidator?.(registration.identity, input.capability, input.sessionId, input.scopeSource)
          === true
    }
    if (
      (taskScope !== undefined && declaredScope === undefined)
      || (taskRequester !== undefined && authorityRequester === undefined)
    ) return false
    if (input.scopeSource.kind === 'host-create') {
      return input.capability === 'agents.create'
        && input.scopeSource.reservedSessionId === input.sessionId
        && declaredScope === undefined && authorityRequester === undefined
    }
    if (input.scopeSource.kind === 'host-exact') {
      return input.scopeSource.exactSessionId === input.sessionId
        && authorityRequester === undefined
        && (declaredScope === undefined || (Array.isArray(declaredScope) && declaredScope.includes(input.sessionId)))
    }
    if (Array.isArray(declaredScope)) {
      return authorityRequester === undefined
        && declaredScope.length === 1 && declaredScope[0] === input.sessionId
    }
    const source = input.scopeSource
    const route = this.agentRuntimeRouteValues().find(candidate => (
      candidate.owner.source === registration.identity.source
      && candidate.owner.pluginId === registration.identity.id
      && candidate.routeInstanceId === source.routeInstanceId
    ))
    if (
      route === undefined
      || route.routeInstanceId !== source.routeInstanceId
      || route.routeId !== source.routeId
      || route.path !== source.path
      || route.params.sessionId !== source.params.sessionId
    ) return false
    if (isHostRouteSessionScopeBinding(declaredScope)) {
      return authorityRequester === undefined
        && route.params.sessionId === input.sessionId
        && declaredScope.routeId === route.routeId
        && declaredScope.param === 'sessionId'
    }
    return declaredScope === undefined
      && (registration.manifest.schemaVersion === 8 || registration.manifest.schemaVersion === 9
        || registration.manifest.schemaVersion === 10 || registration.manifest.schemaVersion === 11
        || registration.manifest.schemaVersion === 12 || registration.manifest.schemaVersion === 13
        || registration.manifest.schemaVersion === 16)
      && input.capability === 'approvals.answer'
      && input.sessionId !== route.params.sessionId
      && isApprovalAuthorityRequesterRouteScope(authorityRequester)
      && authorityRequester.requester.routeId === route.routeId
      && authorityRequester.requester.param === 'sessionId'
  }

  protected agentRuntimePolicyRecord(
    registration: Registration,
    capability: AgentRuntimeCapability,
    sessionId: string,
    policy: CordisXPermissionPolicyV2,
    scopeSource?: AgentRuntimeScopeSource,
  ): CordisXPermissionPolicyRecordV4 {
    return this.agentRuntimePolicyRecordForIdentity(registration.identity, capability, sessionId, policy, scopeSource, {
      schema: registration.manifest.$schema,
      declaration: registration.manifest.capabilities.find(item => item.name === capability),
    })
  }

  protected agentRuntimePolicyRecordForIdentity(
    identity: CordisXPluginIdentity,
    capability: AgentRuntimeCapability,
    sessionId: string,
    policy: CordisXPermissionPolicyV2,
    scopeSource?: AgentRuntimeScopeSource,
    manifestScope?: unknown,
  ): CordisXPermissionPolicyRecordV4 {
    const task = scopeSource?.kind === 'host-agent-task'
      ? scopeSource
      : scopeSource?.kind === 'host-agent-task-authority'
      ? scopeSource.lease.taskSource
      : undefined
    return agentRuntimePolicyRecord({
      profileId: this.profileId,
      identity: { source: identity.source, pluginId: identity.id },
      capability,
      sessionId,
      policy,
      ...(task === undefined ? {} : { task, manifestScope }),
    })
  }

  protected agentRuntimeTaskPolicyRecord(
    registration: Registration,
    capability: AgentRuntimeCapability,
    sessionId: string,
    policy: CordisXPermissionPolicyV2,
  ): CordisXPermissionPolicyRecordV4 {
    const declaration = registration.manifest.capabilities.find(item => item.name === capability)
    const taskPolicy = declaration && agentPolicyTaskCommand(capability, declaration.scope as Record<string, unknown>)
    if (!declaration || !taskPolicy) throw new Error('Agent task permission is unavailable')
    return agentRuntimePolicyRecord({
      profileId: this.profileId,
      identity: { source: registration.identity.source, pluginId: registration.identity.id },
      capability,
      sessionId,
      policy,
      taskPolicy,
      manifestScope: { declaration },
    })
  }

  protected agentRuntimePolicyKey(
    registration: Registration,
    capability: AgentRuntimeCapability,
    sessionId: string,
    scopeSource?: AgentRuntimeScopeSource,
  ): string {
    const task = scopeSource?.kind === 'host-agent-task' || scopeSource?.kind === 'host-agent-task-authority'
    return permissionRecordKeyV4(
      task
        ? this.agentRuntimeTaskPolicyRecord(registration, capability, sessionId, 'ask')
        : this.agentRuntimePolicyRecord(registration, capability, sessionId, 'ask', scopeSource),
    )
  }

  protected fenceAgentRuntime(
    identity: CordisXPluginIdentity | undefined,
    code: AgentRuntimePermissionFence['code'],
    registrationToken?: object,
  ): void {
    // Equal-looking connections/routes may be retired and later recreated (ABA).
    // Unregister is independently fenced by its unique registration token.
    if (code !== 'plugin-generation-replaced') this.policyRecords.invalidate()
    if (code === 'plugin-generation-replaced' && identity !== undefined) {
      const prefix = `${agentRuntimeIdentityKey({ source: identity.source, pluginId: identity.id })}\u0000`
      for (const key of this.observedAgentRoutes.keys()) {
        if (key.startsWith(prefix)) this.observedAgentRoutes.delete(key)
      }
      for (const [routeInstanceId, record] of this.playgroundScenarioAgentRuntimeRoutes) {
        if (record.route.owner.source === identity.source && record.route.owner.pluginId === identity.id) {
          this.playgroundScenarioAgentRuntimeRoutes.delete(routeInstanceId)
        }
      }
    }
    for (const pending of this.pendingAgentRuntimePrompts) {
      if (
        identity !== undefined && (pending.identity.source !== identity.source || pending.identity.id !== identity.id)
      ) continue
      if (registrationToken !== undefined && pending.registrationToken !== registrationToken) continue
      pending.abort.abort()
      this.pendingAgentRuntimePrompts.delete(pending)
    }
    for (const [leaseId, lease] of this.agentRuntimeLeases) {
      if (identity !== undefined && (lease.identity.source !== identity.source || lease.identity.id !== identity.id)) {
        continue
      }
      this.agentRuntimeLeases.delete(leaseId)
      const fence = Object.freeze({ identity: lease.identity, sessionId: lease.lease.sessionId, code })
      for (const listener of this.agentRuntimeFenceListeners) {
        try {
          listener(fence)
        } catch { /* fences are authoritative; observers are isolated */ }
      }
    }
  }

  protected agentRuntimeRouteValues(): readonly AgentRuntimeRouteScope[] {
    return [
      ...this.agentRuntimeRoutes.values(),
      ...[...this.playgroundScenarioAgentRuntimeRoutes.values()].map(record => record.route),
    ]
  }

  protected fenceAgentRuntimeRouteInstance(routeInstanceId: string, code: AgentRuntimePermissionFence['code']): void {
    this.policyRecords.invalidate()
    for (const [leaseId, lease] of this.agentRuntimeLeases) {
      if (lease.routeInstanceId !== routeInstanceId) continue
      this.agentRuntimeLeases.delete(leaseId)
      const fence = Object.freeze({ identity: lease.identity, sessionId: lease.lease.sessionId, code })
      for (const listener of this.agentRuntimeFenceListeners) {
        try {
          listener(fence)
        } catch { /* fences are authoritative; observers are isolated */ }
      }
    }
  }

  protected clearPlaygroundScenarioAgentRuntimeRoutes(baseRouteInstanceId: string): void {
    for (const [routeInstanceId, record] of this.playgroundScenarioAgentRuntimeRoutes) {
      if (record.baseRouteInstanceId !== baseRouteInstanceId) continue
      this.playgroundScenarioAgentRuntimeRoutes.delete(routeInstanceId)
      this.fenceAgentRuntimeRouteInstance(routeInstanceId, 'route-replaced')
    }
  }
}
