import { expect, it, vi } from 'vitest'
import { nativeEditLastUserTurn } from '../packages/cli/src/renderer/native-edit-last-user-turn.js'

function setup(input: { failure?: string; content?: unknown[]; latest?: string; changed?: boolean } = {}) {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'source' }
  const source = [{ type: 'userMessage', content: input.content ?? [{ type: 'text', text: 'original' }] }]
  let calls = 0
  const owner = {
    snapshot: () => ({
      scope: input.changed && ++calls > 2 ? { ...scope, navigationGeneration: 2 } : scope,
      idle: true,
    }),
    composer: () => ({ isConnected: true }) as HTMLElement,
    refreshInterruptedTurn: vi.fn(async () => input.latest ?? 'stopped-turn'),
    readEditTurn: vi.fn(async () => ({ data: [{ id: 'stopped-turn', items: source }] })),
    submit: vi.fn(async () =>
      input.failure === 'admission' ? { allow: false } : {
        allow: true,
        operationToken: 'one-use-operation-token',
        reasoningEffort: 'high',
        continuation: { sourceThreadId: 'source', threadId: 'branch' },
      }
    ),
    navigateContinuation: vi.fn(),
    cancelSubmission: vi.fn(async () => undefined),
  }
  const manager = {
    resumeConversation: vi.fn(async () => ({ status: 'ready' })),
    getFollowUpContext: vi.fn(async () => ({ [Symbol.dispose]: vi.fn() })),
    startTurn: vi.fn(async () => {
      if (input.failure === 'send') throw new Error('provider rejected')
    }),
  }
  const original = vi.fn()
  const request = {
    threadId: 'source',
    hostId: 'local',
    manager,
    options: {
      message: 'edited draft',
      turnId: 'stopped-turn',
      clientUserMessageId: 'client',
      additionalContext: {},
    },
  }
  return { owner, manager, original, source, request, edit: nativeEditLastUserTurn({ owners: () => [owner] }) }
}

it('uses a native branch and a scoped one-use token without destructive source editing', async () => {
  const h = setup()
  await h.edit(h.request, h.original)
  expect(h.original).not.toHaveBeenCalled()
  expect(h.manager.startTurn).toHaveBeenCalledWith(
    'branch',
    expect.objectContaining({
      request: expect.objectContaining({
        threadId: 'branch',
        turnTrigger: 'edit_user_message',
        effort: 'high',
        input: [{ type: 'text', text: 'edited draft', text_elements: [] }],
        config: { 'cordisx.operation_token': 'one-use-operation-token' },
      }),
    }),
  )
  expect(h.owner.navigateContinuation).toHaveBeenCalledWith('branch')
  expect(h.source[0]!.content).toEqual([{ type: 'text', text: 'original' }])
})

it.each(['admission', 'send'])('preserves the original and edited draft on %s failure', async failure => {
  const h = setup({ failure })
  await expect(h.edit(h.request, h.original)).rejects.toThrow()
  expect(h.original).not.toHaveBeenCalled()
  expect(h.owner.navigateContinuation).not.toHaveBeenCalled()
  expect(h.source[0]!.content).toEqual([{ type: 'text', text: 'original' }])
  expect(h.request.options.message).toBe('edited draft')
  if (failure === 'send') {
    expect(h.owner.cancelSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'source' }),
      'one-use-operation-token',
    )
  }
})

it.each([{ content: [{ type: 'image', url: 'private-image' }] }, { latest: 'different-turn' }, { changed: true }])(
  'rejects unaudited attachments, older turns and navigation changes without rollback',
  async input => {
    const h = setup(input)
    await expect(h.edit(h.request, h.original)).rejects.toThrow()
    expect(h.original).not.toHaveBeenCalled()
    expect(h.manager.startTurn).not.toHaveBeenCalled()
  },
)

it('fails closed when the exact owner disappears', async () => {
  const h = setup()
  const edit = nativeEditLastUserTurn({ owners: () => [] })
  await expect(edit(h.request, h.original)).rejects.toThrow('Edit owner unavailable')
  expect(h.original).not.toHaveBeenCalled()
})

it.each([
  {
    label: 'interrupted turn',
    latest: 'stopped-turn',
    content: [{ type: 'text', text: 'original' }],
    expectTurnId: 'stopped-turn',
  },
  {
    label: 'completed turn',
    latest: undefined,
    content: [{ type: 'text', text: 'original' }],
    expectTurnId: undefined,
  },
  {
    label: 'attachment turn',
    latest: 'stopped-turn',
    content: [{ type: 'image', url: 'file://img.png' }],
    expectTurnId: undefined,
  },
])(
  'delegates to original() on Host-admitted local pass-through for $label',
  async ({ latest, content, expectTurnId }) => {
    const h = setup({ content })
    h.owner.refreshInterruptedTurn.mockResolvedValue(latest)
    h.owner.submit.mockResolvedValue({ allow: true })
    h.original.mockResolvedValue('native-edit-result')
    await expect(h.edit(h.request, h.original)).resolves.toBe('native-edit-result')
    expect(h.original).toHaveBeenCalledOnce()
    expect(h.manager.startTurn).not.toHaveBeenCalled()
    expect(h.owner.navigateContinuation).not.toHaveBeenCalled()
    expect(h.owner.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        editLastUserTurn: true,
        thread: 'source',
        ...(expectTurnId ? { editTurnId: expectTurnId } : {}),
      }),
    )
    if (!expectTurnId) {
      expect(h.owner.submit.mock.calls[0]![0]).not.toHaveProperty('editTurnId')
    }
  },
)

it('fails closed before original() if scope drifts or queueAdmission appears on pass-through', async () => {
  const h = setup()
  let calls = 0
  const base = h.owner.snapshot()
  h.owner.snapshot = () => ({
    ...base,
    scope: ++calls > 3 ? { ...base.scope, navigationGeneration: 9 } : base.scope,
  })
  h.owner.submit.mockResolvedValue({ allow: true })
  await expect(h.edit(h.request, h.original)).rejects.toThrow('Edit scope changed')
  expect(h.original).not.toHaveBeenCalled()

  const queued = setup()
  queued.owner.submit.mockResolvedValue({ allow: true, queueAdmission: 'queue-token' } as any)
  await expect(queued.edit(queued.request, queued.original)).rejects.toThrow('Edit scope changed')
  expect(queued.original).not.toHaveBeenCalled()

  const busy = setup()
  let busyCalls = 0
  const busyBase = busy.owner.snapshot()
  busy.owner.snapshot = () => ({
    ...busyBase,
    idle: ++busyCalls <= 3,
  })
  busy.owner.submit.mockResolvedValue({ allow: true })
  await expect(busy.edit(busy.request, busy.original)).rejects.toThrow('Edit scope changed')
  expect(busy.original).not.toHaveBeenCalled()
})
