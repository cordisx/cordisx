import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { registerNativeComposerSubmission } from '../packages/cli/src/renderer/native-composer-submission-router.js'
import { preDispatchPrepareFailureCode } from '../packages/cli/src/renderer/native-send-failure.js'
import type { NativeSubmissionOrchestratorDescriptor } from '../packages/cli/src/renderer/adapter/native-submission-action-normalizer.js'

const descriptor = (thread?: string): NativeSubmissionOrchestratorDescriptor => ({
  target: 'local',
  thread,
  response: false,
  followUp: thread ? 'local' : undefined,
  followUpThread: thread,
  defaultAction: 'queue',
  explicitAction: undefined,
  edit: null,
  promptOverride: false,
})

it('refreshes a question reply against its exact live composer and rejects a changed scope', async () => {
  const dom = new JSDOM('<main></main>')
  let currentThread = 'thread'
  let busy = false
  const refreshQuestionTurn = vi.fn(async () => {
    busy = true
    return true
  })
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: {
        targetId: 'target',
        rendererGeneration: 'renderer',
        navigationGeneration: 1,
        composerId: 'composer',
        threadId: currentThread,
      },
      idle: !busy,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit: vi.fn(async () => ({ allow: true as const })),
    refreshQuestionTurn,
    serviceTier: () => undefined,
  })
  try {
    const api = (globalThis as any).__cordisxNativeSubmissionAuthority
    expect(await api.snapshotQuestion('thread')).toMatchObject({ scope: { threadId: 'thread' }, idle: false })
    expect(refreshQuestionTurn).toHaveBeenCalledWith('thread')
    expect(await api.snapshotQuestion('other')).toBeUndefined()
    refreshQuestionTurn.mockImplementationOnce(async () => {
      currentThread = 'changed'
      return true
    })
    expect(await api.snapshotQuestion('thread')).toBeUndefined()
  } finally {
    detach()
    dom.window.close()
  }
})

it('reauthorizes the exact queued row when the user sends it to the active turn', async () => {
  const dom = new JSDOM('<main></main>')
  const submit = vi.fn(async () => ({
    allow: true as const,
    queueAdmission: 'admission-token',
    queueKind: 'steer' as const,
  }))
  const bind = vi.fn(async () => 'new-steer-ticket')
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: false,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    bindQueue: bind,
    serviceTier: () => undefined,
  })
  try {
    const request = {
      conversationId: 'thread',
      queueModeOverride: 'send-now',
      options: {},
      message: {
        id: 'row',
        text: 'my message',
        context: { prompt: 'my message', requiresLocalPreparation: true },
        responsesapiClientMetadata: { source: 'codex', 'cordisx.queue_intent': 'old-queue-ticket' },
      },
    }
    const result = await (globalThis as any).__cordisxNativeQueuePromote(request, 'steer')
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        response: true,
        explicitAction: 'steer',
        queueText: 'my message',
        queueMetadata: { source: 'codex' },
      }),
    )
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread',
        queueId: 'row',
        previousTicket: 'old-queue-ticket',
        context: expect.objectContaining({ __cordisxQueueKind: 'steer' }),
      }),
      expect.any(Function),
    )
    expect(result.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('new-steer-ticket')
    expect(request.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('old-queue-ticket')
    expect(await (globalThis as any).__cordisxNativeQueuePromote(request, 'start')).toBe(request)
  } finally {
    detach()
    dom.window.close()
  }
})

it('does not request steer authority when retrying a marked queued row in an idle thread, and rebinds on start', async () => {
  const dom = new JSDOM('<main></main>')
  let activity: 'active' | 'idle' | undefined = 'idle'
  const submit = vi.fn(async (descriptor: { explicitAction: unknown }) => ({
    allow: true as const,
    queueAdmission: 'retry-admission-token',
    queueKind: descriptor.explicitAction === 'steer' ? 'steer' as const : 'queue' as const,
  }))
  const bind = vi.fn(async () => 'fresh-queue-ticket')
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: activity === 'idle',
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    bindQueue: bind,
    retryActivity: async () => activity,
    serviceTier: () => undefined,
  })
  try {
    const page = globalThis as any
    const request = {
      conversationId: 'thread',
      queueModeOverride: 'send-now',
      options: {},
      message: {
        id: 'row',
        text: 'retry me',
        context: { prompt: 'retry me', requiresLocalPreparation: true, __cordisxOperationToken: 'old-op' },
        responsesapiClientMetadata: { source: 'codex', 'cordisx.queue_intent': 'stale-ticket' },
      },
    }
    // 1. Desktop first prepares Send now in steer mode; on an idle thread, skip steer authority cleanly:
    expect(await page.__cordisxNativeQueuePromote(request, 'steer', 'thread', 'row')).toBe(request)
    expect(await page.__cordisxNativeQueuePromote(request, 'steer')).toBe(request)
    expect(submit).not.toHaveBeenCalled()
    expect(bind).not.toHaveBeenCalled()

    // 2. Desktop transitions via needs-start-preparation to start mode; rebind a fresh queue ticket:
    const rebound = await page.__cordisxNativeQueuePromote(request, 'start', 'thread', 'row')
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ explicitAction: 'queue', queueText: 'retry me' }))
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread',
        queueId: 'row',
        explicitRetry: true,
        context: expect.objectContaining({ __cordisxQueueKind: 'queue' }),
      }),
      expect.any(Function),
    )
    expect(rebound.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('fresh-queue-ticket')
    expect(rebound.message.context).not.toHaveProperty('__cordisxOperationToken')
    expect(rebound.message.context).not.toHaveProperty('requiresLocalPreparation')

    // 3. Fail-closed checks on explicit retry start:
    await expect(page.__cordisxNativeQueuePromote(request, 'start', 'other', 'row')).rejects.toThrow()
    await expect(page.__cordisxNativeQueuePromote(request, 'start', 'thread', 'other')).rejects.toThrow()
    activity = 'active'
    await expect(page.__cordisxNativeQueuePromote(request, 'start', 'thread', 'row')).rejects.toThrow()
    activity = undefined
    await expect(page.__cordisxNativeQueuePromote(request, 'steer', 'thread', 'row')).rejects.toThrow()

    // 4. Steer-on-idle authority error maps to CX-SEND-ADMISSION, not CX-SEND-PROVIDER:
    expect(preDispatchPrepareFailureCode(new Error('Queue steer requires an active turn'))).toBe('CX-SEND-ADMISSION')
  } finally {
    detach()
    dom.window.close()
  }
})

it('reauthorizes an explicitly retried unmarked row against its exact thread and payload', async () => {
  const dom = new JSDOM('<main></main>')
  const submit = vi.fn(async (descriptor: { explicitAction: unknown }) => ({
    allow: true as const,
    queueAdmission: 'admission-token',
    queueKind: descriptor.explicitAction === 'steer' ? 'steer' as const : 'queue' as const,
  }))
  const readActivity = vi.fn(async (): Promise<'idle' | 'active' | undefined> => 'idle')
  const bind = vi.fn(async () => 'new-queue-ticket')
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: true,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    bindQueue: bind,
    retryActivity: readActivity,
    serviceTier: () => undefined,
  })
  try {
    const page = globalThis as any
    const request = {
      conversationId: 'thread',
      queueModeOverride: 'send-now',
      options: {},
      message: {
        id: 'row',
        text: 'test',
        context: { fileAttachments: [{ path: '/synthetic.png' }], __cordisxOperationToken: 'old-operation' },
      },
    }
    const result = await page.__cordisxNativeQueueRetry(request, 'start', 'thread', 'row')
    expect(result.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('new-queue-ticket')
    expect(request.message).not.toHaveProperty('responsesapiClientMetadata')
    expect(result.message.context).not.toHaveProperty('__cordisxOperationToken')
    expect(request.message.context.__cordisxOperationToken).toBe('old-operation')
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread',
        queueId: 'row',
        context: expect.objectContaining({
          __cordisxQueueKind: 'queue',
          fileAttachments: [{ path: '/synthetic.png' }],
        }),
      }),
      expect.any(Function),
    )
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ explicitAction: 'queue', queueText: 'test' }))
    await expect(page.__cordisxNativeQueueRetry(request, 'start', 'other', 'row')).rejects.toThrow()
    await expect(page.__cordisxNativeQueueRetry(request, 'start', 'thread', 'other')).rejects.toThrow()
    await expect(page.__cordisxNativeQueueRetry(request, 'start', 'thread', '')).rejects.toThrow()
    const release = page.__cordisxNativeQueueRetryAcquire('thread', 'row')
    expect(() => page.__cordisxNativeQueueRetryAcquire('thread', 'row')).toThrow()
    release()
    page.__cordisxNativeQueueRetryAcquire('thread', 'row')()
    submit.mockImplementationOnce(async () => {
      request.message.context.fileAttachments[0]!.path = '/changed.png'
      return { allow: true as const, queueAdmission: 'another-admission', queueKind: 'queue' as const }
    })
    await expect(page.__cordisxNativeQueueRetry(request, 'start', 'thread', 'row')).rejects.toThrow()
    expect(bind).toHaveBeenCalledTimes(1)
    // Desktop initially prepares Send now in steer mode even when it will start a new turn.
    request.message.context.fileAttachments[0]!.path = '/synthetic.png'
    const idlePreview = await page.__cordisxNativeQueueRetry(request, 'steer', 'thread', 'row')
    expect(idlePreview.message.responsesapiClientMetadata['cordisx.queue_intent']).toBe('new-queue-ticket')
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ explicitAction: 'queue' }))
    readActivity.mockResolvedValueOnce('active')
    await expect(page.__cordisxNativeQueueRetry(request, 'start', 'thread', 'row')).rejects.toThrow()
    readActivity.mockResolvedValueOnce(undefined)
    await expect(page.__cordisxNativeQueueRetry(request, 'steer', 'thread', 'row')).rejects.toThrow()
    expect(bind).toHaveBeenCalledTimes(2)
    readActivity.mockResolvedValueOnce('active')
    await page.__cordisxNativeQueueRetry(request, 'steer', 'thread', 'row')
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ explicitAction: 'steer' }))
  } finally {
    detach()
    dom.window.close()
  }
})

it('keeps native-provider retry unchanged and fences unsupported or unowned requests', async () => {
  const dom = new JSDOM('<main></main>')
  const submit = vi.fn(async () => ({ allow: true as const }))
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: true,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    retryActivity: async () => 'idle',
    serviceTier: () => undefined,
  })
  try {
    const page = globalThis as any
    const request = {
      conversationId: 'thread',
      queueModeOverride: 'send-now',
      message: { id: 'row', text: 'test', context: {} },
    }
    expect(await page.__cordisxNativeQueueRetry(request, 'start', 'thread', 'row')).toBe(request)
    await expect(page.__cordisxNativeQueueRetry(
      { ...request, queueModeOverride: 'automatic' },
      'start',
      'thread',
      'row',
    )).rejects.toThrow()
    await expect(page.__cordisxNativeQueueRetry(
      { ...request, message: { ...request.message, responsesapiClientMetadata: { 'cordisx.queue_intent': 'old' } } },
      'start',
      'thread',
      'row',
    )).rejects.toThrow()
    await expect(page.__cordisxNativeQueueRetry(
      { ...request, conversationId: 'another-thread' },
      'start',
      'another-thread',
      'row',
    )).rejects.toThrow()
    expect(submit).toHaveBeenCalledOnce()
  } finally {
    detach()
    dom.window.close()
  }
})

it('routes by the native submission thread even when focus belongs to the other composer', async () => {
  const dom = new JSDOM('<main><input></main><aside><input></aside>')
  const main = dom.window.document.querySelector('main')!
  const side = dom.window.document.querySelector('aside')!
  const mainSubmit = vi.fn(async () => ({ allow: true as const, operationToken: 'main-operation-token' }))
  const sideSubmit = vi.fn(async () => ({ allow: true as const, operationToken: 'side-operation-token' }))
  const scope = (composerId: string, threadId?: string) => ({
    targetId: 'target',
    rendererGeneration: 'renderer',
    navigationGeneration: 0,
    composerId,
    ...(threadId ? { threadId } : {}),
  })
  let sideThread: string | undefined = 'side-thread'
  const detachMain = registerNativeComposerSubmission({
    snapshot: () => ({ scope: scope('main', 'main-thread'), idle: false }),
    composer: () => main,
    submit: mainSubmit,
    serviceTier: () => 'priority',
  })
  const detachSide = registerNativeComposerSubmission({
    snapshot: () => ({ scope: scope('side', sideThread), idle: true }),
    composer: () => side,
    submit: sideSubmit,
    serviceTier: () => 'default',
  })
  const page = globalThis as any
  try {
    main.querySelector('input')!.focus()
    expect(page.__cordisxNativeServiceTierOverride).toBeUndefined()
    await expect(page.__cordisxNativeSubmitHook(descriptor('side-thread'))).resolves.toEqual({
      allow: true,
      operationToken: 'side-operation-token',
      serviceTier: 'default',
    })
    expect(mainSubmit).not.toHaveBeenCalled()
    expect(sideSubmit).toHaveBeenCalledTimes(1)
    expect(page.__cordisxNativeSubmissionAuthority.resolve(scope('side', 'stale-thread'))).toEqual({
      scope: scope('side', 'side-thread'),
      idle: true,
    })
    expect(page.__cordisxNativeSubmissionAuthority.resolve(scope('unknown'))).toBeUndefined()
    await expect(page.__cordisxNativeSubmitHook(descriptor('unknown'))).resolves.toEqual({ allow: false })
    sideThread = undefined
    await expect(page.__cordisxNativeSubmitHook(descriptor())).resolves.toMatchObject({
      operationToken: 'side-operation-token',
    })
    detachSide()
    await expect(page.__cordisxNativeSubmitHook(descriptor('side-thread'))).resolves.toEqual({ allow: false })
    expect(page.__cordisxNativeServiceTierOverride).toBe('priority')
  } finally {
    detachSide()
    detachMain()
    dom.window.close()
  }
})

it('keeps two new side drafts isolated and refuses a threadless Send without a unique focus owner', async () => {
  const dom = new JSDOM('<main><input></main><aside><input></aside>')
  const submissions = [vi.fn(async () => ({ allow: true as const })), vi.fn(async () => ({ allow: true as const }))]
  const detach = [...dom.window.document.querySelectorAll<HTMLElement>('main,aside')].map((composer, index) =>
    registerNativeComposerSubmission({
      snapshot: () => ({
        scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: String(index) },
        idle: true,
      }),
      composer: () => composer,
      submit: submissions[index]!,
      serviceTier: () => 'default',
    })
  )
  try {
    const hook = (globalThis as any).__cordisxNativeSubmitHook
    await expect(hook(descriptor())).resolves.toEqual({ allow: false })
    dom.window.document.querySelector('aside input')!.focus()
    await expect(hook(descriptor())).resolves.toEqual({ allow: true, serviceTier: 'default' })
    expect(submissions[0]).not.toHaveBeenCalled()
    expect(submissions[1]).toHaveBeenCalledTimes(1)
  } finally {
    detach.forEach(dispose => dispose())
    dom.window.close()
  }
})

it('captures Fast before asynchronous Send admission for both handoff and native request', async () => {
  const dom = new JSDOM('<main></main>')
  const composer = dom.window.document.querySelector('main')!
  let tier: 'priority' | 'default' = 'priority'
  let finish!: (value: { allow: true; operationToken: string }) => void
  const admitted = vi.fn()
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c' },
      idle: true,
    }),
    composer: () => composer,
    submit: () =>
      new Promise(resolve => {
        finish = resolve
      }),
    serviceTier: () => tier,
    creationAdmitted: admitted,
  })
  try {
    const result = (globalThis as any).__cordisxNativeSubmitHook(descriptor())
    tier = 'default'
    finish({ allow: true, operationToken: 'exact-operation-token' })
    await expect(result).resolves.toMatchObject({ serviceTier: 'priority' })
    expect(admitted).toHaveBeenCalledWith(expect.objectContaining({ serviceTier: 'priority' }), expect.anything())
  } finally {
    detach()
    dom.window.close()
  }
})

it('leaves an unknown Fast value to native handling instead of inventing a default', async () => {
  const dom = new JSDOM('<main></main>')
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c' },
      idle: true,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit: async () => ({ allow: true as const }),
    serviceTier: () => undefined,
  })
  try {
    await expect((globalThis as any).__cordisxNativeSubmitHook(descriptor())).resolves.toEqual({ allow: true })
    expect((globalThis as any).__cordisxNativeServiceTierOverride).toBeUndefined()
  } finally {
    detach()
    dom.window.close()
  }
})

it('authorizes only the latest stopped turn of the exact live owner and disposes the resume helper', async () => {
  const dom = new JSDOM('<main></main>')
  let thread = 'thread'
  const submit = vi.fn(async () => ({ allow: true as const, operationToken: 'exact-resume-token' }))
  const refreshInterruptedTurn = vi.fn(async () => 'stopped-turn')
  const cancelSubmission = vi.fn(async () => {})
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: {
        targetId: 'target',
        rendererGeneration: 'renderer',
        navigationGeneration: 1,
        composerId: 'composer',
        threadId: thread,
      },
      idle: true,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    refreshInterruptedTurn,
    cancelSubmission,
    serviceTier: () => 'default',
  })
  const resume = (globalThis as any).__cordisxNativeResumeInterrupted
  try {
    expect(await resume('thread', 'remote')).toEqual({ allow: false })
    expect(await resume('other', 'local')).toEqual({ allow: false })
    expect(await resume('thread', 'local')).toMatchObject({ allow: true, operationToken: 'exact-resume-token' })
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        resumeInterrupted: true,
        resumeTurnId: 'stopped-turn',
        continuationAvailable: false,
        response: false,
      }),
    )
    refreshInterruptedTurn.mockImplementationOnce(async () => {
      thread = 'other'
      return 'stopped-turn'
    })
    expect(await resume('thread', 'local')).toEqual({ allow: false })
    expect(submit).toHaveBeenCalledOnce()
    thread = 'thread'
    submit.mockImplementationOnce(async () => {
      thread = 'changed'
      return { allow: true, operationToken: 'exact-resume-token' }
    })
    expect(await resume('thread', 'local')).toEqual({ allow: false })
    expect(cancelSubmission).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread' }), 'exact-resume-token')
  } finally {
    detach()
    dom.window.close()
  }
  expect((globalThis as any).__cordisxNativeResumeInterrupted).toBeUndefined()
})

it('lets the client reconcile a stopped thread before the final idle admission check', async () => {
  const dom = new JSDOM('<main></main>')
  let synchronized = false
  const submit = vi.fn(async () => {
    synchronized = true
    return { allow: true as const, operationToken: 'resume-reconciled-token' }
  })
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: synchronized,
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    refreshInterruptedTurn: async () => 'stopped-turn',
    serviceTier: () => undefined,
  })
  try {
    expect(await (globalThis as any).__cordisxNativeResumeInterrupted('thread', 'local'))
      .toMatchObject({ allow: true, operationToken: 'resume-reconciled-token' })
    expect(submit).toHaveBeenCalledOnce()
  } finally {
    detach()
    dom.window.close()
  }
})

it('uses context.prompt when promoting or retrying a Desktop 26.1209+ markdown row whose display text differs', async () => {
  const dom = new JSDOM('<main></main>')
  let activity: 'active' | 'idle' = 'active'
  const submit = vi.fn(async (descriptor: { explicitAction: unknown }) => ({
    allow: true as const,
    queueAdmission: 'markdown-admission-token',
    queueKind: descriptor.explicitAction === 'steer' ? 'steer' as const : 'queue' as const,
  }))
  const bind = vi.fn(async () => 'markdown-ticket')
  const detach = registerNativeComposerSubmission({
    snapshot: () => ({
      scope: { targetId: 't', rendererGeneration: 'r', navigationGeneration: 0, composerId: 'c', threadId: 'thread' },
      idle: activity === 'idle',
    }),
    composer: () => dom.window.document.querySelector('main'),
    submit,
    bindQueue: bind,
    retryActivity: async () => activity,
    serviceTier: () => undefined,
  })
  try {
    const page = globalThis as any
    const displayText = 'check fix_queue_admit'
    const wirePrompt = 'check fix\\_queue\\_admit'
    await page.__cordisxNativeQueuePromote({
      conversationId: 'thread',
      queueModeOverride: 'send-now',
      options: {},
      message: {
        id: 'row-promote',
        text: displayText,
        context: { prompt: wirePrompt, requiresLocalPreparation: true },
        responsesapiClientMetadata: { source: 'codex', 'cordisx.queue_intent': 'old-ticket' },
      },
    }, 'steer')
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ queueText: wirePrompt }))
    expect(bind).toHaveBeenLastCalledWith(expect.objectContaining({ text: wirePrompt }), expect.any(Function))

    activity = 'idle'
    await page.__cordisxNativeQueueRetry(
      {
        conversationId: 'thread',
        queueModeOverride: 'send-now',
        options: {},
        message: {
          id: 'row-retry',
          text: displayText,
          context: { prompt: wirePrompt },
        },
      },
      'start',
      'thread',
      'row-retry',
    )
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ queueText: wirePrompt }))
    expect(bind).toHaveBeenLastCalledWith(expect.objectContaining({ text: wirePrompt }), expect.any(Function))
  } finally {
    detach()
    dom.window.close()
  }
})
