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

it('uses settled edit metadata without widening interrupted Resume and owns preparation before reads', async () => {
  const h = setup()
  const release = vi.fn()
  const begin = vi.fn(() => release)
  const read = vi.fn(async () => {
    expect(begin).toHaveBeenCalledOnce()
    return 'stopped-turn'
  })
  const owner = { ...h.owner, beginEditPreparation: begin, refreshEditableTurn: read }
  await nativeEditLastUserTurn({ owners: () => [owner] })(h.request, h.original)
  expect(h.owner.refreshInterruptedTurn).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()
  expect(h.manager.startTurn).toHaveBeenCalledOnce()
})

it('releases preparation on admission rejection and retains both original and edit', async () => {
  const h = setup({ failure: 'admission' })
  const release = vi.fn()
  const owner = { ...h.owner, beginEditPreparation: () => release }
  await expect(nativeEditLastUserTurn({ owners: () => [owner] })(h.request, h.original)).rejects.toThrow()
  expect(release).toHaveBeenCalledOnce()
  expect(h.source[0]!.content).toEqual([{ type: 'text', text: 'original' }])
  expect(h.request.options.message).toBe('edited draft')
})

it('does not dispatch after the user navigates during destination preparation', async () => {
  const h = setup()
  let changed = false
  const originalScope = h.owner.snapshot().scope
  h.owner.snapshot = () => ({
    scope: changed ? { ...originalScope, navigationGeneration: 2 } : originalScope,
    idle: true,
  })
  h.manager.resumeConversation.mockImplementation(async () => {
    changed = true
    return { status: 'ready' }
  })
  await expect(h.edit(h.request, h.original)).rejects.toThrow('scope changed')
  expect(h.manager.startTurn).not.toHaveBeenCalled()
  expect(h.owner.cancelSubmission).toHaveBeenCalledOnce()
})

it('keeps an accepted branch without stealing navigation when the user leaves during dispatch', async () => {
  const h = setup()
  let changed = false
  const originalScope = h.owner.snapshot().scope
  h.owner.snapshot = () => ({
    scope: changed ? { ...originalScope, navigationGeneration: 2 } : originalScope,
    idle: true,
  })
  h.manager.startTurn.mockImplementation(async () => {
    changed = true
  })
  await h.edit(h.request, h.original)
  expect(h.manager.startTurn).toHaveBeenCalledOnce()
  expect(h.owner.navigateContinuation).not.toHaveBeenCalled()
  expect(h.owner.cancelSubmission).not.toHaveBeenCalled()
})

it('edits the selected historical settled message and passes its exact ID to both source reads', async () => {
  const h = setup()
  h.request.options.turnId = 'older-turn'
  const source = [{ type: 'userMessage', content: [{ type: 'text', text: 'older original' }] }]
  const read = vi.fn(async () => ({ data: [{ id: 'older-turn', status: 'completed', items: source }] }))
  const eligible = vi.fn(async () => 'older-turn')
  const owner = { ...h.owner, readEditTurn: read, refreshEditableTurn: eligible }
  await nativeEditLastUserTurn({ owners: () => [owner] })(h.request, h.original)
  expect(eligible).toHaveBeenCalledWith('source', 'older-turn')
  expect(read).toHaveBeenCalledWith('source', 'older-turn')
  expect(h.owner.submit).toHaveBeenCalledWith(expect.objectContaining({ editTurnId: 'older-turn' }))
  expect(source[0]!.content).toEqual([{ type: 'text', text: 'older original' }])
})
