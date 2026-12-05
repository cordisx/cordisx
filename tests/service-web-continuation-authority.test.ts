import { describe, expect, it, vi } from 'vitest'
import { ServiceWebContinuationAuthority } from '../packages/cli/src/cli/service-web-continuation-authority.js'
import type { ReviewedContinuationAccess } from '../packages/cli/src/cli/service-reviewed-continuation.js'
import { normalizePlatformContinuationReview } from '../packages/cli/src/platform-continuation-review.js'

async function fixture(requestedEffort?: string) {
  const actor = { actorKey: 'artifact-owner', pluginId: 'test.client', profileId: 'profile' }
  const source = { providerId: 'local', remoteSessionId: 'source' }
  const target = { providerId: 'acp-claude-code-test', modelId: 'model' }
  const destination = { providerId: target.providerId, remoteSessionId: 'receiving-session' }
  const action = normalizePlatformContinuationReview({
    kind: 'start-session-continuation-v1',
    sourceLocator: 'a'.repeat(64),
    artifactIntegrity: 'sha256:' + 'b'.repeat(64),
    moduleGeneration: 'generation',
    pluginId: actor.pluginId,
    request: {
      contract: 'cordisx.platform-continuation-request/v1',
      operationId: 'operation',
      disclosureDigest: 'c'.repeat(64),
      mode: 'linked',
      source,
      target,
      historyCategories: ['user-text'],
      ...(requestedEffort
        ? {
          settings: {
            contract: 'cordisx.platform-creation-settings/v1',
            schemaVersion: 1,
            reasoningEffort: requestedEffort,
          },
        }
        : {}),
    },
  })
  const history = {
    actor: JSON.stringify([actor.actorKey, actor.pluginId, actor.profileId]),
    source,
    target,
    destination,
    historyCategories: ['user-text'] as const,
  }
  let current = true, policy = true, route = 'first-route'
  const access: ReviewedContinuationAccess = {
    actor,
    selection: { source, target },
    reviewed: action,
    revision: 'policy-revision',
    current: () => current && policy,
    policyCurrent: () => policy,
    allowsTarget: cwd => cwd === '/work' && policy,
  }
  const load = vi.fn(async () => ({ operations: { operation: { ...history, requestedEffort, state: 'applied' } } }))
  const authority = new ServiceWebContinuationAuthority(
    { openStore: async () => ({ load }) } as never,
    { inspectCodexSourceConfiguration: async () => undefined, isChannelSession: () => false },
    async (_model, actual) => actual?.baseUrl ?? route,
  )
  const start = vi.fn(async () => {
    const allowed = await authority.authorizeContinuation(actor, { source, target, cwd: '/work', mode: 'linked' })
    expect(allowed.authorized).toBe(true)
    return { ok: true, value: { state: 'applied', destination } }
  })
  const service = authority.bind({ start } as never)
  await service.start(access, action.request)
  return {
    start,
    authority,
    service,
    load,
    history,
    source,
    target,
    destination,
    actor,
    access,
    action,
    disconnect: () => current = false,
    revoke: () => policy = false,
    reroute: () => route = 'second-route',
  }
}

describe('continuation receiver lifetime', () => {
  it('checks the reviewed effort on each history read whenever the receipt binds one', async () => {
    const f = await fixture('high')
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(false)
    expect(await f.authority.authorizeHistoryRead({ ...f.history, receiverEffort: 'low' })).toBe(false)
    expect(await f.authority.authorizeHistoryRead({ ...f.history, receiverEffort: 'high' })).toBe(true)
  })
  it('rebinds a valid review to its reopened destination without dispatching another start', async () => {
    const f = await fixture()
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(true)
    f.disconnect()
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(false)
    const renew = vi.fn(async () => ({ ...f.access, current: () => true }))
    await f.service.reconnect(f.destination, () => ({ ...f.actor, profileId: 'other' }), renew)
    expect(renew).not.toHaveBeenCalled()
    await f.service.reconnect(f.destination, () => f.actor, renew)
    expect(renew).toHaveBeenCalledWith(f.action)
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(true)
    expect(await f.authority.authorizeHistoryRead({ ...f.history, historyCategories: ['tool'] })).toBe(false)
    expect(f.start).toHaveBeenCalledOnce()
  })
  it('retains revocation during reconnect and never stages a plugin for an unrelated read', async () => {
    const f = await fixture()
    const principal = vi.fn(() => f.actor)
    const renew = vi.fn(async () => ({ ...f.access, current: () => true }))
    await f.service.reconnect({ ...f.destination, remoteSessionId: 'unrelated' }, principal, renew)
    expect(principal).not.toHaveBeenCalled()
    f.disconnect()
    await f.service.reconnect(f.destination, principal, async () => {
      f.revoke()
      return await renew()
    })
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(false)
    expect(renew).toHaveBeenCalledOnce()
    await f.service.reconnect(f.destination, principal, renew)
    expect(renew).toHaveBeenCalledOnce()
  })
  it('requires the live recipient model route both for the worker and for a subsequent history read', async () => {
    const f = await fixture()
    const worker = {
      destination: f.destination,
      operationId: 'operation',
      serviceId: 'test',
      modelId: 'model',
      key: 'synthetic',
      baseUrl: 'first-route',
    }
    expect(await f.authority.confirmWorkerRoute(worker)).toBe(true)
    expect(await f.authority.confirmWorkerRoute({ ...worker, baseUrl: 'changed-route' })).toBe(false)
    f.reroute()
    expect(await f.authority.authorizeHistoryRead(f.history)).toBe(false)
    expect(f.load).not.toHaveBeenCalled()
  })
})
