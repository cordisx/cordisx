import { describe, expect, it, vi } from 'vitest'
import { harness, message, settle } from './fixtures/native-model-provider-transport-harness.js'
import { NativeProviderSelectionClient } from '../packages/cli/src/renderer/native-provider-selection-client.js'
import type { NativeProviderSelectionCommandChannel } from '../packages/cli/src/renderer/native-provider-selection-client.js'

const questionPrompt =
  '<send_user_message_question_reply>\n[{"questionItemId":"q1","question":"Proceed?","answer":"Yes"}]\n</send_user_message_question_reply>'

const box = () => ({
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 20,
  bottom: 20,
  width: 20,
  height: 20,
  toJSON: () => ({}),
})

function attachQuestionCard(document: Document, collapseFooter = false): HTMLElement {
  const root = document.querySelector<HTMLElement>('[data-codex-composer-root]')!
  const card = document.createElement('section')
  card.setAttribute('data-codex-composer-request-navigation', 'true')
  card.getBoundingClientRect = box
  const radio = document.createElement('div')
  radio.setAttribute('role', 'radiogroup')
  radio.getBoundingClientRect = box
  card.append(radio)
  root.append(card)
  if (collapseFooter) {
    const footer = root.querySelector<HTMLElement>('[data-composer-footer-responsive]')!
    const wrapper = footer.querySelector<HTMLElement>('span')!
    wrapper.setAttribute('inert', '')
    wrapper.setAttribute('aria-hidden', 'true')
    wrapper.classList.add('invisible')
    wrapper.style.visibility = 'hidden'
  }
  return card
}

const questionSteerDescriptor = (thread = 'thread-1') => ({
  target: 'local',
  thread,
  response: true,
  followUp: 'local',
  followUpThread: thread,
  defaultAction: 'steer',
  explicitAction: 'steer',
  edit: null,
  promptOverride: false,
  continuationAvailable: false,
  questionReply: true,
  queueText: questionPrompt,
  queueMetadata: { source: 'codex', client_type: 'desktop_app' },
})

const questionIdleDescriptor = (thread = 'thread-1') => ({
  target: 'local',
  thread,
  response: false,
  followUp: 'local',
  followUpThread: thread,
  defaultAction: 'steer',
  edit: null,
  promptOverride: false,
  continuationAvailable: false,
  questionReply: true,
})

describe('native question reply projection recovery', () => {
  it('hydrates an invalidated projection during an active turn and admits the question reply steer', async () => {
    const h = await harness(
      (request, view) => {
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
              },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      attachQuestionCard(h.dom.window.document)
      h.channel.submissionPrepare.mockResolvedValueOnce({
        status: 'allow-queue',
        kind: 'steer',
        queueAdmission: 'q'.repeat(43),
      }) // Reproduce the live bug: active turn with unhydrated projection (stuck spinner).
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      expect((h.transport as any).selectionClient.snapshot().available).toBe(false)
      expect(h.transport.getSnapshot().available).toBe(false)

      const authority = (globalThis as any).__cordisxNativeSubmissionAuthority
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const readsBefore = h.channel.selectionRead.mock.calls.length
      const snapshot = await authority.snapshotQuestion('thread-1')
      expect(snapshot).toMatchObject({ scope: { threadId: 'thread-1' }, idle: false })
      expect(h.channel.selectionRead.mock.calls.length).toBeGreaterThan(readsBefore)
      expect((h.transport as any).selectionClient.snapshot().available).toBe(true)
      expect(h.transport.getSnapshot().available).toBe(true)

      const decision = await hook(questionSteerDescriptor())
      expect(decision).toEqual({ allow: true, queueAdmission: 'q'.repeat(43), queueKind: 'steer' })
      expect(h.transport.getSnapshot().submissionError).toBeUndefined()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('refreshes projection inside submitHook when a question reply arrives while unhydrated', async () => {
    const h = await harness(
      (request, view) => {
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
              },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      attachQuestionCard(h.dom.window.document, true)
      h.channel.submissionPrepare.mockResolvedValueOnce({
        status: 'allow-queue',
        kind: 'steer',
        queueAdmission: 's'.repeat(43),
      })
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      expect((h.transport as any).selectionClient.snapshot().available).toBe(false)

      // Direct submitHook call without prior snapshotQuestion (e.g. remount between snapshot & submit).
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const decision = await hook(questionSteerDescriptor())
      expect(decision).toEqual({ allow: true, queueAdmission: 's'.repeat(43), queueKind: 'steer' })
      expect((h.transport as any).selectionClient.snapshot().available).toBe(true)
      expect(h.transport.getSnapshot().available).toBe(true)
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('hydrates question reply immediately using cached config/read even while live config/read stalls', async () => {
    let stallConfig = false
    const h = await harness(
      (request, view) => {
        if (stallConfig && request.method === 'config/read') return true
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
              },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      attachQuestionCard(h.dom.window.document)
      h.channel.submissionPrepare.mockResolvedValueOnce({
        status: 'allow-queue',
        kind: 'steer',
        queueAdmission: 'c'.repeat(43),
      })
      stallConfig = true
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      const authority = (globalThis as any).__cordisxNativeSubmissionAuthority
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      expect(await authority.snapshotQuestion('thread-1')).toMatchObject({
        scope: { threadId: 'thread-1' },
        idle: false,
      })
      await expect(hook(questionSteerDescriptor())).resolves.toEqual({
        allow: true,
        queueAdmission: 'c'.repeat(43),
        queueKind: 'steer',
      })
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('reports accurate idle=true after snapshotQuestion when the turn completed while unhydrated', async () => {
    const h = await harness(undefined, undefined, undefined, true)
    try {
      attachQuestionCard(h.dom.window.document, true)
      h.channel.submissionPrepare.mockResolvedValueOnce({
        status: 'allow-original',
        operationToken: 't'.repeat(43),
      })
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })

      const authority = (globalThis as any).__cordisxNativeSubmissionAuthority
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const snapshot = await authority.snapshotQuestion('thread-1')
      expect(snapshot).toMatchObject({ scope: { threadId: 'thread-1' }, idle: true })
      const decision = await hook(questionIdleDescriptor())
      expect(decision).toEqual({ allow: true, operationToken: 't'.repeat(43) })
      expect(authority.snapshot()).toMatchObject({ scope: { threadId: 'thread-1' }, idle: true })
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('reconciles a stuck unavailable projection automatically during active-turn status polling', async () => {
    const h = await harness(
      (request, view) => {
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
              },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      expect(h.transport.getSnapshot().busy).toBe(true)
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      expect((h.transport as any).selectionClient.snapshot().available).toBe(false)
      expect(h.transport.getSnapshot().available).toBe(false)

      const turn = (h.transport as any).turn
      await turn.refreshTurnStatus((h.transport as any).navigationGeneration, turn.currentGeneration(), 'thread-1')
      await settle()
      await settle()
      expect((h.transport as any).selectionClient.snapshot().available).toBe(true)
      expect(h.transport.getSnapshot().available).toBe(true)
      expect(h.transport.getSnapshot().busy).toBe(true)
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('reconciles projection in observeComposer when a collapsed question card is shown while unhydrated', async () => {
    const h = await harness(
      (request, view) => {
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: {
                id: request.id,
                result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
              },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      ;(h.transport as any).suspendedAvailability = false
      attachQuestionCard(h.dom.window.document, true)
      await vi.waitFor(() => {
        expect((h.transport as any).selectionClient.snapshot().available).toBe(true)
        expect(h.transport.getSnapshot().available).toBe(true)
      })
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('stays fail-closed when Host rejects selection/read or thread/read is unreachable', async () => {
    let failThreadRead = false
    const h = await harness(
      (request, view) => {
        if (request.method === 'thread/read') {
          queueMicrotask(() =>
            message(view, {
              type: 'mcp-response',
              hostId: 'local',
              message: failThreadRead
                ? { id: request.id, error: { code: -32000, message: 'thread unreachable' } }
                : {
                  id: request.id,
                  result: { thread: { id: 'thread-1', status: { type: 'active' }, modelProvider: 'provider-a' } },
                },
            })
          )
          return true
        }
      },
      undefined,
      undefined,
      true,
    )
    try {
      attachQuestionCard(h.dom.window.document)
      const hook = (globalThis as any).__cordisxNativeSubmitHook
      const authority = (globalThis as any).__cordisxNativeSubmissionAuthority // Case 1: Host rejects selection/read.
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      h.channel.selectionRead.mockRejectedValueOnce(new Error('host rejected selection/read'))
      h.channel.selectionRead.mockRejectedValueOnce(new Error('host rejected selection/read'))
      await expect(hook(questionSteerDescriptor())).resolves.toEqual({ allow: false })
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
      expect(h.transport.getSnapshot().submissionError).toBe('CX-SEND-PROJECTION')

      // Case 2: thread/read is genuinely unreachable.
      failThreadRead = true
      ;(h.transport as any).selectionClient.invalidateScope()
      ;(h.transport as any).publishPatch({ available: false })
      expect(await authority.snapshotQuestion('thread-1')).toBeUndefined()
      await expect(hook(questionSteerDescriptor())).resolves.toEqual({ allow: false })
      expect(h.channel.submissionPrepare).not.toHaveBeenCalled()
    } finally {
      h.transport.dispose()
      h.dom.window.close()
    }
  })

  it('keeps pendingProviderIntent fail-closed and waits for in-flight reads on questionReply', async () => {
    const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread-1' }
    const effective = { providerId: 'provider-a', model: 'model-a' }
    let resolveRead!: (value: { available: boolean; revision: number; effective: typeof effective }) => void
    const pendingRead = new Promise<{ available: boolean; revision: number; effective: typeof effective }>(resolve => {
      resolveRead = resolve
    })
    const channel = {
      selectionRead: vi.fn(async () => ({ available: true, revision: 2, effective })),
      selectionDiscard: vi.fn(),
      selectionSelect: vi.fn(),
      selectionProviderIntent: vi.fn(async () => ({
        available: true,
        revision: 3,
        effective,
        pendingProviderIntent: { providerId: 'provider-b', generation: 3 },
      })),
      submissionPrepare: vi.fn(async () => ({
        status: 'allow-queue' as const,
        kind: 'steer' as const,
        queueAdmission: 'r'.repeat(43),
      })),
      submissionConfirm: vi.fn(),
      submissionCancel: vi.fn(async () => undefined),
    } as unknown as NativeProviderSelectionCommandChannel
    const rejected = vi.fn()
    const client = new NativeProviderSelectionClient(
      channel,
      () => ({ scope, idle: false, effective }),
      rejected,
      async () => {},
    )
    try {
      // Wait for an in-flight read rather than falsely denying with CX-SEND-BUSY.
      vi.mocked(channel.selectionRead).mockReturnValueOnce(pendingRead)
      const refresh = client.refresh()
      const reply = client.submitHook(questionSteerDescriptor())
      expect(channel.submissionPrepare).not.toHaveBeenCalled()
      resolveRead({ available: true, revision: 2, effective })
      await refresh
      await expect(reply).resolves.toEqual({ allow: true, queueAdmission: 'r'.repeat(43), queueKind: 'steer' })

      // Ordinary (non-question) send still refuses immediately when projection is unavailable.
      client.invalidateScope()
      await expect(client.submitHook({
        ...questionSteerDescriptor(),
        questionReply: false,
      })).resolves.toEqual({ allow: false })
      expect(rejected).toHaveBeenLastCalledWith('CX-SEND-PROJECTION')

      // Genuine pendingProviderIntent remains fail-closed even for questionReply === true.
      await client.refresh()
      expect(await client.selectProviderIntent('provider-b')).toBe('accepted')
      vi.mocked(channel.submissionPrepare).mockClear()
      await expect(client.submitHook(questionSteerDescriptor())).resolves.toEqual({ allow: false })
      expect(channel.submissionPrepare).not.toHaveBeenCalled()
      expect(rejected).toHaveBeenLastCalledWith('CX-SEND-PROJECTION')
    } finally {
      client.dispose()
    }
  })
})
