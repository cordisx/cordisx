import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { nativeRemoteQueueComposition } from '../packages/cli/src/launcher/native-remote-queue-composition.js'
import type { RemoteTerminalProviderClient } from '../packages/cli/src/launcher/remote-terminal-provider-client.js'
import type { NativeSubmissionControlServer } from '../packages/cli/src/launcher/native-submission-control-server.js'
import type { NativeSubmissionController } from '../packages/cli/src/launcher/native-submission-controller.js'
import { harness } from './fixtures/native-submission-channel-harness.js'

it('binds a live remote selection through the real CDP queue composition', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-remote-queue-composition-'))
  const cdp = await harness({ realController: true })
  const scope = { ...cdp.draft, threadId: 'synthetic-thread', composerId: 'synthetic-composer' }
  cdp.setLive(scope)
  const selection = { providerId: 'provider-b', model: 'model-b' }
  await cdp.channel.selectionRead({ scope, effective: selection })
  let nativeModel = selection.model
  let owner = { id: 'synthetic-owner', generation: 'synthetic-generation' }
  let released = 0
  const remote = {
    queueOwner: () => owner,
    prepare: async () => ({
      serviceFingerprint: 'c'.repeat(64),
      validate: async () => true,
      dispose: async () => {
        released++
      },
    }),
  } as unknown as RemoteTerminalProviderClient
  const control = {
    bindQueueAuthority: vi.fn(),
    nativeRequest: async () => ({
      thread: {
        id: scope.threadId,
        modelProvider: selection.providerId,
        model: nativeModel,
        status: { type: 'idle' },
      },
    }),
    remoteThreadRoute: async () => true,
  } as unknown as NativeSubmissionControlServer
  const controller = { validateRemoteBinding: async () => true } as unknown as NativeSubmissionController
  const authority = nativeRemoteQueueComposition({
    directory: path.join(root, 'queue'),
    remote,
    control,
    controller,
    cdp: cdp.authority,
    source: id => id === selection.providerId ? 'remote' : undefined,
    validate: async value => value.providerId === selection.providerId && value.model === selection.model,
  })
  try {
    const prepared = await cdp.channel.submissionPrepare({
      scope,
      action: { operationId: 'synthetic-action', operationGeneration: 1, intent: 'queue', threadId: scope.threadId },
      queueTextDigest: 'a'.repeat(64),
    })
    expect(prepared.status).toBe('allow-queue')
    const ticket = await cdp.channel.queueBind({
      scope,
      threadId: scope.threadId,
      queueId: 'synthetic-row',
      admission: prepared.queueAdmission,
      payloadDigest: 'b'.repeat(64),
      textDigest: 'a'.repeat(64),
    })
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    const request = {
      ticket,
      threadId: scope.threadId,
      queueId: 'synthetic-row',
      payloadDigest: 'b'.repeat(64),
      requestId: 'synthetic-request',
    }
    nativeModel = 'different-model'
    await expect(authority.reserve(request)).rejects.toThrow('Queue authority unavailable')
    nativeModel = selection.model
    owner = { ...owner, generation: 'changed-generation' }
    await expect(authority.reserve(request)).rejects.toThrow('Queue authority unavailable')
    owner = { ...owner, generation: 'synthetic-generation' }
    await expect(authority.reserve(request)).resolves.toMatchObject({ selection })
    await expect(authority.authorize(request.requestId)).resolves.toBe(true)
    await authority.complete(request.requestId)
    expect(released).toBeGreaterThanOrEqual(3)
  } finally {
    await authority.close()
    await cdp.installed.dispose()
    await cdp.actual.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
