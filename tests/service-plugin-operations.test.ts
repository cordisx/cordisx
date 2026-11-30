import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  isServiceOwnedPluginOperation,
  ServicePluginOperations,
} from '../packages/cli/src/cli/service-plugin-operations.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'

const id = 'plugin-operation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const token = 'management-execution-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

it('retains a detached switch and its result across a caller disconnect and service restart', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-plugin-operation-'))
  let enabled = true
  let unblock!: () => void
  const barrier = new Promise<void>(resolve => unblock = resolve)
  const snapshot = () => ({
    revision: 3,
    activationRevision: enabled ? 7 : 8,
    plugins: [{ id: 'channel', enabled, status: enabled ? 'active' : 'disabled' }],
  })
  const execute = vi.fn(async () => {
    expect(isServiceOwnedPluginOperation()).toBe(true)
    await barrier
    enabled = false
    return { status: 'applied', pendingActivation: false, snapshot: snapshot() }
  })
  const service = {
    query: async () => snapshot(),
    inspectExecutionPlan: () => ({ request: { kind: 'plugin-disable', pluginId: 'channel' }, activationRevision: 7 }),
    execute,
  } as unknown as PluginManagementService
  const queue = new ServicePluginOperations({ homeDir, profileId: 'default', generation: 'first', service })
  try {
    const input = { operationId: id, executionToken: token, expectedRevision: 3 }
    const [receipt, duplicate] = await Promise.all([queue.submit(input, 'web'), queue.submit(input, 'web')])
    expect(receipt).toMatchObject({ operationId: id, status: 'accepted', pluginId: 'channel', source: 'web' })
    expect(duplicate.operationId).toBe(id)
    await expect(queue.submit({ ...input, expectedRevision: 4 }, 'web')).rejects.toThrow('already in use')
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
    expect(await queue.query(id)).toMatchObject({ status: 'running', current: { enabled: true } })
    const raw = await readFile(
      path.join(homeDir, 'state', 'profiles', 'default', 'plugin-operations', `${id}.json`),
      'utf8',
    )
    expect(raw).not.toContain(token)

    const restarted = new ServicePluginOperations({ homeDir, profileId: 'default', generation: 'second', service })
    expect(await restarted.query(id)).toMatchObject({ status: 'interrupted', current: { enabled: true } })
    await restarted.close()

    unblock()
    await vi.waitFor(async () =>
      expect(await queue.query(id)).toMatchObject({
        status: 'applied',
        current: { enabled: false, activationRevision: 8 },
      })
    )
    await queue.close()
    const reopened = new ServicePluginOperations({ homeDir, profileId: 'default', generation: 'second', service })
    expect(await reopened.query(id)).toMatchObject({ status: 'applied', current: { enabled: false } })
    await reopened.close()
  } finally {
    unblock()
    await queue.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})

it('rejects stale plans and never treats a permission review as an approval', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-plugin-operation-'))
  const service = {
    query: async () => ({ revision: 3, activationRevision: 7, plugins: [] }),
    inspectExecutionPlan: () => ({ request: { kind: 'plugin-enable', pluginId: 'channel' }, activationRevision: 7 }),
    execute: vi.fn(async () => ({ status: 'permission-review-required' })),
  } as unknown as PluginManagementService
  const queue = new ServicePluginOperations({ homeDir, profileId: 'default', generation: 'owner', service })
  try {
    await expect(queue.submit({ operationId: id, executionToken: token, expectedRevision: 2 }, 'cli'))
      .rejects.toThrow('stale')
    await queue.submit({ operationId: id, executionToken: token, expectedRevision: 3 }, 'cli')
    await vi.waitFor(async () => expect(await queue.query(id)).toMatchObject({ status: 'permission-review-required' }))
    expect(await queue.queryReview(id)).toMatchObject({ status: 'permission-review-required' })
    const restarted = new ServicePluginOperations({ homeDir, profileId: 'default', generation: 'restarted', service })
    expect(await restarted.query(id)).toMatchObject({ status: 'interrupted' })
    expect(await restarted.queryReview(id)).toBeUndefined()
    await restarted.close()
    await queue.resumeReview(id, async () => 'applied')
    await vi.waitFor(async () => expect(await queue.query(id)).toMatchObject({ status: 'applied' }))
    expect(await queue.queryReview(id)).toBeUndefined()
    await expect(queue.resumeReview(id, async () => 'applied')).rejects.toThrow('unavailable')
    expect(service.execute).toHaveBeenCalledTimes(1)
  } finally {
    await queue.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
