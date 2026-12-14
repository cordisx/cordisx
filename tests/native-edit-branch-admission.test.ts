import { expect, it, vi } from 'vitest'
import { prepareNativeEditBranch } from '../packages/cli/src/launcher/native-submission-edit-branch.js'
import { nativeEditWitness } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'
import { revalidateNativeOperationRuntime } from '../packages/cli/src/launcher/native-submission-runtime-validation.js'
import { nativeEditableTurnReader } from '../packages/cli/src/launcher/native-editable-turn.js'

function setup() {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'source' }
  const fork = vi.fn(async () => ({ threadId: 'branch' }))
  const credential = { serviceGeneration: 'generation', provider: {}, dispose: vi.fn() }
  const input: Parameters<typeof prepareNativeEditBranch>[0] = {
    options: {
      providerSource: () => 'remote',
      existingThread: { continue: fork, discardContinuation: vi.fn(async () => undefined) },
      runtime: {
        revalidate: vi.fn(async () => true),
        readEditableTurn: vi.fn(async () => 'stopped-turn'),
        readInterruptedTurn: vi.fn(async () => undefined),
      },
    } as any,
    scope,
    action: {
      operationId: 'edit',
      operationGeneration: 1,
      intent: 'edit-retry',
      threadId: 'source',
      editTurnId: 'stopped-turn',
      reasoningEffort: 'high',
    },
    snapshot: { revision: 1, effective: { providerId: 'aiden', model: 'gpt-6.1-sol' } },
    operations: new Map(),
    prepareRemote: vi.fn(async () => credential),
    validSelection: vi.fn(async () => true),
    validateLease: vi.fn(async () => true),
    revalidateOperationSelection: vi.fn(() => true),
    releaseOperation: vi.fn(async operation => {
      if (input.operations.get(operation.token) !== operation) return
      input.operations.delete(operation.token)
      if (operation.continuationThreadId && operation.state !== 'consumed') {
        await input.options.existingThread.discardContinuation?.({
          threadId: operation.continuationThreadId,
          operationToken: operation.token,
        })
      }
      await credential.dispose()
    }),
    createId: () => 'one-use-edit-operation',
    now: vi.fn(() => 100),
    operationTtlMs: 120000,
    disposed: () => false,
  }
  return { input, fork, credential }
}

it('forks before the exact latest editable turn without consulting interrupted Resume metadata', async () => {
  const h = setup()
  expect(await prepareNativeEditBranch(h.input)).toMatchObject({
    kind: 'allow-original',
    continuation: { sourceThreadId: 'source', threadId: 'branch' },
  })
  expect(h.fork).toHaveBeenCalledWith(
    expect.objectContaining({
      threadId: 'source',
      beforeTurnId: 'stopped-turn',
      providerId: 'aiden',
      model: 'gpt-6.1-sol',
      scope: h.input.scope,
    }),
  )
  expect(h.input.options.runtime.readInterruptedTurn).not.toHaveBeenCalled()
  expect(h.input.options.runtime.readEditableTurn).toHaveBeenCalledWith(h.input.scope, 'stopped-turn')
})

it.each(['provider', 'turn', 'idle', 'catalog', 'lease', 'revision', 'disposed'])(
  'fails closed for %s changes',
  async boundary => {
    const h = setup()
    if (boundary === 'provider') h.input.options.providerSource = () => 'config'
    if (boundary === 'turn') h.input.options.runtime.readEditableTurn = async () => 'other-turn'
    if (boundary === 'idle') h.input.options.runtime.revalidate = async () => false
    if (boundary === 'catalog') h.input.validSelection = async () => false
    if (boundary === 'lease') h.input.validateLease = async () => false
    if (boundary === 'revision') h.input.revalidateOperationSelection = () => false
    if (boundary === 'disposed') h.input.disposed = () => true
    expect((await prepareNativeEditBranch(h.input)).kind).toBe('reject')
    expect(h.input.operations.size).toBe(0)
  },
)

it('requires actual native text-only edit wire evidence', () => {
  const params = { turnTrigger: 'edit_user_message', input: [{ type: 'text', text: 'edit' }] }
  expect(nativeEditWitness({ method: 'turn/start' }, params)).toEqual({ editMessage: true })
  for (
    const request of [{ ...params, input: [] }, { ...params, input: [{ type: 'image' }] }, {
      ...params,
      turnTrigger: 'composer',
    }, { ...params, toolOutput: {} }]
  ) {
    expect(nativeEditWitness({ method: 'turn/start' }, request)).toEqual({})
  }
})

it('revalidates both source editable turn and destination native scope before dispatch', async () => {
  const h = setup()
  await prepareNativeEditBranch(h.input)
  const operation = [...h.input.operations.values()][0]!
  const runtime = { ...h.input.options.runtime, revalidateContinuation: vi.fn(async () => true) }
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(true)
  runtime.readEditableTurn = async () => 'other-turn'
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(false)
})

it.each(['interrupted', 'completed', 'failed'])(
  'admits exact selected %s metadata through the Host reader',
  async status => {
    const h = setup()
    const read = nativeEditableTurnReader({
      nativeRequest: async () => ({ data: [{ id: 'newer', status: 'completed' }, { id: 'stopped-turn', status }] }),
      isThreadIdle: async () => true,
    })
    h.input.options.runtime.readEditableTurn = (scope, turnId) => read(scope.threadId!, turnId)
    expect((await prepareNativeEditBranch(h.input)).kind).toBe('allow-original')
  },
)

it('does not fall back to interrupted Resume metadata when edit reading is unavailable', async () => {
  const h = setup()
  delete h.input.options.runtime.readEditableTurn
  h.input.options.runtime.readInterruptedTurn = vi.fn(async () => 'stopped-turn')
  expect((await prepareNativeEditBranch(h.input)).kind).toBe('reject')
  expect(h.fork).not.toHaveBeenCalled()
  expect(h.input.options.runtime.readInterruptedTurn).not.toHaveBeenCalled()
})

it.each(['removed', 'replaced', 'reserved', 'expired', 'lease', 'revision', 'disposed', 'latest'])(
  'rejects a %s operation while the owned fork is pending and retires only that unused fork',
  async boundary => {
    const h = setup()
    let finish!: (value: { threadId: string }) => void
    h.fork.mockImplementationOnce(() =>
      new Promise(resolve => {
        finish = resolve
      })
    )
    const pending = prepareNativeEditBranch(h.input)
    await vi.waitFor(() => expect(h.fork).toHaveBeenCalledOnce())
    const operation = [...h.input.operations.values()][0]!
    let replacement: typeof operation | undefined
    if (boundary === 'removed' || boundary === 'replaced') {
      await h.input.releaseOperation(operation)
      if (boundary === 'replaced') {
        replacement = { ...operation, token: operation.token }
        h.input.operations.set(operation.token, replacement)
      }
    }
    if (boundary === 'reserved') operation.state = 'reserved'
    if (boundary === 'expired') vi.mocked(h.input.now).mockReturnValue(operation.expiresAt)
    if (boundary === 'lease') vi.mocked(h.input.validateLease).mockResolvedValue(false)
    if (boundary === 'revision') vi.mocked(h.input.revalidateOperationSelection).mockReturnValue(false)
    if (boundary === 'disposed') h.input.disposed = () => true
    if (boundary === 'latest') h.input.options.runtime.readEditableTurn = async () => 'new-latest-turn'
    finish({ threadId: 'branch' })
    expect((await pending).kind).toBe('reject')
    expect(h.input.options.existingThread.discardContinuation).toHaveBeenCalledExactlyOnceWith({
      threadId: 'branch',
      operationToken: operation.token,
    })
    expect(h.credential.dispose).toHaveBeenCalledOnce()
    expect(h.input.operations.size).toBe(replacement ? 1 : 0)
    if (replacement) expect(h.input.operations.get(operation.token)).toBe(replacement)
  },
)

it('does not fork if source validation removes the operation before native creation', async () => {
  const h = setup()
  h.input.validateLease = async () => {
    await h.input.releaseOperation([...h.input.operations.values()][0]!)
    return true
  }
  expect((await prepareNativeEditBranch(h.input)).kind).toBe('reject')
  expect(h.fork).not.toHaveBeenCalled()
  expect(h.credential.dispose).toHaveBeenCalledOnce()
})

it('rechecks a lease that expires during source metadata validation before creating a fork', async () => {
  const h = setup()
  let leaseValid = true
  h.input.validateLease = async () => leaseValid
  h.input.options.runtime.readEditableTurn = async () => {
    if (h.input.operations.size) leaseValid = false
    return 'stopped-turn'
  }
  expect((await prepareNativeEditBranch(h.input)).kind).toBe('reject')
  expect(h.fork).not.toHaveBeenCalled()
  expect(h.credential.dispose).toHaveBeenCalledOnce()
})

it('rejects runtime edit metadata failures and missing readers without widening Resume', async () => {
  const h = setup()
  await prepareNativeEditBranch(h.input)
  const operation = [...h.input.operations.values()][0]!
  const runtime = { ...h.input.options.runtime, revalidateContinuation: vi.fn(async () => true) }
  delete runtime.readEditableTurn
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(false)
  runtime.readEditableTurn = async () => {
    throw new Error('metadata unavailable')
  }
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(false)
  expect(runtime.readInterruptedTurn).not.toHaveBeenCalled()
})

it('fences source changes while validating the destination before dispatch', async () => {
  const h = setup()
  await prepareNativeEditBranch(h.input)
  const operation = [...h.input.operations.values()][0]!
  let sourceCurrent = true
  const runtime = {
    ...h.input.options.runtime,
    revalidate: async () => sourceCurrent,
    revalidateContinuation: async () => {
      sourceCurrent = false
      return true
    },
  }
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(false)
})
