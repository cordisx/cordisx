import { expect, it } from 'vitest'
import { prepareManagedNativeDispatch } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'
import {
  draftAction,
  draftScope,
  harness,
  requestId,
  threadAction,
  threadScope,
} from './fixtures/native-submission-controller-harness.js'

it.each(['openai', 'config'] as const)(
  'binds the existing %s thread model and rejects target or service changes before dispatch',
  async source => {
    let nativeProvider = source === 'openai' ? 'openai' : 'provider-a'
    const h = harness({
      scope: threadScope,
      providerSource: () => 'config',
      readThreadProvider: async () => nativeProvider,
      prepareConfiguredProvider: async () => ({ 'model_providers.provider-a.base_url': 'https://fixture.invalid' }),
    })
    const effective = { providerId: nativeProvider, model: 'user-model' }
    h.setSnapshot({ revision: 4, effective })
    const prepare = () => h.controller.prepareSubmission(threadScope, threadAction)
    const request = (token: string, threadId = 'thread-1') => ({
      method: 'turn/start' as const,
      threadId,
      requestId,
      operationToken: token,
    })
    const first = await prepare()
    if (first.kind !== 'allow-original') throw new Error('expected a Host-bound send')
    expect(await h.controller.consumeMarkedRequest(request(first.operationToken, 'different-thread')))
      .toEqual({ kind: 'reject', reason: 'request-mismatch' })
    const second = await prepare()
    if (second.kind !== 'allow-original') throw new Error('expected another Host-bound send')
    const dispatch = await h.controller.consumeMarkedRequest(request(second.operationToken))
    expect(dispatch).toMatchObject({ kind: 'dispatch', providerId: effective.providerId, model: 'user-model' })
    if (dispatch.kind !== 'dispatch') throw new Error('expected dispatch')
    const nativeParams = { threadId: 'thread-1', model: 'stale-native-model' }
    prepareManagedNativeDispatch(
      { method: 'turn/start' },
      nativeParams,
      {},
      dispatch,
      'cordisx.operation_token',
      { object: () => undefined, configuredOverrides: () => ({}) },
    )
    expect(nativeParams.model).toBe('user-model')
    nativeProvider = 'different-provider'
    expect(await h.controller.authorizeMarkedRequest(request(second.operationToken))).toBe(false)
    nativeProvider = effective.providerId
    const third = await prepare()
    if (third.kind !== 'allow-original') throw new Error('expected a third Host-bound send')
    expect(await h.controller.consumeMarkedRequest(request(third.operationToken))).toMatchObject({ kind: 'dispatch' })
    h.setSnapshot({ revision: 5, effective: { providerId: effective.providerId, model: 'new-user-model' } })
    expect(await h.controller.authorizeMarkedRequest(request(third.operationToken))).toBe(false)
    await h.controller.dispose()
  },
)

it.each(['openai', 'config'] as const)(
  'binds the selected provider and model for a new %s draft without changing native authentication',
  async source => {
    const provider = source === 'openai' ? 'openai' : 'provider-a'
    const composerScope = { ...draftScope, composerId: 'composer' }
    let documentIsCurrent = true
    const h = harness({
      scope: composerScope,
      strictSnapshots: true,
      providerSource: () => 'config',
      readThreadProvider: async () => provider,
      captureDraftDocument: async () => 42,
      revalidateDraftDocument: async (_scope, origin) => documentIsCurrent && origin === 42,
      prepareConfiguredProvider: async () => ({ 'model_providers.provider-a.base_url': 'https://fixture.invalid' }),
    })
    h.setSnapshot({ revision: 4, effective: { providerId: provider, model: 'user-model' } })
    const prepared = await h.controller.prepareSubmission(composerScope, draftAction)
    if (prepared.kind !== 'allow-original') throw new Error('expected a bound draft')
    const request = { method: 'thread/start' as const, requestId, operationToken: prepared.operationToken }
    const consumed = await h.controller.consumeMarkedRequest(request)
    expect(consumed).toMatchObject({ kind: 'dispatch', providerId: provider, model: 'user-model' })
    if (consumed.kind !== 'dispatch') throw new Error('expected a native dispatch')
    expect(consumed.configOverrides).toMatchObject({ model_provider: provider, model: 'user-model' })
    if (source === 'openai') expect(consumed.configOverrides).not.toHaveProperty('model_providers.openai')
    if (source === 'config') {
      expect(consumed.configOverrides).toHaveProperty('model_providers.provider-a.base_url', 'https://fixture.invalid')
    }
    documentIsCurrent = false
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(false)
    documentIsCurrent = true
    const retry = await h.controller.prepareSubmission(composerScope, draftAction)
    if (retry.kind !== 'allow-original') throw new Error('expected a second bound draft')
    const start = { ...request, requestId: 'start-second', operationToken: retry.operationToken }
    expect(await h.controller.consumeMarkedRequest(start)).toMatchObject({ kind: 'dispatch', model: 'user-model' })
    expect(await h.controller.authorizeMarkedRequest(start)).toBe(true)
    await h.controller.completeMarkedRequest({ ...start, succeeded: true, boundThreadId: 'thread-1' })
    const turn = {
      method: 'turn/start' as const,
      threadId: 'thread-1',
      requestId: 'first-turn',
      operationToken: retry.operationToken,
    }
    expect(await h.controller.consumeMarkedRequest(turn)).toMatchObject({ kind: 'dispatch', model: 'user-model' })
    expect(await h.controller.authorizeMarkedRequest(turn)).toBe(true)
    await h.controller.completeMarkedRequest({ ...turn, succeeded: true })
    await h.controller.dispose()
  },
)

it.each(['generation', 'owner'] as const)(
  'rechecks managed %s after an asynchronous scope validation and before forwarding',
  async change => {
    let generation = 'service-provider-a-1'
    let owner = 'owner-a'
    const h = harness({
      scope: threadScope,
      providerSource: () => 'managed',
      readThreadProvider: async () => 'provider-a',
      readManagedIdentity: async (_provider, expected) => generation === expected ? owner : undefined,
    })
    const prepared = await h.controller.prepareSubmission(threadScope, threadAction)
    if (prepared.kind !== 'allow-original') throw new Error('expected a managed token')
    const request = {
      method: 'turn/start' as const,
      threadId: 'thread-1',
      requestId,
      operationToken: prepared.operationToken,
    }
    expect(await h.controller.consumeMarkedRequest(request)).toMatchObject({ kind: 'dispatch', model: 'model-a' })
    h.runtimeRevalidate.mockImplementationOnce(async () => {
      if (change === 'generation') generation = 'new-generation'
      else owner = 'owner-b'
      return true
    })
    expect(await h.controller.authorizeMarkedRequest(request)).toBe(false)
    await h.controller.dispose()
  },
)
