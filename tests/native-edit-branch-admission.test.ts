import { expect, it, vi } from 'vitest'
import { prepareNativeEditBranch } from '../packages/cli/src/launcher/native-submission-edit-branch.js'
import { nativeEditWitness } from '../packages/cli/assets/launcher/native-managed-dispatch.mjs'
import { revalidateNativeOperationRuntime } from '../packages/cli/src/launcher/native-submission-runtime-validation.js'

function setup() {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'source' }
  const fork = vi.fn(async () => ({ threadId: 'branch' }))
  const credential = { serviceGeneration: 'generation', provider: {}, dispose: vi.fn() }
  let liveSnapshot: Parameters<typeof prepareNativeEditBranch>[0]['snapshot'] = {
    revision: 1,
    effective: { providerId: 'aiden', model: 'gpt-6.1-sol' },
  }
  const input: Parameters<typeof prepareNativeEditBranch>[0] = {
    options: {
      providerSource: () => 'remote',
      selection: { snapshot: () => liveSnapshot },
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
      editLastUserTurn: true,
      editTurnId: 'stopped-turn',
      reasoningEffort: 'high',
    },
    snapshot: liveSnapshot,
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
  return {
    input,
    fork,
    credential,
    setLiveSnapshot(next: typeof liveSnapshot) {
      liveSnapshot = next
    },
  }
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

it.each([
  'provider-unknown',
  'provider-managed',
  'completed-remote',
  'turn',
  'idle',
  'catalog',
  'lease',
  'revision',
  'disposed',
])(
  'fails closed for %s changes on remote edit branch',
  async boundary => {
    const h = setup()
    if (boundary === 'provider-unknown') h.input.options.providerSource = () => undefined
    if (boundary === 'provider-managed') h.input.options.providerSource = () => 'managed'
    if (boundary === 'completed-remote') {
      h.input.action = {
        operationId: 'edit',
        operationGeneration: 1,
        intent: 'edit-retry',
        threadId: 'source',
        editLastUserTurn: true,
      }
    }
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

it.each([
  { providerId: 'openai', source: undefined, editTurnId: 'stopped-turn' },
  { providerId: 'openai', source: undefined, editTurnId: undefined },
  { providerId: 'custom-config', source: 'config' as const, editTurnId: 'stopped-turn' },
  { providerId: 'custom-config', source: 'config' as const, editTurnId: undefined },
])(
  'admits clean local $providerId pass-through (editTurnId=$editTurnId) without forking',
  async ({ providerId, source, editTurnId }) => {
    const h = setup()
    const snapshot = { revision: 3, effective: { providerId, model: 'gpt-6.1-terra' } }
    h.input.snapshot = snapshot
    h.setLiveSnapshot(snapshot)
    h.input.options.providerSource = () => source
    h.input.options.readThreadProvider = vi.fn(async () => providerId)
    h.input.action = {
      operationId: 'edit',
      operationGeneration: 1,
      intent: 'edit-retry',
      threadId: 'source',
      editLastUserTurn: true,
      ...(editTurnId ? { editTurnId } : {}),
    }
    expect(await prepareNativeEditBranch(h.input)).toEqual({ kind: 'pass-through' })
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.input.prepareRemote).not.toHaveBeenCalled()
    expect(h.input.operations.size).toBe(0)
  },
)

it.each([
  'pending',
  'pending-send-only',
  'pending-intent',
  'idle',
  'catalog',
  'thread-provider-mismatch',
  'revision-drift',
  'source-drift',
  'active-operation',
  'disposed',
])('fails closed for local pass-through on %s', async boundary => {
  const h = setup()
  const base = { revision: 3, effective: { providerId: 'custom-config', model: 'gpt-6.1-terra' } }
  h.input.snapshot = base
  h.setLiveSnapshot(base)
  h.input.options.providerSource = () => 'config'
  h.input.options.readThreadProvider = vi.fn(async () => 'custom-config')
  if (boundary === 'pending') {
    h.input.snapshot = { ...base, pending: { providerId: 'aiden', model: 'gpt-6.1-sol', selectionGeneration: 4 } }
  }
  if (boundary === 'pending-send-only') {
    h.input.snapshot = {
      ...base,
      pending: { providerId: 'aiden', model: 'gpt-6.1-sol', selectionGeneration: 4, sendOnly: true },
    }
  }
  if (boundary === 'pending-intent') {
    h.input.snapshot = { ...base, pendingProviderIntent: { providerId: 'aiden', generation: 4 } }
  }
  if (boundary === 'idle') h.input.options.runtime.revalidate = async () => false
  if (boundary === 'catalog') h.input.validSelection = async () => false
  if (boundary === 'thread-provider-mismatch') h.input.options.readThreadProvider = async () => 'aiden'
  if (boundary === 'revision-drift') h.setLiveSnapshot({ ...base, revision: 4 })
  if (boundary === 'source-drift') {
    let calls = 0
    h.input.options.providerSource = () => (++calls === 1 ? 'config' : 'remote')
  }
  if (boundary === 'active-operation') {
    h.input.operations.set('in-flight', { scope: h.input.scope } as any)
  }
  if (boundary === 'disposed') h.input.disposed = () => true
  expect((await prepareNativeEditBranch(h.input)).kind).toBe('reject')
  expect(h.fork).not.toHaveBeenCalled()
})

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
