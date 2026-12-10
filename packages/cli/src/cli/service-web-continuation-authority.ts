import { continuationEvents, continuationEventsForSessions } from './service-continuation-events.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  ServiceCodexPlatformContinuation,
  ServicePlatformContinuationAuthority,
} from './service-codex-platform-continuation.js'
import type { ReviewedContinuationAccess, ServiceWebContinuation } from './service-reviewed-continuation.js'
import { samePlatformContinuationSession } from '../launcher/platform-continuation-store.js'
import type { ServiceContinuationSourceOwner } from './service-continuation-source-owner.js'
import type { CordisXPlatformContinuationModelRefV1 } from '../platform-continuation.js'

type SourceAuthority = Pick<
  ServicePlatformContinuationAuthority,
  'inspectCodexSourceConfiguration' | 'isChannelSession' | 'inspectAcpWebSource'
>
const equalModel = (a: CordisXPlatformContinuationModelRefV1, b: CordisXPlatformContinuationModelRefV1) =>
  a.providerId === b.providerId && a.modelId === b.modelId

/** A signed start is required even when ordinary source read and destination create are already allowed. */
export class ServiceWebContinuationAuthority implements ServicePlatformContinuationAuthority {
  private readonly active = new AsyncLocalStorage<
    { access: ReviewedContinuationAccess; reviewedId?: string; route?: string }
  >()
  private readonly receivers = new Map<
    string,
    { access: ReviewedContinuationAccess; cwd: string; operationId: string; route: string }
  >()
  readonly inspectCodexSourceConfiguration: SourceAuthority['inspectCodexSourceConfiguration']
  readonly inspectAcpWebSource: NonNullable<SourceAuthority['inspectAcpWebSource']>
  readonly isChannelSession: SourceAuthority['isChannelSession']
  constructor(
    private readonly owner: ServiceContinuationSourceOwner,
    sources: SourceAuthority,
    private readonly routeRevision: (
      model: CordisXPlatformContinuationModelRefV1,
      actual?: { serviceId: string; baseUrl: string; key: string },
    ) => Promise<string | undefined>,
  ) {
    this.inspectCodexSourceConfiguration = sources.inspectCodexSourceConfiguration
    this.inspectAcpWebSource = sources.inspectAcpWebSource ?? (async () => undefined)
    this.isChannelSession = sources.isChannelSession
  }
  authorizeContinuation: ServicePlatformContinuationAuthority['authorizeContinuation'] = async (actor, input) => {
    const access = this.active.getStore()?.access
    const route = await this.routeRevision(input.target)
    if (
      !access || !route || access.actor.actorKey !== actor.actorKey || access.actor.pluginId !== actor.pluginId
      || access.actor.profileId !== actor.profileId
      || !samePlatformContinuationSession(access.selection.source, input.source)
      || !equalModel(access.selection.target, input.target)
      || !access.current() || !await access.allowsTarget(input.cwd)
    ) return { authorized: false }
    return { authorized: true, permissionRevision: JSON.stringify([access.revision, route]) }
  }
  runWithSourceFence: ServicePlatformContinuationAuthority['runWithSourceFence'] = (input, execute) => {
    const context = this.active.getStore()
    if (
      !context || input.operationId !== context.reviewedId || !context.access.current()
      || !samePlatformContinuationSession(context.access.selection.source, input.source)
    ) {
      return Promise.resolve({
        ok: false,
        error: { code: 'permission-denied', message: 'The exact reviewed start is unavailable.' },
      })
    }
    return this.owner.runWithSourceFence(input, current => execute(() => current() && context.access.current()))
  }
  confirmWorkerRoute: NonNullable<ServicePlatformContinuationAuthority['confirmWorkerRoute']> = async input => {
    const op = this.active.getStore(),
      permit = this.receivers.get(JSON.stringify([input.destination.providerId, input.destination.remoteSessionId]))
    const selection = op?.reviewedId === input.operationId
      ? op
      : permit?.operationId === input.operationId
      ? permit
      : undefined
    if (
      !selection || !selection.access.current()
      || selection.access.selection.target.providerId !== input.destination.providerId
      || selection.access.selection.target.modelId !== input.modelId || !selection.route
    ) return false
    return selection.route === await this.routeRevision(selection.access.selection.target, input)
  }
  authorizeHistoryRead: ServicePlatformContinuationAuthority['authorizeHistoryRead'] = async request => {
    const key = JSON.stringify([request.destination.providerId, request.destination.remoteSessionId])
    const permit = this.receivers.get(key)
    if (!permit) return false
    if (!permit.access.policyCurrent()) {
      this.receivers.delete(key)
      return false
    }
    if (!permit.access.current()) return false
    const { access, cwd, operationId, route } = permit
    if (
      request.actor !== JSON.stringify([access.actor.actorKey, access.actor.pluginId, access.actor.profileId])
      || !samePlatformContinuationSession(access.selection.source, request.source)
      || !equalModel(access.selection.target, request.target)
      || !await access.allowsTarget(cwd) || route !== await this.routeRevision(request.target)
    ) return false
    const state = await (await this.owner.openStore()).load()
    const operation = state.operations[operationId]
    return !!operation && operation.state === 'applied' && operation.actor === request.actor && !!operation.destination
      && (!operation.requestedEffort || operation.requestedEffort === request.receiverEffort)
      && samePlatformContinuationSession(operation.destination, request.destination)
      && samePlatformContinuationSession(operation.source, request.source)
      && equalModel(operation.target, request.target) && request.historyCategories.length > 0
      && request.historyCategories.every(category => operation.historyCategories?.includes(category))
      && access.current()
  }
  bind(service: ServiceCodexPlatformContinuation): ServiceWebContinuation {
    return {
      events: async (origin, session, visible) =>
        continuationEvents(await this.owner.existingState(), origin, session, visible),
      eventsForSessions: async (origin, sessions, visible) =>
        continuationEventsForSessions(await this.owner.existingState(), origin, sessions, visible),
      reconnect: async (destination, principal, prove) => {
        const key = JSON.stringify([destination.providerId, destination.remoteSessionId]),
          prior = this.receivers.get(key)
        if (!prior || prior.access.current() || !prior.access.reviewed || !prior.access.policyCurrent()) return
        const actor = principal(), old = prior.access.actor
        if (old.profileId !== actor.profileId || old.pluginId !== actor.pluginId || old.actorKey !== actor.actorKey) {
          return
        }
        const renewed = await prove(prior.access.reviewed)
        if (
          !renewed.current() || !prior.access.policyCurrent() || !await renewed.allowsTarget(prior.cwd)
          || prior.route !== await this.routeRevision(renewed.selection.target) || this.receivers.get(key) !== prior
        ) return
        if (renewed.current() && prior.access.policyCurrent()) this.receivers.set(key, { ...prior, access: renewed })
      },
      preview: (access, input) => this.active.run({ access }, () => service.preview(access.actor, input)),
      reconcile: async (actor, input) => {
        const result = await service.reconcile(actor, input)
        if (!result.ok || result.value.state !== 'applied') return result
        const value = result.value
        const permit = this.receivers.get(
          JSON.stringify([value.destination.providerId, value.destination.remoteSessionId]),
        )
        const sameActor = permit?.access.actor.actorKey === actor.actorKey
          && permit.access.actor.pluginId === actor.pluginId && permit.access.actor.profileId === actor.profileId
        if (
          permit && sameActor && permit.operationId === value.operationId && permit.access.current()
          && permit.access.policyCurrent() && permit.route === await this.routeRevision(permit.access.selection.target)
        ) {
          return result
        }
        return {
          ok: true,
          value: {
            contract: value.contract,
            state: 'unknown',
            operationId: value.operationId,
            destination: value.destination,
          },
        }
      },
      start: async (access, input) => {
        const route = await this.routeRevision(input.target)
        if (!route || !access.current()) {
          return { ok: false, error: { code: 'permission-denied', message: 'The reviewed recipient is unavailable.' } }
        }
        let approvedCwd: string | undefined
        const operationAccess = {
          ...access,
          allowsTarget: async (cwd: string) => {
            if (approvedCwd !== undefined && approvedCwd !== cwd || !await access.allowsTarget(cwd)) return false
            if (approvedCwd !== undefined && approvedCwd !== cwd) return false
            approvedCwd = cwd
            return true
          },
        }
        const result = await this.active.run(
          { access: operationAccess, reviewedId: input.operationId, route },
          () => service.start(access.actor, input),
        )
        if (result.ok && result.value.state === 'applied') {
          if (!approvedCwd || route !== await this.routeRevision(input.target) || !access.current()) {
            return {
              ok: true,
              value: {
                contract: result.value.contract,
                state: 'unknown',
                operationId: result.value.operationId,
                destination: result.value.destination,
              },
            }
          }
          for (const [key, entry] of this.receivers) if (!entry.access.policyCurrent()) this.receivers.delete(key)
          const dest = result.value.destination
          this.receivers.set(JSON.stringify([dest.providerId, dest.remoteSessionId]), {
            access,
            cwd: approvedCwd,
            operationId: input.operationId,
            route,
          })
        }
        return result
      },
    }
  }
}
