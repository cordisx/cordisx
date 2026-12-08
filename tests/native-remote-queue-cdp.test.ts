import { expect, it, vi } from 'vitest'
import { queueCdpOperation } from '../packages/cli/src/launcher/native-queue-cdp.js'

it('requires an owner-bound queue admission for a remote steer', async () => {
  const scope = { targetId: 'target', rendererGeneration: 'renderer', navigationGeneration: 1, threadId: 'thread' }
  const selection = { providerId: 'remote', model: 'model' }
  const action = { operationId: 'operation', operationGeneration: 1, intent: 'steer' as const, threadId: 'thread' }
  const prepare = vi.fn(async () => ({ admission: 'a'.repeat(43) }))
  const authority = { isRemote: () => true, prepare, bind: vi.fn() }
  const input = {
    authority,
    operation: 'submissionPrepare',
    scope,
    selection,
    action,
    params: { queueTextDigest: 'b'.repeat(64), queuePayloadDigest: 'c'.repeat(64) },
  }
  expect(await queueCdpOperation(input)).toEqual({
    handled: true,
    value: { status: 'allow-queue', queueAdmission: 'a'.repeat(43), kind: 'steer' },
  })
  expect(prepare).toHaveBeenCalledOnce()
  prepare.mockRejectedValueOnce(new Error('owner unavailable'))
  await expect(queueCdpOperation(input)).rejects.toThrow('owner unavailable')
})
