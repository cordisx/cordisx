import { describe, expect, it, vi } from 'vitest'
import { actionOf } from '../packages/cli/src/launcher/native-submission-cdp-validation.js'
import {
  createNativeSubmissionController,
  type NativeSubmissionScope,
  type NativeSubmissionSelectionSnapshot,
} from '../packages/cli/src/launcher/native-submission-controller.js'
import { nativeEditLastUserTurn } from '../packages/cli/src/renderer/native-edit-last-user-turn.js'
import {
  type MutableNativeSubmitAuthority,
  NativeProviderSelectionClient,
  type NativeProviderSelectionCommandChannel,
  type NativeProviderSelectionProjection,
} from '../packages/cli/src/renderer/native-provider-selection-client.js'

const scope: NativeSubmissionScope = {
  targetId: 'target-1',
  rendererGeneration: 'renderer-1',
  navigationGeneration: 1,
  composerId: 'composer-1',
  threadId: 'thread-1',
}

async function createPipeline(input: {
  providerId: string
  model: string
  providerSource?: 'config' | 'remote' | 'managed'
  persistedProviderId?: string
  pending?: NativeSubmissionSelectionSnapshot['pending']
  pendingProviderIntent?: NativeSubmissionSelectionSnapshot['pendingProviderIntent']
  interruptedTurnId?: string
  turnContent?: unknown[]
  runtimeIdle?: boolean
  beforePrepare?: () => void | Promise<void>
  duringRevalidate?: () => void
  duringValidateSelection?: () => void
  dynamicProviderSource?: () => 'config' | 'remote' | 'managed' | undefined
}) {
  let snapshot: NativeSubmissionSelectionSnapshot = {
    revision: 5,
    effective: { providerId: input.providerId, model: input.model },
    ...(input.pending ? { pending: input.pending } : {}),
    ...(input.pendingProviderIntent ? { pendingProviderIntent: input.pendingProviderIntent } : {}),
  }
  let authority: MutableNativeSubmitAuthority = {
    scope,
    idle: true,
    effective: { providerId: input.providerId, model: input.model },
    reasoningEffort: 'high',
    serviceTier: 'default',
    nativeControlSignature: 'sig-1',
  }
  let interrupted = input.interruptedTurnId
  const fork = vi.fn(async () => ({ threadId: 'branch-thread' }))
  const remoteLease = {
    provider: {},
    serviceGeneration: 'remote-gen-1',
    validate: vi.fn(async () => true),
    dispose: vi.fn(async () => {}),
  }
  const prepareRemoteProvider = vi.fn(async () => remoteLease)
  const controller = createNativeSubmissionController({
    selection: {
      snapshot: () => snapshot,
      commitEffective: () => false,
      clearPending: () => false,
      commitContinuation: () => true,
    },
    credentials: { prepare: vi.fn() },
    runtime: {
      revalidate: vi.fn(async () => {
        input.duringRevalidate?.()
        return input.runtimeIdle ?? true
      }),
      readInterruptedTurn: vi.fn(async () => interrupted),
      revalidateContinuation: vi.fn(async () => true),
      resolveCreatedScope: async (draft, id) => ({ ...draft, threadId: id }),
    },
    existingThread: {
      switch: vi.fn(async () => {}),
      continue: fork,
      discardContinuation: vi.fn(async () => {}),
    },
    providerSource: id =>
      id === input.providerId
        ? (input.dynamicProviderSource ? input.dynamicProviderSource() : input.providerSource)
        : undefined,
    readThreadProvider: vi.fn(async () => input.persistedProviderId ?? input.providerId),
    prepareRemoteProvider,
    validateSelection: vi.fn(async () => {
      input.duringValidateSelection?.()
      return true
    }),
    createId: (() => {
      let n = 0
      return () => `opaque-edit-token-${String(++n).padStart(4, '0')}`
    })(),
  })

  const toProjection = (s: NativeSubmissionSelectionSnapshot): NativeProviderSelectionProjection => ({
    available: true,
    revision: s.revision,
    effective: s.effective,
    ...(s.pending
      ? {
        pending: {
          providerId: s.pending.providerId,
          model: s.pending.model,
          generation: s.pending.selectionGeneration,
          ...(s.pending.sendOnly ? { sendOnly: true } : {}),
          ...(s.pending.blockedReason ? { blockedReason: s.pending.blockedReason } : {}),
        },
      }
      : {}),
    ...(s.pendingProviderIntent ? { pendingProviderIntent: s.pendingProviderIntent } : {}),
  })

  const channel: NativeProviderSelectionCommandChannel = {
    selectionRead: vi.fn(async () => toProjection(snapshot)),
    selectionSelect: vi.fn(async req => {
      snapshot = {
        revision: snapshot.revision + 1,
        effective: { providerId: req.providerId, model: req.model },
      }
      return { status: 'accepted', revision: snapshot.revision, effective: snapshot.effective }
    }),
    selectionDiscard: vi.fn(async () => toProjection(snapshot)),
    submissionPrepare: vi.fn(async req => {
      const validated = actionOf(req.action)
      await input.beforePrepare?.()
      const res = await controller.prepareSubmission(req.scope, validated)
      return { ...res, status: res.kind } as any
    }),
    submissionConfirm: vi.fn(async () => ({ status: 'reject', reason: 'stale-operation' })),
    submissionCancel: vi.fn(async req => {
      await controller.cancel(req)
    }),
  }

  const notice = vi.fn()
  const sync = vi.fn(async () => {})
  const client = new NativeProviderSelectionClient(channel, () => authority, notice, sync)
  await client.refresh()

  const navigateContinuation = vi.fn()
  const owner = {
    snapshot: () => ({ scope: authority.scope, idle: authority.idle }),
    composer: () => ({ isConnected: true }) as HTMLElement,
    refreshInterruptedTurn: vi.fn(async () => interrupted),
    readEditTurn: vi.fn(async () => ({
      data: [{
        id: interrupted ?? 'completed-turn',
        items: [{ type: 'userMessage', content: input.turnContent ?? [{ type: 'text', text: 'original' }] }],
      }],
    })),
    submit: client.submitHook,
    navigateContinuation,
    cancelSubmission: (s: NativeSubmissionScope, token: string) => channel.submissionCancel({ scope: s, id: token }),
  }
  const manager = {
    resumeConversation: vi.fn(async () => ({ status: 'ready' })),
    getFollowUpContext: vi.fn(async () => ({ [Symbol.dispose]: vi.fn() })),
    startTurn: vi.fn(async () => undefined),
  }
  const original = vi.fn(async () => 'native-original-result')
  const edit = nativeEditLastUserTurn({ owners: () => [owner] })

  return {
    controller,
    client,
    channel,
    notice,
    sync,
    fork,
    prepareRemoteProvider,
    manager,
    original,
    navigateContinuation,
    edit,
    setSnapshot(next: NativeSubmissionSelectionSnapshot) {
      snapshot = next
    },
    setAuthority(next: MutableNativeSubmitAuthority) {
      authority = next
    },
    setInterrupted(next: string | undefined) {
      interrupted = next
    },
    request(turnId = interrupted ?? 'completed-turn') {
      return {
        hostId: 'local',
        threadId: 'thread-1',
        manager,
        options: {
          message: 'edited message',
          turnId,
          clientUserMessageId: 'msg-1',
          additionalContext: {},
        },
      }
    },
  }
}

describe('native edit and interrupted resume local pass-through pipeline', () => {
  it.each([
    { label: 'openai interrupted', providerId: 'openai', providerSource: undefined, interruptedTurnId: 'turn-1' },
    { label: 'openai completed', providerId: 'openai', providerSource: undefined, interruptedTurnId: undefined },
    {
      label: 'openai attachment',
      providerId: 'openai',
      providerSource: undefined,
      interruptedTurnId: 'turn-1',
      turnContent: [{ type: 'image', url: 'file:///tmp/screenshot.png' }],
    },
    {
      label: 'config interrupted',
      providerId: 'my-config',
      providerSource: 'config' as const,
      interruptedTurnId: 'turn-1',
    },
    {
      label: 'config completed',
      providerId: 'my-config',
      providerSource: 'config' as const,
      interruptedTurnId: undefined,
    },
  ])('admits $label edit via Host pass-through and delegates to original()', async scenario => {
    const h = await createPipeline({
      providerId: scenario.providerId,
      model: 'gpt-6.1-terra',
      providerSource: scenario.providerSource,
      interruptedTurnId: scenario.interruptedTurnId,
      turnContent: scenario.turnContent,
    })
    await expect(h.edit(h.request(), h.original)).resolves.toBe('native-original-result')
    expect(h.original).toHaveBeenCalledOnce()
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.manager.startTurn).not.toHaveBeenCalled()
    expect(h.notice).not.toHaveBeenCalled()
    await h.controller.dispose()
    h.client.dispose()
  })

  it('fails closed for local openai/config edit on pending switch, unsynchronized thread, scope mismatch, revision drift, or remote persisted mismatch', async () => {
    // 1. Pending provider switch
    const pending = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'turn-1',
      pending: { providerId: 'aiden', model: 'gpt-6.1-sol', selectionGeneration: 6 },
    })
    await expect(pending.edit(pending.request(), pending.original)).rejects.toThrow()
    expect(pending.original).not.toHaveBeenCalled()
    await pending.controller.dispose()
    pending.client.dispose()

    // 2. Send-only pending switch
    const sendOnly = await createPipeline({
      providerId: 'my-config',
      model: 'gpt-6.1-terra',
      providerSource: 'config',
      interruptedTurnId: 'turn-1',
      pending: { providerId: 'aiden', model: 'gpt-6.1-sol', selectionGeneration: 6, sendOnly: true },
    })
    await expect(sendOnly.edit(sendOnly.request(), sendOnly.original)).rejects.toThrow()
    expect(sendOnly.original).not.toHaveBeenCalled()
    await sendOnly.controller.dispose()
    sendOnly.client.dispose()

    // 3. Unsynchronized thread where retry fails
    const unsync = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'turn-1',
    })
    unsync.sync.mockRejectedValue(new Error('sync failed'))
    await unsync.client.select({ providerId: 'openai', model: 'gpt-6.1-terra' })
    await expect(unsync.edit(unsync.request(), unsync.original)).rejects.toThrow()
    expect(unsync.original).not.toHaveBeenCalled()
    await unsync.controller.dispose()
    unsync.client.dispose()

    // 4a. Host revision drift during Host prepare
    let hostDrifted: Awaited<ReturnType<typeof createPipeline>>
    hostDrifted = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'turn-1',
      duringRevalidate: () => {
        hostDrifted.setSnapshot({ revision: 99, effective: { providerId: 'openai', model: 'gpt-6.1-terra' } })
      },
    })
    await expect(hostDrifted.edit(hostDrifted.request(), hostDrifted.original)).rejects.toThrow()
    expect(hostDrifted.original).not.toHaveBeenCalled()
    await hostDrifted.controller.dispose()
    hostDrifted.client.dispose()

    // 4b. Renderer projection revision drift while submissionPrepare is in flight
    let clientDrifted: Awaited<ReturnType<typeof createPipeline>>
    clientDrifted = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'turn-1',
      beforePrepare: async () => {
        clientDrifted.setSnapshot({ revision: 99, effective: { providerId: 'openai', model: 'gpt-6.1-terra' } })
        await clientDrifted.client.refresh()
      },
    })
    await expect(clientDrifted.edit(clientDrifted.request(), clientDrifted.original)).rejects.toThrow()
    expect(clientDrifted.original).not.toHaveBeenCalled()
    await clientDrifted.controller.dispose()
    clientDrifted.client.dispose()

    // 5. Persisted thread provider is remote while snapshot claims openai
    const mismatched = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      persistedProviderId: 'aiden',
      interruptedTurnId: 'turn-1',
    })
    await expect(mismatched.edit(mismatched.request(), mismatched.original)).rejects.toThrow()
    expect(mismatched.original).not.toHaveBeenCalled()
    await mismatched.controller.dispose()
    mismatched.client.dispose()

    // 6. Scope drift during Host prepare
    let scoped: Awaited<ReturnType<typeof createPipeline>>
    scoped = await createPipeline({
      providerId: 'my-config',
      model: 'gpt-6.1-terra',
      providerSource: 'config',
      interruptedTurnId: 'turn-1',
      beforePrepare: () => {
        scoped.setAuthority({
          scope: { ...scope, navigationGeneration: 2 },
          idle: true,
          effective: { providerId: 'my-config', model: 'gpt-6.1-terra' },
          reasoningEffort: 'high',
          serviceTier: 'default',
          nativeControlSignature: 'sig-1',
        })
      },
    })
    await expect(scoped.edit(scoped.request(), scoped.original)).rejects.toThrow()
    expect(scoped.original).not.toHaveBeenCalled()
    await scoped.controller.dispose()
    scoped.client.dispose()
  })

  it('preserves remote branch-fork with one-use token and rejects completed or attachment edits on remote providers', async () => {
    const remote = await createPipeline({
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      providerSource: 'remote',
      interruptedTurnId: 'stopped-turn',
    })
    await expect(remote.edit(remote.request('stopped-turn'), remote.original)).resolves.toBeUndefined()
    expect(remote.original).not.toHaveBeenCalled()
    expect(remote.fork).toHaveBeenCalledOnce()
    expect(remote.manager.startTurn).toHaveBeenCalledWith(
      'branch-thread',
      expect.objectContaining({
        request: expect.objectContaining({
          threadId: 'branch-thread',
          turnTrigger: 'edit_user_message',
          config: { 'cordisx.operation_token': 'opaque-edit-token-0001' },
        }),
      }),
    )
    expect(remote.navigateContinuation).toHaveBeenCalledWith('branch-thread')
    await remote.controller.dispose()
    remote.client.dispose()

    const remoteCompleted = await createPipeline({
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      providerSource: 'remote',
      interruptedTurnId: undefined,
    })
    await expect(remoteCompleted.edit(remoteCompleted.request('completed-turn'), remoteCompleted.original)).rejects
      .toThrow()
    expect(remoteCompleted.original).not.toHaveBeenCalled()
    expect(remoteCompleted.fork).not.toHaveBeenCalled()
    expect(remoteCompleted.manager.startTurn).not.toHaveBeenCalled()
    await remoteCompleted.controller.dispose()
    remoteCompleted.client.dispose()

    const remoteAttachment = await createPipeline({
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      providerSource: 'remote',
      interruptedTurnId: 'stopped-turn',
      turnContent: [{ type: 'image', url: 'file:///tmp/private.png' }],
    })
    await expect(remoteAttachment.edit(remoteAttachment.request('stopped-turn'), remoteAttachment.original)).rejects
      .toThrow()
    expect(remoteAttachment.original).not.toHaveBeenCalled()
    expect(remoteAttachment.fork).not.toHaveBeenCalled()
    expect(remoteAttachment.manager.startTurn).not.toHaveBeenCalled()
    await remoteAttachment.controller.dispose()
    remoteAttachment.client.dispose()
  })

  it('admits clean local resume-interrupted via pass-through while issuing exact one-use tokens for remote resume', async () => {
    const resumeDescriptor = {
      target: 'local',
      thread: 'thread-1',
      response: false,
      followUp: 'local',
      followUpThread: 'thread-1',
      defaultAction: undefined,
      explicitAction: undefined,
      edit: null,
      promptOverride: false,
      continuationAvailable: false,
      resumeInterrupted: true,
      resumeTurnId: 'stopped-turn',
    }

    const localOpenAi = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'stopped-turn',
    })
    await expect(localOpenAi.client.submitHook(resumeDescriptor)).resolves.toEqual({ allow: true })
    await localOpenAi.controller.dispose()
    localOpenAi.client.dispose()

    const localConfig = await createPipeline({
      providerId: 'my-config',
      model: 'gpt-6.1-terra',
      providerSource: 'config',
      interruptedTurnId: 'stopped-turn',
    })
    await expect(localConfig.client.submitHook(resumeDescriptor)).resolves.toEqual({ allow: true })
    await localConfig.controller.dispose()
    localConfig.client.dispose()

    const remote = await createPipeline({
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      providerSource: 'remote',
      interruptedTurnId: 'stopped-turn',
    })
    await expect(remote.client.submitHook(resumeDescriptor)).resolves.toEqual({
      allow: true,
      operationToken: 'opaque-edit-token-0001',
    })
    await remote.controller.dispose()
    remote.client.dispose()

    const pendingLocal = await createPipeline({
      providerId: 'openai',
      model: 'gpt-6.1-terra',
      interruptedTurnId: 'stopped-turn',
      pending: { providerId: 'aiden', model: 'gpt-6.1-sol', selectionGeneration: 6 },
    })
    await expect(pendingLocal.client.submitHook(resumeDescriptor)).resolves.toEqual({ allow: false })
    await pendingLocal.controller.dispose()
    pendingLocal.client.dispose()

    const managed = await createPipeline({
      providerId: 'cliproxy',
      model: 'gpt-6.1-terra',
      providerSource: 'managed',
      interruptedTurnId: 'stopped-turn',
    })
    await expect(managed.client.submitHook(resumeDescriptor)).resolves.toEqual({ allow: false })
    await managed.controller.dispose()
    managed.client.dispose()

    let driftedSource: 'config' | 'remote' = 'config'
    const sourceDrift = await createPipeline({
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      dynamicProviderSource: () => driftedSource,
      duringValidateSelection: () => {
        driftedSource = 'remote'
      },
      interruptedTurnId: 'stopped-turn',
    })
    await expect(sourceDrift.client.submitHook(resumeDescriptor)).resolves.toEqual({ allow: false })
    await sourceDrift.controller.dispose()
    sourceDrift.client.dispose()
  })
})
