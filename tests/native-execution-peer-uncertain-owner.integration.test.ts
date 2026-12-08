import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../packages/cli/src/launcher/native-execution-control.js'
import { createNativeExecutionPeerCaptures } from '../packages/cli/src/launcher/native-execution-peer-captures.js'

it.each(['owner-unavailable', 'reply-lost'] as const)(
  'retries an idempotent unknown outcome after %s without replaying native work',
  async failure => {
    const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-peer-unknown-'))
    const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
    await ensureHomeConfig(configPath)
    const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    const source = spawn('/bin/sleep', ['30']), exited = once(source, 'exit')
    let uncertainCalls = 0, persistedReplies = 0
    const call = vi.fn(async (value: Record<string, unknown>) => {
      if (value.type !== 'execution-uncertain') return await nativeExecutionControl(value, preferences)
      uncertainCalls++
      if (uncertainCalls === 1 && failure === 'owner-unavailable') throw new Error('synthetic owner unavailable')
      const result = await nativeExecutionControl(value, preferences)
      if (uncertainCalls === 1) throw new Error('synthetic lost reply')
      persistedReplies++
      return result
    })
    const peer = createNativeExecutionPeerCaptures(call)
    await peer.bind(source.pid!, true)
    try {
      const prepared = await peer.execute({
        type: 'execution-prepare',
        method: 'turn/start',
        params: { threadId: 'synthetic-thread' },
      }, async () => {}) as { captureId: string }
      const captureId = prepared.captureId
      expect(await peer.execute({ type: 'execution-queue-pin', captureId }, async (_value, mark) => mark())).toBe(true)
      peer.disconnect()
      source.kill('SIGTERM')
      await exited
      await vi.waitFor(() => expect(persistedReplies).toBe(1), { timeout: 5_000 })
      expect(uncertainCalls).toBe(2)
      expect(preferences.read('local', 'synthetic-thread')).toMatchObject({ code: 'NATIVE_EFFECT_UNCERTAIN' })
      expect((preferences as any).dispatchJournal.owns(captureId)).toBe(false)
      expect(call.mock.calls.filter(([value]) => value.type === 'execution-queue-pin')).toHaveLength(1)
      expect(call.mock.calls.filter(([value]) => value.type === 'execution-abandon')).toHaveLength(0)
    } finally {
      if (source.exitCode === null && source.signalCode === null) source.kill('SIGTERM')
      await exited
      await preferences.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  15_000,
)
