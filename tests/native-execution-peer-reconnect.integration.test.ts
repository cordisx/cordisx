import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { startNativeSubmissionControlServer } from '../packages/cli/src/launcher/native-submission-control-server.js'

it('reclaims prepared-only captures across real same-process socket disconnects', async () => {
  const root = await mkdtemp(path.join(process.env.CORDISX_TEST_TEMP_ROOT ?? os.tmpdir(), 'cx-peer-reconnect-'))
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'execution.json')
  await ensureHomeConfig(configPath)
  const preferences = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  let releases = 0, sequence = 0
  preferences.bindConfiguration(async (_method, params) => params, async () => {}, undefined, () => () => {
    releases++
  })
  const server = await startNativeSubmissionControlServer()
  server.bindChatExecution(preferences)
  let socket: ReturnType<typeof createConnection> | undefined
  const connect = async () => {
    let failure: unknown
    for (let attempt = 0; attempt < 30; attempt++) {
      const candidate = createConnection(server.socketPath)
      candidate.on('error', () => {})
      try {
        await once(candidate, 'connect')
        const reader = createInterface({ input: candidate })
        const exchange = async (value: Record<string, unknown>) => {
          const id = `synthetic-${++sequence}`
          const line = once(reader, 'line')
          candidate.write(`${JSON.stringify({ ...value, id })}\n`)
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('synthetic socket timeout')), 2_000)
          })
          const [text] = await Promise.race([line, timeout]).finally(() => clearTimeout(timer))
          const result = JSON.parse(String(text))
          assert.equal(result.id, id)
          return result
        }
        const hello = await exchange({
          type: 'hello',
          nonce: server.nonce,
          sourcePid: process.pid,
          executionFenceVersion: 1,
          method: 'app-server-stdio',
        })
        assert.equal(hello.ok, true)
        return { candidate, exchange }
      } catch (error) {
        failure = error
        candidate.destroy()
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    throw failure
  }
  try {
    for (let index = 0; index < 128; index++) {
      const peer = await connect()
      socket = peer.candidate
      const prepared = await peer.exchange({
        type: 'execution-prepare',
        method: 'turn/start',
        params: { threadId: `synthetic-${index}` },
      })
      expect(prepared.ok).toBe(true)
      expect(prepared.value.captureId).toBeTypeOf('string')
      socket.end()
      await once(socket, 'close')
      await vi.waitFor(() => expect(releases).toBe(index + 1))
    }
    const peer = await connect()
    socket = peer.candidate
    const next = await peer.exchange({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'independent' },
    })
    expect(next.ok).toBe(true)
    expect(await peer.exchange({ type: 'execution-abandon', captureId: next.value.captureId })).toMatchObject({
      ok: true,
    })
    expect(releases).toBe(129)
    const held = await peer.exchange({
      type: 'execution-prepare',
      method: 'turn/start',
      params: { threadId: 'held-write' },
    })
    expect(held.ok).toBe(true)
    const captureId = held.value.captureId
    expect(await peer.exchange({ type: 'execution-queue-pin', captureId })).toMatchObject({ ok: true, value: true })
    socket.end()
    await once(socket, 'close')
    const replacement = await connect()
    socket = replacement.candidate
    expect(await replacement.exchange({ type: 'execution-queue-unpin', captureId })).toMatchObject({ ok: false })
    expect(await replacement.exchange({ type: 'execution-uncertain', captureId })).toMatchObject({ ok: false })
    expect((preferences as any).queueDispatchPins.has('held-write')).toBe(true)
    expect(releases).toBe(129)
  } finally {
    socket?.destroy()
    await preferences.close()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
