import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ServiceContinuationSourceOwner } from '../packages/cli/src/cli/service-continuation-source-owner.js'
import type { PlatformContinuationOperationRecord } from '../packages/cli/src/launcher/platform-continuation-store.js'

let directory: string
let owner: ServiceContinuationSourceOwner
const actor = { actorKey: 'synthetic-test', pluginId: 'synthetic', profileId: 'test' }
const source = { providerId: 'local', remoteSessionId: 'source' }
const request = { actor, source, operationId: 'first' }
const result = {
  ok: true,
  value: { contract: 'cordisx.platform-continuation-result/v1', operationId: 'first', state: 'unknown' },
} as const
const write = (threadId: string) =>
  owner.nativeRequest('turn/start', { threadId }, async dispatched => {
    dispatched()
    return 'accepted'
  })
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'platform-fence-'))
  owner = new ServiceContinuationSourceOwner(directory)
})
afterEach(async () => {
  await owner.close()
  await rm(directory, { recursive: true, force: true })
})
it('shares the native write exclusion, permits read-only inspection and restores unresolved intents before a write', async () => {
  const record: PlatformContinuationOperationRecord = {
    operationId: 'first',
    actor: 'actor',
    requestFingerprint: 'fingerprint',
    source,
    target: { providerId: 'destination', modelId: 'model' },
    mode: 'linked',
    historyCategories: ['user-text'],
    disclosureDigest: 'a'.repeat(64),
    logicalConversationId: 'logical',
    expectedRevision: 0,
    sourceVersion: 'v1',
    sourceConfigFingerprint: 'config',
    state: 'creating',
    updatedAt: new Date().toISOString(),
  }
  await expect(write('source')).resolves.toBe('accepted')
  await expect(readFile(path.join(directory, 'platform-continuations.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await owner.runWithSourceFence(request, async current => {
    expect(current()).toBe(true)
    await expect(write('source')).rejects.toThrow('CONTINUATION_PENDING')
    await expect(owner.nativeRequest('thread/read', { threadId: 'source' }, async () => 'idle')).resolves.toBe('idle')
    await expect(write('unrelated')).resolves.toBe('accepted')
    const store = await owner.openStore()
    await store.save({ ...await store.load(), operations: { first: record } })
    return result
  })
  await owner.close()
  owner = new ServiceContinuationSourceOwner(directory)
  await expect(write('source')).rejects.toThrow('CONTINUATION_PENDING')
  await expect(write('unrelated')).resolves.toBe('accepted')
  const start = vi.fn(async () => result)
  await expect(owner.runWithSourceFence({ ...request, operationId: 'second' }, start)).resolves.toMatchObject({
    value: { state: 'rejected', code: 'SOURCE_BUSY' },
  })
  expect(start).not.toHaveBeenCalled()
})
it('releases known pre-dispatch failures but excludes migration after an unresolved native dispatch', async () => {
  const refused = () => Promise.reject(new Error('not dispatched'))
  await expect(owner.nativeRequest('turn/start', { threadId: 'source' }, refused)).rejects.toThrow()
  const start = vi.fn(async () => result)
  await owner.runWithSourceFence(request, start)
  expect(start).toHaveBeenCalledOnce()
  await expect(owner.nativeRequest('turn/start', { threadId: 'source' }, async mark => {
    mark()
    throw Error('no receipt')
  })).rejects.toThrow()
  await owner.runWithSourceFence(request, start)
  expect(start).toHaveBeenCalledOnce()
})
