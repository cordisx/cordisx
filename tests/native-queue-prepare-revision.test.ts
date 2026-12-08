import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fixture, payloadDigest, queueId, scope, textDigest, threadId } from './fixtures/native-queue-authority.js'
import { harness } from './fixtures/native-submission-channel-harness.js'
import { NativeQueueAuthority } from '../packages/cli/assets/launcher/native-queue-authority.mjs'

let testRoot: string | undefined
afterEach(async () => {
  if (!process.env.CORDISX_PRESERVED_TEST_ROOT && testRoot) await rm(testRoot, { recursive: true, force: true })
})

async function setup() {
  const base = process.env.CORDISX_PRESERVED_TEST_ROOT ?? os.tmpdir()
  testRoot = await mkdtemp(path.join(base, 'queue-prepare-revision-'))
  const f = fixture(() => path.join(testRoot!, 'queue'))
  f.state.thread.idle = false
  f.state.thread.activeTurnId = 'turn-a'
  return f
}

it('prepares and sends once when only the selection projection revision changes', async () => {
  const { state, create } = await setup()
  state.beforePrepare = async () => {
    state.selected.revision = String(Number(state.selected.revision) + 1)
  }
  const authority = create()
  const { admission } = await authority.prepare(scope, { kind: 'steer', threadId, textDigest, payloadDigest })
  const { ticket } = await authority.bind(scope, admission, threadId, queueId, payloadDigest, textDigest)
  const request = {
    ticket,
    threadId,
    queueId,
    payloadDigest,
    requestId: 'request-a',
    kind: 'steer' as const,
    expectedTurnId: 'turn-a',
  }
  await authority.reserve(request)
  await expect(authority.authorize(request.requestId)).resolves.toBe(true)
  await authority.complete(request.requestId)
  await authority.reserve({ ...request, requestId: 'request-b' })
  await expect(authority.authorize('request-b')).resolves.toBe(false)
  await authority.close()
})

it.each(['model', 'provider', 'owner', 'turn', 'scope', 'pending'] as const)(
  'rejects a real %s change during preparation',
  async field => {
    const { state, create } = await setup()
    const currentScope = { ...scope }
    state.beforePrepare = async () => {
      if (field === 'model') state.selected.model = 'different-model'
      if (field === 'provider') state.selected.providerId = 'different-provider'
      if (field === 'scope') currentScope.id = 'different-scope'
      if (field === 'pending') state.selected.pending = true
      if (field === 'owner') state.owner.generation = 'different-owner-generation'
      if (field === 'turn') state.thread.activeTurnId = 'turn-b'
    }
    const authority = create()
    await expect(authority.prepare(currentScope, { kind: 'steer', threadId, textDigest, payloadDigest })).rejects
      .toThrow(
        'unavailable',
      )
    await authority.close()
  },
)

it('keeps a same-target follow-up when the real CDP selection projection advances', async () => {
  const h = await harness()
  const scope = { ...h.draft, threadId: 'thread', composerId: 'composer' }
  h.setLive(scope)
  const selection = { providerId: 'provider-b', model: 'model-b' }
  await h.channel.selectionRead({ scope, effective: selection })
  const owner = { id: 'owner', generation: 'generation' }
  const authority = new NativeQueueAuthority({
    directory: path.join(process.env.CORDISX_PRESERVED_TEST_ROOT ?? os.tmpdir(), 'queue-prepare-unused'),
    dependencies: {
      scopeIdentity: value => JSON.stringify(value),
      checkScope: value => h.authority.runtime.revalidate(value, false),
      selectionSnapshot: value => {
        const state = h.authority.selection.snapshot(value)
        return { threadId: value.threadId, ...state.effective, revision: String(state.revision), pending: false }
      },
      resolveRemote: async () => owner,
      prepareLease: async () => {
        h.authority.agentSelection.commit({ threadId: 'thread', ...selection })
        return { serviceFingerprint: 'c'.repeat(64) }
      },
      validateLease: async () => true,
      disposeLease: async () => {},
      readThread: async () => ({ threadId: 'thread', exists: true, ...selection, idle: false, activeTurnId: 'turn-a' }),
      canReplay: async () => true,
    },
  })
  h.authority.bindQueueAuthority({
    isRemote: () => true,
    prepare: (value, action) => authority.prepare(value, action),
    bind: () => {
      throw new Error('not used')
    },
  })
  try {
    const result = await h.channel.submissionPrepare({
      scope,
      action: { operationId: 'synthetic', operationGeneration: 1, intent: 'steer', threadId: 'thread' },
      queueTextDigest: 'a'.repeat(64),
      queuePayloadDigest: 'b'.repeat(64),
    })
    expect(result).toMatchObject({ status: 'allow-queue', kind: 'steer' })
    expect(h.authority.selection.snapshot(scope).revision).toBe(2)
  } finally {
    await authority.close()
    await h.installed.dispose()
  }
})
