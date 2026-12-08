import { expect, it } from 'vitest'
import { nativeRemoteQueueWriteChecks } from '../packages/cli/src/launcher/native-remote-queue-write.js'

it('ignores unrelated catalog changes but rejects a changed target, owner or lease', async () => {
  const selection = { threadId: 'thread', providerId: 'service', model: 'model' }
  const original = { id: 'owner', generation: 'old-catalog' }
  let actual: { id: string; generation: string } | undefined = { id: 'owner', generation: 'new-catalog' }
  let current = true, renewed = true
  const checks = nativeRemoteQueueWriteChecks({ remote: { queueOwner: () => actual }, source: () => 'remote' })
  const lease = {
    serviceFingerprint: 'a'.repeat(64),
    lease: { current: () => current, validate: async () => renewed, dispose: async () => {} },
  }
  expect(await checks.validateLeaseForWrite(lease, { selection, owner: original })).toBe(true)
  actual = undefined
  expect(await checks.validateLeaseForWrite(lease, { selection, owner: original })).toBe(false)
  actual = { id: 'other-owner', generation: 'new-catalog' }
  expect(await checks.validateLeaseForWrite(lease, { selection, owner: original })).toBe(false)
  actual = { id: 'owner', generation: 'new-catalog' }
  current = false
  expect(await checks.validateLeaseForWrite(lease, { selection, owner: original })).toBe(false)
  current = true
  renewed = false
  expect(await checks.validateLeaseForWrite(lease, { selection, owner: original })).toBe(false)
})

it('keeps the old full-owner check for a legacy lease without a synchronous epoch', async () => {
  const selection = { threadId: 'thread', providerId: 'service', model: 'model' }
  const owner = { id: 'owner', generation: 'old' }
  const checks = nativeRemoteQueueWriteChecks({
    remote: { queueOwner: () => ({ id: 'owner', generation: 'new' }) },
    source: () => 'remote',
  })
  const legacy = { serviceFingerprint: 'a'.repeat(64), lease: { validate: async () => true, dispose: async () => {} } }
  expect(await checks.validateLeaseForWrite(legacy, { selection, owner })).toBe(false)
})
