import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../packages/cli/src/launcher/native-execution-control.js'
import { createNativeExecutionPeerCaptures } from '../packages/cli/src/launcher/native-execution-peer-captures.js'

it('orders same-capture abandon after an in-flight journal pin', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-peer-serial-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  const journal = (preferences as any).dispatchJournal
  const original = journal.register.bind(journal)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  journal.register = async (id: string, thread: string) => {
    if (thread === 'synthetic') {
      entered.resolve()
      await release.promise
    }
    await original(id, thread)
  }
  const peer = createNativeExecutionPeerCaptures(value => nativeExecutionControl(value, preferences))
  await peer.bind(process.pid, true)
  try {
    const prepared = await peer.execute({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'synthetic' },
    }, async () => {}) as { captureId: string }
    const id = prepared.captureId
    const pinned = peer.execute({ type: 'execution-queue-pin', captureId: id }, async (_value, mark) => mark())
    await entered.promise
    let abandoned = false
    const cancel = peer.execute({ type: 'execution-abandon', captureId: id }, async () => {
      abandoned = true
    })
    const independent = await peer.execute({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'independent' },
    }, async () => {}) as { captureId: string }
    expect(
      await peer.execute(
        { type: 'execution-queue-pin', captureId: independent.captureId },
        async (_value, mark) => mark(),
      ),
    ).toBe(true)
    await peer.execute({ type: 'execution-abandon', captureId: independent.captureId }, async () => {})
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(abandoned).toBe(false)
    release.resolve()
    expect(await pinned).toBe(true)
    await cancel
    expect(abandoned).toBe(true)
    expect(journal.owns(id)).toBe(false)
    expect((preferences as any).captures.has(id)).toBe(false)
    expect((preferences as any).queueDispatchLeases.has(id)).toBe(false)
    const next = await preferences.prepare('turn/start', { threadId: 'synthetic' })
    expect(await preferences.pinQueueDispatch(next.captureId!)).toBe(true)
    await preferences.abandon(next.captureId!)
  } finally {
    release.resolve()
    peer.disconnect()
    await preferences.close()
    await rm(root, { recursive: true, force: true })
  }
})
