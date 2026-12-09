import { expect, it, vi } from 'vitest'
import { prepareNativeEditBranch } from '../packages/cli/src/launcher/native-submission-edit-branch.js'
import { nativeEditWitness } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'
import { revalidateNativeOperationRuntime } from '../packages/cli/src/launcher/native-submission-runtime-validation.js'

function setup() {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'source' }
  const fork = vi.fn(async () => ({ threadId: 'branch' }))
  const credential = { serviceGeneration: 'generation', provider: {}, dispose: vi.fn() }
  const input: Parameters<typeof prepareNativeEditBranch>[0] = {
    options: {
      providerSource: () => 'remote',
      existingThread: { continue: fork },
      runtime: {
        revalidate: vi.fn(async () => true),
        readInterruptedTurn: vi.fn(async () => 'stopped-turn'),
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
      input.operations.delete(operation.token)
      credential.dispose()
    }),
    createId: () => 'one-use-edit-operation',
    now: () => 100,
    operationTtlMs: 120000,
    disposed: () => false,
  }
  return { input, fork, credential }
}

it('forks before the exact stopped turn with unchanged provider/model and source scope', async () => {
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
})

it.each(['provider', 'turn', 'idle', 'catalog', 'lease', 'revision', 'disposed'])(
  'fails closed for %s changes',
  async boundary => {
    const h = setup()
    if (boundary === 'provider') h.input.options.providerSource = () => 'config'
    if (boundary === 'turn') h.input.options.runtime.readInterruptedTurn = async () => 'other-turn'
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

it('revalidates both source stopped turn and destination native scope before dispatch', async () => {
  const h = setup()
  await prepareNativeEditBranch(h.input)
  const operation = [...h.input.operations.values()][0]!
  const runtime = { ...h.input.options.runtime, revalidateContinuation: vi.fn(async () => true) }
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(true)
  runtime.readInterruptedTurn = async () => 'other-turn'
  expect(await revalidateNativeOperationRuntime(runtime, operation, h.input.scope, true)).toBe(false)
})
