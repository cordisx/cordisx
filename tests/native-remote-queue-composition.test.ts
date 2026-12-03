import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { nativeRemoteQueueComposition } from '../packages/cli/src/launcher/native-remote-queue-composition.js'
import { nativeQueueContextDigest } from '../packages/cli/src/renderer/native-queue-payload.js'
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
  let activeTurnId: string | undefined
  let owner = { id: 'synthetic-owner', generation: 'synthetic-generation' }
  let modelAvailable = true
  let released = 0
  let borrowed = false
  let preparedLeases = 0
  let gateReplay = false
  const replayStarted = new Set<string>()
  let releaseReplay!: () => void
  const replayGate = new Promise<void>(resolve => releaseReplay = resolve)
  const waitReplay = async (name: string) => {
    if (gateReplay) {
      replayStarted.add(name)
      await replayGate
    }
  }
  const remote = {
    queueOwner: () => owner,
    prepare: async () => {
      preparedLeases++
      return {
        serviceFingerprint: 'c'.repeat(64),
        validate: async () => true,
        dispose: async () => {
          released++
        },
      }
    },
  } as unknown as RemoteTerminalProviderClient
  const control = {
    bindQueueAuthority: vi.fn(),
    nativeRequest: async (method: string) =>
      method === 'thread/turns/list'
        ? { data: activeTurnId ? [{ id: activeTurnId, status: 'inProgress' }] : [] }
        : {
          thread: {
            id: scope.threadId,
            modelProvider: selection.providerId,
            model: nativeModel,
            status: { type: activeTurnId ? 'active' : 'idle' },
          },
        },
    remoteThreadRoute: async () => {
      await waitReplay('route')
      return true
    },
  } as unknown as NativeSubmissionControlServer
  const controller = {
    borrowRemoteQueueLease: () =>
      borrowed
        ? { serviceFingerprint: 'c'.repeat(64), validate: async () => true, dispose: async () => {} }
        : undefined,
    validateRemoteBinding: async () => {
      await waitReplay('binding')
      return true
    },
  } as unknown as NativeSubmissionController
  const authority = nativeRemoteQueueComposition({
    directory: path.join(root, 'queue'),
    remote,
    control,
    controller,
    cdp: cdp.authority,
    source: id => id === selection.providerId ? 'remote' : undefined,
    validate: async value => {
      await waitReplay('selection')
      return modelAvailable && value.providerId === selection.providerId && value.model === selection.model
    },
  })
  try {
    const contextDigest = (await nativeQueueContextDigest(undefined))!
    const prepared = await cdp.channel.submissionPrepare({
      scope,
      action: { operationId: 'synthetic-action', operationGeneration: 1, intent: 'queue', threadId: scope.threadId },
      queueTextDigest: 'a'.repeat(64),
      queuePayloadDigest: 'b'.repeat(64),
    })
    expect(prepared.status).toBe('allow-queue')
    const ticket = await cdp.channel.queueBind({
      scope,
      threadId: scope.threadId,
      queueId: 'synthetic-row',
      admission: prepared.queueAdmission,
      payloadDigest: 'b'.repeat(64),
      textDigest: 'a'.repeat(64),
      contextDigest,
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
    gateReplay = true
    const pending = authority.reserve(request)
    void pending.catch(() => undefined)
    try {
      await vi.waitFor(() => expect([...replayStarted].sort()).toEqual(['binding', 'route']))
      owner = { ...owner, generation: 'changed-during-check' }
    } finally {
      gateReplay = false
      releaseReplay()
    }
    await expect(pending).rejects.toThrow('Queue authority unavailable')
    owner = { ...owner, generation: 'synthetic-generation' }
    modelAvailable = false
    await expect(authority.reserve(request)).rejects.toThrow('Queue authority unavailable')
    modelAvailable = true
    await expect(authority.reserve(request)).resolves.toMatchObject({ selection })
    await expect(authority.authorize(request.requestId)).resolves.toBe(true)
    await authority.complete(request.requestId)
    activeTurnId = 'active-turn'
    borrowed = true
    const beforeSteer = preparedLeases
    const followUp = await cdp.channel.submissionPrepare({
      scope,
      action: { operationId: 'synthetic-steer', operationGeneration: 2, intent: 'steer', threadId: scope.threadId },
      queueTextDigest: 'a'.repeat(64),
      queuePayloadDigest: 'b'.repeat(64),
    })
    expect(followUp).toMatchObject({ status: 'allow-queue', kind: 'steer' })
    if (followUp.status !== 'allow-queue') throw new Error('Steer admission unavailable')
    const followUpTicket = await cdp.channel.queueBind({
      scope,
      threadId: scope.threadId,
      queueId: 'synthetic-steer-row',
      admission: followUp.queueAdmission,
      payloadDigest: 'b'.repeat(64),
      textDigest: 'a'.repeat(64),
      contextDigest,
    })
    if (!followUpTicket) throw new Error('Steer ticket unavailable')
    const followUpRequest = {
      ...request,
      ticket: followUpTicket,
      queueId: 'synthetic-steer-row',
      requestId: 'steer-request',
      kind: 'steer' as const,
      expectedTurnId: 'active-turn',
    }
    await authority.reserve(followUpRequest)
    activeTurnId = 'different-turn'
    await expect(authority.authorize(followUpRequest.requestId)).rejects.toThrow('unavailable')
    await authority.complete(followUpRequest.requestId)
    expect(preparedLeases).toBe(beforeSteer)
    expect(released).toBeGreaterThanOrEqual(3)
  } finally {
    await authority.close()
    await cdp.installed.dispose()
    await cdp.actual.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
