import { VisibleContinuationSessions } from './service-continuation-events.js'
import { platformContinuationSessionKey } from '../launcher/platform-continuation-store.js'
import { permittedTaskBindingSize } from '../platform-turn-files.js'
import { webContinuationAccess, webContinuationPrincipal } from './service-reviewed-continuation.js'
import { prepareContinuationObservation, prepareContinuationStart } from './service-continuation-observations.js'
import { platformObservation } from '../platform-observation.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { isPermissionPolicyRecordV2, persistedPermissionRecordKey } from '../permission-persistence.js'
import type { CordisXPlatformAdapter } from '../renderer/platform/platform-service.js'
import { ownerDeclaredRuntimePolicy } from './owner-adapter-runtime-declaration.js'
import {
  executeServiceTaskRequest,
  ownerTaskPolicy,
  parseServiceTaskRequest,
} from './service-renderer-task-operations.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import { captureWebDevelopmentRuntime } from './service-web-development-permission.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('renderer-tasks-aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('renderer-tasks-aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Route task operations under the current service-owned plugin policy or one-use grant. */
export function createServiceRendererTasks(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap: ServiceRendererBootstrap
  readonly platform: CordisXPlatformAdapter
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
}): ManagerRendererChannel {
  const peerCatalog = new VisibleContinuationSessions()
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || !permittedTaskBindingSize(payload, Buffer.byteLength(payload), 256 * 1024)) {
        throw new Error('renderer-tasks-unavailable')
      }
      const raw: unknown = JSON.parse(payload)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('renderer-tasks-unavailable')
      const value = raw as Record<string, unknown>
      if (
        Object.keys(value).some(key =>
          !['version', 'requestId', 'token', 'authorizationRequestId', 'operation', 'input'].includes(key)
        )
        || value.version !== 1 || typeof value.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(value.requestId)
        || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/u.test(value.token)
        || typeof value.authorizationRequestId !== 'string'
        || !/^[A-Za-z0-9-]{1,96}$/u.test(value.authorizationRequestId)
        || !value.input || typeof value.input !== 'object' || Array.isArray(value.input)
      ) throw new Error('renderer-tasks-unavailable')
      if (value.operation === 'continuation-preview' || value.operation === 'continuation-reconcile') {
        return prepareContinuationObservation(
          input,
          context,
          value.operation,
          value.token,
          value.requestId,
          value.authorizationRequestId,
          value.input,
        )
      }
      if (value.operation === 'continuation-start') {
        return prepareContinuationStart(
          input,
          context,
          value.token,
          value.requestId,
          value.input,
        )
      }
      const request = parseServiceTaskRequest(value.operation, value.input)
      const guestReadOnly = input.bootstrap.permissionAccess.isGuestReadOnly?.(context) === true
      if (guestReadOnly && request.kind !== 'list' && request.kind !== 'read') {
        throw new Error('renderer-tasks-unavailable')
      }
      const initial = context.admitted !== true
      if (initial && request.kind !== 'list' && !(guestReadOnly && request.kind === 'read')) {
        throw new Error('renderer-tasks-unavailable')
      }
      const requestId = value.requestId
      const authorizationRequestId = value.authorizationRequestId
      const visibilityKey = value.token
      const principal = input.documents.principal(context, value.token, initial ? { initialRead: true } : {})
      if (principal.kind === 'candidate' && request.kind !== 'list') throw new Error('renderer-tasks-unavailable')
      const initialRead = initial
        ? input.bootstrap.permissionAccess.initialModel(context, principal.identity.id)
        : undefined
      const evidence = principal.kind === 'candidate'
        ? undefined
        : initialRead?.evidence ?? input.bootstrap.permissionAccess.evidence(context, principal.identity.id)
      const snapshot = initialRead?.snapshot ?? input.bootstrap.permissionAccess.snapshot(context)
      const current = () =>
        principal.isCurrent() && (initialRead
          ? initialRead.isCurrent()
          : (evidence === undefined || input.bootstrap.permissionAccess.isCurrentEvidence(evidence))
            && attachmentEqual(snapshot, input.bootstrap.permissionAccess.snapshot(context)))
      if (
        context.profileId !== input.profileId || evidence?.policyOnly === true || !current()
        || evidence && (!attachmentEqual(principal.identity, evidence.identity)
            || !attachmentEqual(principal.ownerIdentity, evidence.ownerIdentity)
            || principal.moduleGeneration !== evidence.moduleGeneration)
      ) throw new Error('renderer-tasks-unavailable')
      const digest = principal.kind === 'candidate' ? principal.digest : evidence!.digest
      const version = principal.kind === 'candidate' ? principal.version : evidence!.artifact.version
      const isReadOnly = platformObservation('platform-tasks', request.kind)
      return {
        // The one-use decision below is consumed at most once even if a reader disconnects.
        mode: isReadOnly ? 'read' : 'write',
        ...(principal.kind === 'candidate' ? {} : { requiresIdleMutationFence: true as const }),
        channelConfigurationIndependent: true,
        dispatch: async () => {
          let effectDispatched = false
          const runDispatch = async () => {
            if (initialRead && !await initialRead.verifyCurrent()) throw new Error('renderer-tasks-unavailable')
            const development = evidence?.development
            const staged = development
              ? undefined
              : await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, digest)
            const source = development?.candidate.build.identitySource ?? staged?.identitySource
            const manifest = development?.candidate.build.manifest ?? staged?.manifest.runtimeManifest
            const actualDigest = development?.candidate.build.digest ?? staged?.digest
            const actualId = development?.candidate.build.id ?? staged?.manifest.id
            const actualVersion = development?.candidate.build.version ?? staged?.manifest.version
            const integrity = development?.candidate.build.digest ?? staged?.artifactIntegrity ?? staged?.digest
            if (
              !current() || !manifest || actualDigest !== digest || source !== principal.ownerIdentity.source
              || actualId !== principal.identity.id || actualVersion !== version
              || evidence && integrity !== evidence.artifact.integrity
            ) throw new Error('renderer-tasks-unavailable')
            const record = ownerTaskPolicy({
              request,
              profileId: input.profileId,
              identity: principal.ownerIdentity,
              manifest,
            })
            const policies = snapshot.filter(policy =>
              persistedPermissionRecordKey(policy) === persistedPermissionRecordKey(record)
            )
            if (policies.length > 1) throw new Error('renderer-tasks-unavailable')
            const policy = policies[0]
            if (
              policy && (!isPermissionPolicyRecordV2(policy)
                || !ownerDeclaredRuntimePolicy({
                  manifest,
                  pluginId: principal.identity.id,
                  record: policy,
                }))
            ) {
              throw new Error('renderer-tasks-unavailable')
            }
            let certifiedCurrent: (() => Promise<boolean>) | undefined
            let developmentCurrent: (() => Promise<boolean>) | undefined
            if (!guestReadOnly && (policy?.policy !== 'allow-persistent' || development !== undefined)) {
              if (policy !== undefined && !['ask', 'allow-persistent'].includes(policy.policy)) {
                throw new Error('renderer-tasks-unavailable')
              }
              if (development) {
                developmentCurrent = await captureWebDevelopmentRuntime({
                  ...development,
                  context,
                  principal: {
                    pluginId: principal.ownerIdentity.id,
                    source: principal.ownerIdentity.source,
                    moduleGeneration: principal.moduleGeneration,
                  },
                  request,
                  current,
                  loadPolicies: async () => {
                    if (initialRead) {
                      if (!await initialRead.verifyCurrent()) throw new Error('renderer-tasks-unavailable')
                      return snapshot
                    }
                    return input.bootstrap.permissionAccess.snapshot(context)
                  },
                })
                if (!developmentCurrent) throw new Error('renderer-tasks-unavailable')
              } else if (staged) {
                certifiedCurrent = await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
              }
              const runtimeGrant = certifiedCurrent === undefined && developmentCurrent === undefined
                && principal.kind !== 'candidate'
                && input.bootstrap.permissionAccess.runtimeOnceGrants.consume(context, {
                  requestId: authorizationRequestId,
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  ...(initial ? { initial: true as const } : {}),
                })
              const activationGrant = certifiedCurrent !== undefined || developmentCurrent !== undefined || runtimeGrant
                || input.bootstrap.permissionAccess.runtimeOnceGrants.consumeActivation({
                  ...(principal.kind === 'candidate' ? { transactionId: principal.transactionId } : {}),
                  record,
                  moduleGeneration: principal.moduleGeneration,
                  digest,
                  rendererId: context.rendererId,
                  policyRevision: runtimeGrantPolicyRevision(snapshot),
                })
              if (!activationGrant) throw new Error('renderer-tasks-unavailable')
            }
            if (
              !current() || certifiedCurrent && !await certifiedCurrent()
              || developmentCurrent && !await developmentCurrent()
            ) {
              throw new Error('renderer-tasks-unavailable')
            }
            const execute = async (platform: Parameters<typeof executeServiceTaskRequest>[0]['platform']) => {
              if (
                !current() || certifiedCurrent && !await certifiedCurrent()
                || developmentCurrent && !await developmentCurrent()
              ) {
                throw new Error('renderer-tasks-unavailable')
              }
              return await executeServiceTaskRequest({
                request,
                scope: record.key.scope,
                platform,
                current,
                source: 'web',
                attachmentScope: { homeDir: input.homeDir, profileId: input.profileId },
                markEffect: () => {
                  effectDispatched = true
                },
              })
            }
            let result: unknown
            if (request.kind === 'list' || request.kind === 'models' || request.kind === 'runtime-targets') {
              result = await execute(input.platform)
            } else {
              if (!input.platform.withExactProviderGeneration) throw new Error('renderer-tasks-unavailable')
              const providerId = request.kind === 'create'
                ? request.input.model.providerId
                : request.input.session.providerId
              result = await input.platform.withExactProviderGeneration(
                providerId,
                async adapter => await execute({ ...adapter, listTasks: value => input.platform.listTasks(value) }),
              )
            }
            // This metadata is issued by the journal owner. A runtime projection cannot attest to a transfer.
            if (
              request.kind === 'read' && result && typeof result === 'object' && 'value' in result
              && result.value && typeof result.value === 'object' && 'continuationEvents' in result.value
            ) {
              const { continuationEvents: _untrusted, ...session } = result.value
              result = { ...result, value: session }
            }
            if (
              request.kind === 'list' && result && typeof result === 'object' && 'value' in result
              && result.value && typeof result.value === 'object' && 'sessions' in result.value
              && Array.isArray(result.value.sessions)
              && result.value.sessions.some(item => item && typeof item === 'object' && 'continuationEvents' in item)
            ) {
              result = {
                ...result,
                value: {
                  ...result.value,
                  sessions: result.value.sessions.map(item => {
                    if (!item || typeof item !== 'object' || !('continuationEvents' in item)) return item
                    const { continuationEvents: _untrusted, ...session } = item as Record<string, unknown>
                    return session
                  }),
                },
              }
            }
            let beforeEvents: unknown
            if (
              request.kind === 'read' && !initial && !guestReadOnly && current() && input.platform.webContinuation
              && result && typeof result === 'object' && 'ok' in result && result.ok === true
            ) {
              await input.platform.webContinuation.reconnect(
                request.input.session,
                () => webContinuationPrincipal(input, context, principal.identity.id).actor,
                review =>
                  webContinuationAccess(input, context, principal.identity.id, review.request, { reviewed: review }),
              ).catch(() => {})
              if (
                input.platform.webContinuation.events && 'value' in result && result.value
                && typeof result.value === 'object'
              ) {
                const person = webContinuationPrincipal(input, context, principal.identity.id)
                const events = await input.platform.webContinuation.events(
                  {
                    profileId: context.profileId,
                    pluginId: person.actor.pluginId,
                    sourceLocator: person.sourceLocator,
                  },
                  request.input.session,
                  peer => peerCatalog.visible(context.signal, visibilityKey, peer),
                ).catch(() => undefined)
                if (!current()) throw new Error('renderer-tasks-unavailable')
                if (events) {
                  beforeEvents = result
                  result = { ...result, value: { ...result.value, continuationEvents: events } }
                }
              }
            }
            if (
              request.kind === 'list' && !initial && principal.kind !== 'candidate' && current()
              && input.platform.webContinuation
              && (input.platform.webContinuation.eventsForSessions || input.platform.webContinuation.events)
              && result && typeof result === 'object' && 'ok' in result && result.ok === true
              && 'value' in result && result.value && typeof result.value === 'object'
              && 'sessions' in result.value && Array.isArray(result.value.sessions)
            ) {
              const sessions = result.value.sessions as readonly Record<string, unknown>[]
              const refs: { providerId: string; remoteSessionId: string }[] = []
              const pageKeys = new Set<string>()
              for (const item of sessions) {
                const ref = item?.ref as { providerId?: unknown; remoteSessionId?: unknown } | undefined
                if (ref && typeof ref.providerId === 'string' && typeof ref.remoteSessionId === 'string') {
                  const normalized = { providerId: ref.providerId, remoteSessionId: ref.remoteSessionId }
                  refs.push(normalized)
                  pageKeys.add(platformContinuationSessionKey(normalized))
                }
              }
              if (refs.length > 0) {
                const webContinuation = input.platform.webContinuation
                const person = webContinuationPrincipal(input, context, principal.identity.id)
                const origin = {
                  profileId: context.profileId,
                  pluginId: person.actor.pluginId,
                  sourceLocator: person.sourceLocator,
                }
                const peerVisible = (peer: { providerId: string; remoteSessionId: string }) =>
                  pageKeys.has(platformContinuationSessionKey(peer))
                  || peerCatalog.visible(context.signal, visibilityKey, peer)
                const eventsByKey = webContinuation.eventsForSessions
                  ? await webContinuation.eventsForSessions(origin, refs, peerVisible).catch(() => undefined)
                  : await (async () => {
                    const map = new Map<
                      string,
                      import('../platform-continuation.js').CordisXPlatformContinuationEventsV1
                    >()
                    for (const ref of refs) {
                      const key = platformContinuationSessionKey(ref)
                      if (map.has(key)) continue
                      const events = await webContinuation.events!(origin, ref, peerVisible)
                      if (events.events.length > 0) map.set(key, events)
                    }
                    return map
                  })().catch(() => undefined)
                if (!current()) throw new Error('renderer-tasks-unavailable')
                if (eventsByKey && eventsByKey.size > 0) {
                  beforeEvents = result
                  result = {
                    ...result,
                    value: {
                      ...result.value,
                      sessions: sessions.map(item => {
                        const ref = item?.ref as { providerId?: unknown; remoteSessionId?: unknown } | undefined
                        if (!ref || typeof ref.providerId !== 'string' || typeof ref.remoteSessionId !== 'string') {
                          return item
                        }
                        const events = eventsByKey.get(
                          platformContinuationSessionKey({
                            providerId: ref.providerId,
                            remoteSessionId: ref.remoteSessionId,
                          }),
                        )
                        return events && events.events.length > 0 ? { ...item, continuationEvents: events } : item
                      }),
                    },
                  }
                }
              }
            }
            if (initialRead && !await initialRead.verifyCurrent()) throw new Error('renderer-tasks-unavailable')
            const maxResponseBytes = request.kind === 'runtime-targets' ? 8 * 1024 * 1024 : 2 * 1024 * 1024
            if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) {
              if (!beforeEvents || Buffer.byteLength(JSON.stringify(beforeEvents)) > maxResponseBytes) {
                throw new Error('renderer-tasks-unavailable')
              }
              result = beforeEvents
            }
            if (
              !initial && (input.platform.webContinuation?.events || input.platform.webContinuation?.eventsForSessions)
              && (request.kind === 'read' || request.kind === 'list')
            ) {
              const policyKey = persistedPermissionRecordKey(record)
              const policyCurrent = input.bootstrap.permissionAccess.runtimeOnceGrants.observePolicyKey(policyKey)
              if (current()) {
                peerCatalog.rememberResult(context.signal, visibilityKey, request.kind, result, policyCurrent)
              }
            }
            return { requestId, ok: true, value: result }
          }
          try {
            return isReadOnly ? await raceReadAbort(runDispatch(), context.signal) : await runDispatch()
          } catch {
            return {
              requestId,
              ok: true,
              value: effectDispatched
                ? {
                  ok: false,
                  error: {
                    code: 'adapter-failure',
                    message: 'The service could not confirm whether the task operation completed.',
                    retryable: false,
                  },
                }
                : { ok: false, error: { code: 'adapter-unavailable', message: 'Service task unavailable' } },
            }
          }
        },
      }
    },
  }
}
