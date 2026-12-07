import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { dispatchUnifiedSession } from '../packages/cli/src/launcher/unified-session-dispatch.js'
import { SessionOperationLedger } from '../packages/cli/src/launcher/session-operation-ledger.js'
import { SessionOperationStore } from '../packages/cli/src/launcher/session-operation-store.js'

it('keeps the authenticated Channel owner distinct while retaining its operation across Host owners', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-unified-journal-'))
  const send = vi.fn(async () => ({ status: 'started', runtime: 'dsh', sessionId: 'synthetic-target' }))
  const args = { runtime: 'dsh', operationId: 'same-id', kind: 'task', params: { prompt: 'synthetic' } }
  const metadata = { 'openai/threadId': 'shared-identity', 'openai/turnId': 'turn' }
  const channelMetadata = { ...metadata, 'cordisx/channelContext': 'synthetic-context' }
  const authority = () => ({
    externalSessionOnce: new SessionOperationLedger({ root, namespace: 'external' }),
    externalSessionTools: async () => ({ call: send }) as never,
    channel: async () => ({
      status: 'ok',
      threadId: 'channel-source',
      turnId: 'channel-turn',
      owner: 'shared-identity',
      sourceSelection: {},
      taskRevision: 1,
      policyRevision: 1,
    }),
  })
  const run = async (meta: unknown) =>
    await dispatchUnifiedSession(
      authority(),
      'create',
      args,
      meta,
      undefined,
      async () => undefined,
    )
  try {
    expect(await run(metadata)).toMatchObject({ status: 'started' })
    expect(await run(channelMetadata)).toMatchObject({ status: 'started' })
    expect(send).toHaveBeenCalledTimes(2)
    expect(await run(channelMetadata)).toMatchObject({
      status: 'reconciliation-required',
      reason: 'completed-result-not-retained',
      repeated: true,
    })
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    await SessionOperationStore.waitForMaintenance()
    await rm(root, { recursive: true, force: true })
  }
})
